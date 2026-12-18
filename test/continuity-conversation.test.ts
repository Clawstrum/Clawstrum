import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { buildContext } from '../src/context.js';
import { archiveRecord } from '../src/history.js';
import { excludeRefusedInput } from '../src/refusals.js';

const base = Date.UTC(2026, 10, 28, 15, 0, 0);

function setup(t: any) {
  const f = fixture(t);
  let n = 0;
  const add = (kind: string, content: unknown, id = `r${++n}`) =>
    archiveRecord(f.store, {
      id,
      sessionId: f.session.id,
      kind,
      content,
      counted: true,
      at: base + n * 1000,
    });
  const person = (text: string, id?: string) =>
    add('user', { author: 'Douz', text, attachments: [] }, id);
  const build = (
    historyLimit = 32000,
    continuity?: { messages: number; share: number },
    promptLimit = 100000,
  ) =>
    buildContext(
      f.store,
      f.store.session(f.session.id),
      f.config.accounts[0]!,
      [],
      historyLimit,
      promptLimit,
      undefined,
      undefined,
      false,
      { decided: false, text: '' },
      'UTC',
      '',
      true,
      false,
      '',
      continuity,
    );
  return { f, add, person, build };
}
const leadIn = (prompt: string) => prompt.slice(prompt.indexOf('New native session'));

test('a session whose newest 100 records are tool output still gets the last person messages', (t) => {
  const { add, person, build } = setup(t);
  person('Is the plot correct?');
  add('assistant', 'Yes, the plot is correct.');
  for (let i = 0; i < 150; i++) add('activity', `tool call ${i}`);
  const text = leadIn(build().prompt);
  assert.match(text, /Part 1 of 2, recent conversation/);
  assert.match(text, /"author":"Douz","text":"Is the plot correct\?"/);
  assert.match(text, /"author":"assistant","text":"Yes, the plot is correct\."/);
  assert.match(text, /Part 2 of 2, recent work/);
  assert.match(text, /tool call 149/);
  assert.ok(text.indexOf('Part 1 of 2') < text.indexOf('Part 2 of 2'));
  // Oldest first, local timestamp.
  assert.ok(text.indexOf('Is the plot correct?') < text.indexOf('Yes, the plot is correct.'));
  assert.match(text, /"at":"2026-11-28T15:00:0\dZ|"at":"2026-11-28T15:00:0\d\+00:00"/);
});

test('messages from before the consolidation coverage point are still included', (t) => {
  const { f, person, add, build } = setup(t);
  const old = person('old question, already consolidated');
  add('activity', 'covered tool output');
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `consolidation:${f.session.id}:coverage`,
    String(old.seq + 1),
  );
  add('activity', 'uncovered tool output');
  const text = leadIn(build().prompt);
  assert.match(text, /old question, already consolidated/);
  assert.match(text, /uncovered tool output/);
  assert.doesNotMatch(text, /"content":"covered tool output"/);
});

test('CLAWSTRUM_QUIET replies, wake records and empty messages are skipped', (t) => {
  const { add, person, build } = setup(t);
  person('real question');
  add('assistant', 'real answer');
  add('assistant', 'CLAWSTRUM_QUIET');
  add('assistant', '   ');
  add('user', {
    author: 'Clawstrum research monitor',
    text: 'Harness-generated wake',
    attachments: [],
  });
  add('task', { author: 'Clawstrum research monitor', text: 'task wake' });
  const text = leadIn(build().prompt);
  assert.match(text, /real question/);
  assert.match(text, /real answer/);
  assert.doesNotMatch(text, /CLAWSTRUM_QUIET/);
  // The part-1 conversation does not carry harness wakes (scheduled-task wakes stay visible in part 2).
  const conversation = text.slice(text.indexOf('Part 1 of 2'), text.indexOf('Part 2 of 2'));
  assert.doesNotMatch(conversation, /Harness-generated wake|task wake/);
  assert.match(text, /the last 2 person messages and replies/);
});

test('a reply archived twice in a row appears once', (t) => {
  const { add, person, build } = setup(t);
  person('hello');
  add('assistant', 'same text');
  add('assistant', 'same text');
  const text = leadIn(build().prompt);
  assert.equal(text.split('same text').length - 1, 1);
});

test('refused ranges are skipped in the conversation part too', (t) => {
  const { f, add, person, build } = setup(t);
  person('ordinary earlier request', 'inbound:1');
  person('REFUSED request text', 'inbound:2');
  add('assistant', 'REFUSED request answer');
  add('activity', 'REFUSED tool output');
  person('later ordinary request', 'inbound:4');
  excludeRefusedInput(f.store, f.session.id, ['2']);
  const text = leadIn(build().prompt);
  assert.doesNotMatch(text, /REFUSED/);
  assert.match(text, /ordinary earlier request/);
  assert.match(text, /later ordinary request/);
});

test('the message count and the character budget are respected', (t) => {
  const { person, add, build } = setup(t);
  for (let i = 0; i < 20; i++) person(`question number ${i}`);
  const counted = leadIn(build(32000, { messages: 5, share: 0.6 }).prompt);
  assert.match(counted, /question number 19/);
  assert.match(counted, /question number 15/);
  assert.doesNotMatch(counted, /question number 14/);

  const { person: p2, add: a2, build: b2 } = setup(t);
  for (let i = 0; i < 30; i++) p2(`budget message ${i} ` + 'x'.repeat(300));
  for (let i = 0; i < 30; i++) a2('activity', 'work ' + i);
  const limit = 4000;
  const text = leadIn(b2(limit, { messages: 60, share: 0.5 }).prompt);
  const conversation = text.slice(text.indexOf('Part 1 of 2'), text.indexOf('Part 2 of 2'));
  assert.ok(conversation.length < limit * 0.5 + 400, `conversation ${conversation.length}`);
  assert.match(conversation, /budget message 29/);
  assert.doesNotMatch(conversation, /budget message 0 /);
  // Part 2 gets the rest of the budget.
  assert.match(text, /work 29/);
  void add;
});

test('one very long message cannot take the whole budget and the newest message is kept', (t) => {
  const { person, build } = setup(t);
  person('older short');
  person('y'.repeat(20000));
  const text = leadIn(build(8000).prompt);
  assert.match(text, /\[message truncated; read it with history\]/);
  assert.match(text, /older short|y{100}/);
  assert.doesNotMatch(text, /y{5000}/);
});

test('a session with no conversation records keeps the raw tail only', (t) => {
  const { add, build } = setup(t);
  add('activity', 'only tool output');
  const text = leadIn(build().prompt);
  assert.doesNotMatch(text, /Part 1 of 2/);
  assert.match(text, /Part 1 of 1, recent work/);
  assert.match(text, /only tool output/);
});

test('conversation can be turned off with continuity.messages 0', (t) => {
  const { person, add, build } = setup(t);
  person('a question');
  add('activity', 'tool');
  const text = leadIn(build(32000, { messages: 0, share: 0.6 }).prompt);
  assert.doesNotMatch(text, /Part 1 of 2/);
});

function workRecords(prompt: string): any[] {
  const work = prompt.split('use history to read the full interval):\n')[1] ?? '';
  return work
    .split('\n')
    .filter((line) => line.startsWith('{') && !line.startsWith('{"id":"inbound:'))
    .map((line) => JSON.parse(line));
}

test('Claude handoff keeps normalized tool blocks, provider-only text and task evidence', (t) => {
  const { f, add, build } = setup(t);
  const sessionId = f.session.id;
  const archive = (id: string, content: unknown) =>
    archiveRecord(f.store, {
      id,
      sessionId,
      kind: 'provider_message',
      source: 'native-a',
      content,
    });
  const emit = (content: unknown) => f.store.event(sessionId, 'run-a', 'activity', content);
  const call = {
    type: 'tool_use',
    id: 'same-tool-id',
    name: 'Bash',
    input: { command: 'ls results' },
  };
  const signed = { type: 'thinking', thinking: 'invisible-thought', signature: 'sealed-signature' };
  const opaque = { type: 'redacted_thinking', data: 'opaque-blob' };
  const raw = archive('claude-assistant', {
    type: 'assistant',
    session_id: 'native-a',
    message: {
      content: [signed, opaque, call, { type: 'text', text: 'Provider-only detail' }],
      usage: { input_tokens: 31415 },
    },
  });
  emit(call);
  const result = {
    type: 'tool_result',
    tool_use_id: 'same-tool-id',
    is_error: false,
    content: 'data.csv',
  };
  archive('claude-result', {
    type: 'user',
    message: { content: [result] },
    tool_use_result: { interrupted: false, exitCode: 0 },
  });
  emit(result);
  const denied = {
    type: 'tool_result',
    tool_use_id: 'refused-tool',
    is_error: true,
    content: [{ type: 'text', text: 'Tool execution refused by provider' }],
  };
  emit(denied);
  const heartbeat = { type: 'system', subtype: 'status', status: 'requesting' };
  archive('claude-heartbeat', heartbeat);
  emit(heartbeat);
  archive('claude-init', { type: 'system', subtype: 'init', tools: ['unused tool list'] });
  const task = {
    type: 'system',
    subtype: 'task_notification',
    task_id: 'task-a',
    status: 'failed',
    summary: 'Background check failed',
    output_file: 'task.log',
    usage: { total_tokens: 9887 },
  };
  archive('claude-task', task);
  emit(task);
  archive('claude-quiet', {
    type: 'assistant',
    message: { content: [{ type: 'text', text: '  CLAWSTRUM_QUIET\n' }] },
  });
  f.store.event(sessionId, 'run-a', 'partial', '  CLAWSTRUM_QUIET\n');
  archive('claude-compaction', {
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'auto' },
  });
  archive('claude-failure', {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['Provider failed'],
    usage: { input_tokens: 12023 },
  });

  const { prompt } = build();
  const records = workRecords(prompt);
  const calls = records.filter((r) => r.kind === 'tool_call');
  assert.equal(calls.length, 1);
  assert.match(calls[0].id, /^event:/);
  assert.equal(calls[0].content.input.command, 'ls results');
  const results = records.filter((r) => r.kind === 'tool_result');
  assert.deepEqual(
    results.map((r) => [r.content.status, r.content.output]),
    [
      ['completed', 'data.csv'],
      ['failed', ['Tool execution refused by provider']],
    ],
  );
  assert.deepEqual(records.find((r) => r.kind === 'tool_evidence')?.content, {
    toolId: 'same-tool-id',
    interrupted: false,
    exitCode: 0,
  });
  assert.equal(records.filter((r) => r.content?.task_id === 'task-a').length, 1);
  assert.match(prompt, /Provider-only detail/);
  assert.match(prompt, /task.log/);
  assert.match(prompt, /compact_boundary/);
  assert.match(prompt, /Provider failed/);
  assert.doesNotMatch(
    prompt,
    /CLAWSTRUM_QUIET|requesting|unused tool list|invisible-thought|sealed-signature|opaque-blob|31415|9887|12023/,
  );
  assert.equal(
    f.store.get<{ content: string }>('SELECT content FROM history_records WHERE id=?', raw.id)
      ?.content,
    raw.content,
  );
  assert.match(raw.content, /sealed-signature/);
});

test('Codex and Gemini copies use provider IDs locally and retain other native sessions', (t) => {
  const { f, build } = setup(t);
  const sessionId = f.session.id;
  const archive = (id: string, content: unknown, source: string, kind = 'provider_item') =>
    archiveRecord(f.store, { id, sessionId, kind, source, content, counted: true });
  const emit = (content: unknown) => f.store.event(sessionId, 'run-a', 'activity', content);
  const completed = {
    type: 'commandExecution',
    id: 'item_0',
    command: 'ls',
    status: 'completed',
    aggregatedOutput: 'file.csv',
    exitCode: 0,
  };
  archive('other-thread', completed, 'thread-b');
  archive(
    'different-command',
    { ...completed, command: 'pwd', aggregatedOutput: '/results' },
    'thread-c',
  );
  emit({ type: 'commandExecution', id: 'item_0', command: 'ls', status: 'inProgress' });
  emit({
    method: 'item/commandExecution/outputDelta',
    threadId: 'thread-a',
    itemId: 'item_0',
    delta: 'file.csv',
  });
  archive(
    'raw-fragment',
    { method: 'item/commandExecution/outputDelta', itemId: 'item_0', delta: 'file.csv', offset: 0 },
    'thread-a',
    'provider_partial',
  );
  archive(
    'uncaptured-fragment',
    {
      method: 'item/commandExecution/outputDelta',
      itemId: 'item_7',
      delta: 'Still running',
      offset: 0,
    },
    'thread-a',
    'provider_partial',
  );
  archive('codex-completed', completed, 'thread-a');
  emit(completed);
  archive(
    'sdk-only',
    {
      type: 'mcp_tool_call',
      id: 'item_1',
      server: 'clawstrum',
      tool: 'research_status',
      status: 'completed',
      result: {
        content: [{ type: 'text', text: 'SLURM job found' }],
        structured_content: { job: 123 },
      },
    },
    'thread-a',
  );

  emit({
    sessionUpdate: 'tool_call',
    toolCallId: 'item_0',
    kind: 'execute',
    title: 'check Gemini job',
    rawInput: { CommandLine: 'squeue' },
  });
  const gemini = {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'item_0',
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'Gemini job failed' } }],
  };
  emit(gemini);
  archive('gemini-completed', gemini, 'gemini-session');

  const records = workRecords(build().prompt);
  const codex = records.filter((r) => r.content?.type === 'commandExecution');
  assert.deepEqual(
    codex.map((r) => r.content.command),
    ['ls', 'pwd', 'ls'],
  );
  assert.ok(codex.every((r) => r.content.exitCode === 0));
  assert.equal(codex[0].id, 'other-thread');
  assert.match(codex[2].id, /^event:/);
  assert.equal(records.filter((r) => r.kind === 'tool_output').length, 1);
  assert.equal(records.find((r) => r.kind === 'tool_output').content.delta, 'Still running');
  assert.deepEqual(records.find((r) => r.id === 'sdk-only')?.content.structuredOutput, {
    job: 123,
  });
  const geminiResult = records.find((r) => r.content?.output?.[0] === 'Gemini job failed');
  assert.match(geminiResult.id, /^event:/);
  assert.equal(geminiResult.content.status, 'failed');
  assert.ok(!records.some((r) => r.id === 'gemini-completed'));
  assert.equal(
    records.find((r) => r.content?.title === 'check Gemini job').content.input.CommandLine,
    'squeue',
  );
});

test('recent work keeps complete capped records and native resume skips the lead-in', (t) => {
  const { f, add, person, build } = setup(t);
  person('Keep the exact Part 1 text');
  add('activity', 'old work '.repeat(1000), 'old-work');
  add('activity', 'focus output ' + '"\\\n'.repeat(1600) + 'tail evidence', 'long-result');
  add('interrupted', { reason: 'Provider switched', status: 0 }, 'newest');
  const context = build(2500, { messages: 5, share: 0.5 });
  const records = workRecords(context.prompt);
  assert.deepEqual(
    records.map((r) => r.id),
    ['long-result', 'newest'],
  );
  assert.match(records[0].content, /focus output.*read the full record.*tail evidence/s);
  const handoff = context.freshLeadIn(2500);
  const part1 = handoff.split('recent conversation')[1]!.split('\n')[1]!;
  const work = handoff.split('use history to read the full interval):\n')[1]!;
  assert.ok(part1.length + work.length <= 2500);
  assert.deepEqual(
    workRecords(handoff).map((r) => r.id),
    ['long-result', 'newest'],
  );
  f.store.exec(
    'UPDATE sessions SET active_account=?, remote_id=?, fingerprint=? WHERE id=?',
    f.config.accounts[0]!.id,
    'existing-native-session',
    context.fingerprint,
    f.session.id,
  );
  const resumed = build(2500, { messages: 5, share: 0.5 });
  assert.equal(resumed.resumeId, 'existing-native-session');
  assert.doesNotMatch(resumed.prompt, /New native session|focus output/);
  assert.deepEqual(
    workRecords(resumed.freshLeadIn(2500)).map((r) => r.id),
    ['long-result', 'newest'],
  );
});

test('the final prompt cap starts at a whole work record when it cuts Part 2', (t) => {
  const { add, build } = setup(t);
  for (let i = 0; i < 20; i++) add('activity', 'work-' + i + ' ' + 'x'.repeat(1500), 'work-' + i);
  const { prompt, instructions } = build(32000, undefined, 16000);
  assert.match(prompt, /^Context exceeds the configured character budget/);
  const visible = prompt.split(
    '[Excerpt truncated; read the original file for full content.]\n',
  )[1]!;
  assert.match(visible, /^\{"id":"work-/);
  assert.ok(
    visible
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .some((r) => r.id === 'work-19'),
  );
  assert.ok(prompt.length + instructions.length <= 16000);
});
