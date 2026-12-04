import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { ensureMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { consolidateMemory } from '../src/consolidation.js';
import { consolidationRequestKey } from '../src/compaction.js';
import { Engine } from '../src/engine.js';
import { memoryReviewKey } from '../src/memory-review.js';
import {
  MaintenanceDeferred,
  maintenanceBudget,
  reserveMaintenanceCall,
} from '../src/maintenance-budget.js';

// 2026-12-03: 4 saved memory reviews (in several channels) were deferred with "reserved
// for requested passes" while no consolidation-request row existed, so the reserve (6 of 96 shared
// calls) sat unused. A saved review may now use the reserve while no requested pass is waiting.
// Routine (unsaved) reviews still get limit minus reserve.

const valid = (prompt: string) => {
  const p = JSON.parse(prompt);
  return JSON.stringify({
    chunk: p.chunk,
    sections: { 'Working understanding': 'Current fact', 'Current work': '', 'Research state': '' },
    sources: p.sourceParts.map((s: any) => s.ref),
  });
};
const LIMIT = 16;
const RESERVE = 4;

function setup(t: any) {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  const other = f.store.ensureSession('555111');
  ensureMemory(f.store, other.id);
  f.config.runtime.memoryReview.enabled = true;
  f.config.runtime.memoryReview.chunkChars = 2000;
  f.config.runtime.memoryReview.maxChunksPerPass = 100;
  f.config.runtime.consolidation.daily.enabled = false;
  f.config.runtime.consolidation.requestedTailChunks = 2;
  f.config.runtime.maintenance.scanIntervalMs = 0;
  f.config.runtime.maintenance.minIntervalMs = 0;
  f.config.runtime.maintenance.maxCallsPerDay = LIMIT;
  f.config.runtime.maintenance.requestedReserve = RESERVE;
  for (let i = 0; i < 6; i++)
    archiveRecord(f.store, {
      id: `backlog-${i}`,
      sessionId: f.session.id,
      kind: 'user',
      content: `backlog ${i} `.padEnd(2000, 'x'),
      counted: true,
    });
  const requests: any[] = [];
  const provider = {
    async run(r: any) {
      requests.push(r);
      return valid(r.prompt);
    },
  };
  const engine = () =>
    new Engine(f.config, f.store, { claude: provider, codex: provider, gemini: provider } as any);
  // The whole general share (limit minus reserve) is already spent today.
  const spendGeneral = () => {
    for (let i = 0; i < LIMIT - RESERVE; i++)
      reserveMaintenanceCall(f.store, LIMIT, 'memory-reviewer', Date.now() - 3600000 + i, 0, {
        priority: true,
      });
  };
  // A review that did one chunk and was left unfinished: a saved review in progress.
  const saveOneChunk = async (sessionId: string) =>
    assert.equal(
      await consolidateMemory({
        store: f.store,
        sessionId,
        review: true,
        force: true,
        rotate: false,
        config: { ...f.config.runtime.memoryReview, thresholdBytes: 0, maxChunksPerPass: 1 },
        call: async ({ prompt }) => valid(prompt),
      }),
      'pending',
    );
  const run = async (e: Engine) => {
    e.tick(Date.now());
    await Promise.all([...e.consolidations]);
  };
  return { f, other, requests, engine, spendGeneral, saveOneChunk, run };
}

test('budget: a useReserve call may take the reserve but still waits for the pacing interval', (t) => {
  const f = fixture(t);
  const now = Date.now();
  const opts = { reserve: 2 };
  for (let i = 0; i < 6; i++) reserveMaintenanceCall(f.store, 8, 'consolidator', now + i, 0, opts);
  assert.equal(maintenanceBudget(f.store, 8, now + 7, 0, opts).available, false);
  assert.equal(
    maintenanceBudget(f.store, 8, now + 7, 0, { ...opts, useReserve: true }).available,
    true,
  );
  // Pacing is not skipped (unlike a priority call).
  assert.equal(
    maintenanceBudget(f.store, 8, now + 7, 1800000, { ...opts, useReserve: true }).available,
    false,
  );
  reserveMaintenanceCall(f.store, 8, 'memory-reviewer', now + 1800010, 1800000, {
    ...opts,
    useReserve: true,
  });
  reserveMaintenanceCall(f.store, 8, 'memory-reviewer', now + 3600020, 1800000, {
    ...opts,
    useReserve: true,
  });
  // The limit itself is unchanged.
  assert.throws(
    () =>
      reserveMaintenanceCall(f.store, 8, 'memory-reviewer', now + 5400030, 1800000, {
        ...opts,
        useReserve: true,
      }),
    /budget exhausted/,
  );
});

test('budget: the deferral message names saved reviews and that no request must be waiting', (t) => {
  const f = fixture(t);
  const now = Date.now();
  for (let i = 0; i < 6; i++)
    reserveMaintenanceCall(f.store, 8, 'consolidator', now + i, 0, { reserve: 2 });
  assert.throws(
    () => reserveMaintenanceCall(f.store, 8, 'consolidator', now + 7, 0, { reserve: 2 }),
    (e: any) =>
      e instanceof MaintenanceDeferred &&
      /reserved for requested passes and saved reviews/.test(e.message) &&
      /only while no requested pass is waiting/.test(e.message),
  );
});

test('a saved review uses the reserve when no requested pass is waiting', async (t) => {
  const { f, requests, engine, spendGeneral, saveOneChunk, run } = setup(t);
  await saveOneChunk(f.session.id);
  spendGeneral();
  const e = engine();
  try {
    await run(e);
    assert.ok(requests.length >= 1, 'the saved review ran on the reserved calls');
    assert.equal(requests[0].usageScope, f.session.id);
    assert.equal(
      f.store.get('SELECT key FROM metadata WHERE key=?', memoryReviewKey(f.session.id)),
      undefined,
      'the saved review committed',
    );
    const used = f.store.all("SELECT 1 FROM metadata WHERE key='maintenance-budget:v1'");
    assert.equal(used.length, 1);
    const rows = JSON.parse(
      f.store.get<{ value: string }>(
        "SELECT value FROM metadata WHERE key='maintenance-budget:v1'",
      )!.value,
    );
    assert.ok(rows.length <= LIMIT, `limit unchanged, got ${rows.length} of ${LIMIT}`);
  } finally {
    await e.stop();
  }
});

test('a saved review does not take the reserve while a requested pass is waiting', async (t) => {
  const { f, other, requests, engine, spendGeneral, saveOneChunk, run } = setup(t);
  await saveOneChunk(f.session.id);
  spendGeneral();
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    consolidationRequestKey(other.id),
    JSON.stringify({ reason: 'compaction' }),
  );
  const e = engine();
  try {
    await run(e);
    assert.ok(
      !requests.some((r) => r.usageScope === f.session.id),
      'the saved review waited for the requested pass',
    );
    assert.ok(
      f.store.get('SELECT key FROM metadata WHERE key=?', memoryReviewKey(f.session.id)),
      'the saved review is still saved',
    );
  } finally {
    await e.stop();
  }
});

test('a routine (unsaved) review cannot use the reserve', async (t) => {
  const { f, requests, engine, spendGeneral, run } = setup(t);
  // Due routine review (new user activity), no saved state.
  assert.equal(
    f.store.get('SELECT key FROM metadata WHERE key=?', memoryReviewKey(f.session.id)),
    undefined,
  );
  spendGeneral();
  const e = engine();
  try {
    await run(e);
    assert.equal(requests.length, 0, 'no call was made from the reserve');
  } finally {
    await e.stop();
  }
});
