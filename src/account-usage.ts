import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { geminiForbiddenEnv } from './gemini-acp.js';
import { runtimeCommand } from './runtime.js';
import { accountEnvironment } from './providers.js';
import { CodexConnection } from './codex-app-server.js';
import type { AccountPool } from './accounts.js';
import type { Config } from './config.js';
import type { Account } from './types.js';

/**
 * Read how much of an account's subscription limits is used, on demand.
 *
 * Claude: the OAuth usage endpoint that Claude Code's /usage reads. If it fails, one minimal messages
 * request, whose response headers carry the same unified limits. Codex: the app-server's
 * account/rateLimits/read. Gemini: `agy -p /usage`, which lists limits as REMAINING. A token is taken from
 * accountEnvironment, the same path the daemon uses; it is only ever put in a request header and is
 * never returned, logged or put in an error message.
 */
export interface UsageWindow {
  /** Provider's window name, normalised: five_hour, seven_day, seven_day_opus, codex:primary ... */
  window: string;
  /** Window length in minutes when the provider says it (Codex) or the name implies it (Claude). */
  windowMinutes?: number;
  /** True for the seven-day window. */
  weekly: boolean;
  /** Fraction used, 0..1. */
  utilization: number;
  /** Epoch milliseconds; absent when the provider gives no reset time for the window. */
  resetsAt?: number;
}
export type UsageMethod =
  | 'oauth-usage'
  | 'messages-headers'
  | 'app-server-rate-limits'
  | 'agy-usage-command';
export interface AccountUsage {
  id: string;
  provider: Account['provider'];
  /** Which method produced the windows. Absent when nothing could be read. */
  method?: UsageMethod;
  windows: UsageWindow[];
  /** Why no window could be read, when windows is empty. Never contains a token. */
  unknown?: string;
  /** Methods that failed before the one that worked, and what the answer lacked. */
  notes: string[];
}

export const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const CLAUDE_MINUTES: Record<string, number> = { five_hour: 300, seven_day: 10080 };
const WEEK_MINUTES = 10080;

function describe(error: unknown, secrets: string[] = []): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) if (secret) text = text.split(secret).join('***');
  return text.slice(0, 300);
}
function fraction(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function normalWindow(name: string): string {
  const lower = name.toLowerCase();
  if (lower === '5h') return 'five_hour';
  if (lower === '7d') return 'seven_day';
  return lower;
}
function claudeWindow(name: string, utilization: number, resetsAt?: number): UsageWindow {
  const window = normalWindow(name);
  const minutes = CLAUDE_MINUTES[window];
  return {
    window,
    ...(minutes ? { windowMinutes: minutes } : {}),
    weekly: window === 'seven_day',
    utilization,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

/**
 * The /api/oauth/usage body: {five_hour: {utilization, resets_at}, seven_day: {...}, ...}. utilization
 * is a percentage (0..100), resets_at an ISO time. Entries that are null or not usage objects are skipped.
 */
export function parseOauthUsage(body: unknown): UsageWindow[] {
  if (!body || typeof body !== 'object') return [];
  const windows: UsageWindow[] = [];
  for (const [name, entry] of Object.entries(body as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { utilization?: unknown; resets_at?: unknown };
    const percent = fraction(e.utilization);
    if (percent === undefined) continue;
    const at = typeof e.resets_at === 'string' ? Date.parse(e.resets_at) : NaN;
    windows.push(claudeWindow(name, percent / 100, Number.isFinite(at) ? at : undefined));
  }
  return windows;
}

/**
 * Response headers of any /v1/messages call made with an OAuth token:
 * anthropic-ratelimit-unified-{5h,7d}-utilization (a fraction, 0..1) and -reset (epoch seconds).
 */
export function parseUnifiedHeaders(headers: Headers): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const name of ['5h', '7d']) {
    const used = headers.get(`anthropic-ratelimit-unified-${name}-utilization`);
    const utilization = used === null ? undefined : fraction(Number(used));
    if (utilization === undefined) continue;
    const reset = Number(headers.get(`anthropic-ratelimit-unified-${name}-reset`));
    windows.push(
      claudeWindow(
        name,
        utilization,
        Number.isFinite(reset) && reset > 0 ? reset * 1000 : undefined,
      ),
    );
  }
  return windows;
}

/**
 * `agy -p /usage` prints one tab-separated line per limit: group, "Weekly Limit Remaining" or
 * "Five Hour Limit Remaining", a percentage REMAINING, and an ISO reset time. A reset of 1970-01-01
 * means the group is unused and has no reset time. Lines that do not match are ignored.
 */
export function parseAgyUsage(text: string): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const line of text.split('\n')) {
    const [group, label, remaining, reset] = line.split('\t').map((cell) => cell.trim());
    const match = /^(Weekly|Five Hour) Limit Remaining$/i.exec(label ?? '');
    const left = /^(\d+(?:\.\d+)?)%$/.exec(remaining ?? '');
    if (!group || !match || !left) continue;
    const weekly = match[1]!.toLowerCase() === 'weekly';
    const at = Date.parse(reset ?? '');
    windows.push({
      window: `${group.toLowerCase().replace(/[^a-z0-9]+/g, '_')}:${weekly ? 'seven_day' : 'five_hour'}`,
      windowMinutes: weekly ? WEEK_MINUTES : 300,
      weekly,
      utilization: Math.min(1, Math.max(0, 1 - Number(left[1]) / 100)),
      ...(Number.isFinite(at) && at > 0 ? { resetsAt: at } : {}),
    });
  }
  return windows;
}

function codexWindow(limit: string, slot: string, w: any): UsageWindow | undefined {
  const percent = fraction(w?.usedPercent);
  if (percent === undefined) return undefined;
  const minutes = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : undefined;
  return {
    window: `${limit}:${slot}`,
    ...(minutes !== undefined ? { windowMinutes: minutes } : {}),
    // Which slot is weekly is decided by the window length, not by the slot name.
    weekly: minutes === WEEK_MINUTES,
    utilization: percent / 100,
    ...(typeof w.resetsAt === 'number' ? { resetsAt: w.resetsAt * 1000 } : {}),
  };
}
/** The account/rateLimits/read result: the main limit under `rateLimits` and every limit by id. */
export function parseCodexRateLimits(result: any): UsageWindow[] {
  const snapshots: Array<[string, any]> = Object.entries(result?.rateLimitsByLimitId ?? {});
  if (!snapshots.length && result?.rateLimits)
    snapshots.push([result.rateLimits.limitId ?? 'codex', result.rateLimits]);
  return snapshots.flatMap(([id, snapshot]) =>
    ['primary', 'secondary'].flatMap((slot) => {
      const w = codexWindow(snapshot?.limitId ?? id, slot, snapshot?.[slot]);
      return w ? [w] : [];
    }),
  );
}

type Fetch = typeof fetch;
const CLAUDE_HEADERS = (token: string) => ({
  authorization: `Bearer ${token}`,
  'anthropic-beta': 'oauth-2025-04-20',
  'anthropic-version': '2023-06-01',
});

async function claudeOauthUsage(token: string, doFetch: Fetch, timeoutMs: number) {
  const response = await doFetch(OAUTH_USAGE_URL, {
    method: 'GET',
    headers: { ...CLAUDE_HEADERS(token), accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
    throw new Error(`oauth/usage answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  const windows = parseOauthUsage(await response.json());
  if (!windows.length) throw new Error('oauth/usage answered without any usage window');
  return windows;
}
async function claudeMessagesHeaders(
  token: string,
  model: string,
  doFetch: Fetch,
  timeoutMs: number,
) {
  const response = await doFetch(MESSAGES_URL, {
    method: 'POST',
    headers: { ...CLAUDE_HEADERS(token), 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      system: "You are Claude Code, Anthropic's official CLI for Claude.",
      messages: [{ role: 'user', content: 'hi' }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // A 429 still carries the limit headers, and is the most informative answer.
  const windows = parseUnifiedHeaders(response.headers);
  if (!windows.length)
    throw new Error(`messages request answered HTTP ${response.status} without limit headers`);
  return windows;
}

export interface UsageOptions {
  fetch?: Fetch;
  timeoutMs?: number;
  source?: NodeJS.ProcessEnv;
  /** Model for the fallback messages request. */
  claudeFallbackModel?: string;
  /** Runs `agy -p /usage` and returns its output; replaced in tests. */
  geminiUsage?: (
    account: Account,
    env: Record<string, string>,
    timeoutMs: number,
  ) => Promise<string>;
  /** Reads Codex rate limits; replaced in tests. */
  codexRateLimits?: (
    account: Account,
    env: Record<string, string>,
    timeoutMs: number,
  ) => Promise<any>;
}

/** Start the account's own app-server (same executable and CODEX_HOME as a run) and ask for its limits. */
export async function readCodexRateLimits(
  account: Account,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<any> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-account-usage-'));
  let failure: unknown;
  const connection = new CodexConnection(
    { account, env, cwd, onEvent: () => {}, toolless: true },
    () => {},
    (error) => (failure = error),
  );
  try {
    await connection.request(
      'initialize',
      { clientInfo: { name: 'clawstrum', title: 'Clawstrum', version: '0.1.0' } },
      timeoutMs,
    );
    connection.send({ method: 'initialized', params: {} });
    return await connection.request('account/rateLimits/read', {}, timeoutMs);
  } catch (error) {
    throw failure ?? error;
  } finally {
    await connection.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Run agy's /usage command with the account home as HOME (what the Gemini login lives under). This
 * is a local slash command, not a model call. Cloud, gateway and API-key variables are removed first.
 */
export function readGeminiUsage(
  account: Account,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<string> {
  const clean = { ...env };
  for (const key of geminiForbiddenEnv) delete clean[key];
  const runtime = runtimeCommand(account);
  return new Promise((resolve, reject) => {
    execFile(
      runtime.command,
      [...runtime.args, '-p', '/usage', '--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`],
      { env: { ...clean, HOME: account.home }, timeout: timeoutMs + 5000, maxBuffer: 1 << 20 },
      (error, stdout, stderr) =>
        error
          ? reject(new Error(`agy /usage failed: ${String(stderr || error.message).slice(-200)}`))
          : resolve(stdout),
    );
  });
}

function noteMissingWeekly(result: AccountUsage): void {
  if (!result.windows.some((w) => w.weekly))
    result.notes.push(
      'no seven_day window in the answer: the API reported no weekly limit for this account',
    );
}

export async function readAccountUsage(
  config: Config,
  account: Account,
  options: UsageOptions = {},
): Promise<AccountUsage> {
  const timeoutMs = options.timeoutMs ?? 30000;
  const result: AccountUsage = {
    id: account.id,
    provider: account.provider,
    windows: [],
    notes: [],
  };
  let env: Record<string, string>;
  try {
    env = accountEnvironment(account, config.accounts, options.source);
  } catch (error) {
    result.unknown = `no credential: ${describe(error)}`;
    return result;
  }
  if (account.provider === 'gemini') {
    try {
      const reader = options.geminiUsage ?? readGeminiUsage;
      result.windows = parseAgyUsage(await reader(account, env, timeoutMs));
      if (result.windows.length) result.method = 'agy-usage-command';
      else result.unknown = 'agy /usage printed no limit line (is the account logged in?)';
    } catch (error) {
      result.unknown = describe(error);
    }
    return result;
  }
  if (account.provider === 'codex') {
    try {
      const reader = options.codexRateLimits ?? readCodexRateLimits;
      result.windows = parseCodexRateLimits(await reader(account, env, timeoutMs));
      if (result.windows.length) result.method = 'app-server-rate-limits';
      else result.unknown = 'the Codex app-server returned no rate-limit window';
    } catch (error) {
      result.unknown = `account/rateLimits/read failed: ${describe(error)}`;
    }
    return result;
  }
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) {
    result.unknown = `account ${account.id} has no OAuth token (accounts.json token or tokenEnv); a profile login in ${account.home} is not read`;
    return result;
  }
  const doFetch = options.fetch ?? fetch;
  try {
    result.windows = await claudeOauthUsage(token, doFetch, timeoutMs);
    result.method = 'oauth-usage';
    noteMissingWeekly(result);
    return result;
  } catch (error) {
    result.notes.push(describe(error, [token]));
  }
  try {
    const model = options.claudeFallbackModel ?? 'claude-haiku-5-5';
    result.windows = await claudeMessagesHeaders(token, model, doFetch, timeoutMs);
    result.method = 'messages-headers';
    noteMissingWeekly(result);
  } catch (error) {
    result.notes.push(describe(error, [token]));
    result.unknown = 'both the OAuth usage endpoint and the messages-header fallback failed';
  }
  return result;
}

const ZONE = 'America/New_York';
export function formatReset(at: number): { iso: string; local: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    iso: new Date(at).toISOString(),
    local: `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`,
  };
}

/** JSON form: the same windows with the reset as ISO and local time and the fraction left. */
export function usageJson(usage: AccountUsage) {
  return {
    id: usage.id,
    provider: usage.provider,
    method: usage.method ?? null,
    ...(usage.unknown ? { unknown: usage.unknown } : {}),
    ...(usage.notes.length ? { notes: usage.notes } : {}),
    windows: usage.windows.map((w) => ({
      window: w.window,
      weekly: w.weekly,
      windowMinutes: w.windowMinutes ?? null,
      used: w.utilization,
      left: Math.max(0, 1 - w.utilization),
      resetsAt: w.resetsAt === undefined ? null : formatReset(w.resetsAt),
    })),
  };
}

export function usageText(usages: AccountUsage[]): string {
  const lines: string[] = [];
  for (const usage of usages) {
    lines.push(`${usage.id} (${usage.provider})${usage.method ? ` via ${usage.method}` : ''}`);
    if (!usage.windows.length) lines.push(`  ${usage.unknown ?? 'unknown'}`);
    for (const w of usage.windows) {
      const reset = w.resetsAt === undefined ? 'reset time not given' : formatReset(w.resetsAt);
      const when = typeof reset === 'string' ? reset : `resets ${reset.iso} (${reset.local})`;
      const name = w.weekly ? `${w.window} [weekly]` : w.window;
      lines.push(`  ${name}: used ${(w.utilization * 100).toFixed(1)}%, ${when}`);
    }
    for (const attempt of usage.notes) lines.push(`  note: ${attempt}`);
  }
  return lines.join('\n');
}

/**
 * Store each window in the account's quota buckets (what `account list` shows and what routing
 * reads as pressure), exactly as the SDK's own quota events do. Never blocks the account: the
 * threshold is infinite and rejected is false, so only usage_json changes.
 */
export function recordUsage(
  pool: Pick<AccountPool, 'quota'>,
  account: Account,
  usage: AccountUsage,
): void {
  for (const w of usage.windows)
    pool.quota(
      account,
      { rejected: false, utilization: w.utilization, resetsAt: w.resetsAt, bucket: w.window },
      Infinity,
    );
}
