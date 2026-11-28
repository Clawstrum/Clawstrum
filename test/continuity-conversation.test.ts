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
  const build = (historyLimit = 32000, continuity?: { messages: number; share: number }) =>
    buildContext(
      f.store,
      f.store.session(f.session.id),
      f.config.accounts[0]!,
      [],
      historyLimit,
      100000,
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
  add('activity', 'later tool output');
  f.store.exec(
    'INSERT INTO metadata(key,value) VALUES(?,?)',
    `consolidation:${f.session.id}:coverage`,
    String(old.seq + 5),
  );
  assert.match(leadIn(build().prompt), /old question, already consolidated/);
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
