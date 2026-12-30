import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPrompt } from '../src/consolidation.js';
import {
  GEMINI_MAINTENANCE_PROMPT_BYTES,
  GEMINI_SYSTEM_PROMPT_LIMIT_BYTES,
} from '../src/gemini-acp.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const text = (n: number, c: string) => c.repeat(n);

/** A rebase prompt with a 145 KB memory. */
function largeRebase() {
  return {
    rebasing: true,
    chunk: 'abc',
    sourceParts: [
      { id: 'memory:channel:1', text: text(145000, 'c') },
      { id: 'memory:shared:1', text: text(30000, 's') },
    ],
    existingCurrentMemory: { 'Research state': text(145000, 'e') },
    memoryReferences: [{ ref: 'm1', seq: 1, kind: 'x' }],
    sharedContext: text(30000, 'h'),
    groupContext: [{ id: 'g', revision: 'r', memory: text(20000, 'g'), instructions: 'i' }],
    claimEvidence: [{ noteId: 'n', spec: text(24000, 'k') }],
    applicableInstructions: text(100000, 'a'),
    retrievedEvidence: [],
    validationError: 'previous reply had no chunk',
  };
}

test('splitPrompt puts a rebase source and the memory in the system part, uncut, and the message fits', () => {
  const payload = largeRebase();
  const { message, context } = splitPrompt(
    payload,
    GEMINI_MAINTENANCE_PROMPT_BYTES,
    GEMINI_SYSTEM_PROMPT_LIMIT_BYTES - 30000,
  );
  assert.ok(bytes(message) <= GEMINI_MAINTENANCE_PROMPT_BYTES, `message ${bytes(message)}`);
  assert.equal(message.chunk, 'abc');
  assert.equal(message.validationError, 'previous reply had no chunk');
  assert.ok(context);
  assert.deepEqual(context.existingCurrentMemory, payload.existingCurrentMemory);
  assert.deepEqual(context.sourceParts, payload.sourceParts);
  assert.equal(context.applicableInstructions, payload.applicableInstructions);
  assert.equal(context.contextCut, undefined);
  for (const key of Object.keys(context).filter((k) => k !== 'rebasing'))
    assert.ok(message.contextInSystemPrompt.includes(key), key);
});

test('splitPrompt keeps a normal pass chunk in the message and cuts only read-only context past the system limit', () => {
  const payload = {
    ...largeRebase(),
    rebasing: false,
    sourceParts: [{ id: 'history:1', text: text(20000, 'x') }],
    applicableInstructions: text(500000, 'a'),
  };
  const { message, context } = splitPrompt(payload, GEMINI_MAINTENANCE_PROMPT_BYTES, 400000);
  assert.deepEqual(message.sourceParts, payload.sourceParts, 'the history chunk stays whole');
  assert.ok(context);
  assert.ok(bytes(context) <= 400000, `system part ${bytes(context)}`);
  assert.deepEqual(context.existingCurrentMemory, payload.existingCurrentMemory);
  assert.ok(context.contextCut.includes('applicableInstructions'));
});
