import { decode, Pair, Snapshot } from './model';

/** A changed region: base lines [aStart, aEnd) are replaced by lines [bStart, bEnd). */
export interface Hunk { aStart: number; aEnd: number; bStart: number; bEnd: number }
export interface Replay { lines: string[]; conflicts: number }

// Bounded work per comparison. Larger rewrites are not compared and need a manual re-review.
const MAX_EDITS = 2000, MAX_STEPS = 20_000_000;

/** Lines of a regular UTF-8 text file. An absent file has none; links, binaries and other encodings return undefined. */
export function textLines(snapshot: Snapshot): string[] | undefined {
  if (snapshot.mode === '000000') return [];
  if (!['100644', '100755'].includes(snapshot.mode)) return undefined;
  try {
    const text = decode(snapshot.data);
    return text.includes('\0') ? undefined : text.split('\n');
  } catch { return undefined; }
}

/** Myers line diff with slide-up compaction; undefined when the comparison exceeds its work bound. */
export function diffLines(a: string[], b: string[]): Hunk[] | undefined {
  const ids = new Map<string, number>();
  const code = (line: string): number => {
    let id = ids.get(line);
    if (id === undefined) { id = ids.size; ids.set(line, id); }
    return id;
  };
  const left = Int32Array.from(a, code), right = Int32Array.from(b, code);
  let start = 0, endA = left.length, endB = right.length;
  while (start < endA && start < endB && left[start] === right[start]) start++;
  while (endA > start && endB > start && left[endA - 1] === right[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  if (!n && !m) return [];
  if (!n || !m) return compact(a, b, [{ aStart: start, aEnd: endA, bStart: start, bEnd: endB }]);
  const offset = n + m + 1, v = new Int32Array(2 * offset + 1), trace: Int32Array[] = [];
  let steps = 0, found = -1;
  for (let d = 0; d <= Math.min(n + m, MAX_EDITS) && found < 0; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && left[start + x] === right[start + y]) { x++; y++; steps++; }
      v[offset + k] = x; steps++;
      if (x >= n && y >= m) { found = d; break; }
    }
    if (found < 0 && steps > MAX_STEPS) return undefined;
  }
  if (found < 0) return undefined;
  const removed = new Uint8Array(n), added = new Uint8Array(m);
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    // trace[d] holds the furthest points after d - 1 edits, for diagonals -d - 1 … d + 1.
    const previous = trace[d], at = (k: number): number => previous[k + d + 1];
    const k = x - y, down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const priorK = down ? k + 1 : k - 1, priorX = at(priorK), priorY = priorX - priorK;
    if (down) added[priorY] = 1; else removed[priorX] = 1;
    x = priorX; y = priorY;
  }
  const hunks: Hunk[] = [];
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && !removed[i] && !added[j]) { i++; j++; continue; }
    const aStart = i, bStart = j;
    while ((i < n && removed[i]) || (j < m && added[j])) { if (i < n && removed[i]) i++; else j++; }
    hunks.push({ aStart: start + aStart, aEnd: start + i, bStart: start + bStart, bEnd: start + j });
  }
  return compact(a, b, hunks);
}

/** Slide pure insertions and deletions to their earliest equivalent position so equal changes compare equal. */
function compact(a: string[], b: string[], hunks: Hunk[]): Hunk[] {
  const result: Hunk[] = [];
  for (const original of hunks) {
    const hunk = { ...original }, previous = result.at(-1);
    const floorA = previous?.aEnd ?? 0, floorB = previous?.bEnd ?? 0;
    if (hunk.bStart === hunk.bEnd) {
      while (hunk.aStart > floorA && hunk.bStart > floorB && a[hunk.aStart - 1] === a[hunk.aEnd - 1]) { hunk.aStart--; hunk.aEnd--; hunk.bStart--; hunk.bEnd--; }
    } else if (hunk.aStart === hunk.aEnd) {
      while (hunk.aStart > floorA && hunk.bStart > floorB && b[hunk.bStart - 1] === b[hunk.bEnd - 1]) { hunk.aStart--; hunk.aEnd--; hunk.bStart--; hunk.bEnd--; }
    }
    if (previous && previous.aEnd === hunk.aStart && previous.bEnd === hunk.bStart) { previous.aEnd = hunk.aEnd; previous.bEnd = hunk.bEnd; }
    else result.push(hunk);
  }
  return result;
}

function sameRange(a: string[], aStart: number, aEnd: number, b: string[], bStart: number, bEnd: number): boolean {
  if (aEnd - aStart !== bEnd - bStart) return false;
  for (let index = 0; index < aEnd - aStart; index++) if (a[aStart + index] !== b[bStart + index]) return false;
  return true;
}
// Files can have more lines than a spread call accepts as arguments.
function append(target: string[], source: string[], from = 0, to = source.length): void {
  for (let index = from; index < to; index++) target.push(source[index]);
}
const sameLines = (a: string[], b: string[]): boolean => sameRange(a, 0, a.length, b, 0, b.length);
const transition = (pair: Pair): string => pair.left.mode === pair.right.mode ? 'same' : pair.left.mode + '>' + pair.right.mode;

/**
 * Replays the reviewed change (base → reviewed) onto a new base, like a three-way merge.
 * Changes that overlap or touch, as git merge counts them, form one region. Where both sides changed
 * a region differently, the new base wins there and the region counts as a conflict.
 */
export function replay(reviewed: Pair, base: Snapshot): Replay | undefined {
  const original = textLines(reviewed.left), theirs = textLines(reviewed.right), ours = textLines(base);
  if (!original || !theirs || !ours) return undefined;
  const upstream = diffLines(original, ours), change = diffLines(original, theirs);
  if (!upstream || !change) return undefined;
  const all = [...upstream.map(hunk => ({ hunk, mine: false })), ...change.map(hunk => ({ hunk, mine: true }))]
    .sort((x, y) => x.hunk.aStart - y.hunk.aStart || Number(x.mine) - Number(y.mine));
  /**
   * Last original position a change could occupy. compact() placed pure insertions and deletions at
   * their earliest equivalent position; among repeated lines they could equally sit further down, and
   * a change touching any of those positions must conflict, as it does in git merge.
   */
  const reach = (item: { hunk: Hunk; mine: boolean }): number => {
    const { hunk } = item, inserted = item.mine ? theirs : ours, count = hunk.bEnd - hunk.bStart;
    if (!count && hunk.aStart < hunk.aEnd) {
      let start = hunk.aStart, end = hunk.aEnd;
      while (end < original.length && original[start] === original[end]) { start++; end++; }
      return end;
    }
    if (count && hunk.aStart === hunk.aEnd) {
      let at = hunk.aStart, turn = 0;
      while (at < original.length && original[at] === inserted[hunk.bStart + turn % count]) { at++; turn++; }
      return at;
    }
    return hunk.aEnd;
  };
  // Lines of one side's version of original[from, to), given that side's hunks inside the range.
  const version = (hunks: Hunk[], lines: string[], from: number, to: number): string[] => {
    const result: string[] = [];
    let cursor = from;
    for (const hunk of hunks) {
      append(result, original, cursor, hunk.aStart); append(result, lines, hunk.bStart, hunk.bEnd);
      cursor = hunk.aEnd;
    }
    append(result, original, cursor, to);
    return result;
  };
  const lines: string[] = [];
  let cursor = 0, conflicts = 0;
  for (let index = 0; index < all.length;) {
    // Adjacent changes conflict too: the change next to a reviewed line may alter what that line means.
    const group = [all[index]];
    let end = reach(all[index++]);
    while (index < all.length && all[index].hunk.aStart <= end) { end = Math.max(end, reach(all[index])); group.push(all[index++]); }
    const from = Math.min(...group.map(item => item.hunk.aStart)), to = Math.max(...group.map(item => item.hunk.aEnd));
    append(lines, original, cursor, from);
    const base = version(group.filter(item => !item.mine).map(item => item.hunk), ours, from, to);
    const mine = version(group.filter(item => item.mine).map(item => item.hunk), theirs, from, to);
    const both = group.some(item => item.mine) && group.some(item => !item.mine);
    if (both && !sameLines(base, mine)) conflicts++;
    append(lines, group.some(item => !item.mine) ? base : mine);
    cursor = to;
  }
  append(lines, original, cursor);
  return { lines, conflicts };
}

/**
 * Whether a file under a new base carries the same change that was reviewed under the old one:
 * replaying the reviewed change onto the new base touches no line the new base changed, and
 * reproduces the current file exactly. Line offsets are allowed; a change at another position,
 * next to an upstream change, or in a different form is not. Mode changes must match. Binary,
 * non-UTF-8 and link content, and comparisons beyond the work bound, never qualify.
 */
export function sameChange(reviewed: Pair, current: Pair): boolean {
  if (transition(reviewed) !== transition(current)) return false;
  const now = textLines(current.right);
  if (!now) return false;
  const replayed = replay(reviewed, current.left);
  return !!replayed && !replayed.conflicts && sameLines(replayed.lines, now);
}
