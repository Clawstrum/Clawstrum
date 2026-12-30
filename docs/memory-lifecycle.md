# Memory

Each channel has an `AGENTS.md` file with the agent's standing instructions for that channel and a `## MEMORY` section the agent keeps current. One more `AGENTS.md` in the Clawstrum home holds what all channels share. Every message and tool result is also kept in a searchable history, so memory only has to hold what is current.

<p align="center">
  <img src="images/memory.png" width="600" alt="The AGENTS.md files a run loads, from the provider account down to the channel. The agent changes all of them except the provider account file, decisions you state are saved into the channel file, and every run is recorded in a history archive the agent can search. In the background, memory review and consolidation rewrite the shared and channel files from that history.">
  <br><em>Blue: files the agent and the background passes (dashed) change.</em>
</p>

## Files

`H` is the Clawstrum home, `~/.clawstrum` unless `CLAWSTRUM_HOME` says otherwise.

```text
H/
  AGENTS.md                      shared by all channels
  clawstrum.db                   queues, schedules, sessions and the history
  history/records/
  channels/<discord-channel-id>/
    AGENTS.md                    this channel only
    history/records/
    artifacts/
```

A run loads the provider account's instructions, then `H/AGENTS.md`, then the `AGENTS.md` of each [channel group](groups.md) the channel is in, then the channel's own. Threads and DMs count as channels, and a thread loads its parent channel's file before its own. The `AGENTS.md` at the root of this repository is for agents working on Clawstrum's code and is not one of these files.

You can edit the files by hand. Clawstrum saves each version it has seen before it writes a new one.

## Memory sections

| Section                     | Holds                                                                            |
| --------------------------- | -------------------------------------------------------------------------------- |
| Working understanding       | Goals, findings, decisions in force, open questions                              |
| Current work                | Work in progress, next steps, artifacts, jobs already started                    |
| Research state              | Findings with their evidence, and a generated list of active jobs and subagents  |
| History access and coverage | Where the history is and how far consolidation has read it                       |
| Last compaction summary     | The latest compaction summary, until a pass merges it and leaves a one-line note |

Decisions you state in a channel, such as "from now on ..." or "use my ...", are saved word for word into its Research state section, and the agent applies them before older notes. A corrected decision replaces the old one. The old reasoning stays in history.

## Agent tools

- `memory_update` replaces one memory section. It fails if the file changed since the agent read it, and it can't change standing instructions.
- `research_note` saves a finding to history and to Research state. A note that replaces an older one links to it, and the older one is dropped from memory.
- `history` searches, lists or reads the history of the channel or the shared scope. Search covers whole records, including the middle of long ones.
- `memory_review` requests a memory review (below) or shows its state.

From the shell, `clawstrum history SESSION --action search --query TEXT` searches the same history, and `clawstrum export SESSION FILE` writes a channel's documents, history and research records to a file.

## History

Clawstrum records every message, tool result and memory revision the provider shows, first in `clawstrum.db`, then as one JSON file per record under `history/records/`. Missing files can be rebuilt from the database. On Claude, the native transcript is also archived at each compaction. History grows without limit, so back up both the database and the channel folders.

## Background passes

Three passes keep memory in step with the history. They run on your subscription, start only when the channel is idle and stop when a new message arrives. Finished chunks are kept.

- Memory review runs after a burst of activity, at most every five minutes per channel and within the call limits below. It fixes memory lines and standing instructions that the new history contradicts, and marks replaced notes.
- Daily consolidation runs once a day, at the first idle moment after 4:00 local time by default, for each channel with new history and once for the shared file. It rereads the new conversation, notes and claims (not raw tool output), writes what it learned as dated rules under `#### Reusable knowledge`, and keeps the rest of the memory section complete. It never deletes a line only to save space. For a channel with a large backlog it reads only the newest 8 chunks and records the skipped range, which stays in history.
- A compaction merge runs after Claude Code or Codex shortens its own context. Afterwards Clawstrum gives the agent its current instructions and memory again. On Claude, it archives the transcript first and puts the compaction summary into `### Last compaction summary`. At the next idle moment the merge folds it into the other sections, and the next turn starts a fresh session from `AGENTS.md`. Codex gives no summary text, so there the merge reads the new history instead.

Every proposal is checked before it is written: each change must cite a history record, the file must still be at the revision the pass read. A rejected proposal gets two retries. After three rejected passes at the same point, passes pause for six hours, doubling up to 24. A job id, path or URL in Current work that the model drops without a record that resolves it does not count as a rejection: the harness keeps it verbatim on one `Older work references kept by the memory pass (not checked as resolved): ...` line at the end of Current work, rebuilt on each commit so it never grows or repeats, and stops requiring it. Passes saved as blocked only by a dropped reference are cleared when the engine starts. Background passes are served in order of how long ago each channel last got one, so one channel cannot hold the single slot.

To check that the passes run: a finished consolidation logs `consolidation_completed` and a deferred or failed one `consolidation_deferred`. Memory review logs `memory_review_completed` or `memory_review_deferred`. A rejected proposal logs `consolidation_rejected` or `memory_review_rejected`.

## Call limits

- Memory reviews, compaction merges and group reviews share 96 model calls per rolling 24 hours, started at least 10 minutes apart.
- 6 of those 96 are kept for compaction merges, which go first and skip the 10-minute wait.
- The daily pass has its own 120 calls per 24 hours and no wait.
- All passes run one at a time.
- The limits count calls, not tokens. One large pass can still use a lot of quota.

`clawstrum maintenance status` shows what is used and when the next call can start. To stop all background passes, set `runtime.maintenance.maxCallsPerDay` and `runtime.consolidation.daily.maxCallsPerDay` to 0. History and compaction handling keep working.

Every memory pass prompt has a byte limit: agy's message limit for Gemini, and `runtime.maintenance.maxPromptBytes.claude` (default 1,500,000) or `.codex` (default 500,000) otherwise. Measured 2026-12-30, a memory pass prompt is about 2.2 bytes per token, so the Claude default is about 680k tokens, under a 1M-token window; set about 400000 for a model with a 200k window. Over the limit, the history chunk is made smaller, then read-only context is cut (group instructions and memory, applicable instructions, shared memory, claim evidence, retrieved evidence, the previous rejected reply, and in a rebase the shared memory document). The existing memory, a rebase's own memory document and the history chunk are never cut. If the prompt is still over, harness blocks (`<!-- clawstrum:NAME:start -->` ... `end`: notes, claim evidence, operational state) are replaced by a one-line placeholder, largest first, until it fits; after the reply the harness puts each folded block back verbatim, and adds back at the end of its section any folded block of the memory the pass edits that the reply dropped (event `maintenance_blocks_restored`). Memory text is never shortened to fit. If the prompt is over the limit with every block folded, the call is sent and fails, and the stop rule above applies.

A pass that fails three times in a row with the same error a retry cannot fix (the provider says the prompt is too long, or rejects the request as `invalid_request`) stops for that session: no more calls until a different build runs, `runtime.maintenance.maxPromptBytes` for that provider changes, the memory files get smaller (for a prompt that was too long) or change at all (for another rejected request), or someone asks for a review with `memory_review action=request`. Quota, auth, network, timeout and pacing errors neither count nor reset the count; a pass that ends without such an error resets it. The stop is the `maintenance-stop:<session id>` metadata row and a `maintenance_stopped` event; a resume writes `maintenance_resumed`, and one more failure of the same class stops it again at once. When `runtime.maintenance.alertChannelId` is set, the stop posts a notice there at once and queues a task turn for that channel's lead, at most once per stopped session per 24 hours. Measured 2026-12-27 to 12-30: one channel's pass failed 65 times on a 1.5M-token prompt with an hourly retry, and the only alert came 48 hours in. Successful partial passes also wait at least a minute before another pass. Check `clawstrum maintenance status` or `research_status collection=maintenance` for used/remaining calls (the `dailyConsolidation` field shows the daily limit), `available` (whether dispatch is allowed now), and the next available reservation time. A positive daily remainder does not bypass pacing. Completed chunks remain resumable between paced calls; large backlogs can take multiple days. Set `runtime.maintenance.maxCallsPerDay=0` to pause automatic model maintenance without disabling history or native compaction restoration.

A pass that is blocked, or whose position has not moved for 24 hours while newer history exists, is listed as `maintenance_blocked` in `clawstrum performance` health warnings and in the dashboard post "Memory maintenance health". When `runtime.maintenance.alertChannelId` is set, the engine posts one notice there naming the channel, how long it has been stuck and the last error, then at most one notice per channel per 24 hours (stored as `maintenance-alert:last-post:<channelId>`, so it survives a restart). Each notice lists every pass that is due at that moment; a pass that becomes due inside the quiet window waits for the next notice, and each pass is still repeated at most once per 24 hours. The first notice after a restart with no stored time posts at once.

## Configuration

```json
{
  "runtime": {
    "maintenance": {
      "maxCallsPerDay": 96,
      "minIntervalMs": 600000,
      "maxConcurrent": 1,
      "requestedReserve": 6,
      "scanIntervalMs": 60000,
      "alertChannelId": "",
      "maxPromptBytes": { "claude": 1500000, "codex": 500000 }
    },
    "consolidation": {
      "enabled": true,
      "thresholdBytes": 0,
      "daily": {
        "enabled": true,
        "hour": 4,
        "maxCallsPerDay": 120,
        "tailChunks": 8
      },
      "chunkChars": 120000,
      "maxChunksPerPass": 8,
      "requestedTailChunks": 2,
      "timeoutMs": 600000,
      "models": { "claude": "sonnet" },
      "effort": "low"
    }
  }
}
```

On Claude, passes use `sonnet` at low effort. Other providers use the account's model. `runtime.consolidation.enabled: false` turns off consolidation, including the daily pass, and `runtime.consolidation.daily.enabled: false` turns off only the daily pass. `research.enabled: false` does not turn off memory. Old `research.consolidator.enabled`, `models` and `effort` values still apply unless `runtime.consolidation` sets them, so an old `enabled: false` there still turns consolidation off. The daily pass uses `daily.timezone` if set, else `runtime.timezone`, else the machine's time zone. A positive `thresholdBytes` also runs a consolidation, with a fresh session, whenever a channel has that many bytes of new history.

## Upgrading an older install

An install whose database is older than schema version 4 and has sessions needs a one-time offline migration. Clawstrum won't start until it is done:

1. Stop the daemon, its turns and subagents, and anything else that writes the database. Back up the database with SQLite's backup command (not `cp`), plus the configuration, the `AGENTS.md` files and the provider's session storage.
2. Run `clawstrum memory migrate --apply`. Add `--channels-root /absolute/path` to move the channel folders to a new root on the same filesystem. A failed run keeps its progress, so run it again after fixing the cause.
3. Check memory, channel IDs, schedules and paths, then start the daemon.

Old channel paths become symlinks, so jobs already submitted keep working. To roll back, restore the database, the documents and the folder layout together, with every writer stopped.
