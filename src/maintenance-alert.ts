import type { SQLInputValue } from 'node:sqlite';
import { MAX_REJECTIONS } from './consolidation.js';

/** A memory pass that is blocked or has not moved for this long is reported. */
export const STUCK_AFTER_MS = 24 * 3600000;
/** One notice per stuck pass per this interval, and one notice per alert channel per this interval. */
export const ALERT_INTERVAL_MS = 24 * 3600000;
/** The engine checks this often; the check reads a few small rows per session. */
export const ALERT_CHECK_INTERVAL_MS = 10 * 60000;

/** Same shape as a Store or the dashboard's read-only reader. */
export interface MaintenanceReader {
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  all<T>(sql: string, ...params: SQLInputValue[]): T[];
}
export interface StuckMaintenance {
  /** Metadata key of the saved pass, e.g. `consolidation:<session id>`. */
  key: string;
  kind: 'consolidation' | 'memory-review';
  /** Null is the shared scope. */
  sessionId: string | null;
  channelId: string | null;
  workspace: string | null;
  reason: 'blocked' | 'no_progress';
  /** Epoch ms when the pass was first seen blocked, or last seen to advance. */
  sinceMs: number;
  stuckMs: number;
  cursor: number;
  rejections: number;
  lastError: string | null;
}
interface SavedPass {
  id?: string;
  phase?: string;
  cursor?: number;
  offset?: number;
  processed?: number;
  rejections?: number;
  blockedUntil?: number;
  lastError?: string;
  lastResponse?: string;
}
interface Watch {
  stateId: string;
  cursor: number;
  offset: number;
  processed: number;
  changedAt: number;
}
const PASS_KEY = /^(consolidation|memory-review):([^:]+)$/;
const watchKey = (key: string) => `maintenance-watch:${key}`;
export const alertStateKey = (key: string) => `maintenance-alert:${key}`;
/** When the last notice was posted to an alert channel; read back after a restart. */
export const channelAlertKey = (channelId: string) => `maintenance-alert:last-post:${channelId}`;

function parse<T>(value: string | undefined): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}
function savedPasses(reader: MaintenanceReader) {
  // The metadata key is the primary key, so these two prefix lookups read only pass states.
  return ['consolidation:%', 'memory-review:%'].flatMap((prefix) =>
    reader
      .all<{
        key: string;
        value: string;
      }>('SELECT key,value FROM metadata WHERE key LIKE ?', prefix)
      .flatMap((row) => {
        const match = PASS_KEY.exec(row.key);
        const pass = parse<SavedPass>(row.value);
        return match && pass && typeof pass === 'object' && typeof pass.cursor === 'number'
          ? [{ key: row.key, kind: match[1] as StuckMaintenance['kind'], scope: match[2]!, pass }]
          : [];
      }),
  );
}

/** Record when each saved pass last moved. Called by the engine only; reading never writes. */
export function trackMaintenance(
  store: MaintenanceReader & { exec(sql: string, ...params: SQLInputValue[]): unknown },
  now: number,
): void {
  for (const { key, pass } of savedPasses(store)) {
    const previous = parse<Watch>(
      store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', watchKey(key))?.value,
    );
    if (
      previous &&
      previous.stateId === pass.id &&
      previous.cursor === pass.cursor &&
      previous.offset === (pass.offset ?? 0) &&
      previous.processed === (pass.processed ?? 0)
    )
      continue;
    const next: Watch = {
      stateId: pass.id ?? '',
      cursor: pass.cursor!,
      offset: pass.offset ?? 0,
      processed: pass.processed ?? 0,
      changedAt: now,
    };
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      watchKey(key),
      JSON.stringify(next),
    );
  }
  // Watch rows of finished passes stay (no metadata row is ever deleted); stuckMaintenance only
  // looks at watch rows of passes that still have a saved state.
}

/**
 * Saved memory passes that need a person to know about them:
 * - blocked: three rejections at one position (a backoff is set), whatever the error. A pass
 *   blocked by a dropped work reference is cleared at engine startup and when the pass next
 *   starts; if it still shows the rejections here, it has not advanced and a person should know;
 * - no_progress: the pass has not moved its cursor, offset (inside one long record) or processed
 *   count for more than STUCK_AFTER_MS while history
 *   after the cursor exists.
 * Pure read: it never writes.
 */
export function stuckMaintenance(reader: MaintenanceReader, now: number): StuckMaintenance[] {
  const out: StuckMaintenance[] = [];
  for (const { key, kind, scope, pass } of savedPasses(reader)) {
    const sessionId = scope === 'shared' ? null : scope;
    const session = sessionId
      ? reader.get<{ channel_id: string; workspace: string }>(
          'SELECT channel_id,workspace FROM sessions WHERE id=?',
          sessionId,
        )
      : undefined;
    if (sessionId && !session) continue;
    const rejections = pass.rejections ?? 0;
    const blocked = Boolean(pass.blockedUntil) || rejections >= MAX_REJECTIONS;
    const base = {
      key,
      kind,
      sessionId,
      channelId: session?.channel_id ?? null,
      workspace: session?.workspace ?? null,
      cursor: pass.cursor!,
      rejections,
      lastError: pass.lastError ?? null,
    };
    if (blocked) {
      const first = reader.get<{ at: number | null }>(
        `SELECT min(created_at) at FROM history_records WHERE id LIKE ?`,
        `${kind}-blocked:${pass.id}:%`,
      )?.at;
      const sinceMs = first ?? now;
      out.push({ ...base, reason: 'blocked', sinceMs, stuckMs: Math.max(0, now - sinceMs) });
      continue;
    }
    const watch = parse<Watch>(
      reader.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', watchKey(key))?.value,
    );
    if (
      !watch ||
      watch.stateId !== (pass.id ?? '') ||
      watch.cursor !== pass.cursor ||
      watch.offset !== (pass.offset ?? 0) ||
      watch.processed !== (pass.processed ?? 0)
    )
      continue;
    if (now - watch.changedAt <= STUCK_AFTER_MS) continue;
    const more = reader.get(
      'SELECT 1 FROM history_records WHERE session_id IS ? AND group_id IS NULL AND seq>=? LIMIT 1',
      sessionId,
      pass.cursor!,
    );
    if (!more) continue;
    out.push({
      ...base,
      reason: 'no_progress',
      sinceMs: watch.changedAt,
      stuckMs: now - watch.changedAt,
    });
  }
  return out.sort((a, b) => b.stuckMs - a.stuckMs);
}

function duration(ms: number): string {
  const hours = Math.floor(ms / 3600000);
  return hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours} hours`;
}
export function describeStuck(
  item: StuckMaintenance,
  names: (channelId: string) => string | undefined,
): string {
  const where = item.channelId
    ? `${names(item.channelId) ?? 'channel'} (${item.channelId})`
    : 'shared memory';
  const what = item.kind === 'consolidation' ? 'memory pass' : 'memory review';
  const why =
    item.reason === 'blocked'
      ? `blocked after ${item.rejections} rejected tries`
      : 'has not moved forward';
  const error = item.lastError ? ` Last error: ${item.lastError.slice(0, 300)}` : '';
  return `${where}: ${what} ${why}, stuck for ${duration(item.stuckMs)} (since ${new Date(item.sinceMs).toISOString().slice(0, 16)}Z), position ${item.cursor}.${error}`;
}

/** Notice text for the alert channel. Plain words; no instruction to the agent. */
export function alertText(
  items: StuckMaintenance[],
  names: (channelId: string) => string | undefined,
): string {
  const shown = items.slice(0, 8);
  return [
    `Memory passes stuck (${items.length}). A stuck pass means the channel's memory file is not being condensed from new history.`,
    ...shown.map((item) => `• ${describeStuck(item, names)}`),
    ...(items.length > shown.length ? [`• and ${items.length - shown.length} more`] : []),
    'This channel gets at most one such notice a day, and it lists every pass that is stuck then. List: `clawstrum performance`, warning `maintenance_blocked`.',
  ].join('\n');
}

/**
 * Items due for a notice now: not announced in the last ALERT_INTERVAL_MS. When `channelId` is
 * given, nothing is due while that channel got a notice in the last ALERT_INTERVAL_MS (items that
 * become due in that window wait for the next post). Without this, passes that become due at
 * different times each produce their own notice and the channel gets many in one day.
 */
export function dueAlerts(
  store: MaintenanceReader,
  items: StuckMaintenance[],
  now: number,
  channelId?: string,
): StuckMaintenance[] {
  if (channelId) {
    const last = parse<{ at: number }>(
      store.get<{ value: string }>(
        'SELECT value FROM metadata WHERE key=?',
        channelAlertKey(channelId),
      )?.value,
    );
    if (last && typeof last.at === 'number' && now - last.at < ALERT_INTERVAL_MS) return [];
  }
  return items.filter((item) => {
    const sent = parse<{ at: number }>(
      store.get<{ value: string }>(
        'SELECT value FROM metadata WHERE key=?',
        alertStateKey(item.key),
      )?.value,
    );
    return !sent || now - sent.at >= ALERT_INTERVAL_MS;
  });
}
