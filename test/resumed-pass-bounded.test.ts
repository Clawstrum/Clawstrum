import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { ensureMemory, updateMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { consolidateMemory } from '../src/consolidation.js';

// Saved rotating passes can have hundreds of calls of backlog left. Every call saves a chunk, but
// a resumed pass that reads the whole backlog never finishes and takes every freed call. A resumed
// pass now reads only the newest chunks.

const valid = (prompt: string) => {
  const p = JSON.parse(prompt);
  return JSON.stringify({
    chunk: p.chunk,
    sections: { 'Working understanding': 'Current fact', 'Current work': '', 'Research state': '' },
    sources: p.sourceParts.map((s: any) => s.ref),
  });
};

function backlog(t: any, count = 60) {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  for (let i = 0; i < count; i++)
    archiveRecord(f.store, {
      id: `backlog-${i}`,
      sessionId: f.session.id,
      kind: 'user',
      content: `backlog ${i} `.padEnd(2000, 'x'),
      counted: true,
    });
  const config = {
    ...f.config.runtime.consolidation,
    thresholdBytes: 1,
    chunkChars: 2000,
    maxChunksPerPass: 1,
  };
  const base: any = { store: f.store, sessionId: f.session.id, force: true, rotate: true, config };
  // The saved pass: one chunk done, the rest of the backlog still ahead of the cursor.
  const saveOne = async () =>
    assert.equal(
      await consolidateMemory({ ...base, call: async ({ prompt }: any) => valid(prompt) }),
      'pending',
    );
  const resume = async (extra: any) => {
    const seen: string[] = [];
    let calls = 0;
    const rebasing: boolean[] = [];
    const result = await consolidateMemory({
      ...base,
      ...extra,
      config: { ...config, maxChunksPerPass: 100 },
      call: async ({ prompt }: any) => {
        calls++;
        const p = JSON.parse(prompt);
        rebasing.push(!!p.rebasing);
        for (const part of p.sourceParts) seen.push(part.id);
        return valid(prompt);
      },
    });
    return { result, calls, seen, rebasing };
  };
  return { f, saveOne, resume };
}

test('a resumed saved pass reads only the newest chunks of its backlog and commits', async (t) => {
  const { f, saveOne, resume } = backlog(t);
  await saveOne();
  const { result, calls, seen } = await resume({ resumed: true, tailChunks: 2 });
  assert.equal(result, 'committed');
  assert.ok(calls <= 3, `bounded calls, got ${calls}`);
  assert.ok(seen.includes('backlog-59'), 'the newest record is summarized');
  assert.ok(!seen.includes('backlog-30'), 'the middle of the backlog is not');
  const skip = f.store.get<{ content: string }>(
    "SELECT content FROM history_records WHERE kind='coverage' AND id LIKE 'consolidation-skip:%'",
  );
  assert.match(skip!.content, /A resumed pass summarized only the newest/);
  assert.match(skip!.content, /remain in raw history/);
  assert.equal(
    f.store.get('SELECT key FROM metadata WHERE key=?', `consolidation:${f.session.id}`),
    undefined,
    'the saved state is cleared when the pass commits',
  );
  // Raw history is kept: skipping changes what is summarized, never what is stored.
  const rows = f.store.get<{ n: number }>(
    "SELECT count(*) n FROM history_records WHERE id LIKE 'backlog-%'",
  );
  assert.equal(rows!.n, 60);
});

test('without the resumed flag the same saved pass reads the whole backlog (the old behaviour)', async (t) => {
  const { saveOne, resume } = backlog(t);
  await saveOne();
  const { result, calls, seen } = await resume({});
  assert.equal(result, 'committed');
  assert.ok(calls > 10, `unbounded backlog needs many calls, got ${calls}`);
  assert.ok(seen.includes('backlog-30'));
});

test('after a rebase call the rest of the run is bounded too', async (t) => {
  const { f, saveOne, resume } = backlog(t);
  await saveOne();
  // A newer memory revision makes the next run reconcile (rebase) before reading more history.
  updateMemory(f.store, f.session.id, { 'Working understanding': 'Corrected current guidance' });
  const { result, calls, seen, rebasing } = await resume({ resumed: true, tailChunks: 2 });
  assert.equal(result, 'committed');
  assert.equal(rebasing[0], true, 'the first call reconciles memory');
  assert.equal(rebasing.filter(Boolean).length, 1);
  assert.ok(calls <= 4, `one rebase call plus the bounded tail, got ${calls}`);
  assert.ok(!seen.includes('backlog-30'), 'the middle of the backlog is not read after the rebase');
});

test('a resumed pass with a small backlog skips nothing', async (t) => {
  const { f, saveOne, resume } = backlog(t, 3);
  await saveOne();
  const { result, seen } = await resume({ resumed: true, tailChunks: 3 });
  assert.equal(result, 'committed');
  assert.ok(seen.includes('backlog-2'));
  assert.equal(
    f.store.get("SELECT id FROM history_records WHERE id LIKE 'consolidation-skip:%'"),
    undefined,
  );
});
