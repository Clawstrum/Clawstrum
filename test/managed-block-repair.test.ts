import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture } from './helpers.js';
import { memoryFile, observeMemory, updateMemory, ensureMemory } from '../src/memory.js';
import { archiveRecord } from '../src/history.js';
import { consolidateMemory } from '../src/consolidation.js';
import { managedBlock, researchState, saveNote } from '../src/research/records.js';
import { repairManagedMarkers, markersPaired } from '../src/managed-blocks.js';

const START = '<!-- clawstrum:operational-state:start -->';
const END = '<!-- clawstrum:operational-state:end -->';
const count = (text: string, needle: string) => text.split(needle).length - 1;
const researchSection = (f: ReturnType<typeof fixture>) => {
  const doc = observeMemory(f.store, f.session.id);
  const s = doc.sections.find((x) => x.name === 'Research state')!;
  return doc.text.slice(s.body, s.end);
};
const repairEvents = (f: ReturnType<typeof fixture>) =>
  f.store
    .all<{
      content: string;
    }>(
      "SELECT content FROM events WHERE session_id=? AND type='managed_block_repaired'",
      f.session.id,
    )
    .map((e) => JSON.parse(e.content));
function setResearch(f: ReturnType<typeof fixture>, text: string) {
  ensureMemory(f.store, f.session.id);
  updateMemory(f.store, f.session.id, { 'Research state': text });
}
function assertOneFreshBlock(f: ReturnType<typeof fixture>) {
  const text = researchSection(f);
  assert.equal(count(text, START), 1, 'one start');
  assert.equal(count(text, END), 1, 'one end');
  assert.ok(text.indexOf(START) < text.indexOf(END));
  assert.match(text, /Current operational state/);
  assert.equal(markersPaired(text), true);
}

test('an end marker with no start does not stop the write; a fresh block is written and the repair is logged', (t) => {
  const f = fixture(t);
  setResearch(f, `Keep this finding.\n\n${END}\n\nAfter text.`);
  assert.doesNotThrow(() => researchState(f.store, f.session.id));
  assertOneFreshBlock(f);
  const text = researchSection(f);
  assert.match(text, /Keep this finding\./);
  assert.match(text, /After text\./);
  assert.deepEqual(repairEvents(f), [
    { block: 'operational-state', cases: ['orphan_end:operational-state'] },
  ]);
});

test('a start marker with no end does not stop the write; its stale body is replaced', (t) => {
  const f = fixture(t);
  setResearch(f, `Keep this finding.\n\n${START}\nSTALE_JSON_BODY\n`);
  assert.doesNotThrow(() => researchState(f.store, f.session.id));
  assertOneFreshBlock(f);
  const text = researchSection(f);
  assert.match(text, /Keep this finding\./);
  assert.equal(text.includes('STALE_JSON_BODY'), false);
  assert.deepEqual(repairEvents(f), [
    { block: 'operational-state', cases: ['orphan_start:operational-state'] },
  ]);
});

test('a repeated start marker does not stop the write', (t) => {
  const f = fixture(t);
  setResearch(f, `Keep this finding.\n\n${START}\nOLD\n${START}\nOLD2\n${END}`);
  assert.doesNotThrow(() => researchState(f.store, f.session.id));
  assertOneFreshBlock(f);
  assert.match(researchSection(f), /Keep this finding\./);
  assert.equal(repairEvents(f)[0].cases[0], 'duplicate_start:operational-state');
});

test('two complete blocks of one name are reduced to one fresh block', (t) => {
  const f = fixture(t);
  setResearch(f, `${START}\nA\n${END}\n\nMiddle text.\n\n${START}\nB\n${END}`);
  assert.doesNotThrow(() => managedBlock(f.store, f.session.id, 'operational-state', 'FRESH'));
  const text = researchSection(f);
  assert.equal(count(text, START), 1);
  assert.match(text, /FRESH/);
  assert.match(text, /Middle text\./);
  assert.equal(text.includes('\nA\n') || text.includes('\nB\n'), false);
});

test('a well-formed file is left alone and logs no repair', (t) => {
  const f = fixture(t);
  researchState(f.store, f.session.id);
  researchState(f.store, f.session.id);
  assertOneFreshBlock(f);
  assert.deepEqual(repairEvents(f), []);
});

test('a stray note marker does not stop note rendering', (t) => {
  const f = fixture(t);
  setResearch(f, 'Intro.\n\n<!-- clawstrum:note:abc:end -->');
  assert.doesNotThrow(() =>
    saveNote(f.store, f.session.id, 'n1', { kind: 'finding', title: 't', body: 'NOTE_BODY' }),
  );
  const text = researchSection(f);
  assert.match(text, /NOTE_BODY/);
  assert.equal(text.includes('clawstrum:note:abc:end'), false);
});

test('repairManagedMarkers removes only the stray marker and keeps the text around it', () => {
  const r = repairManagedMarkers(
    `a\n${END}\nb\n<!-- clawstrum:x:start -->\nc\n<!-- clawstrum:x:end -->\n`,
  );
  assert.equal(r.text, 'a\nb\n<!-- clawstrum:x:start -->\nc\n<!-- clawstrum:x:end -->\n');
  assert.deepEqual(r.repairs, [{ case: 'orphan_end', block: 'operational-state' }]);
  assert.deepEqual(
    repairManagedMarkers('x\n<!-- clawstrum:y:start -->\nkept body').text,
    'x\nkept body',
  );
});

test('a consolidation reply that keeps an end marker but drops its start is saved without the stray marker', async (t) => {
  const f = fixture(t);
  ensureMemory(f.store, null);
  ensureMemory(f.store, f.session.id);
  archiveRecord(f.store, {
    id: 'src',
    sessionId: f.session.id,
    kind: 'user',
    content: 'something to remember',
    counted: true,
  });
  const result = await consolidateMemory({
    store: f.store,
    sessionId: f.session.id,
    config: { ...f.config.runtime.consolidation, thresholdBytes: 1 },
    force: true,
    call: async ({ prompt }) => {
      const p = JSON.parse(prompt);
      return JSON.stringify({
        chunk: p.chunk,
        sections: {
          'Working understanding': 'Fact',
          'Current work': '',
          'Research state': `Result kept.\n\n${END}\n\n<!-- clawstrum:note:z:start -->\nnote\n`,
        },
        sources: [],
      });
    },
  });
  assert.equal(result, 'committed');
  const saved = fs.readFileSync(memoryFile(f.store, f.session.id), 'utf8');
  assert.match(saved, /Result kept\./);
  assert.equal(saved.includes(END), false, 'the orphan end marker is not saved');
  assert.equal(saved.includes('clawstrum:note:z:start'), false, 'the orphan start is not saved');
  assert.match(saved, /\nnote\n/);
  assert.ok(repairEvents(f).length >= 1);
  // And the next research write works.
  assert.doesNotThrow(() => researchState(f.store, f.session.id));
  assertOneFreshBlock(f);
});
