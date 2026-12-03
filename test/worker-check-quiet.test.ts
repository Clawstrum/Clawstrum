import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.js';
import { researchSchema } from '../src/research/config.js';
import { delegate } from '../src/research/workers.js';
import { researchTool } from '../src/research/tools.js';
import { fixture, settle } from './helpers.js';

const TEXT = "The subagent is fine, so I'm leaving it running.";

function enabled(t: any) {
  const f = fixture(t);
  f.config.research = researchSchema.parse({
    enabled: true,
    validation: 'off',
    workers: { minFreeMemoryMB: 0, requireContext: false },
  });
  return f;
}

/** Run one lead turn on the given input ids; `act` runs inside the provider, as the lead would. */
async function turn(
  f: ReturnType<typeof enabled>,
  inputs: Array<{ id: string; kind: 'task' | 'user' }>,
  act: (runId: string) => Promise<void>,
) {
  const provider = {
    async run() {
      const run = f.store.get<any>("SELECT id FROM runs WHERE status='running'");
      await act(run.id);
      return TEXT;
    },
  };
  const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
  for (const i of inputs)
    f.store.enqueue({
      id: i.id,
      sessionId: f.session.id,
      author: i.kind === 'task' ? 'Clawstrum research monitor' : 'owner',
      kind: i.kind,
      content: i.kind === 'task' ? 'Subagent progress check' : 'human question',
      at: Date.now(),
    });
  engine.tick();
  await settle(engine);
  await engine.stop();
  return {
    out: f.store.all<any>('SELECT content FROM outbox ORDER BY rowid').map((r) => r.content),
    suppressed: f.store.all<any>(
      "SELECT content FROM events WHERE type='worker_check_final_suppressed'",
    ),
    status: f.store.get<any>('SELECT status FROM runs').status,
  };
}
const CHECK = { id: `research:worker-check:${'x'}:1`, kind: 'task' as const };

test('worker-check run with only returned text is not delivered, and the reason is logged', async (t) => {
  const f = enabled(t);
  const r = await turn(f, [CHECK], async () => {});
  assert.deepEqual(r.out, []);
  assert.equal(r.status, 'done');
  assert.equal(r.suppressed.length, 1);
  assert.equal(JSON.parse(r.suppressed[0].content).reason, 'worker-check-no-correction');
});

test('worker-check run that called research_steer delivers its returned text', async (t) => {
  const f = enabled(t);
  const row = delegate(f.store, f.session.id, f.config, 'w', { role: 'analyst', brief: 'analyze' });
  const r = await turn(f, [CHECK], async (runId) => {
    await researchTool(
      'research_steer',
      { id: row.id, key: 'k1', message: 'stop and verify' },
      { store: f.store, config: f.config, sessionId: f.session.id, scope: 's', runId },
    );
  });
  assert.deepEqual(r.out, [TEXT]);
  assert.equal(r.suppressed.length, 0);
});

test('worker-check run that cancelled a subagent delivers its returned text', async (t) => {
  const f = enabled(t);
  const row = delegate(f.store, f.session.id, f.config, 'w', { role: 'analyst', brief: 'analyze' });
  const r = await turn(f, [CHECK], async (runId) => {
    await researchTool(
      'research_status',
      { collection: 'subagents', id: row.id, cancelWorker: true },
      { store: f.store, config: f.config, sessionId: f.session.id, scope: 's', runId },
    );
  });
  assert.equal(
    f.store.get<any>('SELECT status FROM delegations WHERE id=?', row.id).status,
    'cancelled',
  );
  assert.deepEqual(r.out, [TEXT]);
  assert.equal(r.suppressed.length, 0);
});

test('a steer made in an earlier run does not release a later worker-check run', async (t) => {
  const f = enabled(t);
  const row = delegate(f.store, f.session.id, f.config, 'w', { role: 'analyst', brief: 'analyze' });
  await researchTool(
    'research_steer',
    { id: row.id, key: 'k1', message: 'old correction' },
    { store: f.store, config: f.config, sessionId: f.session.id, scope: 's', runId: 'earlier-run' },
  );
  const r = await turn(f, [CHECK], async () => {});
  assert.deepEqual(r.out, []);
  assert.equal(r.suppressed.length, 1);
});

test('worker-check run that sent a message itself is delivered as usual', async (t) => {
  const f = enabled(t);
  const r = await turn(f, [CHECK], async (runId) => {
    f.store.outbox(f.session.id, 'Stopped the stalled subagent.', { runId });
  });
  assert.deepEqual(r.out, ['Stopped the stalled subagent.', TEXT]);
  assert.equal(r.suppressed.length, 0);
});

test('a non-worker-check wake and a worker-check batched with a person are unaffected', async (t) => {
  const wake = enabled(t);
  const a = await turn(wake, [{ id: 'T', kind: 'task' }], async () => {});
  assert.deepEqual(a.out, [TEXT]);
  assert.equal(a.suppressed.length, 0);
  const mixed = enabled(t);
  const b = await turn(mixed, [CHECK, { id: 'H', kind: 'user' }], async () => {});
  assert.deepEqual(b.out, [TEXT]);
  assert.equal(b.suppressed.length, 0);
});
