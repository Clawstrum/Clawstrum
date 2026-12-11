import test from 'node:test';
import assert from 'node:assert/strict';
import { Events } from 'discord.js';
import { Discord } from '../src/discord.js';
import { Engine } from '../src/engine.js';
import { fixture, ok } from './helpers.js';

// 2026-12-10: the gateway dropped at 15:16. The catch-up pass that started 15:09:56 sat in its
// discovery stage (thread listing) until at least 15:47, and because catch-up was one
// single-flight pass, no later pass ran. A 15:22 message in async_es was never recovered.

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const snowflake = (at: number) => String((BigInt(at) - 1420070400000n) << 22n);

/** A channel whose message list can grow while the bot is "down". */
function liveChannel(id: string) {
  const result: any = { id, name: `channel-${id}`, isTextBased: () => true, isThread: () => false };
  const list: any[] = [];
  result.post = (at: number, content: string) =>
    list.push({
      id: snowflake(at),
      createdTimestamp: at,
      author: { id: '123456', bot: false, displayName: 'owner' },
      guildId: '555555',
      channelId: id,
      channel: result,
      content,
      attachments: new Map(),
    });
  result.messages = { fetch: async () => new Map(list.map((m) => [m.id, m])) };
  return result;
}

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

const contents = (f: ReturnType<typeof fixture>) =>
  f.store
    .all<{ content: string }>('SELECT content FROM inbound ORDER BY created_at')
    .map((r) => String(r.content));

test('a discovery call that never resolves does not stop a later pass from recovering a missed message', async (t) => {
  const f = fixture(t),
    hang = gate();
  const discord = new Discord(
    f.config,
    f.store,
    new Engine(f.config, f.store, { claude: ok, codex: ok }),
    { recoveryCallTimeoutMs: 600000 },
  );
  const parent = liveChannel(f.session.channel_id);
  parent.post(Date.now() - 60000, 'before the outage');
  let listed = 0;
  parent.threads = {
    fetchActive: async () => {
      listed++;
      await hang.promise; // stands in for a call that never answers
      return { threads: new Map() };
    },
    fetchArchived: async () => ({ threads: new Map() }),
  };
  t.mock.method(discord.client.channels, 'fetch', async () => parent);
  (discord as any).connected = true;
  const first = discord.backfill();
  try {
    assert.ok(await waitFor(() => contents(f).length === 1 && listed === 1));
    // The gateway drops; a message is sent while it is down; then the shard comes back.
    parent.post(Date.now(), 'sent during downtime');
    discord.client.emit(Events.ShardResume, 0, 0);
    assert.ok(
      await waitFor(() => contents(f).includes('sent during downtime')),
      'missed message must be recovered while discovery is still hung',
    );
    assert.equal(listed, 1, 'discovery stays single-flight');
    const meta = JSON.parse(
      f.store.get<any>("SELECT value FROM metadata WHERE key='discord-recovery'").value,
    );
    assert.equal(meta.stage, 'completed');
    assert.ok(meta.stages.messages.startedAt && meta.stages.messages.endedAt);
    const discovery = JSON.parse(
      f.store.get<any>("SELECT value FROM metadata WHERE key='discovery-recovery'").value,
    );
    assert.equal(discovery.stage, 'discovery');
    assert.ok(discovery.stages.discovery.startedAt);
    assert.equal(discovery.stages.discovery.endedAt, undefined, 'stuck stage is visible');
  } finally {
    hang.release();
    await first;
    await discord.close();
  }
  assert.deepEqual(contents(f), ['before the outage', 'sent during downtime']);
});

test('a hung messages.fetch for one channel times out, keeps its cursor and does not block another channel', async (t) => {
  const f = fixture(t),
    hang = gate();
  f.config.discord.channelIds.push('999999');
  f.store.ensureSession('999999');
  const discord = new Discord(
    f.config,
    f.store,
    new Engine(f.config, f.store, { claude: ok, codex: ok }),
    { recoveryCallTimeoutMs: 50 },
  );
  const stuck = liveChannel(f.session.channel_id),
    fine = liveChannel('999999');
  stuck.post(Date.now() - 1000, 'stuck channel message');
  fine.post(Date.now() - 1000, 'first');
  stuck.messages.fetch = async () => {
    await hang.promise;
    return new Map();
  };
  t.mock.method(discord.client.channels, 'fetch', async (id: any) =>
    id === stuck.id ? stuck : fine,
  );
  const cursor = (id: string) =>
    f.store.get<{ message_id: string }>(
      'SELECT message_id FROM discord_cursors WHERE channel_id=?',
      id,
    )?.message_id;
  try {
    const settled = await Promise.race([
      discord.backfill().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    assert.equal(settled, true, 'a pass must end even when one channel never answers');
    assert.deepEqual(contents(f), ['first']);
    const stuckCursor = cursor(stuck.id);
    assert.ok(stuckCursor && BigInt(stuckCursor) < BigInt(snowflake(Date.now() - 1000)));
    const meta = JSON.parse(
      f.store.get<any>("SELECT value FROM metadata WHERE key='discord-recovery'").value,
    );
    assert.deepEqual(meta.timedOut, [stuck.id]);
    // The next pass reaches the healthy channel again even though the stuck one still hangs.
    fine.post(Date.now(), 'second');
    const again = await Promise.race([
      discord.backfill().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    assert.equal(again, true);
    assert.deepEqual(contents(f), ['first', 'second']);
    assert.equal(cursor(stuck.id), stuckCursor, 'timed-out channel cursor is not advanced');
  } finally {
    hang.release();
    await discord.close();
  }
});
