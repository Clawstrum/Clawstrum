import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Engine } from '../src/engine.js';
import { Store } from '../src/store.js';
import { geminiAcpProvider } from '../src/gemini-acp.js';
import { claimOffer, postOffer, steerKey, WAITING_NOTE } from '../src/gemini-steer.js';
import { registerCoreTools, type RegisterFn } from '../src/mcp.js';
import type { Account, ProviderEvent, ProviderRequest } from '../src/types.js';
import { configSchema } from '../src/config.js';
import { fixture, ok, settle } from './helpers.js';

const agent = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));

async function until(condition: () => boolean, what = 'steering state') {
  const deadline = Date.now() + 20000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
    await delay(10);
  }
}

/** An engine whose only account is Gemini, running the real adapter against the fake agy. */
function geminiEngine(t: test.TestContext) {
  const f = fixture(t);
  const dir = path.join(f.home, 'agy');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const log = path.join(dir, 'agent.log');
  const releaseFile = path.join(dir, 'release');
  const executable = path.join(dir, 'agy');
  fs.writeFileSync(
    executable,
    `#!/bin/sh\nFAKE_ACP_SCENARIO=steerwait FAKE_ACP_LOG="${log}" FAKE_ACP_RELEASE="${releaseFile}" exec "${process.execPath}" "${agent}" "$@"\n`,
    { mode: 0o755 },
  );
  f.config.accounts.splice(0, f.config.accounts.length, {
    id: 'g',
    provider: 'gemini',
    home,
    executable,
    model: 'gemini-4-argon',
  } as Account);
  const engine = new Engine(f.config, f.store, {
    claude: ok,
    codex: ok,
    gemini: geminiAcpProvider,
  });
  const entries = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  const received = (method: string) =>
    entries()
      .filter((e) => e.received?.method === method)
      .map((e) => e.received);
  const release = () => fs.writeFileSync(releaseFile, 'go');
  const run = () =>
    f.store.get<{ id: string; logical_id: string; message_ids: string }>(
      'SELECT * FROM runs ORDER BY started_at LIMIT 1',
    )!;
  const status = (id: string) =>
    f.store.get<{ status: string; batch_id: string | null }>(
      'SELECT status,batch_id FROM inbound WHERE id=?',
      id,
    )!;
  const offer = () => {
    const row = f.store.get<{ value: string }>(
      'SELECT value FROM metadata WHERE key=?',
      steerKey(run().id),
    );
    return row
      ? (JSON.parse(row.value) as { state: string; ids: string[]; text: string })
      : undefined;
  };
  /** Start the first turn and wait until the engine holds the adapter's injector. */
  const startTurn = async () => {
    f.enqueue('m1');
    engine.tick();
    await until(() => !!engine.active.get(f.session.id)?.inject, 'the Gemini injector');
    await until(() => received('session/prompt').length === 1, 'the first prompt');
  };
  return { ...f, engine, entries, received, release, run, status, offer, startTurn };
}

/** The MCP server exactly as agy would start it: the command and environment the adapter sent. */
async function agyMcp(
  received: (m: string) => any[],
  runId: string,
  config: unknown,
  store: Store,
) {
  const server = received('session/new')[0].params.mcpServers.find(
    (s: any) => s.name === 'clawstrum',
  );
  store.exec('UPDATE runs SET config_json=? WHERE id=?', JSON.stringify(config), runId);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.resolve('src/cli.ts'), 'mcp'],
    env: {
      PATH: process.env.PATH!,
      ...Object.fromEntries(server.env.map((e: any) => [e.name, e.value])),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'agy-stand-in', version: '1' });
  await client.connect(transport);
  return client;
}
const textOf = (r: any) => (r.content as any[]).map((c) => c.text).join('\n');

test(
  'a message queued mid-turn is claimed by an ordinary tool result, marked delivered once, and not replayed',
  { timeout: 60000 },
  async (t) => {
    const g = geminiEngine(t);
    await g.startTurn();
    const runId = g.run().id;
    // The instruction travels as the session's system prompt.
    const append = g.received('session/new')[0].params._meta.antigravity.systemPrompt.append;
    assert.match(append, /check_messages/);
    assert.match(append, /quick acknowledgement/);
    g.enqueue('m2');
    g.engine.tick();
    await until(() => g.offer()?.state === 'offered', 'the offer row');
    assert.match(g.offer()!.text, /"text":"m2"/);
    assert.equal(g.status('m2').status, 'queued', 'not delivered before a claim');
    const client = await agyMcp(g.received, runId, g.config, g.store);
    t.after(() => client.close());
    const out = await client.callTool({ name: 'status', arguments: {} });
    assert.match(textOf(out), /New user input \(JSON records\)/);
    assert.match(textOf(out), /"text":"m2"/);
    assert.ok(textOf(out).includes(WAITING_NOTE));
    // Only the claim makes the adapter report the message injected.
    await until(() => g.status('m2').status === 'running', 'the injected event');
    assert.equal(g.status('m2').batch_id, g.run().logical_id);
    assert.deepEqual(g.store.unstarted(runId), []);
    assert.equal(g.offer(), undefined);
    // A second tool call carries nothing more.
    assert.ok(!textOf(await client.callTool({ name: 'status', arguments: {} })).includes('m2'));
    g.release();
    await settle(g.engine);
    g.engine.tick();
    await settle(g.engine);
    assert.equal(g.status('m1').status, 'done');
    assert.equal(g.status('m2').status, 'done');
    assert.equal(g.store.all('SELECT id FROM runs').length, 1, 'no second turn for m2');
    assert.equal(g.received('session/prompt').length, 1);
  },
);

test(
  'check_messages claims the waiting message through the same path, then reports none',
  { timeout: 60000 },
  async (t) => {
    const g = geminiEngine(t);
    await g.startTurn();
    const runId = g.run().id;
    g.enqueue('m2');
    g.engine.tick();
    await until(() => g.offer()?.state === 'offered', 'the offer row');
    const client = await agyMcp(g.received, runId, g.config, g.store);
    t.after(() => client.close());
    assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'check_messages'));
    const first = textOf(await client.callTool({ name: 'check_messages', arguments: {} }));
    assert.match(first, /"text":"m2"/);
    assert.ok(first.includes(WAITING_NOTE));
    await until(() => g.status('m2').status === 'running', 'the injected event');
    assert.equal(
      textOf(await client.callTool({ name: 'check_messages', arguments: {} })),
      'No waiting messages.',
    );
    g.release();
    await settle(g.engine);
    g.engine.tick();
    await settle(g.engine);
    assert.equal(g.status('m2').status, 'done');
    assert.equal(g.store.all('SELECT id FROM runs').length, 1);
  },
);

test(
  'check_messages and an ordinary tool racing in two MCP processes hand the message over once',
  { timeout: 60000 },
  async (t) => {
    const g = geminiEngine(t);
    await g.startTurn();
    const runId = g.run().id;
    g.enqueue('m2');
    g.engine.tick();
    await until(() => g.offer()?.state === 'offered', 'the offer row');
    const a = await agyMcp(g.received, runId, g.config, g.store);
    const b = await agyMcp(g.received, runId, g.config, g.store);
    t.after(() => Promise.all([a.close(), b.close()]));
    const results = await Promise.all([
      a.callTool({ name: 'check_messages', arguments: {} }),
      b.callTool({ name: 'status', arguments: {} }),
      a.callTool({ name: 'status', arguments: {} }),
      b.callTool({ name: 'check_messages', arguments: {} }),
    ]);
    const delivered = results.filter((r) => textOf(r).includes('"text":"m2"'));
    assert.equal(delivered.length, 1, 'exactly one tool result carries the message');
    await until(() => g.status('m2').status === 'running', 'the injected event');
    g.release();
    await settle(g.engine);
    assert.equal(g.received('session/prompt').length, 1);
    assert.equal(
      g.store.all("SELECT seq FROM events WHERE type='steered'").length,
      1,
      'the engine marked the input delivered once',
    );
  },
);

test(
  'a turn that ends before any claim withdraws the offer and the message is answered in a later turn',
  { timeout: 60000 },
  async (t) => {
    const g = geminiEngine(t);
    await g.startTurn();
    const runId = g.run().id;
    g.enqueue('m2');
    g.engine.tick();
    await until(() => g.offer()?.state === 'offered', 'the offer row');
    g.release(); // The turn ends; nobody claimed.
    await settle(g.engine);
    assert.equal(g.status('m2').status, 'queued', 'still queued, not delivered');
    assert.equal(g.offer(), undefined, 'the offer row is gone');
    assert.ok(g.store.all("SELECT seq FROM events WHERE type='live_input_rejected'").length >= 1);
    // A claim after the turn ended finds nothing.
    assert.equal(claimOffer(g.store, runId), undefined);
    g.engine.tick();
    await until(() => g.status('m2').status === 'done', 'the later turn');
    await settle(g.engine);
    assert.equal(g.received('session/prompt').length, 2, 'm2 got its own turn');
    assert.equal(g.store.all('SELECT id FROM runs').length, 2);
  },
);

test(
  'a message with an attachment is never offered; it waits for the normal path',
  { timeout: 60000 },
  async (t) => {
    const g = geminiEngine(t);
    await g.startTurn();
    g.enqueue('m2');
    g.store.exec("UPDATE inbound SET attachments='[{}]' WHERE id='m2'");
    g.engine.tick();
    await delay(150);
    assert.equal(g.offer(), undefined);
    assert.equal(g.status('m2').status, 'queued');
    g.release();
    await settle(g.engine);
    assert.equal(g.status('m2').status, 'queued');
    assert.equal(g.offer(), undefined);
  },
);

test(
  'the steering instruction and the MCP flag go only to a Gemini lead, not to a subagent or a plain call',
  { timeout: 30000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-steer-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    const log = path.join(dir, 'agent.log');
    const executable = path.join(dir, 'agy');
    fs.writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`, {
      mode: 0o755,
    });
    const f = fixture(t);
    const cwd = path.join(dir, 'work');
    fs.mkdirSync(cwd);
    const account: Account = {
      id: 'g',
      provider: 'gemini',
      home,
      executable,
      model: 'gemini-4-argon',
    };
    const attempt = async (extra: Partial<ProviderRequest>) => {
      fs.rmSync(log, { force: true });
      const events: ProviderEvent[] = [];
      await geminiAcpProvider.run({
        account,
        prompt: 'USER PROMPT',
        instructions: 'INSTRUCTIONS BLOCK',
        cwd,
        controller: new AbortController(),
        env: {
          PATH: process.env.PATH ?? '',
          FAKE_ACP_SCENARIO: 'text',
          FAKE_ACP_APPEND: '1',
          FAKE_ACP_LOG: log,
        },
        mcp: {
          command: 'node',
          args: ['mcp.js'],
          env: { CLAWSTRUM_HOME: f.home, CLAWSTRUM_SESSION: 's1', CLAWSTRUM_RUN: 'r1' },
        },
        onEvent: (e) => events.push(e),
        ...extra,
      });
      const lines = fs
        .readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const created = lines.find((l) => l.received?.method === 'session/new').received.params;
      return {
        append: created._meta.antigravity.systemPrompt.append as string,
        envNames: created.mcpServers[0].env.map((e: any) => e.name) as string[],
      };
    };
    let injector: unknown;
    const lead = await attempt({ liveInput: true, attachInjector: (fn) => (injector = fn) });
    assert.match(lead.append, /check_messages/);
    assert.ok(lead.envNames.includes('CLAWSTRUM_STEER'));
    assert.equal(typeof injector, 'function');
    for (const extra of [
      { liveInput: true, subagent: true, attachInjector: () => undefined },
      { liveInput: false },
      { liveInput: true },
    ] as Partial<ProviderRequest>[]) {
      const other = await attempt(extra);
      assert.ok(!other.append.includes('check_messages'), JSON.stringify(extra));
      assert.ok(!other.envNames.includes('CLAWSTRUM_STEER'), JSON.stringify(extra));
    }
  },
);

test(
  'without the steering flag the MCP server has no check_messages and tool results never carry an offer',
  { timeout: 60000 },
  async (t) => {
    const f = fixture(t);
    f.enqueue('m');
    const run = f.store.claim(f.session.id)!.run;
    f.store.exec('UPDATE runs SET config_json=? WHERE id=?', JSON.stringify(f.config), run.id);
    assert.ok(postOffer(f.store, run.id, ['x'], 'SHOULD NOT BE DELIVERED'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.resolve('src/cli.ts'), 'mcp'],
      env: {
        PATH: process.env.PATH!,
        CLAWSTRUM_HOME: f.home,
        CLAWSTRUM_SESSION: f.session.id,
        CLAWSTRUM_RUN: run.id,
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'claude-codex-stand-in', version: '1' });
    await client.connect(transport);
    t.after(() => client.close());
    assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'check_messages'));
    assert.ok(
      !textOf(await client.callTool({ name: 'status', arguments: {} })).includes('SHOULD NOT'),
    );
    assert.equal(
      claimOffer(f.store, run.id),
      'SHOULD NOT BE DELIVERED',
      'the offer was left alone',
    );
  },
);

test('registerCoreTools lists check_messages only for a steerable lead', () => {
  const names = (ctx: { steering?: boolean; worker?: boolean }) => {
    const seen: string[] = [];
    const collect: RegisterFn = (name) => seen.push(name);
    registerCoreTools(collect, {
      store: undefined as unknown as Store,
      config: configSchema.parse({
        version: 1,
        discord: {
          ownerIds: ['123456'],
          channelIds: ['987654'],
          guildId: '555555',
          allowDMs: false,
        },
        accounts: [{ id: 'a', provider: 'claude', home: '/tmp/a' }],
      }),
      sessionId: 's',
      session: { workspace: '' },
      owner: { id: 'o' },
      worker: ctx.worker ? ({ id: 'w' } as any) : undefined,
      deliveryScope: () => 's',
      steering: ctx.steering,
    });
    return seen;
  };
  assert.ok(names({ steering: true }).includes('check_messages'));
  assert.ok(!names({}).includes('check_messages'));
  assert.ok(!names({ steering: true, worker: true }).includes('check_messages'));
});
