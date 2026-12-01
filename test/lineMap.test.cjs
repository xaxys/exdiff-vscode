'use strict';

/**
 * Headless tests for `out/core/lineMap.js`.
 *
 * Verifies both pure hunk-offset calculation and real `git diff --no-index -U0`
 * line mapping between snapshot files and edited working-tree files.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  mapFileLine,
  mapFileLines,
  mapLineThroughHunks,
  parseUnifiedZeroHunks,
} = require('../out/core/lineMap.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exdiff-linemap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test('parseUnifiedZeroHunks parses single-line, multi-line and zero-count hunks', () => {
  const sample = [
    'diff --git a/a.ts b/b.ts',
    '--- a/a.ts',
    '+++ b/b.ts',
    '@@ -0,0 +1,3 @@',
    '+h1',
    '+h2',
    '+h3',
    '@@ -5 +8 @@',
    '-old',
    '+new',
    '@@ -10,2 +14,0 @@',
    '-d1',
    '-d2',
  ].join('\n');

  assert.deepEqual(parseUnifiedZeroHunks(sample), [
    { oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 },
    { oldStart: 5, oldCount: 1, newStart: 8, newCount: 1 },
    { oldStart: 10, oldCount: 2, newStart: 14, newCount: 0 },
  ]);
});

test('mapLineThroughHunks shifts lines across insertions, deletions and replacements', () => {
  const hunks = [
    // Insert 3 lines at top of file
    { oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 },
    // Replace old lines 5..6 (2 lines) with 4 lines starting at new line 8
    { oldStart: 5, oldCount: 2, newStart: 8, newCount: 4 },
    // Delete old lines 10..11 (2 lines) right after new line 14
    { oldStart: 10, oldCount: 2, newStart: 14, newCount: 0 },
  ];

  // Old line 1 shifted down by 3 inserted lines at top -> 4
  assert.equal(mapLineThroughHunks(1, hunks), 4);
  // Old line 4 -> 7
  assert.equal(mapLineThroughHunks(4, hunks), 7);
  // Inside replacement hunk (old 5 -> new 8, old 6 -> new 9)
  assert.equal(mapLineThroughHunks(5, hunks), 8);
  assert.equal(mapLineThroughHunks(6, hunks), 9);
  // Between replacement (+3 + 2 = +5) and deletion: old 8 -> 13
  assert.equal(mapLineThroughHunks(8, hunks), 13);
  // Inside deleted hunk: lands right after newStart (14 -> 15)
  assert.equal(mapLineThroughHunks(10, hunks), 15);
  assert.equal(mapLineThroughHunks(11, hunks), 15);
  // After deletion (+5 - 2 = +3): old 12 -> 15
  assert.equal(mapLineThroughHunks(12, hunks), 15);
});

test('mapFileLine and mapFileLines map real files including CRLF differences and empty placeholders', async (t) => {
  const dir = tempDir(t);
  const snapshot = path.join(dir, 'snapshot.txt');
  const worktree = path.join(dir, 'worktree.txt');
  const crlfWorktree = path.join(dir, 'worktree-crlf.txt');
  const empty = path.join(dir, 'empty.txt');

  fs.writeFileSync(
    snapshot,
    ['alpha', 'beta', 'to-remove-1', 'to-remove-2', 'anchor', 'omega'].join('\n') + '\n',
  );
  fs.writeFileSync(
    worktree,
    ['intro-1', 'intro-2', 'intro-3', 'alpha', 'beta-edited', 'anchor', 'omega'].join('\n') + '\n',
  );
  fs.writeFileSync(
    crlfWorktree,
    ['intro-1', 'intro-2', 'intro-3', 'alpha', 'beta-edited', 'anchor', 'omega'].join('\r\n') + '\r\n',
  );
  fs.writeFileSync(empty, '');

  // `alpha` moved from line 1 -> line 4
  assert.equal(await mapFileLine(snapshot, worktree, 1), 4);
  // `anchor` moved from line 5 -> line 6 (+3 at top, -2 net before anchor)
  assert.equal(await mapFileLine(snapshot, worktree, 5), 6);
  // `omega` moved from line 6 -> line 7
  assert.equal(await mapFileLine(snapshot, worktree, 6), 7);
  // Batch mapping produces identical results in a single git invocation
  assert.deepEqual(await mapFileLines(snapshot, worktree, [1, 5, 6]), [4, 6, 7]);
  // CRLF-vs-LF mismatch still preserves exact line offsets instead of collapsing into one hunk
  assert.deepEqual(await mapFileLines(snapshot, crlfWorktree, [1, 5, 6]), [4, 6, 7]);
  // Same file returns input line directly
  assert.equal(await mapFileLine(worktree, worktree, 5), 5);
  // Empty placeholder file always anchors at line 1 instead of jumping to EOF
  assert.equal(await mapFileLine(empty, worktree, 1), 1);
});
