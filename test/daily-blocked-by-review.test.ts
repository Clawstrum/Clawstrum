import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './helpers.js';
import { accountSchema } from '../src/account-schema.js';
import { ensureMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { consolidateMemory, consolidationCoverage } from '../src/consolidation.js';
import { Engine } from '../src/engine.js';
import { memoryReviewKey, requestMemoryReview } from '../src/memory-review.js';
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
  // A daily pass that was left unfinished (a saved daily pass in progress).
  const saveDaily = async (sessionId: string | null) => {
    await assert.rejects(
      consolidateMemory({
        store: f.store,
        sessionId,
        config: { ...f.config.runtime.consolidation, thresholdBytes: 0 },
        force: true,
        daily: true,
        tailChunks: 8,
        rotate: false,
        call: async () => {
          throw new MaintenanceDeferred('saved', Date.now() + 1000);
        },
      }),
      MaintenanceDeferred,
    );
    assert.equal(dailyInProgress(f.store, sessionId), true);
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
  return {
    f,
    ids,
    requests,
    engine,
    say,
    savePass,
    saveDaily,
    moveReservations,
    exhaustShared,
    run,
    used,
  };
}

const requestReview = (f: any, sessionId: string | null) => {
  f.config.runtime.memoryReview.enabled = true;
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    memoryReviewKey(sessionId),
    'requested',
  );
};
const attemptOf = (f: any, key: string) =>
  f.store.get('SELECT value FROM metadata WHERE key=?', `maintenance-attempt:${key}`)?.value;

test('a saved daily pass runs although a review of its channel is due and the shared calls are used up', async (t) => {
  const { f, ids, requests, engine, say, saveDaily, moveReservations, exhaustShared, run, used } =
    setup(t);
  say(ids[0]!, 'u1');
  await saveDaily(ids[0]!);
  requestReview(f, ids[0]!);
  exhaustShared(24);
  moveReservations(at(2));
  const e = engine();
  try {
    await run(e, at(2));
    assert.equal(requests.length, 1, 'the saved daily pass got a call');
    assert.equal(requests[0].usageScope, ids[0]);
    assert.ok(consolidationCoverage(f.store, ids[0]!) > 0, 'the pass committed');
    assert.ok(attemptOf(f, ids[0]!), 'the attempt time was written');
    moveReservations(at(2));
    assert.equal(used(24, at(2), false), 24, 'the shared calls were not touched');
    assert.equal(used(120, at(2), true), 1, 'it used one daily call');
    assert.ok(
      f.store.get('SELECT key FROM metadata WHERE key=?', memoryReviewKey(ids[0]!)),
      'the review is still waiting, nothing was deleted',
    );
  } finally {
    await e.stop();
  }
});

test('a saved daily pass runs although the review of its channel is backing off and shared calls are free', async (t) => {
  const { f, ids, requests, engine, say, saveDaily, moveReservations, run } = setup(t);
  say(ids[0]!, 'u1');
  await saveDaily(ids[0]!);
  requestReview(f, ids[0]!);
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
    assert.ok(consolidationCoverage(f.store, ids[0]!) > 0, 'the daily pass ran, not the review');
  } finally {
    await e.stop();
  }
});

test('a daily pass that is due runs although a review of its channel is due and cannot run', async (t) => {
  const { f, ids, requests, engine, say, moveReservations, exhaustShared, run } = setup(t);
  say(ids[0]!, 'u1');
  requestReview(f, ids[0]!);
  exhaustShared(24);
  moveReservations(at(5));
  const e = engine();
  try {
    await run(e, at(5));
    assert.equal(requests.length, 1);
    assert.ok(consolidationCoverage(f.store, ids[0]!) > 0);
  } finally {
    await e.stop();
  }
});

test('the shared scope runs its saved daily pass although its review is due and cannot run', async (t) => {
  const { f, ids, requests, engine, say, saveDaily, moveReservations, exhaustShared, run } =
    setup(t);
  say(ids[0]!, 'u1');
  // Give the shared scope history of its own (consolidation reads session_id IS NULL).
  archiveRecord(f.store, {
    id: 'shared-note',
    sessionId: null,
    kind: 'user',
    content: 'Run 4711 uses partition shared. shared',
    counted: true,
  });
  await saveDaily(null);
  requestReview(f, null);
  exhaustShared(24);
  moveReservations(at(2));
  const e = engine();
  try {
    await run(e, at(2));
    assert.ok(
      requests.some((r) => r.usageScope === 'shared'),
      'the shared scope got a call',
    );
    assert.ok(attemptOf(f, 'shared'), 'its attempt time was written');
  } finally {
    await e.stop();
  }
});

test('a review that can run still goes first: shared calls free, no backoff', async (t) => {
  const { f, ids, requests, engine, say, saveDaily, moveReservations, run } = setup(t);
  say(ids[0]!, 'u1');
  await saveDaily(ids[0]!);
  f.config.runtime.memoryReview.enabled = true;
  requestMemoryReview(f.store, ids[0]!, 'test review');
  moveReservations(at(2));
  const e = engine();
  try {
    await run(e, at(2));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].usageScope, ids[0]);
    assert.equal(
      dailyInProgress(f.store, ids[0]!),
      true,
      'the saved daily pass is still waiting: the review used the call',
    );
  } finally {
    await e.stop();
  }
});

test('a channel skipped for lack of calls gets no attempt time, so it stays first in line', async (t) => {
  const { f, ids, engine, say, saveDaily, moveReservations, run } = setup(t);
  say(ids[0]!, 'u1');
  await saveDaily(ids[0]!);
  // Daily calls all used.
  f.config.runtime.consolidation.daily.maxCallsPerDay = 1;
  for (let i = 0; i < 1; i++)
    reserveMaintenanceCall(f.store, 1, 'consolidator', Date.now() - 1000, 0, { daily: true });
  moveReservations(at(2));
  const e = engine();
  try {
    await run(e, at(2));
    assert.equal(attemptOf(f, ids[0]!), undefined);
    assert.equal(dailyInProgress(f.store, ids[0]!), true);
  } finally {
    await e.stop();
  }
});
