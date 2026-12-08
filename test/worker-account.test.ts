import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './helpers.js';
import { AccountPool, ProviderFailure } from '../src/accounts.js';
import { delegate, ResearchWorkers } from '../src/research/workers.js';
import { workerProfile } from '../src/research/worker-profile.js';
import type { Provider } from '../src/types.js';

type F = ReturnType<typeof fixture>;

/** Three Claude accounts with their own models, and one Codex account. */
function setup(f: F) {
  f.config.accounts = [
    { id: 'FAS', provider: 'claude', model: 'claude-opus-x', home: path.join(f.home, 'fas') },
    { id: 'PERSONAL', provider: 'claude', model: 'claude-sonnet-y', home: path.join(f.home, 'p') },
    { id: 'CODEX', provider: 'codex', model: 'gpt-z', home: path.join(f.home, 'c') },
  ] as typeof f.config.accounts;
}
function manager(f: F, provider: Provider, mainUse: (id: string) => number = () => 0) {
  return new ResearchWorkers(
    f.store,
    f.config,
    new AccountPool(f.config.accounts, f.store, 100),
    { claude: provider, codex: provider },
    mainUse,
  );
}
const caller = (f: F, account: string | null, model: string | null) =>
  f.store.exec(
    'UPDATE sessions SET active_account=?,active_model=? WHERE id=?',
    account,
    model,
    f.session.id,
  );
const make = (f: F, key: string, extra: Record<string, unknown> = {}) =>
  delegate(f.store, f.session.id, f.config, key, { role: 'coder', brief: 'Prove it.', ...extra });
const status = (f: F, id: string) =>
  f.store.get<{ status: string; error: string | null; account_id: string | null }>(
    'SELECT status,error,account_id FROM delegations WHERE id=?',
    id,
  )!;
const recorder = () => {
  const seen: Array<{ id: string; model?: string }> = [];
  const provider: Provider = {
    async run(r) {
      seen.push({ id: r.account.id, model: r.account.model });
      return 'ok';
    },
  };
  return { seen, provider };
};

test('account= is refused when the id is unknown or its provider does not match', (t) => {
  const f = fixture(t);
  setup(f);
  assert.throws(
    () => make(f, 'u', { account: 'NOPE' }),
    /Unknown account NOPE.*FAS, PERSONAL, CODEX/,
  );
  assert.throws(
    () => make(f, 'm', { account: 'PERSONAL', provider: 'codex' }),
    /PERSONAL is a claude account, not codex/,
  );
});

test('account= runs only on that account, with its provider and its own model, and records it', async (t) => {
  const f = fixture(t);
  setup(f);
  caller(f, 'FAS', 'claude-opus-x');
  const { seen, provider } = recorder();
  const m = manager(f, provider);
  const row = make(f, 'pin', { account: 'PERSONAL' });
  assert.equal(workerProfile(f.store, row.id)?.requestedAccount, 'PERSONAL');
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.deepEqual(seen, [{ id: 'PERSONAL', model: 'claude-sonnet-y' }]);
  assert.equal(status(f, row.id).account_id, 'PERSONAL');
  assert.equal(workerProfile(f.store, row.id)?.model, 'claude-sonnet-y');
  // A codex account gives a codex subagent with the codex account's model.
  const other = make(f, 'pin-codex', { account: 'CODEX' });
  m.tick();
  await m.active.get(other.id)!.promise;
  assert.deepEqual(seen[1], { id: 'CODEX', model: 'gpt-z' });
});

test('account= with an explicit model uses that model on that account', async (t) => {
  const f = fixture(t);
  setup(f);
  const { seen, provider } = recorder();
  const m = manager(f, provider);
  const row = make(f, 'pin-model', { account: 'PERSONAL', model: 'claude-other' });
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.deepEqual(seen, [{ id: 'PERSONAL', model: 'claude-other' }]);
});

test('account= waits for a busy account and for a quota cooldown, and never uses another account', async (t) => {
  const f = fixture(t);
  setup(f);
  const { seen, provider } = recorder();
  let busy = true;
  const m = manager(f, provider, (id) => (id === 'PERSONAL' && busy ? 99 : 0));
  const row = make(f, 'wait', { account: 'PERSONAL' });
  m.tick();
  assert.equal(m.active.size, 0);
  assert.equal(status(f, row.id).status, 'queued');
  assert.match(workerProfile(f.store, row.id)!.waiting!.detail, /PERSONAL.*free slot/);
  busy = false;
  const pool = new AccountPool(f.config.accounts, f.store, 100);
  pool.fail(f.config.accounts[1]!, new ProviderFailure('quota', 'limit', Date.now() + 3600000));
  m.tick();
  assert.equal(m.active.size, 0);
  assert.equal(status(f, row.id).status, 'queued');
  assert.deepEqual(seen, []);
  // Quota recovers: it starts on PERSONAL.
  f.store.exec('DELETE FROM account_quotas');
  f.store.exec('UPDATE accounts SET cooldown_until=0');
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.deepEqual(
    seen.map((s) => s.id),
    ['PERSONAL'],
  );
});

test('account= is not moved to another account after a quota failure while it runs', async (t) => {
  const f = fixture(t);
  setup(f);
  const seen: string[] = [];
  const provider: Provider = {
    async run(r) {
      seen.push(r.account.id);
      throw new ProviderFailure('quota', 'Claude subscription limit reached');
    },
  };
  const m = manager(f, provider);
  const row = make(f, 'held', { account: 'PERSONAL' });
  m.tick();
  await m.active.get(row.id)!.promise;
  const final = status(f, row.id);
  assert.equal(final.status, 'failed');
  assert.match(
    final.error!,
    /PERSONAL account reached its provider quota; this subagent is held to it \(account=PERSONAL\)/,
  );
  m.tick();
  assert.deepEqual(seen, ['PERSONAL']);
});

test('resumeFrom keeps the previous account unless a new account is given', async (t) => {
  const f = fixture(t);
  setup(f);
  const { seen, provider } = recorder();
  const m = manager(f, provider);
  const first = make(f, 'first', { account: 'PERSONAL' });
  m.tick();
  await m.active.get(first.id)!.promise;
  const kept = make(f, 'kept', { resumeFrom: first.id });
  assert.equal(JSON.parse(kept.spec_json).account, 'PERSONAL');
  const moved = make(f, 'moved', { resumeFrom: first.id, account: 'FAS' });
  assert.equal(JSON.parse(moved.spec_json).account, 'FAS');
  m.tick();
  for (const row of [kept, moved]) await m.active.get(row.id)?.promise;
  m.tick();
  for (const row of [kept, moved]) await m.active.get(row.id)?.promise;
  assert.deepEqual(seen.map((s) => s.id).sort(), ['FAS', 'PERSONAL', 'PERSONAL']);
  assert.equal(status(f, kept.id).account_id, 'PERSONAL');
  assert.equal(status(f, moved.id).account_id, 'FAS');
});

test('default: a subagent runs on its caller account and model, not the role model', async (t) => {
  const f = fixture(t);
  setup(f);
  // Even the role asks for another model, the caller's model wins; effort and caps stay the role's.
  f.config.research.workers.roles.coder!.models.claude = 'claude-role-model';
  caller(f, 'PERSONAL', 'claude-sonnet-y');
  const { seen, provider } = recorder();
  const m = manager(f, provider);
  const row = make(f, 'inherit');
  assert.equal(workerProfile(f.store, row.id)?.callerAccount, 'PERSONAL');
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.deepEqual(seen, [{ id: 'PERSONAL', model: 'claude-sonnet-y' }]);
  assert.equal(workerProfile(f.store, row.id)?.accountFallback, undefined);
  // The caller is read when it delegates: a later switch of the conversation does not move it.
  caller(f, 'CODEX', 'gpt-z');
  const second = make(f, 'inherit-codex');
  m.tick();
  await m.active.get(second.id)!.promise;
  assert.deepEqual(seen[1], { id: 'CODEX', model: 'gpt-z' });
});

test('default: a caller whose account is not started yet falls back to its preferred account, else role routing', async (t) => {
  const f = fixture(t);
  setup(f);
  f.store.exec('UPDATE sessions SET preferred_account=? WHERE id=?', 'CODEX', f.session.id);
  const { seen, provider } = recorder();
  const m = manager(f, provider);
  const row = make(f, 'preferred');
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.deepEqual(seen, [{ id: 'CODEX', model: 'gpt-z' }]);
});

test('default: a caller account out of quota falls back with a recorded notice; a busy one is waited for', async (t) => {
  const f = fixture(t);
  setup(f);
  caller(f, 'FAS', 'claude-opus-x');
  const { seen, provider } = recorder();
  let busy = true;
  const m = manager(f, provider, (id) => (id === 'FAS' && busy ? 99 : 0));
  const row = make(f, 'fallback');
  m.tick();
  // Busy only: it waits for FAS and does not use another account.
  assert.equal(m.active.size, 0);
  assert.deepEqual(seen, []);
  busy = false;
  const pool = new AccountPool(f.config.accounts, f.store, 100);
  pool.fail(f.config.accounts[0]!, new ProviderFailure('quota', 'limit', Date.now() + 3600000));
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0]!.id, 'FAS');
  const profile = workerProfile(f.store, row.id)!;
  assert.equal(profile.accountFallback?.from, 'FAS');
  assert.equal(profile.accountFallback?.to, seen[0]!.id);
  const wake = f.store.get<{ content: string }>(
    'SELECT content FROM inbound WHERE id=?',
    `research:worker-account-fallback:${row.id}:FAS:${seen[0]!.id}`,
  )!;
  assert.match(wake.content, new RegExp(`meant to run on FAS.*runs on ${seen[0]!.id}`));
});

test('explicit provider and model without account still tries every account of that provider', async (t) => {
  const f = fixture(t);
  setup(f);
  caller(f, 'CODEX', 'gpt-z');
  const { seen, provider } = recorder();
  const m = manager(f, provider);
  const row = make(f, 'explicit', { provider: 'claude', model: 'claude-fable-5' });
  m.tick();
  await m.active.get(row.id)!.promise;
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.id, /^(FAS|PERSONAL)$/);
  assert.equal(seen[0]!.model, 'claude-fable-5');
  assert.equal(workerProfile(f.store, row.id)?.requestedAccount, undefined);
});
