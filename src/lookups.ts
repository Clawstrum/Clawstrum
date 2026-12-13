import type { Store } from './store.js';

/**
 * Small lookup tables that let frequent checks skip the large history_records and events tables
 * (measured on a large NFS-hosted store). Each mirrors a few columns of its source table, is kept in step
 * by SQL triggers on every write (whoever makes it, including an older daemon after a rollback),
 * and is never the only copy of anything: the source rows stay as they are and are never deleted.
 *
 * A plain index on the source table would do the same job, but building one reads the whole table
 * while holding the write lock: 975 s for two indexes on a copy of the 16.6 GB store, against the
 * 60 s other processes wait for the lock. So the triggers cover new rows from the moment the table
 * is created, and old rows are filled in by backfillLookups in short transactions. Until a table's
 * backfill is complete its readers use the old query, which returns the same rows, only slower.
 *
 * - history_inbound: seq, session and id of the history records whose id starts with 'inbound:'
 *   (refusedRanges). The old query read every history record of the conversation to find them.
 * - events_by_run: seq and run of every event that names a run (interruption snapshot). The old
 *   query walked the conversation's whole event log backwards to find a run with few events.
 * - history_chars: SQLite length(content) of each history record (consolidation skipToTail),
 *   so counting characters does not read the text. Readers fall back to length(content) per
 *   record, so this one needs no completeness check.
 */
export const LOOKUP_TABLES = ['history_inbound', 'events_by_run', 'history_chars'] as const;
export type LookupTable = (typeof LOOKUP_TABLES)[number];
/** Every schema object below, for Store's ADDITIVE_OBJECTS. */
export const LOOKUP_OBJECTS = [
  'history_inbound',
  'history_inbound_session',
  'history_inbound_insert',
  'history_inbound_update',
  'history_inbound_delete',
  'events_by_run',
  'events_by_run_run',
  'events_by_run_insert',
  'events_by_run_update',
  'events_by_run_delete',
  'history_chars',
  'history_chars_insert',
  'history_chars_update',
] as const;
const INBOUND = "id>='inbound:' AND id<'inbound;'";
const NEW_INBOUND = "new.id>='inbound:' AND new.id<'inbound;'";
const OLD_INBOUND = "old.id>='inbound:' AND old.id<'inbound;'";
const SOURCE: Record<LookupTable, string> = {
  history_inbound: 'history_records',
  events_by_run: 'events',
  history_chars: 'history_records',
};
const TRIGGER: Record<LookupTable, string> = {
  history_inbound: 'history_inbound_insert',
  events_by_run: 'events_by_run_insert',
  history_chars: 'history_chars_insert',
};
const FILL: Record<LookupTable, string> = {
  history_inbound: `INSERT OR IGNORE INTO history_inbound(seq,session_id,id)
    SELECT seq,session_id,id FROM history_records WHERE seq>=? AND seq<=? AND ${INBOUND}`,
  events_by_run: `INSERT OR IGNORE INTO events_by_run(seq,run_id)
    SELECT seq,run_id FROM events WHERE seq>=? AND seq<=? AND run_id IS NOT NULL`,
  // Records already counted are skipped without reading their text.
  history_chars: `INSERT OR IGNORE INTO history_chars(record_seq,chars)
    SELECT seq,length(content) FROM history_records WHERE seq>=? AND seq<=?
    AND seq NOT IN (SELECT record_seq FROM history_chars WHERE record_seq>=? AND record_seq<=?)`,
};
/** Sequence numbers per backfill transaction: rows the fill must read for each table. */
const BATCH: Record<LookupTable, number> = {
  history_inbound: 5000,
  events_by_run: 5000,
  // 500 took up to 12.8 s per transaction on the 16.6 GB copy (large texts); 200 keeps it near 5 s.
  history_chars: 200,
};
const markerKey = (table: LookupTable) => 'lookup-backfill:' + table;
interface Marker {
  /** Highest source seq when the trigger was created; rows above it were written through it. */
  through: number;
  /** Next source seq the backfill reads. */
  next: number;
  complete: boolean;
}

/**
 * First and last seq of a source table. Two subqueries: each MIN or MAX alone is one b-tree seek,
 * but MIN and MAX in one SELECT make SQLite scan the whole table (63 s on the 16.6 GB copy).
 */
export function sourceRangeSql(table: LookupTable): string {
  return `SELECT (SELECT MIN(seq) FROM ${SOURCE[table]}) lo, (SELECT MAX(seq) FROM ${SOURCE[table]}) hi`;
}
/** Create the tables and triggers (inside Store's migration transaction). `present` names the
 * schema objects that existed before; a trigger created now starts a new backfill. */
export function installLookups(store: Store, present: Set<string>): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS history_inbound (seq INTEGER PRIMARY KEY, session_id TEXT, id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS history_inbound_session ON history_inbound(session_id,seq,id);
    CREATE TRIGGER IF NOT EXISTS history_inbound_insert AFTER INSERT ON history_records
      WHEN ${NEW_INBOUND}
    BEGIN
      INSERT OR IGNORE INTO history_inbound(seq,session_id,id) VALUES(new.seq,new.session_id,new.id);
    END;
    CREATE TRIGGER IF NOT EXISTS history_inbound_update AFTER UPDATE OF seq,session_id,id ON history_records
    BEGIN
      UPDATE history_inbound SET id='' WHERE seq=old.seq;
      INSERT INTO history_inbound(seq,session_id,id) SELECT new.seq,new.session_id,new.id
        WHERE ${NEW_INBOUND}
      ON CONFLICT(seq) DO UPDATE SET session_id=excluded.session_id, id=excluded.id;
    END;
    CREATE TRIGGER IF NOT EXISTS history_inbound_delete AFTER DELETE ON history_records
      WHEN ${OLD_INBOUND}
    BEGIN
      UPDATE history_inbound SET id='' WHERE seq=old.seq;
    END;

    CREATE TABLE IF NOT EXISTS events_by_run (seq INTEGER PRIMARY KEY, run_id TEXT);
    CREATE INDEX IF NOT EXISTS events_by_run_run ON events_by_run(run_id,seq);
    CREATE TRIGGER IF NOT EXISTS events_by_run_insert AFTER INSERT ON events
      WHEN new.run_id IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO events_by_run(seq,run_id) VALUES(new.seq,new.run_id);
    END;
    CREATE TRIGGER IF NOT EXISTS events_by_run_update AFTER UPDATE OF seq,run_id ON events
    BEGIN
      UPDATE events_by_run SET run_id=NULL WHERE seq=old.seq;
      INSERT INTO events_by_run(seq,run_id) SELECT new.seq,new.run_id WHERE new.run_id IS NOT NULL
      ON CONFLICT(seq) DO UPDATE SET run_id=excluded.run_id;
    END;
    CREATE TRIGGER IF NOT EXISTS events_by_run_delete AFTER DELETE ON events
      WHEN old.run_id IS NOT NULL
    BEGIN
      UPDATE events_by_run SET run_id=NULL WHERE seq=old.seq;
    END;

    CREATE TABLE IF NOT EXISTS history_chars (record_seq INTEGER PRIMARY KEY, chars INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS history_chars_insert AFTER INSERT ON history_records
    BEGIN
      INSERT OR IGNORE INTO history_chars(record_seq,chars) VALUES(new.seq,length(new.content));
    END;
    CREATE TRIGGER IF NOT EXISTS history_chars_update AFTER UPDATE OF seq,content ON history_records
    BEGIN
      INSERT INTO history_chars(record_seq,chars) VALUES(new.seq,length(new.content))
        ON CONFLICT(record_seq) DO UPDATE SET chars=excluded.chars;
    END;
  `);
  for (const table of LOOKUP_TABLES) {
    if (
      present.has(TRIGGER[table]) &&
      store.get('SELECT 1 x FROM metadata WHERE key=?', markerKey(table))
    )
      continue;
    const range = store.get<{ lo: number | null; hi: number | null }>(sourceRangeSql(table))!;
    const marker: Marker = {
      through: range.hi ?? 0,
      next: range.lo ?? 1,
      complete: range.hi === null,
    };
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      markerKey(table),
      JSON.stringify(marker),
    );
  }
}

function marker(store: Store, table: LookupTable): Marker | undefined {
  const row = store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    markerKey(table),
  );
  return row ? (JSON.parse(row.value) as Marker) : undefined;
}
const ready = new WeakMap<Store, Set<LookupTable>>();
/** True once every source row is mirrored. Stays true: the triggers cover all later writes. */
export function lookupReady(store: Store, table: LookupTable): boolean {
  let done = ready.get(store);
  if (!done) ready.set(store, (done = new Set()));
  if (done.has(table)) return true;
  if (!marker(store, table)?.complete) return false;
  done.add(table);
  return true;
}

/**
 * Fill the lookup tables for rows written before their triggers existed. Each batch is its own
 * short write transaction over a range of source sequence numbers, and the progress marker is
 * saved in the same transaction, so it can stop at any time and resume where it left off. It
 * only inserts rows that are missing and never changes or deletes one.
 */
export function backfillLookups(
  store: Store,
  options: {
    tables?: readonly LookupTable[];
    batch?: Partial<Record<LookupTable, number>>;
    maxBatches?: number;
    pauseMs?: number;
    log?: (line: string) => void;
  } = {},
): Record<string, { batches: number; inserted: number; complete: boolean; slowestMs: number }> {
  const result: Record<
    string,
    { batches: number; inserted: number; complete: boolean; slowestMs: number }
  > = {};
  let batches = 0;
  for (const table of options.tables ?? LOOKUP_TABLES) {
    const stats = { batches: 0, inserted: 0, complete: false, slowestMs: 0 };
    result[table] = stats;
    const size = options.batch?.[table] ?? BATCH[table];
    for (;;) {
      const state = marker(store, table);
      if (!state)
        throw new Error(`No backfill marker for ${table}; open the store with this build`);
      if (state.complete) break;
      if (options.maxBatches !== undefined && batches >= options.maxBatches) break;
      const from = state.next,
        to = Math.min(state.next + size - 1, state.through);
      const started = Date.now();
      store.transaction(() => {
        // The fill statements take the range once or twice.
        const params = FILL[table].split('?').length === 5 ? [from, to, from, to] : [from, to];
        stats.inserted += Number(store.exec(FILL[table], ...params).changes);
        const next: Marker = { ...state, next: to + 1, complete: to >= state.through };
        store.exec(
          'UPDATE metadata SET value=? WHERE key=?',
          JSON.stringify(next),
          markerKey(table),
        );
      });
      stats.slowestMs = Math.max(stats.slowestMs, Date.now() - started);
      stats.batches++;
      batches++;
      options.log?.(`${table}: seq ${from}-${to} of ${state.through}, ${stats.inserted} added`);
      if (options.pauseMs)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.pauseMs);
    }
    stats.complete = !!marker(store, table)?.complete;
  }
  return result;
}

/**
 * The first `limit` history records of a conversation after `after` whose id starts with
 * 'inbound:', in seq order: the rows of the old full query. Through history_inbound once it is
 * complete, each row checked against its history record.
 */
export function inboundAfter(
  store: Store,
  sessionId: string,
  after: number,
  limit: number,
): Array<{ id: string; seq: number }> {
  return store.all(
    lookupReady(store, 'history_inbound')
      ? `SELECT h.id,h.seq FROM history_inbound i CROSS JOIN history_records h ON h.seq=i.seq
         WHERE i.session_id=? AND i.seq>? AND i.id>='inbound:' AND i.id<'inbound;'
         AND h.session_id=i.session_id AND h.id LIKE 'inbound:%' ORDER BY i.seq LIMIT ?`
      : "SELECT id,seq FROM history_records WHERE session_id=? AND seq>? AND id LIKE 'inbound:%' ORDER BY seq LIMIT ?",
    sessionId,
    after,
    limit,
  );
}
/**
 * A run's newest 20 events, newest first: exactly the rows of the session-and-run query. Once
 * events_by_run is complete they are read through the run's own entries; before that, through the
 * old query, which walks the conversation's event log backwards and for a run with few events can
 * read all of it (up to 83 s measured on a large NFS-hosted store).
 */
export function newestRunEvents(
  store: Store,
  runId: string,
): Array<{ type: string; content: string; created_at: number }> {
  return store.all(
    lookupReady(store, 'events_by_run')
      ? `SELECT e.type,e.content,e.created_at FROM events_by_run r CROSS JOIN events e ON e.seq=r.seq
         WHERE r.run_id=? AND e.run_id=r.run_id AND e.session_id=(SELECT session_id FROM runs WHERE id=?)
         ORDER BY r.seq DESC LIMIT 20`
      : 'SELECT type,content,created_at FROM events WHERE session_id=(SELECT session_id FROM runs WHERE id=?) AND run_id=? ORDER BY seq DESC LIMIT 20',
    runId,
    runId,
  );
}
