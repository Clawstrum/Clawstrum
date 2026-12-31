import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  ChannelType,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  type Message,
  type ChatInputCommandInteraction,
  type TextBasedChannel,
} from 'discord.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Config } from './config.js';
import { Store } from './store.js';
import { Engine } from './engine.js';
import type { Attachment, Outbound } from './types.js';
import { formatSwitchArgument } from './account-routing.js';
import { normalizeMessageText } from './message-text.js';
import { recordGroupChannel } from './groups/store.js';
import {
  ChatInbox,
  Delivery,
  acceptsSender,
  groupReviewThread,
  namesAnyOf,
  permanentDeliveryError,
  recoverTogether,
  recoveryLog,
  runCommand,
  sendChunks,
  splitMessage,
  withRecoveryTimeout,
  type ChatPlatform,
  type GroupRoute,
} from './chat.js';
import {
  daemonSecretNames,
  isTerminalChannel,
  TerminalManager,
  terminalControl,
  terminalShellEnv,
  type TerminalReply,
} from './terminal.js';
import {
  LIVE_KEYS,
  LiveTerminals,
  liveCommand,
  liveInput,
  NO_LIVE_SESSION,
} from './terminal-live.js';

// Shared chat code that tests and older callers import from this module.
export {
  Delivery,
  RecoveryTimeout,
  groupReviewThread,
  parseCommand,
  permanentDeliveryError,
  sessionStatus,
  splitMessage,
} from './chat.js';

const groupThreadFlights = new Map<string, Promise<string>>();
const groupNoticeFlights = new Map<string, Promise<string | undefined>>();

/** Mentions cannot identify DMs, and may be unreadable across guilds. Resolve the source
 * separately from the delivery destination; sendDelivery freezes the resulting payload. */
async function describeNoticeSource(
  client: Client,
  store: Store,
  row: Outbound,
): Promise<Outbound> {
  if (
    row.origin !== 'notice' ||
    store.get('SELECT value FROM metadata WHERE key=?', `discord-delivery:${row.id}`)
  )
    return row;
  const source = store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    `notice-source:${row.id}`,
  );
  if (!source) return row;
  const { channelId } = JSON.parse(source.value) as { channelId: string };
  const known = store.get<{ name: string }>(
    'SELECT name FROM group_channels WHERE channel_id=?',
    channelId,
  )?.name;
  const name = (value: string) => value.replace(/[\r\n`]/g, ' ').slice(0, 100);
  let label = known && known !== channelId ? `Conversation: #${name(known)}` : 'Conversation';
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel?.type === ChannelType.DM) {
      // Name the person: several DMs exist, and "direct message" alone does not say which.
      const dm = channel as {
        recipient?: { globalName?: string | null; username?: string } | null;
        recipientId?: string | null;
      };
      const who =
        dm.recipient?.globalName ||
        dm.recipient?.username ||
        (known && known !== channelId ? known : '') ||
        (dm.recipientId ? `user ${dm.recipientId}` : '');
      label = who
        ? `Conversation: direct message with ${name(who)}`
        : 'Conversation: direct message';
    } else if (channel?.type === ChannelType.GroupDM) label = 'Conversation: group direct message';
    else if (channel && 'name' in channel && channel.name)
      label = `${channel.isThread() ? 'Thread' : 'Channel'}: #${name(channel.name)}`;
  } catch (error) {
    store.event(row.session_id, row.run_id, 'notice_source_unavailable', {
      outboxId: row.id,
      channelId,
      code: (error as { code?: number }).code,
    });
  }
  return { ...row, content: `${row.content} ${label} (ID ${channelId}).` };
}

/** Centralize maintenance output without moving its source workspace or internal task.
 * Several source sessions can investigate one issue; its operator notice is delivered once.
 * Persist both destination and chunk receipts so retries never fall back into a research channel.
 */
async function sendGroupOperatorDelivery(
  client: Client,
  store: Store,
  row: Outbound,
  group: GroupRoute,
  channelId: string,
  plainDashes: boolean,
): Promise<string | undefined> {
  const delivery = store.transaction(() => {
    const issueKey = `group-operator-route:${group.issue}`;
    store.exec(
      'INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)',
      issueKey,
      JSON.stringify({ channelId }),
    );
    const target = JSON.parse(
      store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', issueKey)!.value,
    ).channelId as string;
    store.exec(
      'INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)',
      `discord-route:${row.id}`,
      JSON.stringify({ channelId: target, operatorGroup: true }),
    );
    const phase = row.dedupe_key?.match(/^group-(issue|resolved):([^:]+):.+:(\d+)$/);
    let canonical = row;
    if (row.origin === 'notice' && phase?.[2] === group.issue) {
      const key = `group-operator-notice:${group.issue}:${phase[1]}:${phase[3]}`;
      store.exec('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)', key, row.id);
      const id = store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', key)!.value;
      canonical = store.get<Outbound>('SELECT * FROM outbox WHERE id=?', id)!;
    }
    const issue = store.get<{ channels_json: string }>(
      'SELECT channels_json FROM group_issues WHERE id=?',
      group.issue,
    );
    const sources =
      canonical.origin === 'notice' && issue
        ? (JSON.parse(issue.channels_json) as string[]).map((id) => store.session(id).channel_id)
        : [group.channel];
    return {
      channelId: target,
      row: {
        ...canonical,
        content: `${canonical.content}\n\nGroup review ${group.issue}; source channels: ${[...new Set(sources)].map((id) => `<#${id}>`).join(', ')}.`,
      },
    };
  });
  const key = `${store.home}:${delivery.row.id}`;
  const running = groupNoticeFlights.get(key);
  if (running) return running;
  const send = async () => {
    const target = await client.channels.fetch(delivery.channelId);
    if (!target?.isSendable()) throw new Error('Group review operator channel is unavailable');
    return sendDelivery(store, delivery.row, (payload) => target.send(payload), plainDashes);
  };
  const flight = send();
  groupNoticeFlights.set(key, flight);
  try {
    return await flight;
  } finally {
    groupNoticeFlights.delete(key);
  }
}

export function accepts(
  config: Config,
  userId: string,
  guildId: string | null,
  channelId: string,
  parentId: string | null = null,
): boolean {
  if (guildId && config.discord.guildId && guildId !== config.discord.guildId) return false;
  return acceptsSender(config.discord, userId, !guildId, channelId, parentId);
}
export type DeliveryPayload = {
  content: string;
  files: Array<{ attachment: string | Buffer; name: string; waveform?: string; duration?: number }>;
  flags?: MessageFlags.IsVoiceMessage;
  nonce: string;
  enforceNonce: true;
  allowedMentions: { parse: never[] };
};
/** One payload per Discord message. Only the first carries the origin label and only the last
 * carries an explicitly attached file, so a caption still reads before what it describes.
 */
export function deliveryPayloads(
  row: Outbound,
  plainDashes = false,
  voice?: { durationS: number; waveform: string },
): DeliveryPayload[] {
  // Discord rejects text on a voice message, so it goes out alone, without the origin label.
  if (voice && row.file_path)
    return [
      {
        content: '',
        files: [
          {
            attachment: row.file_path,
            name: 'voice-message.ogg',
            waveform: voice.waveform,
            duration: voice.durationS,
          },
        ],
        flags: MessageFlags.IsVoiceMessage,
        nonce: createHash('sha256').update(row.id).digest('hex').slice(0, 24),
        enforceNonce: true,
        allowedMentions: { parse: [] },
      },
    ];
  const labels = {
    notice: 'Clawstrum notice',
    worker: 'Research subagent',
    provider: 'Provider notice',
  };
  const prefix = row.origin && row.origin !== 'agent' ? `-# ${labels[row.origin]}\n` : '';
  const parts = splitMessage(normalizeMessageText(row.content, plainDashes), 1900 - prefix.length);
  const attachment = row.file_path
    ? [
        {
          attachment: row.file_path,
          name: path.basename(row.file_path).replace(/^[0-9a-f-]{36}-/, ''),
        },
      ]
    : [];
  return parts.map((part, i) => ({
    content: (i ? '' : prefix) + part,
    files: i === parts.length - 1 ? attachment : [],
    nonce: createHash('sha256')
      .update(i ? `${row.id}#${i}` : row.id)
      .digest('hex')
      .slice(0, 24),
    enforceNonce: true as const,
    allowedMentions: { parse: [] as never[] },
  }));
}
/** Freeze chunk boundaries before delivery and retain each acknowledged message ID. A retry
 * resumes the first unacknowledged chunk even after restart or a splitter upgrade. Discord's
 * nonce still covers the finite window where a send succeeds but its acknowledgment is lost.
 */
export async function sendDelivery(
  store: Store,
  row: Outbound,
  send: (payload: DeliveryPayload) => Promise<{ id: string }>,
  plainDashes = false,
): Promise<string | undefined> {
  return sendChunks(
    store,
    `discord-delivery:${row.id}`,
    () => deliveryPayloads(row, plainDashes, store.outboxVoice(row.id)),
    send,
    (payload, error): DeliveryPayload | undefined => {
      if (!payload.flags || !permanentDeliveryError(error)) return undefined;
      // Discord refused the voice message (audio type, permission): post the clip once as a plain file.
      const { attachment, name } = payload.files[0]!;
      return {
        content: '',
        files: [{ attachment, name }],
        nonce: createHash('sha256').update(`${row.id}#file`).digest('hex').slice(0, 24),
        enforceNonce: true,
        allowedMentions: { parse: [] },
      };
    },
  );
}

function unavailableThread(error: unknown): boolean {
  const code = (error as { code?: number })?.code;
  return [10003, 10008, 50001, 50013, 50083].includes(code ?? 0);
}

/** Persist a real Discord destination before sending. Thread IDs equal their starter message
 * IDs, so a lost create response or a concurrent creator can be recovered without duplication.
 */
export async function sendDiscordDelivery(
  client: Client,
  store: Store,
  channelId: string,
  row: Outbound,
  plainDashes = false,
  noticeChannelId?: string,
): Promise<string | undefined> {
  // Retire unsent boilerplate from older builds too; never create a thread just for a receipt.
  if (row.origin === 'notice' && row.dedupe_key?.startsWith('receipt:')) return undefined;
  row = await describeNoticeSource(client, store, row);
  const notice = store.noticeThread(row.id);
  const groupValue =
    store.get<{ value: string }>(
      'SELECT value FROM metadata WHERE key=?',
      `group-output:${row.id}`,
    ) ??
    (row.dedupe_key
      ? store.get<{ value: string }>(
          'SELECT value FROM metadata WHERE key=?',
          `group-notice:${row.dedupe_key}`,
        )
      : undefined);
  const group: GroupRoute | undefined = groupValue ? JSON.parse(groupValue.value) : undefined;
  if (group && group.channel !== channelId)
    throw new Error('Group delivery route belongs to another conversation');
  const routeKey = `discord-route:${row.id}`;
  const saved = store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', routeKey);
  // Human replies have an explicit thread. Automatic notices and task replies do not.
  // Honor already-attempted routes, including across configuration changes and restarts.
  const prior = saved ? JSON.parse(saved.value) : undefined;
  const issueTarget = group
    ? store.get<{ value: string }>(
        'SELECT value FROM metadata WHERE key=?',
        `group-operator-route:${group.issue}`,
      )
    : undefined;
  const operatorChannel = saved
    ? prior.operatorGroup
      ? prior.channelId
      : undefined
    : issueTarget
      ? JSON.parse(issueTarget.value).channelId
      : noticeChannelId;
  if (group && !group.thread && operatorChannel)
    return sendGroupOperatorDelivery(client, store, row, group, operatorChannel, plainDashes);
  let destination: string | null = saved ? JSON.parse(saved.value).channelId : channelId;
  const remember = (id: string | null) => {
    destination = id;
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      routeKey,
      JSON.stringify({ channelId: id }),
    );
  };
  const fallback = (reason: string) => {
    remember(notice?.fallback === 'skip' ? null : channelId);
    store.event(row.session_id, row.run_id, 'notice_thread_unavailable', {
      outboxId: row.id,
      reason,
      destination,
    });
  };
  if ((notice || group) && !saved) {
    try {
      const parent = await client.channels.fetch(channelId);
      if (parent?.isThread()) {
        remember(channelId); // Discord has no nested threads.
        if (group)
          store.exec(
            'UPDATE group_review_routes SET thread_id=? WHERE issue_id=? AND channel_id=?',
            channelId,
            group.issue,
            channelId,
          );
      } else if (
        parent?.type === ChannelType.GuildText ||
        parent?.type === ChannelType.GuildAnnouncement
      ) {
        const groupId = group
          ? store.get<{ group_id: string }>(
              'SELECT group_id FROM group_issues WHERE id=?',
              group.issue,
            )?.group_id
          : undefined;
        const groupKey = groupId ? `group-thread:${groupId}:${channelId}` : undefined;
        const knownGroup = group
          ? store.get<{ thread_id: string | null }>(
              'SELECT thread_id FROM group_review_routes WHERE issue_id=? AND channel_id=?',
              group.issue,
              channelId,
            )?.thread_id
          : undefined;
        const cached = groupKey
          ? store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', groupKey)?.value
          : undefined;
        let anchor =
          group?.thread ??
          knownGroup ??
          (cached ? JSON.parse(cached) : undefined) ??
          notice?.messageId;
        const name = groupId ? `Clawstrum ${groupId} review`.slice(0, 100) : 'Clawstrum updates';
        const fetchThread = async () => {
          if (!anchor) {
            const active = await parent.threads.fetchActive();
            return [...active.threads.values()].find((thread) => thread.name === name) ?? null;
          }
          try {
            return await client.channels.fetch(anchor, { force: true });
          } catch (error) {
            if ((error as { code?: number }).code === RESTJSONErrorCodes.UnknownChannel)
              return null;
            throw error;
          }
        };
        const flightKey = `${channelId}:${anchor ?? groupKey}`;
        let thread = await fetchThread();
        // A deleted stand-alone review thread is not a starter message in the parent.
        if (!thread && group && (group.thread || knownGroup || cached)) {
          anchor = undefined;
          thread = await fetchThread();
        }
        if (!thread) {
          const running = groupThreadFlights.get(flightKey);
          if (running) thread = await client.channels.fetch(await running);
          else {
            const create = async () => {
              try {
                const created = await parent.threads.create({
                  ...(anchor ? { startMessage: anchor } : {}),
                  name,
                  autoArchiveDuration: 60,
                });
                return created.id;
              } catch (error) {
                // The POST may have succeeded before the connection failed; also handles a create race.
                const recovered = await fetchThread();
                if (!recovered) throw error;
                return recovered.id;
              }
            };
            const flight = create();
            groupThreadFlights.set(flightKey, flight);
            try {
              thread = await client.channels.fetch(await flight);
            } finally {
              groupThreadFlights.delete(flightKey);
            }
          }
        }
        if (!thread?.isThread() || thread.parentId !== channelId)
          throw new Error('Notice thread does not belong to the conversation');
        remember(thread.id);
        if (group) {
          store.exec(
            'UPDATE group_review_routes SET thread_id=? WHERE issue_id=? AND channel_id=?',
            thread.id,
            group.issue,
            channelId,
          );
          if (groupKey && !notice?.messageId)
            store.exec(
              'INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              groupKey,
              JSON.stringify(thread.id),
            );
        }
      } else fallback('This channel does not support message threads');
    } catch (error) {
      if (!unavailableThread(error)) throw error;
      fallback(`Discord error ${(error as { code: number }).code}`);
    }
  }
  const send = async () => {
    if (destination === null) return undefined;
    const channel = await client.channels.fetch(destination);
    if (!channel?.isSendable())
      throw new Error('Discord channel is unavailable or cannot receive messages');
    return sendDelivery(store, row, (payload) => channel.send(payload), plainDashes);
  };
  try {
    return await send();
  } catch (error) {
    // Never move a partially delivered notice to another channel, or retry ambiguous sends there.
    const progress = store.get<{ value: string }>(
      'SELECT value FROM metadata WHERE key=?',
      `discord-delivery:${row.id}`,
    );
    if (
      (!notice && !group) ||
      !unavailableThread(error) ||
      (destination === channelId && notice?.fallback !== 'skip') ||
      (progress && JSON.parse(progress.value).remoteIds.length)
    )
      throw error;
    fallback(`Discord error ${(error as { code: number }).code}`);
    return send();
  }
}
/** A command typed inside a code block or inline code runs without the backticks. */
export function unwrapCommand(text: string): string {
  const t = text.trim();
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n?```$/.exec(t);
  if (fenced) return fenced[1]!;
  const inline = /^`([^`\n]+)`$/.exec(t);
  if (inline) return inline[1]!;
  return t;
}
export interface DiscordOptions {
  /** Acceptance runners sharing a bot must not alter its application commands. */
  registerCommands?: boolean;
  /** Only the unattended acceptance runner supplies this; never read from user config/env.
   * A webhook is a real Discord sender, not an automated human account. Normal
   * instances reject bot/webhook messages by default. Owner/channel checks still apply.
   */
  testWebhook?: { id: string; channelId: string; guildId: string };
  /** Time limit for each Discord REST call made by message recovery and discovery. Default 30 s. */
  recoveryCallTimeoutMs?: number;
  /** With another chat platform running, the conversations whose outbox Discord delivers. */
  owns?: (channelId: string) => boolean;
  /** Prefix of the tmux socket names of `!live` sessions; only tests change it. */
  terminalSocketPrefix?: string;
}
export class Discord implements ChatPlatform {
  readonly platform = 'discord';
  readonly client = new Client({
    rest: { timeout: 10000, retries: 1 },
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessageTyping,
      GatewayIntentBits.DirectMessageTyping,
    ],
    partials: [Partials.Channel],
  });
  readonly delivery: Delivery;
  private lastTyping = 0;
  private typingBusy = false;
  private connected = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  /** Newest message-recovery pass (known conversations). Discovery never gates it. */
  private messagePass: Promise<void> | undefined;
  /** A newer pass makes older passes stop picking up further conversations. */
  private messageGeneration = 0;
  private discovering: Promise<void> | undefined;
  private lastRecovery = 0;
  private lastDiscovery = 0;
  /** Every recovery pass still running, so close() waits for all of them. */
  private readonly recoveryPasses = new Set<Promise<void>>();
  /** Per conversation: the recovery in flight. Two passes never read or move one cursor at once. */
  private readonly channelRecovery = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();
  /** Commands, the shared-channel name check, voice notes and queueing (src/chat.ts). */
  private readonly inbox: ChatInbox;
  /** Shells for discord.terminalChannelIds; see src/terminal.ts. */
  readonly terminal = new TerminalManager(
    () => this.config.discord.terminal,
    () => terminalShellEnv(process.env, daemonSecretNames(this.config, this.store.home)),
  );
  /** `!live` screens in terminal channels; see src/terminal-live.ts. */
  readonly live: LiveTerminals<Message['channel'], Message>;
  constructor(
    readonly config: Config,
    readonly store: Store,
    readonly engine: Engine,
    readonly options: DiscordOptions = {},
  ) {
    this.inbox = new ChatInbox(
      config,
      store,
      engine,
      () => ({
        ownerIds: config.discord.ownerIds,
        mentionOnlyWithBots: config.discord.mentionOnlyWithBots,
      }),
      (error) => this.report(error),
    );
    this.live = new LiveTerminals<Message['channel'], Message>(
      () => this.config.discord.terminal,
      () => terminalShellEnv(process.env, daemonSecretNames(this.config, this.store.home)),
      {
        post: async (channel, content) => {
          if (this.closing || !('send' in channel)) throw new Error('channel unavailable');
          return channel.send({ content, allowedMentions: { parse: [] } });
        },
        edit: async (message, content) => {
          if (this.closing) return;
          await message.edit({ content, allowedMentions: { parse: [] } });
        },
        remove: async (message) => {
          if (this.closing) return;
          await message.delete();
        },
        report: (error) => this.report(error),
      },
      options.terminalSocketPrefix,
    );
    const test = options.testWebhook;
    if (
      test &&
      (options.registerCommands !== false ||
        config.discord.allowAllSenders ||
        config.discord.respondToBots ||
        config.discord.allowDMs ||
        config.discord.guildId !== test.guildId ||
        config.discord.channelIds.length !== 1 ||
        config.discord.channelIds[0] !== test.channelId ||
        config.discord.ownerIds.length !== 1 ||
        config.discord.ownerIds[0] !== test.id)
    )
      throw new Error(
        'Automated Discord ingress requires an isolated guild/channel/owner configuration and disabled command registration',
      );
    engine.refreshAttachment = async (messageId, attachment) => {
      const input = store.get<{ session_id: string }>(
        'SELECT session_id FROM inbound WHERE id=?',
        messageId,
      );
      if (!input) return;
      const channel = await this.client.channels.fetch(store.session(input.session_id).channel_id);
      if (!channel?.isTextBased() || !('messages' in channel)) return;
      const message = await channel.messages.fetch(messageId);
      return [...message.attachments.values()].find(
        (a) => a.name === attachment.name && a.size === attachment.size,
      )?.url;
    };
    // After a reconnect, start a fresh message pass now, even if an older one is still waiting on
    // calls made while the connection was down. Discovery stays single-flight and starts after it.
    const recover = () => {
      if (!this.connected) return;
      const messages = this.recoverMessages(true);
      void messages.catch((e) => this.report(e));
      void this.discoveryAfter(messages).catch((e) => this.report(e));
    };
    this.client.on(Events.ShardReady, recover);
    this.client.on(Events.ShardResume, recover);
    this.delivery = new Delivery(
      store,
      (id, row) =>
        sendDiscordDelivery(
          this.client,
          store,
          id,
          row,
          this.config.discord.plainDashes,
          this.config.discord.noticeChannelId,
        ),
      options.owns,
    );
    this.client.on(Events.MessageCreate, (message) => {
      if (this.closing) return;
      this.track(this.onMessage(message));
    });
    this.client.on(Events.InteractionCreate, (i) => {
      if (this.closing) return;
      if (i.isChatInputCommand() && i.commandName === 'clawstrum') this.track(this.onCommand(i));
    });
    this.client.on(Events.TypingStart, (typing) => {
      if (this.closing) return;
      if (typing.user.bot) return;
      if (
        isTerminalChannel(
          config,
          typing.channel.id,
          'parentId' in typing.channel ? typing.channel.parentId : null,
        )
      )
        return;
      if (
        !accepts(
          config,
          typing.user.id,
          typing.guild?.id ?? null,
          typing.channel.id,
          'parentId' in typing.channel ? typing.channel.parentId : null,
        )
      )
        return;
      const session = store.ensureSession(
        groupReviewThread(store, typing.channel.id)?.channel ?? typing.channel.id,
      );
      engine.typingUntil.set(session.id, Date.now() + 12000);
    });
    this.client.on(Events.Error, (e) => this.report(e));
    this.client.on(Events.ShardError, (e, shardId) => {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'discord_shard_error',
          at: new Date().toISOString(),
          shardId,
          message: String(e),
        }),
      );
    });
  }
  private track(work: Promise<void>): Promise<void> {
    const tracked = work
      .catch((error) => this.report(error))
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
    return tracked;
  }
  private report(error: unknown): void {
    console.error(JSON.stringify({ level: 'error', event: 'discord', message: String(error) }));
  }
  /** An @-mention of this bot or its role, a reply that pings it, or its name as a word. */
  private addressesMe(message: Message, text: string = message.content): boolean {
    const me = this.client.user;
    if (!me) return true;
    if (message.mentions?.users?.has(me.id)) return true;
    const roles = message.guild?.members?.me?.roles?.cache;
    if (roles && message.mentions?.roles?.some((r) => roles.has(r.id))) return true;
    return namesAnyOf(text, [
      me.username,
      this.config.name,
      message.guild?.members?.me?.displayName,
    ]);
  }
  private isAllowed(user: string, guild: string | null, channel: TextBasedChannel): boolean {
    return accepts(
      this.config,
      user,
      guild,
      channel.id,
      'parentId' in channel ? channel.parentId : null,
    );
  }
  private async onMessage(message: Message, acknowledge = true): Promise<void> {
    if (message.author.id === this.client.user?.id) return;
    // A terminal channel is handled before anything else: no session, workspace, group record,
    // history record, inbound row or model ever sees its messages.
    if (
      isTerminalChannel(
        this.config,
        message.channelId,
        'parentId' in message.channel ? message.channel.parentId : null,
      )
    )
      return this.onTerminalMessage(message, acknowledge);
    const test = this.options.testWebhook;
    const automated =
      test &&
      message.webhookId === test.id &&
      message.author.id === test.id &&
      message.guildId === test.guildId &&
      (message.channelId === test.channelId ||
        ('parentId' in message.channel && message.channel.parentId === test.channelId));
    if (
      message.author.id === this.client.user?.id ||
      (message.author.bot && !automated && !this.config.discord.respondToBots) ||
      !this.isAllowed(message.author.id, message.guildId, message.channel)
    )
      return;
    // Read lazily, in the order the shared code needs them: a command never reads its attachments.
    return this.inbox.receive(
      {
        id: message.id,
        conversationId: message.channelId,
        get conversationName() {
          return 'name' in message.channel ? String(message.channel.name) : undefined;
        },
        get parentId() {
          return message.channel.isThread?.() ? message.channel.parentId : null;
        },
        authorId: message.author.id,
        authorName: message.author.displayName,
        fromBot: message.author.bot,
        automated: !!automated,
        content: message.content,
        get attachments(): Attachment[] {
          return [...message.attachments.values()].map((a) => ({
            name: a.name,
            url: a.url,
            size: a.size,
            contentType: a.contentType ?? undefined,
          }));
        },
        createdAt: message.createdTimestamp,
      },
      {
        addressesMe: (text) => this.addressesMe(message, text),
        acknowledge: async (running) => {
          await message.react(running ? '📨' : '👀');
        },
      },
      acknowledge,
    );
  }
  /** Run an owner's message in a terminal channel as a shell command and reply with the output. */
  private async onTerminalMessage(message: Message, live: boolean): Promise<void> {
    const discord = this.config.discord;
    if (message.author.bot || message.webhookId || !discord.ownerIds.includes(message.author.id))
      return;
    if (discord.guildId && message.guildId && message.guildId !== discord.guildId) return;
    // Messages replayed by recovery after downtime are never run: they may be hours old.
    if (!live) return;
    const text = message.content;
    if (!text.trim()) return;
    if (
      !this.store.exec(
        'INSERT OR IGNORE INTO command_receipts(message_id) VALUES(?)',
        `terminal:${message.id}`,
      ).changes
    )
      return;
    const channelId = message.channelId;
    // A thread's shell belongs to its listed parent channel (used to close it once unlisted).
    const parent = 'parentId' in message.channel ? message.channel.parentId : null;
    const scope = parent && discord.terminalChannelIds.includes(parent) ? parent : channelId;
    const control = terminalControl(text);
    const screen = liveCommand(text);
    // A short text reply (controls), or the full reply of a shell command.
    let content: string | undefined;
    let reply: TerminalReply | undefined;
    if (control === 'reset') {
      // !reset also ends a live session, attached or not.
      const killed = await this.live.kill(channelId);
      const fresh = await this.terminal.reset(channelId, scope);
      content = killed === NO_LIVE_SESSION ? fresh : `${killed} ${fresh}`;
    } else if (control === 'status') {
      const shown = await this.live.status(channelId);
      content = this.terminal.status(channelId) + (shown ? '\n' + shown : '');
    } else if (screen?.kind === 'live') {
      const command = unwrapCommand(screen.command);
      content = await this.live.start(
        channelId,
        message.channel,
        command,
        this.terminal.cwd(channelId),
        scope,
      );
      this.logTerminal('terminal_live_start', message, command);
    } else if (screen?.kind === 'attach') {
      content = await this.live.attach(channelId, message.channel, scope);
    } else if (this.live.attached(channelId)) {
      // While a live screen is attached, every other message is typed into the program.
      content = await this.live.input(channelId, liveInput(text));
    } else if (screen?.kind === 'kill') {
      content = await this.live.kill(channelId);
    } else if (screen?.kind === 'detach') {
      content = 'No live session is attached.';
    } else if (control === 'interrupt') {
      content = await this.terminal.interrupt(channelId);
    } else if (
      Object.prototype.hasOwnProperty.call(LIVE_KEYS, text.trim()) ||
      /^!type(?:\s|$)/.test(text.trim())
    ) {
      content = 'No live session is attached. Start one with !live <command>, or !attach.';
    } else {
      const command = unwrapCommand(text);
      const typing = setInterval(() => void this.terminalTyping(message), 8000);
      void this.terminalTyping(message);
      let result: TerminalReply;
      try {
        result = await this.terminal.run(channelId, command, `output-${message.id}.txt`, scope);
      } finally {
        clearInterval(typing);
      }
      this.logTerminal('terminal_command', message, command, result);
      reply = result;
    }
    if (!reply && content) reply = { content };
    if (reply) await this.sendTerminalReply(message, reply);
  }
  private logTerminal(
    event: string,
    message: Message,
    command: string,
    reply?: TerminalReply,
  ): void {
    console.log(
      JSON.stringify({
        level: 'info',
        event,
        at: new Date().toISOString(),
        channel: message.channelId,
        author: message.author.id,
        command: command.length > 200 ? command.slice(0, 200) + '...' : command,
        ...(reply
          ? { exitCode: reply.exitCode ?? null, durationMs: reply.durationMs ?? null }
          : {}),
      }),
    );
  }
  private async terminalTyping(message: Message): Promise<void> {
    try {
      if ('sendTyping' in message.channel) await message.channel.sendTyping();
    } catch {
      // Typing is a hint only.
    }
  }
  /** Sent straight through the Discord client, not the outbox, so command output is never stored
   * in SQLite. Retried a few times; command_receipts already keeps a message from running twice. */
  private async sendTerminalReply(message: Message, reply: TerminalReply): Promise<void> {
    if (this.closing || !('send' in message.channel)) return;
    const payload = {
      content: reply.content,
      allowedMentions: { parse: [] as never[] },
      reply: { messageReference: message.id, failIfNotExists: false },
      files: reply.file ? [{ attachment: reply.file.data, name: reply.file.name }] : [],
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await message.channel.send(payload);
        return;
      } catch (error) {
        if (attempt >= 2 || permanentDeliveryError(error) || this.closing) {
          this.report(error);
          return;
        }
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
  }
  private async onCommand(i: ChatInputCommandInteraction): Promise<void> {
    if (
      !i.channel ||
      i.user.bot ||
      !this.config.discord.ownerIds.includes(i.user.id) ||
      !this.isAllowed(i.user.id, i.guildId, i.channel)
    ) {
      await i.reply({
        content: 'This conversation is not configured for your account.',
        ephemeral: true,
      });
      return;
    }
    const session = this.store.ensureSession(
      groupReviewThread(this.store, i.channelId)?.channel ?? i.channelId,
    );
    await i.reply({
      content: runCommand(
        this.config,
        this.store,
        session.id,
        i.options.getString('action', true),
        (() => {
          const account = i.options.getString('account') ?? undefined;
          const model = i.options.getString('model') ?? undefined;
          return account && model && !/\s/.test(model)
            ? formatSwitchArgument(account, model)
            : account;
        })(),
      ),
      ephemeral: true,
    });
  }
  async connect(token: string): Promise<void> {
    let readyTimer: NodeJS.Timeout;
    let onReady: () => void;
    let onError: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      readyTimer = setTimeout(() => reject(new Error('Discord login timed out')), 45000);
      onReady = resolve;
      onError = reject;
      this.client.once(Events.ClientReady, onReady);
      this.client.once(Events.Error, onError);
    });
    try {
      // Observe both promises immediately, including a ready timeout while login hangs.
      await Promise.all([ready, Promise.resolve().then(() => this.client.login(token))]);
    } finally {
      clearTimeout(readyTimer!);
      this.client.off(Events.ClientReady, onReady!);
      this.client.off(Events.Error, onError!);
    }
    const command = new SlashCommandBuilder()
      .setName('clawstrum')
      .setDescription('Control this Clawstrum conversation')
      .addStringOption((o) =>
        o
          .setName('action')
          .setDescription('Action')
          .setRequired(true)
          .addChoices(
            ...['status', 'accounts', 'tasks', 'switch', 'stop', 'reset', 'resume'].map((name) => ({
              name,
              value: name,
            })),
          ),
      )
      .addStringOption((o) => o.setName('account').setDescription('Account id for switch'))
      .addStringOption((o) =>
        o.setName('model').setDescription('Model for switch, or "default" for the account\'s own'),
      );
    if (this.options.registerCommands !== false) {
      if (this.config.discord.guildId)
        await this.client.application!.commands.create(
          command.toJSON(),
          this.config.discord.guildId,
        );
      else await this.client.application!.commands.create(command.toJSON());
    }
    this.connected = true;
    // Startup waits for missed messages only; thread discovery is housekeeping and follows them.
    await this.backfill(false);
  }
  /** Recover missed messages, then run discovery. Resolves when both passes have ended, or, with
   * waitForDiscovery false, when the message pass has ended (discovery then runs on its own). */
  backfill(waitForDiscovery = true): Promise<void> {
    if (this.closing) return Promise.resolve();
    const messages = this.recoverMessages();
    const discovery = this.discoveryAfter(messages);
    if (!waitForDiscovery) {
      void discovery.catch((e) => this.report(e));
      return messages;
    }
    return Promise.all([messages, discovery]).then(() => undefined);
  }
  /** Discovery starts once this message pass has ended (each of its calls is time-limited), so
   * known conversations are read first. Message passes never wait for discovery. */
  private discoveryAfter(messages: Promise<void>): Promise<void> {
    const start = () => this.recoverDiscovery();
    return messages.then(start, start);
  }
  private get callTimeoutMs(): number {
    return this.options.recoveryCallTimeoutMs ?? 30000;
  }
  private bounded<T>(work: Promise<T>, what: string): Promise<T> {
    return withRecoveryTimeout(work, this.callTimeoutMs, what);
  }
  private trackPass(pass: Promise<void>): Promise<void> {
    this.recoveryPasses.add(pass);
    void pass.then(
      () => this.recoveryPasses.delete(pass),
      () => this.recoveryPasses.delete(pass),
    );
    return pass;
  }
  /** Message recovery for every known conversation. Single-flight, except `fresh`: a reconnect
   * starts a new pass at once and the older pass stops taking further conversations. */
  recoverMessages(fresh = false): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.messagePass && !fresh) return this.messagePass;
    const generation = ++this.messageGeneration;
    this.lastRecovery = Date.now();
    const pass = this.trackPass(
      this.runMessagePass(generation).finally(() => {
        if (this.messagePass === pass) this.messagePass = undefined;
      }),
    );
    this.messagePass = pass;
    return pass;
  }
  /** Thread, channel and DM discovery. Single-flight, and never awaited by message recovery. */
  recoverDiscovery(): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.discovering) return this.discovering;
    this.lastDiscovery = Date.now();
    const pass = this.trackPass(
      this.runDiscovery().finally(() => {
        if (this.discovering === pass) this.discovering = undefined;
      }),
    );
    this.discovering = pass;
    return pass;
  }
  private recoverySessions() {
    return this.store.all<{ id: string; channel_id: string; created_at: number }>(
      `SELECT id,channel_id,created_at FROM sessions UNION SELECT s.id,r.thread_id,min(i.created_at) FROM group_review_routes r JOIN sessions s ON s.channel_id=r.channel_id JOIN group_issues i ON i.id=r.issue_id WHERE r.thread_id IS NOT NULL AND r.thread_id<>r.channel_id GROUP BY r.thread_id`,
    );
  }
  private async runMessagePass(generation: number): Promise<void> {
    const known = this.recoverySessions();
    const log = recoveryLog(this.store, 'discord-recovery', { generation });
    log.begin('messages', known.length);
    await recoverTogether(known, async (session) => {
      // A newer pass (after a reconnect) covers the rest; do not queue behind it.
      if (generation !== this.messageGeneration) return;
      const error = await this.recoverChannel(session);
      if (error) log.timeout(session.channel_id, error);
    });
    log.end('messages');
    if (this.closing) return;
    log.finish(known.length);
  }
  private async runDiscovery(): Promise<void> {
    const known = this.recoverySessions();
    const log = recoveryLog(this.store, 'discovery-recovery', {});
    log.begin('discovery', this.config.discord.channelIds.length);
    // Include configured channels and their discoverable active/recent archived threads,
    // even when a conversation has never received a live gateway event.
    const terminals = this.config.discord.terminalChannelIds;
    const conversations = this.config.discord.channelIds.filter((id) => !terminals.includes(id));
    await recoverTogether(conversations, async (id) => {
      if (this.closing) return;
      try {
        const channel = await this.bounded(this.client.channels.fetch(id), `channels.fetch ${id}`);
        if (!channel) return;
        if (channel.isTextBased())
          recordGroupChannel(
            this.store,
            this.store.ensureSession(id),
            'name' in channel ? String(channel.name) : id,
            channel.isThread?.() ? channel.parentId : null,
          );
        if ('threads' in channel) {
          const active = await this.bounded(
            channel.threads.fetchActive(),
            `threads.fetchActive ${id}`,
          );
          for (const thread of active.threads.values())
            if (!groupReviewThread(this.store, thread.id))
              recordGroupChannel(
                this.store,
                this.store.ensureSession(thread.id),
                thread.name,
                thread.parentId,
              );
          const archived = await this.bounded(
            channel.threads.fetchArchived({ limit: 100 }),
            `threads.fetchArchived ${id}`,
          );
          for (const thread of archived.threads.values())
            if (!groupReviewThread(this.store, thread.id))
              recordGroupChannel(
                this.store,
                this.store.ensureSession(thread.id),
                thread.name,
                thread.parentId,
              );
        }
      } catch (error) {
        log.timeout(id, error);
        this.report(error);
      }
    });
    log.end('discovery');
    if (this.config.discord.allowDMs) {
      log.begin('dms', this.config.discord.ownerIds.length);
      await recoverTogether(this.config.discord.ownerIds, async (owner) => {
        if (this.closing) return;
        try {
          this.store.ensureSession(
            (await this.bounded(this.client.users.createDM(owner), `createDM ${owner}`)).id,
          );
        } catch (error) {
          log.timeout(owner, error);
          this.report(error);
        }
      });
      log.end('dms');
    }
    if (this.closing) return;
    const seen = new Set(known.map((session) => session.channel_id));
    const fresh = this.recoverySessions().filter((session) => !seen.has(session.channel_id));
    log.begin('new-messages', fresh.length);
    await recoverTogether(fresh, async (session) => {
      const error = await this.recoverChannel(session);
      if (error) log.timeout(session.channel_id, error);
    });
    log.end('new-messages');
    log.finish(known.length + fresh.length);
  }
  /** Recover one conversation. Calls for the same conversation run one after another, so a
   * cursor is never read or moved by two passes at once. Returns the error that stopped it. */
  private recoverChannel(session: {
    id: string;
    channel_id: string;
    created_at: number;
  }): Promise<unknown> {
    const previous = this.channelRecovery.get(session.channel_id);
    let failure: unknown;
    const run = (previous ?? Promise.resolve())
      .then(async () => {
        failure = await this.recoverChannelNow(session);
      })
      .finally(() => {
        if (this.channelRecovery.get(session.channel_id) === run)
          this.channelRecovery.delete(session.channel_id);
      });
    this.channelRecovery.set(session.channel_id, run);
    return run.then(() => failure);
  }
  private async recoverChannelNow(session: {
    id: string;
    channel_id: string;
    created_at: number;
  }): Promise<unknown> {
    if (this.closing) return;
    // Pin a newly registered conversation to its own lookback, even if no messages exist yet.
    // Existing cursors survive arbitrarily long downtime; a new channel never inherits an old global cutoff.
    this.store.exec(
      'INSERT OR IGNORE INTO discord_cursors(channel_id,message_id) VALUES(?,?)',
      session.channel_id,
      String(
        (BigInt(
          Math.max(
            1420070400000,
            session.created_at - this.config.discord.newConversationLookbackMs,
          ),
        ) -
          1420070400000n) <<
          22n,
      ),
    );
    const cursor = this.store.get<{ message_id: string }>(
      'SELECT message_id FROM discord_cursors WHERE channel_id=?',
      session.channel_id,
    )!.message_id;
    try {
      const channel = await this.bounded(
        this.client.channels.fetch(session.channel_id),
        `channels.fetch ${session.channel_id}`,
      );
      if (!channel?.isTextBased() || !('messages' in channel)) return;
      const newer: Message[] = [];
      let before: string | undefined;
      let reached = false;
      for (let page = 0; page < 10; page++) {
        if (this.closing) return;
        // A timeout here skips this conversation for this pass; its cursor stays where it was.
        const batch = await this.bounded(
          channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }),
          `messages.fetch ${session.channel_id}`,
        );
        if (!batch.size) {
          reached = true;
          break;
        }
        const sorted = [...batch.values()].sort((a, b) =>
          a.id === b.id ? 0 : BigInt(a.id) < BigInt(b.id) ? -1 : 1,
        );
        for (const message of sorted) {
          if (BigInt(message.id) <= BigInt(cursor)) reached = true;
          else newer.push(message);
        }
        if (reached || batch.size < 100) {
          reached = true;
          break;
        }
        before = sorted[0]!.id;
      }
      for (const message of newer.sort((a, b) => a.createdTimestamp - b.createdTimestamp))
        await this.onMessage(message, false);
      if (newer.length) {
        const latest = newer.reduce((a, b) => (BigInt(a.id) > BigInt(b.id) ? a : b)).id;
        this.store.exec(
          'INSERT INTO discord_cursors(channel_id,message_id) VALUES(?,?) ON CONFLICT(channel_id) DO UPDATE SET message_id=excluded.message_id',
          session.channel_id,
          latest,
        );
      }
      if (!reached)
        this.store.outbox(
          session.id,
          'More than 1,000 Discord messages arrived during downtime. Clawstrum recovered the latest 1,000; earlier missed requests may need to be sent again.',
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
    if (this.connected && !this.messagePass && Date.now() - this.lastRecovery > 60000)
      void this.recoverMessages().catch((e) => this.report(e));
    if (this.connected && !this.discovering && Date.now() - this.lastDiscovery > 60000)
      void this.recoverDiscovery().catch((e) => this.report(e));
    await this.delivery.tick();
    this.terminal.prune(this.config.discord.terminalChannelIds);
    this.live.prune(this.config.discord.terminalChannelIds);
    if (this.typingBusy || Date.now() - this.lastTyping < 8000) return;
    this.typingBusy = true;
    this.lastTyping = Date.now();
    try {
      await Promise.allSettled(
        [...this.engine.active.keys()].map(async (id) => {
          const channel = await this.client.channels.fetch(this.store.session(id).channel_id);
          if (channel?.isTextBased() && 'sendTyping' in channel) await channel.sendTyping();
        }),
      );
    } finally {
      this.typingBusy = false;
    }
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.connected = false;
    // destroy() is asynchronous. Wait for it and already accepted handlers before
    // the caller closes SQLite, and never race multiple destroy calls.
    this.closePromise = Promise.allSettled([
      // Kills every terminal shell; a running command is stopped and its reply is not sent.
      this.terminal.closeAll(),
      // Stops screen updates; tmux sessions are left to the service manager (see terminal-live.ts).
      this.live.closeAll(),
      Promise.resolve().then(() => this.client.destroy()),
      ...this.pending,
      ...this.recoveryPasses,
    ]).then((results) => {
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (errors.length) throw new AggregateError(errors, 'Discord cleanup failed');
    });
    return this.closePromise;
  }
}
