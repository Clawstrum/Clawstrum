import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from '../src/engine.js';
import { configSchema, mainChannelId } from '../src/config.js';
import { downloadAttachments } from '../src/attachments.js';
import {
  Slack,
  compareTs,
  isSlackConversation,
  parseSlackConversation,
  slackPayloads,
  toSlackText,
  type SlackApp,
  type SlackMessage,
} from '../src/slack.js';
import { Delivery } from '../src/chat.js';
import { fixture, ok } from './helpers.js';

const OWNER = 'U0OWNER1';
const CHANNEL = 'C0SHARED1';

/** A stand-in for Bolt and the Slack Web API that records every call. */
function fakeSlack() {
  const calls: Array<{ method: string; args: any }> = [];
  const history: SlackMessage[] = [];
  const replies = new Map<string, SlackMessage[]>();
  let posted = 0;
  const handlers: Record<string, (args: any) => Promise<void>> = {};
  const commands: Record<string, (args: any) => Promise<void>> = {};
  const record = (method: string, args: any) => calls.push({ method, args });
  const newestFirst = (messages: SlackMessage[], oldest?: string) =>
    messages
      .filter((m) => !oldest || compareTs(m.ts, oldest) > 0)
      .sort((a, b) => compareTs(b.ts, a.ts));
  const client = {
    auth: { test: async () => ({ user_id: 'U0BOT0001', bot_id: 'B0BOT0001', user: 'rook' }) },
    conversations: {
      history: async (args: any) => {
        record('conversations.history', args);
        return { ok: true, messages: newestFirst(history, args.oldest), has_more: false };
      },
      replies: async (args: any) => {
        record('conversations.replies', args);
        const thread = replies.get(args.ts) ?? [];
        // Like Slack: the thread's first message always comes first, then replies oldest first.
        const parent = history.find((m) => m.ts === args.ts);
        return {
          ok: true,
          messages: [
            ...(parent ? [parent] : []),
            ...thread
              .filter((m) => !args.oldest || compareTs(m.ts, args.oldest) > 0)
              .sort((a, b) => compareTs(a.ts, b.ts)),
          ],
          has_more: false,
        };
      },
      info: async (args: any) => ({ channel: { name: args.channel === CHANNEL ? 'shared' : 'x' } }),
    },
    users: {
      info: async (args: any) => ({ user: { profile: { display_name: `name-${args.user}` } } }),
    },
    chat: {
      postMessage: async (args: any) => {
        record('chat.postMessage', args);
        return { ok: true, ts: `1800000000.${String(++posted).padStart(6, '0')}` };
      },
    },
    files: {
      uploadV2: async (args: any) => {
        record('files.uploadV2', { ...args, file: args.file.toString() });
        return { ok: true, files: [{ ok: true, files: [{ id: 'F0FILE01' }] }] };
      },
    },
    reactions: {
      add: async (args: any) => {
        record('reactions.add', args);
        return { ok: true };
      },
    },
  };
  const app: SlackApp = {
    client,
    event: (name, handler) => {
      handlers[name] = handler as any;
    },
    command: (name, handler) => {
      commands[name] = handler as any;
    },
    error: () => {},
    start: async () => {
      record('start', {});
    },
    stop: async () => {
      record('stop', {});
    },
  };
  return { app, calls, history, replies, handlers, commands };
}

function setup(t: any, slackConfig: Record<string, unknown> = {}) {
  const f = fixture(t);
  const config = configSchema.parse({
    version: 1,
    platforms: ['slack'],
    slack: { ownerIds: [OWNER], channelIds: [CHANNEL], ...slackConfig },
    accounts: [{ id: 'a', provider: 'claude', home: path.join(f.home, 'a') }],
    runtime: { debounceMs: 0, debounceMaxMs: 0, inputReleaseGraceMs: 0 },
    research: {
      workers: { minFreeMemoryMB: 0, requireContext: false, briefContext: { enabled: false } },
    },
  });
  const engine = new Engine(config, f.store, { claude: ok, codex: ok });
  const fake = fakeSlack();
  const slack = new Slack(config, f.store, engine, {
    createApp: async () => fake.app,
  });
  t.after(() => slack.close());
  const inbound = () =>
    f.store.all<any>(
      'SELECT i.id,i.content,s.channel_id FROM inbound i JOIN sessions s ON s.id=i.session_id ORDER BY i.created_at,i.id',
    );
  let n = 0;
  const event = (text: string, extra: Partial<SlackMessage> = {}): SlackMessage => ({
    type: 'message',
    channel: CHANNEL,
    channel_type: 'channel',
    user: OWNER,
    text,
    ts: `${Math.floor(Date.now() / 1000)}.${String(++n).padStart(6, '0')}`,
    ...extra,
  });
  return { f, config, engine, slack, fake, inbound, event };
}

test('Slack conversation ids: channels, threads and timestamps', () => {
  assert.equal(isSlackConversation('C0SHARED1'), true);
  assert.equal(isSlackConversation('D0DIRECT1-1700000000.000100'), true);
  assert.equal(isSlackConversation('987654'), false, 'a Discord snowflake is not a Slack id');
  assert.deepEqual(parseSlackConversation('C0SHARED1-1700000000.000100'), {
    channel: 'C0SHARED1',
    threadTs: '1700000000.000100',
  });
  assert.equal(compareTs('1700000000.000100', '1700000000.000099'), 1);
  assert.equal(compareTs('1700000000.9', '1700000001.000001'), -1);
  assert.equal(compareTs('1700000000.000100', '1700000000.0001'), 0);
});

test('Slack accepts an owner message in a configured channel, reacts, and maps threads to their own conversation', async (t) => {
  const { slack, fake, inbound, event, f } = setup(t);
  await slack.connect('xoxb-test', 'xapp-test');
  const top = event('hello there');
  // Through Bolt's event handler, which returns at once and leaves the work tracked.
  await fake.handlers.message!({ event: top });
  await Promise.all([...(slack as any).pending]);
  const reply = event('and in the thread', { thread_ts: top.ts });
  await slack.onMessage(reply);
  const rows = inbound();
  assert.deepEqual(
    rows.map((r) => [r.id, r.channel_id, r.content]),
    [
      [`${CHANNEL}-${top.ts}`, CHANNEL, 'hello there'],
      [`${CHANNEL}-${reply.ts}`, `${CHANNEL}-${top.ts}`, 'and in the thread'],
    ],
  );
  // The thread reads its parent's workspace, like a Discord thread.
  const thread = f.store.ensureSession(`${CHANNEL}-${top.ts}`);
  assert.equal(f.store.parentChannelId(thread), CHANNEL);
  const reactions = fake.calls.filter((c) => c.method === 'reactions.add');
  assert.deepEqual(
    reactions.map((c) => c.args),
    [
      { channel: CHANNEL, timestamp: top.ts, name: 'eyes' },
      { channel: CHANNEL, timestamp: reply.ts, name: 'eyes' },
    ],
  );
});

test('Slack refuses strangers, unconfigured channels, other bots, its own posts and edits', async (t) => {
  const { slack, fake, inbound, event } = setup(t);
  await slack.connect('xoxb-test', 'xapp-test');
  for (const bad of [
    event('stranger', { user: 'U0STRANGE' }),
    event('elsewhere', { channel: 'C0OTHER01' }),
    event('a bot', { user: undefined, bot_id: 'B0OTHER01', subtype: 'bot_message' }),
    event('myself', { user: 'U0BOT0001' }),
    event('edited', { subtype: 'message_changed' }),
    event('joined', { subtype: 'channel_join' }),
  ])
    await slack.onMessage(bad);
  assert.deepEqual(inbound(), []);
  // Direct messages from the owner are allowed by default.
  await slack.onMessage(event('a direct message', { channel: 'D0DIRECT1', channel_type: 'im' }));
  assert.deepEqual(
    inbound().map((r) => r.channel_id),
    ['D0DIRECT1'],
  );
});

test('Slack: after another bot posts, only messages naming this bot start a turn', async (t) => {
  const { slack, fake, inbound, event, f } = setup(t, {
    respondToBots: true,
    allowAllSenders: true,
  });
  await slack.connect('xoxb-test', 'xapp-test');
  await slack.onMessage(event('hello'));
  assert.equal(inbound().length, 1, 'no other bot yet: every message starts a turn');
  await slack.onMessage(
    event('pip here', {
      user: undefined,
      bot_id: 'B0OTHER01',
      bot_profile: { name: 'Pip' },
    }),
  );
  await slack.onMessage(event('what does everyone think?'));
  await slack.onMessage(event('<@U0BOT0001> your view?'));
  await slack.onMessage(event('rook, and yours?'));
  assert.deepEqual(
    inbound().map((r) => r.content.split('\n').at(-1)),
    ['hello', '<@U0BOT0001> your view?', 'rook, and yours?'],
  );
  const preamble = inbound()[1]!.content;
  assert.match(preamble, /pip here/, 'held messages are given to the next turn as context');
  assert.match(preamble, /what does everyone think\?/);
  assert.equal(!!f.store.get('SELECT 1 FROM metadata WHERE key=?', `bot-peer:${CHANNEL}`), true);
});

test('Slack commands: !clawstrum from the owner answers in the channel, /clawstrum answers privately', async (t) => {
  const { slack, fake, inbound, event, f } = setup(t);
  await slack.connect('xoxb-test', 'xapp-test');
  await slack.onMessage(event('!clawstrum status'));
  assert.deepEqual(inbound(), [], 'a command is not model input');
  const out = f.store.all<any>("SELECT content FROM outbox WHERE dedupe_key LIKE 'command:%'");
  assert.equal(out.length, 1);
  assert.match(out[0].content, /^Session: /);
  let answer: any;
  await fake.commands['/clawstrum']!({
    command: { text: 'accounts', user_id: OWNER, channel_id: CHANNEL },
    ack: async (response: any) => {
      answer = response;
    },
  });
  assert.equal(answer.response_type, 'ephemeral');
  assert.match(answer.text, /^a \(claude\): available/);
  await fake.commands['/clawstrum']!({
    command: { text: 'status', user_id: 'U0STRANGE', channel_id: CHANNEL },
    ack: async (response: any) => {
      answer = response;
    },
  });
  assert.match(answer.text, /not configured for your account/);
});

test('Slack splits long replies under its limit, threads them, uploads files and resumes after a failure', async (t) => {
  const { slack, fake, f } = setup(t);
  await slack.connect('xoxb-test', 'xapp-test');
  const thread = f.store.ensureSession(`${CHANNEL}-1700000000.000100`);
  const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(' ');
  f.store.outbox(thread.id, long, { key: 'long', origin: 'agent' });
  const file = path.join(f.home, 'plot.png');
  fs.writeFileSync(file, 'png-bytes');
  f.store.outbox(thread.id, 'the figure', { key: 'file', file, origin: 'agent' });
  // The first chunk is accepted, the second fails once: the retry must not resend the first.
  let failures = 1;
  const post = fake.app.client as any;
  const realPost = post.chat.postMessage;
  post.chat.postMessage = async (args: any) => {
    if (fake.calls.filter((c) => c.method === 'chat.postMessage').length === 1 && failures-- > 0)
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return realPost(args);
  };
  await slack.delivery.tick();
  await slack.delivery.tick(Date.now() + 3600_000);
  await slack.delivery.tick(Date.now() + 7200_000);
  const posts = fake.calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.args);
  assert.ok(posts.length >= 2, 'long text was split');
  assert.ok(posts.every((p) => p.text.length <= 4000));
  assert.ok(posts.every((p) => p.channel === CHANNEL && p.thread_ts === '1700000000.000100'));
  assert.equal(new Set(posts.map((p) => p.text)).size, posts.length, 'no chunk was sent twice');
  assert.equal(
    posts
      .map((p) => p.text)
      .join(' ')
      .split(/\s+/).length,
    900,
  );
  const uploads = fake.calls.filter((c) => c.method === 'files.uploadV2').map((c) => c.args);
  assert.deepEqual(uploads, [
    {
      channel_id: CHANNEL,
      thread_ts: '1700000000.000100',
      file: 'png-bytes',
      filename: 'plot.png',
      initial_comment: 'the figure',
    },
  ]);
  assert.deepEqual(
    f.store.all<any>('SELECT status FROM outbox ORDER BY created_at').map((r) => r.status),
    ['sent', 'sent'],
  );
});

test('Slack and Discord delivery each take only their own conversations', async (t) => {
  const { slack, fake, f } = setup(t);
  await slack.connect('xoxb-test', 'xapp-test');
  const discordSession = f.store.ensureSession('987654');
  f.store.outbox(discordSession.id, 'for discord', { key: 'd', origin: 'agent' });
  const slackSession = f.store.ensureSession(CHANNEL);
  f.store.outbox(slackSession.id, 'for slack', { key: 's', origin: 'agent' });
  await slack.delivery.tick();
  assert.deepEqual(
    fake.calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.args.text),
    ['for slack'],
  );
  const seen: string[] = [];
  const discord = new Delivery(
    f.store,
    async (channel) => {
      seen.push(channel);
      return 'id';
    },
    (channel) => !isSlackConversation(channel),
  );
  await discord.tick();
  assert.deepEqual(seen, ['987654']);
});

test('Slack recovers messages missed during downtime from a durable cursor, threads included', async (t) => {
  const { slack, fake, inbound, event, f } = setup(t);
  const root = event('thread starter');
  const missed = event('sent while down');
  const reply = event('a reply while down', { thread_ts: root.ts });
  fake.history.push(
    { ...root, channel: undefined, reply_count: 1, thread_ts: root.ts },
    { ...missed, channel: undefined },
  );
  fake.replies.set(root.ts, [{ ...reply, channel: undefined }]);
  await slack.connect('xoxb-test', 'xapp-test');
  assert.deepEqual(
    inbound().map((r) => [r.channel_id, r.content]),
    [
      [CHANNEL, 'thread starter'],
      [CHANNEL, 'sent while down'],
      [`${CHANNEL}-${root.ts}`, 'a reply while down'],
    ],
  );
  const cursor = (id: string) =>
    f.store.get<{ ts: string }>('SELECT ts FROM slack_cursors WHERE conversation_id=?', id)?.ts;
  assert.equal(cursor(CHANNEL), missed.ts);
  assert.equal(cursor(`${CHANNEL}-${root.ts}`), reply.ts);
  // Recovered input is not acknowledged with a reaction, and a second pass reads from the cursor.
  assert.equal(fake.calls.filter((c) => c.method === 'reactions.add').length, 0);
  await slack.backfill();
  assert.equal(inbound().length, 3);
  const last = fake.calls.filter((c) => c.method === 'conversations.history').at(-1)!;
  assert.equal(last.args.oldest, missed.ts);
  // The cursor table lives next to Discord's, which keeps its own rows.
  f.store.exec("INSERT INTO discord_cursors(channel_id,message_id) VALUES('987654','1')");
  assert.equal(f.store.all('SELECT * FROM discord_cursors').length, 1);
});

test('Slack text conversion escapes markup characters and keeps code as written', () => {
  assert.equal(toSlackText('**bold** <@U1> & ~~gone~~'), '*bold* &lt;@U1&gt; &amp; ~gone~');
  assert.equal(toSlackText('## Result'), '*Result*');
  assert.equal(toSlackText('[docs](https://example.com/a)'), '<https://example.com/a|docs>');
  assert.equal(toSlackText('```\n**x** <y>\n```'), '```\n**x** &lt;y&gt;\n```');
  const notice = slackPayloads(
    { id: 'n', origin: 'notice', content: 'quota', file_path: null } as any,
    true,
  );
  assert.deepEqual(notice, [{ content: '_Clawstrum notice_\nquota', files: [] }]);
});

test('a config with only a slack section loads, and a Discord-only config is unchanged', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.config.platforms, undefined);
  assert.equal(f.config.slack, undefined);
  assert.throws(
    () =>
      configSchema.parse({
        version: 1,
        platforms: ['slack'],
        accounts: [{ id: 'a', provider: 'claude', home: f.home }],
      }),
    /slack/,
  );
  const both = configSchema.parse({
    version: 1,
    platforms: ['discord', 'slack'],
    discord: { ownerIds: ['123456'] },
    slack: { ownerIds: [OWNER], channelIds: [CHANNEL] },
    accounts: [{ id: 'a', provider: 'claude', home: f.home }],
  });
  assert.deepEqual(both.platforms, ['discord', 'slack']);
  assert.equal(both.slack!.botTokenEnv, 'SLACK_BOT_TOKEN');
  assert.equal(both.slack!.appTokenEnv, 'SLACK_APP_TOKEN');
});

test('Slack files download from files.slack.com with the bot token, and only from there', async (t) => {
  const { slack, f } = setup(t);
  await slack.connect('xoxb-test', 'xapp-test');
  const seen: Array<{ url: string; auth?: string }> = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, options: any) => {
    seen.push({ url: String(url), auth: options?.headers?.Authorization });
    return new Response('audio-bytes');
  });
  const session = f.store.ensureSession(CHANNEL);
  const attachment = (url: string) => ({
    name: 'clip.webm',
    url,
    size: 11,
    contentType: 'audio/webm',
  });
  for (const [id, url] of [
    ['C0SHARED1-1.000001', 'https://files.slack.com/files-pri/T1-F1/download/clip.webm'],
    ['C0SHARED1-1.000002', 'https://evil.example.com/clip.webm'],
  ] as const)
    f.store.enqueue({
      id,
      sessionId: session.id,
      author: 'owner',
      content: '',
      attachments: [attachment(url)],
      at: Date.now(),
    });
  const rows = f.store.all<any>('SELECT * FROM inbound ORDER BY id');
  const ready = await downloadAttachments(f.store, rows, session.workspace, 1000);
  assert.deepEqual(
    ready.map((r) => r.id),
    ['C0SHARED1-1.000001'],
  );
  assert.deepEqual(seen, [
    {
      url: 'https://files.slack.com/files-pri/T1-F1/download/clip.webm',
      auth: 'Bearer xoxb-test',
    },
  ]);
  assert.equal(mainChannelId(slack.config), CHANNEL, 'the first Slack channel is the main channel');
});
