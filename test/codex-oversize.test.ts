import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  CODEX_MAX_COMPACTIONS_PER_TURN,
  codexAppServerProvider,
  codexInstructionLimit,
} from '../src/codex-app-server.js';
import { Engine, oversizeRoutes } from '../src/engine.js';
import { ProviderFailure, accountRoute } from '../src/accounts.js';
import { readInstructionSnapshot } from '../src/instructions.js';
import type { ProviderEvent, ProviderRequest } from '../src/types.js';
import { fixture, settle } from './helpers.js';

async function until(condition: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'Timed out');
    await delay(10);
  }
}

/** A fake Codex app-server: one turn, with the compaction pattern named by `mode`. */
function server(t: any, mode: string) {
  const f = fixture(t);
  const executable = path.join(f.home, 'codex-server.mjs');
  const record = path.join(f.home, 'protocol.jsonl');
  fs.writeFileSync(
    executable,
    `#!${process.execPath}
import fs from 'node:fs';
import {createInterface} from 'node:readline';
const mode=${JSON.stringify(mode)};
const log=x=>fs.appendFileSync(${JSON.stringify(record)},JSON.stringify(x)+'\\n');
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const notify=(method,params)=>send({method,params:{threadId:'thread-live',turnId:'turn-live',...params}});
const answer=text=>notify('item/completed',{item:{type:'agentMessage',id:'answer-'+Math.random(),text}});
const complete=(status='completed')=>notify('turn/completed',{turn:{id:'turn-live',status,error:null,items:[]}});
const compact=id=>{notify('item/started',{item:{id,type:'contextCompaction'}});notify('item/completed',{item:{id,type:'contextCompaction'}});};
const tool=id=>notify('item/completed',{item:{id,type:'commandExecution',command:'echo',exitCode:0}});
for await(const line of createInterface({input:process.stdin})) {
 const m=JSON.parse(line);log(m);
 if(m.method==='initialize')send({id:m.id,result:{userAgent:'test'}});
 else if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:'thread-live'}}});
 else if(m.method==='thread/inject_items')send({id:m.id,result:{}});
 else if(m.method==='turn/start') {
  notify('turn/started',{turn:{id:'turn-live',status:'inProgress',items:[]}});
  send({id:m.id,result:{turn:{id:'turn-live',status:'inProgress',items:[]}}});
  notify('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:2},total:{inputTokens:2},modelContextWindow:${CODEX_DEFAULT_CONTEXT_WINDOW}}});
  tool('first');
  // The 2026-12-30 loop: compact, answer, compact again, with no tool call in between.
  if(mode==='loop') for(let i=0;i<5;i++){compact('loop-'+i);answer('CLAWSTRUM_QUIET');}
  if(mode==='busy') for(let i=0;i<${CODEX_MAX_COMPACTIONS_PER_TURN + 3};i++){compact('busy-'+i);tool('tool-'+i);}
  if(mode==='steady'){for(let i=0;i<3;i++){compact('steady-'+i);tool('steady-tool-'+i);}answer('DONE');complete();}
 }
 else if(m.method==='turn/steer'){send({id:m.id,result:{turnId:'turn-live'}});answer('STEERED');complete();}
 else if(m.method==='turn/interrupt'){send({id:m.id,result:{}});complete('interrupted');}
}
`,
    { mode: 0o700 },
  );
  const events: ProviderEvent[] = [];
  const request: ProviderRequest = {
    liveInput: true,
    account: { ...f.config.accounts[1]!, executable },
    cwd: f.session.workspace,
    prompt: 'Original request',
    instructions: 'Clawstrum instructions',
    env: { PATH: process.env.PATH!, CODEX_HOME: f.config.accounts[1]!.home },
    controller: new AbortController(),
    mcp: { command: process.execPath, args: ['test-mcp.js'], env: {} },
    onEvent: (event) => events.push(event),
  };
  const protocol = () =>
    fs.existsSync(record)
      ? fs
          .readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  return { ...f, request, events, protocol };
}

test('Codex refuses instructions that cannot fit the window before starting a thread', async (t) => {
  const f = server(t, 'steady');
  // About 3 bytes per token: this is over 60% of the default window.
  f.request.instructions = 'x'.repeat(codexInstructionLimit() * 3 + 3000);
  await assert.rejects(codexAppServerProvider.run(f.request), (e: unknown) => {
    assert.ok(e instanceof ProviderFailure);
    assert.equal(e.kind, 'oversize');
    assert.match(e.message, /limit is 155040, 60% of a 258400-token window/);
    return true;
  });
  assert.deepEqual(f.protocol(), [], 'no app-server was started');
});

test('Codex instructions under the limit still run', async (t) => {
  const f = server(t, 'steady');
  f.request.instructions = 'x'.repeat(codexInstructionLimit() * 3 - 3000);
  assert.equal(await codexAppServerProvider.run(f.request), 'DONE');
});

test('two Codex compactions with no tool call between them stop the turn', async (t) => {
  const f = server(t, 'loop');
  await assert.rejects(codexAppServerProvider.run(f.request), (e: unknown) => {
    assert.ok(e instanceof ProviderFailure);
    assert.equal(e.kind, 'oversize');
    assert.match(e.message, /twice with no tool call or new input in between \(2 compactions/);
    return true;
  });
  assert.equal(f.protocol().filter((m) => m.method === 'turn/interrupt').length, 1);
  assert.ok(
    f.events.some(
      (e) => e.type === 'diagnostic' && (e.detail as any)?.event === 'codex_turn_stopped',
    ),
  );
});

test(`Codex stops a working turn after ${CODEX_MAX_COMPACTIONS_PER_TURN} compactions`, async (t) => {
  const f = server(t, 'busy');
  await assert.rejects(codexAppServerProvider.run(f.request), (e: unknown) => {
    assert.ok(e instanceof ProviderFailure);
    assert.equal(e.kind, 'oversize');
    assert.match(e.message, /7 times in one turn \(limit 6\)/);
    return true;
  });
  assert.equal(f.protocol().filter((m) => m.method === 'turn/interrupt').length, 1);
});

test('Codex compactions separated by tool calls do not stop the turn', async (t) => {
  const f = server(t, 'steady');
  assert.equal(await codexAppServerProvider.run(f.request), 'DONE');
  assert.equal(f.protocol().filter((m) => m.method === 'turn/interrupt').length, 0);
});

test('a Codex context update too large for the window is sent as a file reference', async (t) => {
  const f = server(t, 'wait');
  const file = path.join(f.home, 'AGENTS.md');
  fs.writeFileSync(file, '# Agent\nPOLICY\n\n## MEMORY\nsmall memory');
  const sources = {
    home: f.home,
    workspace: f.session.workspace,
    profile: f.request.account.home,
    maxChars: 2_000_000,
  };
  f.request.contextRefresh = { sources, snapshot: readInstructionSnapshot(sources) };
  f.request.instructions += '\n' + f.request.contextRefresh.snapshot.instructions;
  let inject: any;
  f.request.attachInjector = (fn) => (inject = fn);
  const running = codexAppServerProvider.run(f.request);
  await until(() => !!inject);
  // MEMORY grows past the whole window while the turn runs, as it did on 2026-12-30.
  const big = 'BIG_MEMORY_FACT '.repeat(Math.ceil((CODEX_DEFAULT_CONTEXT_WINDOW * 3) / 16));
  fs.writeFileSync(file, `# Agent\nPOLICY\n\n## MEMORY\n${big}`);
  await until(() => f.events.some((e) => e.type === 'context_updated'));
  inject(['next'], 'Continue');
  assert.equal(await running, 'STEERED');
  const updates = f.protocol().filter((m) => m.method === 'thread/inject_items');
  assert.equal(updates.length, 1);
  const text = updates[0].params.items[0].content[0].text as string;
  assert.ok(text.length < 2000, `injected ${text.length} characters`);
  const pointer = /The complete replacement context is in (\S+) /.exec(text);
  assert.ok(pointer, text);
  assert.match(fs.readFileSync(pointer![1]!, 'utf8'), /BIG_MEMORY_FACT/);
  assert.ok(
    f.events.some(
      (e) => e.type === 'diagnostic' && (e.detail as any)?.event === 'codex_context_reference',
    ),
  );
});

test('an oversize failure moves the run to another account and the conversation skips that route', async (t) => {
  const f = fixture(t);
  let codexCalls = 0;
  const answered: string[] = [];
  const engine = new Engine(f.config, f.store, {
    codex: {
      async run() {
        codexCalls++;
        throw new ProviderFailure('oversize', 'does not fit');
      },
    },
    claude: {
      async run(r) {
        answered.push(r.prompt);
        return 'Recovered';
      },
    },
  });
  f.store.exec('UPDATE sessions SET preferred_account=? WHERE id=?', 'b', f.session.id);
  f.enqueue('first');
  engine.tick();
  await settle(engine);
  assert.equal(codexCalls, 1);
  assert.equal(answered.length, 1);
  assert.equal(f.store.get<any>("SELECT status FROM inbound WHERE id='first'").status, 'done');
  const route = accountRoute(f.config.accounts[1]!);
  assert.deepEqual(oversizeRoutes(f.store, f.session.id), [route]);
  assert.deepEqual(oversizeRoutes(f.store, f.session.id, Date.now() + 7 * 3600000), []);
  f.enqueue('second');
  engine.tick();
  await settle(engine);
  assert.equal(codexCalls, 1, 'the route is not retried while the mark lasts');
  assert.equal(answered.length, 2);
});
