import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture } from './helpers.js';
import { ensureMemory, memoryFile, updateMemory } from '../src/memory.js';
import { archiveRecord, historyPosition } from '../src/history.js';
import {
  consolidateMemory,
  fitPrompt,
  restoreFoldedBlocks,
  type FoldedBlock,
} from '../src/consolidation.js';

// 2026-12-30: one channel's memory pass prompt was 3.3 MB (about 1.5M tokens, limit 1M). Its own
// memory was 1.36 MB, of which 763 KB was the claim-evidence block and 550 KB was 235 note blocks
// the harness writes; Claude and Codex passes had no prompt limit at all.
const block = (name: string, body: string) =>
  `<!-- clawstrum:${name}:start -->\n${body}\n<!-- clawstrum:${name}:end -->`;
const notes = (n: number, size: number) =>
  Array.from({ length: n }, (_, i) =>
    block(`note:n${i}`, `#### Note ${i}\n` + `Result ${i} detail. `.repeat(size)),
  ).join('\n\n');

test('Claude and Codex memory passes get a prompt limit by default', (t) => {
  const { config } = fixture(t);
  assert.equal(config.runtime.maintenance.maxPromptBytes.claude, 1500000);
  assert.equal(config.runtime.maintenance.maxPromptBytes.codex, 500000);
});

test('a rebase never cuts the memory document it rewrites, only the shared one', () => {
  const own = 'Own memory line. '.repeat(4000);
  const shared = 'Shared memory line. '.repeat(4000);
  const payload = {
    rebasing: true,
    chunk: 'c',
    sourceParts: [
      { id: 'memory:s:1', text: own },
      { id: 'memory:shared:1', text: shared },
    ],
    existingCurrentMemory: { 'Research state': 'Summary.' },
    claimEvidence: [{ big: 'x'.repeat(20000) }],
  };
  const out = fitPrompt(payload, 80000);
  assert.equal(out.sourceParts[0]!.text, own, 'the document this pass rewrites is whole');
  assert.ok(out.sourceParts[1]!.text.length < shared.length, 'the shared document is cut');
  assert.deepEqual(out.claimEvidence, []);
});

test('harness blocks are folded largest first until the prompt fits, and restored verbatim', () => {
  const claim = block(
    'claim-evidence',
    '#### Claim evidence status\n' + 'claim row. '.repeat(20000),
  );
  const research = `Model-written line one.\n\n${notes(30, 200)}\n\n${claim}`;
  const payload = {
    rebasing: false,
    chunk: 'c',
    sourceParts: [{ id: 'h1', text: 'New history.' }],
    existingCurrentMemory: {
      'Working understanding': 'Understanding.',
      'Current work': 'Work.',
      'Research state': research,
    },
  };
  const before = Buffer.byteLength(JSON.stringify(payload));
  const limit = 150000;
  assert.ok(before > limit);
  const folded = new Map<string, FoldedBlock>();
  const out = fitPrompt(payload, limit, folded);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= limit, 'fits');
  // The largest block (claim evidence) goes first; model-written text and the chunk stay whole.
  assert.ok(folded.has('claim-evidence'));
  assert.ok(folded.size < 31, 'only as many blocks as needed are folded');
  assert.match(out.existingCurrentMemory['Research state'], /^Model-written line one\./);
  assert.equal(out.sourceParts[0]!.text, 'New history.');
  assert.match(out.existingCurrentMemory['Research state'], /\[Harness block claim-evidence, /);
  // A reply that keeps the placeholders, drops one folded note and moves another gets every block
  // back in full.
  const [dropped, moved] = [...folded.keys()].filter((name) => name.startsWith('note:'));
  const reply: Record<string, string> = {
    'Working understanding': 'Understanding, condensed.',
    'Current work': 'Work.',
    'Research state': out.existingCurrentMemory['Research state'],
  };
  const stubOf = (name: string) => {
    const text = reply['Research state']!;
    const a = text.indexOf(`<!-- clawstrum:${name}:start -->`);
    const end = `<!-- clawstrum:${name}:end -->`;
    return text.slice(a, text.indexOf(end, a) + end.length);
  };
  if (dropped) reply['Research state'] = reply['Research state']!.replace(stubOf(dropped), '');
  if (moved) {
    const stub = stubOf(moved);
    reply['Research state'] = reply['Research state']!.replace(stub, '');
    reply['Working understanding'] += '\n\n' + stub;
  }
  const added = restoreFoldedBlocks(reply, folded);
  if (dropped) assert.deepEqual(added, [dropped]);
  const all = Object.values(reply).join('\n');
  for (const [name, item] of folded) {
    assert.ok(all.includes(item.original), `${name} is back in full`);
    assert.equal(all.split(`<!-- clawstrum:${name}:start -->`).length, 2, `${name} once`);
  }
  assert.ok(!all.includes('[Harness block'), 'no placeholder is left');
  if (moved) assert.ok(reply['Working understanding']!.includes(folded.get(moved)!.original));
});

test('in a rebase, a block only in the old summary may be dropped; the current one comes back', () => {
  const current = `# c\n\n## MEMORY\n\n### Working understanding\n\n### Current work\n\n${block('operational-state', 'Job 42 running. '.repeat(3000))}\n\n### Research state\n\n${block('note:keep', 'Kept note. '.repeat(3000))}\n`;
  const old = `${block('note:keep', 'Old copy. '.repeat(3000))}\n\n${block('note:gone', 'Trimmed note. '.repeat(3000))}`;
  const payload = {
    rebasing: true,
    chunk: 'c',
    sourceParts: [
      { id: 'memory:s:2', text: current },
      { id: 'memory:shared:2', text: 'shared' },
    ],
    existingCurrentMemory: { 'Research state': old },
  };
  const folded = new Map<string, FoldedBlock>();
  const out = fitPrompt(payload, 6000, folded);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 6000);
  assert.equal(folded.get('note:keep')!.required, true);
  assert.match(folded.get('note:keep')!.original, /Kept note\./, 'the current copy is kept');
  assert.equal(folded.get('note:gone')!.required, false);
  const reply = { 'Working understanding': '', 'Current work': '', 'Research state': 'Merged.' };
  assert.equal(folded.get('operational-state')!.section, 'Current work');
  assert.deepEqual(restoreFoldedBlocks(reply, folded).sort(), ['note:keep', 'operational-state']);
  assert.match(reply['Research state'], /Kept note\./);
  assert.match(reply['Current work'], /Job 42 running\./, 'back in the section it came from');
  assert.doesNotMatch(reply['Research state'], /Trimmed note|Old copy/);
});

test('a pass over the limit with big harness blocks fits and commits every block unchanged', async (t) => {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  const claim = block(
    'claim-evidence',
    '#### Claim evidence status\n' + 'claim row. '.repeat(30000),
  );
  const research = `Model-written line.\n\n${notes(40, 300)}\n\n${claim}`;
  updateMemory(f.store, f.session.id, { 'Research state': research });
  const original = fs.readFileSync(memoryFile(f.store, f.session.id), 'utf8');
  const blocks = [
    ...original.matchAll(
      /<!-- clawstrum:(note:n\d+|claim-evidence):start -->[\s\S]*?<!-- clawstrum:\1:end -->/g,
    ),
  ].map((m) => m[0]);
  assert.equal(blocks.length, 41);
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `consolidation:${f.session.id}:coverage`,
    String(historyPosition(f.store, f.session.id)),
  );
  archiveRecord(f.store, {
    id: 'src-a',
    sessionId: f.session.id,
    kind: 'user',
    content: 'The run finished with accuracy 0.91.',
    counted: true,
  });
  const limit = 120000;
  const sizes: number[] = [];
  const result = await consolidateMemory({
    store: f.store,
    sessionId: f.session.id,
    config: { ...f.config.runtime.consolidation, thresholdBytes: 1, maxChunksPerPass: 4 },
    force: true,
    rotate: false,
    maxPromptBytes: limit,
    call: async ({ prompt }) => {
      sizes.push(Buffer.byteLength(prompt));
      const p = JSON.parse(prompt);
      assert.ok(p.contextCut.some((c: string) => c.startsWith('foldedHarnessBlocks:')));
      // A model that drops every placeholder and keeps only its own line.
      return JSON.stringify({
        chunk: p.chunk,
        sections: {
          'Working understanding': 'Accuracy 0.91 [source:s1]',
          'Current work': '',
          'Research state': 'Model-written line.',
        },
        sources: [],
      });
    },
  });
  assert.equal(result, 'committed');
  assert.ok(sizes.length >= 1 && sizes.every((n) => n <= limit), `prompts ${sizes} <= ${limit}`);
  const after = fs.readFileSync(memoryFile(f.store, f.session.id), 'utf8');
  // Folded blocks are back verbatim; blocks the prompt still showed in full were the model's to
  // keep or condense, as before this change.
  const events = f.store.all<{ content: string }>(
    "SELECT content FROM events WHERE type='maintenance_blocks_restored'",
  );
  assert.equal(events.length, sizes.length);
  const restored: string[] = JSON.parse(events.at(-1)!.content).addedBack;
  assert.ok(restored.includes('claim-evidence'));
  for (const name of restored) {
    const text = blocks.find((b) => b.startsWith(`<!-- clawstrum:${name}:start -->`))!;
    assert.ok(after.includes(text), `${name} unchanged in the committed memory`);
  }
  assert.match(after, /Accuracy 0\.91/);
});
