# Setup

You need Linux or macOS and Node.js 22.13 or newer. Live database snapshots and the nightly self-review need 22.16. CI runs on Linux and macOS with Node 22 and 24. Windows isn't tested.

## Guided setup

Open Claude Code, Codex or Antigravity CLI (Gemini) in the repository folder. In Claude Code, type `/setup`. In the others, say "help me install Clawstrum". The agent follows [.claude/skills/setup/SKILL.md](../.claude/skills/setup/SKILL.md): one question at a time, each step checked before the next.

By default you put the bot token into the private `.env` file yourself, from a second terminal. You can paste it in the chat instead. The agent then saves it to `.env` without repeating it, but the token stays in the chat's records with the model provider, so the file is safer. The agent never reads `.env`. It only checks that the token line is there.

## Terminal wizard

```sh
git clone https://github.com/clawstrum/clawstrum.git
cd clawstrum
npm ci
npm run build
npm link
clawstrum setup
```

`npm link` puts `clawstrum` on your PATH, running this folder, so the agent can later change its own code here ([customizing](customize.md)). Keep the folder in place. `npm ci` must install optional packages, because they hold the Claude and Codex programs. Antigravity CLI (`agy`) for Gemini is installed separately. See [subscriptions](subscriptions.md#gemini).

`clawstrum setup` checks Node, SQLite and the optional `pdftotext` and `sbatch`, then asks for the agent name and provider. Step 4 asks whether the agent lives in Discord (the default) or Slack; the [Slack app](#slack-app) section below covers Slack. For Discord it takes you through the Discord application and invite link, the bot token and your Discord IDs, signs you in and runs `doctor`. Run it again to resume. If you give a channel, it becomes the main channel and gets the nightly self-review. With a saved token, the last step asks Discord whether the token works and the bot can see your server and channel. Without `sbatch`, a new `config.json` gets `research.slurm.enabled: false`.

To change the name, provider or Discord IDs later, run `clawstrum setup --reconfigure`. Each question shows the current value in brackets, and Enter keeps it.

A coding agent guiding an install uses options that ask nothing:

- `clawstrum setup --status` prints JSON: what is configured, what Discord reports for the saved token (never the token itself), and `next`, one of `save-token`, `message-content-intent`, `invite-bot`, `main-channel`, `login` or `start`, with a `hint`.
- `clawstrum setup --main-channel NAME` finds or creates the text channel NAME (the bot needs Manage Channels to create it) and makes it the first entry of `discord.channelIds`. NAME is lowercased and spaces become `-`, as in Discord. `--guild ID` picks the server when the bot is in several. It schedules the nightly self-review there, unless `review.channelId` names another channel, and adds short notes on both to that channel's `AGENTS.md`. Without `config.json` it creates one, with the owner from `--owner`, else the server owner. Pass `--provider` unless setup saved one. With an existing `config.json`, a different `--owner`, `--provider` or `--name` is an error. A running agent reads the change after `clawstrum restart request`.
- `clawstrum setup --add-channel NAME` does the same for a project channel. The running daemon picks it up within seconds.

`clawstrum setup --help` and the [CLI reference](cli.md#setup-and-running) list every option.

## Manual setup

### Discord bot

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications).
2. On the Bot page, under Privileged Gateway Intents, turn on Message Content Intent. Without it `clawstrum start` fails with "disallowed intents".
3. Install the bot in your server with the `bot` and `applications.commands` scopes. In the channels you use, give it View Channels, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History, Attach Files, Send Voice Messages and Add Reactions. Add Manage Channels so the agent can create its main channel and project channels. The Application ID on General Information is the OAuth2 Client ID, not the Public Key.
4. Turn on Developer Mode (User Settings > Advanced > Developer Mode). Copy your user ID (right-click your name, or long-press on a phone), the server ID and the channel ID.
5. Run `clawstrum init`, or the form below, then put the bot token in the generated `.env`. Reset Token on the Bot page shows a new token and stops any bot still using the old one.

```sh
clawstrum init --provider codex \
  --owner 123456789012345678 \
  --guild 345678901234567890 \
  --channel 234567890123456789
```

Clawstrum connects to Discord's gateway and needs no public webhook endpoint. Discord's API calls a server a guild. Leave out server and channel to use direct messages only. The bot still has to be in a server you're in. `init` keeps an existing `AGENTS.md` and `.env`.

### Slack app

Clawstrum connects to Slack in Socket Mode, so it needs no public URL either. It needs two tokens: a bot token (`xoxb-`) and an app-level token (`xapp-`).

1. Open [api.slack.com/apps](https://api.slack.com/apps), click Create New App, choose From a manifest, pick your workspace and paste the manifest below. Change both names if you like.
2. Under Basic Information, App-Level Tokens, generate a token with the `connections:write` scope. This is the `xapp-` token.
3. Under Install App, install the app to your workspace and copy the Bot User OAuth Token. This is the `xoxb-` token.
4. In each channel the agent should use, type `/invite @NAME`. A bot reads only channels it is a member of.
5. Copy your member ID (your profile, the three dots, Copy member ID) and the channel ID (click the channel name; the ID starting with `C` is at the bottom).
6. Run `clawstrum setup` and answer `slack` in step 4, or use `clawstrum init --platform slack --owner U... --channel C...` and put both tokens in the generated `.env` as `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`.

```yaml
display_information:
  name: Clawstrum
features:
  bot_user:
    display_name: Clawstrum
    always_online: true
  slash_commands:
    - command: /clawstrum
      description: Control this Clawstrum conversation
      usage_hint: status | accounts | tasks | switch ACCOUNT [MODEL] | stop | reset | resume
oauth_config:
  scopes:
    bot:
      - chat:write
      - channels:history
      - groups:history
      - im:history
      - channels:read
      - groups:read
      - users:read
      - files:read
      - files:write
      - reactions:write
      - commands
settings:
  event_subscriptions:
    bot_events:
      - message.channels
      - message.groups
      - message.im
  socket_mode_enabled: true
```

The required scopes are `chat:write`, `channels:history`, `groups:history`, `im:history`, `channels:read`, `groups:read`, `users:read`, `files:read` and `files:write`, with the events `message.channels`, `message.groups` and `message.im`. `reactions:write` lets the agent mark a message as seen (👀, or 📨 when it steers a running turn); without it that mark is skipped. `commands` and the slash command are optional: `!clawstrum status` typed as a message works without them.

What carries over from Discord: missed messages are recovered after a restart from a saved position per conversation, a thread is its own conversation that reads its channel's workspace, a message sent during a running turn steers it, files and voice notes are downloaded (voice notes are transcribed when voice is on), spoken replies are uploaded as audio files, and in a channel shared with another bot only messages that name this one start a turn. Slack has no typing indicator for bots, and the [dashboard](configuration.md#discord) forum is Discord only. Slack advises against messages over 4,000 characters, so long replies are split at 3,500.

### Provider sign-in and start

```sh
clawstrum account login main
clawstrum doctor
clawstrum smoke main
clawstrum start
```

- On a machine without a browser, Codex signs in with `clawstrum account login main --device`.
- For Gemini, `account login` runs `agy acp --login`. Open the link it prints in any browser and paste the code back.
- `doctor` doesn't test the bot token against Discord or call a model. `smoke` is the model test.

At its first start the agent writes first in the main channel. It does this once, and not if the channel already has a conversation.

Changes to `accounts`, `discord.channelIds` and `discord.terminalChannelIds` apply to the running daemon within seconds. Other `config.json` changes need a restart. See the [configuration reference](configuration.md) and the example [templates/config.example.json](../templates/config.example.json).

### Running as a service

On Linux with systemd, install the unit from `clawstrum service`. On macOS or a cluster login node, run the daemon in tmux under a restart loop. The guided setup writes that loop for you. See [operations](operations.md#running-as-a-service).

## Senders and channels

By default the agent answers only owners, in configured channels, their threads and DMs. On Slack the same rules use the `slack` section: `slack.ownerIds` are member IDs and `slack.channelIds` channel IDs. Each thread is its own conversation. Bots, including itself, are ignored. `discord.allowAllSenders: true` admits anyone there (set `discord.allowDMs: false` to keep them out of DMs), and `discord.respondToBots: true` admits other bots. Controls stay owner-only. Add owners and channels as arrays in `config.json`. `!clawstrum status` works before the slash command has spread through Discord.

With Read Message History, Clawstrum catches up on missed messages at startup, on reconnect and in periodic sweeps, at most 1,000 per channel per sweep. A new conversation reads back 24 hours.

## Terminal channels

A channel listed in `discord.terminalChannelIds` works as a shell instead of a conversation. A message there from someone in `discord.ownerIds` runs as a command in a bash process on the Clawstrum host, as the daemon's user, and the reply is the command's output. Messages from anyone else, and from bots, are ignored without a reply. Nothing in a terminal channel reaches a model: it gets no session, workspace, AGENTS.md, inbound row, history record or outbox row, and the output is sent straight through the Discord client. Each command writes one local log line (channel, author, the first 200 characters of the command, exit code and duration); the output is not logged.

```json
"discord": {
  "ownerIds": ["123456789012345678"],
  "channelIds": ["234567890123456789"],
  "terminalChannelIds": ["456789012345678901"],
  "terminal": { "commandTimeoutMs": 600000 }
}
```

List a terminal channel only in `terminalChannelIds`, not also in `channelIds`. If a channel is in both lists it works as a terminal, and the daemon logs a `config_warning` at start. `terminalChannelIds` is reloaded from `config.json` without a restart, like `channelIds`. The other `discord.terminal` settings need a restart: `commandTimeoutMs` (default 600000, 10 minutes), `maxOutputChars` (longest inline reply, default 1900, at most 2000), `shell` (default `/bin/bash`), `cwd` (start directory, default the daemon user's home), and for live screens `liveIntervalMs` (default 3000), `liveColumns` (default 80) and `liveRows` (default 22).

Each terminal channel, and each thread under one, has one persistent shell, so `cd` and `export` carry over between messages. Commands run one at a time; later ones wait their turn. A command wrapped in a code block or inline code runs without the backticks. The reply is the output (stdout and stderr together, colour codes removed) in a code block, with the exit code when it is not 0. Output longer than `maxOutputChars` is sent in part inline and in full as a `.txt` attachment. Three messages are controls, matched on the exact text: `^C` sends SIGINT to the running command, `!reset` (or `!exit`) kills the shell and anything running in it and starts a fresh one in the start directory, and `!status` shows the shell's process id, its directory, the running command and how long it has run. A command that passes the time limit gets SIGINT, then SIGKILL; if it still has not stopped (a loop run by bash itself), the shell is replaced by a fresh one and the reply says so.

Interactive and full-screen programs (Claude Code, `vim`, `top`, a Python prompt) run with `!live <command>`. The command starts in tmux, with the shell's current directory and the same filtered environment as the shell, on a screen of `liveColumns` by `liveRows` characters (80 by 22 fits one Discord message). Clawstrum posts one message with the screen as plain text in a code block and edits it every `liveIntervalMs` when the screen has changed, waiting longer when Discord rate-limits the edits. While the live screen is attached, every message is typed into the program and followed by Enter. Key messages: `!enter`, `!up`, `!down`, `!left`, `!right`, `!tab`, `!esc`, `!bs` (backspace), `^C`, `^D`, and `!type <text>` types without Enter. After typed input the screen moves to a new message at the bottom and the old one is deleted. `!detach` stops showing the screen and returns the channel to normal commands while the program keeps running; `!attach` shows it again; `!kill` ends it, and `!reset` also ends it. When the program exits, its final screen is posted with the exit code and the channel returns to normal commands. `!status` also shows the live session and the command to open it from a shell on the host (`tmux -L clawstrum-term-<channel id> attach -t live`). Each channel's live session has its own tmux server, started without a tmux config file. When the daemon runs as a systemd user service, the tmux server starts in its own scope (`systemd-run --user --scope`, unit `clawstrum-term-<channel id>-<random>.scope`), outside the service, so a daemon restart leaves the program running; after the restart `!attach` shows it again and `!kill` ends it. Set `CLAWSTRUM_LIVE_SCOPE=0` in the daemon's environment to start tmux directly. Without a systemd user service (macOS, a daemon started from a shell) tmux starts directly and may end with the daemon. Live screens need `tmux` on the daemon's `PATH`.

Limits: normal commands have no terminal emulator, so full-screen programs and anything that waits for typed input need `!live`; normal commands read from `/dev/null`. A live screen has no colours, no cursor mark and no mouse, shows at most `liveRows` rows (rows are dropped from the top if a screen does not fit in 2000 characters), and updates every few seconds, not on every keystroke. Opening the tmux session from a larger terminal on the host resizes the screen for both. Output from a background job (`cmd &`) after its command has returned is not shown. Messages sent while Clawstrum is offline are not run when it comes back. A daemon restart kills every shell and any running command (live sessions are the exception, see above). The shell does not get the daemon's tokens or keys: it starts with the daemon's environment minus the bot token, every `...Env` variable named in the config, every name in the state directory's `.env`, provider and GitHub keys, and any name containing TOKEN, SECRET, PASSWORD, API_KEY or PRIVATE_KEY; to use one, export it yourself. The shell does not read `.bashrc`; run `source ~/.bashrc` once if you want it. Everything typed and printed is stored by Discord, so do not print secrets there. On a shared login node, run heavy work through the scheduler, not in the terminal channel.

## Notices

Clawstrum sends no automatic "Received" message. It adds a reaction, and the agent's first reply, if the model follows its instructions, says what it will do next.

Waiting and retry notices and conversation quota warnings go into a thread on your latest message, named "Clawstrum updates" when Clawstrum creates it, which archives after an hour idle. In DMs, or without a thread, they go to the conversation. Answers, command replies and final failures always go to the conversation. Slurm watcher errors and subagents with no eligible account wake the agent instead. With `discord.noticeChannelId` set, quota warnings, account and model switches and [group-review issues](groups.md#issues) go there.

## Research tools and upgrades

Research tools, consolidation and Slurm helpers are on by default. To add a literature-service contact or turn Slurm back on, see [research](research.md#setup).

An existing install older than schema 4 needs the [offline memory migration](memory-lifecycle.md#upgrading-an-older-install) before the new daemon starts.
