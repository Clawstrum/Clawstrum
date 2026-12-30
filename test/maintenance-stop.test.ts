import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture } from './helpers.js';
import { Engine } from '../src/engine.js';
import { ensureMemory, memoryFile, updateMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { requestMemoryReview } from '../src/memory-review.js';
import { MaintenanceDeferred } from '../src/maintenance-budget.js';
import {
  nonRetryableClass,
  readStop,
  resumeReason,
  STOP_AFTER,
  stopKey,
} from '../src/maintenance-stop.js';

// 2026-12-27 to 2026-12-30: one channel's memory pass failed 65 times with this error, retried
// every hour, and the only alert came 48 hours in as a notice that woke nobody.
const TOO_LONG =
  'invalid_request: Prompt is too long · the request is ~1496205 tokens (limit 1000000) but this conversation is only ~718320 tokens';
const ALERT_CHANNEL = '777888';

test('only errors a retry cannot fix are counted', () => {
  assert.equal(nonRetryableClass(new Error(TOO_LONG)), 'prompt_too_long');
  assert.equal(
    nonRetryableClass(new Error('Input exceeds the maximum length of 1048576 characters.')),
    'prompt_too_long',
  );
  assert.equal(
    nonRetryableClass(new Error('invalid_request: tools.0: unknown field')),
    'invalid_request',
  );
  for (const retryable of [
    new MaintenanceDeferred('Consolidation chunk is blocked', Date.now() + 1000),
    new Error('Maintenance call budget exhausted; history and unfinished progress retained'),
    new Error('rate_limit'),
    new Error('You have hit your session limit'),
    new Error('authentication_failed'),
    new Error('fetch failed'),
    new Error('Request timed out'),
    new Error('Consolidation pass time budget reached; progress is saved'),
    new Error('Consolidation returned invalid chunk coverage or source references'),
  ])
    assert.equal(nonRetryableClass(retryable), undefined, String(retryable));
});

test('a stopped pass resumes on a new build, a new limit, smaller memory or a request', () => {
  const state = {
    class: 'prompt_too_long' as const,
    count: 3,
    lastError: TOO_LONG,
    lastAt: 1,
    stoppedAt: 1,
    build: 'abc',
    limit: 1500000,
    memoryBytes: 1000,
    memoryStamp: 'x',
  };
  const same = { build: 'abc', limit: 1500000, memoryBytes: 1000, memoryStamp: 'x' };
  assert.equal(resumeReason(state, { ...same, requestedSince: false }), undefined);
  // Memory that changed but grew does not fix a prompt that is too long.
  assert.equal(
    resumeReason(state, { ...same, memoryBytes: 1200, memoryStamp: 'y', requestedSince: false }),
    undefined,
  );
  assert.equal(resumeReason(state, { ...same, build: 'def', requestedSince: false }), 'new build');
  assert.equal(
    resumeReason(state, { ...same, limit: 400000, requestedSince: false }),
    'prompt limit changed',
  );
  assert.equal(
    resumeReason(state, { ...same, memoryBytes: 900, requestedSince: false }),
    'memory files are smaller',
  );
  assert.equal(resumeReason(state, { ...same, requestedSince: true }), 'memory review requested');
  // Another rejected request resumes on any change to the memory files.
  assert.equal(
    resumeReason(
      { ...state, class: 'invalid_request' },
      { ...same, memoryBytes: 1200, memoryStamp: 'y', requestedSince: false },
    ),
    'memory files changed',
  );
});

function setup(t: any, error: () => Error) {
  const f = fixture(t);
  f.config.runtime.maintenance.alertChannelId = ALERT_CHANNEL;
  f.config.runtime.memoryReview.enabled = false;
  f.config.runtime.consolidation.thresholdBytes = 1;
  f.config.runtime.maintenance.minIntervalMs = 0;
  const alert = f.store.ensureSession(ALERT_CHANNEL);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  updateMemory(f.store, f.session.id, { 'Research state': 'Big memory. '.repeat(2000) });
  archiveRecord(f.store, {
    id: 'src-1',
    sessionId: f.session.id,
    kind: 'user',
    content: 'Remember the result',
    counted: true,
  });
  const calls: string[] = [];
  let fail = error;
  const provider = {
    async run(request: any) {
      calls.push(request.usageScope);
      throw fail();
    },
  };
  const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
  let clock = Date.now();
  const scan = async () => {
    // Past every retry backoff (at most one hour) and the scan interval.
    clock += 2 * 3600000;
    (engine as any).consolidationRetry.clear();
    (engine as any).lastConsolidationScan = 0;
    (engine as any).scheduleConsolidation(clock);
    await Promise.all([...engine.consolidations]);
  };
  const own = () => calls.filter((scope) => scope === f.session.id).length;
  const wakes = () =>
    f.store.all<{ content: string }>(
      "SELECT content FROM inbound WHERE session_id=? AND kind='task' AND id LIKE 'maintenance-stop-wake:%'",
      alert.id,
    );
  const notices = () =>
    f.store.all<{ content: string }>(
      "SELECT content FROM outbox WHERE session_id=? AND dedupe_key LIKE 'maintenance-stop:%'",
      alert.id,
    );
  const events = (type: string) =>
    f.store.all<{ content: string }>(
      'SELECT content FROM events WHERE session_id=? AND type=?',
      f.session.id,
      type,
    );
  return {
    ...f,
    engine,
    scan,
    own,
    wakes,
    notices,
    events,
    alert,
    setError: (next: () => Error) => (fail = next),
  };
}

test('three prompt-too-long failures stop the passes, post a notice and wake the alert lead once', async (t) => {
  const f = setup(t, () => new Error(TOO_LONG));
  try {
    for (let i = 0; i < STOP_AFTER; i++) await f.scan();
    assert.equal(f.own(), STOP_AFTER);
    const state = readStop(f.store, f.session.id)!;
    assert.equal(state.class, 'prompt_too_long');
    assert.equal(state.count, STOP_AFTER);
    assert.ok(state.stoppedAt);
    assert.equal(f.events('maintenance_stopped').length, 1);
    // The alert is posted and the alert channel's lead gets a real turn, at once.
    assert.equal(f.notices().length, 1);
    assert.match(f.notices()[0]!.content, /failed 3 times in a row/);
    assert.match(f.notices()[0]!.content, /Prompt is too long/);
    assert.equal(f.wakes().length, 1);
    assert.match(f.wakes()[0]!.content, /harness alert/);
    assert.match(f.wakes()[0]!.content, /memory_review action=request/);
    // While stopped, no further call is made, however often the scan runs.
    for (let i = 0; i < 5; i++) await f.scan();
    assert.equal(f.own(), STOP_AFTER);
    // Memory that only grows does not resume it.
    updateMemory(f.store, f.session.id, { 'Research state': 'Big memory. '.repeat(2500) });
    await f.scan();
    assert.equal(f.own(), STOP_AFTER);
    // Smaller memory files let it try once; the same failure stops it again at once, without a
    // second wake inside 24 hours.
    updateMemory(f.store, f.session.id, { 'Research state': 'Small memory.' });
    await f.scan();
    assert.equal(f.own(), STOP_AFTER + 1);
    assert.match(f.events('maintenance_resumed')[0]!.content, /memory files are smaller/);
    assert.equal(f.events('maintenance_stopped').length, 2);
    await f.scan();
    assert.equal(f.own(), STOP_AFTER + 1);
    assert.equal(f.wakes().length, 1);
    assert.equal(f.notices().length, 1);
    // A memory review someone asks for resumes it too.
    requestMemoryReview(f.store, f.session.id, 'Please check memory');
    f.setError(() => new Error('rate_limit'));
    await f.scan();
    assert.equal(f.own(), STOP_AFTER + 2);
    assert.match(f.events('maintenance_resumed')[1]!.content, /memory review requested/);
    // A quota error is left to the normal backoff: it neither counts nor stops.
    const afterQuota = readStop(f.store, f.session.id)!;
    assert.equal(afterQuota.stoppedAt, undefined);
    assert.equal(afterQuota.count, STOP_AFTER + 1);
    // Memory text was never touched by the stop.
    assert.match(fs.readFileSync(memoryFile(f.store, f.session.id), 'utf8'), /Small memory\./);
  } finally {
    await f.engine.stop();
  }
});

test('errors a retry can fix never stop the passes, and a mix does not count as in a row', async (t) => {
  let n = 0;
  const f = setup(t, () =>
    ++n % 2 ? new Error(TOO_LONG) : new Error('invalid_request: tools.0: unknown field'),
  );
  try {
    for (let i = 0; i < 6; i++) await f.scan();
    assert.equal(f.own(), 6);
    assert.equal(readStop(f.store, f.session.id)?.stoppedAt, undefined);
    f.setError(() => new Error('fetch failed'));
    for (let i = 0; i < 4; i++) await f.scan();
    assert.equal(f.own(), 10);
    assert.equal(f.wakes().length, 0);
    assert.equal(f.events('maintenance_stopped').length, 0);
  } finally {
    await f.engine.stop();
  }
});

test('a pass that ends without such an error resets the count, keeping the row', async (t) => {
  const f = setup(t, () => new Error(TOO_LONG));
  try {
    await f.scan();
    await f.scan();
    assert.equal(readStop(f.store, f.session.id)!.count, 2);
    // A success path: the engine clears the count when a pass resolves.
    f.setError(() => new Error('unused'));
    (f.engine as any).consolidationRetry.clear();
    const { clearStop } = await import('../src/maintenance-stop.js');
    clearStop(f.store, f.session.id);
    const row = f.store.get<{ value: string }>(
      'SELECT value FROM metadata WHERE key=?',
      stopKey(f.session.id),
    );
    assert.ok(row, 'the row stays');
    assert.equal(JSON.parse(row.value).count, 0);
    f.setError(() => new Error(TOO_LONG));
    await f.scan();
    await f.scan();
    assert.equal(readStop(f.store, f.session.id)!.stoppedAt, undefined, 'two in a row, not three');
  } finally {
    await f.engine.stop();
  }
});
