import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './helpers.js';
import { accountSchema } from '../src/account-schema.js';
import { ensureMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { consolidateMemory, consolidationCoverage } from '../src/consolidation.js';
import { Engine } from '../src/engine.js';
import { memoryReviewKey } from '../src/memory-review.js';
import {
  MaintenanceDeferred,
  maintenanceBudget,
  reserveMaintenanceCall,
} from '../src/maintenance-budget.js';
import { dailyInProgress } from '../src/daily-consolidation.js';

const DAY = 86400000;
// Fake clocks start tomorrow (UTC) so the engine's real-clock retry timers never block them.
const base = Math.ceil(Date.now() / DAY) * DAY + DAY;
const at = (hour: number) => base + hour * 3600000;

function setup(t: any, opts: { sessions?: string[] } = {}) {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  f.config.runtime.consolidation.daily = {
    enabled: true,
    hour: 4,
    timezone: 'UTC',
    maxCallsPerDay: 120,
    tailChunks: 8,
  };
  f.config.runtime.memoryReview.enabled = false;
  f.config.runtime.maintenance.scanIntervalMs = 0;
  f.config.runtime.maintenance.minIntervalMs = 0;
  const ids = [f.session.id];
  for (const channel of opts.sessions ?? []) {
    const s = f.store.ensureSession(channel);
    ensureMemory(f.store, s.id);
    ids.push(s.id);
  }
  const requests: any[] = [];
  const provider = {
    async run(r: any) {
      requests.push(r);
      const p = JSON.parse(r.prompt);
      return JSON.stringify({
        chunk: p.chunk,
        sections: {
          'Working understanding': 'Run 4711 uses partition shared.',
          'Current work': '',
          'Research state': '',
        },
        sources: p.sourceParts.map((s: any) => s.ref),
      });
    },
  };
  const engine = () =>
    new Engine(f.config, f.store, { claude: provider, codex: provider, gemini: provider } as any);
  const say = (sessionId: string, id: string) =>
    archiveRecord(f.store, {
      id,
      sessionId,
      kind: 'user',
      content: `Run 4711 uses partition shared. ${id}`,
      counted: true,
    });
  // A pass that started as a rotating pass and was left unfinished (a saved pass in progress).
  const savePass = async (sessionId: string) => {
    await assert.rejects(
      consolidateMemory({
        store: f.store,
        sessionId,
        config: { ...f.config.runtime.consolidation, thresholdBytes: 0 },
        force: true,
        rotate: true,
        call: async () => {
          throw new MaintenanceDeferred('saved', Date.now() + 1000);
        },
      }),
      MaintenanceDeferred,
    );
    assert.ok(f.store.get('SELECT key FROM metadata WHERE key=?', `consolidation:${sessionId}`));
    assert.equal(dailyInProgress(f.store, sessionId), false);
  };
  // Reservations use the real clock; the tests tick a fake one. Move them to the fake time.
  const moveReservations = (to: number) => {
    const key = 'maintenance-budget:v1';
    const saved = f.store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', key);
    if (!saved) return;
    const rows = JSON.parse(saved.value);
    f.store.exec(
      'UPDATE metadata SET value=? WHERE key=?',
      JSON.stringify(rows.map((row: any) => ({ ...row, at: to }))),
      key,
    );
  };
  const exhaustShared = (limit: number) => {
    f.config.runtime.maintenance.maxCallsPerDay = limit;
    for (let i = 0; i < limit; i++)
      reserveMaintenanceCall(f.store, limit, 'memory-reviewer', Date.now() - 1000 + i, 0, {
        priority: true,
      });
  };
  const run = async (e: Engine, now: number) => {
    e.tick(now);
    await Promise.all([...e.consolidations]);
  };
  const used = (limit: number, now: number, daily: boolean) =>
    maintenanceBudget(f.store, limit, now, 0, daily ? { daily: true } : {}).used;
  return { f, ids, requests, engine, say, savePass, moveReservations, exhaustShared, run, used };
}

test('a saved pass in progress finishes on the daily calls when the shared calls are used up', async (t) => {
  const { f, ids, requests, engine, say, savePass, moveReservations, exhaustShared, run, used } =
    setup(t);
  say(ids[0]!, 'u1');
  await savePass(ids[0]!);
  exhaustShared(24);
  moveReservations(at(2));
  const e = engine();
  try {
    // 02:00 UTC is before the daily hour, so no daily pass is due: only the saved pass can run.
    await run(e, at(2));
    assert.equal(
      requests.length,
      1,
      'the saved pass got a call although the shared bucket is full',
    );
    assert.equal(requests[0].usageScope, ids[0]);
    assert.ok(consolidationCoverage(f.store, ids[0]!) > 0, 'the pass committed');
    assert.equal(
      f.store.get('SELECT key FROM metadata WHERE key=?', `consolidation:${ids[0]}`),
      undefined,
      'the saved state is cleared when it commits',
    );
    moveReservations(at(2));
    assert.equal(used(24, at(2), false), 24, 'the shared calls were not touched');
    assert.equal(used(120, at(2), true), 1, 'the pass used one daily call');
  } finally {
    await e.stop();
  }
});

test('with shared calls free, a saved pass uses them and leaves the daily calls alone', async (t) => {
  const { f, ids, requests, engine, say, savePass, moveReservations, run, used } = setup(t);
  say(ids[0]!, 'u1');
  await savePass(ids[0]!);
  moveReservations(at(2));
  const e = engine();
  try {
    await run(e, at(2));
    assert.equal(requests.length, 1);
    moveReservations(at(2));
    assert.equal(used(f.config.runtime.maintenance.maxCallsPerDay, at(2), false), 1);
    assert.equal(used(120, at(2), true), 0);
  } finally {
    await e.stop();
  }
});

test('a saved pass goes ahead of a routine daily pass that has waited longer', async (t) => {
  const { f, ids, requests, engine, say, savePass, run } = setup(t, { sessions: ['555111'] });
  say(ids[0]!, 'u1');
  say(ids[1]!, 'u2');
  await savePass(ids[0]!);
  // The other channel never had an attempt, so by waiting time alone it would go first.
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `maintenance-attempt:${ids[0]}`,
    String(Date.now()),
  );
  const e = engine();
  try {
    // 05:00 UTC: the daily pass of the second channel is due too.
    await run(e, at(5));
    assert.equal(requests[0].usageScope, ids[0], 'the saved pass started first');
    await run(e, at(5) + 1);
    await run(e, at(5) + 2);
    assert.deepEqual([...new Set(requests.map((r) => r.usageScope))].sort(), [...ids].sort());
  } finally {
    await e.stop();
  }
});

test('a due review that is backing off does not hold back the saved pass of the same channel', async (t) => {
  const { f, ids, requests, engine, say, savePass, moveReservations, run } = setup(t);
  say(ids[0]!, 'u1');
  await savePass(ids[0]!);
  f.config.runtime.memoryReview.enabled = true;
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    memoryReviewKey(ids[0]!),
    'requested',
  );
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `maintenance-retry:${ids[0]}:review`,
    JSON.stringify({ failures: 29, retryAt: at(2) + 3600000 }),
  );
  moveReservations(at(2));
  const e = engine();
  try {
    await run(e, at(2));
    assert.equal(requests.length, 1);
    assert.ok(consolidationCoverage(f.store, ids[0]!) > 0, 'the saved pass ran, not the review');
  } finally {
    await e.stop();
  }
});

test('a memory pass of a Gemini channel runs on an account whose provider has a maintenance model', async (t) => {
  const { f, ids, requests, engine, say, run } = setup(t);
  f.config.accounts.push(
    accountSchema.parse({
      id: 'g',
      provider: 'gemini',
      home: path.join(f.home, 'g'),
      model: 'gemini-4-neon',
      priority: 1000,
    }),
  );
  f.store.exec('UPDATE sessions SET preferred_account=? WHERE id=?', 'g', ids[0]);
  say(ids[0]!, 'u1');
  const e = engine();
  try {
    await run(e, at(5));
    assert.equal(requests.length, 1, 'the daily pass ran');
    assert.notEqual(requests[0].account.provider, 'gemini');
    assert.ok(['claude', 'codex'].includes(requests[0].account.provider));
    assert.ok(requests[0].account.model, 'the economical maintenance model is set');
    assert.notEqual(requests[0].account.model, 'gemini-4-neon');
  } finally {
    await e.stop();
  }
});

test('a Gemini-only channel keeps its own account, because no other account is allowed for it', async (t) => {
  const { f, ids, requests, engine, say, run } = setup(t);
  f.config.accounts.length = 0;
  f.config.accounts.push(
    accountSchema.parse({
      id: 'g',
      provider: 'gemini',
      home: path.join(f.home, 'g'),
      model: 'gemini-4-neon',
    }),
  );
  say(ids[0]!, 'u1');
  const e = engine();
  try {
    await run(e, at(5));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].account.provider, 'gemini');
  } finally {
    await e.stop();
  }
});
