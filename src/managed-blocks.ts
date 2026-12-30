/**
 * Repair of the `<!-- clawstrum:NAME:start -->` / `<!-- clawstrum:NAME:end -->` blocks the harness
 * keeps inside a memory section (user-decisions, operational-state, active-identifiers, note:ID,
 * claim-evidence).
 *
 * A memory model that rewrites a section can keep one marker of a pair and drop the other. A
 * consolidation pass once left `operational-state:end` with no start, and every turn of that
 * conversation then failed on "Ambiguous managed research block" until the file was edited by hand.
 * The harness owns these blocks, so a stray marker is repaired here instead of stopping the
 * conversation.
 */

export type MarkerRepairCase =
  | 'orphan_end'
  | 'orphan_start'
  | 'duplicate_start'
  | 'duplicate_block';
export interface MarkerRepair {
  case: MarkerRepairCase;
  /** The block name between `clawstrum:` and `:start`/`:end`, for example `operational-state`. */
  block: string;
}

const MARKER = /<!-- clawstrum:([^\s>]+?):(start|end) -->/g;

interface Found {
  name: string;
  kind: 'start' | 'end';
  from: number;
  to: number;
}

function markers(text: string): Found[] {
  return [...text.matchAll(MARKER)].map((m) => ({
    name: m[1]!,
    kind: m[2] as 'start' | 'end',
    from: m.index!,
    to: m.index! + m[0].length,
  }));
}

/** Widens a marker to its whole line when nothing else is on it, so removal leaves no blank hole. */
function lineRange(text: string, from: number, to: number): [number, number] {
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  let lineEnd = text.indexOf('\n', to);
  if (lineEnd < 0) lineEnd = text.length;
  const alone = text.slice(lineStart, from).trim() === '' && text.slice(to, lineEnd).trim() === '';
  return alone ? [lineStart, Math.min(lineEnd + 1, text.length)] : [from, to];
}

/**
 * Removes stray markers and returns the repaired text and what was repaired. Complete, ordered pairs
 * are untouched. A stray marker is deleted and the text around it is kept, so a note the model
 * wrote between markers is never lost.
 *
 * `regenerate` names a block whose body the harness rewrites in full after this call. For that block
 * only, the text of an orphan start (up to the next marker, or the end) and every complete pair after
 * the first are deleted as well; otherwise the stale body would stay beside the fresh one.
 */
export function repairManagedMarkers(
  text: string,
  options: { regenerate?: string } = {},
): { text: string; repairs: MarkerRepair[] } {
  const found = markers(text);
  const repairs: MarkerRepair[] = [];
  const removals: Array<[number, number]> = [];
  const open = new Map<string, Found>();
  const completePairs = new Map<string, number>();
  for (let i = 0; i < found.length; i++) {
    const m = found[i]!;
    if (m.kind === 'start') {
      if (open.has(m.name)) {
        removals.push(lineRange(text, m.from, m.to));
        repairs.push({ case: 'duplicate_start', block: m.name });
      } else open.set(m.name, m);
      continue;
    }
    const start = open.get(m.name);
    if (!start) {
      removals.push(lineRange(text, m.from, m.to));
      repairs.push({ case: 'orphan_end', block: m.name });
      continue;
    }
    open.delete(m.name);
    const seen = (completePairs.get(m.name) ?? 0) + 1;
    completePairs.set(m.name, seen);
    if (seen > 1 && m.name === options.regenerate) {
      removals.push([lineRange(text, start.from, start.to)[0], lineRange(text, m.from, m.to)[1]]);
      repairs.push({ case: 'duplicate_block', block: m.name });
    }
  }
  for (const start of open.values()) {
    const [from, to] = lineRange(text, start.from, start.to);
    let end = to;
    if (start.name === options.regenerate) {
      const next = found.find((m) => m.from >= start.to);
      end = next ? lineRange(text, next.from, next.to)[0] : text.length;
    }
    removals.push([from, Math.max(end, to)]);
    repairs.push({ case: 'orphan_start', block: start.name });
  }
  if (!removals.length) return { text, repairs };
  // A removal can sit inside a wider one (the body of an orphan start holds a duplicate marker).
  removals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let at = 0;
  for (const [from, to] of removals) {
    if (to <= at) continue;
    out += text.slice(at, Math.max(from, at));
    at = Math.max(at, to);
  }
  out += text.slice(at);
  return { text: out, repairs };
}

/** True when every start has exactly one end after it, per block name. */
export function markersPaired(text: string): boolean {
  return repairManagedMarkers(text).repairs.length === 0;
}

/** The ids of the complete `note:<id>` blocks in `text`, in file order. */
export function noteBlockIds(text: string): string[] {
  const ids: string[] = [];
  for (const m of text.matchAll(/<!-- clawstrum:note:([^\s>]+?):start -->/g)) {
    const id = m[1]!;
    if (text.indexOf(`<!-- clawstrum:note:${id}:end -->`, m.index!) > 0) ids.push(id);
  }
  return ids;
}

/**
 * Replaces the body of block `name` with `content`, appends the block when it is missing, or removes
 * it (with the blank lines around it) when `content` is null. The caller has already repaired stray
 * markers; a block whose end comes before its start is left alone.
 */
export function setManagedBlock(text: string, name: string, content: string | null): string {
  const begin = `<!-- clawstrum:${name}:start -->`,
    end = `<!-- clawstrum:${name}:end -->`;
  const a = text.indexOf(begin),
    b = a >= 0 ? text.indexOf(end, a) : -1;
  if (a >= 0 && b < 0) return text;
  if (content === null) {
    if (a < 0) return text;
    const before = text.slice(0, a).replace(/\s*$/, '');
    const after = text.slice(b + end.length).replace(/^\s*/, '');
    return before && after ? `${before}\n\n${after}` : before || after;
  }
  const block = `${begin}\n${content}\n${end}`;
  return a >= 0 ? text.slice(0, a) + block + text.slice(b + end.length) : `${text}\n\n${block}`;
}
