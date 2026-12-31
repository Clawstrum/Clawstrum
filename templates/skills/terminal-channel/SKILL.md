---
name: terminal-channel
description: Discord terminal channels. A channel listed in discord.terminalChannelIds runs each owner message as a shell command and replies with the output; no agent or model sees it. How to register, remove or explain one.
triggers: terminal channel, register a terminal, make this channel a terminal, use a channel as a shell, run commands from Discord, terminalChannelIds, no agent reply in a channel, !reset, ^C, !live, live screen, run claude code or vim from Discord
not_for: Running a command yourself for the user (use your own shell), or adding a normal project channel (that is discord.channelIds, `clawstrum setup --add-channel`).
examples: register this channel as a terminal | make #shell a terminal channel | why does the bot not answer in #terminal | stop using #shell as a terminal
---

# Discord terminal channels

Code: `src/terminal.ts`, `src/terminal-live.ts` (`!live`), `onTerminalMessage` in `src/discord.ts`, and `discord.terminalChannelIds` and `discord.terminal` in `src/config.ts`. Full description: the Terminal channels section of `docs/setup.md`.

## What it is

A message in a terminal channel never reaches you or any model. Clawstrum runs it as a command in one bash shell kept open for that channel, on the host where the daemon runs, as the daemon's user. The reply is the output (stdout and stderr together) in a code block, with the exit code when it is not 0. Output longer than `discord.terminal.maxOutputChars` (default 1900) is sent in part inline and in full as a `.txt` file. A terminal channel has no session, workspace, AGENTS.md, memory or history, so you cannot read what was typed there.

- Who: only user IDs in `discord.ownerIds`. `discord.allowAllSenders` does not apply. Everyone else, bots and webhooks are ignored with no reply.
- One shell per channel (and one per thread under it), so `cd` and `export` carry over to the next message. Commands run one at a time; later ones wait.
- A command inside a code block or inline code runs without the backticks.
- `^C`: stop the running command (SIGINT, then SIGKILL after 3 seconds).
- `!reset` or `!exit`: kill the shell and anything running in it, drop waiting commands, start a fresh shell in the start directory.
- `!status`: the shell's process id, its directory, the running command and how long it has run, and how many commands wait.
- Time limit per command: `discord.terminal.commandTimeoutMs`, default 600000 (10 minutes). After it the command gets SIGINT, then SIGKILL, and if it still runs the shell is replaced by a fresh one.
- Start directory: `discord.terminal.cwd`, default the daemon user's home. Shell: `discord.terminal.shell`, default `/bin/bash`.
- Messages sent while Clawstrum was offline are not run when it comes back.

### Live screen (`!live`)

For interactive and full-screen programs (Claude Code, `vim`, `top`, a Python prompt).

- `!live <command>` starts the command in tmux, in the shell's current directory, with the same environment as the shell (no daemon keys). The screen is `discord.terminal.liveColumns` by `liveRows` characters, default 80 by 22, which fits one Discord message.
- Clawstrum posts one message with the screen as plain text in a code block, and edits it every `discord.terminal.liveIntervalMs` (default 3000 ms) when the screen changed. It waits longer when Discord rate-limits the edits.
- While the screen is attached, every message is typed into the program, then Enter. Key messages: `!enter`, `!up`, `!down`, `!left`, `!right`, `!tab`, `!esc`, `!bs` (backspace), `^C`, `^D`. `!type <text>` types without Enter.
- After typed input, the screen moves to a new message at the bottom and the old message is deleted.
- `!detach`: stop showing the screen; the program keeps running and messages run as normal commands again. `!attach`: show it again. `!kill`: end the program. `!reset` also ends it.
- When the program exits, its last screen is posted with the exit code, and messages run as normal commands again.
- `!status` also shows the live session, and the command to open it from a shell on the host: `tmux -L clawstrum-term-<channel id> attach -t live`.

## Register a terminal channel

"Register this channel as a terminal" (or "make X a terminal channel") means: add the channel's ID to `discord.terminalChannelIds` in `config.json` in the Clawstrum state directory (`$CLAWSTRUM_HOME`, default `~/.clawstrum`). It does not mean `discord.channelIds`: that list sends messages to you, the agent, which is the opposite of what the person wants.

1. Get the channel ID (the person's link `https://discord.com/channels/SERVER/CHANNEL` ends with it). Confirm the person asking is an owner.
2. Copy `config.json` to a dated backup next to it.
3. Add the ID as a string to `discord.terminalChannelIds` (create the list if it is missing). Write the new JSON to a temporary file and `mv` it over `config.json`, so the daemon never reads half a file.
4. Check it:
   - `clawstrum doctor` loads `config.json` first and stops with the error if the file is invalid.
   - The ID must not also be in `discord.channelIds`, `discord.noticeChannelId` or `discord.dashboard.channelId`. These are the cases `configWarnings` in `src/config.ts` flags; the daemon logs them as `config_warning` only at start, not on reload, so check them yourself now. If the ID is in `discord.channelIds`, remove it from there.
5. No restart: the daemon reloads `discord.terminalChannelIds` from `config.json` within about 5 seconds. The other `discord.terminal` settings need a restart.
6. Ask the person to type `pwd` in the channel. A path should come back. If nothing comes back, check that the bot can see and post in that channel and that the person's ID is in `discord.ownerIds`.

To stop a channel being a terminal, remove its ID the same way. The daemon closes its shell once no command is running there.

## Limits to tell the person

- It runs on the daemon's host. On a shared machine such as a cluster login node, no long or multi-core work there; submit it to the scheduler.
- Normal commands have no terminal emulator: full-screen programs and commands that wait for typed input need `!live`. Normal commands read from `/dev/null`.
- A live screen is plain text: no colours, no cursor mark, no mouse. It updates every few seconds, not on each key. If a screen does not fit in 2000 characters, rows are dropped from the top and the footer says how many. Opening the tmux session from a bigger terminal on the host resizes the screen.
- A live session survives a daemon restart when the daemon runs as a systemd user service: tmux starts in its own scope (`systemd-run --user --scope`), outside the service. After the restart, `!attach` shows it again and `!kill` ends it. Without systemd (macOS, a daemon started from a shell) tmux starts directly and may end with the daemon. The normal shell still dies on every restart.
- `!live` needs `tmux` on the daemon's `PATH`.
- Output from a background job (`cmd &`) after its command has returned is not shown.
- Discord stores everything typed and shown. Do not print secret files or keys there.
- A daemon restart kills every shell and any running command.
- The shell (and a live program) starts without the daemon's tokens and keys: the bot token, every `...Env` variable named in the config, every name in the state directory's `.env`, provider and GitHub keys, and any name containing TOKEN, SECRET, PASSWORD, API_KEY or PRIVATE_KEY are removed. It does not read `.bashrc`. `source ~/.bashrc` brings the person's own settings and keys back; that is their choice.
