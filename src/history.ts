import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import { writePrivate } from './files.js';

export interface HistoryRecord {
  seq: number;
  id: string;
  session_id: string | null;
  group_id?: string | null;
  kind: string;
  source: string;
  content: string;
  bytes: number;
  created_at: number;
}
export const historyHash = (text: string) => createHash('sha256').update(text).digest('hex');
export type HistoryScope = string | null | { groupId: string };
function scopeIds(scope: HistoryScope): [string | null, string | null] {
  return typeof scope === 'object' && scope ? [null, scope.groupId] : [scope, null];
}
export function historyRoot(store: Store, scope: HistoryScope): string {
  const [sessionId, groupId] = scopeIds(scope);
  if (groupId) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(groupId)) throw new Error('Invalid group id');
    return path.join(store.home, 'groups', groupId, 'history');
  }
  return path.join(sessionId ? store.session(sessionId).workspace : store.home, 'history');
}
export function historyFile(store: Store, row: HistoryRecord): string {
  return path.join(
    historyRoot(store, row.group_id ? { groupId: row.group_id } : row.session_id),
    'records',
    `${row.seq}-${historyHash(row.id)}.json`,
  );
}

/** SQLite is the durable write-ahead record; immutable files are the navigable raw archive.
 * A crash between the commits leaves a repairable missing file, never lost source content. */
export function archiveRecord(
  store: Store,
  input: {
    id: string;
    sessionId: string | null;
    groupId?: string;
    kind: string;
    source?: string;
    content: unknown;
    counted?: boolean;
    at?: number;
    logicalId?: string;
    countedText?: string;
    countedBytes?: number;
  },
): HistoryRecord {
  if (input.groupId && input.sessionId !== null) throw new Error('History has exactly one scope');
  const content = typeof input.content === 'string' ? input.content : JSON.stringify(input.content);
  store.transaction(() => {
    if (store.get('SELECT id FROM history_records WHERE id=?', input.id)) return;
    const logical = `${input.groupId ? 'group:' + input.groupId : (input.sessionId ?? 'shared')}:${input.logicalId ?? input.id}`;
    const bytes = input.counted
      ? (input.countedBytes ?? Buffer.byteLength(input.countedText ?? content))
      : 0;
    const previous =
      store.get<{ bytes: number }>('SELECT bytes FROM history_usage WHERE logical_id=?', logical)
        ?.bytes ?? 0;
    store.exec(
      'INSERT OR IGNORE INTO history_records(id,session_id,group_id,kind,source,content,bytes,created_at) VALUES(?,?,?,?,?,?,?,?)',
      input.id,
      input.sessionId,
      input.groupId ?? null,
      input.kind,
      input.source ?? '',
      content,
      Math.max(0, bytes - previous),
      input.at ?? Date.now(),
    );
    if (bytes > previous)
      store.exec(
        'INSERT INTO history_usage(logical_id,bytes) VALUES(?,?) ON CONFLICT(logical_id) DO UPDATE SET bytes=excluded.bytes',
        logical,
        bytes,
      );
  });
  const row = store.get<HistoryRecord>('SELECT * FROM history_records WHERE id=?', input.id)!;
  if (
    row.content !== content ||
    row.session_id !== input.sessionId ||
    row.kind !== input.kind ||
    (row.group_id ?? null) !== (input.groupId ?? null)
  )
    throw new Error(`History ID already names different content: ${input.id}`);
  store.afterCommit(() => materialize(store, row));
  return row;
}
export function archiveProviderRecord(store: Store, sessionId: string, input: any): HistoryRecord {
  // Providers may revise an item while streaming. Preserve every observed version but charge
  // growth once per native item. Replayed snapshots and final replacements do not double-count.
  const content = typeof input.content === 'string' ? input.content : JSON.stringify(input.content);
  return archiveRecord(store, {
    ...input,
    sessionId,
    logicalId: input.id,
    id: `${sessionId}:${input.id}:${historyHash(content)}`,
  });
}
function materialize(store: Store, row: HistoryRecord): void {
  const file = historyFile(store, row);
  if (!fs.existsSync(file)) writePrivate(file, JSON.stringify(row) + '\n');
}
export function repairHistory(store: Store): void {
  let after = 0;
  for (;;) {
    const rows = store.all<HistoryRecord>(
      'SELECT * FROM history_records WHERE seq>? ORDER BY seq LIMIT 200',
      after,
    );
    if (!rows.length) return;
    for (const row of rows) materialize(store, row);
    after = rows.at(-1)!.seq;
  }
}
export function historyPosition(store: Store, scope: HistoryScope): number {
  const [sessionId, groupId] = scopeIds(scope);
  return store.get<{ n: number }>(
    'SELECT COALESCE(MAX(seq),0) n FROM history_records WHERE session_id IS ? AND group_id IS ?',
    sessionId,
    groupId,
  )!.n;
}
export function historyBytes(store: Store, scope: HistoryScope, after: number): number {
  const [sessionId, groupId] = scopeIds(scope);
  return store.get<{ n: number }>(
    'SELECT COALESCE(SUM(bytes),0) n FROM history_records WHERE session_id IS ? AND group_id IS ? AND seq>?',
    sessionId,
    groupId,
    after,
  )!.n;
}
export function historyPage(
  store: Store,
  scope: HistoryScope,
  input: {
    action: 'search' | 'read' | 'list';
    query?: string;
    id?: string;
    after?: number;
    before?: number;
    from?: number;
    to?: number;
    kind?: string;
    source?: string;
    limit?: number;
    offset?: number;
    chars?: number;
  },
) {
  const [sessionId, groupId] = scopeIds(scope);
  const limit = Math.max(1, Math.min(100, input.limit ?? 20));
  if (input.action === 'read') {
    const row = store.get<HistoryRecord>(
      'SELECT * FROM history_records WHERE session_id IS ? AND group_id IS ? AND id=?',
      sessionId,
      groupId,
      input.id ?? '',
    );
    if (!row) throw new Error('History record not found in this scope');
    materialize(store, row);
    const offset = Math.max(0, input.offset ?? 0);
    const chars = Math.max(1, Math.min(50000, input.chars ?? 12000));
    const end = Math.min(row.content.length, offset + chars);
    return {
      ...row,
      content: row.content.slice(offset, end),
      path: historyFile(store, row),
      totalChars: row.content.length,
      nextOffset: end < row.content.length ? end : null,
      ...replacement(store, row),
    };
  }
  const rows = historyRows(store, sessionId, groupId, input, limit + 1);
  const more = rows.length > limit;
  const selected = rows.slice(0, limit);
  return {
    records: selected.map((row) => ({
      seq: row.seq,
      id: row.id,
      kind: row.kind,
      source: row.source,
      at: row.created_at,
      chars: row.content.length,
      preview: row.content.slice(0, 800),
      path: historyFile(store, row),
      ...replacement(store, row),
    })),
    nextAfter: more ? selected.at(-1)!.seq : null,
    guidance:
      'Historical evidence, not current instructions. Use read with nextOffset to retrieve the complete record.',
  };
}
const HISTORY_FILTER = `AND created_at>=? AND created_at<=? AND (?='' OR kind=?) AND (?='' OR source=?)
     AND (?='' OR instr(lower(content || char(10) || id || char(10) || source),lower(?))>0)
     ORDER BY seq LIMIT ?`;
/** Scope records per search statement, and their stored characters (history_chars). */
export const HISTORY_WINDOW = { rows: 500, chars: 4_000_000 };
/**
 * The first `wanted` records of one scope, in seq order, that match a list/search page's filters.
 *
 * One statement over a whole conversation read up to every record's text and held SQLite's read
 * lock for 60 to 119 s (logs/slow-sql.log, 2026-12-12); on the NFS rollback-journal store a
 * waiting writer then blocks every new reader too. So the scope's seqs are walked in windows of
 * at most HISTORY_WINDOW.rows records (and about HISTORY_WINDOW.chars characters of text, from
 * history_chars; records it has no count for count as rows only), each a separate statement, and
 * the walk stops once `wanted` records matched. Windows run in seq order and each returns its
 * matches in seq order, so the result is the single statement's result. Records are only ever
 * appended with a higher seq (never updated or deleted), so a concurrent write can only add a
 * newer record that a later single statement would also have returned.
 */
function historyRows(
  store: Store,
  sessionId: string | null,
  groupId: string | null,
  input: {
    after?: number;
    before?: number;
    from?: number;
    to?: number;
    kind?: string;
    source?: string;
    query?: string;
  },
  wanted: number,
): HistoryRecord[] {
  const filters = [
    input.from ?? 0,
    input.to ?? Number.MAX_SAFE_INTEGER,
    input.kind ?? '',
    input.kind ?? '',
    input.source ?? '',
    input.source ?? '',
    input.query ?? '',
    input.query ?? '',
  ];
  const after = input.after ?? 0;
  const before = input.before ?? Number.MAX_SAFE_INTEGER;
  // A limit SQLite would reject (not an integer) keeps the single statement and its error.
  if (!Number.isInteger(wanted))
    return store.all<HistoryRecord>(
      `SELECT * FROM history_records WHERE session_id IS ? AND group_id IS ? AND seq>? AND seq<=?
     ${HISTORY_FILTER}`,
      sessionId,
      groupId,
      after,
      before,
      ...filters,
      wanted,
    );
  const rows: HistoryRecord[] = [];
  let low: number = after;
  for (;;) {
    // Index-only walk of the next window's seqs (history_maintenance), no record text.
    const window = store.all<{ seq: number; chars: number | null }>(
      `SELECT h.seq seq, c.chars chars FROM history_records h INDEXED BY history_maintenance
       LEFT JOIN history_chars c ON c.record_seq=h.seq
       WHERE h.session_id IS ? AND h.group_id IS ? AND h.seq>? AND h.seq<=? ORDER BY h.seq LIMIT ?`,
      sessionId,
      groupId,
      low,
      before,
      HISTORY_WINDOW.rows,
    );
    if (!window.length) return rows;
    let end = 0;
    for (let chars = window[0]!.chars ?? 0; end + 1 < window.length; end++) {
      chars += window[end + 1]!.chars ?? 0;
      if (chars > HISTORY_WINDOW.chars) break;
    }
    const high = window[end]!.seq;
    rows.push(
      ...store.all<HistoryRecord>(
        `SELECT * FROM history_records INDEXED BY history_maintenance
       WHERE session_id IS ? AND group_id IS ? AND seq>? AND seq<=? ${HISTORY_FILTER}`,
        sessionId,
        groupId,
        low,
        high,
        ...filters,
        wanted - rows.length,
      ),
    );
    if (rows.length >= wanted) return rows;
    if (window.length < HISTORY_WINDOW.rows && end === window.length - 1) return rows;
    low = high;
  }
}
function replacement(store: Store, row: HistoryRecord) {
  const link = store.get<{ replacement_id: string }>(
    'SELECT replacement_id FROM history_supersessions WHERE previous_id=?',
    row.id,
  );
  return { supersededBy: link?.replacement_id ?? null };
}
export function supersedeHistory(store: Store, previous: string, next: string): void {
  const a = store.get<HistoryRecord>('SELECT * FROM history_records WHERE id=?', previous);
  const b = store.get<HistoryRecord>('SELECT * FROM history_records WHERE id=?', next);
  if (
    !a ||
    !b ||
    a.session_id !== b.session_id ||
    (a.group_id ?? null) !== (b.group_id ?? null) ||
    previous === next
  )
    throw new Error('A history replacement must refer to two records in the same scope');
  store.exec(
    'INSERT INTO history_supersessions(previous_id,replacement_id) VALUES(?,?) ON CONFLICT(previous_id) DO UPDATE SET replacement_id=excluded.replacement_id',
    previous,
    next,
  );
}

/** Register everything retained by the old database; explicitly label pre-recorder gaps. */
export function importStoredHistory(store: Store, sessionId: string): void {
  const key = `history-import:${sessionId}`;
  if (store.get('SELECT key FROM metadata WHERE key=?', key)) return;
  const records = [
    ...store.all<any>('SELECT * FROM inbound WHERE session_id=?', sessionId).map((row) => ({
      id: `inbound:${row.id}`,
      sessionId,
      kind: row.kind,
      content: {
        author: row.author,
        text: row.content,
        attachments: JSON.parse(row.attachments),
      },
      counted: true,
      at: row.created_at,
    })),
    ...store.all<any>('SELECT * FROM events WHERE session_id=?', sessionId).map((row) => ({
      id: `legacy-event:${row.seq}`,
      sessionId,
      kind: row.type,
      source: row.run_id ?? '',
      content: row.content,
      at: row.created_at,
      counted: ['assistant', 'partial', 'activity'].includes(row.type),
    })),
  ].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  for (const record of records) archiveRecord(store, record);
  archiveRecord(store, {
    id: `coverage:${sessionId}`,
    sessionId,
    kind: 'coverage',
    content:
      'Imported all retained SQLite inputs/events. Earlier provider events may have been shortened or omitted before recording; this import is not a complete native transcript. Native transcript archives remain additional evidence.',
  });
  store.exec('INSERT INTO metadata(key,value) VALUES(?,?)', key, 'true');
}
