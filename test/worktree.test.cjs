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

const { currentBranch, resolveBase, resolveRepo, revParse } = require('../out/core/git.js');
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
  parseRemoteBranchRef,
  parseRepoSlugFromRemoteUrl,
  parseWorktreeListPorcelain,
  pickPreferredRemote,
  refExists,
  removeReviewWorktree,
  resolveBranchCheckoutPlan,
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

test('parseRemoteBranchRef splits remote/branch pairs including nested branch names and slash remotes', () => {
  const remotes = [
    { name: 'origin', url: 'https://github.com/org/repo.git' },
    { name: 'team/upstream', url: 'https://github.com/team/repo.git' },
  ];
  assert.deepEqual(parseRemoteBranchRef('origin/feat/login', remotes), {
    remoteName: 'origin',
    branchName: 'feat/login',
    remoteRef: 'refs/remotes/origin/feat/login',
  });
  assert.deepEqual(parseRemoteBranchRef('refs/remotes/team/upstream/release/1.0', remotes), {
    remoteName: 'team/upstream',
    branchName: 'release/1.0',
    remoteRef: 'refs/remotes/team/upstream/release/1.0',
  });
  assert.equal(parseRemoteBranchRef('origin/HEAD', remotes), null);
  assert.equal(parseRemoteBranchRef('main', remotes), null);
});

test('worktree branch checkout attaches local branches, tracks remote branches, and falls back safely when occupied or diverged', async () => {
  const root = makeTempDir('exdiff-wt-branch-');
  const bareDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const cloneDir = path.join(root, 'clone');
  const wtLocalDir = path.join(root, 'wt-local');
  const wtRemoteDir = path.join(root, 'wt-remote');
  const wtSameDir = path.join(root, 'wt-same');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });

  try {
    runGit(bareDir, ['init', '--bare', '-b', 'main']);
    runGit(seedDir, ['init', '-b', 'main']);
    runGit(seedDir, ['config', 'user.email', 'test@example.com']);
    runGit(seedDir, ['config', 'user.name', 'Test']);

    fs.writeFileSync(path.join(seedDir, 'a.txt'), 'base\n');
    runGit(seedDir, ['add', '-A']);
    runGit(seedDir, ['commit', '-m', 'init']);
    runGit(seedDir, ['remote', 'add', 'origin', bareDir]);
    runGit(seedDir, ['push', '-u', 'origin', 'main']);

    // Remote-only branch `feat/remote-only`.
    runGit(seedDir, ['checkout', '-b', 'feat/remote-only']);
    fs.writeFileSync(path.join(seedDir, 'a.txt'), 'remote-only\n');
    runGit(seedDir, ['commit', '-am', 'remote only']);
    runGit(seedDir, ['push', '-u', 'origin', 'feat/remote-only']);

    // Remote branch `feat/remote-update` for testing updateReviewWorktree.
    runGit(seedDir, ['checkout', 'main']);
    runGit(seedDir, ['checkout', '-b', 'feat/remote-update']);
    fs.writeFileSync(path.join(seedDir, 'a.txt'), 'remote-update\n');
    runGit(seedDir, ['commit', '-am', 'remote update']);
    runGit(seedDir, ['push', '-u', 'origin', 'feat/remote-update']);

    // Remote branch `feat/diverged`.
    runGit(seedDir, ['checkout', 'main']);
    runGit(seedDir, ['checkout', '-b', 'feat/diverged']);
    fs.writeFileSync(path.join(seedDir, 'a.txt'), 'remote-diverged\n');
    runGit(seedDir, ['commit', '-am', 'remote diverged']);
    runGit(seedDir, ['push', '-u', 'origin', 'feat/diverged']);

    // Clone into `cloneDir`.
    runGit(root, ['clone', bareDir, cloneDir]);
    runGit(cloneDir, ['config', 'user.email', 'test@example.com']);
    runGit(cloneDir, ['config', 'user.name', 'Test']);

    // Create an unused local branch `feat/local`.
    runGit(cloneDir, ['checkout', '-b', 'feat/local']);
    fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'local\n');
    runGit(cloneDir, ['commit', '-am', 'local commit']);
    const localSha = runGit(cloneDir, ['rev-parse', 'HEAD']);

    // Create a diverged local branch `feat/diverged` at a different commit than `origin/feat/diverged`.
    runGit(cloneDir, ['checkout', 'main']);
    runGit(cloneDir, ['checkout', '-b', 'feat/diverged']);
    fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'local-diverged\n');
    runGit(cloneDir, ['commit', '-am', 'local diverged']);

    // Stay on `main` in the main repo.
    runGit(cloneDir, ['checkout', 'main']);
    const mainSha = runGit(cloneDir, ['rev-parse', 'HEAD']);

    const repo = await resolveRepo(cloneDir);
    assert.ok(repo);
    assert.equal(await refExists(repo, 'refs/heads/feat/local'), true);
    assert.equal(await refExists(repo, 'refs/remotes/origin/feat/remote-only'), true);
    assert.equal(await refExists(repo, 'refs/heads/does-not-exist'), false);

    const remotes = await listRemotes(repo);
    let worktrees = await listWorktrees(repo);

    // 1. Unused local branch attaches directly to the branch (NOT detached).
    const localPlan = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: localSha, localBranchName: 'feat/local' },
      wtLocalDir,
      worktrees,
    );
    assert.deepEqual(localPlan, { kind: 'local-branch', branchName: 'feat/local' });

    await addReviewWorktree(repo, wtLocalDir, localPlan.branchName, { detach: false });
    const wtLocalRepo = await resolveRepo(wtLocalDir);
    assert.ok(wtLocalRepo);
    assert.equal(await currentBranch(wtLocalRepo), 'feat/local');

    // 2. Reusing the SAME worktree still plans `local-branch` (not self-occupied).
    worktrees = await listWorktrees(repo);
    const sameWtPlan = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: localSha, localBranchName: 'feat/local' },
      wtLocalDir,
      worktrees,
    );
    assert.deepEqual(sameWtPlan, { kind: 'local-branch', branchName: 'feat/local' });

    // 3. Branch already checked out in the main repo (`main`) falls back to detach with `branch-in-use`.
    const inUsePlan = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: mainSha, localBranchName: 'main' },
      wtSameDir,
      worktrees,
    );
    assert.equal(inUsePlan.kind, 'detach');
    assert.equal(inUsePlan.detachReason, 'branch-in-use');
    assert.equal(inUsePlan.requestedBranch, 'main');
    assert.equal(path.resolve(inUsePlan.occupiedByPath), path.resolve(cloneDir));

    // 4. Remote-only branch creates a real local tracking branch in the new worktree.
    const remoteOnlySha = await revParse(repo, 'origin/feat/remote-only');
    const remoteOnlyRef = parseRemoteBranchRef('origin/feat/remote-only', remotes);
    const trackPlan = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: remoteOnlySha, remoteBranch: remoteOnlyRef },
      wtRemoteDir,
      worktrees,
    );
    assert.deepEqual(trackPlan, {
      kind: 'track-remote',
      branchName: 'feat/remote-only',
      remoteRef: 'refs/remotes/origin/feat/remote-only',
    });

    await addReviewWorktree(repo, wtRemoteDir, trackPlan.remoteRef, {
      createBranch: trackPlan.branchName,
      track: true,
    });
    const wtRemoteRepo = await resolveRepo(wtRemoteDir);
    assert.ok(wtRemoteRepo);
    assert.equal(await currentBranch(wtRemoteRepo), 'feat/remote-only');
    assert.equal(runGit(wtRemoteDir, ['rev-parse', '--abbrev-ref', '@{u}']), 'origin/feat/remote-only');

    // 5. Updating an existing worktree to another remote branch creates & attaches the tracking branch.
    const remoteUpdateSha = await revParse(repo, 'origin/feat/remote-update');
    const remoteUpdateRef = parseRemoteBranchRef('origin/feat/remote-update', remotes);
    worktrees = await listWorktrees(repo);
    const updatePlan = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: remoteUpdateSha, remoteBranch: remoteUpdateRef },
      wtRemoteDir,
      worktrees,
    );
    assert.deepEqual(updatePlan, {
      kind: 'track-remote',
      branchName: 'feat/remote-update',
      remoteRef: 'refs/remotes/origin/feat/remote-update',
    });
    await updateReviewWorktree(wtRemoteDir, updatePlan.remoteRef, {
      createBranch: updatePlan.branchName,
      track: true,
    });
    assert.equal(await currentBranch(wtRemoteRepo), 'feat/remote-update');
    assert.equal(runGit(wtRemoteDir, ['rev-parse', '--abbrev-ref', '@{u}']), 'origin/feat/remote-update');

    // 6. Remote branch whose local twin now exists at the exact same SHA (unused) attaches local branch.
    worktrees = await listWorktrees(repo);
    const reuseLocalFromRemote = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: remoteOnlySha, remoteBranch: remoteOnlyRef },
      wtSameDir,
      worktrees,
    );
    assert.deepEqual(reuseLocalFromRemote, { kind: 'local-branch', branchName: 'feat/remote-only' });

    // 7. Remote branch whose local twin points to a different commit falls back to detach safely.
    const remoteDivergedSha = await revParse(repo, 'origin/feat/diverged');
    const remoteDivergedRef = parseRemoteBranchRef('origin/feat/diverged', remotes);
    const divergedPlan = await resolveBranchCheckoutPlan(
      repo,
      { commitSha: remoteDivergedSha, remoteBranch: remoteDivergedRef },
      wtSameDir,
      worktrees,
    );
    assert.equal(divergedPlan.kind, 'detach');
    assert.equal(divergedPlan.detachReason, 'local-branch-diverged');
    assert.equal(divergedPlan.requestedBranch, 'feat/diverged');

    // 8. `checkoutLocal` also supports creating a tracking branch directly.
    await checkoutLocal(repo, {
      createBranch: 'feat/local-track-test',
      track: true,
      commitOrRef: 'refs/remotes/origin/feat/diverged',
    });
    assert.equal(await currentBranch(repo), 'feat/local-track-test');
    assert.equal(runGit(cloneDir, ['rev-parse', '--abbrev-ref', '@{u}']), 'origin/feat/diverged');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
