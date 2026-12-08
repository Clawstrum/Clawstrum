import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { Engine } from '../src/engine.js';
import { Store } from '../src/store.js';
import { ALERT_INTERVAL_MS } from '../src/maintenance-alert.js';

// Stuck passes that become due at different times used to each produce a notice. The alert
// channel now gets at most one notice per 24 hours.
const ALERT_CHANNEL = '111222';
const channelAlertKey = (id: string) => `maintenance-alert:last-post:${id}`;
function setup(t: any) {
  const f = fixture(t);
  f.config.runtime.maintenance.alertChannelId = ALERT_CHANNEL;
  const target = f.store.ensureSession(ALERT_CHANNEL);
  const engineOn = (store: Store) =>
    new Engine(f.config, store, { claude: {} as any, codex: {} as any });
  const blocked = (store: Store, channelId: string, error: string) => {
    const session = store.ensureSession(channelId);
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?)',
      `consolidation:${session.id}`,
      JSON.stringify({
        id: `state-${channelId}`,
        phase: 'processing',
        cursor: 5,
        offset: 0,
        rejections: 3,
        blockedUntil: Date.now() + 3600000,
        lastError: error,
      }),
    );
    return session;
  };
  const notices = (store: Store = f.store) =>
    store.all<Record<string, unknown>>(
      "SELECT * FROM outbox WHERE dedupe_key LIKE 'maintenance-alert:%' AND dedupe_key NOT LIKE 'maintenance-alert:last-post:%'",
    );
  return { ...f, target, engineOn, blocked, notices };
}
const check = (engine: Engine, at: number) => (engine as any).checkStuckMaintenance(at);
const HALF_HOUR = 30 * 60000;

test('two passes that become due 30 minutes apart produce one notice, then the next after 24 hours', async (t) => {
  const f = setup(t);
  const engine = f.engineOn(f.store);
  const t0 = Date.now();
  f.blocked(f.store, '900001', 'Error: first pass failure');
  check(engine, t0);
  assert.equal(f.notices().length, 1);
  assert.match(JSON.stringify(f.notices()[0]), /first pass failure/);
  // The second pass is due 30 minutes later; the channel is in its quiet window.
  f.blocked(f.store, '900002', 'Error: second pass failure');
  check(engine, t0 + HALF_HOUR);
  check(engine, t0 + 6 * 3600000);
  check(engine, t0 + ALERT_INTERVAL_MS - 15 * 60000);
  assert.equal(f.notices().length, 1);
  // After 24 hours the next notice lists the second pass, and the first (due again) too.
  // (The engine itself checks at most every 10 minutes, so step past that.)
  const later = t0 + ALERT_INTERVAL_MS + 1000;
  check(engine, later);
  assert.equal(f.notices().length, 2);
  const second = JSON.stringify(f.notices()[1]);
  assert.match(second, /second pass failure/);
  assert.match(second, /first pass failure/);
  assert.match(second, /at most one such notice a day/);
  // The last post time is stored per alert channel.
  assert.equal(
    JSON.parse(
      f.store.get<{ value: string }>(
        'SELECT value FROM metadata WHERE key=?',
        channelAlertKey(ALERT_CHANNEL),
      )!.value,
    ).at,
    later,
  );
});

test('the stored post time survives an engine restart and a reopened database', async (t) => {
  const f = setup(t);
  const t0 = Date.now();
  f.blocked(f.store, '900001', 'Error: first pass failure');
  check(f.engineOn(f.store), t0);
  assert.equal(f.notices().length, 1);
  // A new engine on the same database (a restart) does not post again inside the quiet window.
  f.blocked(f.store, '900002', 'Error: second pass failure');
  check(f.engineOn(f.store), t0 + HALF_HOUR);
  assert.equal(f.notices().length, 1);
  // The same holds for a database file opened again.
  const reopened = new Store(f.home);
  t.after(() => reopened.close());
  check(f.engineOn(reopened), t0 + 2 * HALF_HOUR);
  assert.equal(f.notices(reopened).length, 1);
  check(f.engineOn(reopened), t0 + ALERT_INTERVAL_MS + 1000);
  assert.equal(f.notices(reopened).length, 2);
});

test('the first alert with no stored time posts at once', async (t) => {
  const f = setup(t);
  assert.equal(
    f.store.get('SELECT 1 FROM metadata WHERE key=?', channelAlertKey(ALERT_CHANNEL)),
    undefined,
  );
  f.blocked(f.store, '900001', 'Error: first pass failure');
  check(f.engineOn(f.store), Date.now());
  assert.equal(f.notices().length, 1);
});
