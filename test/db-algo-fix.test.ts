// Algorithm-level speedups for the SQLite store: faster only, same answers.
// Each test checks that the new path returns exactly what the old path returned, and that the
// cheaper access path is the one SQLite actually uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { listActiveWatches, listWatches, type Watch } from '../src/watches.js';
import { archiveRecord } from '../src/history.js';
import { saveConfig } from '../src/config.js';
import { main } from '../src/cli-main.js';
import { fixture } from './helpers.js';
import {
  backfillLookups,
  inboundAfter,
  lookupReady,
  newestRunEvents,
  LOOKUP_OBJECTS,
  LOOKUP_TABLES,
  sourceRangeSql,
} from '../src/lookups.js';
import { MEMORY_REVIEW_SOURCE, CONSOLIDATION_SOURCE } from '../src/consolidation.js';
import { excludeRefusedInput, refusedRanges } from '../src/refusals.js';

function home() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-dbalgo-')));
}
const plan = (store: Store, sql: string, ...params: (string | number)[]) =>
  store
    .all<{ detail: string }>('EXPLAIN QUERY PLAN ' + sql, ...params)
    .map((row) => row.detail)
    .join(' | ');

function watch(id: string, sessionId: string, status: Watch['status'], extra = {}): Watch {
  return {
    id,
    sessionId,
    key: 'k-' + id,
    spec: {} as Watch['spec'],
    status,
    createdAt: 1,
    nextCheck: 1,
    deadline: 2,
    checks: 0,
    ...extra,
  };
}
const put = (store: Store, w: Watch) =>
  store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    'watch:' + w.id,
    JSON.stringify(w),
  );
const oldActive = (store: Store, sessionId?: string) =>
  store
    .all<{ value: string }>("SELECT value FROM metadata WHERE key GLOB 'watch:*'")
    .map((r) => JSON.parse(r.value) as Watch)
    .filter((w) => (!sessionId || w.sessionId === sessionId) && w.status === 'active');

test('listActiveWatches returns exactly the active watches the full scan returned', () => {
  const store = new Store(home());
  try {
    put(store, watch('a', 's1', 'completed'));
    put(store, watch('b', 's1', 'active'));
    put(store, watch('c', 's2', 'cancelled'));
    put(store, watch('d', 's2', 'active'));
    put(store, watch('e', 's2', 'timed_out'));
    put(store, watch('f', 's1', 'active'));
    store.exec("INSERT INTO metadata(key,value) VALUES('watch-status:s1','1')");
    store.exec("INSERT INTO metadata(key,value) VALUES('watch;x','1')");
    const same = () => {
      assert.deepEqual(listActiveWatches(store), oldActive(store));
      assert.deepEqual(
        listActiveWatches(store),
        listWatches(store).filter((w) => w.status === 'active'),
      );
      for (const s of ['s1', 's2', 's3', ''])
        assert.deepEqual(listActiveWatches(store, s), oldActive(store, s), s);
    };
    same();
    assert.deepEqual(
      listActiveWatches(store).map((w) => w.id),
      ['b', 'd', 'f'],
    );
    // A check updates an active watch: the new value shows at once.
    put(store, watch('b', 's1', 'active', { checks: 5 }));
    assert.equal(listActiveWatches(store)[0]!.checks, 5);
    same();
    // Ending a watch removes it from the active list; the stored watch is kept and still listed.
    put(store, watch('d', 's2', 'completed', { endedAt: 3 }));
    same();
    assert.deepEqual(
      listWatches(store).map((w) => w.id),
      ['a', 'b', 'c', 'd', 'e', 'f'],
    );
    // Every watch row stays in the mirror table; ended ones are marked, not deleted.
    assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM watch_status')!.n, 6);
    // A watch whose metadata key is renamed or removed (never done today) leaves the active list,
    // as it left the full scan.
    store.exec("UPDATE metadata SET key='watch-moved:f' WHERE key='watch:f'");
    same();
    put(store, watch('g', 's3', 'active'));
    store.exec("DELETE FROM metadata WHERE key='watch:g'");
    same();
  } finally {
    store.close();
  }
});

test('watch_status follows writes made by code that does not know about it, and re-syncs', () => {
  const dir = home();
  let store = new Store(dir);
  try {
    // An older daemon writes metadata directly. The triggers keep the mirror in step anyway.
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?)',
      'watch:x',
      JSON.stringify(watch('x', 's1', 'active')),
    );
    assert.deepEqual(
      listActiveWatches(store).map((w) => w.id),
      ['x'],
    );
    // A store created before this change: the table and triggers are missing and watches exist.
    store.exec('DROP TRIGGER watch_status_insert');
    store.exec('DROP TRIGGER watch_status_update');
    store.exec('DROP TRIGGER watch_status_delete');
    store.exec('DROP TABLE watch_status');
    put(store, watch('y', 's2', 'active'));
    put(store, watch('z', 's2', 'completed'));
    store.close();
    store = new Store(dir);
    assert.deepEqual(listActiveWatches(store), oldActive(store));
    assert.deepEqual(
      listActiveWatches(store).map((w) => w.id),
      ['x', 'y'],
    );
    // A row that is wrong in the mirror cannot make an ended watch look active: the metadata
    // value is checked again.
    store.exec("UPDATE watch_status SET status='active' WHERE id='z'");
    assert.deepEqual(listActiveWatches(store), oldActive(store));
  } finally {
    store.close();
  }
});

test('the active-watch lookup reads the small mirror table, not the metadata table', () => {
  const store = new Store(home());
  try {
    const all = plan(store, "SELECT id FROM watch_status WHERE status='active' ORDER BY id");
    assert.doesNotMatch(all, /metadata/);
    assert.match(
      plan(
        store,
        "SELECT id FROM watch_status WHERE status='active' AND session_id=? ORDER BY id",
        's',
      ),
      /USING COVERING INDEX watch_status_active \(session_id=\?\)/,
    );
  } finally {
    store.close();
  }
});

/** A store as an older build left it: the lookup tables and triggers do not exist yet. */
function dropLookups(store: Store) {
  for (const name of LOOKUP_OBJECTS.filter((n) => /_(insert|update|delete)$/.test(n)))
    store.exec(`DROP TRIGGER ${name}`);
  for (const table of ['history_inbound', 'events_by_run', 'history_chars'])
    store.exec(`DROP TABLE ${table}`);
}

test('a new store has the lookup objects and its empty lookup tables are complete at once', () => {
  const store = new Store(home());
  try {
    const names = new Set(
      store.all<{ name: string }>('SELECT name FROM sqlite_master').map((r) => r.name),
    );
    for (const name of LOOKUP_OBJECTS) assert.ok(names.has(name), name);
    assert.ok(lookupReady(store, 'history_inbound'));
    assert.ok(lookupReady(store, 'events_by_run'));
    // Creating the tables reads no source table: the seq range is two b-tree seeks, not a scan.
    for (const table of LOOKUP_TABLES)
      assert.doesNotMatch(plan(store, sourceRangeSql(table)), /SCAN (?!CONSTANT ROW)/);
  } finally {
    store.close();
  }
});

test('inboundAfter returns the old query rows before, during and after the backfill', () => {
  const dir = home();
  let store = new Store(dir);
  const session = store.ensureSession('555001');
  const other = store.ensureSession('555009');
  const add = (id: string, kind = 'user', sessionId = session.id) =>
    archiveRecord(store, { id, sessionId, kind, content: id, counted: true });
  const oldSql =
    "SELECT id,seq FROM history_records WHERE session_id=? AND seq>? AND id LIKE 'inbound:%' ORDER BY seq LIMIT ?";
  const compare = () => {
    const hi = store.get<{ n: number }>('SELECT MAX(seq) n FROM history_records')!.n;
    for (const s of [session.id, other.id, 'none'])
      for (let after = 0; after <= hi + 1; after++)
        for (const limit of [1, 2, 200])
          assert.deepEqual(
            inboundAfter(store, s, after, limit),
            store.all(oldSql, s, after, limit),
            `${s} ${after} ${limit}`,
          );
  };
  try {
    dropLookups(store);
    add('inbound:1');
    for (let i = 0; i < 8; i++) add(`provider:${i}`, 'provider_message');
    // Ids next to the prefix on both sides, and a case variant LIKE does not match here.
    add('inbound9');
    add('inbound;x');
    add('INBOUND:up');
    add('inbound:');
    add('inbound:o1', 'user', other.id);
    store.close();
    store = new Store(dir);
    assert.equal(lookupReady(store, 'history_inbound'), false);
    compare();
    add('inbound:2');
    add('inbound:o2', 'user', other.id);
    add('inbound:3');
    compare();
    const partial = backfillLookups(store, {
      tables: ['history_inbound'],
      batch: { history_inbound: 4 },
      maxBatches: 1,
    });
    assert.equal(partial.history_inbound!.complete, false);
    assert.equal(lookupReady(store, 'history_inbound'), false);
    compare();
    const rest = backfillLookups(store, {
      tables: ['history_inbound'],
      batch: { history_inbound: 4 },
    });
    assert.equal(rest.history_inbound!.complete, true);
    assert.ok(lookupReady(store, 'history_inbound'));
    compare();
    assert.deepEqual(
      inboundAfter(store, session.id, 0, 200).map((r) => r.id),
      ['inbound:1', 'inbound:', 'inbound:2', 'inbound:3'],
    );
    excludeRefusedInput(store, session.id, ['1']);
    const seq = (id: string) =>
      store.get<{ seq: number }>('SELECT seq FROM history_records WHERE id=?', id)!.seq;
    assert.deepEqual(refusedRanges(store, session.id), [[seq('inbound:1'), seq('inbound:') - 1]]);
    assert.match(
      store
        .all<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT h.id,h.seq FROM history_inbound i CROSS JOIN history_records h ON h.seq=i.seq
           WHERE i.session_id=? AND i.seq>? AND i.id>='inbound:' AND i.id<'inbound;'
           AND h.session_id=i.session_id AND h.id LIKE 'inbound:%' ORDER BY i.seq LIMIT ?`,
          's',
          0,
          2,
        )
        .map((r) => r.detail)
        .join(' | '),
      /SEARCH i USING COVERING INDEX history_inbound_session \(session_id=\? AND seq>\?\)/,
    );
    // Running it again adds nothing.
    assert.equal(backfillLookups(store).history_inbound!.inserted, 0);
  } finally {
    store.close();
  }
});

test('newestRunEvents returns the session-and-run query rows once events_by_run is complete', () => {
  const dir = home();
  let store = new Store(dir);
  try {
    const s1 = store.ensureSession('555002');
    const s2 = store.ensureSession('555003');
    store.exec(
      "INSERT INTO runs(id,session_id,message_ids,status,started_at) VALUES('r1',?,'[]','running',1),('r2',?,'[]','done',1),('r3',?,'[]','done',1)",
      s1.id,
      s2.id,
      s1.id,
    );
    dropLookups(store);
    // r1 has a few early events followed by many events of other runs in the same conversation.
    // One transaction, and a type that is not also archived as a history file: 2,100 archived
    // events took 60 s in the full suite and slowed its timing tests.
    store.transaction(() => {
      for (let i = 0; i < 5; i++) store.event(s1.id, 'r1', 'diagnostic', { i });
      for (let i = 0; i < 2100; i++) store.event(s1.id, i % 2 ? null : 'r3', 'diagnostic', { i });
    });
    store.close();
    store = new Store(dir);
    // An event naming r1 from another conversation never belongs to r1's snapshot.
    store.event(s2.id, 'r1', 'diagnostic', { stray: true });
    store.transaction(() => {
      for (let i = 0; i < 30; i++) store.event(s2.id, 'r2', 'diagnostic', { i });
    });
    const liveSql =
      'SELECT type,content,created_at FROM events WHERE session_id=(SELECT session_id FROM runs WHERE id=?) AND run_id=? ORDER BY seq DESC LIMIT 20';
    // Before the backfill the old query answers, with the same rows.
    assert.equal(lookupReady(store, 'events_by_run'), false);
    for (const run of ['r1', 'r2', 'r3', 'missing'])
      assert.deepEqual(newestRunEvents(store, run), store.all(liveSql, run, run), run);
    assert.equal(newestRunEvents(store, 'r1').length, 5);
    backfillLookups(store, { tables: ['events_by_run'], batch: { events_by_run: 500 } });
    assert.ok(lookupReady(store, 'events_by_run'));
    for (const run of ['r1', 'r2', 'r3', 'missing'])
      assert.deepEqual(newestRunEvents(store, run), store.all(liveSql, run, run), run);
    assert.equal(newestRunEvents(store, 'r1').length, 5);
    const detail = store
      .all<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT e.type,e.content,e.created_at FROM events_by_run r CROSS JOIN events e ON e.seq=r.seq
         WHERE r.run_id=? AND e.run_id=r.run_id AND e.session_id=(SELECT session_id FROM runs WHERE id=?)
         ORDER BY r.seq DESC LIMIT 20`,
        'r1',
        'r1',
      )
      .map((r) => r.detail)
      .join(' | ');
    assert.match(detail, /SEARCH r USING COVERING INDEX events_by_run_run \(run_id=\?\)/);
    assert.doesNotMatch(detail, /TEMP B-TREE/);
    // The "is a run already active here" lookup in claim() uses the runs_active index.
    assert.match(
      plan(store, 'SELECT id FROM runs WHERE session_id=? AND status=?', 's', 'running'),
      /USING (COVERING )?INDEX runs_active/,
    );
  } finally {
    store.close();
  }
});

test('history_chars holds SQLite length(content) for every record, and SELECT * is unchanged', () => {
  const dir = home();
  let store = new Store(dir);
  const session = store.ensureSession('555004');
  try {
    // Text where JavaScript .length and SQLite length() differ, plus empty and long text.
    const texts = [
      'plain',
      '',
      'emoji \u{1F600}\u{1F680} x',
      '中文字符',
      'x'.repeat(100000),
      JSON.stringify({ a: 1 }),
    ];
    dropLookups(store);
    texts.forEach((content, i) =>
      archiveRecord(store, { id: `old:${i}`, sessionId: session.id, kind: 'user', content }),
    );
    store.close();
    store = new Store(dir);
    texts.forEach((content, i) =>
      archiveRecord(store, {
        id: `new:${i}`,
        sessionId: session.id,
        kind: i % 2 ? 'assistant' : 'tool_result',
        content,
      }),
    );
    const row = store.get<Record<string, unknown>>(
      "SELECT * FROM history_records WHERE id='new:0'",
    )!;
    // No new column: archived JSON files and every SELECT * reader see the same fields.
    assert.ok(!Object.keys(row).some((name) => name.includes('char')), Object.keys(row).join());
    const stored = () =>
      store.all<{ id: string; a: number | null; b: number }>(
        'SELECT h.id, c.chars a, length(h.content) b FROM history_records h LEFT JOIN history_chars c ON c.record_seq=h.seq ORDER BY h.seq',
      );
    for (const r of stored())
      if (r.id.startsWith('new:')) assert.equal(r.a, r.b, r.id);
      else assert.equal(r.a, null, r.id);
    const oldSql = (source: string) =>
      `SELECT seq, length(content) n FROM history_records WHERE session_id IS ? AND group_id IS NULL
      AND seq>=? AND seq<=? AND seq<? AND ${source} ORDER BY seq DESC LIMIT 500`;
    const newSql = (source: string) =>
      `SELECT seq, COALESCE((SELECT chars FROM history_chars WHERE record_seq=history_records.seq),
        length(content)) n FROM history_records INDEXED BY history_maintenance
      WHERE session_id IS ? AND group_id IS NULL
      AND seq>=? AND seq<=? AND seq<? AND ${source} ORDER BY seq DESC LIMIT 500`;
    // The walk reads only history_maintenance entries; the text is read only when no count is stored.
    assert.match(
      plan(store, newSql(MEMORY_REVIEW_SOURCE), session.id, 0, 1e9, 1e9),
      /SEARCH history_records USING INDEX history_maintenance \(session_id=\? AND group_id=\? AND seq>\? AND seq<\?\)/,
    );
    const compare = () => {
      for (const source of [CONSOLIDATION_SOURCE, MEMORY_REVIEW_SOURCE, '1'])
        for (const [from, to, before] of [
          [0, 1e9, 1e9],
          [3, 10, 9],
          [0, 1e9, 5],
        ])
          assert.deepEqual(
            store.all(newSql(source), session.id, from, to, before),
            store.all(oldSql(source), session.id, from, to, before),
          );
    };
    compare();
    const first = backfillLookups(store, {
      tables: ['history_chars'],
      batch: { history_chars: 3 },
      maxBatches: 1,
    });
    assert.equal(first.history_chars!.complete, false);
    compare();
    const rest = backfillLookups(store, { tables: ['history_chars'], batch: { history_chars: 3 } });
    assert.equal(first.history_chars!.inserted + rest.history_chars!.inserted, texts.length);
    for (const r of stored()) assert.equal(r.a, r.b, r.id);
    compare();
  } finally {
    store.close();
  }
});

test('clawstrum maintenance backfill-lookups completes every lookup table and is resumable', async (t) => {
  const f = fixture(t);
  saveConfig(f.home, f.config);
  const saved = process.env.CLAWSTRUM_HOME;
  process.env.CLAWSTRUM_HOME = f.home;
  t.after(() => {
    if (saved === undefined) delete process.env.CLAWSTRUM_HOME;
    else process.env.CLAWSTRUM_HOME = saved;
  });
  const session = f.store.ensureSession('555010');
  dropLookups(f.store);
  for (let i = 0; i < 5; i++)
    archiveRecord(f.store, {
      id: `inbound:${i}`,
      sessionId: session.id,
      kind: 'user',
      content: 'x'.repeat(i),
      counted: true,
    });
  // The command opens its own Store, which recreates the tables and starts a new backfill.
  const { log } = console;
  const out: string[] = [];
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(' '));
  try {
    await main(['maintenance', 'backfill-lookups', '--pause-ms', '0', '--max-batches', '0']);
    await main(['maintenance', 'backfill-lookups', '--pause-ms', '0']);
  } finally {
    console.log = log;
  }
  // --max-batches 0 only reports: the tables with rows to fill are not complete yet.
  const first = JSON.parse(out[0]!);
  for (const table of ['history_inbound', 'history_chars'])
    assert.equal(first[table].complete, false, table);
  const done = JSON.parse(out[1]!);
  for (const table of LOOKUP_TABLES) {
    assert.equal(done[table].complete, true, table);
    assert.ok(lookupReady(f.store, table), table);
  }
  assert.equal(done.history_inbound.inserted, 5);
  await assert.rejects(
    main(['maintenance', 'backfill-lookups', '--max-batches', 'x']),
    /--max-batches needs a whole number/,
  );
});
