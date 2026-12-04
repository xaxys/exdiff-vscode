import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { ExDiffConfig, RefInfo, RepoInfo } from '../core/types';
import { headSha, resolveRepo, revParse } from '../core/git';
import { collectRefs } from '../core/refs';
import { clearReviewBaseHint, writeReviewBaseHint } from '../core/state';
import {
  addReviewWorktree,
  checkoutLocal,
  defaultReviewWorktreePath,
  fetchAllRemotes,
  fetchPullRequestHead,
  fetchRemoteBranch,
  isWorktreeDirty,
  listGitHubPullRequests,
  listRemotes,
  listWorktrees,
  parsePullRequestInput,
  parseRemoteBranchRef,
  pickPreferredRemote,
  pruneWorktrees,
  refExists,
  removeReviewWorktree,
  resolveBranchCheckoutPlan,
  sanitizeWorktreeSlug,
  updateReviewWorktree,
  viewGitHubPullRequest,
  type BranchCheckoutPlan,
  type PullRequestSummary,
  type RemoteBranchRef,
  type RemoteInfo,
  type WorktreeInfo,
} from '../core/worktree';
import type { ChangesView } from './changesView';
import { errorMessage, info, isCancellation, warn } from './errors';
import type { UiHost } from './host';
import { withExProgress } from './progress';
import { resolveActiveRepo } from './repo';
import { normalize } from './snapshots';
import type { WorktreeNode, WorktreesView } from './worktreesView';

type TargetSelection =
  | { kind: 'pr'; number: number; repoSlug?: string; summary?: PullRequestSummary }
  | { kind: 'ref'; ref: RefInfo }
  | { kind: 'custom'; revision: string };

interface TargetPickItem extends vscode.QuickPickItem {
  selection?: TargetSelection;
}

interface ResolvedReviewTarget {
  /** Commit SHA to check out. */
  commitSha: string;
  /** Local branch name if checking out an existing local branch. */
  localBranchName?: string;
  /** Remote-tracking branch details if checking out a remote branch. */
  remoteBranch?: RemoteBranchRef;
  /** Short slug used for default worktree naming (e.g. `pr-123` or `feat-foo`). */
  slug: string;
  /** Human-readable label shown in notifications and `exdiff-state.json`. */
  displayLabel: string;
  /** Base ref to record (`'auto'` means use pure auto-detection). */
  baseRef: string;
}

/**
 * Interactive "Checkout PR / Branch for Review…" flow:
 * 1. Fuzzy-pick a GitHub PR (number/URL or open PR list via `gh`), remote branch,
 *    local branch, tag, or custom revision.
 * 2. Resolve the target commit and base ref (auto-detected for PRs when `gh` is
 *    available, or selectable via the same fuzzy picker).
 * 3. Check out into a new/existing Git worktree or directly in the current repo.
 * 4. Record the base ref hint in `<gitdir>/exdiff-state.json` (zero `git status`
 *    pollution) and open the worktree in a new or current window.
 */
export async function checkoutForReview(
  host: UiHost,
  changesView: ChangesView,
  worktreesView?: WorktreesView,
): Promise<void> {
  const cfg = host.getConfig();
  const repo = await resolveActiveRepo(cfg);
  if (!repo) {
    await warn(vscode.l10n.t('ExDiff: Current file is not in a Git repository'));
    return;
  }

  const selection = await pickReviewTarget(repo, cfg);
  if (!selection) return;

  const resolved = await resolveReviewTarget(repo, cfg, selection);
  if (!resolved) return;

  const mode = await pickCheckoutMode(resolved.displayLabel);
  if (!mode) return;

  if (mode === 'worktree') {
    await executeWorktreeReview(repo, cfg, resolved, worktreesView);
  } else {
    await executeLocalReview(repo, cfg, changesView, resolved);
  }
}

/** Lists linked Git worktrees so the user can open, remove, or prune them. */
export async function manageWorktrees(
  host: UiHost,
  worktreesView?: WorktreesView,
): Promise<void> {
  const cfg = host.getConfig();
  const repo = await resolveActiveRepo(cfg);
  if (!repo) {
    await warn(vscode.l10n.t('ExDiff: Current file is not in a Git repository'));
    return;
  }

  const worktrees = await listWorktrees(repo, cfg.gitPath);
  const linked = worktrees.filter((wt) => !wt.isMain);
  if (linked.length === 0) {
    await info(vscode.l10n.t('ExDiff: No linked Git worktrees found for this repository'));
    return;
  }

  const currentRoot = normalize(repo.root);
  const dirtyFlags = await Promise.all(
    linked.map(async (wt) => (wt.prunable ? false : await isWorktreeDirty(wt.path, cfg.gitPath))),
  );

  interface WorktreePickItem extends vscode.QuickPickItem {
    worktree?: WorktreeInfo;
    dirty?: boolean;
    isCurrent?: boolean;
    pruneAction?: boolean;
  }

  const items: WorktreePickItem[] = linked.map((wt, index) => {
    const dirty = dirtyFlags[index];
    const isCurrent = normalize(wt.path) === currentRoot;
    const refText = wt.branch
      ? wt.branch
      : wt.detached && wt.head
        ? `detached@${wt.head.slice(0, 7)}`
        : wt.head.slice(0, 7) || vscode.l10n.t('unknown');
    const tags = [
      refText,
      dirty ? vscode.l10n.t('uncommitted changes') : undefined,
      wt.prunable ? vscode.l10n.t('missing on disk') : undefined,
      isCurrent ? vscode.l10n.t('current window') : undefined,
    ].filter(Boolean);

    return {
      label: `$(folder) ${path.basename(wt.path)}`,
      description: tags.join(' · '),
      detail: wt.path,
      worktree: wt,
      dirty,
      isCurrent,
    };
  });

  if (linked.some((wt) => wt.prunable)) {
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push({
      label: vscode.l10n.t('$(clear-all) Prune stale worktree records'),
      description: 'git worktree prune',
      pruneAction: true,
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('Review Worktrees'),
    placeHolder: vscode.l10n.t('Select a worktree to open or remove'),
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (!picked) return;

  if (picked.pruneAction) {
    await pruneWorktrees(repo, cfg.gitPath);
    await worktreesView?.refresh();
    await info(vscode.l10n.t('ExDiff: Pruned stale worktree records'));
    return;
  }

  const wt = picked.worktree;
  if (!wt) return;

  interface ActionItem extends vscode.QuickPickItem {
    action: 'remove' | 'openNew' | 'openCurrent';
  }

  const actions: ActionItem[] = [
    {
      label: vscode.l10n.t('$(trash) Remove Worktree'),
      description: picked.dirty
        ? vscode.l10n.t('Has uncommitted changes — confirmation required')
        : vscode.l10n.t('Runs git worktree remove'),
      action: 'remove',
    },
  ];
  if (!wt.prunable) {
    actions.push(
      {
        label: vscode.l10n.t('$(window) Open in New Window'),
        description: wt.path,
        action: 'openNew',
      },
      {
        label: vscode.l10n.t('$(empty-window) Open in Current Window'),
        description: wt.path,
        action: 'openCurrent',
      },
    );
  }

  const chosen = await vscode.window.showQuickPick(actions, {
    title: path.basename(wt.path),
    placeHolder: vscode.l10n.t('Choose an action for this worktree'),
    ignoreFocusOut: true,
  });
  if (!chosen) return;

  if (chosen.action === 'openNew' || chosen.action === 'openCurrent') {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wt.path), {
      forceNewWindow: chosen.action === 'openNew',
    });
    return;
  }

  await removeWorktreeInteractive(repo, wt, Boolean(picked.dirty), Boolean(picked.isCurrent), cfg, worktreesView);
}

/** Prompts to open a clicked sidebar worktree node in a new or current window. */
export async function openWorktreeNode(node: WorktreeNode): Promise<void> {
  if (node.worktree.prunable || node.isCurrent) return;
  const openChoice = await vscode.window.showQuickPick(
    [
      {
        label: vscode.l10n.t('$(window) Open in New Window'),
        description: node.worktree.path,
        newWindow: true,
      },
      {
        label: vscode.l10n.t('$(empty-window) Open in Current Window'),
        description: node.worktree.path,
        newWindow: false,
      },
    ],
    {
      title: path.basename(node.worktree.path),
      placeHolder: vscode.l10n.t('Choose how to open the review worktree'),
      ignoreFocusOut: true,
    },
  );
  if (!openChoice) return;
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(node.worktree.path), {
    forceNewWindow: openChoice.newWindow,
  });
}

/** Removes a worktree item triggered directly from the Review Worktrees view. */
export async function removeWorktreeNode(
  host: UiHost,
  node: WorktreeNode,
  worktreesView: WorktreesView,
): Promise<void> {
  const cfg = host.getConfig();
  const dirty = node.worktree.prunable
    ? false
    : await isWorktreeDirty(node.worktree.path, cfg.gitPath);
  await removeWorktreeInteractive(
    node.repo,
    node.worktree,
    dirty,
    node.isCurrent,
    cfg,
    worktreesView,
  );
}

async function removeWorktreeInteractive(
  repo: RepoInfo,
  wt: WorktreeInfo,
  dirty: boolean,
  isCurrent: boolean,
  cfg: ExDiffConfig,
  worktreesView?: WorktreesView,
): Promise<void> {
  if (isCurrent) {
    await warn(
      vscode.l10n.t(
        'ExDiff: Cannot remove the worktree currently open in this window. Switch to the main repository window and remove it from there.',
      ),
    );
    return;
  }

  if (wt.prunable) {
    await pruneWorktrees(repo, cfg.gitPath);
    await worktreesView?.refresh();
    await info(vscode.l10n.t('ExDiff: Removed stale worktree record "{0}"', path.basename(wt.path)));
    return;
  }

  const removeLabel = dirty
    ? vscode.l10n.t('Force Remove')
    : vscode.l10n.t('Remove Worktree');
  const confirmMessage = dirty
    ? vscode.l10n.t(
        'Worktree "{0}" has uncommitted changes. Force remove it and discard those changes?',
        wt.path,
      )
    : vscode.l10n.t('Remove Git worktree "{0}"?', wt.path);

  const confirm = await vscode.window.showWarningMessage(
    confirmMessage,
    { modal: true },
    removeLabel,
  );
  if (confirm !== removeLabel) return;

  await withExProgress(
    vscode.l10n.t('Removing worktree "{0}"…', path.basename(wt.path)),
    async (_report, signal) => {
      await removeReviewWorktree(repo, wt.path, { force: dirty, gitPath: cfg.gitPath, signal });
    },
  );
  await worktreesView?.refresh();
  await info(vscode.l10n.t('ExDiff: Removed worktree "{0}"', path.basename(wt.path)));
}

// --- Step 1: Target QuickPick ----------------------------------------------

async function pickReviewTarget(
  repo: RepoInfo,
  cfg: ExDiffConfig,
): Promise<TargetSelection | undefined> {
  const initialRefs = await withExProgress(
    vscode.l10n.t('Reading refs…'),
    async (_report, signal) => filterBranchRefs(await collectRefs(repo, cfg.gitPath, signal)),
  );

  return await new Promise<TargetSelection | undefined>((resolve) => {
    const qp = vscode.window.createQuickPick<TargetPickItem>();
    const fetchButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon('sync'),
      tooltip: vscode.l10n.t('Fetch remotes (git fetch --all --prune)'),
    };

    qp.title = vscode.l10n.t('Checkout PR / Branch for Review');
    qp.placeholder = vscode.l10n.t(
      'Filter branches or type a GitHub PR number / URL (e.g. #123)',
    );
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.ignoreFocusOut = true;
    qp.buttons = [fetchButton];

    let refs: RefInfo[] = initialRefs;
    let prs: PullRequestSummary[] = [];
    let closed = false;
    let settled = false;
    const pickerAbort = new AbortController();

    const finish = (value: TargetSelection | undefined): void => {
      if (settled) return;
      settled = true;
      closed = true;
      pickerAbort.abort();
      qp.dispose();
      resolve(value);
    };

    const rebuild = (): void => {
      if (closed) return;
      qp.items = buildTargetItems(refs, prs, qp.value);
    };

    const loadPrs = (): void => {
      qp.busy = true;
      void listGitHubPullRequests(repo, 30, pickerAbort.signal)
        .then((loaded) => {
          if (closed) return;
          if (loaded) prs = loaded;
          rebuild();
        })
        .catch(() => undefined)
        .finally(() => {
          if (!closed) qp.busy = false;
        });
    };

    qp.onDidChangeValue(() => rebuild());

    qp.onDidTriggerButton(async (button) => {
      if (button !== fetchButton || closed) return;
      qp.busy = true;
      try {
        await fetchAllRemotes(repo, cfg.gitPath, pickerAbort.signal);
        refs = filterBranchRefs(await collectRefs(repo, cfg.gitPath, pickerAbort.signal));
        const refreshedPrs = await listGitHubPullRequests(repo, 30, pickerAbort.signal);
        if (refreshedPrs) prs = refreshedPrs;
      } catch (error) {
        if (!isCancellation(error) && !closed) {
          void warn(vscode.l10n.t('ExDiff: git fetch failed: {0}', errorMessage(error)));
        }
      } finally {
        if (!closed) {
          qp.busy = false;
          rebuild();
        }
      }
    });

    qp.onDidAccept(() => {
      const selected = qp.selectedItems[0];
      if (selected?.selection) {
        finish(selected.selection);
        return;
      }
      const typed = qp.value.trim();
      if (!typed) return;
      const pr = parsePullRequestInput(typed);
      if (pr) {
        finish({ kind: 'pr', number: pr.number, repoSlug: pr.repoSlug });
      } else {
        finish({ kind: 'custom', revision: typed });
      }
    });

    qp.onDidHide(() => finish(undefined));

    rebuild();
    qp.show();
    loadPrs();
  });
}

function filterBranchRefs(refs: RefInfo[]): RefInfo[] {
  return refs.filter(
    (ref) => ref.kind === 'branch' || ref.kind === 'remote' || ref.kind === 'tag' || ref.kind === 'head',
  );
}

function buildTargetItems(
  refs: readonly RefInfo[],
  prs: readonly PullRequestSummary[],
  query: string,
): TargetPickItem[] {
  const items: TargetPickItem[] = [];
  const trimmed = query.trim();
  const parsedPr = parsePullRequestInput(trimmed);

  if (parsedPr) {
    const existing = prs.find((pr) => pr.number === parsedPr.number);
    items.push({
      label: existing
        ? `$(git-pull-request) #${existing.number} ${existing.title}`
        : vscode.l10n.t('$(git-pull-request) GitHub PR #{0}', parsedPr.number),
      description: existing
        ? `${existing.headRefName} → ${existing.baseRefName}`
        : vscode.l10n.t('Fetch pull/{0}/head from remote', parsedPr.number),
      alwaysShow: true,
      selection: {
        kind: 'pr',
        number: parsedPr.number,
        repoSlug: parsedPr.repoSlug,
        summary: existing,
      },
    });
  }

  if (prs.length > 0) {
    items.push({
      label: vscode.l10n.t('Pull Requests'),
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const pr of prs) {
      if (parsedPr && pr.number === parsedPr.number) continue;
      const meta = [
        pr.isDraft ? vscode.l10n.t('Draft') : undefined,
        pr.author,
        `${pr.headRefName} → ${pr.baseRefName}`,
      ].filter(Boolean);
      items.push({
        label: `$(git-pull-request) #${pr.number} ${pr.title}`,
        description: meta.join(' · '),
        detail: pr.url,
        selection: { kind: 'pr', number: pr.number, summary: pr },
      });
    }
  }

  const groups: { title: string; kinds: RefInfo['kind'][] }[] = [
    { title: vscode.l10n.t('Remote branches'), kinds: ['remote'] },
    { title: vscode.l10n.t('Branches'), kinds: ['branch', 'head'] },
    { title: vscode.l10n.t('Tags'), kinds: ['tag'] },
  ];

  for (const group of groups) {
    const matching = refs.filter((ref) => group.kinds.includes(ref.kind));
    if (matching.length === 0) continue;
    items.push({ label: group.title, kind: vscode.QuickPickItemKind.Separator });
    for (const ref of matching) {
      items.push({
        label: `${ref.kind === 'tag' ? '$(tag)' : '$(git-branch)'} ${ref.label}`,
        description: ref.sha.slice(0, 7),
        detail: ref.description,
        selection: { kind: 'ref', ref },
      });
    }
  }

  if (trimmed.length > 0 && !parsedPr) {
    const exactExists = refs.some((ref) => ref.ref === trimmed || ref.label === trimmed);
    if (!exactExists) {
      items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
      items.push({
        label: vscode.l10n.t('$(edit) Use revision "{0}"', trimmed),
        description: vscode.l10n.t('Custom branch, tag, or commit'),
        alwaysShow: true,
        selection: { kind: 'custom', revision: trimmed },
      });
    }
  }

  return items;
}

// --- Step 2: Resolve Commit & Base Ref -------------------------------------

async function resolveReviewTarget(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  selection: TargetSelection,
): Promise<ResolvedReviewTarget | null> {
  if (selection.kind === 'pr') {
    const remotes = await listRemotes(repo, cfg.gitPath);
    const remote = await chooseRemote(remotes, selection.repoSlug);
    if (!remote) {
      await warn(vscode.l10n.t('ExDiff: No Git remote is configured for this repository'));
      return null;
    }

    const fetched = await withExProgress(
      vscode.l10n.t('Fetching GitHub PR #{0}…', selection.number),
      async (report, signal) => {
        let summary = selection.summary ?? null;
        if (!summary) {
          summary = await viewGitHubPullRequest(repo, selection.number, selection.repoSlug, signal);
        }

        report(vscode.l10n.t('Fetching pull/{0}/head from {1}…', selection.number, remote.name));
        const commitSha = await fetchPullRequestHead(
          repo,
          remote.name,
          selection.number,
          cfg.gitPath,
          signal,
        );

        let detectedBaseRef: string | null = null;
        if (summary?.baseRefName) {
          report(vscode.l10n.t('Fetching base branch "{0}"…', summary.baseRefName));
          const fetchedBaseSha = await fetchRemoteBranch(
            repo,
            remote.name,
            summary.baseRefName,
            cfg.gitPath,
            signal,
          );
          if (fetchedBaseSha) {
            detectedBaseRef = `${remote.name}/${summary.baseRefName}`;
          }
        }

        return { commitSha, summary, detectedBaseRef };
      },
    );

    let baseRef = fetched.detectedBaseRef;
    if (!baseRef) {
      // `gh` was unavailable or base branch could not be resolved automatically:
      // ask the user with the same fuzzy ref picker.
      baseRef = await pickReviewBaseRef(
        repo,
        cfg,
        vscode.l10n.t('Select base branch for PR #{0}', selection.number),
      );
      if (!baseRef) return null;
    }

    return {
      commitSha: fetched.commitSha,
      slug: `pr-${selection.number}`,
      displayLabel: fetched.summary?.title
        ? `PR #${selection.number}: ${fetched.summary.title}`
        : `PR #${selection.number}`,
      baseRef,
    };
  }

  const refName = selection.kind === 'ref' ? selection.ref.ref : selection.revision;
  const commitSha = await revParse(repo, refName, cfg.gitPath);
  if (!commitSha) {
    await warn(vscode.l10n.t('ExDiff: Cannot resolve revision "{0}" to a commit', refName));
    return null;
  }

  const baseRef = await pickReviewBaseRef(
    repo,
    cfg,
    vscode.l10n.t('Select base ref for reviewing "{0}"', refName),
  );
  if (!baseRef) return null;

  let localBranchName: string | undefined;
  let remoteBranch: RemoteBranchRef | undefined;

  if (selection.kind === 'ref' && selection.ref.kind === 'branch') {
    localBranchName = refName;
  } else if (selection.kind === 'ref' && selection.ref.kind === 'remote') {
    const remotes = await listRemotes(repo, cfg.gitPath);
    remoteBranch = parseRemoteBranchRef(refName, remotes) ?? undefined;
  } else if (selection.kind === 'custom') {
    if (await refExists(repo, `refs/heads/${refName}`, cfg.gitPath)) {
      localBranchName = refName;
    } else if (await refExists(repo, `refs/remotes/${refName}`, cfg.gitPath)) {
      const remotes = await listRemotes(repo, cfg.gitPath);
      remoteBranch = parseRemoteBranchRef(refName, remotes) ?? undefined;
    }
  }

  const rawSlug = remoteBranch ? remoteBranch.branchName : refName;

  return {
    commitSha,
    ...(localBranchName ? { localBranchName } : {}),
    ...(remoteBranch ? { remoteBranch } : {}),
    slug: sanitizeWorktreeSlug(rawSlug),
    displayLabel: refName,
    baseRef,
  };
}

async function chooseRemote(
  remotes: readonly RemoteInfo[],
  preferredSlug?: string,
): Promise<RemoteInfo | null> {
  if (remotes.length === 0) return null;
  const preferred = pickPreferredRemote(remotes, preferredSlug);
  if (remotes.length === 1 || preferred) return preferred;

  const picked = await vscode.window.showQuickPick(
    remotes.map((remote) => ({
      label: remote.name,
      description: remote.url,
      remote,
    })),
    {
      title: vscode.l10n.t('Select Git Remote'),
      placeHolder: vscode.l10n.t('Choose which remote to fetch the pull request from'),
      ignoreFocusOut: true,
    },
  );
  return picked?.remote ?? null;
}

async function pickReviewBaseRef(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  placeHolder: string,
): Promise<string | null> {
  const refs = filterBranchRefs(await collectRefs(repo, cfg.gitPath));

  interface BasePickItem extends vscode.QuickPickItem {
    value?: string;
    custom?: boolean;
  }

  const items: BasePickItem[] = [
    {
      label: vscode.l10n.t('$(sync) Auto-detect base branch'),
      description: 'auto',
      alwaysShow: true,
      value: 'auto',
    },
    {
      label: vscode.l10n.t('$(edit) Enter a custom revision…'),
      alwaysShow: true,
      custom: true,
    },
  ];

  const groups: { title: string; kinds: RefInfo['kind'][] }[] = [
    { title: vscode.l10n.t('Remote branches'), kinds: ['remote'] },
    { title: vscode.l10n.t('Branches'), kinds: ['branch', 'head'] },
    { title: vscode.l10n.t('Tags'), kinds: ['tag'] },
  ];
  for (const group of groups) {
    const matching = refs.filter((ref) => group.kinds.includes(ref.kind));
    if (matching.length === 0) continue;
    items.push({ label: group.title, kind: vscode.QuickPickItemKind.Separator });
    for (const ref of matching) {
      items.push({
        label: ref.label,
        description: ref.sha.slice(0, 7),
        detail: ref.description,
        value: ref.ref,
      });
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('Base ref'),
    placeHolder,
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (!picked) return null;

  if (picked.custom) {
    const typed = await vscode.window.showInputBox({
      title: vscode.l10n.t('Base ref'),
      prompt: vscode.l10n.t(
        'Any revision that git rev-parse understands (for example HEAD~1, origin/main, v1.0)',
      ),
      value: cfg.baseRef === 'auto' ? '' : cfg.baseRef,
      ignoreFocusOut: true,
      validateInput: (input) =>
        input.trim().length === 0 ? vscode.l10n.t('Must not be empty') : undefined,
    });
    return typed?.trim() || null;
  }

  return picked.value ?? null;
}

// --- Step 3: Checkout Mode & Execution -------------------------------------

async function pickCheckoutMode(targetLabel: string): Promise<'worktree' | 'local' | undefined> {
  interface ModeItem extends vscode.QuickPickItem {
    mode: 'worktree' | 'local';
  }

  const picked = await vscode.window.showQuickPick<ModeItem>(
    [
      {
        label: vscode.l10n.t('$(folder-library) Checkout in Git Worktree (Recommended)'),
        description: vscode.l10n.t('Isolated folder — keeps your current working tree untouched'),
        mode: 'worktree',
      },
      {
        label: vscode.l10n.t('$(git-branch) Checkout in Current Repository'),
        description: vscode.l10n.t('Switches HEAD here and reuses existing dependencies/build cache'),
        mode: 'local',
      },
    ],
    {
      title: vscode.l10n.t('Checkout "{0}"', targetLabel),
      placeHolder: vscode.l10n.t('Choose how to check out for review'),
      ignoreFocusOut: true,
    },
  );
  return picked?.mode;
}

async function executeWorktreeReview(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  target: ResolvedReviewTarget,
  worktreesView?: WorktreesView,
): Promise<void> {
  const worktrees = await listWorktrees(repo, cfg.gitPath);
  const linked = worktrees.filter((wt) => !wt.isMain && !wt.prunable);
  const defaultPath = defaultReviewWorktreePath(repo, cfg.reviewWorktreeDir, target.slug);
  const targetDir = await pickWorktreeDirectory(defaultPath, linked);
  if (!targetDir) return;

  const existingWorktree = worktrees.find((wt) => normalize(wt.path) === normalize(targetDir));
  if (existingWorktree?.isMain) {
    await warn(
      vscode.l10n.t(
        'ExDiff: Selected path is the main repository directory. Use "Checkout in Current Repository" instead.',
      ),
    );
    return;
  }

  const plan = await resolveBranchCheckoutPlan(repo, target, targetDir, worktrees, {
    gitPath: cfg.gitPath,
  });

  if (existingWorktree) {
    if (await isWorktreeDirty(existingWorktree.path, cfg.gitPath)) {
      await warn(
        vscode.l10n.t(
          'ExDiff: Existing worktree "{0}" has uncommitted changes. Clean or choose another directory.',
          existingWorktree.path,
        ),
      );
      return;
    }
    await withExProgress(
      vscode.l10n.t('Updating worktree "{0}"…', path.basename(existingWorktree.path)),
      async (_report, signal) => {
        if (plan.kind === 'local-branch') {
          await updateReviewWorktree(existingWorktree.path, plan.branchName, {
            branchName: plan.branchName,
            gitPath: cfg.gitPath,
            signal,
          });
        } else if (plan.kind === 'track-remote') {
          await updateReviewWorktree(existingWorktree.path, plan.remoteRef, {
            createBranch: plan.branchName,
            track: true,
            gitPath: cfg.gitPath,
            signal,
          });
        } else {
          await updateReviewWorktree(existingWorktree.path, plan.commitOrRef, {
            gitPath: cfg.gitPath,
            signal,
          });
        }
      },
    );
  } else {
    if (await pathExists(targetDir)) {
      await warn(
        vscode.l10n.t(
          'ExDiff: Directory "{0}" already exists and is not a registered Git worktree',
          targetDir,
        ),
      );
      return;
    }
    await withExProgress(
      vscode.l10n.t('Creating worktree "{0}"…', path.basename(targetDir)),
      async (_report, signal) => {
        if (plan.kind === 'local-branch') {
          await addReviewWorktree(repo, targetDir, plan.branchName, {
            detach: false,
            gitPath: cfg.gitPath,
            signal,
          });
        } else if (plan.kind === 'track-remote') {
          await addReviewWorktree(repo, targetDir, plan.remoteRef, {
            createBranch: plan.branchName,
            track: true,
            gitPath: cfg.gitPath,
            signal,
          });
        } else {
          await addReviewWorktree(repo, targetDir, plan.commitOrRef, {
            detach: true,
            gitPath: cfg.gitPath,
            signal,
          });
        }
      },
    );
  }

  const checkedOutBranch = plan.kind === 'detach' ? null : plan.branchName;
  const worktreeRepo = await resolveRepo(targetDir, cfg.gitPath);
  if (worktreeRepo) {
    const actualHead = (await headSha(worktreeRepo, cfg.gitPath)) ?? target.commitSha;
    if (target.baseRef !== 'auto') {
      await writeReviewBaseHint(worktreeRepo, {
        baseRef: target.baseRef,
        headSha: actualHead,
        branch: checkedOutBranch,
        label: target.displayLabel,
        updatedAt: Date.now(),
      });
    } else {
      await clearReviewBaseHint(worktreeRepo);
    }
  }

  await worktreesView?.refresh();
  notifyDetachFallback(plan, target.displayLabel);
  await warnIfGlobalBaseRefOverridesAuto(target.baseRef);

  const openChoice = await vscode.window.showQuickPick(
    [
      {
        label: vscode.l10n.t('$(window) Open in New Window'),
        description: targetDir,
        newWindow: true,
      },
      {
        label: vscode.l10n.t('$(empty-window) Open in Current Window'),
        description: targetDir,
        newWindow: false,
      },
    ],
    {
      title: vscode.l10n.t('Worktree Ready ({0})', target.displayLabel),
      placeHolder:
        target.baseRef !== 'auto'
          ? vscode.l10n.t('Base ref recorded as "{0}" — choose how to open', target.baseRef)
          : vscode.l10n.t('Choose how to open the review worktree'),
      ignoreFocusOut: true,
    },
  );
  if (!openChoice) return;

  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetDir), {
    forceNewWindow: openChoice.newWindow,
  });
}

async function pickWorktreeDirectory(
  defaultPath: string,
  existingLinked: readonly WorktreeInfo[],
): Promise<string | null> {
  interface DirPickItem extends vscode.QuickPickItem {
    dir?: string;
    action?: 'edit' | 'browse';
  }

  const normalizedDefault = normalize(defaultPath);
  const existingAtDefault = existingLinked.find((wt) => normalize(wt.path) === normalizedDefault);

  const items: DirPickItem[] = [];
  if (existingAtDefault) {
    items.push({
      label: vscode.l10n.t('$(history) Reuse existing worktree: {0}', path.basename(defaultPath)),
      description: vscode.l10n.t('Default location'),
      detail: defaultPath,
      dir: defaultPath,
    });
  } else {
    items.push({
      label: `$(folder) ${path.basename(defaultPath)}`,
      description: vscode.l10n.t('Default location'),
      detail: defaultPath,
      dir: defaultPath,
    });
  }

  items.push(
    {
      label: vscode.l10n.t('$(edit) Rename folder or enter custom path…'),
      description: path.dirname(defaultPath),
      action: 'edit',
    },
    {
      label: vscode.l10n.t('$(folder-opened) Browse for parent folder…'),
      description: vscode.l10n.t('Pick a directory and name the worktree folder'),
      action: 'browse',
    },
  );

  const others = existingLinked.filter((wt) => normalize(wt.path) !== normalizedDefault);
  if (others.length > 0) {
    items.push({
      label: vscode.l10n.t('Existing Worktrees'),
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const wt of others) {
      items.push({
        label: `$(history) ${path.basename(wt.path)}`,
        description: wt.branch ?? (wt.head ? `detached@${wt.head.slice(0, 7)}` : ''),
        detail: wt.path,
        dir: wt.path,
      });
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: vscode.l10n.t('Worktree Directory'),
    placeHolder: vscode.l10n.t('Confirm default folder or choose a custom path'),
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (!picked) return null;

  if (picked.dir) return path.resolve(picked.dir);

  if (picked.action === 'edit') {
    const baseName = path.basename(defaultPath);
    const start = Math.max(0, defaultPath.length - baseName.length);
    const typed = await vscode.window.showInputBox({
      title: vscode.l10n.t('Worktree Directory'),
      prompt: vscode.l10n.t('Enter the full path for the review worktree'),
      value: defaultPath,
      valueSelection: [start, defaultPath.length],
      ignoreFocusOut: true,
      validateInput: (input) =>
        input.trim().length === 0 ? vscode.l10n.t('Must not be empty') : undefined,
    });
    return typed ? path.resolve(typed.trim()) : null;
  }

  const chosenParent = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    defaultUri: vscode.Uri.file(path.dirname(defaultPath)),
    openLabel: vscode.l10n.t('Select Parent Folder'),
  });
  if (!chosenParent || chosenParent.length === 0) return null;

  const parentDir = chosenParent[0].fsPath;
  const folderName = await vscode.window.showInputBox({
    title: vscode.l10n.t('Worktree Folder Name'),
    prompt: vscode.l10n.t('Folder name inside "{0}"', parentDir),
    value: path.basename(defaultPath),
    ignoreFocusOut: true,
    validateInput: (input) => {
      const value = input.trim();
      if (!value) return vscode.l10n.t('Must not be empty');
      if (value === '.' || value === '..' || /[\\/]/.test(value)) {
        return vscode.l10n.t('Enter a single folder name without path separators');
      }
      return undefined;
    },
  });
  if (!folderName) return null;
  return path.resolve(parentDir, folderName.trim());
}

async function executeLocalReview(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  changesView: ChangesView,
  target: ResolvedReviewTarget,
): Promise<void> {
  if (await isWorktreeDirty(repo.root, cfg.gitPath)) {
    await warn(
      vscode.l10n.t(
        'ExDiff: Current working tree has uncommitted changes. Commit, stash, or check out in a Git worktree instead.',
      ),
    );
    return;
  }

  const worktrees = await listWorktrees(repo, cfg.gitPath);
  const plan = await resolveBranchCheckoutPlan(repo, target, repo.root, worktrees, {
    gitPath: cfg.gitPath,
  });

  await withExProgress(
    vscode.l10n.t('Checking out "{0}"…', target.displayLabel),
    async (_report, signal) => {
      await checkoutLocal(
        repo,
        plan.kind === 'local-branch'
          ? { branchName: plan.branchName, commitOrRef: target.commitSha }
          : plan.kind === 'track-remote'
            ? { createBranch: plan.branchName, track: true, commitOrRef: plan.remoteRef }
            : { commitOrRef: plan.commitOrRef },
        cfg.gitPath,
        signal,
      );
    },
  );

  const checkedOutBranch = plan.kind === 'detach' ? null : plan.branchName;
  const actualHead = (await headSha(repo, cfg.gitPath)) ?? target.commitSha;
  if (target.baseRef !== 'auto') {
    await writeReviewBaseHint(repo, {
      baseRef: target.baseRef,
      headSha: actualHead,
      branch: checkedOutBranch,
      label: target.displayLabel,
      updatedAt: Date.now(),
    });
  } else {
    await clearReviewBaseHint(repo);
  }

  changesView.resetComparison();
  await changesView.refresh();
  await vscode.commands.executeCommand('exdiff.changes.focus');

  notifyDetachFallback(plan, target.displayLabel);

  if (target.baseRef !== 'auto' && cfg.baseRef !== 'auto' && cfg.baseRef !== target.baseRef) {
    await promptPinnedBaseRef(cfg.baseRef, target.baseRef, false, changesView);
    return;
  }

  await info(
    target.baseRef !== 'auto'
      ? vscode.l10n.t(
          'ExDiff: Checked out "{0}" (base ref: {1})',
          target.displayLabel,
          target.baseRef,
        )
      : vscode.l10n.t('ExDiff: Checked out "{0}" for review', target.displayLabel),
  );
}

function notifyDetachFallback(plan: BranchCheckoutPlan, targetLabel: string): void {
  if (plan.kind !== 'detach' || !plan.detachReason) return;
  if (plan.detachReason === 'branch-in-use') {
    void info(
      vscode.l10n.t(
        'ExDiff: Branch "{0}" is already checked out in "{1}", so "{2}" was checked out as detached HEAD',
        plan.requestedBranch ?? targetLabel,
        path.basename(plan.occupiedByPath ?? ''),
        targetLabel,
      ),
    );
  } else if (plan.detachReason === 'local-branch-diverged') {
    void info(
      vscode.l10n.t(
        'ExDiff: Local branch "{0}" points to a different commit, so "{1}" was checked out as detached HEAD',
        plan.requestedBranch ?? targetLabel,
        targetLabel,
      ),
    );
  }
}

/**
 * When creating a worktree, a workspace-level `exdiff.baseRef` in the main repo
 * will NOT carry over to the new window, whereas a User (global) setting WILL.
 * Inform the user clearly if their global `exdiff.baseRef` is pinned away from
 * `auto` and offer a one-click switch to `auto`.
 */
async function warnIfGlobalBaseRefOverridesAuto(targetBaseRef: string): Promise<void> {
  if (targetBaseRef === 'auto') return;
  const inspected = vscode.workspace.getConfiguration('exdiff').inspect<string>('baseRef');
  const globalVal = inspected?.globalValue?.trim();
  if (!globalVal || globalVal === 'auto' || globalVal === targetBaseRef) return;

  await promptPinnedBaseRef(globalVal, targetBaseRef, true);
}

async function promptPinnedBaseRef(
  pinnedValue: string,
  targetBaseRef: string,
  isGlobal: boolean,
  changesView?: ChangesView,
): Promise<void> {
  const switchToAuto = vscode.l10n.t('Switch to auto');
  const message = isGlobal
    ? vscode.l10n.t(
        'ExDiff saved base ref "{0}" for auto-detection, but your user setting exdiff.baseRef is pinned to "{1}". Switch exdiff.baseRef to "auto" so the new worktree window picks it up automatically?',
        targetBaseRef,
        pinnedValue,
      )
    : vscode.l10n.t(
        'ExDiff saved base ref "{0}" for auto-detection, but exdiff.baseRef is currently pinned to "{1}". Switch exdiff.baseRef to "auto" (or run "ExDiff: Set Base Ref…") to use it.',
        targetBaseRef,
        pinnedValue,
      );

  const choice = await vscode.window.showWarningMessage(message, switchToAuto);
  if (choice !== switchToAuto) return;

  const configuration = vscode.workspace.getConfiguration('exdiff');
  if (isGlobal) {
    await configuration.update('baseRef', 'auto', vscode.ConfigurationTarget.Global);
  } else {
    const inspected = configuration.inspect<string>('baseRef');
    if (inspected?.workspaceValue && inspected.workspaceValue !== 'auto') {
      await configuration.update('baseRef', 'auto', vscode.ConfigurationTarget.Workspace);
    } else if (inspected?.globalValue && inspected.globalValue !== 'auto') {
      await configuration.update('baseRef', 'auto', vscode.ConfigurationTarget.Global);
    }
    if (changesView) {
      changesView.resetComparison();
      await changesView.refresh();
    }
  }
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}
