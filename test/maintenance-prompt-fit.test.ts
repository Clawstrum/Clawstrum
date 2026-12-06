import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { ensureMemory, updateMemory } from '../src/memory.js';
import { archiveRecord, historyPosition } from '../src/history.js';
import { consolidateMemory } from '../src/consolidation.js';

test('a pass on a message-limited provider sends prompts under the limit and still covers the history', async (t) => {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  // A big shared memory and a long record: each alone pushes the prompt over the limit.
  updateMemory(f.store, null, { 'Research state': 'Shared fact. '.repeat(12000) });
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `consolidation:${f.session.id}:coverage`,
    String(historyPosition(f.store, f.session.id)),
  );
  archiveRecord(f.store, {
    id: 'long-source',
    sessionId: f.session.id,
    kind: 'user',
    content: 'Complete source text. '.repeat(10000),
    counted: true,
  });
  const limit = 60_000;
  const sizes: number[] = [];
  const cut: unknown[] = [];
  const sourceChars: number[] = [];
  const result = await consolidateMemory({
    store: f.store,
    sessionId: f.session.id,
    config: {
      ...f.config.runtime.consolidation,
      thresholdBytes: 1,
      chunkChars: 120000,
      maxChunksPerPass: 1,
    },
    force: true,
    maxPromptBytes: limit,
    call: async ({ prompt }) => {
      sizes.push(Buffer.byteLength(prompt));
      const p = JSON.parse(prompt);
      cut.push(p.contextCut);
      sourceChars.push(p.sourceParts.reduce((n: number, part: any) => n + part.text.length, 0));
      return JSON.stringify({
        chunk: p.chunk,
        sections: { 'Working understanding': 'Fact', 'Current work': '', 'Research state': '' },
        sources: [],
      });
    },
  });
  assert.equal(result, 'pending', 'one chunk of several done, progress saved');
  assert.deepEqual(
    sizes.map((n) => n <= limit),
    [true],
    `prompt ${sizes[0]} bytes, limit ${limit}`,
  );
  assert.ok(sourceChars[0]! <= limit * 0.2, 'the chunk is smaller than chunkChars');
  assert.ok(Array.isArray(cut[0]) && (cut[0] as string[]).includes('sharedContext'));
});
