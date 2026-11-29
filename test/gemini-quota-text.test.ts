import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AccountPool, ProviderFailure } from '../src/accounts.js';
import { Engine } from '../src/engine.js';
import { quotaNotice } from '../src/gemini-acp.js';
import { delegate, ResearchWorkers } from '../src/research/workers.js';
import type { Provider } from '../src/types.js';
import { fixture, settle } from './helpers.js';

const NOTICE =
  '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m5s.';

// Stands in for geminiAcpProvider: agy answers with the notice and the provider raises it as a failure.
const spent: Provider = {
  async run() {
    throw quotaNotice(NOTICE)!;
  },
};

test('lead: the notice puts the only account on cooldown, keeps the input queued and posts no reply', async (t) => {
  const f = fixture(t);
  f.config.accounts = [
    { id: 'a', provider: 'claude', home: path.join(f.home, 'a') },
  ] as typeof f.config.accounts;
  const engine = new Engine(f.config, f.store, { claude: spent, codex: spent });
  f.enqueue('hello');
  engine.tick();
  await settle(engine);
  // The run ends 'interrupted' and its input goes back to 'queued' (store.finish(run,'queued')).
  assert.equal(f.store.get<any>('SELECT status FROM runs').status, 'interrupted');
  assert.deepEqual(
    f.store.all<any>('SELECT status FROM inbound').map((r) => r.status),
    ['queued'],
  );
  const account = f.store.get<any>("SELECT cooldown_until,reason FROM accounts WHERE id='a'");
  assert.ok(account.cooldown_until > Date.now() + 2 * 3600000);
  assert.equal(account.reason, 'quota');
  // Nothing containing the raw notice went to Discord.
  assert.equal(
    f.store.all<any>('SELECT content FROM outbox').filter((r) => /quota reached/i.test(r.content))
      .length,
    0,
  );
});

test('lead: with another account free the notice moves the turn there and the reply comes from it', async (t) => {
  const f = fixture(t); // a = claude, b = codex
  const seen: string[] = [];
  const provider: Provider = {
    async run(r) {
      seen.push(r.account.id);
      if (r.account.id === 'a') throw quotaNotice(NOTICE)!;
      return 'answer from b';
    },
  };
  const engine = new Engine(f.config, f.store, { claude: provider, codex: provider });
  f.enqueue('hello');
  engine.tick();
  await settle(engine);
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(f.store.get<any>('SELECT status FROM runs').status, 'done');
  const out = f.store.all<any>('SELECT content FROM outbox').map((r) => r.content);
  assert.ok(out.some((c) => /answer from b/.test(c)));
  assert.ok(!out.some((c) => /quota reached/i.test(c) && !/Switched|switch/i.test(c)));
});

test('subagent: the notice is a failure, not a completed result with the notice as RESULT', async (t) => {
  const f = fixture(t);
  f.config.accounts = [
    { id: 'a', provider: 'claude', home: path.join(f.home, 'a') },
  ] as typeof f.config.accounts;
  const m = new ResearchWorkers(
    f.store,
    f.config,
    new AccountPool(f.config.accounts, f.store, 100),
    { claude: spent, codex: spent },
    () => 0,
  );
  const d = delegate(f.store, f.session.id, f.config, 'g', { role: 'coder', brief: 'Do it.' });
  m.tick();
  await m.active.get(d.id)!.promise;
  const final = f.store.get<{ status: string; error: string | null; summary: string | null }>(
    'SELECT status,error,summary FROM delegations WHERE id=?',
    d.id,
  )!;
  assert.equal(final.status, 'failed');
  assert.match(final.error!, /reached its provider quota/);
  assert.ok(!/Individual quota reached/.test(final.summary ?? ''));
});

test('subagent: with another account of the same provider the notice requeues it there', async (t) => {
  const f = fixture(t);
  f.config.accounts = [
    { id: 'a', provider: 'claude', home: path.join(f.home, 'a') },
    { id: 'b', provider: 'claude', home: path.join(f.home, 'b') },
  ] as typeof f.config.accounts;
  const seen: string[] = [];
  const provider: Provider = {
    async run(r) {
      seen.push(r.account.id);
      if (r.account.id === 'a') throw quotaNotice(NOTICE)!;
      return 'done on b';
    },
  };
  const m = new ResearchWorkers(
    f.store,
    f.config,
    new AccountPool(f.config.accounts, f.store, 100),
    { claude: provider, codex: provider },
    () => 0,
  );
  const d = delegate(f.store, f.session.id, f.config, 'g2', { role: 'coder', brief: 'Do it.' });
  m.tick();
  await m.active.get(d.id)!.promise;
  assert.equal(
    f.store.get<any>('SELECT status FROM delegations WHERE id=?', d.id).status,
    'queued',
  );
  m.tick();
  await m.active.get(d.id)!.promise;
  const final = f.store.get<any>('SELECT status,summary FROM delegations WHERE id=?', d.id);
  assert.equal(final.status, 'completed');
  assert.match(final.summary, /done on b/);
  assert.deepEqual(seen, ['a', 'b']);
});
