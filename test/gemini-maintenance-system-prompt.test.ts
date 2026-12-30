import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './helpers.js';
import { accountSchema } from '../src/account-schema.js';
import { ensureMemory, updateMemory } from '../src/memory.js';
import { archiveRecord, historyPosition } from '../src/history.js';
import { consolidateMemory } from '../src/consolidation.js';
import { Engine } from '../src/engine.js';
import {
  GEMINI_MAINTENANCE_PROMPT_BYTES,
  GEMINI_MESSAGE_LIMIT_BYTES,
  GEMINI_SYSTEM_PROMPT_LIMIT_BYTES,
} from '../src/gemini-acp.js';

const bytes = (text: string) => Buffer.byteLength(text);
// The read-only part that a Gemini maintenance call carries in its system prompt starts after this line.
const HEAD = /Maintenance request, continued\.[^\n]*\n/;
const systemPart = (instructions: string) => {
  const match = HEAD.exec(instructions);
  return match ? JSON.parse(instructions.slice(match.index + match[0].length)) : undefined;
};

/** A 145 KB channel memory plus a shared memory and a history chunk. */
function longMemoryFixture(t: any) {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  updateMemory(f.store, null, { 'Research state': 'Shared fact. '.repeat(2500) });
  const memory = `MEMORY-START ${'Channel fact about run 4711. '.repeat(5000)} MEMORY-END`;
  updateMemory(f.store, f.session.id, { 'Research state': memory });
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `consolidation:${f.session.id}:coverage`,
    String(historyPosition(f.store, f.session.id)),
  );
  const said = `SOURCE-START ${'The user asked for run 4711 on partition shared. '.repeat(300)} SOURCE-END`;
  archiveRecord(f.store, {
    id: 'long-memory-input',
    sessionId: f.session.id,
    kind: 'user',
    content: said,
    counted: true,
  });
  return { f, memory, said };
}

const reply = (p: any) =>
  JSON.stringify({
    chunk: p.chunk,
    sections: { 'Working understanding': 'Fact', 'Current work': '', 'Research state': '' },
    sources: p.sourceParts.map((s: any) => s.ref),
  });

test('a Gemini memory pass with a 145 KB memory sends a message under the agy limit, with memory and chunk whole', async (t) => {
  const { f, memory, said } = longMemoryFixture(t);
  assert.ok(bytes(memory) >= 145_000, `memory is ${bytes(memory)} bytes`);
  const calls: Array<{ prompt: string; instructions: string }> = [];
  const result = await consolidateMemory({
    store: f.store,
    sessionId: f.session.id,
    config: { ...f.config.runtime.consolidation, thresholdBytes: 1 },
    force: true,
    maxPromptBytes: GEMINI_MAINTENANCE_PROMPT_BYTES,
    systemPromptBytes: GEMINI_SYSTEM_PROMPT_LIMIT_BYTES,
    call: async ({ prompt, instructions }) => {
      calls.push({ prompt, instructions });
      return reply(JSON.parse(prompt));
    },
  });
  assert.equal(result, 'committed');
  assert.ok(calls.length >= 1);
  for (const call of calls) {
    assert.ok(
      bytes(call.prompt) <= GEMINI_MAINTENANCE_PROMPT_BYTES,
      `message ${bytes(call.prompt)} bytes, limit ${GEMINI_MAINTENANCE_PROMPT_BYTES}`,
    );
    assert.ok(bytes(call.prompt) <= GEMINI_MESSAGE_LIMIT_BYTES);
    assert.ok(
      bytes(call.instructions) <= GEMINI_SYSTEM_PROMPT_LIMIT_BYTES,
      `system prompt ${bytes(call.instructions)} bytes`,
    );
    const context = systemPart(call.instructions);
    assert.ok(context, 'the read-only part is in the system prompt');
    // The existing memory is whole: its first and last words and its full length.
    assert.equal(context.existingCurrentMemory['Research state'], memory);
    assert.equal(context.contextCut, undefined, 'nothing was cut');
    const message = JSON.parse(call.prompt);
    assert.equal(message.existingCurrentMemory, undefined, 'the memory is not sent twice');
    assert.ok(message.contextInSystemPrompt.includes('existingCurrentMemory'));
    assert.equal(message.contextCut, undefined);
  }
  // The history chunk is whole across the calls: every character of the record was sent.
  const sent = calls
    .flatMap((call) => JSON.parse(call.prompt).sourceParts)
    .filter((part: any) => part.id === 'history:long-memory-input' || part.text.includes('SOURCE'))
    .map((part: any) => part.text)
    .join('');
  assert.equal(sent, said);
});

test('a Gemini memory review with a 145 KB memory also fits the message and keeps the memory whole', async (t) => {
  const { f, memory } = longMemoryFixture(t);
  const calls: Array<{ prompt: string; instructions: string }> = [];
  await consolidateMemory({
    store: f.store,
    sessionId: f.session.id,
    config: { ...f.config.runtime.memoryReview, thresholdBytes: 1 },
    review: true,
    force: true,
    maxPromptBytes: GEMINI_MAINTENANCE_PROMPT_BYTES,
    systemPromptBytes: GEMINI_SYSTEM_PROMPT_LIMIT_BYTES,
    call: async ({ prompt, instructions }) => {
      calls.push({ prompt, instructions });
      const p = JSON.parse(prompt);
      return JSON.stringify({
        chunk: p.chunk,
        sections: { 'Working understanding': 'Fact', 'Current work': '', 'Research state': '' },
        sources: [],
      });
    },
  }).catch(() => undefined);
  assert.ok(calls.length >= 1, 'the review made a call');
  const call = calls[0]!;
  assert.ok(bytes(call.prompt) <= GEMINI_MAINTENANCE_PROMPT_BYTES, `${bytes(call.prompt)} bytes`);
  const context = systemPart(call.instructions);
  assert.equal(context.existingCurrentMemory['Research state'], memory);
  assert.equal(context.contextCut, undefined);
});

test('Claude and Codex maintenance prompts are unchanged: everything in the message, plain instructions', async (t) => {
  const { f, memory } = longMemoryFixture(t);
  const calls: Array<{ prompt: string; instructions: string }> = [];
  await consolidateMemory({
    store: f.store,
    sessionId: f.session.id,
    config: { ...f.config.runtime.consolidation, thresholdBytes: 1 },
    force: true,
    call: async ({ prompt, instructions }) => {
      calls.push({ prompt, instructions });
      return reply(JSON.parse(prompt));
    },
  });
  const message = JSON.parse(calls[0]!.prompt);
  assert.equal(message.existingCurrentMemory['Research state'], memory);
  assert.equal(message.contextInSystemPrompt, undefined);
  assert.doesNotMatch(calls[0]!.instructions, HEAD);
});

test('the engine gives a Gemini-only channel with a 145 KB memory a message under 150 KB and the memory in the system prompt', async (t) => {
  const { f, memory } = longMemoryFixture(t);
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
  f.config.accounts.length = 0;
  f.config.accounts.push(
    accountSchema.parse({
      id: 'g',
      provider: 'gemini',
      home: path.join(f.home, 'g'),
      model: 'gemini-4-neon',
    }),
  );
  const requests: any[] = [];
  const claudeOrCodex: any[] = [];
  const gemini = {
    async run(r: any) {
      requests.push(r);
      return reply(JSON.parse(r.prompt));
    },
  };
  const other = {
    async run(r: any) {
      claudeOrCodex.push(r);
      return reply(JSON.parse(r.prompt));
    },
  };
  const DAY = 86400000;
  const now = (Math.ceil(Date.now() / DAY) + 1) * DAY + 5 * 3600000;
  const e = new Engine(f.config, f.store, { claude: other, codex: other, gemini } as any);
  try {
    e.tick(now);
    await Promise.all([...e.consolidations]);
    assert.equal(claudeOrCodex.length, 0, 'the pass stays on Gemini');
    assert.ok(requests.length >= 1, 'the pass ran');
    for (const r of requests) {
      assert.equal(r.account.provider, 'gemini');
      assert.equal(r.toolless, true);
      assert.ok(bytes(r.prompt) <= GEMINI_MESSAGE_LIMIT_BYTES, `message ${bytes(r.prompt)} bytes`);
      assert.ok(bytes(r.instructions) <= GEMINI_SYSTEM_PROMPT_LIMIT_BYTES);
      assert.equal(systemPart(r.instructions).existingCurrentMemory['Research state'], memory);
    }
  } finally {
    await e.stop();
  }
});
