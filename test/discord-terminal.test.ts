import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configSchema, configWarnings, channelReloader, readConfig } from '../src/config.js';
import { Discord, unwrapCommand } from '../src/discord.js';
import { Engine } from '../src/engine.js';
import { bashQuote, formatResult, stripAnsi, TerminalManager } from '../src/terminal.js';
import { collectDashboardData, renderDashboardPosts } from '../src/dashboard.js';
import { fixture, ok } from './helpers.js';

const TERMINAL = '1587886631132864522';
const OWNER = '123456';

function setup(t: any, settings: Record<string, unknown> = {}) {
  const f = fixture(t);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-term-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  (f.config.discord as any).terminalChannelIds = [TERMINAL];
  Object.assign(f.config.discord.terminal, { cwd, ...settings });
  const discord = new Discord(
    f.config,
    f.store,
    new Engine(f.config, f.store, { claude: ok, codex: ok }),
  );
  t.after(() => discord.terminal.closeAll());
  (discord.client as any).user = { id: '999999', username: 'Kemp' };
  const sent: any[] = [];
  const channel: any = {
    id: TERMINAL,
    name: 'terminal',
    isTextBased: () => true,
    isThread: () => false,
    send: async (payload: any) => {
      sent.push(payload);
      return { id: String(sent.length) };
    },
    sendTyping: async () => undefined,
  };
  let n = 0;
  const message = (
    content: string,
    opts: { author?: string; bot?: boolean; id?: string } = {},
  ) => ({
    id: opts.id ?? String(5000 + n++),
    createdTimestamp: Date.now() + n,
    author: { id: opts.author ?? OWNER, bot: !!opts.bot, displayName: 'owner' },
    guildId: '555555',
    channelId: TERMINAL,
    channel,
    content,
    attachments: new Map(),
    mentions: { users: new Map(), roles: new Map() },
    react: async () => undefined,
  });
  const send = (content: string, opts: { author?: string; bot?: boolean; id?: string } = {}) =>
    (discord as any).onMessage(message(content, opts), true);
  return { f, discord, send, sent, cwd, message };
}

const countAll = (f: any, table: string, where = '1=1') =>
  f.store.get(`SELECT count(*) n FROM ${table} WHERE ${where}`).n as number;

test('a terminal message runs in the shell and is never enqueued, archived or given a session', async (t) => {
  const { f, send, sent } = setup(t);
  const sessions = countAll(f, 'sessions');
  await send('echo hello-terminal');
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /```\nhello-terminal\n```/);
  assert.equal(countAll(f, 'inbound'), 0);
  assert.equal(countAll(f, 'history_records'), 0);
  assert.equal(countAll(f, 'outbox'), 0);
  assert.equal(countAll(f, 'sessions'), sessions, 'no session was created');
  assert.equal(countAll(f, 'sessions', `channel_id='${TERMINAL}'`), 0);
  assert.equal(countAll(f, 'command_receipts', `message_id='terminal:5000'`), 1);
});

test('a terminal channel not listed in channelIds is admitted, but only for owners', async (t) => {
  const { f, send, sent } = setup(t);
  assert.equal(f.config.discord.channelIds.includes(TERMINAL), false);
  await send('echo from-stranger', { author: '424242' });
  await send('echo from-bot', { author: OWNER, bot: true });
  assert.equal(sent.length, 0, 'non-owners and bots are ignored silently');
  await send('echo from-owner');
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /from-owner/);
});

test('the same Discord message never runs twice, and recovery replays never run', async (t) => {
  const { f, discord, send, sent, message } = setup(t);
  await send('echo once', { id: '7001' });
  await send('echo once', { id: '7001' });
  assert.equal(sent.length, 1);
  await (discord as any).onMessage(message('echo replayed', { id: '7002' }), false);
  assert.equal(sent.length, 1);
  assert.equal(countAll(f, 'inbound'), 0);
});

test('a channel in both lists works as a terminal, and config warns about it', async (t) => {
  const { f, send, sent } = setup(t);
  (f.config.discord as any).channelIds = ['987654', TERMINAL];
  await send('echo both');
  assert.equal(sent.length, 1);
  assert.equal(countAll(f, 'inbound'), 0);
  assert.equal(countAll(f, 'sessions', `channel_id='${TERMINAL}'`), 0);
  const warnings = configWarnings(f.config);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /both discord\.channelIds and discord\.terminalChannelIds/);
  (f.config.discord as any).channelIds = ['987654'];
  assert.deepEqual(configWarnings(f.config), []);
});

test('cd and export carry over; !reset starts a fresh shell back in the default directory', async (t) => {
  const { send, sent, cwd } = setup(t);
  fs.mkdirSync(path.join(cwd, 'sub'));
  await send('cd sub && export CLAWSTRUM_T=kept');
  assert.equal(sent[0].content, '(no output, exit 0)');
  await send('pwd; echo "$CLAWSTRUM_T"');
  assert.equal(sent[1].content, '```\n' + path.join(cwd, 'sub') + '\nkept\n```');
  await send('!status');
  assert.match(sent[2].content, new RegExp(`cwd ${path.join(cwd, 'sub')}`));
  assert.match(sent[2].content, /idle/);
  await send('!reset');
  assert.match(sent[3].content, /Fresh shell started/);
  await send('pwd; echo "[$CLAWSTRUM_T]"');
  assert.equal(sent[4].content, '```\n' + cwd + '\n[]\n```');
});

test('^C stops a running sleep and the shell keeps its state', async (t) => {
  const { send, sent } = setup(t);
  await send('export KEEP=yes');
  const started = Date.now();
  const running = send('sleep 30');
  await new Promise((r) => setTimeout(r, 700));
  await send('!status');
  assert.match(sent[1].content, /running for .*: sleep 30/);
  await send('^C');
  await running;
  assert.ok(Date.now() - started < 10000, 'sleep was stopped early');
  const reply = sent.find((p) => /stopped by \^C/.test(p.content));
  assert.ok(reply, JSON.stringify(sent.map((p) => p.content)));
  assert.match(reply.content, /exit 130/);
  await send('echo "$KEEP"');
  assert.match(sent.at(-1).content, /```\nyes\n```/);
});

test('the time limit stops a command and reports it', async (t) => {
  const { send, sent } = setup(t, { commandTimeoutMs: 1000 });
  const started = Date.now();
  await send('echo before; sleep 30');
  assert.ok(Date.now() - started < 10000);
  assert.match(sent[0].content, /before/);
  assert.match(sent[0].content, /time limit reached/);
  await send('echo still-alive');
  assert.match(sent[1].content, /still-alive/);
});

test('a bash loop that ignores ^C is replaced by a fresh shell', async (t) => {
  const { send, sent } = setup(t, { commandTimeoutMs: 1000 });
  await send('while true; do :; done');
  assert.match(sent[0].content, /time limit reached/);
  await send('echo fresh');
  assert.match(sent[1].content, /fresh/);
});

test('long output goes inline in part and whole as a .txt attachment', async (t) => {
  const { send, sent } = setup(t);
  await send('seq 1 3000');
  const reply = sent[0];
  assert.ok(reply.content.length <= 1900, String(reply.content.length));
  assert.match(reply.content, /^```\n1\n2\n3\n/);
  assert.match(reply.content, /attached as output-\d+\.txt/);
  assert.equal(reply.files.length, 1);
  const full = reply.files[0].attachment.toString('utf8');
  assert.equal(full.split('\n').length, 3000);
  assert.ok(full.endsWith('2999\n3000'));
});

test('stderr is merged, a failing exit code is shown, and a syntax error does not hang', async (t) => {
  const { send, sent } = setup(t);
  await send('echo out; echo err >&2; exit_code() { return 3; }; exit_code');
  assert.match(sent[0].content, /out\nerr/);
  assert.match(sent[0].content, /exit 3/);
  await send("echo 'unclosed");
  assert.match(sent[1].content, /syntax error/);
  assert.match(sent[1].content, /exit [12]/);
  await send('```bash\necho fenced\n```');
  assert.match(sent[2].content, /```\nfenced\n```/);
});

test('exit in the shell starts a fresh one next time', async (t) => {
  const { send, sent } = setup(t);
  await send('exit 4');
  assert.match(sent[0].content, /exited with code 4/);
  await send('echo back');
  assert.match(sent[1].content, /back/);
});

test('closeAll kills a running command and its shell', async (t) => {
  const manager = new TerminalManager(() => ({
    commandTimeoutMs: 60000,
    maxOutputChars: 1900,
    shell: '/bin/bash',
    cwd: os.tmpdir(),
  }));
  const running = manager.run('1', 'sleep 30');
  await new Promise((r) => setTimeout(r, 300));
  const pid = manager.shellPid('1')!;
  assert.ok(pid);
  await manager.closeAll();
  const reply = await running;
  assert.match(reply.content, /killed by SIGKILL/);
  assert.throws(() => process.kill(pid, 0));
});

test('helpers: quoting, ANSI stripping, unwrapping, formatting', () => {
  assert.equal(bashQuote("a'b\\c\n"), "$'a\\x27b\\x5cc\\x0a'");
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m\r\n10%\r50%\r100%'), 'red\n100%');
  assert.equal(unwrapCommand('`ls -la`'), 'ls -la');
  assert.equal(unwrapCommand('```\nls\npwd\n```'), 'ls\npwd');
  assert.equal(unwrapCommand('ls'), 'ls');
  const base = { durationMs: 5, timedOut: false, interrupted: false, droppedChars: 0 };
  assert.equal(
    formatResult({ ...base, output: '', exitCode: 0 }, 1900).content,
    '(no output, exit 0)',
  );
  assert.equal(
    formatResult({ ...base, output: '', exitCode: 1 }, 1900).content,
    '(no output, exit 1)',
  );
  assert.match(formatResult({ ...base, output: 'a```b', exitCode: 0 }, 1900).content, /a`​``b/);
});

test('config: defaults, live reload of terminalChannelIds, and the dashboard line', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-term-cfg-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (terminalChannelIds: string[], n: number) => {
    const file = path.join(home, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        discord: { ownerIds: [OWNER], channelIds: ['111111'], terminalChannelIds },
        accounts: [{ id: 'a', provider: 'claude', home: path.join(home, 'a') }],
      }),
    );
    const at = new Date(Date.UTC(2026, 0, 1) + n * 1000);
    fs.utimesSync(file, at, at);
  };
  write([], 1);
  const config = readConfig(home, { applyTokens: false });
  assert.deepEqual(config.discord.terminalChannelIds, []);
  assert.deepEqual(config.discord.terminal, {
    commandTimeoutMs: 600000,
    maxOutputChars: 1900,
    shell: '/bin/bash',
  });
  const reload = channelReloader(home, config, 0);
  write([TERMINAL], 2);
  reload();
  assert.deepEqual(config.discord.terminalChannelIds, [TERMINAL]);
  assert.throws(() =>
    configSchema.parse({
      version: 1,
      discord: { ownerIds: [OWNER], terminal: { maxOutputChars: 5000 } },
      accounts: [{ id: 'a', provider: 'claude', home: path.join(home, 'a') }],
    }),
  );
  const posts = renderDashboardPosts(collectDashboardData(home, config));
  const channels = posts.find((p) => p.key === 'channels')!;
  assert.match(channels.body, new RegExp(`Terminal channels .*: ${TERMINAL}`));
  const configPost = posts.map((p) => p.body).join('\n');
  assert.match(configPost, /discord\.terminalChannelIds: current=/);
  assert.match(configPost, /discord\.terminal\.commandTimeoutMs: current=600000/);
});

test('a thread under a terminal channel has its own shell, kept until the channel is unlisted', async (t) => {
  const { f, discord, send, sent, cwd, message } = setup(t);
  const thread: any = {
    id: '1587886631132869999',
    name: 'thread',
    parentId: TERMINAL,
    isTextBased: () => true,
    isThread: () => true,
    send: async (payload: any) => {
      sent.push(payload);
      return { id: String(sent.length) };
    },
    sendTyping: async () => undefined,
  };
  fs.mkdirSync(path.join(cwd, 'other'));
  await send('cd other');
  const inThread = { ...message('pwd'), channelId: thread.id, channel: thread };
  await (discord as any).onMessage(inThread, true);
  assert.equal(sent[1].content, '```\n' + cwd + '\n```', 'the thread shell did not inherit cd');
  assert.equal(countAll(f, 'sessions', `channel_id='${thread.id}'`), 0);
  discord.terminal.prune([TERMINAL]);
  assert.ok(discord.terminal.shellPid(thread.id), 'thread shell kept while its parent is listed');
  discord.terminal.prune([]);
  assert.equal(discord.terminal.shellPid(thread.id), undefined);
  assert.equal(discord.terminal.shellPid(TERMINAL), undefined);
});
