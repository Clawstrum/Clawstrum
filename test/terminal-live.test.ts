import test from 'node:test';
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Discord } from '../src/discord.js';
import { Engine } from '../src/engine.js';
import { terminalShellEnv } from '../src/terminal.js';
import {
  cgroupDir,
  detectLiveScope,
  formatLiveScreen,
  inUserService,
  liveCommand,
  liveFooter,
  liveInput,
  LiveSession,
  LiveTerminals,
  LIVE_MAX_CHARS,
  liveScopeUnit,
  liveServerCommand,
  shQuote,
  tmuxLiteral,
} from '../src/terminal-live.js';
import { fixture, ok } from './helpers.js';

const TERMINAL = '1587886631132864522';
const OWNER = '123456';
const hasTmux = !!LiveSession.tmuxFor(terminalShellEnv(process.env));
const needTmux = hasTmux ? {} : { skip: 'tmux is not installed' };
/** Running under a systemd user service (for example a login-node shell of the daemon). */
const scopeHere = hasTmux ? detectLiveScope() : undefined;
const needScope = scopeHere
  ? {}
  : { skip: 'not in a systemd user service with systemd-run, so tmux starts directly' };
/** Socket names unique to this test process, so a live daemon's sessions are never touched. */
let socketCount = 0;
const prefix = () => `clawstrum-test-${process.pid}-${socketCount++}-`;

async function until<T>(what: string, check: () => T | undefined | false, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('live keys: control messages map to tmux keys, other text is typed then Enter', () => {
  assert.deepEqual(liveInput('!enter'), { kind: 'key', key: 'Enter' });
  assert.deepEqual(liveInput(' !up '), { kind: 'key', key: 'Up' });
  assert.deepEqual(liveInput('!down'), { kind: 'key', key: 'Down' });
  assert.deepEqual(liveInput('!left'), { kind: 'key', key: 'Left' });
  assert.deepEqual(liveInput('!right'), { kind: 'key', key: 'Right' });
  assert.deepEqual(liveInput('!tab'), { kind: 'key', key: 'Tab' });
  assert.deepEqual(liveInput('!esc'), { kind: 'key', key: 'Escape' });
  assert.deepEqual(liveInput('!bs'), { kind: 'key', key: 'BSpace' });
  assert.deepEqual(liveInput('^C'), { kind: 'key', key: 'C-c' });
  assert.deepEqual(liveInput('^D'), { kind: 'key', key: 'C-d' });
  assert.deepEqual(liveInput('!detach'), { kind: 'detach' });
  assert.deepEqual(liveInput('!kill'), { kind: 'kill' });
  assert.deepEqual(liveInput('!type 1'), { kind: 'text', text: '1', enter: false });
  assert.deepEqual(liveInput('hello world\n'), { kind: 'text', text: 'hello world', enter: true });
  // Not a control: typed as text.
  assert.deepEqual(liveInput('!toString'), { kind: 'text', text: '!toString', enter: true });
  assert.deepEqual(liveInput('^c'), { kind: 'text', text: '^c', enter: true });
  assert.deepEqual(liveCommand('!live claude --help'), { kind: 'live', command: 'claude --help' });
  assert.deepEqual(liveCommand('!live'), { kind: 'live', command: '' });
  assert.deepEqual(liveCommand('!attach'), { kind: 'attach' });
  assert.equal(liveCommand('!lively'), undefined);
  assert.equal(liveCommand('ls'), undefined);
  assert.equal(tmuxLiteral('echo hi;'), 'echo hi\\;');
  assert.equal(tmuxLiteral('a;b'), 'a;b');
  assert.equal(shQuote("it's"), "'it'\\''s'");
});

test('live screen formatting: code block, trimmed rows, footer, and a full 80 x 22 screen fits', () => {
  const footer = (cut: number) => liveFooter('claude', { attached: true, cut });
  const text = formatLiveScreen('a   \n```\n\n  b\n\n\n', footer);
  assert.equal(text, '```\na\n`​``\n\n  b\n```\n' + footer(0));
  assert.match(footer(0), /^live: claude \| running \| .*!enter.*\^C.*!detach, !kill$/);
  assert.equal(formatLiveScreen('\n\n', footer).split('\n')[1], '(blank screen)');
  const full = Array.from({ length: 22 }, (_, i) => String(i % 10).repeat(80)).join('\n');
  const shown = formatLiveScreen(full, footer);
  assert.ok(shown.length <= LIVE_MAX_CHARS, `${shown.length}`);
  assert.equal(shown.split('\n').filter((l) => /^\d{80}$/.test(l)).length, 22);
  // Too big for one message: rows go from the top and the footer says how many.
  const big = Array.from({ length: 40 }, (_, i) => String(i % 10).repeat(120)).join('\n');
  const cut = formatLiveScreen(big, footer);
  assert.ok(cut.length <= LIVE_MAX_CHARS);
  assert.match(cut, /top \d+ rows not shown/);
  assert.ok(cut.includes('9'.repeat(120)), 'the bottom row is kept');
  assert.match(
    liveFooter('vim', { exitCode: 0, attached: true }),
    /exited with code 0 \| back to normal commands/,
  );
  assert.match(liveFooter('vim', { attached: false }), /detached, still running/);
  assert.ok(!/[–—]/.test(footer(3) + liveFooter('x', { attached: false })));
});

type Post = { id: number; content: string; deleted: boolean };
function fakeIO() {
  const posts: Post[] = [];
  return {
    posts,
    io: {
      post: async (_target: unknown, content: string) => {
        const p = { id: posts.length, content, deleted: false };
        posts.push(p);
        return p;
      },
      edit: async (p: Post, content: string) => {
        p.content = content;
      },
      remove: async (p: Post) => {
        p.deleted = true;
      },
    },
    /** The newest message that is not deleted. */
    screen: () => posts.filter((p) => !p.deleted).pop()?.content ?? '',
  };
}

function manager(t: any, env: Record<string, string> = terminalShellEnv(process.env)) {
  const fake = fakeIO();
  const settings = { liveIntervalMs: 1000, liveColumns: 80, liveRows: 22, shell: '/bin/bash' };
  const live = new LiveTerminals<unknown, Post>(
    () => settings,
    () => env,
    fake.io,
    prefix(),
  );
  t.after(() => live.killAll());
  return { live, ...fake };
}

test(
  'a real tmux session: typed text runs, the screen shows it, and exit returns to commands',
  needTmux,
  async (t) => {
    const { live, screen, posts } = manager(t);
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-live-')));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    assert.equal(await live.start('c1', null, 'bash --norc --noprofile', cwd), undefined);
    assert.ok(live.attached('c1'));
    await until('a prompt', () => screen().includes('live: bash --norc --noprofile | running'));
    assert.equal(await live.input('c1', liveInput('echo hi; pwd')), undefined);
    await until('echo output', () => /^hi$/m.test(screen()) && screen().includes(cwd));
    // Typed input moves the screen to a new message at the bottom and deletes the old one.
    assert.ok(posts.length >= 2 && posts.slice(0, -1).every((p) => p.deleted));
    const status = await live.status('c1');
    assert.match(status!, /live: bash --norc --noprofile \(attached, running/);
    assert.match(status!, new RegExp(`tmux -L ${live.socket('c1')} attach -t live`));
    await live.input('c1', liveInput('exit 7'));
    await until('the exit', () => screen().includes('exited with code 7'));
    assert.ok(!live.attached('c1'));
    assert.match(screen(), /^hi$/m, 'the final screen is kept');
    assert.equal(
      await LiveSession.find(live.socket('c1'), terminalShellEnv(process.env)),
      undefined,
    );
  },
);

test(
  'a redraw program: cursor moves and clears give the screen, not the byte stream',
  needTmux,
  async (t) => {
    const { live, screen } = manager(t);
    const program =
      "printf '\\033[2J\\033[HAAAA\\nBBBB\\nCCCC'; printf '\\033[1;1HXX\\033[3;1H\\033[2K\\033[31mred\\033[0m'; sleep 30";
    assert.equal(await live.start('c2', null, program, os.tmpdir()), undefined);
    const shown = await until('the redrawn screen', () => /red/.test(screen()) && screen());
    assert.match(shown, /```\nXXAA\nBBBB\nred\n```/);
    // The footer repeats the start of the command, so only the screen part is checked here.
    const screenText = shown.split('```')[1]!;
    assert.ok(!screenText.includes('\x1b'), 'no escape codes');
    assert.ok(!screenText.includes('CCCC'), 'the cleared line is gone');
    // ^C reaches the program (sleep), not the wrapper, which still records the exit code.
    await live.input('c2', liveInput('^C'));
    await until('the ^C exit', () => screen().includes('exited with code 130'));
  },
);

test(
  '!detach keeps the program, !attach shows it again in a new message, !kill ends it',
  needTmux,
  async (t) => {
    const { live, screen, posts } = manager(t);
    await live.start('c3', null, 'cat', os.tmpdir());
    await until('first screen', () => screen().includes('running'));
    assert.match(await live.detach('c3'), /^Detached/);
    assert.ok(!live.attached('c3'));
    await until('detached footer', () => screen().includes('detached, still running'));
    const count = posts.length;
    // Typing while detached is refused here; the Discord layer runs it as a normal command.
    assert.equal(await live.input('c3', liveInput('nope')), 'No live session is attached.');
    assert.equal(await live.attach('c3', null), undefined);
    assert.ok(live.attached('c3'));
    await until('a new message', () => posts.length > count && screen().includes('| running'));
    assert.equal(
      await live.start('c3', null, 'top', os.tmpdir()),
      'A live session is already open (cat). !attach shows it, !kill ends it.',
    );
    assert.match(await live.kill('c3'), /^Killed the live session \(cat\)/);
    assert.equal(
      await LiveSession.find(live.socket('c3'), terminalShellEnv(process.env)),
      undefined,
    );
    assert.equal(await live.kill('c3'), 'No live session.');
  },
);

test(
  'a tmux server left by an earlier daemon is found by !attach and ended by !kill',
  needTmux,
  async (t) => {
    const env = terminalShellEnv(process.env);
    const first = manager(t, env);
    await first.live.start('c4', null, 'cat', os.tmpdir());
    await until('first screen', () => first.screen().includes('running'));
    await first.live.closeAll();
    // A new manager with the same socket prefix, as after a daemon restart that kept tmux.
    const fake = fakeIO();
    const settings = { liveIntervalMs: 1000, liveColumns: 80, liveRows: 22, shell: '/bin/bash' };
    const again = new LiveTerminals<unknown, Post>(
      () => settings,
      () => env,
      fake.io,
      first.live.socketPrefix,
    );
    t.after(() => again.kill('c4'));
    assert.match((await again.status('c4'))!, /from before still running/);
    assert.match(
      (await again.start('c4', null, 'top', os.tmpdir()))!,
      /from before is still running/,
    );
    assert.equal(await again.attach('c4', null), undefined);
    await until('adopted screen', () => fake.screen().includes('live: earlier session | running'));
    assert.match(await again.kill('c4'), /^Killed/);
  },
);

test(
  'the live program gets the filtered environment, without daemon secrets',
  needTmux,
  async (t) => {
    const env = terminalShellEnv({ ...process.env, FAKE_LIVE_TOKEN: 'fake-value-not-a-secret' });
    const { live, screen } = manager(t, env);
    await live.start(
      'c5',
      null,
      'echo "[${FAKE_LIVE_TOKEN:-absent}] [$TERM]"; sleep 30',
      os.tmpdir(),
    );
    const shown = await until(
      'env line',
      () => /\[absent\] \[(screen|tmux)/.test(screen()) && screen(),
    );
    assert.ok(!shown.includes('fake-value'));
  },
);

function discordSetup(t: any) {
  const f = fixture(t);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-live-d-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  (f.config.discord as any).terminalChannelIds = [TERMINAL];
  Object.assign(f.config.discord.terminal, { cwd, liveIntervalMs: 1000 });
  const discord = new Discord(
    f.config,
    f.store,
    new Engine(f.config, f.store, { claude: ok, codex: ok }),
    { terminalSocketPrefix: prefix() },
  );
  t.after(async () => {
    await discord.live.killAll();
    await discord.terminal.closeAll();
  });
  (discord.client as any).user = { id: '999999', username: 'Clawstrum' };
  const sent: any[] = [];
  const channel: any = {
    id: TERMINAL,
    name: 'terminal',
    isTextBased: () => true,
    isThread: () => false,
    send: async (payload: any) => {
      const posted: any = {
        id: String(sent.length),
        payload,
        deleted: false,
        edit: async (p: any) => {
          posted.payload = { ...posted.payload, ...p };
        },
        delete: async () => {
          posted.deleted = true;
        },
      };
      sent.push(posted);
      return posted;
    },
    sendTyping: async () => undefined,
  };
  let n = 0;
  const send = (content: string) =>
    (discord as any).onMessage(
      {
        id: String(7000 + n++),
        createdTimestamp: Date.now() + n,
        author: { id: OWNER, bot: false, displayName: 'owner' },
        guildId: '555555',
        channelId: TERMINAL,
        channel,
        content,
        attachments: new Map(),
        mentions: { users: new Map(), roles: new Map() },
        react: async () => undefined,
      },
      true,
    );
  const visible = () => sent.filter((p) => !p.deleted).map((p) => p.payload.content as string);
  const last = () => visible().pop() ?? '';
  return { discord, send, sent, visible, last, cwd };
}

test(
  'Discord: !live takes over the channel until !detach, then normal commands work again',
  needTmux,
  async (t) => {
    const { discord, send, last, visible, cwd } = discordSetup(t);
    await send('cd /tmp && echo moved');
    await send('!live bash --norc --noprofile');
    await until('live screen', () => last().includes('live: bash --norc --noprofile | running'));
    // Started in the terminal shell's directory.
    await send('pwd');
    await until('pwd in tmux', () => /^\/tmp$/m.test(last()) && last().includes('| running'));
    assert.ok(
      !visible().some((c) => c.startsWith('```\n/tmp\n```')),
      'pwd did not run in the shell',
    );
    await send('^C');
    await send('!status');
    await until('status', () => visible().some((c) => /live: bash .*attached, running/.test(c)));
    await send('!detach');
    await until('detached', () => visible().some((c) => c.startsWith('Detached.')));
    await send('echo normal-again');
    await until('normal command', () => visible().some((c) => c === '```\nnormal-again\n```'));
    await send('!enter');
    await until('refused key', () =>
      visible().some((c) => c.startsWith('No live session is attached')),
    );
    await send('!attach');
    await until('attached again', () => last().includes('| running'));
    await send('!reset');
    await until('reset', () =>
      visible().some((c) => /^Killed the live session .*Fresh shell started/.test(c)),
    );
    assert.equal(discord.live.attached(TERMINAL), false);
    assert.equal(
      await LiveSession.find(discord.live.socket(TERMINAL), terminalShellEnv(process.env)),
      undefined,
    );
    assert.ok(cwd);
  },
);

test(
  'Discord: when the program exits, the final screen is posted and commands run again',
  needTmux,
  async (t) => {
    const { send, last, visible } = discordSetup(t);
    await send('!live sh -c "echo bye-now; exit 3"');
    await until('final screen', () => last().includes('exited with code 3'));
    assert.match(last(), /bye-now/);
    await send('echo after-exit');
    await until('normal command', () => visible().some((c) => c === '```\nafter-exit\n```'));
    await send('!live');
    await until('usage', () => visible().some((c) => c.startsWith('Usage: !live <command>')));
  },
);

test('a detached program that exited is cleared by the next !live', needTmux, async (t) => {
  const { live, screen } = manager(t);
  await live.start('c6', null, 'sleep 1', os.tmpdir());
  await until('first screen', () => screen().includes('running'));
  await live.detach('c6');
  await new Promise((r) => setTimeout(r, 1500));
  assert.match((await live.status('c6'))!, /detached, exited with code 0/);
  assert.equal(await live.start('c6', null, 'cat', os.tmpdir()), undefined);
  await until('new program', () => screen().includes('live: cat | running'));
});

test('scope detection: only inside a systemd user service, with systemd-run and a bus', () => {
  const v2 = '0::/user.slice/user-1000.slice/user@1000.service/clawstrum.service\n';
  const v1 =
    '11:memory:/user.slice\n1:name=systemd:/user.slice/user-1.slice/user@1.service/app.slice/x.service\n';
  assert.ok(inUserService(v2));
  assert.ok(inUserService(v1));
  assert.ok(!inUserService('0::/user.slice/user-1.slice/session-3.scope\n'), 'an ssh login');
  assert.ok(!inUserService('0::/user.slice/user-1.slice/user@1.service/init.scope\n'));
  assert.ok(!inUserService('0::/system.slice/clawstrum.service\n'), 'a system service');
  assert.ok(!inUserService('0::/slurm/uid_1/job_2/step_0/task_0\n'));
  const env = { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/1' };
  const scope = detectLiveScope(env, () => v2, 'linux');
  if (fs.existsSync('/usr/bin/systemd-run') || fs.existsSync('/bin/systemd-run')) {
    assert.ok(scope && /systemd-run$/.test(scope.systemdRun));
    assert.deepEqual(scope.busEnv, { XDG_RUNTIME_DIR: '/run/user/1' });
  }
  assert.equal(
    detectLiveScope(env, () => v2, 'darwin'),
    undefined,
  );
  assert.equal(
    detectLiveScope({ ...env, CLAWSTRUM_LIVE_SCOPE: '0' }, () => v2, 'linux'),
    undefined,
  );
  assert.equal(
    detectLiveScope(env, () => '0::/slurm/job_2\n', 'linux'),
    undefined,
  );
  assert.equal(
    detectLiveScope(
      env,
      () => {
        throw new Error('no /proc');
      },
      'linux',
    ),
    undefined,
  );
  assert.equal(
    detectLiveScope({ PATH: '/usr/bin:/bin' }, () => v2, 'linux'),
    undefined,
    'no bus',
  );
  assert.equal(
    cgroupDir(v2),
    '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/clawstrum.service',
  );
  assert.equal(
    cgroupDir(v1),
    '/sys/fs/cgroup/systemd/user.slice/user-1.slice/user@1.service/app.slice/x.service',
  );
  assert.match(liveScopeUnit('clawstrum-term-123'), /^clawstrum-term-123-[0-9a-f]{6}$/);
  assert.match(liveScopeUnit('a b/c'), /^a_b_c-[0-9a-f]{6}$/);
});

test('the command that creates the tmux server: direct, or under systemd-run --user --scope', () => {
  const args = ['-u', '-L', 'sock', 'new-session', '-d'];
  const filtered = { PATH: '/usr/bin', HOME: '/h' };
  assert.deepEqual(liveServerCommand('/usr/bin/tmux', args, filtered), {
    file: '/usr/bin/tmux',
    args,
    env: filtered,
  });
  const scope = {
    systemdRun: '/usr/bin/systemd-run',
    envProgram: '/usr/bin/env',
    busEnv: {
      XDG_RUNTIME_DIR: '/run/user/1',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus',
    },
  };
  // The bus variables reach systemd-run only, and are removed again before tmux starts.
  assert.deepEqual(liveServerCommand('/usr/bin/tmux', args, filtered, scope, 'sock-abc123'), {
    file: '/usr/bin/systemd-run',
    args: [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      '--unit=sock-abc123',
      '--',
      '/usr/bin/env',
      '-u',
      'XDG_RUNTIME_DIR',
      '-u',
      'DBUS_SESSION_BUS_ADDRESS',
      '/usr/bin/tmux',
      ...args,
    ],
    env: { ...filtered, ...scope.busEnv },
  });
  // Already in the filtered environment: kept for the program, nothing to remove.
  const withBus = { ...filtered, ...scope.busEnv };
  const cmd = liveServerCommand('/usr/bin/tmux', args, withBus, scope, 'u');
  assert.deepEqual(cmd.args.slice(cmd.args.indexOf('--')), ['--', '/usr/bin/tmux', ...args]);
  assert.deepEqual(cmd.env, withBus);
});

test(
  'under a systemd user service, tmux runs in its own scope, without daemon secrets, and !kill empties it',
  needScope,
  async (t) => {
    const env = terminalShellEnv({ ...process.env, FAKE_LIVE_TOKEN: 'fake-value-not-a-secret' });
    // Without the bus variables, so the env -u path is the one used.
    delete env.XDG_RUNTIME_DIR;
    delete env.DBUS_SESSION_BUS_ADDRESS;
    const { live, screen } = manager(t, env);
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-live-s-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // A child that ignores the hangup tmux sends on kill-server.
    await live.start(
      'c7',
      null,
      `nohup sleep 3001 >/dev/null 2>&1 & echo $! > ${dir}/pid; echo started; sleep 300`,
      dir,
    );
    await until('started', () => /^started$/m.test(screen()));
    const session = await LiveSession.find(live.socket('c7'), env);
    const pid = (await session!.tmux(['display-message', '-p', '#{pid}'])).trim();
    const cgroup = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    const own = fs.readFileSync('/proc/self/cgroup', 'utf8');
    assert.match(cgroup, new RegExp(`/${live.socket('c7')}-[0-9a-f]{6}\\.scope$`, 'm'));
    assert.notEqual(cgroup, own);
    const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    assert.ok(!environ.some((e) => e.startsWith('FAKE_LIVE_TOKEN=')), 'no daemon secret');
    assert.ok(!environ.some((e) => e.startsWith('XDG_RUNTIME_DIR=')), 'bus variable removed');
    const scopeDir = await session!.scopeDir();
    assert.ok(scopeDir && scopeDir.endsWith('.scope'));
    const child = Number(fs.readFileSync(`${dir}/pid`, 'utf8').trim());
    assert.ok(fs.existsSync(`/proc/${child}`));
    assert.match(await live.kill('c7'), /^Killed the live session/);
    await until('the nohup child gone', () => !fs.existsSync(`/proc/${child}`), 5000);
    assert.equal(await LiveSession.find(live.socket('c7'), env), undefined);
  },
);

/** Run a "daemon" in a transient user service that starts a live session and exits. */
async function daemonInService(dir: string, socketPrefix: string, scopeFlag: string | undefined) {
  const src = (name: string) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).pathname);
  const script = path.join(dir, `daemon-${socketPrefix}.mts`);
  const log = path.join(dir, `daemon-${socketPrefix}.log`);
  fs.writeFileSync(
    script,
    `import { LiveTerminals } from ${src('terminal-live.ts')};
import { terminalShellEnv } from ${src('terminal.ts')};
const live = new LiveTerminals<unknown, number>(
  () => ({ liveIntervalMs: 1000, liveColumns: 80, liveRows: 22, shell: '/bin/bash' }),
  () => terminalShellEnv(process.env),
  { post: async () => 1, edit: async () => undefined, remove: async () => undefined },
  ${JSON.stringify(socketPrefix)},
);
const reply = await live.start('r1', null, 'echo still-here; sleep 600', '/tmp');
if (reply) throw new Error(reply);
await new Promise((r) => setTimeout(r, 1000));
await live.closeAll();
process.exit(0);
`,
  );
  const flag = scopeFlag === undefined ? [] : ['-E', `CLAWSTRUM_LIVE_SCOPE=${scopeFlag}`];
  await new Promise<void>((resolve, reject) =>
    execFile(
      scopeHere!.systemdRun,
      [
        '--user',
        '--wait',
        '--collect',
        '--quiet',
        '-p',
        'KillMode=control-group',
        '-p',
        `WorkingDirectory=${process.cwd()}`,
        '-p',
        `StandardError=file:${log}`,
        `--unit=${socketPrefix}daemon`,
        '-E',
        `PATH=${process.env.PATH ?? '/usr/bin:/bin'}`,
        '-E',
        `HOME=${os.homedir()}`,
        ...flag,
        process.execPath,
        '--import',
        import.meta.resolve('tsx'),
        script,
      ],
      { env: { ...process.env, ...scopeHere!.busEnv }, timeout: 60000 },
      (error, _out, stderr) => {
        if (!error) return resolve();
        const tail = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-2000) : '';
        reject(new Error(`${String(stderr) || error.message}\n${tail}`));
      },
    ),
  );
}

test(
  'a daemon restart under systemd (KillMode=control-group) leaves the live session running',
  needScope,
  async (t) => {
    // The service's main process exits; systemd then kills what is left in the service's cgroup,
    // as on a restart of the daemon's service.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawstrum-live-r-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = terminalShellEnv(process.env);
    const settings = { liveIntervalMs: 1000, liveColumns: 80, liveRows: 22, shell: '/bin/bash' };
    const restarted = (socketPrefix: string) => {
      const again = new LiveTerminals<unknown, Post>(
        () => settings,
        () => env,
        fakeIO().io,
        socketPrefix,
      );
      t.after(() => again.kill('r1'));
      return again;
    };
    // Control: tmux started directly, inside the service, dies with it.
    const direct = prefix();
    await daemonInService(dir, direct, '0');
    assert.equal(await LiveSession.find(restarted(direct).socket('r1'), env), undefined);
    // Default: in its own scope, it survives, and the next daemon finds and ends it.
    const scoped = prefix();
    await daemonInService(dir, scoped, undefined);
    const again = restarted(scoped);
    assert.match((await again.status('r1'))!, /from before still running/);
    const found = await LiveSession.find(again.socket('r1'), env);
    assert.match(await found!.capture(), /^still-here$/m);
    assert.match(await again.kill('r1'), /^Killed the live session left from before/);
    assert.equal(await LiveSession.find(again.socket('r1'), env), undefined);
  },
);
