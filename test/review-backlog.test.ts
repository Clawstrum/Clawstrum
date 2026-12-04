import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { ensureMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { consolidateMemory } from '../src/consolidation.js';
import { Engine } from '../src/engine.js';
import { memoryReviewKey, reviewCoverage } from '../src/memory-review.js';

// 2026-12-02: 8 saved consistency reviews (in several channels) had 1 to 13 calls of
// backlog each and made no progress for 1.5 to 3 days. Two causes: a saved review read its whole
// backlog (only rotating, requested and daily passes were bounded), and the engine's
// "saved pass goes first" order looked only at rotating passes, so 79 channels' small reviews took
// every shared call ahead of the saved reviews.

const valid = (prompt: string) => {
  const p = JSON.parse(prompt);
  return JSON.stringify({
    chunk: p.chunk,
    sections: { 'Working understanding': 'Current fact', 'Current work': '', 'Research state': '' },
    sources: p.sourceParts.map((s: any) => s.ref),
  });
};
const DAY = 86400000;
// Fake clocks start tomorrow (UTC) so the engine's real-clock retry timers never block them.
const base = Math.ceil(Date.now() / DAY) * DAY + DAY;
const at = (hour: number) => base + hour * 3600000;

function setup(t: any, opts: { sessions?: string[]; count?: number } = {}) {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  f.config.runtime.memoryReview.enabled = true;
  f.config.runtime.memoryReview.chunkChars = 2000;
  f.config.runtime.memoryReview.maxChunksPerPass = 100;
  f.config.runtime.consolidation.daily.enabled = false;
  f.config.runtime.maintenance.scanIntervalMs = 0;
  f.config.runtime.maintenance.minIntervalMs = 0;
  const ids = [f.session.id];
  for (const channel of opts.sessions ?? []) {
    const s = f.store.ensureSession(channel);
    ensureMemory(f.store, s.id);
    ids.push(s.id);
  }
  for (let i = 0; i < (opts.count ?? 60); i++)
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
  const reviewConfig = () => ({ ...f.config.runtime.memoryReview, thresholdBytes: 0 });
  // A review that did one chunk and was left unfinished (a saved review in progress).
  const saveOneChunk = async (sessionId: string) =>
    assert.equal(
      await consolidateMemory({
        store: f.store,
        sessionId,
        review: true,
        force: true,
        rotate: false,
        config: { ...reviewConfig(), maxChunksPerPass: 1 },
        call: async ({ prompt }) => valid(prompt),
      }),
      'pending',
    );
  const resume = async (extra: any) => {
    const seen: string[] = [];
    let calls = 0;
    const result = await consolidateMemory({
      store: f.store,
      sessionId: f.session.id,
      review: true,
      force: true,
      rotate: false,
      config: reviewConfig(),
      ...extra,
      call: async ({ prompt }: any) => {
        calls++;
        for (const part of JSON.parse(prompt).sourceParts) seen.push(part.id);
        return valid(prompt);
      },
    });
    return { result, calls, seen };
  };
  const run = async (e: Engine, now: number) => {
    e.tick(now);
    await Promise.all([...e.consolidations]);
  };
  return { f, ids, requests, engine, saveOneChunk, resume, run };
}

test('a resumed saved review reads only the newest chunks of its backlog and commits', async (t) => {
  const { f, saveOneChunk, resume } = setup(t);
  await saveOneChunk(f.session.id);
  const { result, calls, seen } = await resume({ resumed: true, tailChunks: 2 });
  assert.equal(result, 'committed');
  assert.ok(calls <= 3, `bounded calls, got ${calls}`);
  assert.ok(seen.includes('backlog-59'), 'the newest record is reviewed');
  assert.ok(!seen.includes('backlog-30'), 'the middle of the backlog is not');
  const skip = f.store.get<{ content: string }>(
    "SELECT content FROM history_records WHERE kind='coverage' AND id LIKE 'consolidation-skip:%'",
  );
  assert.match(
    skip!.content,
    /A resumed consistency review checked memory against only the newest/,
  );
  assert.match(skip!.content, /remain in raw history/);
  assert.equal(
    f.store.get('SELECT key FROM metadata WHERE key=?', memoryReviewKey(f.session.id)),
    undefined,
    'the saved state is cleared when the review commits',
  );
  assert.ok(reviewCoverage(f.store, f.session.id) >= 60, 'coverage reaches the end of the backlog');
  // Raw history is kept: skipping changes what is reviewed, never what is stored.
  const rows = f.store.get<{ n: number }>(
    "SELECT count(*) n FROM history_records WHERE id LIKE 'backlog-%'",
  );
  assert.equal(rows!.n, 60);
});

test('a saved review that is not marked resumed reads the whole backlog (the old behaviour)', async (t) => {
  const { f, saveOneChunk, resume } = setup(t);
  await saveOneChunk(f.session.id);
  const { result, calls, seen } = await resume({});
  assert.equal(result, 'committed');
  assert.ok(calls > 10, `unbounded backlog needs many calls, got ${calls}`);
  assert.ok(seen.includes('backlog-30'));
});

test('a resumed review with a small backlog skips nothing', async (t) => {
  const { f, saveOneChunk, resume } = setup(t, { count: 3 });
  await saveOneChunk(f.session.id);
  const { result, seen } = await resume({ resumed: true, tailChunks: 3 });
  assert.equal(result, 'committed');
  assert.ok(seen.includes('backlog-2'));
  assert.equal(
    f.store.get("SELECT id FROM history_records WHERE id LIKE 'consolidation-skip:%'"),
    undefined,
  );
});

test('a fresh review (no saved state) is not bounded by the resumed rule', async (t) => {
  const { resume } = setup(t, { count: 20 });
  const { result, calls } = await resume({ tailChunks: 2 });
  assert.equal(result, 'committed');
  assert.ok(calls >= 20, `a fresh review reads everything after the last coverage, got ${calls}`);
});

test('the engine bounds a saved review of a big backlog, so it finishes in a few calls', async (t) => {
  const { f, requests, engine, saveOneChunk, run } = setup(t);
  await saveOneChunk(f.session.id);
  f.config.runtime.consolidation.requestedTailChunks = 2;
  const e = engine();
  try {
    await run(e, at(2));
    assert.ok(requests.length >= 1);
    assert.ok(requests.length <= 3, `bounded engine calls, got ${requests.length}`);
    assert.equal(
      f.store.get('SELECT key FROM metadata WHERE key=?', memoryReviewKey(f.session.id)),
      undefined,
      'the saved review committed',
    );
    assert.equal(
      f.store.all("SELECT seq FROM events WHERE type='memory_review_completed'").length,
      1,
    );
  } finally {
    await e.stop();
  }
});

test('a saved review goes ahead of a routine review of a channel that has waited longer', async (t) => {
  const { f, ids, requests, engine, saveOneChunk, run } = setup(t, { sessions: ['555111'] });
  await saveOneChunk(ids[0]!);
  // The other channel has new user activity, so its routine review is due, and it never had an
  // attempt, so by waiting time alone it would go first.
  archiveRecord(f.store, {
    id: 'other-user',
    sessionId: ids[1]!,
    kind: 'user',
    content: 'A correction in another channel',
    counted: true,
  });
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `maintenance-attempt:${ids[0]}`,
    String(Date.now()),
  );
  const e = engine();
  try {
    await run(e, at(2));
    assert.equal(requests[0].usageScope, ids[0], 'the saved review started first');
  } finally {
    await e.stop();
  }
});
