// Lookups that cost the most time on a large NFS-hosted store:
// the Store constructor's schema transaction, claim()'s running-run check, listWatches and the
// refused-range search. Each test checks the result is unchanged and the cheaper path is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, ADDITIVE_OBJECTS } from '../src/store.js';
import { listWatches, type Watch } from '../src/watches.js';
import { archiveRecord } from '../src/history.js';
import { excludeRefusedInput, refusedRanges } from '../src/refusals.js';

function home() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-slowsql-')));
}
const plan = (store: Store, sql: string, ...params: (string | number)[]) =>
  store
    .all<{ detail: string }>('EXPLAIN QUERY PLAN ' + sql, ...params)
    .map((row) => row.detail)
    .join(' | ');

test('a new store has every additive object, and the hot lookups use an index', () => {
  const store = new Store(home());
  try {
    const names = new Set(
      store.all<{ name: string }>('SELECT name FROM sqlite_master').map((r) => r.name),
    );
    for (const name of ADDITIVE_OBJECTS) assert.ok(names.has(name), name);
    assert.match(
      plan(store, 'SELECT id FROM runs WHERE session_id=? AND status=?', 's', 'running'),
      /USING INDEX runs_active/,
    );
    assert.match(
      plan(
        store,
        "SELECT MAX(created_at) at FROM outbox WHERE session_id=? AND origin='agent'",
        's',
      ),
      /outbox_session_origin/,
    );
    assert.match(
      plan(
        store,
        'SELECT id,content,status,remote_id FROM outbox WHERE session_id=? ORDER BY created_at DESC LIMIT 10',
        's',
      ),
      /USING INDEX outbox_session \(session_id=\?\)/,
    );
    assert.match(
      plan(store, "SELECT key FROM metadata WHERE key>='watch:' AND key<'watch;' ORDER BY key"),
      /COVERING INDEX sqlite_autoindex_metadata_1/,
    );
  } finally {
    store.close();
  }
});

test('reopening a current store takes no write lock', () => {
  const dir = home();
  const first = new Store(dir);
  try {
    // Another connection holds the write lock, as the daemon does during its transactions. The
    // old constructor ran BEGIN IMMEDIATE on every open and waited out the busy timeout here.
    first.db.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    const second = new Store(dir);
    second.close();
    assert.ok(Date.now() - started < 2000, `open took ${Date.now() - started} ms`);
  } finally {
    first.db.exec('ROLLBACK');
    first.close();
  }
});

test('reopening a store that lacks a new index adds it', () => {
  const dir = home();
  const first = new Store(dir);
  first.exec('DROP INDEX runs_active');
  first.exec('DROP INDEX outbox_session_origin');
  first.close();
  const second = new Store(dir);
  try {
    const names = second
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'")
      .map((r) => r.name);
    assert.ok(names.includes('runs_active'));
    assert.ok(names.includes('outbox_session_origin'));
    assert.equal(second.get<{ version: number }>('SELECT version FROM schema_version')?.version, 6);
  } finally {
    second.close();
  }
});

function watch(id: string, sessionId: string, status: Watch['status']): Watch {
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
  };
}

test('listWatches returns what the GLOB query returned and re-reads only unfinished watches', () => {
  const store = new Store(home());
  try {
    const put = (w: Watch) =>
      store.exec(
        'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        'watch:' + w.id,
        JSON.stringify(w),
      );
    put(watch('a', 's1', 'completed'));
    put(watch('b', 's1', 'active'));
    put(watch('c', 's2', 'cancelled'));
    put(watch('d', 's2', 'timed_out'));
    // Neighbouring namespaces stay out, as they did with GLOB 'watch:*'.
    store.exec("INSERT INTO metadata(key,value) VALUES('watch-status:s1','1')");
    store.exec("INSERT INTO metadata(key,value) VALUES('watch;x','1')");
    store.exec("INSERT INTO metadata(key,value) VALUES('watcher:x','1')");
    const viaGlob = () =>
      store
        .all<{ value: string }>("SELECT value FROM metadata WHERE key GLOB 'watch:*'")
        .map((r) => JSON.parse(r.value) as Watch);
    assert.deepEqual(listWatches(store), viaGlob());
    assert.deepEqual(
      listWatches(store, 's2').map((w) => w.id),
      ['c', 'd'],
    );

    // An ended watch is not read again: a changed row value is not picked up from the cache.
    store.exec(
      "UPDATE metadata SET value=? WHERE key='watch:a'",
      JSON.stringify(watch('a', 's1', 'active')),
    );
    assert.equal(listWatches(store).find((w) => w.id === 'a')?.status, 'completed');
    // An unfinished watch is read every time, so its new state shows at once.
    put({ ...watch('b', 's1', 'completed'), checks: 7 });
    assert.equal(listWatches(store).find((w) => w.id === 'b')?.checks, 7);
    // A new watch appears and a removed one disappears.
    put(watch('e', 's3', 'active'));
    store.exec("DELETE FROM metadata WHERE key='watch:c'");
    assert.deepEqual(
      listWatches(store).map((w) => w.id),
      ['a', 'b', 'd', 'e'],
    );
  } finally {
    store.close();
  }
});

test('refusedRanges with a small LIMIT matches the old LIMIT 200 search', () => {
  const store = new Store(home());
  const session = store.ensureSession('987654');
  try {
    const add = (id: string, kind = 'user') =>
      archiveRecord(store, { id, sessionId: session.id, kind, content: id, counted: true });
    add('inbound:1');
    add('inbound:2');
    for (let i = 0; i < 30; i++) add(`provider:${i}`, 'provider_message');
    add('inbound:3');
    add('inbound:4');
    add('inbound:5');
    add('inbound:6');
    excludeRefusedInput(store, session.id, ['2']);
    excludeRefusedInput(store, session.id, ['3', '4']);
    excludeRefusedInput(store, session.id, ['6']);
    const old = () => {
      const list = JSON.parse(
        store.get<{ value: string }>(
          'SELECT value FROM metadata WHERE key=?',
          `refused-history:${session.id}`,
        )!.value,
      ) as { start: number; ids: string[] }[];
      const refused = new Set(list.flatMap((r) => r.ids));
      return list.map((r) => {
        const next = store
          .all<{
            id: string;
            seq: number;
          }>(
            "SELECT id,seq FROM history_records WHERE session_id=? AND seq>? AND id LIKE 'inbound:%' ORDER BY seq LIMIT 200",
            session.id,
            r.start,
          )
          .find((row) => !refused.has(row.id));
        return [r.start, next ? next.seq - 1 : Number.MAX_SAFE_INTEGER];
      });
    };
    const ranges = refusedRanges(store, session.id);
    assert.deepEqual(ranges, old());
    // inbound:2 is refused and inbound:3, 4 are too, so its range runs to just before inbound:5.
    const seq = (id: string) =>
      store.get<{ seq: number }>('SELECT seq FROM history_records WHERE id=?', id)!.seq;
    assert.deepEqual(ranges[0], [seq('inbound:2'), seq('inbound:5') - 1]);
    assert.deepEqual(ranges[2], [seq('inbound:6'), Number.MAX_SAFE_INTEGER]);
  } finally {
    store.close();
  }
});
