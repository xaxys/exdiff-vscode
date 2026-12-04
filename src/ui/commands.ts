import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { ChangedFile, ExDiffConfig, RepoInfo } from '../core/types';
import {
  deduplicateDefinitions,
  type DefinitionCandidate,
  type DefinitionSlotPreferences,
} from '../core/definition';
import {
  headSha,
  reflogEntries,
  resolveBase,
  resolveRepo,
  revParse,
  writeTreeFromIndex,
  type ResolvedBase,
} from '../core/git';
import { mapFileLine, mapFileLines } from '../core/lineMap';
import { findRangeDiffFileAtLine, findRangeDiffLineInText } from '../core/rangeDiff';
import { ensureSnapshot, resolveSnapshotPaths, restoreSnapshotFile } from '../core/snapshot';
import {
  isChangesFileNode,
  isChangesFolderNode,
  isChangesViewedGroupNode,
  OPEN_CHANGED_FILE_COMMAND,
  TOGGLE_VIEWED_GROUP_COMMAND,
  type ChangesLayout,
  type ChangesView,
  type ChangesViewMode,
} from './changesView';
import { isExDiffComment, type CommentManager } from './commentManager';
import {
  isCommentFileNode,
  isCommentItemNode,
  OPEN_COMMENT_IN_DIFF_COMMAND,
  type CommentsView,
} from './commentsView';
import { diffTitle, openFileDiff, type Comparison, type OpenedDiff, type Side } from './diff';
import { info, isCancellation, registerCommand, shortErrorMessage, warn } from './errors';
import type { UiHost } from './host';
import { findStaleSnapshots, pruneStaleSnapshots } from './maintenance';
import { withExProgress } from './progress';
import { OPEN_RANGE_COMMAND, RANGE_SCHEME, type RebaseView } from './rebaseView';
import { compareRefs, pickBaseRef, swapSides } from './refPicker';
import {
  checkoutForReview,
  manageWorktrees,
  openWorktreeNode,
  removeWorktreeNode,
} from './reviewCheckout';
import {
  activeFileUri,
  fileExists,
  resolveActiveRepo,
  resolveInside,
  resolveSourceFile,
  resolveTarget,
  type FileTarget,
  type ResolvedSourceFile,
} from './repo';
import { normalize } from './snapshots';
import { attachSnapshots, cleanSnapshots, detachSnapshots, ensureAttached } from './workspaceFolders';
import {
  isWorktreeNode,
  OPEN_WORKTREE_NODE_COMMAND,
  type WorktreesView,
} from './worktreesView';

/**
 * Registers every command contributed in `package.json` plus the internal
 * commands used by the tree items. All handlers share the error wrapper from
 * `errors.ts` (red notification + "Show Details" → output channel).
 */
export function registerCommands(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  rebaseView: RebaseView,
  worktreesView: WorktreesView,
  commentManager: CommentManager,
  commentsView: CommentsView,
): void {
  const { context, output } = host;

  let lastInteractedMode: ChangesViewMode = 'base';
  const viewForMode = (mode: ChangesViewMode): ChangesView =>
    mode === 'amend' ? amendView : changesView;
  context.subscriptions.push(
    changesView.onDidInteract((mode) => {
      lastInteractedMode = mode;
    }),
    amendView.onDidInteract((mode) => {
      lastInteractedMode = mode;
    }),
  );

  const resolveReviewView = (arg?: unknown): ChangesView => {
    if (isChangesFileNode(arg) || isChangesFolderNode(arg) || isChangesViewedGroupNode(arg)) {
      return viewForMode(arg.mode);
    }
    if (isActiveTabAmendDiff()) return amendView;
    if (lastInteractedMode === 'amend' && amendView.isVisible()) return amendView;
    if (amendView.isVisible() && !changesView.isVisible()) return amendView;
    if (!changesView.hasFiles() && amendView.hasFiles()) return amendView;
    return changesView;
  };

  const applyLayout = async (layout: ChangesLayout): Promise<void> => {
    await Promise.all([changesView.setLayout(layout), amendView.setLayout(layout)]);
    await vscode.commands.executeCommand('setContext', 'exdiff.changesLayout', layout);
  };
  void vscode.commands.executeCommand('setContext', 'exdiff.changesLayout', changesView.getLayout());

  const applyFoldViewed = async (fold: boolean): Promise<void> => {
    await Promise.all([changesView.setFoldViewed(fold), amendView.setFoldViewed(fold)]);
    await vscode.commands.executeCommand('setContext', 'exdiff.foldViewed', fold);
  };
  void vscode.commands.executeCommand('setContext', 'exdiff.foldViewed', changesView.getFoldViewed());

  registerCommand<[vscode.Uri | undefined, vscode.Uri[] | undefined]>(
    context,
    output,
    'exdiff.openFileWithBase',
    async (uri, uris) => await openFileWithBase(host, uri, uris),
  );

  registerCommand<[vscode.Uri | undefined]>(
    context,
    output,
    'exdiff.openFileWithAmendPrev',
    async (uri) => await openFileWithAmendPrev(host, uri),
  );

  registerCommand<[vscode.Uri | undefined]>(
    context,
    output,
    'exdiff.openFileWorkingTree',
    async (uri) => await openFileWorkingTree(host, uri),
  );

  registerCommand<[vscode.Uri | undefined]>(
    context,
    output,
    'exdiff.openFileStaged',
    async (uri) => await openFileStaged(host, uri),
  );

  registerCommand(context, output, 'exdiff.openBaseSide', async (uri?: vscode.Uri) => {
    await openBaseSide(host, uri);
  });

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.openInWorkingTree',
    async (arg) => await openInWorkingTree(host, rebaseView, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.goToDefinitionInDiff',
    async (arg) => await goToDefinitionInDiff(host, changesView, amendView, resolveReviewView, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.openChangedFile',
    async (arg) => {
      if (isChangesFileNode(arg)) {
        await viewForMode(arg.mode).openFile(arg.comparison, arg.file);
      }
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.markFileViewed',
    async (arg) => await setFileViewed(host, changesView, amendView, arg, true),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.markFileUnviewed',
    async (arg) => await setFileViewed(host, changesView, amendView, arg, false),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.markViewedAndNext',
    async (arg) => await markViewedAndOpenNext(host, changesView, amendView, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.openNextUnviewed',
    async (arg) => await openNextUnviewed(host, changesView, amendView, resolveReviewView, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.markFolderViewed',
    async (arg) => {
      if (isChangesFolderNode(arg)) {
        await viewForMode(arg.mode).markFilesViewed(
          arg.files.map((file) => file.newPath),
          true,
        );
      }
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.unmarkFolderViewed',
    async (arg) => {
      if (isChangesFolderNode(arg)) {
        await viewForMode(arg.mode).markFilesViewed(
          arg.files.map((file) => file.newPath),
          false,
        );
      }
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.markAllViewed',
    async (arg) => {
      await resolveReviewView(arg).markAllViewed();
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.clearViewedMarks',
    async (arg) => {
      await resolveReviewView(arg).clearViewedMarks();
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.highlightFile',
    async (arg) => await setFileHighlighted(host, changesView, amendView, arg, true),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.unhighlightFile',
    async (arg) => await setFileHighlighted(host, changesView, amendView, arg, false),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.clearHighlights',
    async (arg) => {
      await resolveReviewView(arg).clearHighlights();
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.addReviewComment',
    async (arg) => await addReviewComment(commentManager, arg),
  );

  registerCommand<[vscode.CommentReply]>(
    context,
    output,
    'exdiff.submitReviewComment',
    async (reply) => {
      if (reply && reply.thread) {
        await commentManager.submitReply(reply);
      }
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.editReviewComment',
    (arg) => {
      if (isExDiffComment(arg)) commentManager.startEditComment(arg);
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.saveReviewComment',
    async (arg) => {
      if (isExDiffComment(arg)) await commentManager.saveEditedComment(arg);
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.cancelEditReviewComment',
    (arg) => {
      if (isExDiffComment(arg)) commentManager.cancelEditComment(arg);
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.deleteReviewComment',
    async (arg) => {
      if (isExDiffComment(arg)) {
        await commentManager.deleteComment(arg);
      } else if (isCommentItemNode(arg)) {
        await commentManager.deleteCommentById(arg.repo.root, arg.record.id);
      }
    },
  );

  registerCommand<[vscode.CommentThread]>(
    context,
    output,
    'exdiff.deleteReviewThread',
    async (thread) => {
      if (thread && Array.isArray(thread.comments)) {
        await commentManager.deleteThread(thread);
      }
    },
  );

  registerCommand<[unknown]>(
    context,
    output,
    OPEN_COMMENT_IN_DIFF_COMMAND,
    async (arg) => await openCommentInDiff(host, changesView, amendView, commentManager, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.clearFileComments',
    async (arg) => await clearFileComments(host, commentManager, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.clearAllComments',
    async (arg) =>
      await clearAllComments(host, commentManager, commentsView, resolveReviewView, arg),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.exportComments',
    async (arg) =>
      await exportComments(host, commentManager, commentsView, resolveReviewView, arg, 'editor'),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.exportCommentsToClipboard',
    async (arg) =>
      await exportComments(host, commentManager, commentsView, resolveReviewView, arg, 'clipboard'),
  );

  registerCommand<[unknown]>(
    context,
    output,
    'exdiff.restoreSnapshotFile',
    async (arg) => await restoreActiveSnapshotFile(host, arg),
  );

  registerCommand(context, output, 'exdiff.foldViewed', async () => {
    await applyFoldViewed(true);
  });

  registerCommand(context, output, 'exdiff.unfoldViewed', async () => {
    await applyFoldViewed(false);
  });

  registerCommand(context, output, 'exdiff.toggleFoldViewed', async () => {
    await applyFoldViewed(!changesView.getFoldViewed());
  });

  registerCommand(context, output, 'exdiff.viewAsTree', async () => {
    await applyLayout('tree');
  });

  registerCommand(context, output, 'exdiff.viewAsList', async () => {
    await applyLayout('list');
  });

  trackEditorContext(host, changesView, amendView, commentManager);

  registerCommand(context, output, 'exdiff.showChanges', async () => {
    await changesView.refresh();
    await vscode.commands.executeCommand('exdiff.changes.focus');
  });

  registerCommand(context, output, 'exdiff.showAmendChanges', async () => {
    await amendView.refresh();
    await vscode.commands.executeCommand('exdiff.amend.focus');
  });

  registerCommand(context, output, 'exdiff.showComments', async () => {
    await commentsView.refresh();
    await vscode.commands.executeCommand('exdiff.comments.focus');
  });

  registerCommand(context, output, 'exdiff.compareRefs', async () => {
    await compareRefs(host, changesView);
  });

  registerCommand(context, output, 'exdiff.checkoutForReview', async () => {
    await checkoutForReview(host, changesView, worktreesView);
  });

  registerCommand(context, output, 'exdiff.manageWorktrees', async () => {
    await manageWorktrees(host, worktreesView);
  });

  registerCommand<[unknown]>(context, output, 'exdiff.openWorktreeNewWindow', async (arg) => {
    if (isWorktreeNode(arg) && !arg.worktree.prunable) {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(arg.worktree.path), {
        forceNewWindow: true,
      });
    }
  });

  registerCommand<[unknown]>(context, output, 'exdiff.openWorktreeCurrentWindow', async (arg) => {
    if (isWorktreeNode(arg) && !arg.worktree.prunable) {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(arg.worktree.path), {
        forceNewWindow: false,
      });
    }
  });

  registerCommand<[unknown]>(context, output, 'exdiff.removeWorktreeItem', async (arg) => {
    if (isWorktreeNode(arg)) {
      await removeWorktreeNode(host, arg, worktreesView);
    }
  });

  registerCommand<[unknown]>(context, output, OPEN_WORKTREE_NODE_COMMAND, async (arg) => {
    if (isWorktreeNode(arg)) {
      await openWorktreeNode(arg);
    }
  });

  registerCommand(context, output, 'exdiff.showRebaseChanges', async () => {
    await rebaseView.showRebaseChanges();
  });

  registerCommand(context, output, 'exdiff.swapSides', async () => {
    await swapSides(changesView);
  });

  registerCommand(context, output, 'exdiff.pickBaseRef', async () => {
    await pickBaseRef(host, changesView);
  });

  registerCommand(context, output, 'exdiff.refresh', async () => {
    await changesView.refresh();
    await amendView.refresh();
    await rebaseView.refresh();
    await commentsView.refresh();
    await worktreesView.refresh();
  });

  registerCommand(context, output, 'exdiff.attachSnapshots', async () => {
    const repo = await requireRepo(host);
    if (!repo) return;
    const count = await attachSnapshots(repo, host.getConfig());
    await info(
      count > 0
        ? vscode.l10n.t('ExDiff: Attached {0} snapshot folder(s)', count)
        : vscode.l10n.t('ExDiff: No snapshots to attach (open a diff first to create one)'),
    );
  });

  registerCommand(context, output, 'exdiff.detachSnapshots', async () => {
    const repo = await requireRepo(host);
    if (!repo) return;
    const count = await detachSnapshots(repo, host.getConfig());
    await info(
      count > 0
        ? vscode.l10n.t('ExDiff: Removed {0} snapshot folder(s) from the workspace', count)
        : vscode.l10n.t('ExDiff: No snapshot folders are attached'),
    );
  });

  registerCommand(context, output, 'exdiff.cleanSnapshots', async () => {
    const repo = await requireRepo(host);
    if (!repo) return;
    const deleteSnapshots = vscode.l10n.t('Delete Snapshots');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t(
        'ExDiff: Delete all snapshot folders of this repository? They will be materialized again the next time you open a diff (slow the first time).',
      ),
      { modal: true },
      deleteSnapshots,
    );
    if (choice !== deleteSnapshots) return;
    const result = await withExProgress(
      vscode.l10n.t('Deleting snapshots…'),
      async (report, signal) =>
        await cleanSnapshots(repo, host.getConfig(), { onProgress: report, signal }),
    );
    await info(
      vscode.l10n.t(
        'ExDiff: Removed {0} workspace folder(s) and deleted {1} snapshot folder(s)',
        result.detached,
        result.removed,
      ),
    );
  });

  registerCommand<[Comparison, ChangedFile, ChangesViewMode | undefined]>(
    context,
    output,
    OPEN_CHANGED_FILE_COMMAND,
    async (comparison, file, mode) => {
      await viewForMode(mode ?? 'base').openFile(comparison, file);
    },
  );

  registerCommand<[ChangesViewMode | undefined]>(
    context,
    output,
    TOGGLE_VIEWED_GROUP_COMMAND,
    (mode) => {
      viewForMode(mode ?? 'base').toggleViewedGroupExpanded();
    },
  );

  registerCommand<[number | null | undefined]>(
    context,
    output,
    OPEN_RANGE_COMMAND,
    async (index) => {
      if (index === null || index === undefined) {
        await rebaseView.openFullRangeDiff();
      } else {
        await rebaseView.openPair(index);
      }
    },
  );

  registerCommand<[vscode.Uri | undefined]>(
    context,
    output,
    'exdiff.openFileWithPreviousCommit',
    async (uri) => await openFileWithPreviousCommit(host, uri),
  );

  registerCommand(context, output, 'exdiff.pruneSnapshots', async () => {
    const repo = await requireRepo(host);
    if (!repo) return;

    const cfg = host.getConfig();
    if (cfg.snapshotRetentionDays <= 0) {
      await info(
        vscode.l10n.t('ExDiff: Automatic pruning is disabled (exdiff.snapshotRetentionDays = 0)'),
      );
      return;
    }

    const stale = await findStaleSnapshots(repo, cfg);
    if (stale.length === 0) {
      await info(vscode.l10n.t('ExDiff: No snapshots older than {0} days', cfg.snapshotRetentionDays));
      return;
    }

    const deleteLabel = vscode.l10n.t('Delete');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t(
        'Delete {0} snapshot folder(s) older than {1} days?',
        stale.length,
        cfg.snapshotRetentionDays,
      ),
      { modal: true },
      deleteLabel,
    );
    if (choice !== deleteLabel) return;

    const result = await withExProgress(
      vscode.l10n.t('Deleting stale snapshots…'),
      async (report, signal) =>
        await pruneStaleSnapshots(repo, cfg, { onProgress: report, signal }),
    );
    await info(vscode.l10n.t('ExDiff: Deleted {0} snapshot folder(s)', result.removed));
  });
}

// --- ExDiff: Open Changes with Base ---------------------------------------

async function openFileWithBase(
  host: UiHost,
  uri: vscode.Uri | undefined,
  uris: vscode.Uri[] | undefined,
): Promise<void> {
  const cfg = host.getConfig();
  const targets = collectTargets(uri, uris);
  if (targets.length === 0) {
    await warn(notInRepo());
    return;
  }

  if (targets.length > 10) {
    const openAll = vscode.l10n.t('Open All');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Open {0} diff editors?', targets.length),
      { modal: true },
      openAll,
    );
    if (choice !== openAll) return;
  }

  let missingRepo = 0;
  let missingBase = false;
  const baseCache = new Map<string, ResolvedBase | null>();

  for (const targetUri of targets) {
    const target = await resolveTarget(targetUri, cfg);
    if (!target) {
      missingRepo += 1;
      continue;
    }

    let base = baseCache.get(target.repo.root);
    if (base === undefined) {
      base = await resolveBase(target.repo, cfg.baseRef, cfg.gitPath);
      baseCache.set(target.repo.root, base);
    }
    if (!base) {
      missingBase = true;
      break;
    }

    const baseLabel = `${base.ref}@${base.sha.slice(0, 7)}`;
    const right = await resolveRightSide(target.repo, cfg);
    if (!right) return;

    await openFileDiff(target.repo, cfg, host.context, {
      left: { kind: 'snapshot', slot: 'base', sha: base.sha, label: baseLabel },
      right,
      relPath: target.relPath,
      title: diffTitle(target.relPath, baseLabel, right.label),
    });
  }

  if (missingBase) await warn(missingBaseRef(cfg.baseRef));
  if (missingRepo > 0) await warn(notInRepo());
}

// --- ExDiff: Open Changes with Previous Amend ----------------------------

async function openFileWithAmendPrev(host: UiHost, uri: vscode.Uri | undefined): Promise<void> {
  const cfg = host.getConfig();
  const target = await singleTarget(host, uri);
  if (!target) return;

  const entries = await reflogEntries(target.repo, cfg.gitPath, 1);
  const latest = entries[0];
  if (!latest || !latest.message.startsWith('commit (amend)')) {
    const detail = latest?.message ?? vscode.l10n.t('the reflog is empty');
    const compareAnyway = vscode.l10n.t('Compare Anyway');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('The last operation was not an amend ({0}). Compare with HEAD@{1} anyway?', detail),
      compareAnyway,
    );
    if (choice !== compareAnyway) return;
  }

  const amendSha = await revParse(target.repo, 'HEAD@{1}', cfg.gitPath);
  if (!amendSha) {
    await warn(vscode.l10n.t('ExDiff: Cannot find HEAD@{1} (no previous commit in the reflog)'));
    return;
  }

  const right = await resolveRightSide(target.repo, cfg);
  if (!right) return;

  await openFileDiff(target.repo, cfg, host.context, {
    left: { kind: 'snapshot', slot: 'amend', sha: amendSha, label: 'HEAD@{1}' },
    right,
    relPath: target.relPath,
    title: diffTitle(target.relPath, 'HEAD@{1}', right.label),
  });
}

// --- ExDiff: Open Changes with Previous Commit ---------------------------

async function openFileWithPreviousCommit(host: UiHost, uri: vscode.Uri | undefined): Promise<void> {
  const cfg = host.getConfig();
  const target = await singleTarget(host, uri);
  if (!target) return;

  const head = await headSha(target.repo, cfg.gitPath);
  if (!head) {
    await warn(vscode.l10n.t('ExDiff: No commits yet'));
    return;
  }

  const previous = await revParse(target.repo, 'HEAD~1', cfg.gitPath);
  if (!previous) {
    await warn(vscode.l10n.t('ExDiff: No previous commit yet (HEAD~1 does not exist)'));
    return;
  }

  // Both sides are committed snapshots: this shows exactly what the current
  // HEAD commit changed and ignores `exdiff.rightSide` / uncommitted edits.
  await openFileDiff(target.repo, cfg, host.context, {
    left: { kind: 'snapshot', slot: 'prev', sha: previous, label: 'HEAD~1' },
    right: { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' },
    relPath: target.relPath,
    title: diffTitle(target.relPath, 'HEAD~1', 'HEAD'),
  });
}

// --- ExDiff: Open Changes with HEAD (uncommitted) ------------------------

async function openFileWorkingTree(host: UiHost, uri: vscode.Uri | undefined): Promise<void> {
  const cfg = host.getConfig();
  const target = await singleTarget(host, uri);
  if (!target) return;

  const head = await headSha(target.repo, cfg.gitPath);
  if (!head) {
    await warn(vscode.l10n.t('ExDiff: No commits yet, cannot compare with HEAD'));
    return;
  }

  const right: Side = { kind: 'worktree', label: vscode.l10n.t('Working Tree') };
  await openFileDiff(target.repo, cfg, host.context, {
    left: { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' },
    right,
    relPath: target.relPath,
    title: diffTitle(target.relPath, 'HEAD', right.label),
  });
}

// --- ExDiff: Open Changes with HEAD (staged only) ------------------------

async function openFileStaged(host: UiHost, uri: vscode.Uri | undefined): Promise<void> {
  const cfg = host.getConfig();
  const target = await singleTarget(host, uri);
  if (!target) return;

  const head = await headSha(target.repo, cfg.gitPath);
  if (!head) {
    await warn(vscode.l10n.t('ExDiff: No commits yet'));
    return;
  }

  let indexTree: string;
  try {
    indexTree = await withExProgress(
      vscode.l10n.t('Reading the index…'),
      async (_report, signal) => await writeTreeFromIndex(target.repo, cfg.gitPath, signal),
    );
  } catch (error) {
    if (isCancellation(error)) return;
    await warn(
      vscode.l10n.t(
        'ExDiff: Cannot read the index (unresolved conflicts?): {0}',
        shortErrorMessage(error),
      ),
    );
    return;
  }

  await openFileDiff(target.repo, cfg, host.context, {
    left: { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' },
    right: { kind: 'snapshot', slot: 'index', sha: indexTree, label: 'Index' },
    relPath: target.relPath,
    title: diffTitle(target.relPath, 'HEAD', 'Index'),
  });
}

// --- ExDiff: Open Base Version of This File ------------------------------

async function openBaseSide(host: UiHost, uri: vscode.Uri | undefined): Promise<void> {
  const cfg = host.getConfig();
  const target = await singleTarget(host, uri);
  if (!target) return;

  const base = await resolveBase(target.repo, cfg.baseRef, cfg.gitPath);
  if (!base) {
    await warn(missingBaseRef(cfg.baseRef));
    return;
  }

  const baseLabel = `${base.ref}@${base.sha.slice(0, 7)}`;
  const paths = await withExProgress(
    vscode.l10n.t('Preparing snapshot "base" ({0})…', baseLabel),
    async (report, signal) =>
      await ensureSnapshot(target.repo, 'base', base.sha, cfg, { onProgress: report, signal }),
  );

  const absolute = resolveInside(paths.dir, target.relPath);
  if (!(await fileExists(absolute))) {
    await info(vscode.l10n.t('ExDiff: {0} does not exist in {1}', target.relPath, baseLabel));
    return;
  }

  await vscode.window.showTextDocument(vscode.Uri.file(absolute), { preview: true });
  // Attach after opening: this can restart the extension host in a
  // single-folder workspace, and the editor is restored afterwards.
  await ensureAttached(host.context, target.repo, paths, cfg);
}

// --- ExDiff: Open File in Working Tree -----------------------------------

async function openInWorkingTree(
  host: UiHost,
  rebaseView: RebaseView,
  arg: unknown,
): Promise<void> {
  if (isChangesFileNode(arg)) {
    const worktreePath = await resolveExistingWorktreeFile(
      arg.comparison.repo,
      arg.file.newPath,
      arg.file.oldPath,
    );
    if (!worktreePath) {
      await info(vscode.l10n.t('ExDiff: {0} does not exist in the working tree', arg.file.newPath));
      return;
    }
    await openWorktreeDocument(worktreePath);
    return;
  }

  if (isCommentFileNode(arg)) {
    const worktreePath = await resolveExistingWorktreeFile(arg.repo, arg.relPath);
    if (!worktreePath) {
      await info(vscode.l10n.t('ExDiff: {0} does not exist in the working tree', arg.relPath));
      return;
    }
    await openWorktreeDocument(worktreePath);
    return;
  }

  if (isCommentItemNode(arg)) {
    await openCommentInWorkingTree(
      arg.repo,
      arg.record.relPath,
      arg.record.side,
      arg.record.startLine,
      arg.record.endLine,
      host.getConfig(),
    );
    return;
  }

  const editorContext = resolveEditorContext(arg);
  if (!editorContext) {
    await warn(vscode.l10n.t('ExDiff: No file is open'));
    return;
  }

  const { sourceUri, editor, pairedDiffUri } = editorContext;
  const cfg = host.getConfig();

  if (sourceUri.scheme === RANGE_SCHEME) {
    const repo = rebaseView.getRepo() ?? (await resolveActiveRepo(cfg));
    if (!repo) {
      await warn(notInRepo());
      return;
    }

    const doc = editor?.document ?? (await vscode.workspace.openTextDocument(sourceUri));
    const cursorLine = editor ? effectiveSourceSelection(editor).active.line : 0;
    const target = findRangeDiffFileAtLine(doc.getText(), cursorLine);
    if (!target) {
      await info(vscode.l10n.t('ExDiff: Move the cursor onto a file patch in the range diff first'));
      return;
    }

    const worktreePath = await resolveExistingWorktreeFile(repo, target.newPath, target.oldPath);
    if (!worktreePath) {
      await info(vscode.l10n.t('ExDiff: {0} does not exist in the working tree', target.newPath));
      return;
    }

    const worktreeDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(worktreePath));
    let targetLine1 = target.line;
    if (targetLine1 === undefined && target.anchor) {
      targetLine1 = findRangeDiffLineInText(worktreeDoc.getText(), target.anchor) ?? undefined;
    }

    const selection =
      targetLine1 !== undefined
        ? new vscode.Selection(Math.max(0, targetLine1 - 1), 0, Math.max(0, targetLine1 - 1), 0)
        : undefined;
    await showWorktreeDocument(worktreeDoc, selection);
    return;
  }

  const resolved = await resolveSourceFile(sourceUri, cfg);
  if (!resolved) {
    await warn(notInRepo());
    return;
  }

  let worktreePath = await resolveExistingWorktreeFile(resolved.repo, resolved.relPath);
  if (!worktreePath && pairedDiffUri && pairedDiffUri.scheme === 'file') {
    const pairedResolved = await resolveSourceFile(pairedDiffUri, cfg);
    if (pairedResolved && normalize(pairedResolved.repo.root) === normalize(resolved.repo.root)) {
      worktreePath = await resolveExistingWorktreeFile(resolved.repo, pairedResolved.relPath);
    }
  }

  if (!worktreePath) {
    await info(vscode.l10n.t('ExDiff: {0} does not exist in the working tree', resolved.relPath));
    return;
  }

  if (!editor || resolved.isEmptyPlaceholder) {
    await openWorktreeDocument(worktreePath);
    return;
  }

  const sourceSelection = effectiveSourceSelection(editor);
  if (!resolved.isSnapshotOrEmpty && normalize(sourceUri.fsPath) === normalize(worktreePath)) {
    await openWorktreeDocument(worktreePath, sourceSelection);
    return;
  }

  const activeLine1Source = sourceSelection.active.line + 1;
  const anchorLine1Source = sourceSelection.anchor.line + 1;

  let activeLine1: number;
  let anchorLine1: number;
  let anchorChar = sourceSelection.active.character;
  if (!sourceSelection.isEmpty) {
    anchorChar = sourceSelection.anchor.character;
    if (anchorLine1Source !== activeLine1Source) {
      [anchorLine1, activeLine1] = await mapFileLines(
        sourceUri.fsPath,
        worktreePath,
        [anchorLine1Source, activeLine1Source],
        cfg.gitPath,
      );
    } else {
      activeLine1 = await mapFileLine(sourceUri.fsPath, worktreePath, activeLine1Source, cfg.gitPath);
      anchorLine1 = activeLine1;
    }
  } else {
    activeLine1 = await mapFileLine(sourceUri.fsPath, worktreePath, activeLine1Source, cfg.gitPath);
    anchorLine1 = activeLine1;
  }

  const mappedSelection = new vscode.Selection(
    anchorLine1 - 1,
    anchorChar,
    activeLine1 - 1,
    sourceSelection.active.character,
  );
  await openWorktreeDocument(worktreePath, mappedSelection);
}

// --- ExDiff: Go to Definition in Diff ------------------------------------

interface NormalizedDefinitionLocation {
  uri: vscode.Uri;
  range: vscode.Range;
}

interface ResolvedDefinitionTarget {
  uri: vscode.Uri;
  range: vscode.Range;
  resolved: ResolvedSourceFile | null;
  matchedView?: ChangesView;
  matchedComparison?: Comparison;
  matchedFile?: ChangedFile;
}

async function goToDefinitionInDiff(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  resolveView: (arg?: unknown) => ChangesView,
  arg: unknown,
): Promise<void> {
  const activeEditor = vscode.window.activeTextEditor;
  const editor = isUri(arg)
    ? activeEditor && uriEquals(activeEditor.document.uri, arg)
      ? activeEditor
      : findVisibleEditor(arg) ?? activeEditor
    : activeEditor ?? resolveEditorContext(arg)?.editor;

  if (!editor) {
    await warn(vscode.l10n.t('ExDiff: No file is open'));
    return;
  }

  const rawLocations = await vscode.commands.executeCommand<
    (vscode.Location | vscode.LocationLink)[] | undefined
  >('vscode.executeDefinitionProvider', editor.document.uri, editor.selection.active);

  const locations = normalizeDefinitionResults(rawLocations);
  if (locations.length === 0) {
    await info(vscode.l10n.t('ExDiff: No definition found at the cursor'));
    return;
  }

  const cfg = host.getConfig();
  const sourceCache = new Map<string, ResolvedSourceFile | null>();
  const resolveCached = async (uri: vscode.Uri): Promise<ResolvedSourceFile | null> => {
    if (uri.scheme !== 'file') return null;
    const key = normalize(uri.fsPath);
    if (sourceCache.has(key)) return sourceCache.get(key) ?? null;
    const resolved = await resolveSourceFile(uri, cfg);
    sourceCache.set(key, resolved);
    return resolved;
  };

  const sourceResolved = await resolveCached(editor.document.uri);
  const candidateViews = await resolveDefinitionViews(
    editor.document.uri,
    sourceResolved,
    resolveCached,
    changesView,
    amendView,
    resolveView,
  );

  const candidates: DefinitionCandidate<ResolvedDefinitionTarget>[] = [];
  for (const loc of locations) {
    const resolved = await resolveCached(loc.uri);
    let matchedView: ChangesView | undefined;
    let matchedComparison: Comparison | undefined;
    let matchedFile: ChangedFile | undefined;

    if (resolved) {
      for (const view of candidateViews) {
        const comparison = view.getComparison();
        if (!comparison) continue;
        const file = view.findFile(resolved.repo.root, resolved.relPath);
        if (file) {
          matchedView = view;
          matchedComparison = comparison;
          matchedFile = file;
          break;
        }
      }
    }

    const inDiff = Boolean(matchedFile);
    const repoKey = resolved ? normalize(resolved.repo.root) : null;
    const logicalPath = matchedFile
      ? matchedFile.newPath
      : resolved
        ? resolved.relPath
        : loc.uri.scheme === 'file'
          ? normalize(loc.uri.fsPath)
          : loc.uri.toString();

    candidates.push({
      repoKey,
      logicalPath,
      slot: resolved?.isSnapshotOrEmpty ? (resolved.snapshotSlot ?? null) : null,
      isSnapshot: Boolean(resolved?.isSnapshotOrEmpty),
      line: loc.range.start.line,
      character: loc.range.start.character,
      inDiff,
      payload: {
        uri: loc.uri,
        range: loc.range,
        resolved,
        matchedView,
        matchedComparison,
        matchedFile,
      },
    });
  }

  const primaryComparison = candidateViews[0]?.getComparison() ?? null;
  const prefs: DefinitionSlotPreferences = {
    rightSlot: primaryComparison
      ? primaryComparison.right.kind === 'snapshot'
        ? primaryComparison.right.slot
        : null
      : undefined,
    leftSlot: primaryComparison
      ? primaryComparison.left.kind === 'snapshot'
        ? primaryComparison.left.slot
        : null
      : undefined,
    sourceSlot: sourceResolved
      ? sourceResolved.isSnapshotOrEmpty
        ? (sourceResolved.snapshotSlot ?? undefined)
        : null
      : undefined,
  };

  const deduped = deduplicateDefinitions(candidates, prefs);
  if (deduped.length === 0) {
    await info(vscode.l10n.t('ExDiff: No definition found at the cursor'));
    return;
  }

  let chosen = deduped[0];
  if (deduped.length > 1) {
    const picked = await vscode.window.showQuickPick(
      deduped.map((candidate) => {
        const { uri, resolved, matchedComparison, matchedFile } = candidate.payload;
        const line1 = candidate.line + 1;
        const rawPath = matchedFile?.newPath ?? resolved?.relPath ?? uri.fsPath;
        const posixPath = rawPath.replace(/\\/g, '/');
        const baseName = path.posix.basename(posixPath) || rawPath;
        const dirName = path.posix.dirname(posixPath);
        const folderPrefix = dirName && dirName !== '.' ? dirName : '';
        const diffLabel = matchedComparison
          ? `${matchedComparison.leftLabel} ↔ ${matchedComparison.rightLabel}`
          : undefined;
        return {
          label: `${candidate.inDiff ? '$(diff)' : '$(go-to-file)'} ${baseName}:${line1}`,
          description: [folderPrefix, diffLabel].filter(Boolean).join(' · '),
          candidate,
        };
      }),
      {
        placeHolder: vscode.l10n.t('Select definition to open'),
      },
    );
    if (!picked) return;
    chosen = picked.candidate;
  }

  const target = chosen.payload;
  if (target.matchedView && target.matchedComparison && target.matchedFile) {
    await target.matchedView.openFile(target.matchedComparison, target.matchedFile, {
      revealLocation: {
        uri: target.uri,
        range: target.range,
      },
    });
    await target.matchedView.revealFile(target.matchedFile.newPath);
    return;
  }

  const doc = await vscode.workspace.openTextDocument(target.uri);
  const pos = clampPosition(doc, target.range.start);
  const selection = new vscode.Selection(pos, pos);
  const shown = await vscode.window.showTextDocument(doc, {
    preview: true,
    selection,
  });
  shown.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function normalizeDefinitionResults(
  raw: (vscode.Location | vscode.LocationLink)[] | undefined,
): NormalizedDefinitionLocation[] {
  if (!Array.isArray(raw)) return [];
  const result: NormalizedDefinitionLocation[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    if ('targetUri' in entry && entry.targetUri) {
      const range = entry.targetSelectionRange ?? entry.targetRange;
      if (range) result.push({ uri: entry.targetUri, range });
    } else if ('uri' in entry && entry.uri && entry.range) {
      result.push({ uri: entry.uri, range: entry.range });
    }
  }
  return result;
}

async function resolveDefinitionViews(
  sourceUri: vscode.Uri,
  sourceResolved: ResolvedSourceFile | null,
  resolveCached: (uri: vscode.Uri) => Promise<ResolvedSourceFile | null>,
  changesView: ChangesView,
  amendView: ChangesView,
  resolveView: (arg?: unknown) => ChangesView,
): Promise<ChangesView[]> {
  const diffTab = findDiffTabForUri(sourceUri);
  if (diffTab) {
    const orig = await resolveCached(diffTab.input.original);
    const mod = await resolveCached(diffTab.input.modified);
    const ordered: ChangesView[] =
      resolveView(undefined) === amendView ? [amendView, changesView] : [changesView, amendView];

    // Prefer an exact two-sided slot match first, then fall back to label/side
    // matching for added/deleted files where one side is an empty placeholder.
    const exactMatch = ordered.find((view) =>
      diffMatchesComparison(orig, mod, view.getComparison(), true),
    );
    if (exactMatch) return [exactMatch];

    const labelMatches = ordered.filter((view) => {
      const comparison = view.getComparison();
      return (
        comparison !== null &&
        diffMatchesComparison(orig, mod, comparison, false) &&
        diffTab.label.includes(comparison.leftLabel)
      );
    });
    if (labelMatches.length === 1) return labelMatches;

    const partialMatches = ordered.filter((view) =>
      diffMatchesComparison(orig, mod, view.getComparison(), false),
    );
    if (partialMatches.length === 1) return partialMatches;
  }

  if (sourceResolved?.snapshotSlot === 'amend') {
    return [amendView, changesView];
  }
  const primary = resolveView(undefined);
  return primary === amendView ? [amendView, changesView] : [changesView, amendView];
}

function diffMatchesComparison(
  orig: ResolvedSourceFile | null,
  mod: ResolvedSourceFile | null,
  comparison: Comparison | null,
  requireBothNonEmpty: boolean,
): boolean {
  if (!comparison) return false;
  const repoRoot = orig?.repo.root ?? mod?.repo.root;
  if (!repoRoot || normalize(repoRoot) !== normalize(comparison.repo.root)) return false;

  const sideMatches = (resolved: ResolvedSourceFile | null, side: Side): boolean => {
    if (!resolved) return false;
    if (resolved.isEmptyPlaceholder) return !requireBothNonEmpty;
    if (side.kind === 'worktree') return !resolved.isSnapshotOrEmpty;
    return resolved.isSnapshotOrEmpty && resolved.snapshotSlot === side.slot;
  };

  if (!sideMatches(orig, comparison.left) || !sideMatches(mod, comparison.right)) {
    return false;
  }
  return Boolean(
    (orig && !orig.isEmptyPlaceholder) || (mod && !mod.isEmptyPlaceholder),
  );
}

function findDiffTabForUri(
  uri: vscode.Uri,
): { input: vscode.TabInputTextDiff; label: string } | undefined {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (
    activeTab &&
    isTabInputTextDiff(activeTab.input) &&
    (uriEquals(uri, activeTab.input.original) || uriEquals(uri, activeTab.input.modified))
  ) {
    return { input: activeTab.input, label: activeTab.label };
  }
  for (const group of vscode.window.tabGroups.all) {
    const tab = group.activeTab;
    if (
      tab &&
      isTabInputTextDiff(tab.input) &&
      (uriEquals(uri, tab.input.original) || uriEquals(uri, tab.input.modified))
    ) {
      return { input: tab.input, label: tab.label };
    }
  }
  return undefined;
}

// --- Review (Mark / Fold / Next Unviewed) --------------------------------

interface ReviewTarget {
  view: ChangesView;
  relPath: string;
}

async function setFileViewed(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  arg: unknown,
  viewed: boolean,
): Promise<void> {
  const target = await resolveReviewTarget(host, changesView, amendView, arg);
  if (!target) {
    await info(vscode.l10n.t('ExDiff: Current file is not in the Changes list'));
    return;
  }
  await target.view.markFilesViewed([target.relPath], viewed);
}

async function setFileHighlighted(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  arg: unknown,
  highlighted: boolean,
): Promise<void> {
  const target = await resolveReviewTarget(host, changesView, amendView, arg);
  if (!target) {
    await info(vscode.l10n.t('ExDiff: Current file is not in the Changes list'));
    return;
  }
  await target.view.setFilesHighlighted([target.relPath], highlighted);
}

// --- Code-Block Review Comments ------------------------------------------

async function addReviewComment(commentManager: CommentManager, arg: unknown): Promise<void> {
  const editorContext = resolveEditorContext(arg);
  const editor = editorContext?.editor ?? vscode.window.activeTextEditor;
  if (!editor) {
    await warn(vscode.l10n.t('ExDiff: No file is open'));
    return;
  }
  const started = await commentManager.startCommentAtSelection(editor);
  if (!started) {
    await warn(notInRepo());
  }
}

interface CommentDiffTarget {
  repo: RepoInfo;
  relPath: string;
  side: string;
  startLine: number;
  endLine: number;
  recordId?: string;
}

async function openCommentInDiff(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  commentManager: CommentManager,
  arg: unknown,
): Promise<void> {
  const cfg = host.getConfig();
  let target: CommentDiffTarget | null = null;

  if (isCommentItemNode(arg)) {
    target = {
      repo: arg.repo,
      relPath: arg.record.relPath,
      side: arg.record.side,
      startLine: arg.record.startLine,
      endLine: arg.record.endLine,
      recordId: arg.record.id,
    };
  } else if (isCommentFileNode(arg)) {
    const first = arg.comments[0];
    target = {
      repo: arg.repo,
      relPath: arg.relPath,
      side: first?.side ?? 'head',
      startLine: first?.startLine ?? 1,
      endLine: first?.endLine ?? 1,
      ...(first ? { recordId: first.id } : {}),
    };
  } else if (isCommentThreadLike(arg)) {
    const threadInfo = await commentManager.resolveThreadInfo(arg);
    if (!threadInfo) return;
    const repo = await resolveRepo(threadInfo.repoRoot, cfg.gitPath);
    if (!repo) return;
    target = {
      repo,
      relPath: threadInfo.relPath,
      side: threadInfo.side,
      startLine: threadInfo.startLine,
      endLine: threadInfo.endLine,
      ...(threadInfo.recordId ? { recordId: threadInfo.recordId } : {}),
    };
  }

  if (!target) return;

  const revealRange = new vscode.Range(
    Math.max(0, target.startLine - 1),
    0,
    Math.max(0, target.endLine - 1),
    0,
  );
  const revealOpenedComment = async (
    opened: OpenedDiff,
    preferredSide: 'left' | 'right',
  ): Promise<void> => {
    if (!target.recordId) return;
    const targetUri = preferredSide === 'left' ? opened.leftUri : opened.rightUri;
    await commentManager.ensureCommentVisible(target.recordId, targetUri);
  };

  const views = target.side === 'amend' ? [amendView, changesView] : [changesView, amendView];

  // 1. Prefer an active Changes / Amend Changes comparison whose file & side match directly.
  for (const view of views) {
    const comparison = view.getComparison();
    if (!comparison || normalize(comparison.repo.root) !== normalize(target.repo.root)) continue;
    const file = view.findFile(target.repo.root, target.relPath);
    if (!file) continue;

    const matchesLeft = sideMatchesComment(comparison.left, target.side);
    const matchesRight = sideMatchesComment(comparison.right, target.side);
    if (!matchesLeft && !matchesRight) continue;

    const preferredSide: 'left' | 'right' = matchesLeft ? 'left' : 'right';
    const opened = await view.openFile(comparison, file, {
      revealLocation: { range: revealRange, preferredSide },
    });
    await view.revealFile(file.newPath);
    await revealOpenedComment(opened, preferredSide);
    return;
  }

  // 2. Specialized snapshot / worktree sides so the inline comment thread appears on the opened side.
  if (target.side === 'worktree') {
    const changesComp = changesView.getComparison();
    if (
      changesComp &&
      normalize(changesComp.repo.root) === normalize(target.repo.root) &&
      changesComp.left.kind === 'snapshot'
    ) {
      const file = changesView.findFile(target.repo.root, target.relPath);
      const oldRelPath =
        file && (file.status === 'R' || file.status === 'C') && file.oldPath
          ? file.oldPath
          : target.relPath;
      const right: Side = { kind: 'worktree', label: vscode.l10n.t('Working Tree') };
      const opened = await openFileDiff(target.repo, cfg, host.context, {
        left: changesComp.left,
        right,
        relPath: target.relPath,
        oldRelPath,
        title: diffTitle(target.relPath, changesComp.leftLabel, right.label),
        revealLocation: { range: revealRange, preferredSide: 'right' },
      });
      await revealOpenedComment(opened, 'right');
      return;
    }

    const base = await resolveBase(target.repo, cfg.baseRef, cfg.gitPath);
    if (base) {
      const baseLabel = `${base.ref}@${base.sha.slice(0, 7)}`;
      const right: Side = { kind: 'worktree', label: vscode.l10n.t('Working Tree') };
      const opened = await openFileDiff(target.repo, cfg, host.context, {
        left: { kind: 'snapshot', slot: 'base', sha: base.sha, label: baseLabel },
        right,
        relPath: target.relPath,
        title: diffTitle(target.relPath, baseLabel, right.label),
        revealLocation: { range: revealRange, preferredSide: 'right' },
      });
      await revealOpenedComment(opened, 'right');
      return;
    }
  } else if (target.side === 'amend') {
    const amendSha = await revParse(target.repo, 'HEAD@{1}', cfg.gitPath);
    if (amendSha) {
      const head = await headSha(target.repo, cfg.gitPath);
      const right: Side = head
        ? { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' }
        : { kind: 'worktree', label: vscode.l10n.t('Working Tree') };
      const opened = await openFileDiff(target.repo, cfg, host.context, {
        left: { kind: 'snapshot', slot: 'amend', sha: amendSha, label: 'HEAD@{1}' },
        right,
        relPath: target.relPath,
        title: diffTitle(target.relPath, 'HEAD@{1}', right.label),
        revealLocation: { range: revealRange, preferredSide: 'left' },
      });
      await revealOpenedComment(opened, 'left');
      return;
    }
  } else if (target.side === 'prev') {
    const [prevSha, head] = await Promise.all([
      revParse(target.repo, 'HEAD~1', cfg.gitPath),
      headSha(target.repo, cfg.gitPath),
    ]);
    if (prevSha && head) {
      const opened = await openFileDiff(target.repo, cfg, host.context, {
        left: { kind: 'snapshot', slot: 'prev', sha: prevSha, label: 'HEAD~1' },
        right: { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' },
        relPath: target.relPath,
        title: diffTitle(target.relPath, 'HEAD~1', 'HEAD'),
        revealLocation: { range: revealRange, preferredSide: 'left' },
      });
      await revealOpenedComment(opened, 'left');
      return;
    }
  } else if (target.side === 'index') {
    const head = await headSha(target.repo, cfg.gitPath);
    if (head) {
      try {
        const indexTree = await writeTreeFromIndex(target.repo, cfg.gitPath);
        const opened = await openFileDiff(target.repo, cfg, host.context, {
          left: { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' },
          right: { kind: 'snapshot', slot: 'index', sha: indexTree, label: 'Index' },
          relPath: target.relPath,
          title: diffTitle(target.relPath, 'HEAD', 'Index'),
          revealLocation: { range: revealRange, preferredSide: 'right' },
        });
        await revealOpenedComment(opened, 'right');
        return;
      } catch {
        // Fall through to general base diff if the index cannot be written.
      }
    }
  }

  // 3. File is part of an active Changes / Amend Changes view (e.g. comment from an older ref-* slot).
  const snapshotPath = await resolveExistingSnapshotFile(target.repo, target.side, target.relPath, cfg);
  for (const view of views) {
    const comparison = view.getComparison();
    if (!comparison || normalize(comparison.repo.root) !== normalize(target.repo.root)) continue;
    const file = view.findFile(target.repo.root, target.relPath);
    if (!file) continue;

    await view.openFile(comparison, file, {
      revealLocation: {
        ...(snapshotPath ? { uri: vscode.Uri.file(snapshotPath) } : {}),
        range: revealRange,
        preferredSide: 'right',
      },
    });
    await view.revealFile(file.newPath);
    return;
  }

  // 4. General base diff fallback.
  const base = await resolveBase(target.repo, cfg.baseRef, cfg.gitPath);
  if (base) {
    const baseLabel = `${base.ref}@${base.sha.slice(0, 7)}`;
    let right: Side | null = null;
    if (target.side === 'head') {
      const head = await headSha(target.repo, cfg.gitPath);
      if (head) right = { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' };
    }
    if (!right) {
      right = await resolveRightSide(target.repo, cfg);
    }
    if (right) {
      const preferredSide: 'left' | 'right' = target.side === 'base' ? 'left' : 'right';
      const matchesSide =
        preferredSide === 'left'
          ? target.side === 'base'
          : sideMatchesComment(right, target.side);
      const opened = await openFileDiff(target.repo, cfg, host.context, {
        left: { kind: 'snapshot', slot: 'base', sha: base.sha, label: baseLabel },
        right,
        relPath: target.relPath,
        title: diffTitle(target.relPath, baseLabel, right.label),
        revealLocation: {
          ...(!matchesSide && snapshotPath ? { uri: vscode.Uri.file(snapshotPath) } : {}),
          range: revealRange,
          preferredSide,
        },
      });
      if (matchesSide) {
        await revealOpenedComment(opened, preferredSide);
      }
      return;
    }
  }

  // 5. Final fallback when the repository has no commits / base ref yet.
  await openCommentInWorkingTree(
    target.repo,
    target.relPath,
    target.side,
    target.startLine,
    target.endLine,
    cfg,
  );
}

async function openCommentInWorkingTree(
  repo: RepoInfo,
  relPath: string,
  side: string,
  startLine: number,
  endLine: number,
  cfg: ExDiffConfig,
): Promise<void> {
  const worktreePath = await resolveExistingWorktreeFile(repo, relPath);
  if (!worktreePath) {
    await info(vscode.l10n.t('ExDiff: {0} does not exist in the working tree', relPath));
    return;
  }

  let mappedStart1 = startLine;
  let mappedEnd1 = endLine;
  if (side && side !== 'worktree') {
    const snapshotFile = await resolveExistingSnapshotFile(repo, side, relPath, cfg);
    if (snapshotFile) {
      if (startLine !== endLine) {
        [mappedStart1, mappedEnd1] = await mapFileLines(
          snapshotFile,
          worktreePath,
          [startLine, endLine],
          cfg.gitPath,
        );
      } else {
        mappedStart1 = await mapFileLine(snapshotFile, worktreePath, startLine, cfg.gitPath);
        mappedEnd1 = mappedStart1;
      }
    }
  }

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(worktreePath));
  const maxLine = Math.max(0, doc.lineCount - 1);
  const start0 = Math.min(Math.max(0, mappedStart1 - 1), maxLine);
  const end0 = Math.min(Math.max(start0, mappedEnd1 - 1), maxLine);
  const endChar = doc.lineCount > 0 ? doc.lineAt(end0).text.length : 0;
  await showWorktreeDocument(doc, new vscode.Selection(start0, 0, end0, endChar));
}

async function resolveExistingSnapshotFile(
  repo: RepoInfo,
  side: string,
  relPath: string,
  cfg: ExDiffConfig,
): Promise<string | null> {
  if (!side || side === 'worktree') return null;
  try {
    const paths = resolveSnapshotPaths(repo, side, cfg.snapshotDirTemplate);
    const candidate = resolveInside(paths.dir, relPath);
    return (await fileExists(candidate)) ? candidate : null;
  } catch {
    return null;
  }
}

function sideMatchesComment(comparisonSide: Side, commentSide: string): boolean {
  return comparisonSide.kind === 'worktree'
    ? commentSide === 'worktree'
    : comparisonSide.slot === commentSide;
}

function isCommentThreadLike(value: unknown): value is vscode.CommentThread {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<vscode.CommentThread>;
  return Boolean(candidate.uri && candidate.range && Array.isArray(candidate.comments));
}

async function clearFileComments(
  host: UiHost,
  commentManager: CommentManager,
  arg: unknown,
): Promise<void> {
  let repoRoot: string | null = null;
  let relPath: string | null = null;

  if (isChangesFileNode(arg)) {
    repoRoot = arg.comparison.repo.root;
    relPath = arg.file.newPath;
  } else if (isCommentFileNode(arg)) {
    repoRoot = arg.repo.root;
    relPath = arg.relPath;
  } else if (isCommentItemNode(arg)) {
    repoRoot = arg.repo.root;
    relPath = arg.record.relPath;
  } else {
    const editorContext = resolveEditorContext(arg);
    if (!editorContext || editorContext.sourceUri.scheme !== 'file') {
      await warn(vscode.l10n.t('ExDiff: No file is open'));
      return;
    }
    const resolved = await resolveSourceFile(editorContext.sourceUri, host.getConfig());
    if (!resolved) {
      await warn(notInRepo());
      return;
    }
    repoRoot = resolved.repo.root;
    relPath = resolved.relPath;
  }

  const count = await commentManager.clearFileComments(repoRoot, relPath);
  if (count === 0) {
    await info(vscode.l10n.t('ExDiff: No review comments in {0}', relPath));
  } else {
    await info(vscode.l10n.t('ExDiff: Cleared {0} review comment(s) in {1}', count, relPath));
  }
}

async function resolveCommentRepo(
  host: UiHost,
  commentManager: CommentManager,
  commentsView: CommentsView,
  resolveView: (arg?: unknown) => ChangesView,
  arg: unknown,
): Promise<RepoInfo | null> {
  if (isCommentFileNode(arg) || isCommentItemNode(arg)) return arg.repo;
  if (isChangesFileNode(arg)) return arg.comparison.repo;

  const candidates: RepoInfo[] = [];
  const seen = new Set<string>();
  const push = (candidate: RepoInfo | null | undefined): void => {
    if (!candidate) return;
    const key = normalize(candidate.root);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  push(commentsView.getRepo());
  push(resolveView(arg).getComparison()?.repo);
  push(await resolveActiveRepo(host.getConfig()));

  for (const repo of candidates) {
    if (commentManager.getRepoCommentCount(repo.root) > 0) return repo;
  }
  return candidates[0] ?? null;
}

async function clearAllComments(
  host: UiHost,
  commentManager: CommentManager,
  commentsView: CommentsView,
  resolveView: (arg?: unknown) => ChangesView,
  arg: unknown,
): Promise<void> {
  const repo = await resolveCommentRepo(host, commentManager, commentsView, resolveView, arg);
  if (!repo) {
    await warn(notInRepo());
    return;
  }

  const count = commentManager.getRepoCommentCount(repo.root);
  if (count === 0) {
    await info(vscode.l10n.t('ExDiff: No review comments to clear'));
    return;
  }

  const clearLabel = vscode.l10n.t('Clear All');
  const choice = await vscode.window.showWarningMessage(
    vscode.l10n.t('ExDiff: Clear all {0} review comment(s) in this repository?', count),
    { modal: true },
    clearLabel,
  );
  if (choice !== clearLabel) return;

  const cleared = await commentManager.clearRepoComments(repo.root);
  await info(vscode.l10n.t('ExDiff: Cleared {0} review comment(s)', cleared));
}

async function exportComments(
  host: UiHost,
  commentManager: CommentManager,
  commentsView: CommentsView,
  resolveView: (arg?: unknown) => ChangesView,
  arg: unknown,
  mode: 'clipboard' | 'editor',
): Promise<void> {
  const repo = await resolveCommentRepo(host, commentManager, commentsView, resolveView, arg);
  if (!repo) {
    await warn(notInRepo());
    return;
  }

  const { count, markdown } = commentManager.formatRepoComments(repo.root);
  if (count === 0) {
    await info(vscode.l10n.t('ExDiff: No review comments to export'));
    return;
  }

  if (mode === 'editor') {
    const doc = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: markdown,
    });
    await vscode.window.showTextDocument(doc, { preview: false });
    return;
  }

  await vscode.env.clipboard.writeText(markdown);
  const previewLabel = vscode.l10n.t('Open Preview');
  const choice = await vscode.window.showInformationMessage(
    vscode.l10n.t('ExDiff: Copied {0} review comment(s) to clipboard', count),
    previewLabel,
  );
  if (choice === previewLabel) {
    const doc = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: markdown,
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  }
}

// --- Restore Snapshot File -----------------------------------------------

async function restoreActiveSnapshotFile(host: UiHost, arg: unknown): Promise<void> {
  const editorContext = resolveEditorContext(arg);
  if (!editorContext) {
    await warn(vscode.l10n.t('ExDiff: No file is open'));
    return;
  }

  const cfg = host.getConfig();
  const candidates: vscode.Uri[] = [];
  if (editorContext.sourceUri.scheme === 'file') candidates.push(editorContext.sourceUri);
  if (
    editorContext.pairedDiffUri &&
    editorContext.pairedDiffUri.scheme === 'file' &&
    !candidates.some((uri) => uriEquals(uri, editorContext.pairedDiffUri!))
  ) {
    candidates.push(editorContext.pairedDiffUri);
  }

  const snapshotTargets: {
    uri: vscode.Uri;
    resolved: NonNullable<Awaited<ReturnType<typeof resolveSourceFile>>>;
  }[] = [];

  for (const uri of candidates) {
    const resolved = await resolveSourceFile(uri, cfg);
    if (resolved?.isSnapshotOrEmpty) {
      snapshotTargets.push({ uri, resolved });
    }
  }

  if (snapshotTargets.length === 0) {
    await info(vscode.l10n.t('ExDiff: Current file is not a snapshot file'));
    return;
  }

  const restoredLabels: string[] = [];
  let missingMeta = false;

  for (const { uri, resolved } of snapshotTargets) {
    if (resolved.isEmptyPlaceholder) {
      await fs.writeFile(uri.fsPath, '', 'utf8');
      restoredLabels.push(resolved.relPath);
      continue;
    }
    if (!resolved.snapshotSlot) continue;

    const outcome = await withExProgress(
      vscode.l10n.t('Restoring snapshot file…'),
      async (_report, signal) =>
        await restoreSnapshotFile(resolved.repo, resolved.snapshotSlot!, resolved.relPath, cfg, {
          signal,
        }),
    );
    if (outcome.restored) {
      restoredLabels.push(`${resolved.snapshotSlot}/${resolved.relPath}`);
    } else if (outcome.reason === 'missing-meta') {
      missingMeta = true;
    }
  }

  // If the active editor holds a dirty in-memory buffer for a restored snapshot,
  // revert it so VS Code immediately displays the clean disk bytes.
  const activeEditor = vscode.window.activeTextEditor;
  if (
    activeEditor &&
    activeEditor.document.isDirty &&
    snapshotTargets.some(({ uri }) => uriEquals(uri, activeEditor.document.uri))
  ) {
    try {
      await vscode.commands.executeCommand('workbench.action.files.revert');
    } catch {
      // Reverting is best-effort; on-disk file is already restored.
    }
  }

  if (restoredLabels.length > 0) {
    await info(vscode.l10n.t('ExDiff: Restored snapshot file ({0})', restoredLabels.join(', ')));
  } else if (missingMeta) {
    await warn(
      vscode.l10n.t('ExDiff: Cannot restore snapshot file because snapshot metadata is missing'),
    );
  }
}

async function markViewedAndOpenNext(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  arg: unknown,
): Promise<void> {
  const target = await resolveReviewTarget(host, changesView, amendView, arg);
  if (!target) {
    await info(vscode.l10n.t('ExDiff: Current file is not in the Changes list'));
    return;
  }
  await target.view.markFilesViewed([target.relPath], true);
  const outcome = await target.view.openNextUnviewed(target.relPath);
  if (outcome === 'all-viewed') {
    await info(
      vscode.l10n.t(
        'ExDiff: All {0} files have been marked as viewed',
        target.view.getTotalFileCount(),
      ),
    );
  }
}

async function openNextUnviewed(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  resolveView: (arg?: unknown) => ChangesView,
  arg: unknown,
): Promise<void> {
  const activeTarget = await resolveReviewTarget(host, changesView, amendView, arg);
  const view = activeTarget ? activeTarget.view : resolveView(arg);
  const outcome = await view.openNextUnviewed(activeTarget?.relPath);
  if (outcome === 'empty') {
    await info(vscode.l10n.t('ExDiff: No changed files to review'));
  } else if (outcome === 'all-viewed') {
    await info(
      vscode.l10n.t(
        'ExDiff: All {0} files have been marked as viewed',
        view.getTotalFileCount(),
      ),
    );
  }
}

async function resolveReviewTarget(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  arg: unknown,
): Promise<ReviewTarget | null> {
  if (isChangesFileNode(arg)) {
    const view = arg.mode === 'amend' ? amendView : changesView;
    return { view, relPath: arg.file.newPath };
  }

  const editorContext = resolveEditorContext(arg);
  if (!editorContext || editorContext.sourceUri.scheme !== 'file') return null;

  const cfg = host.getConfig();
  const candidates: { repo: RepoInfo; relPath: string }[] = [];

  const primary = await resolveSourceFile(editorContext.sourceUri, cfg);
  if (primary) candidates.push({ repo: primary.repo, relPath: primary.relPath });

  if (editorContext.pairedDiffUri && editorContext.pairedDiffUri.scheme === 'file') {
    const paired = await resolveSourceFile(editorContext.pairedDiffUri, cfg);
    if (paired) candidates.push({ repo: paired.repo, relPath: paired.relPath });
  }
  if (candidates.length === 0) return null;

  const views = isActiveTabAmendDiff() ? [amendView, changesView] : [changesView, amendView];
  for (const view of views) {
    for (const candidate of candidates) {
      const matched = view.findFile(candidate.repo.root, candidate.relPath);
      if (matched) return { view, relPath: matched.newPath };
    }
  }
  return null;
}

function isActiveTabAmendDiff(): boolean {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (!isTabInputTextDiff(activeTab?.input)) return false;
  return (
    activeTab.input.original.scheme === 'file' &&
    /[\\/]amend[\\/]/.test(activeTab.input.original.fsPath)
  );
}

/**
 * Keeps `exdiff.isSnapshotEditor`, `exdiff.activeFileReviewState` and
 * `exdiff.activeFileHighlighted` in sync with the active editor and both
 * Changes views, and automatically sets snapshot editors read-only in session
 * when `exdiff.readonlySnapshots` is enabled.
 */
function trackEditorContext(
  host: UiHost,
  changesView: ChangesView,
  amendView: ChangesView,
  commentManager: CommentManager,
): void {
  let sequence = 0;
  const sessionLockedUris = new Set<string>();

  const setContexts = (
    isSnapshot: boolean,
    reviewState: 'unviewed' | 'viewed' | 'none',
    highlighted: boolean,
    hasComments: boolean,
  ): void => {
    void vscode.commands.executeCommand('setContext', 'exdiff.isSnapshotEditor', isSnapshot);
    void vscode.commands.executeCommand('setContext', 'exdiff.activeFileReviewState', reviewState);
    void vscode.commands.executeCommand('setContext', 'exdiff.activeFileHighlighted', highlighted);
    void vscode.commands.executeCommand('setContext', 'exdiff.activeFileHasComments', hasComments);
  };

  const lockPrimarySnapshotIfNeeded = async (
    cfg: ExDiffConfig,
    token: number,
  ): Promise<void> => {
    if (!cfg.readonlySnapshots) return;
    const primaryUri = activePrimaryEditorUri();
    if (!primaryUri || primaryUri.scheme !== 'file') return;

    const key = normalize(primaryUri.fsPath);
    if (sessionLockedUris.has(key)) return;

    const resolved = await resolveSourceFile(primaryUri, cfg);
    if (token !== sequence || !resolved?.isSnapshotOrEmpty) return;

    const currentPrimary = activePrimaryEditorUri();
    if (!currentPrimary || !uriEquals(currentPrimary, primaryUri)) return;

    sessionLockedUris.add(key);
    try {
      await vscode.commands.executeCommand('workbench.action.files.setActiveEditorReadonlyInSession');
    } catch {
      // Older or restricted hosts may reject the session read-only command.
    }
  };

  const update = (): void => {
    const token = ++sequence;
    const editorContext = resolveEditorContext(undefined);
    const uri = editorContext?.sourceUri;
    if (!uri || uri.scheme !== 'file') {
      setContexts(false, 'none', false, false);
      return;
    }

    const cfg = host.getConfig();
    void (async () => {
      const primary = await resolveSourceFile(uri, cfg);
      if (token !== sequence) return;

      const isSnapshot = Boolean(primary?.isSnapshotOrEmpty);
      const candidates: { repo: RepoInfo; relPath: string }[] = [];
      if (primary) candidates.push({ repo: primary.repo, relPath: primary.relPath });

      if (editorContext.pairedDiffUri && editorContext.pairedDiffUri.scheme === 'file') {
        const paired = await resolveSourceFile(editorContext.pairedDiffUri, cfg);
        if (token !== sequence) return;
        if (paired) candidates.push({ repo: paired.repo, relPath: paired.relPath });
      }

      let reviewState: 'unviewed' | 'viewed' | 'none' = 'none';
      let highlighted = false;
      const views = isActiveTabAmendDiff() ? [amendView, changesView] : [changesView, amendView];
      outer: for (const view of views) {
        for (const candidate of candidates) {
          const state = view.getFileReviewState(candidate.repo.root, candidate.relPath);
          if (state) {
            reviewState = state;
            highlighted = view.getFileHighlightState(candidate.repo.root, candidate.relPath);
            break outer;
          }
        }
      }

      const hasComments = candidates.some(
        (candidate) => commentManager.getFileCommentCount(candidate.repo.root, candidate.relPath) > 0,
      );

      setContexts(isSnapshot, reviewState, highlighted, hasComments);
      await lockPrimarySnapshotIfNeeded(cfg, token);
    })().catch(() => {
      if (token !== sequence) return;
      setContexts(false, 'none', false, false);
    });
  };

  update();
  host.context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => update()),
    vscode.window.tabGroups.onDidChangeTabs(() => update()),
    vscode.window.tabGroups.onDidChangeTabGroups(() => update()),
    changesView.onDidChangeReviewState(() => update()),
    amendView.onDidChangeReviewState(() => update()),
    commentManager.onDidChangeComments(() => update()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('exdiff.readonlySnapshots')) {
        sessionLockedUris.clear();
        update();
      } else if (
        event.affectsConfiguration('exdiff.snapshotDir') ||
        event.affectsConfiguration('exdiff.gitPath')
      ) {
        update();
      }
    }),
  );
}

/**
 * Returns the URI that VS Code's `setActiveEditorReadonlyInSession` targets
 * (`TabInputTextDiff.modified` for diff editors, `TabInputText.uri` for normal
 * editors), so read-only locking only ever fires when that primary side is a
 * snapshot — never when it is the live working tree.
 */
function activePrimaryEditorUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (isTabInputTextDiff(input)) return input.modified;
  if (typeof vscode.TabInputText === 'function' && input instanceof vscode.TabInputText) {
    return input.uri;
  }
  return vscode.window.activeTextEditor?.document.uri;
}

interface EditorInvocationContext {
  sourceUri: vscode.Uri;
  editor?: vscode.TextEditor;
  pairedDiffUri?: vscode.Uri;
}

function resolveEditorContext(arg: unknown): EditorInvocationContext | null {
  const passedUri = isUri(arg) ? arg : undefined;
  const activeEditor = vscode.window.activeTextEditor;
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const diffInput = isTabInputTextDiff(activeTab?.input) ? activeTab.input : undefined;

  if (diffInput) {
    const activeInDiff =
      activeEditor !== undefined &&
      (uriEquals(activeEditor.document.uri, diffInput.original) ||
        uriEquals(activeEditor.document.uri, diffInput.modified));
    const passedInDiff =
      !passedUri ||
      uriEquals(passedUri, diffInput.original) ||
      uriEquals(passedUri, diffInput.modified);

    if (activeInDiff && passedInDiff) {
      const sourceUri = activeEditor.document.uri;
      const pairedDiffUri = uriEquals(sourceUri, diffInput.original)
        ? diffInput.modified
        : diffInput.original;
      return { sourceUri, editor: activeEditor, pairedDiffUri };
    }

    if (passedInDiff) {
      const sourceUri = passedUri ?? diffInput.modified;
      const pairedDiffUri = uriEquals(sourceUri, diffInput.original)
        ? diffInput.modified
        : diffInput.original;
      return { sourceUri, editor: findVisibleEditor(sourceUri), pairedDiffUri };
    }
  }

  if (passedUri) {
    const otherDiff = findDiffInputForUri(passedUri);
    if (otherDiff) {
      const pairedDiffUri = uriEquals(passedUri, otherDiff.original)
        ? otherDiff.modified
        : otherDiff.original;
      return { sourceUri: passedUri, editor: findVisibleEditor(passedUri), pairedDiffUri };
    }
  }

  const sourceUri = passedUri ?? activeEditor?.document.uri;
  if (!sourceUri) return null;

  const editor =
    activeEditor && uriEquals(activeEditor.document.uri, sourceUri)
      ? activeEditor
      : findVisibleEditor(sourceUri);
  return { sourceUri, editor };
}

function findDiffInputForUri(uri: vscode.Uri): vscode.TabInputTextDiff | undefined {
  for (const group of vscode.window.tabGroups.all) {
    const input = group.activeTab?.input;
    if (
      isTabInputTextDiff(input) &&
      (uriEquals(uri, input.original) || uriEquals(uri, input.modified))
    ) {
      return input;
    }
  }
  return undefined;
}

async function resolveExistingWorktreeFile(
  repo: RepoInfo,
  primaryRelPath: string,
  fallbackRelPath?: string,
): Promise<string | null> {
  const primary = resolveInside(repo.root, primaryRelPath);
  if (await fileExists(primary)) return primary;

  if (fallbackRelPath && fallbackRelPath !== primaryRelPath) {
    const fallback = resolveInside(repo.root, fallbackRelPath);
    if (await fileExists(fallback)) return fallback;
  }
  return null;
}

async function openWorktreeDocument(
  worktreePath: string,
  desiredSelection?: vscode.Selection,
): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(worktreePath));
  await showWorktreeDocument(doc, desiredSelection);
}

async function showWorktreeDocument(
  doc: vscode.TextDocument,
  desiredSelection?: vscode.Selection,
): Promise<void> {
  const selection = desiredSelection ? clampSelection(doc, desiredSelection) : undefined;
  const shown = await vscode.window.showTextDocument(doc, {
    preview: false,
    ...(selection ? { selection } : {}),
  });
  if (selection) {
    shown.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
}

function clampSelection(doc: vscode.TextDocument, selection: vscode.Selection): vscode.Selection {
  const anchor = clampPosition(doc, selection.anchor);
  const active = clampPosition(doc, selection.active);
  return new vscode.Selection(anchor, active);
}

function clampPosition(doc: vscode.TextDocument, position: vscode.Position): vscode.Position {
  const maxLine = Math.max(0, doc.lineCount - 1);
  const line = Math.min(Math.max(0, position.line), maxLine);
  const maxChar = doc.lineCount > 0 ? doc.lineAt(line).text.length : 0;
  const character = Math.min(Math.max(0, position.character), maxChar);
  return new vscode.Position(line, character);
}

function effectiveSourceSelection(editor: vscode.TextEditor): vscode.Selection {
  const selection = editor.selection;
  if (
    selection.isEmpty &&
    selection.active.line === 0 &&
    selection.active.character === 0 &&
    editor.visibleRanges.length > 0 &&
    editor.visibleRanges[0].start.line > 0
  ) {
    const visibleLine = editor.visibleRanges[0].start.line;
    return new vscode.Selection(visibleLine, 0, visibleLine, 0);
  }
  return selection;
}

function findVisibleEditor(uri: vscode.Uri): vscode.TextEditor | undefined {
  return vscode.window.visibleTextEditors.find((candidate) =>
    uriEquals(candidate.document.uri, uri),
  );
}

function uriEquals(a: vscode.Uri, b: vscode.Uri): boolean {
  if (a.scheme !== b.scheme) return false;
  if (a.scheme === 'file') return normalize(a.fsPath) === normalize(b.fsPath);
  return a.toString() === b.toString();
}

function isTabInputTextDiff(input: unknown): input is vscode.TabInputTextDiff {
  return (
    typeof vscode.TabInputTextDiff === 'function' && input instanceof vscode.TabInputTextDiff
  );
}

function isUri(value: unknown): value is vscode.Uri {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { scheme?: unknown; fsPath?: unknown };
  return typeof candidate.scheme === 'string' && typeof candidate.fsPath === 'string';
}

// --- helpers -------------------------------------------------------------

async function resolveRightSide(repo: RepoInfo, cfg: ExDiffConfig): Promise<Side | null> {
  if (cfg.rightSide === 'workingTree') {
    return { kind: 'worktree', label: vscode.l10n.t('Working Tree') };
  }
  const head = await headSha(repo, cfg.gitPath);
  if (!head) {
    await warn(vscode.l10n.t('ExDiff: No commits yet, cannot compare with HEAD'));
    return null;
  }
  return { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' };
}

async function singleTarget(host: UiHost, uri: vscode.Uri | undefined): Promise<FileTarget | null> {
  const cfg = host.getConfig();
  const targetUri = uri ?? activeFileUri();
  if (!targetUri) {
    await warn(vscode.l10n.t('ExDiff: No file is open'));
    return null;
  }
  const target = await resolveTarget(targetUri, cfg);
  if (!target) {
    await warn(notInRepo());
    return null;
  }
  return target;
}

async function requireRepo(host: UiHost): Promise<RepoInfo | null> {
  const repo = await resolveActiveRepo(host.getConfig());
  if (!repo) {
    await warn(notInRepo());
    return null;
  }
  return repo;
}

/** Shared notification text: the command needs a file that belongs to a repository. */
function notInRepo(): string {
  return vscode.l10n.t('ExDiff: Current file is not in a Git repository');
}

/** Shared notification text for an unresolvable `exdiff.baseRef`. */
function missingBaseRef(baseRef: string): string {
  if (baseRef.trim() === 'auto') {
    return vscode.l10n.t('ExDiff: Cannot detect a base branch (exdiff.baseRef)');
  }
  return vscode.l10n.t('ExDiff: Cannot find base ref "{0}" (exdiff.baseRef)', baseRef);
}

function collectTargets(uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] {
  const result: vscode.Uri[] = [];
  const seen = new Set<string>();

  const add = (value: unknown): void => {
    if (!isFileUri(value)) return;
    const key = normalize(value.fsPath);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(value);
  };

  if (Array.isArray(uris)) {
    for (const item of uris) add(item);
  }
  add(uri);
  if (result.length === 0) add(activeFileUri());
  return result;
}

function isFileUri(value: unknown): value is vscode.Uri {
  return isUri(value) && value.scheme === 'file';
}
