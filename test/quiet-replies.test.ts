import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.js';
import { endsWithQuietMarker, stripQuietMarker } from '../src/message-text.js';
import { fixture, settle } from './helpers.js';

test('human and mixed turns stay quiet after an actual tool reply', async (t) => {
  for (const mixed of [false, true]) {
    const f = fixture(t);
    f.enqueue('human');
    if (mixed)
      f.store.enqueue({
        id: 'wake',
        sessionId: f.session.id,
        author: 'scheduler',
        kind: 'task',
        content: 'Review result',
      });
    const provider = {
      async run() {
        const run = f.store.get<any>("SELECT id FROM runs WHERE status='running'");
        f.store.outbox(f.session.id, 'Here is the result.', { runId: run.id });
        return 'CLAWSTRUM_QUIET';
      },
    };
    const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
    engine.tick();
    await settle(engine);
    assert.deepEqual(
      f.store.all<any>('SELECT content FROM outbox').map((r) => r.content),
      ['Here is the result.'],
    );
    assert.equal(f.store.get<any>('SELECT status FROM runs').status, 'done');
  }
});

test('a quiet-only unanswered human request gets one correction, independently of research validation', async (t) => {
  for (const correct of [true, false]) {
    const f = fixture(t);
    f.config.research.enabled = false;
    let calls = 0;
    const provider = {
      async run(r: any) {
        if (calls++) {
          assert.match(r.prompt, /has no answer/);
          return correct ? 'The answer is 42.' : 'CLAWSTRUM_QUIET';
        }
        return 'CLAWSTRUM_QUIET';
      },
    };
    const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
    f.enqueue('human');
    engine.tick();
    await settle(engine);
    assert.equal(calls, 2);
    assert.equal(f.store.get<any>('SELECT status FROM runs').status, correct ? 'done' : 'failed');
    assert.equal(
      f.store.get<any>("SELECT count(*) n FROM outbox WHERE content='CLAWSTRUM_QUIET'").n,
      0,
    );
    if (correct)
      assert.equal(f.store.get<any>('SELECT content FROM outbox').content, 'The answer is 42.');
  }
});

test('marker stripping preserves inline explanations and fenced literal examples', () => {
  const text =
    'The word CLAWSTRUM_QUIET is internal.\n```text\nCLAWSTRUM_QUIET\n```\nCLAWSTRUM_QUIET\nDone.';
  assert.equal(
    stripQuietMarker(text),
    'The word CLAWSTRUM_QUIET is internal.\n```text\nCLAWSTRUM_QUIET\n```\nDone.',
  );
});

test('a marker appended as the last word or line is removed; a mention mid-text stays', () => {
  const word = 'CLAWSTRUM_QUIET';
  assert.equal(stripQuietMarker(`Done. ${word}`).trim(), 'Done.');
  assert.equal(stripQuietMarker(`Done.\t${word}  \n`).trim(), 'Done.');
  assert.equal(stripQuietMarker(`x\n\n${word}`).trim(), 'x');
  assert.equal(stripQuietMarker(word).trim(), '');
  const inline = `use \`${word}\` when nothing needs saying`;
  assert.equal(stripQuietMarker(inline), inline);
  assert.equal(stripQuietMarker(`reply \`${word}\``), `reply \`${word}\``);
  assert.equal(stripQuietMarker(`see X${word}`), `see X${word}`);
  const fenced = `Example:\n\`\`\`\nDone. ${word}`;
  assert.equal(stripQuietMarker(fenced), fenced);
});

test('an answer ending in the marker is delivered without it', async (t) => {
  const f = fixture(t);
  const provider = {
    async run() {
      return "I restarted that subagent's task after it failed. CLAWSTRUM_QUIET";
    },
  };
  const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
  f.enqueue('human');
  engine.tick();
  await settle(engine);
  assert.deepEqual(
    f.store.all<any>('SELECT content FROM outbox').map((r) => r.content),
    ["I restarted that subagent's task after it failed."],
  );
});

test('recent long messages suppress only equivalent delivered text, never a distinct answer', async (t) => {
  const progress = 'Q1: yes, the export is running. '.repeat(12);
  const recap = 'I answered both questions. Is the export running? Yes. '.repeat(8);
  for (const [first, result, delivered] of [
    [progress, recap, [progress, recap.trim()]],
    [progress, progress.replaceAll(' ', '\n'), [progress]],
    ['On it, checking now.', recap, ['On it, checking now.', recap.trim()]],
  ] as const) {
    const f = fixture(t);
    f.enqueue('human');
    const provider = {
      async run() {
        const run = f.store.get<any>("SELECT id FROM runs WHERE status='running'");
        const id = f.store.outbox(f.session.id, first, { runId: run.id });
        f.store.exec("UPDATE outbox SET status='sent' WHERE id=?", id);
        return result;
      },
    };
    const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
    engine.tick();
    await settle(engine);
    assert.deepEqual(
      f.store.all<any>('SELECT content FROM outbox ORDER BY rowid').map((r) => r.content),
      delivered,
    );
    assert.equal(f.store.get<any>('SELECT status FROM runs').status, 'done');
  }
});

test('endsWithQuietMarker detects a trailing marker outside code examples', () => {
  assert.equal(endsWithQuietMarker('Nothing was sent.\n\nCLAWSTRUM_QUIET'), true);
  assert.equal(endsWithQuietMarker('Restarted it. CLAWSTRUM_QUIET  '), true);
  assert.equal(endsWithQuietMarker('The answer is 42.'), false);
  assert.equal(endsWithQuietMarker('CLAWSTRUM_QUIET\nThe answer is 42.'), false);
  assert.equal(endsWithQuietMarker('Example:\n```\nCLAWSTRUM_QUIET'), false);
});

test('a wake answered with a nothing-sent note plus a trailing marker posts nothing; a human turn still gets the note', async (t) => {
  for (const kind of ['task', 'human'] as const) {
    const f = fixture(t);
    if (kind === 'task')
      f.store.enqueue({
        id: 'wake',
        sessionId: f.session.id,
        author: 'Clawstrum research monitor',
        kind: 'task',
        content: 'Subagent finished',
      });
    else f.enqueue('human');
    const provider = {
      async run() {
        return 'Nothing was sent to you, because you asked for one summary a day.\n\nCLAWSTRUM_QUIET';
      },
    };
    const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
    engine.tick();
    await settle(engine);
    const out = f.store.all<any>('SELECT content FROM outbox').map((r) => r.content);
    const events = f.store.all("SELECT * FROM events WHERE type='trailing_quiet_suppressed'");
    if (kind === 'task') {
      assert.deepEqual(out, []);
      assert.equal(events.length, 1);
    } else {
      assert.deepEqual(out, ['Nothing was sent to you, because you asked for one summary a day.']);
      assert.equal(events.length, 0);
    }
    await engine.stop();
  }
});
