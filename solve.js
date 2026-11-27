// Fast drop-in for makefun-diff 1.0.0: the same patch of { old, new }, computed the
// same way, but with the search done on small integers instead of on objects.
//
// The rule, in short: cut each text into lines after every "\n" (a "\r" stays part
// of its line; a last line without "\n" is a line too). Keep the longest common
// prefix of lines, then the longest common suffix of what is left. Between them,
// run Myers's greedy search: for d = 0, 1, 2, ... edits, on each diagonal
// k = x - y from -d to d in steps of 2, take the path that reaches furthest into
// the old text (a deletion from k - 1, or an insertion from k + 1; on a tie the
// deletion), as long as the move stays inside both texts, then follow every run
// of lines equal in both as far as it goes. The first path to reach both ends
// is the script. The patch then prints a header line, then hunks of up to 3
// kept lines of context around each change run, runs at most 6 kept lines
// apart sharing a hunk, deletions before insertions inside a run, and a "%"
// line after a line that ends its text with no newline.
//
// How this file is faster than the reference while answering identically:
// the reference carries every search path as a linked list of objects and
// allocates a fresh object per move and per snake, so its cost is dominated
// by allocation and garbage collection. This file instead interns every
// distinct line to a small integer once per case (one Map, thrown away after
// the case, so nothing is cached from one case to the next) and runs the
// whole search on Int32Arrays: one row of x-coordinates per depth d, kept
// only so the winning path can be walked back afterwards. No object is
// created inside the search loops at all. The backtrack re-derives each
// move with the same candidate rules and the same tie-break, so the script
// it rebuilds is exactly the one the forward search found.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text) {
  const parts = text.split('\n');
  const out = new Array(parts.length);
  let n = 0;
  for (let i = 0; i < parts.length - 1; i++) out[n++] = parts[i] + '\n';
  if (parts[parts.length - 1] !== '') out[n++] = parts[parts.length - 1];
  out.length = n;
  return out;
}

/**
 * A cheap upper bound on the middle region's edit distance: the length of
 * one concrete edit script, built greedily. Walk both texts together; when
 * the lines differ, look a short way ahead in each for the other's line and
 * take the nearer match as insertions or deletions, else replace one line
 * (one deletion plus one insertion). The look-ahead only trusts a rare
 * line (few copies in either text): a line that repeats all through the
 * texts would match the wrong copy and throw the walk out of step. Every
 * step is a genuine edit, so the count is the length of a real script and
 * never below the true distance. The texts here are mostly equal with
 * sparse edits, so the bound lands close to the true distance.
 */
function greedyUpperBound(a, b, n, m, counts) {
  const W = 64;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    let k = -1;
    if (counts[a[i]] <= 32) {
      const jEnd = Math.min(m, j + W);
      for (let t = j; t < jEnd; t++) {
        if (b[t] === a[i]) {
          k = t;
          break;
        }
      }
    }
    if (k >= 0) {
      edits += k - j;
      j = k;
      continue;
    }
    let l = -1;
    if (counts[b[j]] <= 32) {
      const iEnd = Math.min(n, i + W);
      for (let t = i; t < iEnd; t++) {
        if (a[t] === b[j]) {
          l = t;
          break;
        }
      }
    }
    if (l >= 0) {
      edits += l - i;
      i = l;
      continue;
    }
    edits += 2;
    i++;
    j++;
  }
  return edits + (n - i) + (m - j);
}

/**
 * The greedy search itself, run once, up to `limit` edits deep, on the
 * diagonals the band allows: at depth d only diagonals k with
 * |k - (n - m)| <= limit - d. A path through any other diagonal would need
 * more than `limit` edits to reach the far corner, so when `limit` is at
 * least the true distance the band keeps the winning path whole and the
 * search still ends at the true distance, on the same diagonal and with
 * the same furthest points. Returns { snaps, D, K }, or null when no path
 * reached both ends within `limit` (then the caller retries unbanded).
 * One snapshot per depth: an Int32Array of furthest-x, -1 for a diagonal
 * the depth never reached (or the band skipped).
 */
function search(a, b, n, m, limit) {
  const target = n - m;
  const snaps = [];
  // Depth 0: the opening snake along diagonal 0, where y == x.
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  const first = new Int32Array(1);
  first[0] = x;
  snaps.push(first);
  if (x >= n && x >= m) return { snaps: snaps, D: 0, K: 0 };

  for (let d = 1; d <= limit; d++) {
    const prev = snaps[d - 1];
    const cur = new Int32Array(d + 1);
    snaps.push(cur);
    // The band's k window at this depth, in j units (k = 2j - d). Only
    // this window is ever read back, so only it needs the -1 fill.
    const span = limit - d;
    let jLo = 0;
    let jHi = d;
    const kLo = target - span;
    const kHi = target + span;
    if (kLo > -d) jLo = Math.ceil((kLo + d) / 2);
    if (kHi < d) jHi = Math.floor((kHi + d) / 2);
    cur.fill(-1, jLo, jHi + 1);
    for (let j = jLo; j <= jHi; j++) {
      const k = 2 * j - d;
      // The two paths this diagonal extends: the deletion's, from k - 1
      // (index j - 1 in the previous row), and the insertion's, from k + 1
      // (index j). A diagonal the previous depth never reached reads as -1.
      const prevDel = j > 0 ? prev[j - 1] : -1;
      const prevIns = j < d ? prev[j] : -1;
      // A move past the end of either text is no candidate.
      const canDel = prevDel >= 0 && prevDel < n;
      const canIns = prevIns >= 0 && prevIns - k <= m;
      if (!canDel && !canIns) continue;
      // Furthest into the old text wins; the deletion wins a tie.
      const byDel = canDel ? prevDel : -2;
      const byIns = canIns ? prevIns - 1 : -2;
      let xx;
      let yy;
      if (byDel >= byIns) {
        xx = prevDel + 1;
        yy = xx - k;
      } else {
        xx = prevIns;
        yy = xx - k;
      }
      // Follow every run of lines equal in both as far as it goes.
      while (xx < n && yy < m && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      cur[j] = xx;
      if (xx >= n && yy >= m) return { snaps: snaps, D: d, K: k };
    }
  }
  return null;
}

/**
 * The edit script of the middle region a[0..n) into b[0..m), as runs
 * [kind, count] in forward order, kinds KEEP / DEL / INS. The search is
 * Myers's greedy search with the reference's tie-break; the snapshots
 * (one Int32Array of furthest-x per depth) let the winning path be walked
 * back exactly.
 */
function middleRuns(a, b, n, m, idCount) {
  if (n === 0 && m === 0) return [];
  // How many copies of each line the middle region holds, for the bound's
  // rare-line look-ahead.
  const counts = new Int32Array(idCount);
  for (let i = 0; i < n; i++) counts[a[i]]++;
  for (let j = 0; j < m; j++) counts[b[j]]++;
  const bound = greedyUpperBound(a, b, n, m, counts);
  let found = search(a, b, n, m, bound);
  // A bound below the true distance (a broken heuristic) shows up here:
  // the banded search cannot finish inside it. Fall back to the full
  // search, which always terminates.
  if (found === null) found = search(a, b, n, m, n + m);
  if (found === null) throw new Error('diff: the search ended without reaching both ends');
  const snaps = found.snaps;
  const D = found.D;
  const K = found.K;
  if (D === 0) {
    const x0 = snaps[0][0];
    return x0 > 0 ? [[KEEP, x0]] : [];
  }

  // Walk the winning path back: at each depth, re-derive the move with the
  // same candidate rules and tie-break, then the snake that followed it.
  const rev = [];
  let d = D;
  let k = K;
  let x = snaps[D][(K + D) / 2];
  let y = x - K;
  while (d > 0) {
    const prev = snaps[d - 1];
    const j = (k + d) / 2;
    const prevDel = j > 0 ? prev[j - 1] : -1;
    const prevIns = j < d ? prev[j] : -1;
    const canDel = prevDel >= 0 && prevDel < n;
    const canIns = prevIns >= 0 && prevIns - k <= m;
    const byDel = canDel ? prevDel : -2;
    const byIns = canIns ? prevIns - 1 : -2;
    let x0;
    let y0;
    let isDel;
    if (byDel >= byIns) {
      x0 = prevDel + 1;
      y0 = x0 - k;
      isDel = true;
    } else {
      x0 = prevIns;
      y0 = x0 - k;
      isDel = false;
    }
    const snake = x - x0;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([isDel ? DEL : INS, 1]);
    if (isDel) {
      x = prevDel;
      k = k - 1;
    } else {
      x = prevIns;
      k = k + 1;
    }
    y = x - k;
    d--;
  }
  if (x > 0) rev.push([KEEP, x]);
  // Reverse, merging neighbours of one kind into single runs.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const seg = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === seg[0]) last[1] += seg[1];
    else runs.push([seg[0], seg[1]]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }: its patch, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const oldLines = splitLines(input.old);
  const newLines = splitLines(input.new);
  const n = oldLines.length;
  const m = newLines.length;

  // Intern the lines: equal lines (same code units, newline included) share
  // one id, so every comparison below is one integer comparison. The table
  // lives for this case only.
  const ids = new Map();
  let nextId = 0;
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const line = oldLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    a[i] = id;
  }
  const b = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const line = newLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const mid = middleRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix, nextId);
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    const kind = r[0];
    const count = r[1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o: o, p: p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = ['makefun-diff/1 old=' + n + ' new=' + m + ' hunks=' + hunks.length + ' deleted=' + deleted + ' inserted=' + inserted + '\n'];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push('@ ' + (oldStart + 1) + ' ' + (oldEnd - oldStart) + ' ' + (newStart + 1) + ' ' + (newEnd - newStart) + '\n');
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldLines[at]));
  }
  return out.join('');
}
