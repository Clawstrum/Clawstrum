/**
 * Live screen for Discord terminal channels: `!live <command>` runs a full-screen or interactive
 * program (Claude Code, vim, top, a REPL) inside tmux, and one Discord message shows its screen,
 * edited every few seconds.
 *
 * tmux provides the pty (the fake terminal the program writes to) and keeps the screen. Each
 * channel gets its own tmux server (`tmux -L clawstrum-term-<channel id>`), started with the
 * terminal shell's filtered environment and no tmux config file, with one session `live` of a
 * fixed size and no status bar. Text is read with `capture-pane -p` (plain text, no colours) and
 * typed with `send-keys`.
 *
 * The command runs inside a small sh wrapper. When the command exits, the wrapper stores its exit
 * code in the tmux option `@clawstrum_exit` and keeps the pane open with echo off, so the final
 * screen can still be read exactly. (`remain-on-exit` alone scrolls a dead pane by one line on
 * tmux 2.7.) The wrapper catches SIGINT and SIGQUIT with a handler, which the command does not
 * inherit, so `^C` reaches the program and not the wrapper.
 *
 * When the daemon runs as a systemd user service, the command that creates the tmux server runs
 * under `systemd-run --user --scope`, so the server lives in its own scope unit, outside the
 * service's cgroup. A daemon restart (KillMode=control-group) then leaves it running, and `!attach`
 * finds it again by its socket. systemd-run starts the command with its own environment, which is
 * the filtered one; the variables it needs to reach the user manager are removed again with
 * `env -u` when the filtered environment lacks them.
 * Without systemd (macOS, Slurm jobs, a daemon started from a shell) tmux starts directly, and a
 * restart that kills the daemon's process group may take it along. `!kill` ends the server and any
 * process still left in its scope.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type LiveSettings = {
  liveIntervalMs: number;
  liveColumns: number;
  liveRows: number;
  shell: string;
};

const SESSION = 'live';
const EXIT_OPTION = '@clawstrum_exit';
const TMUX_TIMEOUT_MS = 5000;
/** Discord's message limit is 2000 characters; a little room is kept. */
export const LIVE_MAX_CHARS = 1990;
/** Longest wait between screen checks while Discord is rate limiting us. */
const MAX_DELAY_MS = 60000;
/** Shortest time between two edits, also after typed input. */
const MIN_GAP_MS = 1000;
/** Delay before the screen is read after typed input, so the program has time to redraw. */
const INPUT_SETTLE_MS = 600;

/** Key messages and the tmux key names they send. */
export const LIVE_KEYS: Readonly<Record<string, string>> = {
  '!enter': 'Enter',
  '!up': 'Up',
  '!down': 'Down',
  '!left': 'Left',
  '!right': 'Right',
  '!tab': 'Tab',
  '!esc': 'Escape',
  '!bs': 'BSpace',
  '^C': 'C-c',
  '^D': 'C-d',
};

export type LiveInput =
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string; enter: boolean }
  | { kind: 'detach' }
  | { kind: 'kill' };

/** What an owner's message does while a live screen is attached. */
export function liveInput(text: string): LiveInput {
  const t = text.trim();
  if (Object.prototype.hasOwnProperty.call(LIVE_KEYS, t))
    return { kind: 'key', key: LIVE_KEYS[t]! };
  if (t === '!detach') return { kind: 'detach' };
  if (t === '!kill') return { kind: 'kill' };
  const typed = /^!type(?:[ \t]([\s\S]*))?$/.exec(t);
  if (typed) return { kind: 'text', text: typed[1] ?? '', enter: false };
  return { kind: 'text', text: text.replace(/\n+$/, ''), enter: true };
}

/** `!live <command>`, `!attach`, `!detach`, `!kill`; matched on the trimmed text. */
export function liveCommand(
  text: string,
): { kind: 'live'; command: string } | { kind: 'attach' | 'detach' | 'kill' } | undefined {
  const t = text.trim();
  const live = /^!live(?:\s+([\s\S]*))?$/.exec(t);
  if (live) return { kind: 'live', command: (live[1] ?? '').trim() };
  if (t === '!attach') return { kind: 'attach' };
  if (t === '!detach') return { kind: 'detach' };
  if (t === '!kill') return { kind: 'kill' };
  return undefined;
}

/** Single-quote text for a POSIX shell. */
export function shQuote(text: string): string {
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

/**
 * tmux reads an argument that ends in `;` as the end of a command, and `\;` as a literal `;`.
 * Text typed into the program is escaped so it is sent exactly as written.
 */
export function tmuxLiteral(text: string): string {
  return text.endsWith(';') ? text.slice(0, -1) + '\\;' : text;
}

/** The footer under the screen: the program, its state, and how to send keys. */
export function liveFooter(
  name: string,
  state: { exitCode?: number | null; attached: boolean; cut?: number },
): string {
  const label = `live: ${name.length > 40 ? name.slice(0, 40) + '...' : name}`;
  const cut = state.cut ? ` | top ${state.cut} rows not shown` : '';
  if (state.exitCode !== undefined)
    return `${label} | exited${state.exitCode === null ? '' : ` with code ${state.exitCode}`} | back to normal commands${cut}`;
  if (!state.attached)
    return `${label} | detached, still running | !attach shows it again, !kill ends it${cut}`;
  return `${label} | running${cut} | your text is typed, then Enter. Keys: !enter !up !down !left !right !tab !esc !bs ^C ^D, !type <text> (no Enter). !detach, !kill`;
}

/**
 * The Discord message for a screen: the screen in a code block, then the footer. Trailing spaces
 * and blank bottom rows are dropped. When it is still too long for one message, rows are dropped
 * from the top and the footer says how many.
 */
export function formatLiveScreen(
  screen: string,
  footer: (cut: number) => string,
  maxChars = LIVE_MAX_CHARS,
): string {
  const lines = screen
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, '').replace(/```/g, '`​``'));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  if (!lines.length) lines.push('(blank screen)');
  let cut = 0;
  for (;;) {
    const text = '```\n' + lines.slice(cut).join('\n') + '\n```\n' + footer(cut);
    if (text.length <= maxChars) return text;
    if (cut >= lines.length - 1) {
      // One row wider than the whole message: keep its end.
      const tail = footer(cut);
      const room = Math.max(0, maxChars - tail.length - 9);
      let row = lines[lines.length - 1]!.slice(-room);
      if (/^[\udc00-\udfff]/.test(row)) row = row.slice(1);
      return '```\n' + row + '\n```\n' + tail;
    }
    cut++;
  }
}

function findProgram(name: string, envPath: string | undefined): string | undefined {
  for (const dir of (envPath || '/usr/bin:/bin:/usr/local/bin').split(':')) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/** How a tmux server is started in its own systemd scope, outside the daemon's service. */
export type LiveScope = {
  systemdRun: string;
  /** `env`, used to remove bus variables the filtered environment did not have. */
  envProgram: string;
  /** What systemd-run needs to reach the user manager, from the daemon's environment. */
  busEnv: Record<string, string>;
};

const BUS_VARS = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

/** True when a /proc/<pid>/cgroup text puts the process in a service of a systemd user manager. */
export function inUserService(cgroup: string): boolean {
  return cgroup
    .split('\n')
    .some((line) => /\/user@\d+\.service\/(?:.+\/)?[^/]+\.service$/.test(line.trim()));
}

/**
 * The scope launcher, when the daemon runs as a systemd user service on Linux with systemd-run;
 * otherwise undefined and tmux starts directly. CLAWSTRUM_LIVE_SCOPE=0 turns it off, =1 skips the
 * service check.
 */
export function detectLiveScope(
  env: NodeJS.ProcessEnv = process.env,
  readCgroup: () => string = () => fs.readFileSync('/proc/self/cgroup', 'utf8'),
  platform: string = process.platform,
): LiveScope | undefined {
  const flag = env.CLAWSTRUM_LIVE_SCOPE;
  if (flag === '0' || platform !== 'linux') return undefined;
  if (flag !== '1') {
    let cgroup = '';
    try {
      cgroup = readCgroup();
    } catch {
      return undefined;
    }
    if (!inUserService(cgroup)) return undefined;
  }
  const search = `${env.PATH ?? ''}:/usr/bin:/bin`;
  const systemdRun = findProgram('systemd-run', search);
  const envProgram = findProgram('env', search);
  const busEnv: Record<string, string> = {};
  for (const name of BUS_VARS) if (env[name]) busEnv[name] = env[name]!;
  if (!systemdRun || !envProgram || !Object.keys(busEnv).length) return undefined;
  return { systemdRun, envProgram, busEnv };
}

/** A unit name for a socket's scope: the socket name plus a random part, `.scope` added by systemd. */
export function liveScopeUnit(socket: string): string {
  return `${socket.replace(/[^A-Za-z0-9:_.-]/g, '_')}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * The program, arguments and environment that create the tmux server: tmux itself, or tmux under
 * `systemd-run --user --scope`. The environment tmux gets is `env` either way.
 */
export function liveServerCommand(
  tmuxPath: string,
  tmuxArgs: string[],
  env: Record<string, string>,
  scope?: LiveScope,
  unit?: string,
): { file: string; args: string[]; env: Record<string, string> } {
  if (!scope) return { file: tmuxPath, args: tmuxArgs, env };
  const added = Object.keys(scope.busEnv).filter((name) => env[name] === undefined);
  const unset = added.flatMap((name) => ['-u', name]);
  return {
    file: scope.systemdRun,
    args: [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      ...(unit ? [`--unit=${unit}`] : []),
      '--',
      ...(unset.length ? [scope.envProgram, ...unset] : []),
      tmuxPath,
      ...tmuxArgs,
    ],
    env: { ...env, ...Object.fromEntries(added.map((name) => [name, scope.busEnv[name]!])) },
  };
}

/** The cgroup directory of a process, from /proc/<pid>/cgroup (v2, or v1's name=systemd). */
export function cgroupDir(procCgroup: string): string | undefined {
  for (const line of procCgroup.split('\n')) {
    const v2 = /^0::(\/.*)$/.exec(line.trim());
    if (v2) return '/sys/fs/cgroup' + v2[1];
  }
  for (const line of procCgroup.split('\n')) {
    const v1 = /^\d+:name=systemd:(\/.*)$/.exec(line.trim());
    if (v1) return '/sys/fs/cgroup/systemd' + v1[1];
  }
  return undefined;
}

function runFile(file: string, args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env, timeout: TMUX_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr).trim() || error.message));
        else resolve(String(stdout));
      },
    );
  });
}

function cgroupPids(dir: string): number[] {
  try {
    return fs
      .readFileSync(path.join(dir, 'cgroup.procs'), 'utf8')
      .split('\n')
      .filter((l) => /^\d+$/.test(l))
      .map(Number);
  } catch {
    return [];
  }
}

/** Signal every process left in a cgroup: SIGTERM, then SIGKILL after a second. */
async function emptyCgroup(dir: string): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    // tmux needs a moment to hang up its panes after kill-server.
    await new Promise((r) => setTimeout(r, signal === 'SIGTERM' ? 200 : 1000));
    const pids = cgroupPids(dir);
    if (!pids.length) return;
    for (const pid of pids)
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
  }
}

export type LiveState = { running: boolean; exitCode: number | null; gone: boolean };

/** One tmux server with one session, running one command. */
export class LiveSession {
  readonly startedAt = Date.now();
  constructor(
    readonly socket: string,
    readonly command: string,
    private readonly tmuxPath: string,
    private readonly env: Record<string, string>,
  ) {}

  /** tmux, or undefined when it is not installed. */
  static tmuxFor(env: Record<string, string>): string | undefined {
    return findProgram('tmux', env.PATH);
  }

  static async start(options: {
    socket: string;
    command: string;
    cwd: string;
    env: Record<string, string>;
    columns: number;
    rows: number;
    shell: string;
    /** Start the server in its own systemd scope (see the file comment). */
    scope?: LiveScope;
  }): Promise<LiveSession> {
    const tmuxPath = LiveSession.tmuxFor(options.env);
    if (!tmuxPath) throw new Error('tmux is not installed (not found on PATH)');
    const env: Record<string, string> = { ...options.env, SHELL: options.shell };
    delete env.TMUX;
    delete env.TMUX_PANE;
    const session = new LiveSession(options.socket, options.command, tmuxPath, env);
    // Runs under the shell tmux starts commands with (SHELL above). Inside the pane $TMUX names
    // this server, so the bare `tmux set-option` reaches it.
    const wrapper =
      `trap : INT QUIT; ${shQuote(options.shell)} -c ${shQuote(options.command)}; ` +
      `s=$?; trap - INT QUIT; ${shQuote(tmuxPath)} set-option -g ${EXIT_OPTION} "$s" 2>/dev/null; ` +
      `stty -echo -icanon 2>/dev/null; exec sleep 2147483647`;
    const args = [
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      SESSION,
      '-x',
      String(options.columns),
      '-y',
      String(options.rows),
      '-c',
      options.cwd,
      wrapper,
      ';',
      'set-option',
      '-g',
      'status',
      'off',
      ';',
      'set-option',
      '-g',
      'remain-on-exit',
      'on',
    ];
    if (options.scope) {
      const unit = liveScopeUnit(options.socket);
      try {
        await session.server(args, options.scope, unit);
        return session;
      } catch (error) {
        // systemd-run could not make the scope (no user manager, bus refused): start tmux directly,
        // unless the server did start.
        if (await LiveSession.find(options.socket, env)) return session;
        console.log(
          JSON.stringify({
            level: 'warn',
            event: 'terminal_live_scope_failed',
            at: new Date().toISOString(),
            socket: options.socket,
            error: String((error as Error).message).slice(0, 300),
          }),
        );
      }
    }
    await session.server(args);
    return session;
  }

  /** Run the command that creates the server: tmux, or tmux under systemd-run. */
  private server(args: string[], scope?: LiveScope, unit?: string): Promise<string> {
    const cmd = liveServerCommand(
      this.tmuxPath,
      ['-u', '-L', this.socket, ...args],
      this.env,
      scope,
      unit,
    );
    return runFile(cmd.file, cmd.args, cmd.env);
  }

  /** A server left running on this socket (for example by an earlier daemon), if any. */
  static async find(socket: string, env: Record<string, string>): Promise<LiveSession | undefined> {
    const tmuxPath = LiveSession.tmuxFor(env);
    if (!tmuxPath) return undefined;
    const session = new LiveSession(socket, 'earlier session', tmuxPath, env);
    try {
      await session.tmux(['has-session', '-t', SESSION]);
      return session;
    } catch {
      return undefined;
    }
  }

  tmux(args: string[]): Promise<string> {
    return runFile(this.tmuxPath, ['-u', '-L', this.socket, ...args], this.env);
  }

  /**
   * The server's cgroup directory when it is a scope this code made for this socket, else
   * undefined. Never the daemon's own cgroup, so killing what is left in it is safe.
   */
  async scopeDir(): Promise<string | undefined> {
    try {
      const pid = (await this.tmux(['display-message', '-p', '#{pid}'])).trim();
      if (!/^\d+$/.test(pid)) return undefined;
      const dir = cgroupDir(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'));
      const base = this.socket.replace(/[^A-Za-z0-9:_.-]/g, '_') + '-';
      const name = dir ? path.basename(dir) : '';
      return name.startsWith(base) && name.endsWith('.scope') ? dir : undefined;
    } catch {
      return undefined;
    }
  }

  /** The visible screen as plain text. */
  capture(): Promise<string> {
    return this.tmux(['capture-pane', '-p', '-t', SESSION]);
  }

  /** Running, exited with a code, or gone (no server: killed, or the daemon lost it). */
  async state(): Promise<LiveState> {
    let out: string;
    try {
      out = await this.tmux([
        'display-message',
        '-p',
        '-t',
        SESSION,
        `#{pane_dead}|#{pane_dead_status}|#{${EXIT_OPTION}}`,
      ]);
    } catch {
      return { running: false, exitCode: null, gone: true };
    }
    const [dead, deadStatus, recorded] = out.trim().split('|');
    if (recorded && /^\d+$/.test(recorded))
      return { running: false, exitCode: Number(recorded), gone: false };
    if (dead === '1')
      return {
        running: false,
        exitCode: deadStatus && /^\d+$/.test(deadStatus) ? Number(deadStatus) : null,
        gone: false,
      };
    return { running: true, exitCode: null, gone: false };
  }

  async sendText(text: string, enter: boolean): Promise<void> {
    if (text) await this.tmux(['send-keys', '-t', SESSION, '-l', '--', tmuxLiteral(text)]);
    if (enter) await this.tmux(['send-keys', '-t', SESSION, 'Enter']);
  }

  async sendKey(key: string): Promise<void> {
    await this.tmux(['send-keys', '-t', SESSION, key]);
  }

  /**
   * Kill the tmux server and the program in it. A process that ignored the hangup tmux sends is
   * still in the server's scope; it gets SIGTERM, then SIGKILL, so the scope empties and systemd
   * removes it.
   */
  async kill(): Promise<void> {
    const dir = await this.scopeDir();
    try {
      await this.tmux(['kill-server']);
    } catch {
      // Already gone.
    }
    if (dir) await emptyCgroup(dir);
  }
}

/** How live screens reach Discord; the target is the channel, the handle a posted message. */
export type LiveIO<T, H> = {
  post(target: T, content: string): Promise<H>;
  edit(handle: H, content: string): Promise<void>;
  remove(handle: H): Promise<void>;
  /** Called with errors the loop gives up on; for the log only. */
  report?(error: unknown): void;
};

type Live<T, H> = {
  session: LiveSession;
  target: T;
  scope: string;
  attached: boolean;
  handle?: H;
  /** Text of the message as last sent. */
  shown?: string;
  /** Post a new message at the bottom (and delete the old one) at the next refresh. */
  repost: boolean;
  timer?: NodeJS.Timeout;
  delay: number;
  lastEditAt: number;
  refreshing?: Promise<void>;
  ended: boolean;
};

/** The reply of !kill when there was nothing to kill. */
export const NO_LIVE_SESSION = 'No live session.';

/** Discord error code for a message that no longer exists. */
const UNKNOWN_MESSAGE = 10008;

/** Live screens, at most one per channel or thread. */
export class LiveTerminals<T, H> {
  private readonly lives = new Map<string, Live<T, H>>();
  /** Per channel: the last queued operation, so keys reach tmux in the order they were typed. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** Channels with a `!live` still starting: their next messages already go to the program. */
  private readonly starting = new Set<string>();
  private closed = false;

  constructor(
    private readonly settings: () => LiveSettings,
    private readonly env: () => Record<string, string>,
    private readonly io: LiveIO<T, H>,
    readonly socketPrefix = 'clawstrum-term-',
    /** How new tmux servers leave the daemon's service; undefined starts them directly. */
    private readonly scope: () => LiveScope | undefined = () => detectLiveScope(),
  ) {}

  socket(channelId: string): string {
    return this.socketPrefix + channelId;
  }

  private serial<R>(channelId: string, fn: () => Promise<R>): Promise<R> {
    const prev = this.chains.get(channelId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(channelId, tail);
    void tail.then(() => {
      if (this.chains.get(channelId) === tail) this.chains.delete(channelId);
    });
    return next;
  }

  /** True while a live screen is attached: the channel's messages go to the program. */
  attached(channelId: string): boolean {
    if (this.starting.has(channelId)) return true;
    const live = this.lives.get(channelId);
    return !!live && live.attached && !live.ended;
  }

  /** Start `command` in a new tmux session and post its screen. Returns a reply when it did not. */
  start(
    channelId: string,
    target: T,
    command: string,
    cwd: string,
    scope = channelId,
  ): Promise<string | undefined> {
    this.starting.add(channelId);
    return this.serial(channelId, () =>
      this.doStart(channelId, target, command, cwd, scope).finally(() =>
        this.starting.delete(channelId),
      ),
    );
  }
  /** Show the channel's live session again, in a new message at the bottom. */
  attach(channelId: string, target: T, scope = channelId): Promise<string | undefined> {
    return this.serial(channelId, () => this.doAttach(channelId, target, scope));
  }
  /** Stop updating the screen; the program keeps running. */
  detach(channelId: string): Promise<string> {
    return this.serial(channelId, () => this.doDetach(channelId));
  }
  /** End the live session (also one left by an earlier daemon). */
  kill(channelId: string): Promise<string> {
    return this.serial(channelId, () => this.doKill(channelId));
  }
  /** Type into the attached program, or detach/kill. */
  input(channelId: string, input: LiveInput): Promise<string | undefined> {
    return this.serial(channelId, () => this.doInput(channelId, input));
  }

  private async doStart(
    channelId: string,
    target: T,
    command: string,
    cwd: string,
    scope: string,
  ): Promise<string | undefined> {
    if (this.closed) return 'Clawstrum is shutting down; not started.';
    if (!command) return 'Usage: !live <command>, for example !live claude or !live top';
    const existing = this.lives.get(channelId);
    if (existing && !existing.ended) {
      // A detached program that has since exited is cleared away; a running one is kept.
      if (existing.attached || (await existing.session.state()).running)
        return `A live session is already open (${existing.session.command}). !attach shows it, !kill ends it.`;
      await this.doKill(channelId);
    }
    const env = this.env();
    if (!LiveSession.tmuxFor(env))
      return 'tmux is not installed on this host, so !live cannot run.';
    if (await LiveSession.find(this.socket(channelId), env))
      return `A live session from before is still running (tmux socket ${this.socket(channelId)}). !attach shows it, !kill ends it.`;
    const s = this.settings();
    let session: LiveSession;
    try {
      session = await LiveSession.start({
        socket: this.socket(channelId),
        command,
        cwd,
        env,
        columns: s.liveColumns,
        rows: s.liveRows,
        shell: s.shell,
        scope: this.scope(),
      });
    } catch (error) {
      return `Could not start the live session: ${(error as Error).message}`;
    }
    this.open(channelId, session, target, scope);
    return undefined;
  }

  private open(channelId: string, session: LiveSession, target: T, scope: string): void {
    const live: Live<T, H> = {
      session,
      target,
      scope,
      attached: true,
      repost: true,
      delay: this.settings().liveIntervalMs,
      lastEditAt: 0,
      ended: false,
    };
    this.lives.set(channelId, live);
    // The first screen after a short wait, so the program has drawn something.
    this.schedule(live, Math.min(INPUT_SETTLE_MS, this.settings().liveIntervalMs));
  }

  private async doAttach(channelId: string, target: T, scope: string): Promise<string | undefined> {
    const live = this.lives.get(channelId);
    if (live && !live.ended) {
      live.target = target;
      live.attached = true;
      live.repost = true;
      live.delay = this.settings().liveIntervalMs;
      this.schedule(live, 0);
      return undefined;
    }
    const found = await LiveSession.find(this.socket(channelId), this.env());
    if (!found) return 'No live session. Start one with !live <command>.';
    this.open(channelId, found, target, scope);
    return undefined;
  }

  private async doDetach(channelId: string): Promise<string> {
    const live = this.lives.get(channelId);
    if (!live || live.ended || !live.attached) return 'No live session is attached.';
    live.attached = false;
    if (live.timer) clearTimeout(live.timer);
    live.timer = undefined;
    await live.refreshing;
    // One last edit, so the message says it is detached.
    await this.refresh(live, channelId);
    if (live.timer) clearTimeout(live.timer);
    live.timer = undefined;
    return live.ended
      ? 'The program had already exited.'
      : 'Detached. The program keeps running; !attach shows it again, !kill ends it. Messages run as normal commands again.';
  }

  private async doKill(channelId: string): Promise<string> {
    const live = this.lives.get(channelId);
    if (live && !live.ended) {
      live.ended = true;
      if (live.timer) clearTimeout(live.timer);
      await live.refreshing;
      await live.session.kill();
      this.lives.delete(channelId);
      return `Killed the live session (${live.session.command}).`;
    }
    this.lives.delete(channelId);
    const found = await LiveSession.find(this.socket(channelId), this.env());
    if (found) {
      await found.kill();
      return 'Killed the live session left from before.';
    }
    return NO_LIVE_SESSION;
  }

  private async doInput(channelId: string, input: LiveInput): Promise<string | undefined> {
    if (input.kind === 'detach') return this.doDetach(channelId);
    if (input.kind === 'kill') return this.doKill(channelId);
    const live = this.lives.get(channelId);
    if (!live || live.ended || !live.attached) return 'No live session is attached.';
    try {
      if (input.kind === 'key') await live.session.sendKey(input.key);
      else await live.session.sendText(input.text, input.enter);
    } catch (error) {
      return `Could not send keys: ${(error as Error).message}`;
    }
    // Show the result soon, at the bottom of the channel where the person is typing.
    live.repost = true;
    live.delay = Math.max(live.delay, this.settings().liveIntervalMs);
    this.schedule(live, Math.max(INPUT_SETTLE_MS, live.lastEditAt + MIN_GAP_MS - Date.now()));
    return undefined;
  }

  /** One line for !status, or undefined when there is no live session. */
  async status(channelId: string): Promise<string | undefined> {
    const live = this.lives.get(channelId);
    const socket = this.socket(channelId);
    if (!live || live.ended) {
      const found = await LiveSession.find(socket, this.env());
      return found
        ? `live session from before still running (tmux socket ${socket}); !attach shows it, !kill ends it`
        : undefined;
    }
    const state = await live.session.state();
    const age = Math.round((Date.now() - live.session.startedAt) / 1000);
    const what = state.running
      ? 'running'
      : state.gone
        ? 'gone'
        : `exited${state.exitCode === null ? '' : ` with code ${state.exitCode}`}`;
    return (
      `live: ${live.session.command.slice(0, 200)} (${live.attached ? 'attached' : 'detached'}, ${what}, started ${age} s ago)\n` +
      `from a shell on this host: tmux -L ${socket} attach -t ${SESSION}`
    );
  }

  private schedule(live: Live<T, H>, ms: number): void {
    if (this.closed || live.ended) return;
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(
      () => {
        live.timer = undefined;
        const id = this.channelOf(live);
        if (id) void this.refresh(live, id);
      },
      Math.max(0, ms),
    );
  }

  private channelOf(live: Live<T, H>): string | undefined {
    for (const [id, l] of this.lives) if (l === live) return id;
    return undefined;
  }

  /** Read the screen, update Discord if it changed, and plan the next read. */
  private refresh(live: Live<T, H>, channelId: string): Promise<void> {
    if (live.refreshing) return live.refreshing;
    live.refreshing = this.doRefresh(live, channelId).finally(() => {
      live.refreshing = undefined;
    });
    return live.refreshing;
  }

  private async doRefresh(live: Live<T, H>, channelId: string): Promise<void> {
    if (live.ended || this.closed) return;
    const interval = this.settings().liveIntervalMs;
    const state = await live.session.state();
    let screen: string | undefined;
    if (!state.gone)
      try {
        screen = await live.session.capture();
      } catch {
        screen = undefined;
      }
    const exited = !state.running;
    if (exited) {
      live.ended = true;
      await live.session.kill();
      if (this.lives.get(channelId) === live) this.lives.delete(channelId);
      console.log(
        JSON.stringify({
          level: 'info',
          event: 'terminal_live_exit',
          at: new Date().toISOString(),
          channel: channelId,
          command: live.session.command.slice(0, 200),
          exitCode: state.exitCode,
          gone: state.gone,
        }),
      );
      // The final screen goes to the bottom of the channel, so the exit is seen.
      live.repost = true;
    }
    const name = live.session.command;
    const content =
      screen === undefined && state.gone
        ? `live: ${name.slice(0, 40)} | the tmux session is gone (killed outside Clawstrum) | back to normal commands`
        : formatLiveScreen(screen ?? '', (cut) =>
            liveFooter(name, {
              exitCode: exited ? state.exitCode : undefined,
              attached: live.attached,
              cut,
            }),
          );
    // Killed (!kill, !reset, unlisted) while the screen was being read: show nothing more.
    if (live.ended && !exited) return;
    const started = Date.now();
    let failed = false;
    if (content !== live.shown || live.repost || !live.handle)
      try {
        await this.show(live, content);
      } catch (error) {
        failed = true;
        this.io.report?.(error);
      }
    const took = Date.now() - started;
    // Back off when Discord refuses an edit, or holds it back longer than the interval (discord.js
    // waits out a 429 itself before it returns); recover step by step after.
    if (failed || took > interval)
      live.delay = Math.min(MAX_DELAY_MS, Math.max(live.delay * 2, took * 2));
    else live.delay = Math.max(interval, Math.floor(live.delay / 2));
    if (!live.ended && live.attached) this.schedule(live, live.delay);
  }

  private async show(live: Live<T, H>, content: string): Promise<void> {
    const old = live.handle;
    if (old && !live.repost) {
      try {
        await this.io.edit(old, content);
        live.shown = content;
        live.lastEditAt = Date.now();
        return;
      } catch (error) {
        if ((error as { code?: unknown })?.code !== UNKNOWN_MESSAGE) throw error;
        // Deleted by someone: post a new one below.
      }
    }
    live.handle = await this.io.post(live.target, content);
    live.shown = content;
    live.repost = false;
    live.lastEditAt = Date.now();
    if (old) await this.io.remove(old).catch(() => undefined);
  }

  /** End live sessions of channels (and their threads) no longer listed as terminals. */
  prune(keep: string[]): void {
    for (const [id, live] of this.lives)
      if (!keep.includes(live.scope)) {
        live.ended = true;
        if (live.timer) clearTimeout(live.timer);
        void live.session.kill();
        this.lives.delete(id);
      }
  }

  /** Stop all screen updates. The tmux servers are left alone (see the file comment). */
  async closeAll(): Promise<void> {
    this.closed = true;
    const lives = [...this.lives.values()];
    for (const live of lives) if (live.timer) clearTimeout(live.timer);
    await Promise.allSettled(lives.map((l) => l.refreshing));
  }

  /** Kill every live session; for tests and for callers that want no tmux left behind. */
  async killAll(): Promise<void> {
    const ids = [...this.lives.keys()];
    await Promise.allSettled(ids.map((id) => this.kill(id)));
  }
}
