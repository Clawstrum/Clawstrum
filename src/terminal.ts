/**
 * Discord terminal channels: a message in a channel listed in discord.terminalChannelIds runs as a
 * shell command and the reply is its output. Nothing here talks to a model, the inbound queue or
 * the history records. Each channel keeps one persistent shell, and `!reset` starts a fresh one.
 *
 * Each channel gets one bash process with plain pipes (no pty) and no job control. `^C` signals
 * the shell's child processes one by one, never the shell itself, so the shell lives on. (With
 * `set -m`, bash 5.2 exits when a foreground job dies of SIGINT, and the shell's state is lost.)
 * A command is sent as an ANSI-C quoted string and run with eval inside a brace group, so
 * `cd` and `export` stay in the shell, a syntax error cannot swallow the next line, and the
 * command reads /dev/null rather than the shell's own input. A unique marker line printed after
 * the group carries `$?` and tells us the command finished.
 *
 * Interactive and full-screen programs run with `!live <command>` instead, in tmux, with a Discord
 * message that shows the screen: see src/terminal-live.ts.
 */
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Config } from './config.js';

export type TerminalSettings = {
  commandTimeoutMs: number;
  maxOutputChars: number;
  shell: string;
  cwd?: string;
};

/** Output kept per command; beyond this the oldest text is dropped and the reply says so. */
const MAX_CAPTURE_CHARS = 8 * 1024 * 1024;
/** Largest .txt attachment; Discord rejects bot uploads over 10 MB. The end of the output is kept. */
const MAX_FILE_BYTES = 8 * 1000 * 1000;
/** Time between SIGINT and SIGKILL when a command is stopped, and before the shell is replaced. */
const KILL_GRACE_MS = 3000;

/** Names the shell needs to work. They are kept even when a file the daemon loads also sets them. */
const SHELL_BASICS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TZ',
  'TMPDIR',
  'HOSTNAME',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
]);
const SECRET_NAMES = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);
const SECRET_PREFIXES = ['CLAUDE_TOKEN_', 'ANTHROPIC_'];
const SECRET_PATTERN = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)/i;

/**
 * The environment a terminal shell starts with: `env` minus anything that may hold one of the
 * daemon's secrets. Removed: every name in `daemonNames` (see daemonSecretNames), the fixed
 * provider and GitHub key names, `CLAUDE_TOKEN_*`, `ANTHROPIC_*`, and any name containing TOKEN,
 * SECRET, PASSWORD, API_KEY or PRIVATE_KEY. Everything else is kept, and SHELL_BASICS always is.
 * Output goes to Discord, which stores it, so `env` typed there must not show a credential.
 */
export function terminalShellEnv(
  env: NodeJS.ProcessEnv,
  daemonNames: Iterable<string> = [],
): Record<string, string> {
  const drop = new Set(daemonNames);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      !SHELL_BASICS.has(name) &&
      (drop.has(name) ||
        SECRET_NAMES.has(name) ||
        SECRET_PREFIXES.some((p) => name.startsWith(p)) ||
        SECRET_PATTERN.test(name))
    )
      continue;
    out[name] = value;
  }
  return out;
}

/** Every string under a config key ending in "Env": the names of variables holding credentials. */
function configEnvNames(value: unknown, key = '', out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (/Env$/.test(key)) out.push(value);
  } else if (Array.isArray(value)) for (const v of value) configEnvNames(v, key, out);
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) configEnvNames(v, k, out);
  return out;
}

/** Variable names in a file the daemon's environment came from; values are never kept. */
function fileEnvNames(filename: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(filename, 'utf8');
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) names.push(m[1]!);
  }
  return names;
}

/**
 * Names of variables the daemon was given for its own use: every `...Env` setting in the config
 * (discord.tokenEnv, each account's tokenEnv, the research and decisions key settings), and every
 * name in the state directory's `.env` (read by loadEnv at start).
 */
export function daemonSecretNames(config: unknown, home?: string): string[] {
  const names = configEnvNames(config);
  if (home) names.push(...fileEnvNames(path.join(home, '.env')));
  return [...new Set(names)];
}

export function isTerminalChannel(
  config: Config,
  channelId: string,
  parentId: string | null | undefined,
): boolean {
  const ids = config.discord.terminalChannelIds;
  return ids.includes(channelId) || (!!parentId && ids.includes(parentId));
}

/** Remove terminal colour and cursor codes, and keep only the last write of a `\r`-redrawn line. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts.length > 1 ? (parts.filter((p) => p).pop() ?? '') : line;
    })
    .join('\n');
}

/** Bash ANSI-C quoting ($'...') of arbitrary UTF-8 text, using \xHH for anything not plain ASCII. */
export function bashQuote(text: string): string {
  let out = "$'";
  for (const byte of Buffer.from(text, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (byte >= 0x20 && byte < 0x7f && ch !== "'" && ch !== '\\') out += ch;
    else out += '\\x' + byte.toString(16).padStart(2, '0');
  }
  return out + "'";
}

export type CommandResult = {
  output: string;
  /** Exit status; null when the command was stopped before it reported one. */
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  interrupted: boolean;
  /** Characters dropped from the start because the output passed MAX_CAPTURE_CHARS. */
  droppedChars: number;
  /** Set when the shell died during the command and a fresh one was started. */
  shellRestarted?: string;
};

type Running = {
  command: string;
  marker: string;
  startedAt: number;
  buffer: string;
  dropped: number;
  searchFrom: number;
  timedOut: boolean;
  interrupted: boolean;
  resolve: (r: CommandResult) => void;
  timers: NodeJS.Timeout[];
};

function processTable(): Promise<Array<{ pid: number; ppid: number; pgid: number }>> {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid='], (error, stdout) => {
      if (error) return resolve([]);
      resolve(
        stdout
          .trim()
          .split('\n')
          .map((line) => line.trim().split(/\s+/).map(Number))
          .filter((r) => r.length === 3 && r.every(Number.isFinite))
          .map(([pid, ppid, pgid]) => ({ pid: pid!, ppid: ppid!, pgid: pgid! })),
      );
    });
  });
}

/**
 * Every descendant of `root`: process groups other than root's own (`groups`, signalled as a
 * group), and single processes still in root's group (`pids`). Signalling root's group would hit
 * the shell itself, so those are signalled one by one.
 */
type Targets = { groups: number[]; pids: number[] };
async function childTargets(root: number): Promise<Targets> {
  const table = await processTable();
  const seen = new Set<number>([root]);
  const groups = new Set<number>();
  const pids: number[] = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of table)
      if (seen.has(p.ppid) && !seen.has(p.pid)) {
        seen.add(p.pid);
        if (p.pgid !== root) groups.add(p.pgid);
        else pids.push(p.pid);
        grew = true;
      }
  }
  return { groups: [...groups], pids };
}

function signalTargets(targets: Targets, signal: NodeJS.Signals): void {
  for (const target of [...targets.groups.map((g) => -g), ...targets.pids])
    try {
      process.kill(target, signal);
    } catch {
      // Already gone.
    }
}

/** One persistent shell. Commands run one at a time; callers queue through TerminalManager. */
export class TerminalShell {
  private child: ChildProcessWithoutNullStreams;
  private running: Running | undefined;
  private exited = false;
  private exitInfo = '';
  readonly startedAt = Date.now();

  constructor(
    readonly settings: TerminalSettings,
    env: Record<string, string> = terminalShellEnv(process.env),
  ) {
    this.child = spawn(settings.shell, [], {
      cwd: settings.cwd || os.homedir(),
      env: { ...env, TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat' },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group, so the whole shell can be killed with one signal.
      detached: true,
    });
    const out = new StringDecoder('utf8');
    const err = new StringDecoder('utf8');
    this.child.stdout.on('data', (d: Buffer) => this.take(out.write(d)));
    this.child.stderr.on('data', (d: Buffer) => this.take(err.write(d)));
    this.child.stdin.on('error', () => undefined);
    this.child.on('error', (e) => this.onExit(`could not start ${settings.shell}: ${e.message}`));
    this.child.on('exit', (code, signal) =>
      this.onExit(signal ? `killed by ${signal}` : `exited with code ${code}`),
    );
  }

  get pid(): number | undefined {
    return this.child.pid;
  }
  get alive(): boolean {
    return !this.exited;
  }
  get busy(): Running | undefined {
    return this.running;
  }

  /** Working directory of the shell process: /proc on Linux, lsof elsewhere (macOS). */
  cwd(): string {
    const pid = this.child.pid;
    try {
      return fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      // No /proc.
    }
    try {
      const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const line = out.split('\n').find((l) => l.startsWith('n'));
      if (line) return line.slice(1);
    } catch {
      // No lsof, or the shell is gone.
    }
    return 'unknown';
  }

  run(command: string): Promise<CommandResult> {
    if (this.running) throw new Error('A command is already running in this shell');
    if (this.exited) throw new Error(`The shell ${this.exitInfo}`);
    const marker = `__CLAWSTRUM_DONE_${randomBytes(12).toString('hex')}__`;
    return new Promise((resolve) => {
      const running: Running = {
        command,
        marker,
        startedAt: Date.now(),
        buffer: '',
        dropped: 0,
        searchFrom: 0,
        timedOut: false,
        interrupted: false,
        resolve,
        timers: [],
      };
      this.running = running;
      running.timers.push(
        setTimeout(() => {
          running.timedOut = true;
          void this.stopRunning();
        }, this.settings.commandTimeoutMs),
      );
      this.child.stdin.write(
        `__clawstrum_cmd=${bashQuote(command)}\n` +
          `{ eval "$__clawstrum_cmd"\n} </dev/null 2>&1; printf '\\n%s %d\\n' '${marker}' "$?"\n`,
      );
    });
  }

  /** `^C`: SIGINT to the running command's process groups, SIGKILL after a grace period, and a
   * fresh shell if the command still has not finished (a loop run by bash itself has no child). */
  async interrupt(): Promise<boolean> {
    if (!this.running) return false;
    this.running.interrupted = true;
    await this.stopRunning();
    return true;
  }

  private async stopRunning(): Promise<void> {
    const running = this.running;
    const pid = this.child.pid;
    if (!running || !pid) return;
    const targets = await childTargets(pid);
    if (targets.groups.length || targets.pids.length) signalTargets(targets, 'SIGINT');
    else
      try {
        // Nothing outside bash is running: the command is a bash builtin or loop.
        process.kill(pid, 'SIGINT');
      } catch {
        // Already gone.
      }
    running.timers.push(
      setTimeout(() => {
        if (this.running !== running) return;
        void childTargets(pid).then((left) => signalTargets(left, 'SIGKILL'));
        running.timers.push(
          setTimeout(() => {
            if (this.running === running) this.kill();
          }, KILL_GRACE_MS),
        );
      }, KILL_GRACE_MS),
    );
  }

  private take(text: string): void {
    const running = this.running;
    if (!running || !text) return;
    running.buffer += text;
    const at = running.buffer.indexOf(running.marker, running.searchFrom);
    if (at < 0) {
      running.searchFrom = Math.max(0, running.buffer.length - running.marker.length - 1);
      if (running.buffer.length > MAX_CAPTURE_CHARS) {
        const cut = running.buffer.length - MAX_CAPTURE_CHARS;
        running.buffer = running.buffer.slice(cut);
        running.dropped += cut;
        running.searchFrom = Math.max(0, running.searchFrom - cut);
      }
      return;
    }
    const rest = running.buffer.slice(at + running.marker.length);
    const match = /^ (\d+)\n/.exec(rest);
    if (!match) return;
    let output = running.buffer.slice(0, at);
    if (output.endsWith('\n')) output = output.slice(0, -1);
    this.finish(running, { output, exitCode: Number(match[1]) });
  }

  private finish(
    running: Running,
    result: { output: string; exitCode: number | null; shellRestarted?: string },
  ): void {
    if (this.running !== running) return;
    this.running = undefined;
    for (const t of running.timers) clearTimeout(t);
    running.resolve({
      ...result,
      durationMs: Date.now() - running.startedAt,
      timedOut: running.timedOut,
      interrupted: running.interrupted,
      droppedChars: running.dropped,
    });
  }

  private onExit(info: string): void {
    if (this.exited) return;
    this.exited = true;
    this.exitInfo = info;
    const running = this.running;
    if (running) {
      let output = running.buffer;
      if (output.endsWith('\n')) output = output.slice(0, -1);
      this.finish(running, { output, exitCode: null, shellRestarted: info });
    }
  }

  /** Kill the shell and everything it started. */
  kill(): void {
    const pid = this.child.pid;
    if (!pid || this.exited) return;
    void childTargets(pid).then((left) => signalTargets(left, 'SIGKILL'));
    signalTargets({ groups: [pid], pids: [] }, 'SIGKILL');
  }

  /** Kill synchronously enough for daemon shutdown: SIGKILL the shell group and known children. */
  async close(): Promise<void> {
    const pid = this.child.pid;
    if (!pid || this.exited) return;
    const targets = await childTargets(pid);
    signalTargets({ groups: [...targets.groups, pid], pids: targets.pids }, 'SIGKILL');
    if (!this.exited)
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        this.child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
  }
}

export type TerminalReply = {
  content: string;
  file?: { name: string; data: Buffer };
  /** For the local log line only. */
  exitCode?: number | null;
  durationMs?: number;
};

/** Format a finished command as a Discord message, with the full output attached when long. */
export function formatResult(
  result: CommandResult,
  maxChars: number,
  fileName = 'output.txt',
): TerminalReply {
  const meta = { exitCode: result.exitCode, durationMs: result.durationMs };
  const output = stripAnsi(result.output).replace(/\n+$/, '');
  const notes: string[] = [];
  if (result.timedOut)
    notes.push(`stopped: time limit reached after ${seconds(result.durationMs)}`);
  else if (result.interrupted) notes.push(`stopped by ^C after ${seconds(result.durationMs)}`);
  if (result.exitCode !== null && result.exitCode !== 0) notes.push(`exit ${result.exitCode}`);
  if (result.shellRestarted)
    notes.push(`the shell ${result.shellRestarted}; a fresh shell starts with the next command`);
  if (result.droppedChars)
    notes.push(`the first ${result.droppedChars} characters of output were dropped`);
  if (!output.trim()) {
    const head =
      result.exitCode === null ? '(no output)' : `(no output, exit ${result.exitCode ?? 0})`;
    const extra = notes.filter((n) => !n.startsWith('exit '));
    return { content: [head, ...extra].join('\n'), ...meta };
  }
  // Keep the output from closing our code block early.
  const safe = (s: string) => s.replace(/```/g, '`​``');
  const footer = notes.join('; ');
  const whole = '```\n' + safe(output) + '\n```' + (footer ? '\n' + footer : '');
  if (whole.length <= maxChars) return { content: whole, ...meta };
  const attachNote = `output is ${output.length} characters; the whole output is attached as ${fileName}`;
  const tail = '\n```\n' + [attachNote, ...notes].join('; ');
  const room = Math.max(0, maxChars - tail.length - 4);
  let head = safe(output).slice(0, room);
  // Do not end inside a UTF-16 surrogate pair.
  if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
  return {
    content: '```\n' + head + tail,
    file: { name: fileName, data: attachment(output) },
    ...meta,
  };
}

function attachment(output: string): Buffer {
  const data = Buffer.from(output, 'utf8');
  if (data.length <= MAX_FILE_BYTES) return data;
  const note = Buffer.from(
    `[first ${data.length - MAX_FILE_BYTES} bytes dropped: Discord file size limit]\n`,
  );
  return Buffer.concat([note, data.subarray(data.length - MAX_FILE_BYTES)]);
}

function seconds(ms: number): string {
  return ms < 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

type Lane = {
  shell: TerminalShell;
  queue: Array<{ command: string; resolve: (r: TerminalReply) => void; fileName: string }>;
  draining: boolean;
  /** The listed terminal channel this shell belongs to: the channel itself, or a thread's parent. */
  scope: string;
};

/** Control messages, matched on the exact trimmed text. */
export function terminalControl(text: string): 'interrupt' | 'reset' | 'status' | undefined {
  const t = text.trim();
  if (t === '^C') return 'interrupt';
  if (t === '!reset' || t === '!exit') return 'reset';
  if (t === '!status') return 'status';
  return undefined;
}

/** One shell per channel, created on first use, with a FIFO queue of commands. */
export class TerminalManager {
  private readonly lanes = new Map<string, Lane>();
  private closed = false;

  constructor(
    private readonly settings: () => TerminalSettings,
    /** Environment for each new shell, read when the shell starts. */
    private readonly env: () => Record<string, string> = () => terminalShellEnv(process.env),
  ) {}

  /** The channel's shell, started if there is none or it has died (or `fresh` is set). */
  private lane(channelId: string, scope?: string, fresh = false): Lane {
    let lane = this.lanes.get(channelId);
    if (!lane || !lane.shell.alive || fresh) {
      lane = {
        shell: new TerminalShell(this.settings(), this.env()),
        queue: lane?.queue ?? [],
        // A drain loop still running on the old shell carries on with the new one.
        draining: lane?.draining ?? false,
        scope: scope ?? lane?.scope ?? channelId,
      };
      this.lanes.set(channelId, lane);
    }
    return lane;
  }

  /** Directory of the channel's shell, or where a new shell would start. Used by `!live`. */
  cwd(channelId: string): string {
    const lane = this.lanes.get(channelId);
    if (lane?.shell.alive) {
      const dir = lane.shell.cwd();
      if (dir !== 'unknown') return dir;
    }
    return this.settings().cwd || os.homedir();
  }

  shellPid(channelId: string): number | undefined {
    const lane = this.lanes.get(channelId);
    return lane?.shell.alive ? lane.shell.pid : undefined;
  }

  /** Queue a command; resolves with the formatted reply when it has run. */
  run(
    channelId: string,
    command: string,
    fileName = 'output.txt',
    scope = channelId,
  ): Promise<TerminalReply> {
    if (this.closed) return Promise.resolve({ content: 'Clawstrum is shutting down; not run.' });
    const lane = this.lane(channelId, scope);
    const done = new Promise<TerminalReply>((resolve) =>
      lane.queue.push({ command, resolve, fileName }),
    );
    void this.drain(channelId);
    return done;
  }

  private async drain(channelId: string): Promise<void> {
    let lane = this.lanes.get(channelId);
    if (!lane || lane.draining) return;
    lane.draining = true;
    try {
      while (!this.closed) {
        lane = this.lane(channelId);
        lane.draining = true;
        const next = lane.queue.shift();
        if (!next) break;
        let result: CommandResult;
        try {
          result = await lane.shell.run(next.command);
        } catch (error) {
          next.resolve({ content: `Not run: ${(error as Error).message}` });
          continue;
        }
        next.resolve(formatResult(result, this.settings().maxOutputChars, next.fileName));
      }
    } finally {
      const current = this.lanes.get(channelId);
      if (current) current.draining = false;
    }
  }

  async interrupt(channelId: string): Promise<string> {
    const lane = this.lanes.get(channelId);
    if (!lane?.shell.busy) return 'Nothing is running.';
    await lane.shell.interrupt();
    return 'Sent SIGINT to the running command.';
  }

  /** Kill the shell (and any running command), drop queued commands, start a fresh shell. */
  async reset(channelId: string, scope?: string): Promise<string> {
    const lane = this.lanes.get(channelId);
    const dropped = lane?.queue.splice(0) ?? [];
    for (const q of dropped) q.resolve({ content: 'Dropped by !reset; not run.' });
    const wasBusy = !!lane?.shell.busy;
    if (lane) await lane.shell.close();
    const fresh = this.lane(channelId, scope, true);
    // Give the new shell a moment to exist before reading its directory.
    await new Promise((r) => setTimeout(r, 50));
    const parts = [`Fresh shell started (pid ${fresh.shell.pid}, cwd ${fresh.shell.cwd()}).`];
    if (wasBusy) parts.push('The running command was killed.');
    if (dropped.length) parts.push(`${dropped.length} queued command(s) were dropped.`);
    return parts.join(' ');
  }

  status(channelId: string): string {
    const lane = this.lanes.get(channelId);
    if (!lane?.shell.alive) return 'No shell yet; one starts with the next command.';
    const running = lane.shell.busy;
    const lines = [`shell pid ${lane.shell.pid}, cwd ${lane.shell.cwd()}`];
    lines.push(
      running
        ? `running for ${seconds(Date.now() - running.startedAt)}: ${running.command.slice(0, 300)}`
        : 'idle',
    );
    if (lane.queue.length) lines.push(`${lane.queue.length} command(s) queued`);
    return lines.join('\n');
  }

  /** Kill idle shells of channels (and their threads) no longer listed as terminals. */
  prune(keep: string[]): void {
    for (const [id, lane] of this.lanes)
      if (!keep.includes(lane.scope) && !lane.shell.busy && !lane.queue.length) {
        void lane.shell.close();
        this.lanes.delete(id);
      }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const lanes = [...this.lanes.values()];
    this.lanes.clear();
    for (const lane of lanes)
      for (const q of lane.queue.splice(0))
        q.resolve({ content: 'Clawstrum is shutting down; not run.' });
    await Promise.allSettled(lanes.map((l) => l.shell.close()));
  }
}
