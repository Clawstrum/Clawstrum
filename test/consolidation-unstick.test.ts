import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { Engine } from '../src/engine.js';
import { ensureMemory, updateMemory, observeMemory } from '../src/memory.js';
import { archiveRecord, historyPosition } from '../src/history.js';
import { consolidateMemory, KEPT_WORK_MARKER } from '../src/consolidation.js';
import {
  ALERT_INTERVAL_MS,
  STUCK_AFTER_MS,
  stuckMaintenance,
  trackMaintenance,
} from '../src/maintenance-alert.js';
import { MaintenanceDeferred } from '../src/maintenance-budget.js';

const WORK = 'Job 7712331 is submitted. Artifact /tmp/result-7712331.csv.';
function setup(t: any) {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  updateMemory(f.store, f.session.id, { 'Current work': WORK });
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `consolidation:${f.session.id}:coverage`,
    String(historyPosition(f.store, f.session.id)),
  );
  archiveRecord(f.store, {
    id: 'long-source',
    sessionId: f.session.id,
    kind: 'user',
    content: 'Complete source text. '.repeat(1000),
    counted: true,
  });
  const key = `consolidation:${f.session.id}`;
  const config = {
    ...f.config.runtime.consolidation,
    thresholdBytes: 1,
    chunkChars: 2000,
    maxChunksPerPass: 1,
  };
  const input = { store: f.store, sessionId: f.session.id, config, force: true };
  const state = () =>
    JSON.parse(
      f.store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', key)!.value,
    );
  const setState = (patch: Record<string, unknown>) =>
    f.store.exec(
      'UPDATE metadata SET value=? WHERE key=?',
      JSON.stringify({ ...state(), ...patch }),
      key,
    );
  return { ...f, input, key, state, setState };
}
const dropping = async ({ prompt }: { prompt: string }) => {
  const p = JSON.parse(prompt);
  return JSON.stringify({
    chunk: p.chunk,
    sections: {
      'Working understanding': 'Fact',
      'Current work': 'Next step.',
      'Research state': '',
    },
    sources: [],
  });
};
const countOf = (text: string, needle: string) => text.split(needle).length - 1;

test('a dropped work reference is kept on one line across chunks and never rejects', async (t) => {
  const f = setup(t);
  for (let round = 1; round <= 3; round++) {
    assert.equal(await consolidateMemory({ ...f.input, call: dropping }), 'pending');
    const saved = f.state();
    assert.equal(saved.rejections, undefined, `round ${round}: no rejection`);
    assert.equal(saved.blockedUntil, undefined);
    assert.deepEqual(Object.keys(saved.keptWork).sort(), ['/tmp/result-7712331.csv', '7712331']);
    assert.deepEqual(saved.protectedWork, {}, 'a kept reference is no longer required');
    const work: string = saved.sections['Current work'];
    assert.equal(countOf(work, KEPT_WORK_MARKER), 1, `round ${round}: one kept line`);
    assert.equal(countOf(work, '7712331'), 2, 'job id once, and once inside the artifact path');
    assert.match(work, /^Next step\./);
  }
});

test('a model that keeps the kept line does not duplicate it', async (t) => {
  const f = setup(t);
  await consolidateMemory({ ...f.input, call: dropping });
  const line = f.state().sections['Current work'];
  await consolidateMemory({
    ...f.input,
    call: async ({ prompt }) => {
      const p = JSON.parse(prompt);
      assert.deepEqual(p.requiredWorkReferences, {});
      return JSON.stringify({
        chunk: p.chunk,
        sections: { 'Working understanding': 'Fact', 'Current work': line, 'Research state': '' },
        sources: [],
      });
    },
  });
  assert.equal(countOf(f.state().sections['Current work'], KEPT_WORK_MARKER), 1);
});

test('other validation failures still reject', async (t) => {
  const f = setup(t);
  await assert.rejects(
    consolidateMemory({
      ...f.input,
      call: async ({ prompt }) => {
        const p = JSON.parse(prompt);
        return JSON.stringify({
          chunk: p.chunk,
          sections: { 'Working understanding': '', 'Current work': WORK, 'Research state': '' },
          sources: ['unknown-source'],
        });
      },
    }),
    /invalid chunk coverage/,
  );
  assert.equal(f.state().rejections, 1);
});

test('a pass saved as blocked by a dropped reference resumes on the next run', async (t) => {
  const f = setup(t);
  await assert.rejects(
    consolidateMemory({
      ...f.input,
      call: async ({ prompt }) => {
        const p = JSON.parse(prompt);
        return JSON.stringify({
          chunk: p.chunk,
          sections: { 'Working understanding': '', 'Current work': '', 'Research state': '' },
          sources: ['unknown-source'],
        });
      },
    }),
  );
  const saved = f.state();
  f.setState({
    rejections: 3,
    rejectedCursor: saved.cursor,
    rejectedOffset: saved.offset,
    blockedUntil: Date.now() + 24 * 3600000,
    blockedDelayMs: 24 * 3600000,
    blockedRejections: 3,
    lastError:
      'Error: Consolidation dropped unresolved work reference /tmp/x; retain it verbatim or retrieve explicit resolution evidence. Native session retained',
  });
  // Blocked for another reason: the backoff still applies.
  f.setState({ lastError: 'Error: Consolidation returned invalid chunk coverage' });
  await assert.rejects(consolidateMemory({ ...f.input, call: dropping }), MaintenanceDeferred);
  f.setState({
    lastError:
      'Error: Consolidation dropped unresolved work reference /tmp/x; retain it verbatim or retrieve explicit resolution evidence',
  });
  assert.equal(await consolidateMemory({ ...f.input, call: dropping }), 'pending');
  const after = f.state();
  assert.equal(after.blockedUntil, undefined);
  assert.equal(after.rejections, undefined);
  assert.ok(after.cursor > saved.cursor || after.offset > saved.offset, 'the position advanced');
  assert.match(observeMemory(f.store, f.session.id).memory, /7712331/);
});

function blockedState(f: ReturnType<typeof setup>, lastError: string, stateId = 'state-1') {
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    f.key,
    JSON.stringify({
      id: stateId,
      phase: 'processing',
      cursor: 5,
      offset: 0,
      rejections: 3,
      blockedUntil: Date.now() + 3600000,
      lastError,
    }),
  );
}

test('stuckMaintenance reports a blocked pass whatever its error, dropped references included', async (t) => {
  const f = setup(t);
  f.store.exec('DELETE FROM metadata WHERE key=?', f.key);
  const now = Date.now();
  blockedState(f, 'Error: Consolidation dropped unresolved work reference /x; retain it verbatim');
  const dropped = stuckMaintenance(f.store, now);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0]!.reason, 'blocked');
  f.store.exec('DELETE FROM metadata WHERE key=?', f.key);
  blockedState(f, 'Error: Consolidation returned invalid chunk coverage');
  const found = stuckMaintenance(f.store, now);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.reason, 'blocked');
  assert.equal(found[0]!.channelId, '987654');
  // A pass with its rejections cleared (what the startup repair does) is not blocked.
  f.store.exec(
    'UPDATE metadata SET value=? WHERE key=?',
    JSON.stringify({ id: 'state-1', phase: 'processing', cursor: 5, offset: 0 }),
    f.key,
  );
  assert.deepEqual(stuckMaintenance(f.store, now), []);
});

const DROPPED_ERROR =
  'Error: Consolidation dropped unresolved work reference /tmp/x; retain it verbatim or retrieve explicit resolution evidence';
test('engine startup clears every dropped-reference block and its retry backoff, keeping all rows', async (t) => {
  const f = setup(t);
  const other = f.store.ensureSession('333444');
  const kept = f.store.ensureSession('555666');
  f.store.exec('DELETE FROM metadata WHERE key=?', f.key);
  blockedState(f, DROPPED_ERROR);
  const blocked = (id: string, lastError: string) =>
    f.store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?)',
      `consolidation:${id}`,
      JSON.stringify({
        id: 'p-' + id,
        phase: 'processing',
        cursor: 9,
        offset: 3,
        rejections: 4,
        rejectedCursor: 9,
        rejectedOffset: 3,
        blockedUntil: Date.now() + 3600000,
        lastError,
      }),
    );
  blocked(other.id, DROPPED_ERROR);
  blocked(kept.id, 'Error: Consolidation returned invalid chunk coverage');
  const retry = (id: string) => `maintenance-retry:${id}:rotation`;
  for (const id of [f.session.id, kept.id])
    f.store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?)',
      retry(id),
      JSON.stringify({ failures: 3, retryAt: Date.now() + 86400000 }),
    );
  const row = (key: string) =>
    f.store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', key);
  const before = f.store.get<{ n: number }>('SELECT count(*) n FROM metadata')!.n;
  const keptBefore = row(`consolidation:${kept.id}`)!.value;
  const engine = new Engine(f.config, f.store, { claude: {} as any, codex: {} as any });
  try {
    for (const id of [f.session.id, other.id]) {
      const state = JSON.parse(row(`consolidation:${id}`)!.value);
      assert.equal(state.rejections, undefined, 'rejections cleared');
      assert.equal(state.blockedUntil, undefined);
      assert.equal(state.lastError, undefined);
      assert.equal(state.cursor, id === other.id ? 9 : 5, 'the position is kept');
    }
    assert.deepEqual(JSON.parse(row(retry(f.session.id))!.value), { failures: 0, retryAt: 0 });
    // A block with another cause, and its backoff, stay.
    assert.equal(row(`consolidation:${kept.id}`)!.value, keptBefore);
    assert.equal(JSON.parse(row(retry(kept.id))!.value).failures, 3);
    // No metadata row was deleted; the old values are archived.
    assert.ok(f.store.get<{ n: number }>('SELECT count(*) n FROM metadata')!.n >= before);
    const archived = f.store.all<{ content: string }>(
      "SELECT content FROM history_records WHERE kind='consolidation_block_cleared'",
    );
    assert.equal(archived.length, 2);
    assert.match(archived[0]!.content, /dropped unresolved work reference/);
    // Nothing is left for the alert to report from the cleared passes.
    assert.deepEqual(
      stuckMaintenance(f.store, Date.now()).map((s) => s.sessionId),
      [kept.id],
    );
  } finally {
    await engine.stop();
  }
});

async function firstPassScope(
  t: any,
  attempts: (ids: { older: string; newer: string }) => Record<string, number>,
) {
  const f = fixture(t);
  const newer = f.store.ensureSession('222333');
  f.store.exec('UPDATE sessions SET created_at=? WHERE id=?', 1000, f.session.id);
  f.store.exec('UPDATE sessions SET created_at=? WHERE id=?', 2000, newer.id);
  ensureMemory(f.store, null);
  for (const id of [f.session.id, newer.id]) {
    ensureMemory(f.store, id);
    archiveRecord(f.store, {
      id: 'src-' + id,
      sessionId: id,
      kind: 'user',
      content: 'Remember the result',
      counted: true,
    });
  }
  f.config.runtime.memoryReview.enabled = false;
  f.config.runtime.consolidation.thresholdBytes = 1;
  f.config.runtime.maintenance.minIntervalMs = 0;
  for (const [id, at] of Object.entries(attempts({ older: f.session.id, newer: newer.id })))
    f.store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?)',
      `maintenance-attempt:${id}`,
      String(at),
    );
  const scopes: string[] = [];
  const provider = {
    async run(request: any) {
      scopes.push(request.usageScope);
      return '{bad json';
    },
  };
  const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
  try {
    engine.tick();
    await Promise.all([...engine.consolidations]);
  } finally {
    await engine.stop();
  }
  return { first: scopes[0], older: f.session.id, newer: newer.id, f };
}

test('the scan starts the pass that has waited longest, not the newest session', async (t) => {
  const r = await firstPassScope(t, ({ newer }) => ({ [newer]: Date.now() - 1000 }));
  assert.equal(r.first, r.older, 'the older session never had an attempt, so it goes first');
  const attempt = r.f.store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    `maintenance-attempt:${r.older}`,
  );
  assert.ok(Number(attempt!.value) > Date.now() - 60000, 'the start is recorded');
});
test('when the older session was attempted more recently, the newer one goes first', async (t) => {
  const r = await firstPassScope(t, ({ older, newer }) => ({
    [older]: Date.now() - 1000,
    [newer]: Date.now() - 600000,
  }));
  assert.equal(r.first, r.newer);
});
test('with no attempts recorded the newest session still goes first', async (t) => {
  const r = await firstPassScope(t, () => ({}));
  assert.equal(r.first, r.newer);
});
test('stuckMaintenance reports a pass whose cursor has not moved for 24 hours while history is waiting', async (t) => {
  const f = setup(t);
  f.store.exec('DELETE FROM metadata WHERE key=?', f.key);
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    f.key,
    JSON.stringify({ id: 's2', phase: 'processing', cursor: 1, offset: 0 }),
  );
  const t0 = Date.now();
  trackMaintenance(f.store, t0);
  assert.deepEqual(stuckMaintenance(f.store, t0 + STUCK_AFTER_MS - 1000), []);
  const late = stuckMaintenance(f.store, t0 + STUCK_AFTER_MS + 1000);
  assert.equal(late.length, 1);
  assert.equal(late[0]!.reason, 'no_progress');
  // A cursor move resets the clock.
  f.store.exec(
    'UPDATE metadata SET value=? WHERE key=?',
    JSON.stringify({ id: 's2', phase: 'processing', cursor: 2, offset: 0 }),
    f.key,
  );
  trackMaintenance(f.store, t0 + STUCK_AFTER_MS + 2000);
  assert.deepEqual(stuckMaintenance(f.store, t0 + STUCK_AFTER_MS + 3000), []);
  // A finished pass (saved state removed by the pass itself) is no longer listed.
  f.store.exec('DELETE FROM metadata WHERE key=?', f.key);
  assert.deepEqual(stuckMaintenance(f.store, t0 + 10 * STUCK_AFTER_MS), []);
});

test('the engine sends one notice per stuck pass, then at most one per 24 hours', async (t) => {
  const f = setup(t);
  const alertSession = f.store.ensureSession('111222');
  f.config.runtime.maintenance.alertChannelId = '111222';
  f.store.exec('DELETE FROM metadata WHERE key=?', f.key);
  blockedState(f, 'Error: Consolidation returned invalid chunk coverage; copy chunk abc');
  const engine = new Engine(f.config, f.store, { claude: {} as any, codex: {} as any });
  const notices = () =>
    f.store.all<Record<string, unknown>>(
      "SELECT * FROM outbox WHERE dedupe_key LIKE 'maintenance-alert:%'",
    );
  const check = (at: number) => (engine as any).checkStuckMaintenance(at);
  const t0 = Date.now();
  check(t0);
  assert.equal(notices().length, 1);
  const text = JSON.stringify(notices()[0]);
  assert.match(text, /987654/);
  assert.match(text, /invalid chunk coverage/);
  assert.match(text, /stuck for/);
  assert.equal(notices()[0]!.session_id, alertSession.id);
  // Checked again soon after, and after the engine's own check interval: still one notice.
  check(t0 + 60000);
  check(t0 + 12 * 3600000);
  assert.equal(notices().length, 1);
  check(t0 + ALERT_INTERVAL_MS + 1000);
  assert.equal(notices().length, 2);
  // With no alert channel configured nothing is sent.
  f.config.runtime.maintenance.alertChannelId = '';
  check(t0 + 3 * ALERT_INTERVAL_MS);
  assert.equal(notices().length, 2);
});

test('a change of offset or processed count inside one long record is progress for the alert', async (t) => {
  const f = setup(t);
  const save = (patch: Record<string, unknown>) =>
    f.store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      f.key,
      JSON.stringify({
        id: 's3',
        phase: 'processing',
        cursor: 1,
        offset: 0,
        processed: 0,
        ...patch,
      }),
    );
  save({});
  const t0 = Date.now();
  trackMaintenance(f.store, t0);
  assert.equal(stuckMaintenance(f.store, t0 + STUCK_AFTER_MS + 1000).length, 1, 'nothing moved');
  // Same cursor, offset moved: progress, and the clock restarts at the next track.
  save({ offset: 2000, processed: 1 });
  assert.deepEqual(stuckMaintenance(f.store, t0 + STUCK_AFTER_MS + 2000), []);
  trackMaintenance(f.store, t0 + STUCK_AFTER_MS + 2000);
  assert.deepEqual(stuckMaintenance(f.store, t0 + 2 * STUCK_AFTER_MS), []);
  assert.equal(stuckMaintenance(f.store, t0 + 2 * STUCK_AFTER_MS + 5000).length, 1);
  // Same cursor and offset, only the processed count moved: also progress.
  save({ offset: 2000, processed: 2 });
  trackMaintenance(f.store, t0 + 2 * STUCK_AFTER_MS + 6000);
  assert.deepEqual(stuckMaintenance(f.store, t0 + 2 * STUCK_AFTER_MS + 7000), []);
});

test('only the first model call of a run is a pass start; later calls are marked continuation', async (t) => {
  const f = setup(t);
  const flags: boolean[] = [];
  await consolidateMemory({
    ...f.input,
    config: { ...f.input.config, maxChunksPerPass: 3 },
    call: async (request) => {
      flags.push(request.continuation);
      return dropping(request);
    },
  });
  assert.ok(flags.length >= 2, `long record gives several chunks (got ${flags.length})`);
  assert.equal(flags[0], false);
  assert.ok(flags.slice(1).every(Boolean));
  // A new run (a later scheduler start) begins with a paced call again.
  const again: boolean[] = [];
  await consolidateMemory({
    ...f.input,
    call: async (request) => {
      again.push(request.continuation);
      return dropping(request);
    },
  });
  assert.equal(again[0], false);
});
