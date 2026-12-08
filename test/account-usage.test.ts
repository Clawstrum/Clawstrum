import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './helpers.js';
import { AccountPool } from '../src/accounts.js';
import {
  formatReset,
  parseAgyUsage,
  parseCodexRateLimits,
  parseOauthUsage,
  parseUnifiedHeaders,
  readAccountUsage,
  recordUsage,
  usageJson,
  usageText,
} from '../src/account-usage.js';
import type { Account } from '../src/types.js';

const SECRET = 'sk-ant-oat01-SECRET-TOKEN-VALUE';
const RESET_7D = Date.parse('2026-12-08T22:00:00Z');

function claudeSetup(t: any) {
  const f = fixture(t);
  const account = {
    id: 'c',
    provider: 'claude',
    home: path.join(f.home, 'c'),
    tokenEnv: 'TEST_USAGE_TOKEN',
  } as Account;
  f.config.accounts = [account] as typeof f.config.accounts;
  return { f, account, source: { TEST_USAGE_TOKEN: SECRET } };
}
function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

test('parseOauthUsage turns percentages into fractions and skips null windows', () => {
  const windows = parseOauthUsage({
    five_hour: { utilization: 37, resets_at: '2026-12-08T07:00:00Z' },
    seven_day: { utilization: 13.5, resets_at: '2026-12-08T22:00:00.000000+00:00' },
    seven_day_opus: null,
    extra_usage: { is_enabled: false },
  });
  assert.deepEqual(
    windows.map((w) => [w.window, w.weekly, w.utilization, w.windowMinutes]),
    [
      ['five_hour', false, 0.37, 300],
      ['seven_day', true, 0.135, 10080],
    ],
  );
  assert.equal(windows[1]!.resetsAt, RESET_7D);
  assert.deepEqual(parseOauthUsage(null), []);
});

test('parseUnifiedHeaders reads fractions and epoch-second resets for both windows', () => {
  const windows = parseUnifiedHeaders(
    new Headers({
      'anthropic-ratelimit-unified-5h-utilization': '0.04',
      'anthropic-ratelimit-unified-5h-reset': '1796713200',
      'anthropic-ratelimit-unified-7d-utilization': '0.13',
      'anthropic-ratelimit-unified-7d-reset': '1796767200',
    }),
  );
  assert.deepEqual(
    windows.map((w) => [w.window, w.weekly, w.utilization, w.resetsAt]),
    [
      ['five_hour', false, 0.04, 1796713200000],
      ['seven_day', true, 0.13, 1796767200000],
    ],
  );
  assert.deepEqual(parseUnifiedHeaders(new Headers()), []);
});

test('parseCodexRateLimits marks the weekly slot by window length, not by slot name', () => {
  const windows = parseCodexRateLimits({
    rateLimits: { limitId: 'codex' },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1797015052 },
        secondary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1796713200 },
      },
    },
  });
  assert.deepEqual(
    windows.map((w) => [w.window, w.weekly, w.utilization, w.windowMinutes]),
    [
      ['codex:primary', true, 0.01, 10080],
      ['codex:secondary', false, 0.2, 300],
    ],
  );
  // Without rateLimitsByLimitId the main snapshot is used.
  const single = parseCodexRateLimits({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 5, windowDurationMins: 300 } },
  });
  assert.equal(single[0]!.resetsAt, undefined);
  assert.equal(single[0]!.weekly, false);
});

test('parseAgyUsage converts remaining to used and drops the 1970 reset of an unused group', () => {
  const windows = parseAgyUsage(
    [
      'Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-12T21:54:53Z',
      'Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-08T06:50:19Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
      'not a usage line',
    ].join('\n'),
  );
  assert.equal(windows.length, 3);
  assert.equal(windows[0]!.window, 'gemini_models:seven_day');
  assert.equal(windows[0]!.weekly, true);
  assert.ok(Math.abs(windows[0]!.utilization - 0.45) < 1e-9);
  assert.equal(windows[0]!.resetsAt, Date.parse('2026-12-12T21:54:53Z'));
  assert.equal(windows[1]!.weekly, false);
  assert.ok(Math.abs(windows[1]!.utilization - 0.01) < 1e-9);
  assert.equal(windows[2]!.window, 'claude_and_gpt_models:seven_day');
  assert.equal(windows[2]!.utilization, 0);
  assert.equal(windows[2]!.resetsAt, undefined);
});

test('claude usage: the OAuth endpoint is tried first, with the bearer token and beta header', async (t) => {
  const { f, account, source } = claudeSetup(t);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const usage = await readAccountUsage(f.config, account, {
    source,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return json({ seven_day: { utilization: 22, resets_at: '2026-12-08T22:00:00Z' } });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(calls[0]!.init.method, 'GET');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${SECRET}`);
  assert.equal(headers['anthropic-beta'], 'oauth-2025-04-20');
  assert.equal(usage.method, 'oauth-usage');
  assert.equal(usage.windows[0]!.utilization, 0.22);
  assert.deepEqual(usage.notes, []);
});

test('claude usage: a failed OAuth endpoint falls back to one messages request and reads its headers', async (t) => {
  const { f, account, source } = claudeSetup(t);
  const urls: string[] = [];
  const usage = await readAccountUsage(f.config, account, {
    source,
    fetch: async (url) => {
      urls.push(String(url));
      if (String(url).endsWith('/api/oauth/usage'))
        return json({ error: { message: 'scope user:profile' } }, 403);
      return json({}, 200, {
        'anthropic-ratelimit-unified-5h-utilization': '0.5',
        'anthropic-ratelimit-unified-5h-reset': '1796713200',
        'anthropic-ratelimit-unified-7d-utilization': '0.25',
        'anthropic-ratelimit-unified-7d-reset': '1796767200',
      });
    },
  });
  assert.deepEqual(urls, [
    'https://api.anthropic.com/api/oauth/usage',
    'https://api.anthropic.com/v1/messages',
  ]);
  assert.equal(usage.method, 'messages-headers');
  assert.equal(usage.windows.find((w) => w.weekly)!.utilization, 0.25);
  assert.match(usage.notes[0]!, /HTTP 403.*user:profile/);
});

test('claude usage: both methods failing gives a reason and never contains the token', async (t) => {
  const { f, account, source } = claudeSetup(t);
  const usage = await readAccountUsage(f.config, account, {
    source,
    fetch: async () => {
      throw new Error(`connect failed with Authorization: Bearer ${SECRET}`);
    },
  });
  assert.equal(usage.method, undefined);
  assert.deepEqual(usage.windows, []);
  assert.match(usage.unknown!, /both the OAuth usage endpoint and the messages-header fallback/);
  const printed = usageText([usage]) + JSON.stringify(usageJson(usage)) + JSON.stringify(usage);
  assert.ok(!printed.includes(SECRET));
  assert.match(printed, /\*\*\*/);
});

test('claude usage: an account without a token says so and makes no request', async (t) => {
  const f = fixture(t);
  const account = f.config.accounts[0]!;
  let calls = 0;
  const usage = await readAccountUsage(f.config, account, {
    source: {},
    fetch: async () => {
      calls++;
      return json({});
    },
  });
  assert.equal(calls, 0);
  assert.match(usage.unknown!, /no OAuth token/);
});

test('claude usage: a missing tokenEnv variable is reported, not thrown', async (t) => {
  const { f, account } = claudeSetup(t);
  const usage = await readAccountUsage(f.config, account, { source: {} });
  assert.match(usage.unknown!, /Missing environment variable TEST_USAGE_TOKEN/);
});

test('codex and gemini usage use their injected readers and report the method', async (t) => {
  const f = fixture(t);
  const codex = { id: 'x', provider: 'codex', home: path.join(f.home, 'x') } as Account;
  const gemini = { id: 'g', provider: 'gemini', home: path.join(f.home, 'g') } as Account;
  const c = await readAccountUsage(f.config, codex, {
    source: {},
    codexRateLimits: async () => ({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797015052 },
      },
    }),
  });
  assert.equal(c.method, 'app-server-rate-limits');
  assert.equal(c.windows[0]!.weekly, true);
  const g = await readAccountUsage(f.config, gemini, {
    source: {},
    geminiUsage: async () => 'Gemini Models\tWeekly Limit Remaining\t60%\t2026-12-12T21:54:53Z\n',
  });
  assert.equal(g.method, 'agy-usage-command');
  assert.ok(Math.abs(g.windows[0]!.utilization - 0.4) < 1e-9);
  const empty = await readAccountUsage(f.config, gemini, {
    source: {},
    geminiUsage: async () => 'Please log in\n',
  });
  assert.equal(empty.windows.length, 0);
  assert.match(empty.unknown!, /no limit line/);
  const broken = await readAccountUsage(f.config, codex, {
    source: {},
    codexRateLimits: async () => {
      throw new Error('app-server exited');
    },
  });
  assert.match(broken.unknown!, /account\/rateLimits\/read failed: app-server exited/);
});

test('formatReset gives ISO UTC and America/New_York local time; text and json show both', () => {
  assert.deepEqual(formatReset(RESET_7D), {
    iso: '2026-12-08T22:00:00.000Z',
    local: '2026-12-08 17:00 EST',
  });
  assert.equal(formatReset(Date.parse('2026-07-01T16:00:00Z')).local, '2026-07-01 12:00 EDT');
  const usage = {
    id: 'c',
    provider: 'claude' as const,
    method: 'oauth-usage' as const,
    notes: [],
    windows: [{ window: 'seven_day', weekly: true, utilization: 0.13, resetsAt: RESET_7D }],
  };
  assert.match(
    usageText([usage]),
    /seven_day \[weekly\]: used 13\.0%, resets 2026-12-08T22:00:00\.000Z \(2026-12-08 17:00 EST\)/,
  );
  const out = usageJson(usage);
  assert.equal(out.windows[0]!.left, 0.87);
  assert.equal(out.windows[0]!.resetsAt!.local, '2026-12-08 17:00 EST');
});

test('recordUsage writes the quota buckets without blocking the account', (t) => {
  const f = fixture(t);
  const account = f.config.accounts[0]!;
  const pool = new AccountPool(f.config.accounts, f.store, 3_600_000);
  const resetsAt = Date.now() + 86_400_000;
  recordUsage(pool, account, {
    id: account.id,
    provider: account.provider,
    method: 'oauth-usage',
    notes: [],
    windows: [
      { window: 'seven_day', weekly: true, utilization: 0.97, resetsAt },
      { window: 'five_hour', weekly: false, utilization: 0.99, resetsAt },
    ],
  });
  const rows = f.store.all<{ bucket: string; cooldown_until: number; usage_json: string }>(
    'SELECT bucket,cooldown_until,usage_json FROM account_quotas WHERE account_id=?',
    account.id,
  );
  assert.deepEqual(rows.map((r) => r.bucket).sort(), ['five_hour', 'seven_day']);
  assert.ok(rows.every((r) => r.cooldown_until === 0));
  assert.equal(
    JSON.parse(rows.find((r) => r.bucket === 'seven_day')!.usage_json).utilization,
    0.97,
  );
  assert.equal(pool.available(account.id, Date.now()), true);
  assert.equal(pool.pressure(account), 0.99);
});
