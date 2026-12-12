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
