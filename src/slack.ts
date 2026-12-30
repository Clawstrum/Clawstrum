/**
 * Slack connection (Socket Mode, so no public URL is needed). The shared chat code in src/chat.ts
 * does the rest: commands, the name check next to another bot, voice notes, queueing and
 * steering, and frozen chunked delivery.
 *
 * Conversation ids are described in src/slack-ids.ts. A thread has its own conversation and reads
 * its parent channel's workspace, like a Discord thread.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { Engine } from './engine.js';
import type { Attachment, Outbound } from './types.js';
import { normalizeMessageText } from './message-text.js';
import { recordGroupChannel } from './groups/store.js';
import { registerAttachmentSource } from './attachments.js';
import {
  compareTs,
  isSlackConversation,
  parseSlackConversation,
  slackConversation,
} from './slack-ids.js';
import {
  ChatInbox,
  Delivery,
  acceptsSender,
  groupReviewThread,
  namesAnyOf,
  parseCommand,
  recoverTogether,
  recoveryLog,
  runCommand,
  sendChunks,
  splitMessage,
  withRecoveryTimeout,
  type ChatPlatform,
} from './chat.js';

export { compareTs, isSlackConversation, parseSlackConversation, slackConversation };

/** Slack's own limit is 40,000 characters, but it advises under 4,000 for readable messages. */
export const SLACK_TEXT_LIMIT = 3500;

function tsFromMs(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}000`;
}
function msFromTs(ts: string): number {
  const [sec = '0', frac = ''] = ts.split('.');
  return Number(sec) * 1000 + Number((frac + '000').slice(0, 3));
}

/** The fields of a Slack message event (or a history item) this module reads. */
export interface SlackMessage {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string };
  text?: string;
  ts: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  files?: Array<{
    id?: string;
    name?: string;
    title?: string;
    mimetype?: string;
    size?: number;
    url_private_download?: string;
    url_private?: string;
  }>;
}
type Page = {
  ok?: boolean;
  messages?: SlackMessage[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
};
/** The Slack Web API calls Clawstrum makes, so tests can stand in for the real client. */
export interface SlackWeb {
  auth: { test(): Promise<{ user_id?: string; bot_id?: string; user?: string }> };
  conversations: {
    history(args: {
      channel: string;
      oldest?: string;
      limit?: number;
      cursor?: string;
    }): Promise<Page>;
    replies(args: {
      channel: string;
      ts: string;
      oldest?: string;
      limit?: number;
      cursor?: string;
    }): Promise<Page>;
    info(args: { channel: string }): Promise<{
      channel?: { name?: string; is_im?: boolean; is_mpim?: boolean };
    }>;
  };
  users: {
    info(args: { user: string }): Promise<{
      user?: {
        name?: string;
        real_name?: string;
        profile?: { display_name?: string; real_name?: string };
      };
    }>;
  };
  chat: {
    postMessage(args: {
      channel: string;
      text: string;
      thread_ts?: string;
      unfurl_links?: boolean;
      unfurl_media?: boolean;
    }): Promise<{ ts?: string }>;
  };
  files: {
    uploadV2(args: {
      channel_id: string;
      thread_ts?: string;
      file: Buffer;
      filename: string;
      initial_comment?: string;
    }): Promise<unknown>;
  };
  reactions: {
    add(args: { channel: string; timestamp: string; name: string }): Promise<unknown>;
  };
}
/** The part of a Bolt App this module uses. */
export interface SlackApp {
  client: unknown;
  event(name: 'message', handler: (args: { event: SlackMessage }) => Promise<void>): void;
  command(
    name: string,
    handler: (args: {
      command: { text?: string; user_id: string; channel_id: string; channel_name?: string };
      ack: (response?: { response_type?: string; text?: string }) => Promise<void>;
    }) => Promise<void>,
  ): void;
  error(handler: (error: Error) => Promise<void>): void;
  start(): Promise<unknown>;
  stop(): Promise<unknown>;
}
export interface SlackOptions {
  /** Build the Bolt app; tests pass a fake. Default: a Socket Mode Bolt App. */
  createApp?: (tokens: { botToken: string; appToken: string }) => Promise<SlackApp>;
  /** Time limit for each Slack call made by message recovery. Default 30 s. */
  recoveryCallTimeoutMs?: number;
  /** With Discord also running, this tells the shared outbox which rows are Slack's. */
  owns?: (channelId: string) => boolean;
}

async function boltApp(tokens: { botToken: string; appToken: string }): Promise<SlackApp> {
  const { App, LogLevel } = await import('@slack/bolt');
  return new App({
    token: tokens.botToken,
    appToken: tokens.appToken,
    socketMode: true,
    logLevel: LogLevel.WARN,
  }) as unknown as SlackApp;
}

/** Discord-flavoured Markdown, as agents write it, in Slack's mrkdwn. Characters Slack treats as
 * markup (&, <, >) are escaped, so no reply can ping @channel or a person, like Discord's
 * empty allowedMentions. Code blocks are left as they are. */
export function toSlackText(text: string): string {
  const escape = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let fenced = false;
  return text
    .split('\n')
    .map((line) => {
      if (/^ {0,3}(```|~~~)/.test(line)) {
        fenced = !fenced;
        return escape(line);
      }
      if (fenced) return escape(line);
      let out = escape(line);
      out = out.replace(/^#{1,6}\s+(.+?)\s*#*$/, '*$1*');
      out = out.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '*$1*');
      out = out.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '~$1~');
      out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<$2|$1>');
      return out;
    })
    .join('\n');
}

export type SlackPayload = {
  content: string;
  files: Array<{ path: string; name: string }>;
};
/** One payload per Slack message. Only the first carries the origin label and only the last
 * carries an attached file, so a caption still reads before what it describes. Slack has no
 * voice message type: a spoken reply goes out as an audio file. */
export function slackPayloads(row: Outbound, plainDashes = false, voice = false): SlackPayload[] {
  if (voice && row.file_path)
    return [{ content: '', files: [{ path: row.file_path, name: 'voice-message.ogg' }] }];
  const labels = {
    notice: 'Clawstrum notice',
    worker: 'Research subagent',
    provider: 'Provider notice',
  };
  const prefix = row.origin && row.origin !== 'agent' ? `_${labels[row.origin]}_\n` : '';
  const parts = splitMessage(
    normalizeMessageText(row.content, plainDashes),
    SLACK_TEXT_LIMIT - prefix.length,
  );
  const attachment = row.file_path
    ? [{ path: row.file_path, name: path.basename(row.file_path).replace(/^[0-9a-f-]{36}-/, '') }]
    : [];
  return parts.map((part, i) => ({
    content: (i ? '' : prefix) + part,
    files: i === parts.length - 1 ? attachment : [],
  }));
}

/** The id of the first file in a files.uploadV2 answer (its shape nests one level per file). */
function uploadedId(result: unknown): string {
  const first = (result as { files?: Array<{ id?: string; files?: Array<{ id?: string }> }> })
    ?.files?.[0];
  return first?.files?.[0]?.id ?? first?.id ?? 'file';
}

/** Send one outbox row to Slack. Chunk boundaries and acknowledged message timestamps are frozen
 * under `slack-delivery:<id>`, so a retry resumes the first unsent chunk. Slack has no request
 * nonce, so a send whose answer is lost can appear twice. */
export async function sendSlackDelivery(
  web: SlackWeb,
  store: Store,
  conversationId: string,
  row: Outbound,
  plainDashes = false,
): Promise<string | undefined> {
  // Retire unsent boilerplate from older builds too; never create a thread just for a receipt.
  if (row.origin === 'notice' && row.dedupe_key?.startsWith('receipt:')) return undefined;
  const { channel, threadTs } = parseSlackConversation(conversationId);
  // A notice about one request goes in a thread under that request, like on Discord.
  const anchor = store.noticeThread(row.id)?.messageId;
  const anchored =
    !threadTs && anchor && isSlackConversation(anchor) ? parseSlackConversation(anchor) : undefined;
  const thread = threadTs ?? (anchored?.channel === channel ? anchored.threadTs : undefined);
  const source = store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    `notice-source:${row.id}`,
  );
  if (row.origin === 'notice' && source) {
    const { channelId } = JSON.parse(source.value) as { channelId: string };
    const name = store.get<{ name: string }>(
      'SELECT name FROM group_channels WHERE channel_id=?',
      channelId,
    )?.name;
    const label =
      name && name !== channelId
        ? `Conversation: #${name.replace(/[\r\n`]/g, ' ').slice(0, 100)}`
        : 'Conversation';
    row = { ...row, content: `${row.content} ${label} (ID ${channelId}).` };
  }
  return sendChunks(
    store,
    `slack-delivery:${row.id}`,
    () => slackPayloads(row, plainDashes, !!store.outboxVoice(row.id)),
    async (payload) => {
      const text = toSlackText(payload.content);
      if (payload.files.length) {
        const file = payload.files[0]!;
        const result = await web.files.uploadV2({
          channel_id: channel,
          ...(thread ? { thread_ts: thread } : {}),
          file: fs.readFileSync(file.path),
          filename: file.name,
          ...(text.trim() ? { initial_comment: text } : {}),
        });
        return { id: uploadedId(result) };
      }
      const sent = await web.chat.postMessage({
        channel,
        text,
        ...(thread ? { thread_ts: thread } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      return { id: sent.ts ?? '' };
    },
  );
}

/** Slack Web API errors carry the HTTP status of a refused request; make it look like one. */
function slackError(error: unknown): unknown {
  const data = (error as { code?: string; data?: { error?: string } })?.data;
  // A request Slack refused (unknown channel, not in channel, bad payload) will not succeed later.
  const permanent = [
    'channel_not_found',
    'not_in_channel',
    'is_archived',
    'msg_too_long',
    'no_text',
    'invalid_blocks',
    'invalid_auth',
    'account_inactive',
    'missing_scope',
    'restricted_action',
  ];
  if (data?.error && permanent.includes(data.error) && error && typeof error === 'object')
    Object.assign(error, { status: 400 });
  return error;
}

export class Slack implements ChatPlatform {
  readonly platform = 'slack';
  readonly delivery: Delivery;
  web: SlackWeb | undefined;
  private app: SlackApp | undefined;
  private me: { userId?: string; botId?: string; name?: string } = {};
  private connected = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private lastRecovery = 0;
  private readonly pending = new Set<Promise<void>>();
  /** Per conversation: the recovery in flight, so one cursor is never read or moved twice. */
  private readonly channelRecovery = new Map<string, Promise<void>>();
  private readonly names = new Map<string, Promise<string>>();
  private readonly inbox: ChatInbox;
  constructor(
    readonly config: Config,
    readonly store: Store,
    readonly engine: Engine,
    readonly options: SlackOptions = {},
  ) {
    if (!config.slack) throw new Error('Slack is not configured (config.slack)');
    this.inbox = new ChatInbox(
      config,
      store,
      engine,
      () => ({
        ownerIds: this.slack.ownerIds,
        mentionOnlyWithBots: this.slack.mentionOnlyWithBots,
        liveTransport: 'socket',
      }),
      (error) => this.report(error),
    );
    this.delivery = new Delivery(
      store,
      async (id, row) => {
        if (!this.web) throw new Error('Slack is not connected');
        try {
          return await sendSlackDelivery(this.web, store, id, row, this.slack.plainDashes);
        } catch (error) {
          throw slackError(error);
        }
      },
      options.owns ?? isSlackConversation,
    );
    // Slack file links do not expire, so there is nothing to refresh; leave other platforms' rows alone.
    const previous = engine.refreshAttachment;
    engine.refreshAttachment = async (messageId, attachment) =>
      isSlackConversation(messageId) ? undefined : previous?.(messageId, attachment);
  }
  private get slack() {
    return this.config.slack!;
  }
  private report(error: unknown): void {
    console.error(JSON.stringify({ level: 'error', event: 'slack', message: String(error) }));
  }
  private track(work: Promise<void>): Promise<void> {
    const tracked = work
      .catch((error) => this.report(error))
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
    return tracked;
  }
  async connect(botToken: string, appToken: string): Promise<void> {
    // Slack file links need the bot token; only files.slack.com over https receives it.
    registerAttachmentSource('files.slack.com', () => ({ Authorization: `Bearer ${botToken}` }));
    const app = await (this.options.createApp ?? boltApp)({ botToken, appToken });
    this.app = app;
    this.web = app.client as SlackWeb;
    // Who this bot is, before any event can arrive: its own posts and mentions depend on it.
    const me = await this.web.auth.test();
    this.me = { userId: me.user_id, botId: me.bot_id, name: me.user };
    // Not awaited: a voice note being transcribed must not hold Bolt's event handling.
    app.event('message', async ({ event }) => {
      if (this.closing) return;
      void this.track(this.onMessage(event));
    });
    app.command('/clawstrum', async ({ command, ack }) => {
      await ack({ response_type: 'ephemeral', text: this.onCommand(command) });
    });
    app.error(async (error) => this.report(error));
    await app.start();
    this.connected = true;
    await this.backfill();
  }
  /** Display name of a Slack user, looked up once. */
  private userName(user: string): Promise<string> {
    let name = this.names.get(user);
    if (!name) {
      name = (async () => {
        try {
          const info = await this.web!.users.info({ user });
          const u = info.user;
          return (
            u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || user
          );
        } catch {
          return user;
        }
      })();
      this.names.set(user, name);
    }
    return name;
  }
  /** A `<@id>` mention of this bot, or its name as a word. */
  private addressesMe(text: string): boolean {
    if (!this.me.userId) return true;
    if (text.includes(`<@${this.me.userId}>`) || text.includes(`<@${this.me.userId}|`)) return true;
    return namesAnyOf(text, [this.me.name, this.config.name]);
  }
  /** Turn a Slack message event or history item into shared input. `acknowledge` is false
   * during recovery after downtime. */
  async onMessage(event: SlackMessage, acknowledge = true, channelHint?: string): Promise<void> {
    const channel = event.channel ?? channelHint;
    if (!channel || !event.ts) return;
    if (
      event.subtype &&
      !['file_share', 'thread_broadcast', 'bot_message', 'me_message'].includes(event.subtype)
    )
      return;
    const fromBot = !!event.bot_id || event.subtype === 'bot_message';
    const author = event.user ?? event.bot_id;
    if (!author) return;
    if (
      (this.me.userId && event.user === this.me.userId) ||
      (this.me.botId && event.bot_id === this.me.botId) ||
      (fromBot && !this.slack.respondToBots)
    )
      return;
    const thread = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    const conversationId = slackConversation(channel, thread);
    const direct =
      event.channel_type === 'im' || event.channel_type === 'mpim' || channel.startsWith('D');
    if (!acceptsSender(this.slack, author, direct, conversationId, thread ? channel : null)) return;
    const authorName = fromBot
      ? event.bot_profile?.name || event.username || author
      : await this.userName(author);
    const text = (event.text ?? '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const parentName = await this.channelName(channel);
    await this.inbox.receive(
      {
        id: `${channel}-${event.ts}`,
        conversationId,
        conversationName: thread ? `${parentName ?? channel} thread ${thread}` : parentName,
        parentId: thread ? channel : null,
        authorId: author,
        authorName,
        fromBot,
        automated: false,
        content: text,
        attachments: (event.files ?? [])
          .filter((f) => f.url_private_download || f.url_private)
          .map(
            (f): Attachment => ({
              name: f.name || f.title || f.id || 'file',
              url: (f.url_private_download || f.url_private)!,
              size: f.size ?? 0,
              ...(f.mimetype ? { contentType: f.mimetype } : {}),
            }),
          ),
        createdAt: msFromTs(event.ts),
      },
      {
        addressesMe: (body) => this.addressesMe(body),
        acknowledge: async (running) => {
          await this.web?.reactions.add({
            channel,
            timestamp: event.ts,
            name: running ? 'incoming_envelope' : 'eyes',
          });
        },
      },
      acknowledge,
    );
  }
  private readonly channelNames = new Map<string, Promise<string | undefined>>();
  private channelName(channel: string): Promise<string | undefined> {
    // A direct message has no name (and reading it would need another scope).
    if (channel.startsWith('D')) return Promise.resolve(undefined);
    let name = this.channelNames.get(channel);
    if (!name) {
      name = (async () => {
        try {
          const info = await this.web!.conversations.info({ channel });
          return info.channel?.is_im ? undefined : info.channel?.name;
        } catch {
          return undefined;
        }
      })();
      this.channelNames.set(channel, name);
    }
    return name;
  }
  /** `/clawstrum ACTION [ACCOUNT [MODEL]]`: the same commands as `!clawstrum`, answered privately. */
  onCommand(command: { text?: string; user_id: string; channel_id: string }): string {
    const direct = command.channel_id.startsWith('D');
    if (
      !this.slack.ownerIds.includes(command.user_id) ||
      !acceptsSender(this.slack, command.user_id, direct, command.channel_id)
    )
      return 'This conversation is not configured for your account.';
    const parsed = parseCommand(`!clawstrum ${(command.text ?? '').trim()}`.trim());
    if (!parsed)
      return 'Commands: status, accounts, tasks, switch ACCOUNT [MODEL|default], stop, reset, resume';
    const session = this.store.ensureSession(
      groupReviewThread(this.store, command.channel_id)?.channel ?? command.channel_id,
    );
    return runCommand(this.config, this.store, session.id, parsed.command, parsed.argument);
  }
  private bounded<T>(work: Promise<T>, what: string): Promise<T> {
    return withRecoveryTimeout(work, this.options.recoveryCallTimeoutMs ?? 30000, what);
  }
  /** Recover messages missed while the daemon was down. Single-flight. */
  backfill(): Promise<void> {
    if (this.closing || !this.connected) return Promise.resolve();
    if (this.recovering) return this.recovering;
    this.lastRecovery = Date.now();
    const pass = this.runRecovery().finally(() => {
      if (this.recovering === pass) this.recovering = undefined;
    });
    this.recovering = pass;
    return pass;
  }
  private sessions() {
    return this.store
      .all<{
        id: string;
        channel_id: string;
        created_at: number;
      }>('SELECT id,channel_id,created_at FROM sessions')
      .filter((s) => isSlackConversation(s.channel_id));
  }
  private async runRecovery(): Promise<void> {
    const log = recoveryLog(this.store, 'slack-recovery', {});
    // Configured channels get a conversation even before their first live message.
    for (const id of this.slack.channelIds) {
      if (this.closing) return;
      const session = this.store.ensureSession(id);
      if (!groupReviewThread(this.store, id))
        recordGroupChannel(this.store, session, (await this.channelName(id)) ?? id, null);
    }
    const known = this.sessions();
    log.begin('messages', known.length);
    await recoverTogether(known, async (session) => {
      const error = await this.recoverConversation(session);
      if (error) log.timeout(session.channel_id, error);
    });
    log.end('messages');
    // Threads found while reading their channel: recover them in the same pass.
    const seen = new Set(known.map((s) => s.channel_id));
    const fresh = this.sessions().filter((s) => !seen.has(s.channel_id));
    log.begin('new-threads', fresh.length);
    await recoverTogether(fresh, async (session) => {
      const error = await this.recoverConversation(session);
      if (error) log.timeout(session.channel_id, error);
    });
    log.end('new-threads');
    log.finish(known.length + fresh.length);
  }
  private recoverConversation(session: {
    id: string;
    channel_id: string;
    created_at: number;
  }): Promise<unknown> {
    const previous = this.channelRecovery.get(session.channel_id);
    let failure: unknown;
    const run = (previous ?? Promise.resolve())
      .then(async () => {
        failure = await this.recoverConversationNow(session);
      })
      .finally(() => {
        if (this.channelRecovery.get(session.channel_id) === run)
          this.channelRecovery.delete(session.channel_id);
      });
    this.channelRecovery.set(session.channel_id, run);
    return run.then(() => failure);
  }
  private async recoverConversationNow(session: {
    id: string;
    channel_id: string;
    created_at: number;
  }): Promise<unknown> {
    if (this.closing || !this.web) return;
    // A new conversation starts at its own lookback; an existing cursor survives any downtime.
    this.store.exec(
      'INSERT OR IGNORE INTO slack_cursors(conversation_id,ts) VALUES(?,?)',
      session.channel_id,
      tsFromMs(Math.max(0, session.created_at - this.slack.newConversationLookbackMs)),
    );
    const cursor = this.store.get<{ ts: string }>(
      'SELECT ts FROM slack_cursors WHERE conversation_id=?',
      session.channel_id,
    )!.ts;
    const { channel, threadTs } = parseSlackConversation(session.channel_id);
    try {
      const newer: SlackMessage[] = [];
      let page: string | undefined;
      let complete = false;
      for (let n = 0; n < 5; n++) {
        if (this.closing) return;
        const args = { channel, oldest: cursor, limit: 200, ...(page ? { cursor: page } : {}) };
        const result = await this.bounded(
          threadTs
            ? this.web.conversations.replies({ ...args, ts: threadTs })
            : this.web.conversations.history(args),
          `${threadTs ? 'conversations.replies' : 'conversations.history'} ${session.channel_id}`,
        );
        for (const message of result.messages ?? []) {
          // conversations.replies always includes the thread's first message, which is the channel's.
          if (threadTs && message.ts === threadTs) continue;
          if (compareTs(message.ts, cursor) > 0) newer.push(message);
        }
        page = result.response_metadata?.next_cursor || undefined;
        if (!result.has_more || !page) {
          complete = true;
          break;
        }
      }
      newer.sort((a, b) => compareTs(a.ts, b.ts));
      for (const message of newer) {
        await this.onMessage(message, false, channel);
        // A thread that started or continued in the window gets its own conversation.
        if (
          !threadTs &&
          message.reply_count &&
          message.thread_ts === message.ts &&
          (this.slack.channelIds.includes(channel) || channel.startsWith('D')) &&
          !groupReviewThread(this.store, slackConversation(channel, message.ts))
        ) {
          const thread = this.store.ensureSession(slackConversation(channel, message.ts));
          recordGroupChannel(
            this.store,
            thread,
            `${(await this.channelName(channel)) ?? channel} thread ${message.ts}`,
            channel,
          );
        }
      }
      if (newer.length)
        this.store.exec(
          'INSERT INTO slack_cursors(conversation_id,ts) VALUES(?,?) ON CONFLICT(conversation_id) DO UPDATE SET ts=excluded.ts',
          session.channel_id,
          newer[newer.length - 1]!.ts,
        );
      // A channel's history comes newest first, so a cut drops the oldest messages; a thread's
      // replies come oldest first, so the next pass simply continues from the new cursor.
      if (!complete && !threadTs)
        this.store.outbox(
          session.id,
          'More than 1,000 Slack messages arrived during downtime. Clawstrum recovered the latest 1,000; earlier missed requests may need to be sent again.',
          { key: `backfill:${session.id}:${cursor}` },
        );
    } catch (error) {
      this.report(error);
      return error;
    }
  }
  tick(): Promise<void> {
    if (this.closing) return Promise.resolve();
    return this.track(this.doTick());
  }
  private async doTick(): Promise<void> {
    // Socket Mode redelivers events for a while after a drop; this catches anything older.
    if (
      this.connected &&
      !this.recovering &&
      Date.now() - this.lastRecovery > this.slack.recoveryIntervalMs
    )
      void this.backfill().catch((e) => this.report(e));
    // Slack shows no typing indicator for bots, so there is nothing to refresh here.
    if (this.web) await this.delivery.tick();
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.connected = false;
    this.closePromise = Promise.allSettled([
      Promise.resolve().then(() => this.app?.stop()),
      ...this.pending,
      ...(this.recovering ? [this.recovering] : []),
    ]).then((results) => {
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (errors.length) throw new AggregateError(errors, 'Slack cleanup failed');
    });
    return this.closePromise;
  }
}
