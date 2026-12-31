# Clawstrum features

One line per user-facing feature: what it does, how to turn it on or use it, and where the detail is. Config keys are in the state directory's `config.json` (most need a restart; noted where they do not). CLI commands run as `clawstrum <command>` on the host. Chat commands are typed in a Discord conversation. Tools are the MCP tools an agent calls. Docs are in this package's `docs/`; skills are in `templates/skills/` and the installation's `skills/` folder.

When a feature is added, add its line here in the same change. `test/features-index.test.ts` fails when a config key, CLI command, chat command or tool has no mention here.

Format: `- Name: what it does. Use: how. Detail: where.` The prompt carries the name and Use part of each line.

## Conversations and chat apps

- Chat apps: Discord, Slack or both from one daemon. Use: `platforms` (`["discord"]`, `["slack"]` or both), `slack` (tokens, owners, channels), `clawstrum setup`. Detail: docs/setup.md, docs/configuration.md.
- Discord channels: each listed channel is one conversation with its own workspace, AGENTS.md and history. `discord.applicationId` is saved by setup for the invite link. Use: `discord.channelIds` (no restart needed), `discord.guildId`, `discord.tokenEnv`. Detail: docs/setup.md, docs/configuration.md.
- Direct messages: owners can talk to the bot in a DM. Use: `discord.allowDMs` (default true). Detail: docs/setup.md.
- Threads: a thread under a listed channel is its own conversation, and reads the parent channel's AGENTS.md. Use: start a Discord thread in a listed channel. Detail: docs/setup.md.
- Who may talk: owners only by default; others and bots can be allowed. Use: `discord.ownerIds`, `discord.allowAllSenders`, `discord.respondToBots`, `discord.mentionOnlyWithBots`. Detail: docs/setup.md.
- Missed-message recovery: on start and reconnect, reads messages sent while offline. Use: `discord.newConversationLookbackMs`. Detail: docs/setup.md, docs/operations.md.
- Notices and operator channel: quota warnings, account switch notices and waits go to a thread or to one operator channel. Use: `discord.noticeChannelId`. Detail: docs/setup.md.
- Plain dashes: replaces em and en dashes in outgoing prose. `discord.sendAdviceChars` asks the agent to be shorter above a length. Use: `discord.plainDashes` (default true). Detail: docs/configuration.md.
- Terminal channels: an owner's message runs as a shell command on the host and the reply is its output; no model sees it. Settings in `discord.terminal`; `!exit` is the same as `!reset`. Use: `discord.terminalChannelIds` (never also in channelIds; no restart needed); in the channel `^C`, `!reset`, `!status`. Detail: skill terminal-channel, docs/setup.md.
- Live screen in a terminal channel: shows an interactive program (such as `claude` or `vim`) in one Discord message edited every few seconds, and sends each message to it as typed text plus Enter. Keys: `!enter`, `!up`, `!down`, `!left`, `!right`, `!tab`, `!esc`, `!bs`, `^C`, `^D`; `!type TEXT` types without Enter. Settings `discord.terminal.liveIntervalMs`, `liveColumns`, `liveRows`. Use: `!live COMMAND`, `!detach`, `!attach`, `!kill`. Survives a daemon restart under a systemd user service (own scope; `CLAWSTRUM_LIVE_SCOPE=0` turns that off). Detail: skill terminal-channel, docs/setup.md.
- Dashboard forum: a Discord forum with one post per setting, tool, skill, role, channel, AGENTS.md and this feature list. Use: `discord.dashboard.enabled`, tool `dashboard_sync`, CLI `clawstrum dashboard sync [--print]`. Detail: docs/configuration.md, docs/cli.md.
- Chat controls: run without a model. The `/clawstrum` slash command does the same. Use: `!clawstrum status|accounts|tasks|stop|reset|resume`, `!clawstrum switch ACCOUNT [--model M]`. Detail: docs/setup.md, docs/cli.md.
- Voice notes and spoken replies: transcribes voice notes; the agent can answer with speech. Installed by `scripts/install-voice.sh`. Use: `voice.enabled`, `voice.speak.enabled`, tool `send_voice`. Detail: docs/customize.md.
- Messages and files: Use: tools `send_message`, `send_file`; `clawstrum retry-delivery SESSION`. Detail: docs/architecture.md.
- Live steering: messages sent while the agent works reach the running turn. Use: automatic; tool `check_messages` on Gemini leads. Detail: docs/live-steering.md.

## Accounts and models

- Accounts: Claude, Codex and Gemini subscription logins with priorities and automatic fallback; the list can live in the state directory's `accounts.json`, with usage rules in `ACCOUNTS.md`. Use: config `accounts`, `clawstrum account list|add|edit|remove|import|set-token|login|test|usage|reset`, `clawstrum smoke`. Detail: docs/subscriptions.md, skill model-router.
- Model switching: change a conversation's account or model with no restart. Use: `clawstrum switch SESSION ACCOUNT [--model M|default]` or `!clawstrum switch ACCOUNT --model M`. Detail: skill model-router, docs/subscriptions.md.
- Quota handling: warns before limits and retries after outages. Use: `runtime.quotaWarningThreshold`, `runtime.proactiveThreshold`, `runtime.slowRetryMs`, `runtime.maxAttempts`. Detail: docs/setup.md, docs/subscriptions.md.
- Runtime limits: concurrency, turn time, prompt size, native session size. Use: `runtime.maxConcurrent`, `runtime.turnTimeoutMs`, `runtime.promptChars`. Detail: docs/configuration.md.

## Subagents and research

- Subagents and roles: the lead hands bounded work to subagents with a role, model and write scope; the lead also has `research_subagent_advice` and `research_subagent_review`, subagents report with `research_subagent_update` (old names `research_worker_advice`, `research_worker_review`, `research_worker_update` still work). Use: tools `research_delegate`, `research_steer`, `research_status`; config `research.workers.roles`. Detail: docs/orchestration.md.
- Research tools: papers, citations, literature search, notes and manifests; config `research`, turned on with `clawstrum research enable`. Use: tools `research_paper`, `research_citation`, `research_search`, `research_note`, `research_manifest`. Detail: docs/research.md.
- Slurm jobs: submit, check and watch cluster jobs. Use: `research.slurm.enabled`, tool `research_cluster`. Detail: docs/research.md.
- Checks and gates: pre-tool checks (citations, job preflight, secret prints) and outgoing reply review, on Claude, Codex and Gemini. Use: `research.validation` (advisory, strict, off). Detail: docs/hooks-and-gates.md.
- Subagent sandbox: runs subagent shell commands in a sandbox (bubblewrap on Claude, workspace-write on Codex). Use: `sandbox` (`workers`, `writable`, `offlineRoles`; off by default). Detail: docs/configuration.md.
- Checker and reviewer roles: a checker tests a finished result's claims; a reviewer judges it as a referee would. Use: research_delegate with role checker or reviewer. Detail: skill reviewers, docs/orchestration.md.
- Linting: Use: `clawstrum decisions|figures|prose lint FILE`. Detail: docs/workflows.md.

## Follow-ups

- Watches: wake the conversation when a file appears or a command succeeds, with no model calls while waiting; survives restarts. Use: tool `watch`, `clawstrum watch add|list|cancel`. Detail: docs/workflows.md.
- Scheduled tasks: one-time or cron prompts into a conversation. Use: tools `schedule_task`, `list_tasks`, `cancel_task`; `clawstrum tasks list|history|add|cancel`. Detail: docs/workflows.md.
- Working alone: the agent keeps working on a stated ask and is woken after quiet stretches, with a morning summary. Use: `workAlone` (off by default), tools `work_alone`, `continue_work`. Detail: docs/configuration.md, docs/customize.md.

## Memory and history

- AGENTS.md memory: shared and channel instructions with a MEMORY section loaded every turn. Use: tools `memory_update`, `checkpoint`; `clawstrum memory migrate`. Detail: docs/memory-lifecycle.md, docs/instructions.md.
- Memory review: checks MEMORY against new history when a channel is quiet. Use: `runtime.memoryReview`, tool `memory_review`. Detail: docs/memory-lifecycle.md.
- Consolidation and compaction: folds history into MEMORY daily and after native compaction; new sessions start from AGENTS.md plus recent conversation. Budget in `runtime.maintenance`. Use: `runtime.consolidation`, `runtime.continuity`, `clawstrum maintenance status`. Detail: docs/memory-lifecycle.md.
- History archive: every message and tool record, searchable. Use: tool `history`, `clawstrum history SESSION|index`, `clawstrum export SESSION`. Detail: docs/memory-lifecycle.md.
- Note recall: older research notes that match a new message are added to the turn. Use: `research.messageRecall`. Detail: docs/research.md, docs/jev.md.
- Status: Use: tool `status`, `clawstrum status [SESSION]`, `clawstrum stop|resume|reset SESSION`. Detail: docs/operations.md.

## Groups and decisions

- Channel groups and group boards: channels share one board of findings and decisions, with a reviewer. Use: config `groups`, tool `group_board`, `clawstrum group create|join|leave|status|board`. Detail: docs/groups.md.
- Decision model (Jev): optional model that ranks history, suggests skills and subagent roles. Use: config `decisions`. Detail: docs/jev.md.

## Self-review and profiling

- Nightly self-review: collects a day's evidence for a review in a quiet channel. Use: config `review` (`channelId`, `at`), `clawstrum review schedule|collect|pending|complete`. Detail: docs/workflows.md, skill self-review.
- Profiling: Use: `clawstrum performance`, `clawstrum usage profile`, `clawstrum subagents|jev profile`. Detail: docs/performance.md, skill harness-health.

## Install and operations

- Install and setup: guided setup and a first-conversation onboarding in the main channel. `clawstrum mcp` is the tool server the daemon starts; config `version` and `name` head the file. Use: `clawstrum setup`, `clawstrum init|doctor|start|service`. Detail: docs/setup.md, skill onboarding, README.md.
- Health check: Use: `clawstrum doctor [--notify]`, `clawstrum service health` (a timer that runs it). Detail: docs/cli.md, docs/operations.md.
- User tool servers: add the user's own MCP tool servers for the lead. Use: `mcpServers` (`command`, `args`, `env`), then a restart. Detail: docs/customize.md, docs/configuration.md.
- Customizing Clawstrum: change instructions, skills, configuration or code at the smallest scope. Use: skill customize. Detail: docs/customize.md.
- Restart, apply and rollback: drains running work, then restarts; apply builds and tests a source checkout first and rolls back after failed boots. Use: `clawstrum restart request|status|cancel`, `clawstrum apply`, `clawstrum rollback`. Detail: docs/cli.md, docs/operations.md.
- Backups: Use: `clawstrum backup [live|verify] DIR`, `clawstrum service backup`, `clawstrum gc`. Detail: docs/operations.md.
- NanoClaw import: Use: `clawstrum import nanoclaw BACKUP`. Detail: docs/cli.md.
- Skills: installed skill folders the agent reads before a task. Use: add `skills/<name>/SKILL.md` in the state directory or a workspace. Detail: docs/instructions.md, docs/customize.md.
- Self-improvement: the agent may change Clawstrum's own code, skills, templates and this file on a branch or worktree, test it, and follow the installation's rules to deploy. Use: the source path named in the prompt; skill customize. Detail: templates/AGENTS.md, docs/customize.md.

