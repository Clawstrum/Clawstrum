import fs from 'node:fs';
import type { SQLInputValue } from 'node:sqlite';
import { classifyError } from './accounts.js';
import { MaintenanceDeferred } from './maintenance-budget.js';

/**
 * Stop retrying a memory pass that fails with an error a retry cannot fix.
 *
 * Measured 2026-12-27 to 2026-12-30: one channel's memory pass failed 65 times with "Prompt is too
 * long" (about 1.5M tokens, limit 1M). The backoff capped at one hour and retried forever, and the
 * stuck notice came 48 hours in and woke nobody. After STOP_AFTER failures in a row with the same
 * error class, the session's passes stop until something that could fix it changes, and the alert
 * channel's lead gets a turn at once (at most one per stopped session per WAKE_INTERVAL_MS).
 */
export const STOP_AFTER = 3;
export const WAKE_INTERVAL_MS = 24 * 3600000;
export const stopKey = (workerKey: string) => `maintenance-stop:${workerKey}`;

export type StopClass = 'prompt_too_long' | 'invalid_request';
export interface StopState {
  class: StopClass;
  /** Failures in a row with this class. Errors a retry can fix neither count nor reset it. */
  count: number;
  lastError: string;
  lastAt: number;
  /** Set while the session's passes are stopped. */
  stoppedAt?: number;
  provider?: string;
  /** What was true at the stop; a change to one of them resumes the passes (see resumeReason). */
  build?: string | null;
  limit?: number | null;
  memoryBytes?: number;
  memoryStamp?: string;
  /** History position at the stop; a memory review requested after it resumes the passes. */
  historySeq?: number;
  /** When the alert channel's lead was last woken for this session. */
  wokenAt?: number;
}
export interface StopContext {
  provider: string;
  build: string | null;
  limit: number | null;
  memoryBytes: number;
  memoryStamp: string;
  historySeq: number;
}
interface Writer {
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  exec(sql: string, ...params: SQLInputValue[]): unknown;
}

/**
 * The class of an error that retrying the same request cannot fix, or undefined. Only provider
 * replies that reject the request itself count: a prompt over the model's limit, or another
 * `invalid_request`. Quota, auth, network, timeouts, busy database, pacing (MaintenanceDeferred)
 * and the pass's own validation errors are left to the normal backoff.
 */
export function nonRetryableClass(error: unknown): StopClass | undefined {
  if (error instanceof MaintenanceDeferred) return undefined;
  const failure = classifyError(error);
  if (['quota', 'auth', 'transient', 'session'].includes(failure.kind)) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (
    failure.kind === 'context' ||
    /input exceeds the maximum length|prompt is too long|request too large|\b413\b/i.test(message)
  )
    return 'prompt_too_long';
  if (/\binvalid_request(_error)?\b/i.test(message)) return 'invalid_request';
  return undefined;
}

/** Size and change stamp of the memory files a pass reads. A missing file counts as empty. */
export function memoryStamp(files: string[]): { bytes: number; stamp: string } {
  let bytes = 0;
  const parts: string[] = [];
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      bytes += stat.size;
      parts.push(`${stat.size}:${stat.mtimeMs}`);
    } catch {
      parts.push('missing');
    }
  }
  return { bytes, stamp: parts.join('|') };
}

export function readStop(store: Pick<Writer, 'get'>, workerKey: string): StopState | undefined {
  const value = store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    stopKey(workerKey),
  )?.value;
  if (!value) return undefined;
  try {
    return JSON.parse(value) as StopState;
  } catch {
    return undefined;
  }
}
function writeStop(store: Writer, workerKey: string, state: StopState): void {
  store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    stopKey(workerKey),
    JSON.stringify(state),
  );
}
/** A pass ran without such an error: the count starts again. The row is reset, not deleted. */
export function clearStop(store: Writer, workerKey: string): void {
  const state = readStop(store, workerKey);
  if (!state || (!state.count && !state.stoppedAt)) return;
  const { stoppedAt: _stoppedAt, ...rest } = state;
  writeStop(store, workerKey, { ...rest, count: 0 });
}

/**
 * Count one failure. Returns the new state; `stopped` is true when this failure stopped the passes
 * (the STOP_AFTER-th in a row of one class, or the first one after a resume of a stopped session).
 */
export function recordFailure(
  store: Writer,
  workerKey: string,
  error: unknown,
  context: StopContext,
  now: number,
): { state?: StopState; stopped: boolean } {
  const cls = nonRetryableClass(error);
  if (!cls) return { state: readStop(store, workerKey), stopped: false };
  const previous = readStop(store, workerKey);
  const count = previous?.class === cls ? previous.count + 1 : 1;
  const state: StopState = {
    ...(previous?.class === cls ? previous : {}),
    class: cls,
    count,
    lastError: String(error).slice(0, 2000),
    lastAt: now,
  };
  const stopped = count >= STOP_AFTER && !state.stoppedAt;
  if (count >= STOP_AFTER)
    Object.assign(state, {
      stoppedAt: state.stoppedAt ?? now,
      provider: context.provider,
      build: context.build,
      limit: context.limit,
      memoryBytes: context.memoryBytes,
      memoryStamp: context.memoryStamp,
      historySeq: context.historySeq,
    });
  writeStop(store, workerKey, state);
  return { state, stopped };
}

/**
 * Why a stopped session may try again, or undefined while it stays stopped: a different build, a
 * different prompt limit for the provider, smaller memory files (for a prompt that was too long) or
 * any change to them (for another rejected request), or a memory review someone asked for after
 * the stop (the memory_review tool). One more failure of the same class stops it again at once.
 */
export function resumeReason(
  state: StopState,
  current: Omit<StopContext, 'provider' | 'historySeq'> & { requestedSince: boolean },
): string | undefined {
  if (!state.stoppedAt) return 'not stopped';
  if ((state.build ?? null) !== (current.build ?? null)) return 'new build';
  if ((state.limit ?? null) !== (current.limit ?? null)) return 'prompt limit changed';
  if (current.requestedSince) return 'memory review requested';
  if (state.class === 'prompt_too_long' && current.memoryBytes < (state.memoryBytes ?? Infinity))
    return 'memory files are smaller';
  if (state.class === 'invalid_request' && current.memoryStamp !== state.memoryStamp)
    return 'memory files changed';
  return undefined;
}
/** Let a stopped session try once more. The count stays, so the next same failure stops it again. */
export function resumeStop(store: Writer, workerKey: string, state: StopState): void {
  const { stoppedAt: _stoppedAt, ...rest } = state;
  writeStop(store, workerKey, rest);
}
export function markWoken(store: Writer, workerKey: string, state: StopState, now: number): void {
  writeStop(store, workerKey, { ...state, wokenAt: now });
}
export function wakeDue(state: StopState, now: number): boolean {
  return !state.wokenAt || now - state.wokenAt >= WAKE_INTERVAL_MS;
}

/** Text of the notice and of the lead's wake. Plain words; the error is quoted, not interpreted. */
export function stopText(input: {
  where: string;
  state: StopState;
  kind: string;
  memoryFile: string | null;
}): { notice: string; wake: string } {
  const { state } = input;
  const why =
    state.class === 'prompt_too_long'
      ? 'the prompt is over the model limit'
      : 'the provider rejected the request';
  const bytes = state.memoryBytes ?? 0;
  const resume =
    state.class === 'prompt_too_long' ? 'its memory files get smaller' : 'its memory files change';
  const facts = [
    `${input.where}: the ${input.kind} failed ${state.count} times in a row because ${why}. Retrying cannot fix this, so its memory passes are stopped.`,
    `Last error: ${state.lastError.slice(0, 400)}`,
    `Memory files read by the pass: ${bytes.toLocaleString('en-US')} bytes${input.memoryFile ? ` (${input.memoryFile} and the shared AGENTS.md)` : ''}. Prompt limit for ${state.provider ?? 'this provider'}: ${state.limit ? `${state.limit.toLocaleString('en-US')} bytes (runtime.maintenance.maxPromptBytes)` : 'none set'}.`,
    `Passes start again when ${resume}, a new build is installed, the prompt limit changes, or someone asks with memory_review action=request in that channel. History and memory are unchanged.`,
  ];
  return {
    notice: `Memory pass stopped. ${facts.join('\n')}`,
    wake: `${facts.join('\n')}\nThis is a harness alert, not a request from a person. The notice with these facts is already posted in this channel, so do not repeat them. Check the cause from the files and the error above. If you can fix it within what the people here have already asked for, do it; otherwise tell them in one short message what is wrong and what is needed. Do not delete history or memory text. If it is already handled, reply with only the word CLAWSTRUM_QUIET.`,
  };
}
