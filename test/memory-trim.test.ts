import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './helpers.js';
import { observeMemory, updateMemory, ensureMemory } from '../src/memory.js';
import { researchState, saveNote, trimResearchMemory } from '../src/research/records.js';
import { noteBlockIds } from '../src/managed-blocks.js';
import { researchSchema } from '../src/research/config.js';

type F = ReturnType<typeof fixture>;
const fenced = (block: string) => {
  const from = block.indexOf('```json\n') + 8;
  return block.slice(from, block.indexOf('\n```', from));
};
const researchSection = (f: F) => {
  const doc = observeMemory(f.store, f.session.id);
  const s = doc.sections.find((x) => x.name === 'Research state')!;
  return doc.text.slice(s.body, s.end);
};
const claimRows = (f: F): Array<{ noteId: string }> => {
  const text = researchSection(f);
  const block = text.slice(text.indexOf('<!-- clawstrum:claim-evidence:start -->'));
  const json = fenced(block);
  return JSON.parse(json);
};
const limits = (notes: number, claims: number, operationalItems = 20) => ({
  notes,
  claims,
  operationalItems,
});
/** Saves `n` notes with distinct, increasing created_at so "newest" is well defined. */
let clock = Date.now();
function saveNotes(f: F, n: number, lim = limits(3, 2)) {
  const realNow = Date.now;
  const source = path.join(f.session.workspace, 'data.txt');
  fs.writeFileSync(source, 'x');
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    clock += 1000;
    Date.now = () => clock;
    const { id } = saveNote(
      f.store,
      f.session.id,
      `k${i}`,
      {
        kind: 'finding',
        title: `Note ${i}`,
        body: `Body of note ${i}.`,
        claim: {
          subject: `subject ${i}`,
          scope: { project: 'p', surface: 'execution' },
          basis: 'observation',
          sources: [{ file: source }],
        },
      },
      lim,
    );
    Date.now = realNow;
    ids.push(id);
  }
  return ids;
}

test('config defaults: 8 notes, 20 extra claims, 20 operational items', () => {
  assert.deepEqual(researchSchema.parse({}).memoryBlocks, {
    notes: 8,
    claims: 20,
    operationalItems: 20,
  });
});

test('saving notes keeps only the newest N note blocks; all notes stay in the database', (t) => {
  const f = fixture(t);
  const ids = saveNotes(f, 7);
  const text = researchSection(f);
  assert.deepEqual(new Set(noteBlockIds(text)), new Set(ids.slice(4)));
  assert.equal(
    f.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM research_notes').n,
    7,
    'no note row deleted',
  );
  assert.match(text, /4 older current research notes are not copied here/);
  assert.match(text, /research_status collection=notes/);
  assert.match(text, /kind=research_note/);
  // A trimmed note is not mirrored back on a later save.
  saveNotes(f, 0);
  trimResearchMemory(f.store, f.session.id, limits(3, 2));
  assert.equal(noteBlockIds(researchSection(f)).length, 3);
});

test('claim evidence lists mirrored notes plus the newest M others, and says how many are left out', (t) => {
  const f = fixture(t);
  const ids = saveNotes(f, 7);
  const listed = claimRows(f).map((r) => r.noteId);
  // Mirrored: ids 4..6; newest 2 others: ids 2..3.
  assert.deepEqual(listed, ids.slice(2));
  assert.match(researchSection(f), /2 older claims are kept in the database/);
});

test('text outside note blocks is kept when blocks are trimmed', (t) => {
  const f = fixture(t);
  saveNotes(f, 5);
  const doc = observeMemory(f.store, f.session.id);
  const s = doc.sections.find((x) => x.name === 'Research state')!;
  const body = 'Hand-written summary line.\n\n' + doc.text.slice(s.body, s.end).trim();
  updateMemory(f.store, f.session.id, { 'Research state': body });
  trimResearchMemory(f.store, f.session.id, limits(1, 0));
  const text = researchSection(f);
  assert.match(text, /Hand-written summary line\./);
  assert.equal(noteBlockIds(text).length, 1);
  assert.equal(claimRows(f).length, 1);
});

test('researchState applies the caps to an existing oversized file on the next write', (t) => {
  const f = fixture(t);
  const ids = saveNotes(f, 30, limits(100, 100));
  assert.equal(noteBlockIds(researchSection(f)).length, 30);
  assert.equal(claimRows(f).length, 30);
  researchState(f.store, f.session.id, 12000, undefined, limits(8, 20));
  const text = researchSection(f);
  assert.deepEqual(new Set(noteBlockIds(text)), new Set(ids.slice(22)));
  assert.equal(claimRows(f).length, 28);
  assert.match(text, /22 older current research notes/);
});

test('superseded notes are not counted as older current notes', (t) => {
  const f = fixture(t);
  const [first] = saveNotes(f, 2, limits(1, 0));
  clock += 1000;
  const realNow = Date.now;
  Date.now = () => clock;
  saveNote(
    f.store,
    f.session.id,
    'rev',
    { kind: 'finding', title: 'Revised', body: 'New.', supersedes: [first!] },
    limits(1, 0),
  );
  Date.now = realNow;
  // Notes 0 (superseded) and 1 (trimmed) are out of the file; only note 1 is current and older.
  assert.match(researchSection(f), /1 older current research notes/);
});

test('with no older notes there is no archive line', (t) => {
  const f = fixture(t);
  saveNotes(f, 2, limits(8, 20));
  assert.doesNotMatch(researchSection(f), /older current research notes/);
});

function insertJob(f: F, i: number, status: string, updatedAt = Date.now(), observation = '{}') {
  f.store.exec(
    'INSERT INTO cluster_jobs(id,session_id,dedupe_key,spec_json,script_path,script_hash,config_json,preflight_json,status,job_id,observation_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    `job-${i}`,
    f.session.id,
    `d-${i}`,
    '{}',
    '/x',
    'h',
    '{}',
    '{}',
    status,
    String(1000 + i),
    observation,
    i,
    updatedAt,
  );
}
const opState = (f: F) => {
  const text = researchSection(f);
  const block = text.slice(text.indexOf('<!-- clawstrum:operational-state:start -->'));
  return JSON.parse(fenced(block));
};

test('operational state lists only jobs that are not ended, newest first up to the cap', (t) => {
  const f = fixture(t);
  insertJob(f, 1, 'watch-stopped');
  insertJob(f, 2, 'completed');
  insertJob(f, 3, 'failed');
  insertJob(f, 4, 'cancelled');
  insertJob(f, 5, 'prepared', Date.now() - 2 * 24 * 3600 * 1000);
  insertJob(f, 6, 'prepared');
  insertJob(f, 7, 'unknown');
  for (let i = 10; i < 15; i++) insertJob(f, i, 'watching', Date.now(), 'y'.repeat(2000));
  researchState(f.store, f.session.id, 12000, undefined, limits(8, 20, 4));
  const state = opState(f);
  assert.deepEqual(
    state.jobs.map((j: { id: string }) => j.id),
    ['job-11', 'job-12', 'job-13', 'job-14'],
  );
  assert.equal(state.jobsNotListed, 3, 'prepared (fresh), unknown and one watching left out');
  assert.ok(state.jobs[0].observation_json.length < 500, 'long observation truncated');
  researchState(f.store, f.session.id, 12000, undefined, limits(8, 20, 20));
  assert.deepEqual(
    opState(f).jobs.map((j: { id: string }) => j.id),
    ['job-6', 'job-7', 'job-10', 'job-11', 'job-12', 'job-13', 'job-14'],
  );
  assert.equal(opState(f).jobsNotListed, undefined);
});

test('ensureMemory fixture sanity: trimming an empty research section is a no-op', (t) => {
  const f = fixture(t);
  ensureMemory(f.store, f.session.id);
  const before = researchSection(f);
  trimResearchMemory(f.store, f.session.id);
  assert.equal(researchSection(f), before);
});
