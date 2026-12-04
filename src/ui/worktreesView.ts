import * as path from 'node:path';
import * as vscode from 'vscode';

import type { RepoInfo } from '../core/types';
import { resolveRepo } from '../core/git';
import { readRepoState } from '../core/state';
import { isWorktreeDirty, listWorktrees, type WorktreeInfo } from '../core/worktree';
import type { UiHost } from './host';
import { resolveActiveRepo } from './repo';
import { normalize } from './snapshots';

/** Internal command invoked when clicking a worktree row in the sidebar. */
export const OPEN_WORKTREE_NODE_COMMAND = 'exdiff.internal.openWorktree';

/** Item exposed by the Review Worktrees tree view. */
export interface WorktreeNode {
  kind: 'worktree';
  id: string;
  repo: RepoInfo;
  worktree: WorktreeInfo;
  dirty: boolean;
  isCurrent: boolean;
  reviewLabel?: string;
  reviewBaseRef?: string;
}

/** Type guard for worktree nodes passed from `view/item/context`. */
export function isWorktreeNode(value: unknown): value is WorktreeNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<WorktreeNode>;
  return candidate.kind === 'worktree' && Boolean(candidate.worktree && candidate.repo);
}

/**
 * Dedicated sidebar view (`exdiff.worktrees`) for review worktrees and
 * one-click PR/branch checkout.
 *
 * Returns an empty root array when no linked worktrees exist so VS Code
 * renders the prominent `viewsWelcome` CTA button ("Checkout PR / Branch for
 * Review…").
 */
export class WorktreesView implements vscode.TreeDataProvider<WorktreeNode>, vscode.Disposable {
  private readonly host: UiHost;
  private readonly view: vscode.TreeView<WorktreeNode>;
  private readonly emitter = new vscode.EventEmitter<WorktreeNode | undefined | void>();
  private readonly disposables: vscode.Disposable[] = [];
  private nodes: WorktreeNode[] = [];
  private watchers: vscode.Disposable[] = [];
  private watchedCommonDir: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refreshSequence = 0;
  private disposed = false;

  readonly onDidChangeTreeData = this.emitter.event;

  constructor(host: UiHost) {
    this.host = host;
    this.view = vscode.window.createTreeView('exdiff.worktrees', {
      treeDataProvider: this,
      showCollapseAll: false,
    });

    this.disposables.push(
      this.view,
      this.emitter,
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) this.scheduleRefresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('exdiff.gitPath')) this.scheduleRefresh();
      }),
    );

    void this.refresh();
  }

  async refresh(): Promise<void> {
    const token = ++this.refreshSequence;
    const cfg = this.host.getConfig();
    const repo = await resolveActiveRepo(cfg);
    if (this.disposed || token !== this.refreshSequence) return;

    if (!repo) {
      this.nodes = [];
      this.view.description = undefined;
      this.emitter.fire();
      return;
    }

    this.watch(repo);

    const worktrees = await listWorktrees(repo, cfg.gitPath);
    const linked = worktrees.filter((wt) => !wt.isMain);
    const currentRoot = normalize(repo.root);

    const enriched = await Promise.all(
      linked.map(async (wt): Promise<WorktreeNode> => {
        const isCurrent = normalize(wt.path) === currentRoot;
        let dirty = false;
        let reviewLabel: string | undefined;
        let reviewBaseRef: string | undefined;

        if (!wt.prunable) {
          dirty = await isWorktreeDirty(wt.path, cfg.gitPath);
          const wtRepo = await resolveRepo(wt.path, cfg.gitPath);
          if (wtRepo) {
            const state = await readRepoState(wtRepo);
            reviewLabel = state.review?.label;
            reviewBaseRef = state.review?.baseRef;
          }
        }

        return {
          kind: 'worktree',
          id: `wt:${normalize(wt.path)}`,
          repo,
          worktree: wt,
          dirty,
          isCurrent,
          reviewLabel,
          reviewBaseRef,
        };
      }),
    );

    if (this.disposed || token !== this.refreshSequence) return;

    this.nodes = enriched;
    this.view.description = enriched.length > 0 ? String(enriched.length) : undefined;
    this.emitter.fire();
  }

  getChildren(element?: WorktreeNode): vscode.ProviderResult<WorktreeNode[]> {
    if (element) return [];
    return this.nodes;
  }

  getTreeItem(node: WorktreeNode): vscode.TreeItem {
    const wt = node.worktree;
    const item = new vscode.TreeItem(
      path.basename(wt.path),
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = node.id;

    const refText = wt.branch
      ? wt.branch
      : wt.detached && wt.head
        ? `detached@${wt.head.slice(0, 7)}`
        : wt.head.slice(0, 7) || vscode.l10n.t('unknown');

    const headSummary = node.reviewBaseRef
      ? `${refText} ← ${node.reviewBaseRef}`
      : refText;

    const descParts = [
      headSummary,
      node.dirty ? vscode.l10n.t('uncommitted changes') : undefined,
      wt.prunable ? vscode.l10n.t('missing on disk') : undefined,
      node.isCurrent ? vscode.l10n.t('current window') : undefined,
    ].filter(Boolean);
    item.description = descParts.join(' · ');

    const tooltipLines = [wt.path];
    if (node.reviewLabel) tooltipLines.push(node.reviewLabel);
    if (node.reviewBaseRef) {
      tooltipLines.push(vscode.l10n.t('Base ref: {0}', node.reviewBaseRef));
    }
    tooltipLines.push(refText);
    if (node.dirty) tooltipLines.push(vscode.l10n.t('Has uncommitted changes'));
    if (wt.prunable) tooltipLines.push(vscode.l10n.t('Missing on disk — can be pruned'));
    item.tooltip = tooltipLines.join('\n');

    if (wt.prunable) {
      item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
      item.contextValue = 'exdiff.worktree.prunable';
    } else if (node.isCurrent) {
      item.iconPath = new vscode.ThemeIcon(
        'folder-active',
        new vscode.ThemeColor('testing.iconPassed'),
      );
      item.contextValue = 'exdiff.worktree.current';
    } else if (node.dirty) {
      item.iconPath = new vscode.ThemeIcon(
        'folder-opened',
        new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'),
      );
      item.contextValue = 'exdiff.worktree.dirty';
    } else {
      // Avoid `ThemeIcon('folder')`: VS Code treats id `'folder'` as
      // `ThemeIcon.Folder` (delegated to the File Icon Theme), which renders
      // blank in the default Seti theme and shifts normal rows relative to
      // codicon rows (`warning`, `folder-active`, `folder-opened`).
      item.iconPath = new vscode.ThemeIcon('root-folder');
      item.contextValue = 'exdiff.worktree';
    }

    if (!wt.prunable && !node.isCurrent) {
      item.command = {
        command: OPEN_WORKTREE_NODE_COMMAND,
        title: vscode.l10n.t('Open Worktree'),
        arguments: [node],
      };
    }

    return item;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.disposeWatchers();
    for (const d of this.disposables) d.dispose();
  }

  private scheduleRefresh(delay = 500): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
  }

  private watch(repo: RepoInfo): void {
    const key = normalize(repo.commondir);
    if (this.watchedCommonDir === key) return;

    this.disposeWatchers();
    this.watchedCommonDir = key;

    try {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(path.resolve(repo.commondir)), 'worktrees/**'),
      );
      const schedule = (): void => this.scheduleRefresh();
      this.watchers.push(
        watcher,
        watcher.onDidChange(schedule),
        watcher.onDidCreate(schedule),
        watcher.onDidDelete(schedule),
      );
    } catch {
      // Best-effort watching only.
    }
  }

  private disposeWatchers(): void {
    for (const d of this.watchers) d.dispose();
    this.watchers = [];
    this.watchedCommonDir = null;
  }
}
