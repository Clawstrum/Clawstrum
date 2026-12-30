import { claimSchema } from './evidence.js';
import { noteClaim, normalizeClaim, saveClaim, renderClaimStatus } from './claims.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../store.js';
import {
  ensureMemory,
  observeMemory,
  updateMemory,
  memoryFile,
  nestMemoryContent,
} from '../memory.js';
import { archiveRecord, supersedeHistory } from '../history.js';
import { bounded } from '../context.js';
import { userDecisionsBlock } from '../user-decisions.js';
import { repairManagedMarkers, noteBlockIds, setManagedBlock } from '../managed-blocks.js';
import { DEFAULT_MEMORY_LIMITS, type MemoryBlockLimits } from './memory-limits.js';

export const noteSchema = z
  .object({
    kind: z.enum(['finding', 'decision', 'method', 'question']),
    title: z.string().min(1).max(300),
    body: z.string().min(1).max(50000),
    evidence: z.array(z.string().min(1).max(2000)).max(100).default([]),
    supersedes: z.array(z.uuid()).max(20).default([]),
    claim: claimSchema.optional(),
  })
  .strict();
export function saveNote(
  store: Store,
  sessionId: string,
  key: string,
  input: z.input<typeof noteSchema>,
  limits: MemoryBlockLimits = DEFAULT_MEMORY_LIMITS,
) {
  const note = noteSchema.parse(input);
  if (note.claim) note.claim = normalizeClaim(store, sessionId, note.claim);
  note.supersedes = [...new Set(note.supersedes)].sort();
  const dedupe = `${sessionId}:note:${key}`;
  const id = store.transaction(() => {
    const existing = store.get<{
      id: string;
      kind: string;
      title: string;
      body: string;
      evidence_json: string;
    }>('SELECT * FROM research_notes WHERE dedupe_key=?', dedupe);
    if (existing) {
      if (
        existing.kind !== note.kind ||
        existing.title !== note.title ||
        existing.body !== note.body ||
        existing.evidence_json !== JSON.stringify(note.evidence) ||
        JSON.stringify(noteClaim(store, sessionId, existing.id)?.spec) !==
          JSON.stringify(note.claim) ||
        JSON.stringify(noteRevisions(store, sessionId, existing.id).supersedes) !==
          JSON.stringify(note.supersedes)
      )
        throw new Error('Note key already names different content; use a new key for a revision');
      return existing.id;
    }
    for (const previous of note.supersedes) {
      if (
        !store.get('SELECT id FROM research_notes WHERE id=? AND session_id=?', previous, sessionId)
      )
        throw new Error('A superseded note must belong to this conversation');
      if (noteRevisions(store, sessionId, previous).supersededBy)
        throw new Error('Note was already superseded; inspect and revise its current replacement');
    }
    const id = randomUUID();
    store.exec(
      'INSERT INTO research_notes(id,session_id,dedupe_key,kind,title,body,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
      id,
      sessionId,
      dedupe,
      note.kind,
      note.title,
      note.body,
      JSON.stringify(note.evidence),
      Date.now(),
    );
    if (note.claim) saveClaim(store, sessionId, id, note.claim);
    if (note.supersedes.length) {
      store.exec(
        'INSERT INTO metadata(key,value) VALUES(?,?)',
        `note-revision:${sessionId}:${id}`,
        JSON.stringify(note.supersedes),
      );
      for (const previous of note.supersedes)
        store.exec(
          'INSERT INTO metadata(key,value) VALUES(?,?)',
          `note-superseded:${sessionId}:${previous}`,
          JSON.stringify(id),
        );
    }
    return id;
  });
  const file = renderNotes(store, sessionId, limits);
  return { id, file };
}
export function noteRevisions(
  store: Store,
  sessionId: string,
  id: string,
): { supersedes: string[]; supersededBy: string | null } {
  const prior = store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    `note-revision:${sessionId}:${id}`,
  );
  const next = store.get<{ value: string }>(
    'SELECT value FROM metadata WHERE key=?',
    `note-superseded:${sessionId}:${id}`,
  );
  return {
    supersedes: prior ? JSON.parse(prior.value) : [],
    supersededBy: next ? JSON.parse(next.value) : null,
  };
}
export function managedBlock(
  store: Store,
  sessionId: string,
  name: string,
  content: string,
): string {
  ensureMemory(store, sessionId);
  const current = observeMemory(store, sessionId);
  const section = current.sections.find((s) => s.name === 'Research state');
  let body = section ? current.text.slice(section.body, section.end).trim() : '';
  // A stray marker (an end with no start, a start with no end, a repeated start or block) used to
  // throw here and stop every turn of the channel. The harness owns these blocks, so repair it.
  const repaired = repairManagedMarkers(body, { regenerate: name });
  if (repaired.repairs.length) {
    body = repaired.text.trim();
    store.event(sessionId, null, 'managed_block_repaired', {
      block: name,
      cases: repaired.repairs.map((r) => `${r.case}:${r.block}`),
    });
  }
  const begin = `<!-- clawstrum:${name}:start -->`,
    end = `<!-- clawstrum:${name}:end -->`;
  const a = body.indexOf(begin),
    b = body.indexOf(end);
  // Only reachable if the repair above missed a case; the text cannot then be rewritten safely.
  if (a < 0 !== b < 0 || (a >= 0 && (b < a || body.indexOf(begin, a + begin.length) >= 0)))
    throw new Error('Ambiguous managed research block; repair AGENTS.md before retrying');
  const block = `${begin}\n${content}\n${end}`;
  body = a >= 0 ? body.slice(0, a) + block + body.slice(b + end.length) : body + '\n\n' + block;
  updateMemory(store, sessionId, { 'Research state': body }, current.revision);
  return memoryFile(store, sessionId);
}
/**
 * Keeps only the newest `limit` note blocks in a Research state body and writes one line about the
 * rest. A removed block's note stays in research_notes and history (note-rendered stays set, so it
 * is not mirrored again); text outside note blocks is never touched. Blocks whose id is not a note
 * of this conversation are left alone.
 */
export function trimNoteBlocks(
  store: Store,
  sessionId: string,
  body: string,
  limit: number,
): { body: string; removed: number } {
  const created = new Map(
    store
      .all<{
        id: string;
        created_at: number;
      }>('SELECT id,created_at FROM research_notes WHERE session_id=?', sessionId)
      .map((r) => [r.id, r.created_at]),
  );
  const known = noteBlockIds(body).filter((id) => created.has(id));
  known.sort((x, y) => created.get(y)! - created.get(x)! || (x < y ? 1 : x > y ? -1 : 0));
  let removed = 0;
  for (const id of known.slice(limit)) {
    body = setManagedBlock(body, `note:${id}`, null);
    removed++;
  }
  const mirrored = new Set(noteBlockIds(body));
  const current = store.all<{ id: string }>(
    "SELECT n.id FROM research_notes n WHERE n.session_id=? AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='note-superseded:'||n.session_id||':'||n.id)",
    sessionId,
  );
  const older = current.filter((r) => !mirrored.has(r.id)).length;
  // The line is added by a trim and kept up to date afterwards; a file under the cap, or one whose
  // note blocks a memory pass condensed by hand, is not rewritten just to add it.
  if (!removed && !body.includes('<!-- clawstrum:notes-archive:start -->'))
    return { body, removed };
  body = setManagedBlock(
    body,
    'notes-archive',
    older
      ? `${older} older current research notes are not copied here; they stay in the database and history. List them with research_status collection=notes (id=<id> reads one, query=<words> searches), or history action=search kind=research_note.`
      : null,
  );
  return { body, removed };
}
/** Applies the note and claim-evidence caps to the file now, without saving a note. */
export function trimResearchMemory(
  store: Store,
  sessionId: string,
  limits: MemoryBlockLimits = DEFAULT_MEMORY_LIMITS,
): void {
  ensureMemory(store, sessionId);
  const document = observeMemory(store, sessionId);
  const section = document.sections.find((s) => s.name === 'Research state');
  const original = section ? document.text.slice(section.body, section.end).trim() : '';
  let body = original;
  const repaired = repairManagedMarkers(body);
  if (repaired.repairs.length) body = repaired.text.trim();
  const trimmed = trimNoteBlocks(store, sessionId, body, limits.notes);
  if (trimmed.body.trim() !== original) {
    updateMemory(store, sessionId, { 'Research state': trimmed.body }, document.revision);
    if (trimmed.removed)
      store.event(sessionId, null, 'memory_notes_trimmed', {
        removed: trimmed.removed,
        kept: limits.notes,
      });
  }
  renderClaimStatus(store, sessionId, limits);
}
export function renderNotes(
  store: Store,
  sessionId: string,
  limits: MemoryBlockLimits = DEFAULT_MEMORY_LIMITS,
): string {
  const rows = store.all<any>(
    'SELECT * FROM research_notes WHERE session_id=? ORDER BY created_at,id',
    sessionId,
  );
  for (const row of rows)
    archiveRecord(store, {
      id: `note:${row.id}`,
      sessionId,
      kind: 'research_note',
      content: row,
      at: row.created_at,
    });
  for (const row of rows) {
    const revision = noteRevisions(store, sessionId, row.id);
    for (const prior of revision.supersedes)
      supersedeHistory(store, `note:${prior}`, `note:${row.id}`);
  }
  ensureMemory(store, sessionId);
  const document = observeMemory(store, sessionId);
  const section = document.sections.find((s) => s.name === 'Research state');
  let body = section ? document.text.slice(section.body, section.end).trim() : '';
  const repaired = repairManagedMarkers(body);
  if (repaired.repairs.length) {
    body = repaired.text.trim();
    store.event(sessionId, null, 'managed_block_repaired', {
      block: 'note',
      cases: repaired.repairs.map((r) => `${r.case}:${r.block}`),
    });
  }
  const newIds: string[] = [];
  for (const row of rows) {
    const key = `note-rendered:${sessionId}:${row.id}`;
    const revision = noteRevisions(store, sessionId, row.id);
    const begin = `<!-- clawstrum:note:${row.id}:start -->`,
      end = `<!-- clawstrum:note:${row.id}:end -->`;
    const a = body.indexOf(begin),
      b = body.indexOf(end);
    if (a < 0 !== b < 0 || (a >= 0 && b < a)) throw new Error('Ambiguous research note block');
    if (revision.supersededBy) {
      if (a >= 0) body = body.slice(0, a) + body.slice(b + end.length);
      newIds.push(row.id);
      continue;
    }
    // AGENTS is current authority. A note that was condensed or removed there must never be
    // reconstructed from the audit database on an unrelated subsequent save.
    if (store.get('SELECT key FROM metadata WHERE key=?', key) || a >= 0) continue;
    const claim = noteClaim(store, sessionId, row.id);
    const provenance = claim
      ? `\nClaim scope: ${JSON.stringify(claim.spec.scope)}. Basis: ${claim.spec.basis} (agent classification). Sources: ${JSON.stringify(claim.spec.sources)}. See Claim evidence status for current dependencies.\n`
      : '\nClaim scope: unspecified. Basis: unclassified source report.\n';
    const text = `#### ${row.kind}: ${row.title.replace(/\s+/g, ' ')}\n\n${nestMemoryContent(row.body)}${provenance}\n\nRecorded ${new Date(row.created_at).toISOString()}; history:note:${row.id}${revision.supersedes.length ? '; supersedes ' + revision.supersedes.map((id) => 'history:note:' + id).join(', ') : ''}.\nEvidence: ${JSON.parse(row.evidence_json).join(', ') || 'Not supplied'}`;
    body += `\n\n${begin}\n${text}\n${end}`;
    newIds.push(row.id);
  }
  body = trimNoteBlocks(store, sessionId, body, limits.notes).body;
  updateMemory(store, sessionId, { 'Research state': body }, document.revision);
  for (const id of newIds)
    store.exec(
      'INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)',
      `note-rendered:${sessionId}:${id}`,
      'true',
    );
  renderClaimStatus(store, sessionId, limits);
  return memoryFile(store, sessionId);
}
/** A 'prepared' job older than this is a submission whose preflight failed; it never runs. */
const PREPARED_STALE_MS = 24 * 60 * 60 * 1000;
const OBSERVATION_CHARS = 400;
export function researchState(
  store: Store,
  sessionId: string,
  limit = 12000,
  timeZone?: string,
  limits: MemoryBlockLimits = DEFAULT_MEMORY_LIMITS,
): string {
  const cap = limits.operationalItems;
  const workerWhere = "session_id=? AND status IN ('queued','running')";
  const workers = store
    .all<
      Record<string, unknown>
    >(`SELECT id,status,result_path,summary,error FROM delegations WHERE ${workerWhere} ORDER BY created_at DESC,id DESC LIMIT ?`, sessionId, cap)
    .reverse();
  const workerTotal =
    store.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM delegations WHERE ${workerWhere}`,
      sessionId,
    )?.n ?? 0;
  // Ended jobs (CLUSTER_JOB_ENDED_STATUSES except 'unknown', which still needs reconciling) and
  // 'prepared' jobs older than a day stay in SQLite only. Before 2026-12-30 every 'watch-stopped'
  // and failed-preflight job stayed here for good.
  const jobWhere =
    "session_id=? AND status NOT IN ('completed','cancelled','failed','watch-stopped') AND NOT (status='prepared' AND updated_at<?)";
  const since = Date.now() - PREPARED_STALE_MS;
  const jobs = store
    .all<{ observation_json: string | null }>(
      `SELECT id,job_id,cluster,status,observation_json,error FROM cluster_jobs WHERE ${jobWhere} ORDER BY created_at DESC,id DESC LIMIT ?`,
      sessionId,
      since,
      cap,
    )
    .reverse()
    .map((job) => ({
      ...job,
      observation_json:
        job.observation_json && job.observation_json.length > OBSERVATION_CHARS
          ? job.observation_json.slice(0, OBSERVATION_CHARS) + '...(truncated)'
          : job.observation_json,
    }));
  const jobTotal =
    store.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM cluster_jobs WHERE ${jobWhere}`,
      sessionId,
      since,
    )?.n ?? 0;
  const omitted = {
    ...(workerTotal > workers.length ? { subagentsNotListed: workerTotal - workers.length } : {}),
    ...(jobTotal > jobs.length ? { jobsNotListed: jobTotal - jobs.length } : {}),
  };
  const full = JSON.stringify({ subagents: workers, jobs, ...omitted }, null, 2);
  const decisions = userDecisionsBlock(store, sessionId, undefined, timeZone);
  if (decisions) managedBlock(store, sessionId, 'user-decisions', decisions);
  const file = managedBlock(
    store,
    sessionId,
    'operational-state',
    `#### Current operational state\n\nCanonical source: SQLite. Use research_status for all records. Listed: queued or running subagents and cluster jobs that are not ended, newest ${cap} of each.\n\n\`\`\`json\n${full}\n\`\`\``,
  );
  trimResearchMemory(store, sessionId, limits);
  const document = observeMemory(store, sessionId);
  const section = document.sections.find((s) => s.name === 'Research state')!;
  return `Current research state (${file}, MEMORY / Research state):\n${bounded(document.text.slice(section.body, section.end), limit)}`;
}
export function researchWake(store: Store, sessionId: string, id: string, content: string): void {
  store.enqueue({
    id: `research:${id}`,
    sessionId,
    author: 'Clawstrum research monitor',
    kind: 'task',
    content: `Harness-generated research event, not a new human request. Inspect the artifact and write any useful result to the people in this conversation, addressed to them as "you"; if nothing needs reporting, reply with only the word CLAWSTRUM_QUIET and no other text.\n${content}`,
  });
}
