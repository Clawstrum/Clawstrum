import test from 'node:test';
import assert from 'node:assert/strict';
import { fitPrompt } from '../src/consolidation.js';
import { GEMINI_MAINTENANCE_PROMPT_BYTES, GEMINI_MESSAGE_LIMIT_BYTES } from '../src/gemini-acp.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The shape of the prompt that blocked freeagents_sophia on 2026-12-05 (628 KB), scaled by field. */
function sophiaLike() {
  const text = (n: number, c: string) => `${c}`.repeat(n);
  return {
    rebasing: true,
    chunk: 'abc',
    sourceParts: [
      { id: 'memory:channel:1', text: text(30000, 'c') },
      { id: 'memory:shared:1', text: text(144000, 's') },
    ],
    existingCurrentMemory: { 'Research state': text(51000, 'e'), 'Current work': text(12000, 'w') },
    memoryReferences: [{ ref: 'm1', seq: 1, kind: 'x' }],
    sharedContext: text(17000, 'h'),
    groupContext: [
      { id: 'g', revision: 'r', memory: text(97000, 'g'), instructions: text(2200, 'i') },
    ],
    claimEvidence: [{ noteId: 'n', spec: text(24000, 'k') }],
    applicableInstructions: text(146000, 'a'),
    retrievedEvidence: [],
  };
}

test('fitPrompt brings a 600 KB maintenance prompt under the limit and keeps the memory and chunk id', () => {
  const payload = sophiaLike();
  assert.ok(bytes(payload) > 500_000);
  const out: any = fitPrompt(payload, GEMINI_MAINTENANCE_PROMPT_BYTES);
  assert.ok(bytes(out) <= GEMINI_MAINTENANCE_PROMPT_BYTES, `fits: ${bytes(out)}`);
  assert.deepEqual(out.existingCurrentMemory, payload.existingCurrentMemory, 'memory is never cut');
  assert.equal(out.chunk, 'abc');
  assert.equal(out.groupContext[0].instructions, '', 'the copy in applicableInstructions stays');
  assert.ok(out.contextCut.includes('applicableInstructions'));
  // A rebase never cuts the memory document it rewrites (2026-12-30); the shared one is cut.
  assert.equal(out.sourceParts[0].text, payload.sourceParts[0].text);
  assert.ok(out.sourceParts[1].text.length < payload.sourceParts[1].text.length);
  assert.equal(payload.sourceParts[1].text.length, 144000, 'the input is not changed');
});

test('fitPrompt leaves a prompt that fits, and any prompt without a limit, as it was', () => {
  const small = { chunk: 'x', sourceParts: [{ id: 'a', text: 'short' }], sharedContext: 'm' };
  assert.deepEqual(fitPrompt(small, GEMINI_MAINTENANCE_PROMPT_BYTES), small);
  const big = sophiaLike();
  assert.equal(fitPrompt(big, undefined), big);
});

test('fitPrompt never cuts the history chunk of a normal pass', () => {
  const payload: any = { ...sophiaLike(), rebasing: false };
  payload.sourceParts = [{ id: 'h1', text: 'y'.repeat(20000) }];
  const out: any = fitPrompt(payload, 100_000);
  assert.equal(out.sourceParts[0].text.length, 20000);
  assert.ok(bytes(out) <= 100_000);
});

test('the maintenance prompt limit leaves room for the instructions under the agy message limit', () => {
  assert.ok(GEMINI_MAINTENANCE_PROMPT_BYTES + 20_000 <= GEMINI_MESSAGE_LIMIT_BYTES);
});
