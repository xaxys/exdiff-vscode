'use strict';

/**
 * Headless tests for `out/core/state.js`, `out/core/worktree.js`, and
 * `resolveBase(..., 'auto')` integration with `<gitdir>/exdiff-state.json`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { resolveBase, resolveRepo, revParse } = require('../out/core/git.js');
const { CancelledError, isCancelledError } = require('../out/core/types.js');
const {
  clearReviewBaseHint,
  readRepoState,
  stateFilePath,
  writeReviewBaseHint,
} = require('../out/core/state.js');
const {
  addReviewWorktree,
  checkoutLocal,
  defaultReviewWorktreePath,
  fetchPullRequestHead,
  fetchRemoteBranch,
  isGitHubRemoteUrl,
  isWorktreeDirty,
  listRemotes,
  listWorktrees,
  parsePullRequestInput,
  parseRepoSlugFromRemoteUrl,
  parseWorktreeListPorcelain,
  pickPreferredRemote,
  removeReviewWorktree,
  resolveReviewWorktreeRoot,
  sanitizeWorktreeSlug,
  updateReviewWorktree,
} = require('../out/core/worktree.js');

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_EDITOR: 'true' },
  }).trim();
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parsePullRequestInput parses numbers, #num, PR-num, and GitHub URLs', () => {
  assert.deepEqual(parsePullRequestInput('123'), { number: 123 });
  assert.deepEqual(parsePullRequestInput('#42'), { number: 42 });
  assert.deepEqual(parsePullRequestInput('PR-7'), { number: 7 });
  assert.deepEqual(parsePullRequestInput('pr #99'), { number: 99 });
  assert.deepEqual(
    parsePullRequestInput('https://github.com/xaxys/exdiff-vscode/pull/55/files'),
    { number: 55, repoSlug: 'xaxys/exdiff-vscode' },
  );
  assert.equal(parsePullRequestInput('0'), null);
  assert.equal(parsePullRequestInput('origin/main'), null);
  assert.equal(parsePullRequestInput('feat/123'), null);
  assert.equal(parsePullRequestInput(''), null);
});

test('parseRepoSlugFromRemoteUrl, isGitHubRemoteUrl, and pickPreferredRemote handle HTTPS/SSH remotes', () => {
  assert.equal(parseRepoSlugFromRemoteUrl('https://github.com/octocat/hello.git'), 'octocat/hello');
  assert.equal(parseRepoSlugFromRemoteUrl('git@github.com:octocat/hello.git'), 'octocat/hello');
  assert.equal(parseRepoSlugFromRemoteUrl('ssh://git@github.corp.local/team/app'), 'team/app');
  assert.equal(parseRepoSlugFromRemoteUrl('/local/bare.git'), null);

  assert.equal(isGitHubRemoteUrl('git@github.com:octocat/hello.git'), true);
  assert.equal(isGitHubRemoteUrl('https://github.enterprise.internal/a/b'), true);
  assert.equal(isGitHubRemoteUrl('https://gitlab.com/a/b.git'), false);

  const remotes = [
    { name: 'fork', url: 'git@github.com:me/app.git' },
    { name: 'upstream', url: 'https://github.com/org/app.git' },
    { name: 'origin', url: 'https://github.com/team/app.git' },
  ];
  assert.equal(pickPreferredRemote(remotes, 'org/app').name, 'upstream');
  assert.equal(pickPreferredRemote(remotes).name, 'origin');
  assert.equal(pickPreferredRemote([remotes[0], remotes[1]]).name, 'upstream');
  assert.equal(pickPreferredRemote([]), null);
});

test('parseWorktreeListPorcelain parses main, linked, detached, locked, and prunable entries', () => {
  const sample = [
    'worktree /tmp/my repo',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /tmp/my repo-review-pr-12',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked reason',
    '',
    'worktree /tmp/gone',
    'HEAD 3333333333333333333333333333333333333333',
    'branch refs/heads/old',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n');

  const parsed = parseWorktreeListPorcelain(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].isMain, true);
  assert.equal(parsed[0].branch, 'main');
  assert.equal(parsed[1].isMain, false);
  assert.equal(parsed[1].detached, true);
  assert.equal(parsed[1].locked, true);
  assert.equal(parsed[1].branch, null);
  assert.equal(parsed[2].prunable, true);
  assert.equal(parsed[2].branch, 'old');
});

test('sanitizeWorktreeSlug, resolveReviewWorktreeRoot, and defaultReviewWorktreePath build safe paths', () => {
  assert.equal(sanitizeWorktreeSlug('feat/foo bar#12'), 'feat-foo-bar-12');
  assert.equal(sanitizeWorktreeSlug('CON'), 'wt-CON');
  assert.equal(sanitizeWorktreeSlug('...'), 'review');

  const repo = {
    root: path.resolve('/work/my-app'),
    commondir: path.resolve('/work/my-app/.git'),
    gitdir: path.resolve('/work/my-app/.git'),
  };
  assert.equal(resolveReviewWorktreeRoot(repo, ''), path.dirname(repo.root));
  assert.equal(
    resolveReviewWorktreeRoot(repo, '${repoParent}/reviews/${repoName}'),
    path.join(path.dirname(repo.root), 'reviews', 'my-app'),
  );
  assert.equal(
    defaultReviewWorktreePath(repo, '', 'pr-42'),
    path.join(path.dirname(repo.root), 'my-app-review-pr-42'),
  );
});

test('worktree lifecycle + exdiff-state.json keeps git status clean and drives resolveBase("auto")', async () => {
  const root = makeTempDir('exdiff-wt-');
  const mainDir = path.join(root, 'repo');
  const wtDir = path.join(root, 'repo-review-pr-42');
  fs.mkdirSync(mainDir, { recursive: true });

  try {
    runGit(mainDir, ['init', '-b', 'main']);
    runGit(mainDir, ['config', 'user.email', 'test@example.com']);
    runGit(mainDir, ['config', 'user.name', 'Test']);

    fs.writeFileSync(path.join(mainDir, 'app.txt'), 'v1\n');
    runGit(mainDir, ['add', '-A']);
    runGit(mainDir, ['commit', '-m', 'init']);

    // Create release/2.0 branch and commit a base change on it.
    runGit(mainDir, ['checkout', '-b', 'release/2.0']);
    fs.writeFileSync(path.join(mainDir, 'app.txt'), 'v2-release\n');
    runGit(mainDir, ['commit', '-am', 'release base']);
    const releaseSha = runGit(mainDir, ['rev-parse', 'HEAD']);

    // Create a PR branch off release/2.0 with 2 commits, plus an intermediate
    // branch 1 commit behind PR tip (which would fool pure nearestBranchFork!).
    runGit(mainDir, ['checkout', '-b', 'pr-42']);
    fs.writeFileSync(path.join(mainDir, 'app.txt'), 'v2-step1\n');
    runGit(mainDir, ['commit', '-am', 'pr step 1']);
    runGit(mainDir, ['branch', 'stacked-intermediate']);
    fs.writeFileSync(path.join(mainDir, 'app.txt'), 'v2-step2\n');
    runGit(mainDir, ['commit', '-am', 'pr step 2']);
    const prSha = runGit(mainDir, ['rev-parse', 'HEAD']);

    runGit(mainDir, ['checkout', 'main']);

    const mainRepo = await resolveRepo(mainDir);
    assert.ok(mainRepo);

    // Add detached review worktree and save exdiff-state.json inside its private gitdir.
    await addReviewWorktree(mainRepo, wtDir, prSha, { detach: true });
    const wtRepo = await resolveRepo(wtDir);
    assert.ok(wtRepo);
    assert.notEqual(path.resolve(wtRepo.gitdir), path.resolve(wtRepo.commondir));

    // Preserve unknown keys alongside `review` in exdiff-state.json.
    fs.writeFileSync(
      stateFilePath(wtRepo),
      JSON.stringify({ version: 1, customFutureField: { ok: true } }),
      'utf8',
    );
    await writeReviewBaseHint(wtRepo, {
      baseRef: 'release/2.0',
      headSha: prSha,
      branch: null,
      label: 'PR #42',
      updatedAt: Date.now(),
    });

    const state = await readRepoState(wtRepo);
    assert.equal(state.review?.baseRef, 'release/2.0');
    assert.deepEqual(state.customFutureField, { ok: true });

    // `git status` in the worktree must remain 100% clean.
    assert.equal(await isWorktreeDirty(wtDir), false);

    // `resolveBase(..., 'auto')` must pick `release/2.0` (not `stacked-intermediate`!).
    const resolved = await resolveBase(wtRepo, 'auto');
    assert.ok(resolved);
    assert.equal(resolved.ref, 'release/2.0');
    assert.equal(resolved.sha, releaseSha);

    // Updating the worktree and clearing the hint must preserve other keys.
    await updateReviewWorktree(wtDir, prSha);
    await clearReviewBaseHint(wtRepo);
    const afterClear = await readRepoState(wtRepo);
    assert.equal(afterClear.review, undefined);
    assert.deepEqual(afterClear.customFutureField, { ok: true });

    // Linked worktree shows up in listWorktrees and disappears cleanly on removeReviewWorktree.
    const listed = await listWorktrees(mainRepo);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].isMain, true);
    assert.equal(listed[1].isMain, false);

    await removeReviewWorktree(mainRepo, wtDir);
    const afterRemove = await listWorktrees(mainRepo);
    assert.equal(afterRemove.length, 1);

    // Local checkout in main repo: hint applies while on detached PR commit and
    // auto-expires as soon as the user checks out back to `main`.
    await checkoutLocal(mainRepo, { commitOrRef: prSha });
    await writeReviewBaseHint(mainRepo, {
      baseRef: 'release/2.0',
      headSha: prSha,
      branch: null,
      label: 'PR #42',
      updatedAt: Date.now(),
    });
    const localResolved = await resolveBase(mainRepo, 'auto');
    assert.equal(localResolved?.ref, 'release/2.0');
    assert.equal(localResolved?.sha, releaseSha);

    await checkoutLocal(mainRepo, { branchName: 'main', commitOrRef: 'main' });
    const backOnMain = await resolveBase(mainRepo, 'auto');
    assert.notEqual(backOnMain?.ref, 'release/2.0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fetchPullRequestHead and fetchRemoteBranch work against a real Git remote with pull/<num>/head', async () => {
  const root = makeTempDir('exdiff-pr-fetch-');
  const bareDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const cloneDir = path.join(root, 'clone');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });

  try {
    runGit(bareDir, ['init', '--bare', '-b', 'main']);
    runGit(seedDir, ['init', '-b', 'main']);
    runGit(seedDir, ['config', 'user.email', 'test@example.com']);
    runGit(seedDir, ['config', 'user.name', 'Test']);

    fs.writeFileSync(path.join(seedDir, 'f.txt'), 'main\n');
    runGit(seedDir, ['add', '-A']);
    runGit(seedDir, ['commit', '-m', 'main init']);
    runGit(seedDir, ['remote', 'add', 'origin', bareDir]);
    runGit(seedDir, ['push', '-u', 'origin', 'main']);

    // Clone with --single-branch to verify fetchRemoteBranch works even on single-branch clones.
    runGit(root, ['clone', '--single-branch', '--branch', 'main', bareDir, cloneDir]);

    // Push a new target branch `release/1.0` and a simulated GitHub `refs/pull/77/head`.
    runGit(seedDir, ['checkout', '-b', 'release/1.0']);
    fs.writeFileSync(path.join(seedDir, 'f.txt'), 'release\n');
    runGit(seedDir, ['commit', '-am', 'release commit']);
    const expectedBaseSha = runGit(seedDir, ['rev-parse', 'HEAD']);
    runGit(seedDir, ['push', 'origin', 'release/1.0']);

    runGit(seedDir, ['checkout', '-b', 'pr-branch']);
    fs.writeFileSync(path.join(seedDir, 'f.txt'), 'pr-change\n');
    runGit(seedDir, ['commit', '-am', 'pr commit']);
    const expectedPrSha = runGit(seedDir, ['rev-parse', 'HEAD']);
    runGit(seedDir, ['push', 'origin', 'HEAD:refs/pull/77/head']);

    const cloneRepo = await resolveRepo(cloneDir);
    assert.ok(cloneRepo);

    const remotes = await listRemotes(cloneRepo);
    assert.equal(remotes.length, 1);
    assert.equal(remotes[0].name, 'origin');

    const fetchedPrSha = await fetchPullRequestHead(cloneRepo, 'origin', 77);
    assert.equal(fetchedPrSha, expectedPrSha);

    const fetchedBaseSha = await fetchRemoteBranch(cloneRepo, 'origin', 'release/1.0');
    assert.equal(fetchedBaseSha, expectedBaseSha);
    assert.equal(await revParse(cloneRepo, 'origin/release/1.0'), expectedBaseSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('addReviewWorktree rejects cleanly on pre-aborted signal without creating directory', async () => {
  const root = makeTempDir('exdiff-wt-cancel-');
  const mainDir = path.join(root, 'repo');
  const wtDir = path.join(root, 'repo-review-cancel');
  fs.mkdirSync(mainDir, { recursive: true });

  try {
    runGit(mainDir, ['init', '-b', 'main']);
    runGit(mainDir, ['config', 'user.email', 'test@example.com']);
    runGit(mainDir, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(mainDir, 'a.txt'), 'a\n');
    runGit(mainDir, ['add', '-A']);
    runGit(mainDir, ['commit', '-m', 'init']);
    const head = runGit(mainDir, ['rev-parse', 'HEAD']);

    const repo = await resolveRepo(mainDir);
    assert.ok(repo);

    const preAborted = new AbortController();
    preAborted.abort();

    await assert.rejects(
      () => addReviewWorktree(repo, wtDir, head, { detach: true, signal: preAborted.signal }),
      (error) => error instanceof CancelledError && isCancelledError(error),
    );
    assert.equal(fs.existsSync(wtDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
