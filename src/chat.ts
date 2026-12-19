/**
 * The chat-platform-neutral half of Clawstrum's chat connection: what happens to a message once a
 * platform (Discord, Slack) has read it, and how the outbox is delivered, retried and split.
 * A platform adapter supplies the transport: reading messages, sending one chunk, reacting.
 */
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { Engine } from './engine.js';
import { listTasks } from './scheduler.js';
import type { Attachment, Inbound, Outbound, Session } from './types.js';
import { formatSwitchArgument, getModelOverride, parseSwitchArgument } from './account-routing.js';
import { stripQuietMarker } from './message-text.js';
import { recordGroupChannel } from './groups/store.js';
import { clearHeldInputs, heldInputsPreamble, holdInput } from './held-inputs.js';
import { downloadAttachments } from './attachments.js';
import { isVoice, transcribeVoiceNotes } from './voice.js';
import { recordUserDecision } from './user-decisions.js';

/** What every chat platform connection offers the daemon. */
export interface ChatPlatform {
  readonly platform: string;
  readonly delivery: Delivery;
  /** Recover missed messages (and, by default, run discovery). */
  backfill(waitForDiscovery?: boolean): Promise<void>;
  /** Deliver due outbox rows and run periodic recovery. */
  tick(): Promise<void>;
  close(): Promise<void>;
}

export interface GroupRoute {
  issue: string;
  channel: string;
  thread?: string;
}
export function groupReviewThread(store: Store, thread: string): GroupRoute | undefined {
  const route = store.get<{ issue_id: string; channel_id: string }>(
    "SELECT r.issue_id,r.channel_id FROM group_review_routes r JOIN group_issues i ON i.id=r.issue_id WHERE r.thread_id=? ORDER BY (i.status='open') DESC,i.updated_at DESC LIMIT 1",
    thread,
  );
  return route ? { issue: route.issue_id, channel: route.channel_id, thread } : undefined;
}

/** Who may start a conversation, and where. */
export interface ChatAccess {
  ownerIds: string[];
  channelIds: string[];
  allowAllSenders: boolean;
  allowDMs: boolean;
}
export function acceptsSender(
  access: ChatAccess,
  userId: string,
  direct: boolean,
  channelId: string,
  parentId: string | null = null,
): boolean {
  if (!access.allowAllSenders && !access.ownerIds.includes(userId)) return false;
  if (direct) return access.allowDMs;
  return (
    access.channelIds.includes(channelId) || (!!parentId && access.channelIds.includes(parentId))
  );
}

/** A slow route must not hold every other conversation's recovery behind it. */
export async function recoverTogether<T>(
  items: T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}

/** A recovery network call that did not answer within its limit. */
export class RecoveryTimeout extends Error {}

/** Bound one REST call made by recovery. The call itself keeps running in the client library
 * (it cannot be aborted), but the pass stops waiting for it. On 2026-12-10 the gateway dropped at
 * 15:16 and the pass that started 15:09:56 still sat in its discovery stage at 15:47, so every
 * later catch-up waited behind it and a 15:22 message was never recovered.
 */
export function withRecoveryTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  // The losing call may still reject later; observe it so it is not an unhandled rejection.
  work.catch(() => {});
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RecoveryTimeout(`${what} timed out after ${ms} ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Writes `{stage, startedAt, updatedAt, stages: {name: {startedAt, endedAt}}, ...}` so a stage
 * that never ends is visible (endedAt missing while updatedAt grows old). */
export function recoveryLog(store: Store, key: string, extra: Record<string, unknown>) {
  const startedAt = Date.now();
  const stages: Record<string, { startedAt: number; endedAt?: number; count?: number }> = {};
  const timedOut: string[] = [];
  let stage = 'starting';
  const write = () =>
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      key,
      JSON.stringify({
        stage,
        ...extra,
        startedAt,
        updatedAt: Date.now(),
        stages,
        timedOut: timedOut.slice(0, 50),
        timedOutCount: timedOut.length,
      }),
    );
  return {
    begin(name: string, count: number) {
      stage = name;
      stages[name] = { startedAt: Date.now(), count };
      Object.assign(extra, { conversations: count });
      write();
    },
    end(name: string) {
      stages[name]!.endedAt = Date.now();
      write();
    },
    timeout(id: string, error: unknown) {
      if (error instanceof RecoveryTimeout) timedOut.push(id);
    },
    finish(conversations: number) {
      stage = 'completed';
      Object.assign(extra, { conversations });
      write();
    },
  };
}

/** Split chat prose without dropping source whitespace or cutting a UTF-16 surrogate pair.
 * Recognize fenced lines, not inline backticks, and preserve the language on continuation parts.
 */
export function splitMessage(text: string, limit = 1900): string[] {
  if (!Number.isInteger(limit) || limit < 32) throw new Error('Message limit must be at least 32');
  if (text.length <= limit) return [text];
  type Fence = { marker: string; header: string };
  const boundaries: Array<{ start: number; end: number; after?: Fence }> = [];
  let fence: Fence | undefined;
  for (const line of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?(?:\n|$)/gm)) {
    const marker = line[1]!;
    const info = line[2]!;
    // Extremely long delimiter/header lines cannot be kept intact in a bounded message.
    // Preserve their text through ordinary splitting instead of getting stuck on the boundary.
    if (line[0].length > limit / 3) continue;
    if (fence) {
      if (marker[0] !== fence.marker[0] || marker.length < fence.marker.length || info.trim())
        continue;
      fence = undefined;
    } else {
      if (marker[0] === '`' && info.includes('`')) continue;
      fence = { marker, header: marker + info + '\n' };
    }
    boundaries.push({ start: line.index, end: line.index + line[0].length, after: fence });
  }
  const reserve = boundaries.reduce(
    (max, b) => Math.max(max, (b.after?.marker.length ?? 0) + 1),
    4,
  );
  const parts: string[] = [];
  let offset = 0;
  let next = 0;
  let active: Fence | undefined;
  while (offset < text.length) {
    const prefix = active?.header ?? '';
    const room = limit - prefix.length - reserve;
    let end = Math.min(text.length, offset + room);
    if (end < text.length) {
      const cut = text.slice(offset, end);
      const hasCode =
        active || boundaries.some((b) => b.after && b.start >= offset && b.start < end);
      const stop = hasCode
        ? cut.lastIndexOf('\n')
        : Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
      if (stop > room / 3) end = offset + stop + 1;
      const boundary = boundaries.find((b) => b.start < end && b.end > end);
      if (boundary) end = boundary.start > offset ? boundary.start : boundary.end;
      if (/[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
    }
    while (next < boundaries.length && boundaries[next]!.end <= end)
      active = boundaries[next++]!.after;
    let head = prefix + text.slice(offset, end);
    if (active) head += '\n' + active.marker;
    parts.push(head);
    offset = end;
  }
  return parts;
}

/** The part of a platform payload the shared chunk sender reads. */
export interface ChunkPayload {
  content: string;
  files: unknown[];
}
/** Freeze chunk boundaries before delivery and retain each acknowledged message ID under `key`.
 * A retry resumes the first unacknowledged chunk even after restart or a splitter upgrade.
 * `rescue` may replace a chunk the platform refused for good (return undefined to rethrow); the
 * replacement is persisted before it is sent, so a restart resumes it and never retries the
 * refused one.
 */
export async function sendChunks<P extends ChunkPayload>(
  store: Store,
  key: string,
  build: () => P[],
  send: (payload: P) => Promise<{ id: string }>,
  rescue?: (payload: P, error: unknown) => P | undefined,
): Promise<string | undefined> {
  type Progress = { payloads: P[]; remoteIds: string[] };
  const progress = store.transaction(() => {
    const old = store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', key);
    if (old) return JSON.parse(old.value) as Progress;
    const initial: Progress = { payloads: build(), remoteIds: [] };
    store.exec('INSERT INTO metadata(key,value) VALUES(?,?)', key, JSON.stringify(initial));
    return initial;
  });
  for (let i = progress.remoteIds.length; i < progress.payloads.length; i++) {
    // Apply at the final boundary too: tools and already-spooled replies bypass provider-result
    // handling. Keep frozen chunk indexes/nonces intact when skipping a marker-only chunk.
    let payload = progress.payloads[i]!;
    const content = stripQuietMarker(payload.content);
    let sent: { id: string } | undefined;
    try {
      sent =
        content.trim() || payload.files.length ? await send({ ...payload, content }) : undefined;
    } catch (error) {
      const replacement = rescue?.(payload, error);
      if (!replacement) throw error;
      payload = replacement;
      progress.payloads[i] = payload;
      store.exec('UPDATE metadata SET value=? WHERE key=?', JSON.stringify(progress), key);
      sent = await send(payload);
    }
    // The receipt must describe the text actually sent, including for old spools.
    // Keep the original nonce/index and leave already-acknowledged chunks untouched.
    progress.payloads[i] = { ...payload, content };
    progress.remoteIds.push(sent?.id ?? '');
    store.exec('UPDATE metadata SET value=? WHERE key=?', JSON.stringify(progress), key);
  }
  return progress.remoteIds.find(Boolean);
}

const DELIVERY_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The platform rejected the request itself (bad payload, missing channel or access); retrying cannot help. */
export function permanentDeliveryError(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  return (
    typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
  );
}
export class Delivery {
  private readonly active = new Set<string>();
  /**
   * @param owns With more than one chat platform, each delivers only the conversations it owns.
   *   Omitted, this instance delivers every pending row.
   */
  constructor(
    readonly store: Store,
    readonly send: (channel: string, row: Outbound) => Promise<string | undefined>,
    readonly owns?: (channel: string) => boolean,
  ) {}
  async tick(now = Date.now()): Promise<void> {
    // A hung route must not hold unrelated channel replies behind a global busy flag.
    // pendingOutbox preserves ordering within each destination; active IDs prevent duplicate sends.
    const owns = this.owns;
    const rows = this.store
      .pendingOutbox(now)
      .filter((row) => !this.active.has(row.id))
      .filter((row) => !owns || owns(this.store.session(row.session_id).channel_id))
      .slice(0, Math.max(0, 16 - this.active.size));
    await Promise.all(
      rows.map(async (row) => {
        this.active.add(row.id);
        try {
          const remote = await this.send(this.store.session(row.session_id).channel_id, row);
          this.store.exec(
            "UPDATE outbox SET status='sent',remote_id=? WHERE id=?",
            remote ?? null,
            row.id,
          );
          this.store.event(row.session_id, row.run_id, remote ? 'delivered' : 'notice_suppressed', {
            outboxId: row.id,
            remoteId: remote,
          });
        } catch (error) {
          const attempts = row.attempts + 1;
          // A fixed attempt count gave up after about four minutes, which drops a reply during
          // a longer platform or network outage. Only a rejected request or a day of retries fails.
          const giveUp =
            permanentDeliveryError(error) || now - row.created_at >= DELIVERY_RETRY_WINDOW_MS;
          this.store.exec(
            'UPDATE outbox SET attempts=?,available_at=?,status=? WHERE id=?',
            attempts,
            now + Math.min(300000, 1000 * 2 ** Math.min(attempts, 16)),
            giveUp ? 'failed' : 'pending',
            row.id,
          );
          this.store.event(row.session_id, row.run_id, 'delivery_error', String(error));
        } finally {
          this.active.delete(row.id);
        }
      }),
    );
  }
}

export function sessionStatus(store: Store, sessionId: string): string {
  const s = store.session(sessionId);
  const counts = store.all<{ status: string; n: number }>(
    'SELECT status,count(*) n FROM inbound WHERE session_id=? GROUP BY status',
    sessionId,
  );
  const last = store.get<{ status: string; error: string | null }>(
    'SELECT status,error FROM runs WHERE session_id=? ORDER BY started_at DESC LIMIT 1',
    sessionId,
  );
  const failedDelivery = store.get<{ n: number }>(
    "SELECT count(*) n FROM outbox WHERE session_id=? AND status='failed'",
    sessionId,
  )!.n;
  return [
    `Session: ${s.id}`,
    `Account: ${s.active_account ?? 'not started'}; preferred: ${s.preferred_account ?? 'automatic'}`,
    `Model: ${s.active_model ?? 'not started'}; model override: ${modelOverrideText(store, s)}`,
    counts.map((c) => `${c.status}: ${c.n}`).join(', '),
    last ? `Last run: ${last.status}${last.error ? ` — ${last.error.slice(0, 500)}` : ''}` : '',
    `Failed deliveries: ${failedDelivery}`,
    `Workspace: ${s.workspace}`,
  ]
    .filter(Boolean)
    .join('\n');
}
function modelOverrideText(store: Store, session: Session): string {
  const override = getModelOverride(store, session.id);
  if (!override) return 'none';
  return override.account === session.preferred_account
    ? `${override.model} on ${override.account}`
    : `${override.model} on ${override.account} (inactive: preferred account is ${session.preferred_account ?? 'automatic'})`;
}
export function parseCommand(content: string): { command: string; argument?: string } | undefined {
  const match =
    /^!clawstrum(?:\s+(status|accounts|tasks|stop|reset|resume)|\s+(switch)\s+([a-zA-Z0-9_-]{1,80})(?:\s+(?:--model\s+)?([^\s-][^\s]{0,119}))?)?\s*$/.exec(
      content,
    );
  return match
    ? {
        command: match[1] ?? match[2] ?? 'status',
        argument: match[3] ? formatSwitchArgument(match[3], match[4]) : undefined,
      }
    : undefined;
}
/** Run one `!clawstrum` (or slash) command for a conversation and return its reply text. */
export function runCommand(
  config: Config,
  store: Store,
  session: string,
  command: string,
  arg?: string,
  at = Date.now(),
): string {
  if (command === 'tasks') return JSON.stringify(listTasks(store, session));
  if (command === 'status') return sessionStatus(store, session);
  if (command === 'accounts')
    return config.accounts
      .map((a) => {
        const s = store.get<{ cooldown_until: number; disabled: number }>(
          'SELECT * FROM accounts WHERE id=?',
          a.id,
        )!;
        return `${a.id} (${a.provider}): ${s.disabled ? 'sign-in required' : s.cooldown_until > Date.now() ? `cooldown until ${new Date(s.cooldown_until).toISOString()}` : 'available'}`;
      })
      .join('\n');
  if (
    command === 'switch' &&
    !config.accounts.some((a) => a.id === parseSwitchArgument(arg ?? null).account)
  )
    return 'Specify one of: ' + config.accounts.map((a) => a.id).join(', ');
  const action = command === 'stop' ? 'cancel' : command;
  if (!['switch', 'cancel', 'reset', 'resume'].includes(action))
    return 'Commands: status, accounts, switch ACCOUNT [MODEL|default], stop, reset, resume';
  store.exec(
    'INSERT INTO controls(session_id,command,argument,created_at) VALUES(?,?,?,?)',
    session,
    action,
    arg ?? null,
    at,
  );
  const requested = command === 'switch' ? parseSwitchArgument(arg ?? null) : undefined;
  return requested
    ? `Switch requested: ${requested.account}${requested.model ? ` with model ${requested.model}` : ' with its own model'}. Active work will continue through a saved handoff.`
    : `${command} requested.`;
}

/** True when one of `names` appears in `text` as a whole word, case-insensitively. */
export function namesAnyOf(text: string, names: Array<string | null | undefined>): boolean {
  const words = names
    .filter((n): n is string => !!n && n.trim().length > 0)
    .map((n) => n.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.some((n) =>
    new RegExp(`(^|[^\\p{L}\\p{N}_])${n}($|[^\\p{L}\\p{N}_])`, 'iu').test(text),
  );
}

/** True once any other bot has posted in this channel; recorded the first time one does. */
export function sharedWithBot(store: Store, channelId: string, fromBot: boolean): boolean {
  const key = `bot-peer:${channelId}`;
  if (fromBot)
    store.exec('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)', key, String(Date.now()));
  return !!store.get('SELECT 1 FROM metadata WHERE key=?', key);
}

/** A message read from a chat platform, already past the platform's own sender/channel checks. */
export interface ChatMessage {
  /** Unique across every conversation; becomes the inbound row id. */
  id: string;
  /** The conversation it was posted in (a channel, or a thread with its own conversation). */
  conversationId: string;
  /** Display name of that conversation, when it has one. */
  conversationName?: string;
  /** For a thread: the conversation it belongs to. */
  parentId: string | null;
  authorId: string;
  authorName: string;
  fromBot: boolean;
  /** Only the unattended acceptance runner's sender. */
  automated: boolean;
  content: string;
  attachments: Attachment[];
  createdAt: number;
}
export interface ChatMessageHooks {
  /** Whether `text` (the message, or the message plus a voice transcript) addresses this bot. */
  addressesMe(text: string): boolean;
  /** Mark a newly queued message as seen; `running` is true when it steers a running turn. */
  acknowledge(running: boolean): Promise<void>;
}
export interface ChatInboxOptions {
  ownerIds: string[];
  mentionOnlyWithBots: boolean;
  /** The `transport` recorded on input_received: live delivery or catch-up after downtime. */
  liveTransport?: string;
}

/**
 * Everything that happens to an accepted message: group-review routing, commands, the name check
 * in a channel shared with another bot (including hearing a voice note first), queueing as input
 * (which steers a running turn) and the acknowledgement.
 */
export class ChatInbox {
  /** Per channel session: a voice note still being transcribed. */
  private readonly lanes = new Map<string, Promise<Attachment[]>>();
  constructor(
    readonly config: Config,
    readonly store: Store,
    readonly engine: Engine,
    readonly options: () => ChatInboxOptions,
    readonly report: (error: unknown) => void,
  ) {}
  /**
   * Download and transcribe the audio on a message that is not yet queued (a voice note in a channel shared
   * with another bot, where the words decide whether it is answered). Returns all the attachments, the audio
   * ones with their local path and transcript, or untouched if anything failed. Never throws.
   */
  private async hearVoice(
    message: ChatMessage,
    session: Session,
    attachments: Attachment[],
  ): Promise<Attachment[]> {
    try {
      const voice = attachments.filter(isVoice);
      const probe: Inbound = {
        id: message.id,
        session_id: session.id,
        author: message.authorName,
        content: '',
        attachments: JSON.stringify(voice),
        kind: 'user',
        status: 'queued',
        attempts: 0,
        batch_id: null,
        interruptions: 0,
        available_at: 0,
        created_at: message.createdAt,
      };
      const signal = AbortSignal.timeout(25 * 60 * 1000);
      const ready = await downloadAttachments(
        this.store,
        [probe],
        session.workspace,
        this.config.runtime.attachmentMaxBytes,
        signal,
        this.config.runtime.maxAttempts,
        this.engine.refreshAttachment,
      );
      if (!ready.length) return attachments;
      await transcribeVoiceNotes(this.store, ready, this.config.voice, session.workspace, signal);
      const done = JSON.parse(probe.attachments) as Attachment[];
      let i = 0;
      return attachments.map((a) => (isVoice(a) ? (done[i++] ?? a) : a));
    } catch (error) {
      this.report(error);
      return attachments;
    }
  }
  async receive(message: ChatMessage, hooks: ChatMessageHooks, acknowledge = true): Promise<void> {
    const options = this.options();
    const groupRoute = groupReviewThread(this.store, message.conversationId);
    const session = this.store.ensureSession(groupRoute?.channel ?? message.conversationId);
    if (!groupRoute)
      recordGroupChannel(
        this.store,
        session,
        message.conversationName ?? session.channel_id,
        message.parentId,
      );
    const parsed = parseCommand(message.content);
    if (parsed) {
      if ((!message.automated && message.fromBot) || !options.ownerIds.includes(message.authorId))
        return;
      this.store.transaction(() => {
        if (
          !this.store.exec(
            'INSERT OR IGNORE INTO command_receipts(message_id) VALUES(?)',
            message.id,
          ).changes
        )
          return;
        const output = this.store.outbox(
          session.id,
          runCommand(
            this.config,
            this.store,
            session.id,
            parsed.command,
            parsed.argument,
            message.createdAt,
          ),
          {
            key: `command:${message.id}`,
          },
        );
        if (groupRoute)
          this.store.exec(
            'INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)',
            `group-output:${output}`,
            JSON.stringify(groupRoute),
          );
      });
      return;
    }
    let attachments = message.attachments;
    if (!message.content.trim() && !attachments.length) return;
    // In a channel another bot also answers in, a message that does not name this bot is kept
    // as context and not answered; otherwise both bots wake on every message.
    const shared =
      !groupRoute && !message.automated && options.mentionOnlyWithBots
        ? sharedWithBot(this.store, session.channel_id, message.fromBot)
        : false;
    // A voice note being transcribed must not be overtaken: later messages in this channel wait for it.
    if (shared)
      for (let prev = this.lanes.get(session.id); prev; prev = this.lanes.get(session.id))
        await prev;
    if (shared && !hooks.addressesMe(message.content)) {
      const hasVoice = attachments.some(isVoice);
      let named = false;
      if (hasVoice && this.config.voice.enabled && !message.fromBot) {
        // Its words are the message: hear it first, then check whether it names this bot.
        if (this.store.get('SELECT 1 FROM history_records WHERE id=?', `inbound:${message.id}`))
          return;
        if (this.store.get('SELECT 1 FROM inbound WHERE id=?', message.id)) named = true;
        else {
          const lane = this.hearVoice(message, session, attachments).finally(() => {
            if (this.lanes.get(session.id) === lane) this.lanes.delete(session.id);
          });
          this.lanes.set(session.id, lane);
          attachments = await lane;
          const heard = attachments.filter(isVoice).map((a) => a.transcript ?? '');
          named = hooks.addressesMe([message.content, ...heard].join('\n'));
        }
      }
      if (!named) {
        // Held text: what was typed, then what each voice note said (or that it could not be read).
        const voiceLines = attachments
          .filter(isVoice)
          .map((a) =>
            a.transcript !== undefined
              ? `[voice note] ${a.transcript}`
              : '[voice note, not transcribed]',
          );
        const text = [message.content, ...voiceLines].filter((l) => l.trim()).join('\n');
        holdInput(this.store, session.id, {
          id: message.id,
          author: message.authorName,
          text,
          attachments,
          at: message.createdAt,
        });
        return;
      }
    }
    const inserted = this.store.transaction(() => {
      const held = shared ? heldInputsPreamble(this.store, session.id) : '';
      const inserted = this.store.enqueue({
        id: message.id,
        sessionId: session.id,
        author: message.authorName,
        content: groupRoute
          ? `Group review thread ${message.conversationId}; issue ${groupRoute.issue}.\n${message.content}`
          : held + message.content,
        attachments,
        at: message.createdAt,
      });
      if (inserted && held) clearHeldInputs(this.store, session.id);
      if (inserted)
        this.store.event(session.id, null, 'input_received', {
          id: message.id,
          sentAt: message.createdAt,
          transport: acknowledge ? (options.liveTransport ?? 'gateway') : 'recovery',
        });
      // A bot's message may be read and left unanswered; see the quiet check in engine.ts.
      if (inserted && message.fromBot)
        this.store.exec(
          'INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)',
          `bot-input:${message.id}`,
          '1',
        );
      if (inserted && !message.fromBot && !groupRoute)
        recordUserDecision(
          this.store,
          session.id,
          message.id,
          message.authorName,
          message.content,
          message.createdAt,
        );
      if (inserted && groupRoute)
        this.store.exec(
          'INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)',
          `group-input:${message.id}`,
          JSON.stringify(groupRoute),
        );
      // Keep an anchor for useful operational notices without sending intake boilerplate.
      if (inserted && !groupRoute && (!message.fromBot || message.automated))
        this.store.discordRequest(session.id, message.id, message.createdAt);
      return inserted;
    });
    if (inserted && acknowledge)
      await hooks.acknowledge(this.engine.active.has(session.id)).catch(() => undefined);
  }
}
