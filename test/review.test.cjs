'use strict';

/**
 * Headless tests for `out/core/review.js` and `changedFilesWithSignatures`.
 *
 * Covers GitHub-style "Viewed" fingerprinting, automatic invalidation on
 * working-tree edits or subsequent commits, compacted directory tree building,
 * and next-unviewed navigation.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { changedFilesWithSignatures } = require('../out/core/git.js');
const {
  buildFileFingerprint,
  buildFileTree,
  computeWorktreeStamp,
  flattenTreeFiles,
  pickNextUnviewedFile,
  pruneHighlights,
  pruneViewedMarks,
  reconcileViewedMarks,
  sanitizeHighlightMap,
  sanitizeViewedMap,
} = require('../out/core/review.js');
const { cleanup, commitFile, createRepo, git, writeFile } = require('./fixtures/make-repo.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exdiff-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test('computeWorktreeStamp hashes file content and handles missing files', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sample.txt');

  assert.equal(await computeWorktreeStamp(file), 'missing');

  fs.writeFileSync(file, 'hello\n', 'utf8');
  const first = await computeWorktreeStamp(file);
  assert.match(first, /^f:[0-9a-f]{40}$/);

  // Rewriting identical bytes keeps the exact same stamp (no false invalidation).
  fs.writeFileSync(file, 'hello\n', 'utf8');
  assert.equal(await computeWorktreeStamp(file), first);

  // Any real content edit immediately produces a different stamp.
  fs.writeFileSync(file, 'hello world\n', 'utf8');
  assert.notEqual(await computeWorktreeStamp(file), first);

  // Directories are not files.
  assert.equal(await computeWorktreeStamp(dir), 'missing');
});

test('reconcileViewedMarks auto-invalidates modified files while preserving untouched ones', () => {
  const stored = {
    'a.ts': { fingerprint: 'sig-a-v1|wt:f:111', viewedAt: 100 },
    'b.ts': { fingerprint: 'sig-b-v1|wt:f:222', viewedAt: 200 },
    'stashed.ts': { fingerprint: 'sig-s-v1|wt:f:333', viewedAt: 300 },
  };
  const current = new Map([
    ['a.ts', 'sig-a-v1|wt:f:999'], // working-tree edited
    ['b.ts', 'sig-b-v1|wt:f:222'], // untouched
    ['c.ts', 'sig-c-v1|wt:f:444'], // newly added, never viewed
  ]);

  const result = reconcileViewedMarks(stored, current);
  assert.equal(result.changed, true);
  assert.deepEqual(result.invalidated, ['a.ts']);
  assert.equal(result.viewed['a.ts'], undefined);
  assert.deepEqual(result.viewed['b.ts'], stored['b.ts']);
  assert.deepEqual(result.viewed['stashed.ts'], stored['stashed.ts']);

  // Second reconciliation with no further changes is a clean no-op.
  const second = reconcileViewedMarks(result.viewed, current);
  assert.equal(second.changed, false);
  assert.deepEqual(second.invalidated, []);
});

test('pruneViewedMarks keeps the most recent entries and sanitizeViewedMap filters invalid data', () => {
  const map = {
    old: { fingerprint: 'fp-1', viewedAt: 10 },
    mid: { fingerprint: 'fp-2', viewedAt: 20 },
    newest: { fingerprint: 'fp-3', viewedAt: 30 },
  };
  const pruned = pruneViewedMarks(map, 2);
  assert.deepEqual(Object.keys(pruned).sort(), ['mid', 'newest']);

  assert.deepEqual(sanitizeViewedMap(null), {});
  assert.deepEqual(sanitizeViewedMap(['bad']), {});
  assert.deepEqual(
    sanitizeViewedMap({
      ok: { fingerprint: 'abc', viewedAt: 42 },
      missingFp: { viewedAt: 10 },
      emptyFp: { fingerprint: '', viewedAt: 10 },
      badTime: { fingerprint: 'def', viewedAt: Number.NaN },
    }),
    {
      ok: { fingerprint: 'abc', viewedAt: 42 },
      badTime: { fingerprint: 'def', viewedAt: 0 },
    },
  );
});

test('buildFileTree compacts single-child folders and sorts folders before files', () => {
  const mk = (newPath) => ({ status: 'M', newPath, additions: 1, deletions: 0 });
  const files = [
    mk('README.md'),
    mk('src/core/deep/alpha.ts'),
    mk('src/core/deep/beta.ts'),
    mk('src/ui/panel.ts'),
    mk('a.txt'),
  ];

  const tree = buildFileTree(files);
  assert.equal(tree.length, 3);
  assert.equal(tree[0].kind, 'folder');
  assert.equal(tree[0].name, 'src');
  assert.equal(tree[1].kind, 'file');
  assert.equal(tree[1].name, 'a.txt');
  assert.equal(tree[2].kind, 'file');
  assert.equal(tree[2].name, 'README.md');

  const src = tree[0];
  assert.equal(src.children.length, 2);
  // `src/core/deep` has no files in `core`, so `core` and `deep` compact into `core/deep`.
  assert.equal(src.children[0].kind, 'folder');
  assert.equal(src.children[0].name, 'core/deep');
  assert.equal(src.children[0].relDir, 'src/core/deep');
  assert.deepEqual(
    src.children[0].files.map((file) => file.newPath),
    ['src/core/deep/alpha.ts', 'src/core/deep/beta.ts'],
  );

  assert.equal(src.children[1].kind, 'folder');
  assert.equal(src.children[1].name, 'ui');

  assert.deepEqual(
    flattenTreeFiles(tree).map((file) => file.newPath),
    [
      'src/core/deep/alpha.ts',
      'src/core/deep/beta.ts',
      'src/ui/panel.ts',
      'a.txt',
      'README.md',
    ],
  );
});

test('pickNextUnviewedFile advances after the current file and wraps around', () => {
  const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((newPath) => ({
    status: 'M',
    newPath,
    additions: 1,
    deletions: 0,
  }));
  const viewed = new Set(['b.ts']);
  const isViewed = (p) => viewed.has(p);

  assert.equal(pickNextUnviewedFile(files, isViewed)?.newPath, 'a.ts');
  assert.equal(pickNextUnviewedFile(files, isViewed, 'a.ts')?.newPath, 'c.ts');
  assert.equal(pickNextUnviewedFile(files, isViewed, 'd.ts')?.newPath, 'a.ts');

  viewed.add('a.ts');
  viewed.add('c.ts');
  viewed.add('d.ts');
  assert.equal(pickNextUnviewedFile(files, isViewed, 'a.ts'), null);
});

test('real Git workflow invalidates viewed mark on working-tree edit and on follow-up commit', async (t) => {
  const repo = await createRepo();
  t.after(() => cleanup(repo));

  commitFile(repo, 'a.txt', 'a-base\n', 'base: a');
  commitFile(repo, 'b.txt', 'b-base\n', 'base: b');
  const baseSha = git(repo, ['rev-parse', 'HEAD']).trim();

  writeFile(repo, 'a.txt', 'a-v1\n');
  writeFile(repo, 'b.txt', 'b-v1\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'feat: update a and b']);
  const head1 = git(repo, ['rev-parse', 'HEAD']).trim();

  const snapshotMarks = async (headSha) => {
    const { files, signatures } = await changedFilesWithSignatures(repo.repoInfo, baseSha, headSha);
    const fps = new Map();
    for (const file of files) {
      const stamp = await computeWorktreeStamp(path.join(repo.dir, file.newPath));
      fps.set(file.newPath, buildFileFingerprint(signatures.get(file.newPath), stamp));
    }
    return fps;
  };

  // Mark both a.txt and b.txt as viewed.
  const initialFps = await snapshotMarks(head1);
  let viewed = {
    'a.txt': { fingerprint: initialFps.get('a.txt'), viewedAt: 1 },
    'b.txt': { fingerprint: initialFps.get('b.txt'), viewedAt: 2 },
  };

  // 1. Uncommitted edit to a.txt on disk invalidates ONLY a.txt.
  writeFile(repo, 'a.txt', 'a-v2-uncommitted\n');
  const afterEditFps = await snapshotMarks(head1);
  const afterEdit = reconcileViewedMarks(viewed, afterEditFps);
  assert.deepEqual(afterEdit.invalidated, ['a.txt']);
  assert.equal(afterEdit.viewed['a.txt'], undefined);
  assert.ok(afterEdit.viewed['b.txt'], 'untouched b.txt must stay viewed');

  // Re-mark a.txt, then commit a new change to a.txt only.
  viewed = {
    ...afterEdit.viewed,
    'a.txt': { fingerprint: afterEditFps.get('a.txt'), viewedAt: 3 },
  };
  writeFile(repo, 'a.txt', 'a-v3-committed\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-m', 'feat: refine a']);
  const head2 = git(repo, ['rev-parse', 'HEAD']).trim();

  // 2. New commit invalidates ONLY a.txt; b.txt stays viewed across commits.
  const afterCommitFps = await snapshotMarks(head2);
  const afterCommit = reconcileViewedMarks(viewed, afterCommitFps);
  assert.deepEqual(afterCommit.invalidated, ['a.txt']);
  assert.equal(afterCommit.viewed['a.txt'], undefined);
  assert.ok(afterCommit.viewed['b.txt'], 'untouched b.txt must remain viewed after new commit');
});

test('sanitizeHighlightMap and pruneHighlights keep highlights across edits, migrate renames and drop disappeared files', () => {
  const sanitized = sanitizeHighlightMap({
    'big.ts': { highlightedAt: 100 },
    'old.ts': { highlightedAt: 200 },
    'gone.ts': { highlightedAt: Number.NaN },
    invalid: null,
  });
  assert.deepEqual(sanitized, {
    'big.ts': { highlightedAt: 100 },
    'old.ts': { highlightedAt: 200 },
    'gone.ts': { highlightedAt: 0 },
  });

  const files = [
    { status: 'M', newPath: 'big.ts', additions: 99, deletions: 10 },
    { status: 'R', oldPath: 'old.ts', newPath: 'renamed.ts', additions: 2, deletions: 1 },
  ];
  const pruned = pruneHighlights(sanitized, files);
  assert.equal(pruned.changed, true);
  assert.deepEqual(pruned.highlights, {
    'big.ts': { highlightedAt: 100 },
    'renamed.ts': { highlightedAt: 200 },
  });

  // Running again with the same file list is a no-op (highlights never expire on edits).
  const again = pruneHighlights(pruned.highlights, files);
  assert.equal(again.changed, false);
  assert.deepEqual(again.highlights, pruned.highlights);
});
