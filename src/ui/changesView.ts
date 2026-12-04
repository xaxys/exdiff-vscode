import * as path from 'node:path';
import * as vscode from 'vscode';

import type { ChangedFile, ExDiffConfig, FileStatus, RepoInfo } from '../core/types';
import {
  changedFilesWithSignatures,
  headSha,
  reflogEntries,
  resolveBase,
  revParse,
} from '../core/git';
import {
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
  type FileTreeNode,
  type HighlightMap,
  type ViewedMap,
} from '../core/review';
import type { Comparison, DiffRevealLocation, OpenedDiff } from './diff';
import { openPathDiff } from './diff';
import { errorMessage, isCancellation } from './errors';
import type { UiHost } from './host';
import { resolveActiveRepo, resolveInside } from './repo';
import { isSameOrInside, normalize } from './snapshots';

/** Internal commands used by the tree items (not part of the public palette). */
export const OPEN_CHANGED_FILE_COMMAND = 'exdiff.internal.openChangedFile';
export const TOGGLE_VIEWED_GROUP_COMMAND = 'exdiff.internal.toggleViewedGroup';

/** Virtual URI scheme used solely for applying FileDecoration highlights to tree items. */
export const HIGHLIGHT_ITEM_SCHEME = 'exdiff-item';

/**
 * Provides theme-native amber color for highlighted diff files and folders in
 * the Changes / Amend Changes views without adding a duplicate trailing badge
 * or interfering with real `file:` Git decorations.
 */
export class ChangesHighlightDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== HIGHLIGHT_ITEM_SCHEME) return undefined;
    if (uri.query === 'hl=1') {
      return new vscode.FileDecoration(
        undefined,
        vscode.l10n.t('Highlighted for follow-up review'),
        new vscode.ThemeColor('list.warningForeground'),
      );
    }
    if (uri.query === 'hl=folder') {
      return new vscode.FileDecoration(
        undefined,
        vscode.l10n.t('Contains highlighted files'),
        new vscode.ThemeColor('list.warningForeground'),
      );
    }
    return undefined;
  }
}

const LAYOUT_STORAGE_KEY = 'exdiff.changesLayout';
const FOLD_VIEWED_STORAGE_KEY = 'exdiff.foldViewed';

const STATUS_ICON: Record<FileStatus, string> = {
  A: 'diff-added',
  M: 'diff-modified',
  D: 'diff-removed',
  R: 'diff-renamed',
  C: 'diff-renamed',
  T: 'diff-modified',
  U: 'warning',
  X: 'warning',
  B: 'diff-modified',
};

export type ChangesViewMode = 'base' | 'amend';
export type ChangesLayout = 'list' | 'tree';

/** File item exposed by the Changes / Amend Changes tree views. */
export interface ChangesFileNode {
  kind: 'file';
  id: string;
  mode: ChangesViewMode;
  file: ChangedFile;
  comparison: Comparison;
  viewed: boolean;
  highlighted: boolean;
  commentCount: number;
  updatedSinceViewed: boolean;
  label: string;
  parent?: ChangesNode;
}

/** Directory folder item shown when the view is in tree layout mode. */
export interface ChangesFolderNode {
  kind: 'folder';
  id: string;
  mode: ChangesViewMode;
  name: string;
  relDir: string;
  files: ChangedFile[];
  children: ChangesNode[];
  parent?: ChangesNode;
}

/** Click-to-toggle header that folds viewed files out of the active review list without shifting tree indentation. */
export interface ChangesViewedGroupNode {
  kind: 'viewedGroup';
  id: string;
  mode: ChangesViewMode;
  expanded: boolean;
  totalCount: number;
}

interface ChangesInfoNode {
  kind: 'info';
  id: string;
  label: string;
  icon?: string;
  iconColor?: string;
}

type ChangesNode =
  | ChangesFileNode
  | ChangesFolderNode
  | ChangesViewedGroupNode
  | ChangesInfoNode;

/** Type guard for file items invoked from `view/item/context`. */
export function isChangesFileNode(value: unknown): value is ChangesFileNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ChangesFileNode>;
  return (
    candidate.kind === 'file' &&
    Boolean(candidate.file && typeof candidate.file.newPath === 'string') &&
    Boolean(candidate.comparison && candidate.comparison.repo)
  );
}

/** Type guard for folder items invoked from `view/item/context`. */
export function isChangesFolderNode(value: unknown): value is ChangesFolderNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ChangesFolderNode>;
  return (
    candidate.kind === 'folder' &&
    typeof candidate.relDir === 'string' &&
    Array.isArray(candidate.files)
  );
}

/** Type guard for the `Viewed (N)` group item invoked from `view/item/context`. */
export function isChangesViewedGroupNode(value: unknown): value is ChangesViewedGroupNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ChangesViewedGroupNode>;
  return candidate.kind === 'viewedGroup' && typeof candidate.totalCount === 'number';
}

export interface ChangesViewOptions {
  mode?: ChangesViewMode;
  viewId?: string;
}

/**
 * Tree view listing the files changed between two revisions, with GitHub-style
 * review tracking:
 *
 * - Per-file (and per-folder in tree mode) "Viewed" checkboxes.
 * - Viewed files fold automatically into a collapsed `Viewed (N)` group.
 * - Any modification to a file (new commit, amend, rebase, or working-tree edit)
 *   invalidates its content fingerprint and automatically unfolds it with an
 *   "Updated" marker while leaving untouched files folded.
 * - Switchable between flat List view and compacted directory Tree view.
 */
export class ChangesView implements vscode.TreeDataProvider<ChangesNode>, vscode.Disposable {
  private readonly host: UiHost;
  private readonly mode: ChangesViewMode;
  private readonly view: vscode.TreeView<ChangesNode>;
  private readonly emitter = new vscode.EventEmitter<ChangesNode | undefined | void>();
  private readonly reviewStateEmitter = new vscode.EventEmitter<void>();
  private readonly interactionEmitter = new vscode.EventEmitter<ChangesViewMode>();
  private readonly disposables: vscode.Disposable[] = [];

  readonly onDidChangeTreeData = this.emitter.event;
  /** Fires whenever the file list, comparison, or viewed state changes. */
  readonly onDidChangeReviewState = this.reviewStateEmitter.event;
  /** Fires whenever the user interacts with items in this view. */
  readonly onDidInteract = this.interactionEmitter.event;

  private comparison: Comparison | null = null;
  private explicit = false;
  private files: ChangedFile[] = [];
  private signatures = new Map<string, string>();
  private scopeKey: string | null = null;
  private highlightScopeKey: string | null = null;
  private viewed: ViewedMap = {};
  private highlights: HighlightMap = {};
  private commentCountProvider?: (repoRoot: string, relPath: string) => number;
  private readonly updatedSinceViewed = new Set<string>();
  private layout: ChangesLayout;
  private foldViewed: boolean;
  private viewedExpanded = false;
  private emptyMessage: string | null = vscode.l10n.t('Loading…');
  private nodes: ChangesNode[] = [];
  private fileNodesByPath = new Map<string, ChangesFileNode>();
  private repo: RepoInfo | null = null;
  private watchers: vscode.Disposable[] = [];
  private watchedRoot: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refreshSequence = 0;
  private refreshAbort: AbortController | null = null;
  private disposed = false;

  constructor(host: UiHost, options: ChangesViewOptions = {}) {
    this.host = host;
    this.mode = options.mode ?? 'base';
    this.layout = readStoredLayout(host.context.workspaceState);
    this.foldViewed = readStoredFoldViewed(host.context.workspaceState);

    this.view = vscode.window.createTreeView(options.viewId ?? 'exdiff.changes', {
      treeDataProvider: this,
      showCollapseAll: false,
      manageCheckboxStateManually: true,
    });

    this.disposables.push(
      this.view,
      this.view.onDidChangeCheckboxState((event) => {
        this.interactionEmitter.fire(this.mode);
        void this.handleCheckboxChange(event);
      }),
      this.view.onDidChangeSelection((event) => {
        if (event.selection.length > 0) this.interactionEmitter.fire(this.mode);
      }),
      vscode.workspace.onDidSaveTextDocument((document) => this.onDidSave(document)),
      vscode.workspace.onDidCreateFiles((event) => this.onDidTouchFiles(event.files)),
      vscode.workspace.onDidDeleteFiles((event) => this.onDidTouchFiles(event.files)),
      vscode.workspace.onDidRenameFiles((event) =>
        this.onDidTouchFiles(event.files.flatMap((entry) => [entry.oldUri, entry.newUri])),
      ),
      vscode.workspace.onDidChangeConfiguration((event) => this.onDidChangeConfiguration(event)),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) this.scheduleRefresh();
      }),
    );

    this.rebuildNodes(this.host.getConfig());
    this.view.description = this.describe();
    void this.refresh();
  }

  // --- public API ---------------------------------------------------------

  getMode(): ChangesViewMode {
    return this.mode;
  }

  isVisible(): boolean {
    return this.view.visible;
  }

  hasFiles(): boolean {
    return this.files.length > 0;
  }

  /** Rebuilds the view; `resetComparison` returns to the configured base → HEAD. */
  async refresh(options: { resetComparison?: boolean } = {}): Promise<void> {
    if (options.resetComparison) this.resetComparison();
    await this.refreshNow();
  }

  /** Switches the view to an arbitrary comparison (used by Compare Two Refs). */
  setComparison(comparison: Comparison): void {
    this.explicit = true;
    this.comparison = comparison;
    this.updatedSinceViewed.clear();
    void this.refresh();
  }

  getComparison(): Comparison | null {
    return this.comparison;
  }

  /** Drops an explicit comparison so the next refresh uses base → HEAD again. */
  resetComparison(): void {
    this.explicit = false;
    this.comparison = null;
    this.updatedSinceViewed.clear();
  }

  async openFile(
    comparison: Comparison,
    file: ChangedFile,
    options?: { revealLocation?: DiffRevealLocation },
  ): Promise<OpenedDiff> {
    this.interactionEmitter.fire(this.mode);
    const cfg = this.host.getConfig();
    const renamed = file.status === 'R' || file.status === 'C';
    // `changedFiles(from, to)` reports oldPath for the left/from revision and
    // newPath for the right/to revision, so this holds for swapped comparisons
    // as well (their rename records are simply reversed).
    const oldPath = renamed ? file.oldPath ?? file.newPath : file.newPath;
    return await openPathDiff(
      comparison.repo,
      cfg,
      this.host.context,
      comparison,
      oldPath,
      file.newPath,
      options,
    );
  }

  // --- review & layout API ------------------------------------------------

  setCommentCountProvider(provider: (repoRoot: string, relPath: string) => number): void {
    this.commentCountProvider = provider;
    this.rerender();
  }

  /** Re-renders tree items and header description from in-memory state (no Git calls). */
  refreshVisuals(): void {
    this.rerender();
  }

  getLayout(): ChangesLayout {
    return this.layout;
  }

  async setLayout(layout: ChangesLayout): Promise<void> {
    if (this.layout === layout) return;
    this.layout = layout;
    await this.host.context.workspaceState.update(LAYOUT_STORAGE_KEY, layout);
    this.rerender();
  }

  getFoldViewed(): boolean {
    return this.foldViewed;
  }

  async setFoldViewed(fold: boolean): Promise<void> {
    if (this.foldViewed === fold) return;
    this.foldViewed = fold;
    if (!fold) this.viewedExpanded = false;
    await this.host.context.workspaceState.update(FOLD_VIEWED_STORAGE_KEY, fold);
    this.rerender();
  }

  toggleViewedGroupExpanded(): void {
    this.interactionEmitter.fire(this.mode);
    this.viewedExpanded = !this.viewedExpanded;
    this.rerender();
  }

  isFileViewed(relPath: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.viewed, relPath);
  }

  isFileHighlighted(relPath: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.highlights, relPath);
  }

  getFileHighlightState(repoRoot: string, relPath: string): boolean {
    const file = this.findFile(repoRoot, relPath);
    return file ? this.isFileHighlighted(file.newPath) : false;
  }

  async setFilesHighlighted(relPaths: readonly string[], highlighted: boolean): Promise<number> {
    const key = this.highlightScopeKey;
    if (!this.comparison || !key || relPaths.length === 0) return 0;

    const unique = Array.from(new Set(relPaths));
    const next: HighlightMap = { ...this.readHighlightMap(key) };
    let touched = 0;

    if (highlighted) {
      const now = Date.now();
      for (const relPath of unique) {
        const existing = next[relPath];
        if (!existing) {
          next[relPath] = { highlightedAt: now };
          touched += 1;
        }
      }
    } else {
      for (const relPath of unique) {
        if (Object.prototype.hasOwnProperty.call(next, relPath)) {
          delete next[relPath];
          touched += 1;
        }
      }
    }

    if (touched === 0) return 0;

    this.highlights = next;
    await this.host.context.workspaceState.update(key, next);
    this.rerender();
    return touched;
  }

  async clearHighlights(): Promise<number> {
    const key = this.highlightScopeKey;
    if (!key) return 0;

    const existing = this.readHighlightMap(key);
    const count = Object.keys(existing).length;
    if (count === 0) return 0;

    this.highlights = {};
    await this.host.context.workspaceState.update(key, {});
    this.rerender();
    return count;
  }

  /**
   * Returns `'viewed'` or `'unviewed'` if `relPath` in `repoRoot` belongs to
   * this view's active file list, or `null` otherwise.
   */
  getFileReviewState(repoRoot: string, relPath: string): 'viewed' | 'unviewed' | null {
    const file = this.findFile(repoRoot, relPath);
    if (!file) return null;
    return this.isFileViewed(file.newPath) ? 'viewed' : 'unviewed';
  }

  /** Finds a changed file by repository root and either its newPath or oldPath. */
  findFile(repoRoot: string, relPath: string): ChangedFile | null {
    if (!this.comparison || normalize(this.comparison.repo.root) !== normalize(repoRoot)) {
      return null;
    }
    return (
      this.files.find((file) => file.newPath === relPath) ??
      this.files.find((file) => file.oldPath === relPath) ??
      null
    );
  }

  /** Marks or unmarks one or more changed files as viewed and persists their fingerprints. */
  async markFilesViewed(relPaths: readonly string[], viewed: boolean): Promise<number> {
    const comparison = this.comparison;
    const scopeKey = this.scopeKey;
    if (!comparison || !scopeKey || relPaths.length === 0) return 0;

    const unique = Array.from(new Set(relPaths));
    const stored = this.readViewedMap(scopeKey);
    const next: ViewedMap = { ...stored };
    const trackWorktree = this.tracksWorkingTree(comparison);
    let touched = 0;

    if (viewed) {
      const now = Date.now();
      const entries = await Promise.all(
        unique.map(async (relPath) => {
          const diffSig = this.signatures.get(relPath);
          if (!diffSig) return null;
          const stamp = trackWorktree
            ? await computeWorktreeStamp(resolveInside(comparison.repo.root, relPath))
            : undefined;
          return { relPath, fingerprint: buildFileFingerprint(diffSig, stamp) };
        }),
      );
      for (const entry of entries) {
        if (!entry) continue;
        next[entry.relPath] = { fingerprint: entry.fingerprint, viewedAt: now };
        this.updatedSinceViewed.delete(entry.relPath);
        touched += 1;
      }
    } else {
      for (const relPath of unique) {
        if (Object.prototype.hasOwnProperty.call(next, relPath)) {
          delete next[relPath];
          touched += 1;
        }
        this.updatedSinceViewed.delete(relPath);
      }
    }

    if (touched === 0) return 0;

    const pruned = pruneViewedMarks(next);
    this.viewed = pruned;
    await this.host.context.workspaceState.update(scopeKey, pruned);
    this.rerender();
    return touched;
  }

  async markAllViewed(): Promise<number> {
    const unviewed = this.files
      .filter((file) => !this.isFileViewed(file.newPath))
      .map((file) => file.newPath);
    return await this.markFilesViewed(unviewed, true);
  }

  async clearViewedMarks(): Promise<number> {
    const viewedPaths = this.files
      .filter((file) => this.isFileViewed(file.newPath))
      .map((file) => file.newPath);
    const count = await this.markFilesViewed(viewedPaths, false);
    if (count === 0 && this.updatedSinceViewed.size > 0) {
      this.updatedSinceViewed.clear();
      this.rerender();
    }
    return count;
  }

  /** Opens the next unviewed file in visual order and reveals it in the tree. */
  async openNextUnviewed(currentRelPath?: string): Promise<'opened' | 'all-viewed' | 'empty'> {
    if (!this.comparison || this.files.length === 0) return 'empty';
    const ordered = this.orderedFilesForNavigation();
    const next = pickNextUnviewedFile(ordered, (relPath) => this.isFileViewed(relPath), currentRelPath);
    if (!next) return 'all-viewed';

    await this.openFile(this.comparison, next);
    await this.revealFile(next.newPath);
    return 'opened';
  }

  getTotalFileCount(): number {
    return this.files.length;
  }

  // --- TreeDataProvider ---------------------------------------------------

  getChildren(element?: ChangesNode): vscode.ProviderResult<ChangesNode[]> {
    if (!element) return this.nodes;
    if (element.kind === 'folder') {
      return element.children;
    }
    return [];
  }

  getParent(element: ChangesNode): vscode.ProviderResult<ChangesNode> {
    if (element.kind === 'file' || element.kind === 'folder') {
      return element.parent;
    }
    return undefined;
  }

  getTreeItem(node: ChangesNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.id = node.id;
      if (node.icon) {
        item.iconPath = new vscode.ThemeIcon(
          node.icon,
          node.iconColor ? new vscode.ThemeColor(node.iconColor) : undefined,
        );
      }
      return item;
    }

    if (node.kind === 'viewedGroup') {
      // Keep `TreeItemCollapsibleState.None` so list mode never gains a twistie
      // column that shifts every unviewed row to the right when the first file
      // is marked as viewed.
      const item = new vscode.TreeItem(
        vscode.l10n.t('Viewed ({0})', node.totalCount),
        vscode.TreeItemCollapsibleState.None,
      );
      item.id = node.id;
      item.iconPath = new vscode.ThemeIcon(node.expanded ? 'chevron-down' : 'chevron-right');
      item.contextValue = 'exdiff.viewedGroup';
      item.tooltip = vscode.l10n.t('Viewed files (auto-unfolded if modified)');
      item.command = {
        command: TOGGLE_VIEWED_GROUP_COMMAND,
        title: vscode.l10n.t('Toggle Viewed Files'),
        arguments: [node.mode],
      };
      return item;
    }

    if (node.kind === 'folder') {
      const total = node.files.length;
      const viewedCount = node.files.filter((file) => this.isFileViewed(file.newPath)).length;
      const highlightedCount = node.files.filter((file) => this.isFileHighlighted(file.newPath)).length;
      const allViewed = total > 0 && viewedCount === total;
      const someViewed = viewedCount > 0 && viewedCount < total;

      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.id;
      item.iconPath = vscode.ThemeIcon.Folder;
      if (highlightedCount > 0) {
        item.resourceUri = vscode.Uri.from({
          scheme: HIGHLIGHT_ITEM_SCHEME,
          authority: node.mode,
          path: `/${node.relDir}`,
          query: 'hl=folder',
        });
      }
      item.description = viewedCount > 0 ? `${viewedCount}/${total}` : `${total}`;
      item.tooltip =
        highlightedCount > 0
          ? `${node.relDir}\n${vscode.l10n.t('{0} highlighted', highlightedCount)}`
          : node.relDir;
      item.contextValue = allViewed
        ? 'exdiff.changedFolder.viewed'
        : someViewed
          ? 'exdiff.changedFolder.partial'
          : 'exdiff.changedFolder';
      item.checkboxState = {
        state: allViewed ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
        tooltip: allViewed ? vscode.l10n.t('Unmark folder') : vscode.l10n.t('Mark folder as viewed'),
      };
      return item;
    }

    const file = node.file;
    const renamed = file.status === 'R' || file.status === 'C';
    const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
    item.id = node.id;

    if (node.highlighted) {
      item.resourceUri = vscode.Uri.from({
        scheme: HIGHLIGHT_ITEM_SCHEME,
        authority: node.mode,
        path: `/${file.newPath}`,
        query: 'hl=1',
      });
    }

    const counts = formatCounts(file);
    const descriptionParts = [
      node.commentCount > 0 ? `\u{1F5E8}\uFE0E ${node.commentCount}` : undefined,
      node.updatedSinceViewed ? vscode.l10n.t('Updated') : undefined,
      counts,
    ].filter((part): part is string => Boolean(part && part.length > 0));
    item.description = descriptionParts.length > 0 ? descriptionParts.join(' · ') : undefined;

    const pathDisplay = renamed && file.oldPath ? `${file.oldPath} → ${file.newPath}` : file.newPath;
    const tooltipLines = [`${statusText(file.status)}: ${pathDisplay}`];
    if (node.highlighted) {
      tooltipLines.push(vscode.l10n.t('Highlighted for follow-up review'));
    }
    if (node.commentCount > 0) {
      tooltipLines.push(vscode.l10n.t('{0} review comment(s)', node.commentCount));
    }
    if (node.viewed) {
      tooltipLines.push(vscode.l10n.t('Viewed'));
    } else if (node.updatedSinceViewed) {
      tooltipLines.push(vscode.l10n.t('Modified since last viewed — review again'));
    }
    item.tooltip = tooltipLines.join('\n');

    // Use themed SVG icons for viewed (green) and highlighted (amber) states so
    // VS Code's `.monaco-list-row.selected ... .codicon { color: currentColor !important }`
    // rule never strips their color when a row is selected or highlighted.
    if (node.viewed) {
      item.iconPath = this.themedIcon('viewed');
    } else if (node.highlighted) {
      item.iconPath = this.themedIcon('star');
    } else if (node.updatedSinceViewed) {
      item.iconPath = new vscode.ThemeIcon(
        STATUS_ICON[file.status],
        new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'),
      );
    } else {
      item.iconPath = new vscode.ThemeIcon(STATUS_ICON[file.status]);
    }

    item.contextValue = fileContextValue(node.viewed, node.highlighted, node.commentCount > 0);
    item.checkboxState = {
      state: node.viewed ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
      tooltip: node.viewed
        ? vscode.l10n.t('Viewed — click to unmark')
        : vscode.l10n.t('Mark as viewed'),
    };
    item.command = {
      command: OPEN_CHANGED_FILE_COMMAND,
      title: vscode.l10n.t('Open Changes'),
      arguments: [node.comparison, file, node.mode],
    };
    return item;
  }

  dispose(): void {
    this.disposed = true;
    this.refreshAbort?.abort();
    this.refreshAbort = null;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.disposeWatchers();
    for (const disposable of this.disposables) disposable.dispose();
    this.emitter.dispose();
    this.reviewStateEmitter.dispose();
    this.interactionEmitter.dispose();
  }

  // --- checkbox & reveal helpers ------------------------------------------

  private themedIcon(name: 'viewed' | 'star'): { light: vscode.Uri; dark: vscode.Uri } {
    const ext = this.host.context.extensionUri;
    return {
      light: vscode.Uri.joinPath(ext, 'media', `${name}-light.svg`),
      dark: vscode.Uri.joinPath(ext, 'media', `${name}-dark.svg`),
    };
  }

  private async handleCheckboxChange(
    event: vscode.TreeCheckboxChangeEvent<ChangesNode>,
  ): Promise<void> {
    const toMark: string[] = [];
    const toUnmark: string[] = [];

    for (const [node, state] of event.items) {
      const checked = state === vscode.TreeItemCheckboxState.Checked;
      if (node.kind === 'file') {
        (checked ? toMark : toUnmark).push(node.file.newPath);
      } else if (node.kind === 'folder') {
        const target = checked ? toMark : toUnmark;
        for (const file of node.files) target.push(file.newPath);
      }
    }

    if (toMark.length > 0) await this.markFilesViewed(toMark, true);
    if (toUnmark.length > 0) await this.markFilesViewed(toUnmark, false);
  }

  async revealFile(relPath: string): Promise<void> {
    if (!this.view.visible) return;
    const node = this.fileNodesByPath.get(relPath);
    if (!node) return;
    try {
      await this.view.reveal(node, { select: true, focus: false, expand: true });
    } catch {
      // Revealing is a convenience only; never interrupt opening the diff.
    }
  }

  private orderedFilesForNavigation(): ChangedFile[] {
    if (this.layout === 'tree') {
      return flattenTreeFiles(buildFileTree(this.files));
    }
    return this.files;
  }

  // --- refresh plumbing ---------------------------------------------------

  private async refreshNow(): Promise<void> {
    const token = ++this.refreshSequence;
    this.refreshAbort?.abort();
    const abortController = new AbortController();
    this.refreshAbort = abortController;
    const { signal } = abortController;
    const cfg = this.host.getConfig();
    let comparison: Comparison | null = null;
    let files: ChangedFile[] = [];
    let signatures = new Map<string, string>();
    let empty: string | null = null;

    try {
      if (this.explicit) {
        comparison = this.comparison;
        if (!comparison) empty = vscode.l10n.t('No two refs selected for comparison yet');
      } else {
        const loaded = await this.loadDefaultComparison(cfg, signal);
        comparison = loaded.comparison;
        empty = loaded.message;
      }

      if (comparison) {
        this.watch(comparison.repo);
        const from = snapshotSha(comparison.left);
        const to = snapshotSha(comparison.right);
        if (!from || !to) {
          files = [];
          empty = vscode.l10n.t(
            'The Changes view only supports comparisons where both sides are snapshots (the working tree side has no enumerable revision)',
          );
        } else {
          const loaded = await changedFilesWithSignatures(
            comparison.repo,
            from,
            to,
            cfg.gitPath,
            signal,
          );
          files = loaded.files;
          signatures = loaded.signatures;
        }
      }
    } catch (error) {
      if (isCancellation(error) || signal.aborted) return;
      comparison = this.explicit ? this.comparison : null;
      files = [];
      signatures = new Map();
      empty = vscode.l10n.t('Failed to read the changes: {0}', errorMessage(error));
    }

    if (this.disposed || token !== this.refreshSequence) return;

    const nextScopeKey = comparison ? this.computeScopeKey(comparison) : null;
    const nextHighlightKey = comparison ? this.computeHighlightScopeKey(comparison) : null;
    let nextViewed: ViewedMap = {};
    let nextHighlights: HighlightMap = {};

    if (comparison && nextScopeKey && nextHighlightKey) {
      const stored = this.readViewedMap(nextScopeKey);
      const trackWorktree = this.tracksWorkingTree(comparison);

      // Only stamp working-tree files that are currently marked as viewed so
      // large diffs stay fast when nothing (or only a subset) is marked.
      const markedFiles = files.filter((file) => Object.prototype.hasOwnProperty.call(stored, file.newPath));
      const currentFingerprints = new Map<string, string>();
      await Promise.all(
        markedFiles.map(async (file) => {
          const diffSig = signatures.get(file.newPath);
          if (!diffSig) return;
          const stamp = trackWorktree
            ? await computeWorktreeStamp(resolveInside(comparison.repo.root, file.newPath))
            : undefined;
          currentFingerprints.set(file.newPath, buildFileFingerprint(diffSig, stamp));
        }),
      );

      if (this.disposed || token !== this.refreshSequence) return;

      // Re-read storage right before reconciling so any checkbox toggle made
      // while git/hashing ran is never overwritten by a stale snapshot.
      const latestStored = this.readViewedMap(nextScopeKey);
      const reconciled = reconcileViewedMarks(latestStored, currentFingerprints);
      nextViewed = reconciled.viewed;

      if (reconciled.changed) {
        await this.host.context.workspaceState.update(nextScopeKey, pruneViewedMarks(nextViewed));
        for (const relPath of reconciled.invalidated) {
          this.updatedSinceViewed.add(relPath);
        }
      }

      // Highlights survive edits and commits; only prune/migrate when the file
      // list loaded cleanly and a file disappeared (or was renamed).
      const storedHighlights = this.readHighlightMap(nextHighlightKey);
      if (empty === null) {
        const pruned = pruneHighlights(storedHighlights, files);
        nextHighlights = pruned.highlights;
        if (pruned.changed) {
          await this.host.context.workspaceState.update(nextHighlightKey, nextHighlights);
        }
      } else {
        nextHighlights = storedHighlights;
      }
    }

    if (this.disposed || token !== this.refreshSequence) return;

    if (this.scopeKey !== nextScopeKey) {
      this.updatedSinceViewed.clear();
      this.viewedExpanded = false;
    }
    const presentPaths = new Set(files.map((file) => file.newPath));
    for (const relPath of Array.from(this.updatedSinceViewed)) {
      if (!presentPaths.has(relPath) || Object.prototype.hasOwnProperty.call(nextViewed, relPath)) {
        this.updatedSinceViewed.delete(relPath);
      }
    }

    this.comparison = comparison;
    this.scopeKey = nextScopeKey;
    this.highlightScopeKey = nextHighlightKey;
    this.files = files;
    this.signatures = signatures;
    this.viewed = nextViewed;
    this.highlights = nextHighlights;
    this.emptyMessage = empty;
    this.rerender();
  }

  private rerender(): void {
    if (this.disposed) return;
    this.rebuildNodes(this.host.getConfig());
    this.view.description = this.describe();
    this.emitter.fire();
    this.reviewStateEmitter.fire();
  }

  private computeScopeKey(comparison: Comparison): string {
    const repoKey = normalize(comparison.repo.root);
    if (this.explicit) {
      const left = snapshotSha(comparison.left) ?? 'wt';
      const right = snapshotSha(comparison.right) ?? 'wt';
      return `exdiff.viewed:refs:${repoKey}:${left}:${right}`;
    }
    return `exdiff.viewed:${this.mode}:${repoKey}`;
  }

  private computeHighlightScopeKey(comparison: Comparison): string {
    const repoKey = normalize(comparison.repo.root);
    if (this.explicit) {
      const left = snapshotSha(comparison.left) ?? 'wt';
      const right = snapshotSha(comparison.right) ?? 'wt';
      return `exdiff.highlights:refs:${repoKey}:${left}:${right}`;
    }
    return `exdiff.highlights:${this.mode}:${repoKey}`;
  }

  private tracksWorkingTree(comparison: Comparison): boolean {
    if (!this.explicit) return true;
    return comparison.right.kind === 'worktree' || comparison.right.slot === 'head';
  }

  private readViewedMap(scopeKey: string): ViewedMap {
    return sanitizeViewedMap(this.host.context.workspaceState.get(scopeKey));
  }

  private readHighlightMap(scopeKey: string): HighlightMap {
    return sanitizeHighlightMap(this.host.context.workspaceState.get(scopeKey));
  }

  private async loadDefaultComparison(
    cfg: ExDiffConfig,
    signal?: AbortSignal,
  ): Promise<{ comparison: Comparison | null; message: string | null }> {
    const repo = await resolveActiveRepo(cfg);
    if (!repo) {
      return {
        comparison: null,
        message: vscode.l10n.t('Current file is not in a Git repository'),
      };
    }

    this.watch(repo);
    return this.mode === 'amend'
      ? await this.loadAmendComparison(repo, cfg, signal)
      : await this.loadBaseComparison(repo, cfg, signal);
  }

  private async loadBaseComparison(
    repo: RepoInfo,
    cfg: ExDiffConfig,
    signal?: AbortSignal,
  ): Promise<{ comparison: Comparison | null; message: string | null }> {
    const base = await resolveBase(repo, cfg.baseRef, cfg.gitPath, signal);
    if (!base) {
      return {
        comparison: null,
        message:
          cfg.baseRef.trim() === 'auto'
            ? vscode.l10n.t('Cannot detect a base branch (exdiff.baseRef)')
            : vscode.l10n.t('Cannot find base ref "{0}" (exdiff.baseRef)', cfg.baseRef),
      };
    }

    const head = await headSha(repo, cfg.gitPath, signal);
    if (!head) return { comparison: null, message: vscode.l10n.t('The repository has no commits yet') };

    const baseLabel = `${base.ref}@${base.sha.slice(0, 7)}`;
    return {
      comparison: {
        repo,
        left: { kind: 'snapshot', slot: 'base', sha: base.sha, label: baseLabel },
        right: { kind: 'snapshot', slot: 'head', sha: head, label: 'HEAD' },
        leftLabel: baseLabel,
        rightLabel: 'HEAD',
      },
      message: null,
    };
  }

  private async loadAmendComparison(
    repo: RepoInfo,
    cfg: ExDiffConfig,
    signal?: AbortSignal,
  ): Promise<{ comparison: Comparison | null; message: string | null }> {
    const head = await headSha(repo, cfg.gitPath, signal);
    if (!head) {
      return { comparison: null, message: vscode.l10n.t('The repository has no commits yet') };
    }

    const [latest] = await reflogEntries(repo, cfg.gitPath, 1, signal);
    if (!latest || !latest.message.startsWith('commit (amend)')) {
      return {
        comparison: null,
        message: vscode.l10n.t('The last HEAD update was not an amend'),
      };
    }

    const amendSha = await revParse(repo, 'HEAD@{1}', cfg.gitPath, signal);
    if (!amendSha) {
      return {
        comparison: null,
        message: vscode.l10n.t('There is no previous commit to compare with the amend'),
      };
    }

    const leftLabel = `HEAD@{1}@${amendSha.slice(0, 7)}`;
    const rightLabel = `HEAD@${head.slice(0, 7)}`;
    return {
      comparison: {
        repo,
        left: { kind: 'snapshot', slot: 'amend', sha: amendSha, label: leftLabel },
        right: { kind: 'snapshot', slot: 'head', sha: head, label: rightLabel },
        leftLabel,
        rightLabel,
      },
      message: null,
    };
  }

  private rebuildNodes(cfg: ExDiffConfig): void {
    this.fileNodesByPath = new Map();

    if (this.emptyMessage) {
      this.nodes = [{ kind: 'info', id: 'info:empty', label: this.emptyMessage, icon: 'info' }];
      return;
    }
    if (this.files.length === 0) {
      this.nodes = [{ kind: 'info', id: 'info:none', label: vscode.l10n.t('No changes'), icon: 'check' }];
      return;
    }
    if (!this.comparison) {
      this.nodes = [
        { kind: 'info', id: 'info:unselected', label: vscode.l10n.t('No comparison selected'), icon: 'info' },
      ];
      return;
    }
    const comparison = this.comparison;
    const limit = Math.max(1, cfg.maxFilesInTree);
    const visible = this.files.slice(0, limit);
    const nodes: ChangesNode[] = [];

    if (this.foldViewed) {
      const unviewedFiles = visible.filter((file) => !this.isFileViewed(file.newPath));
      const viewedFiles = visible.filter((file) => this.isFileViewed(file.newPath));

      if (unviewedFiles.length === 0 && viewedFiles.length > 0 && this.files.length <= limit) {
        nodes.push({
          kind: 'info',
          id: 'info:all-viewed',
          label: vscode.l10n.t('All {0} files viewed', this.files.length),
          icon: 'pass-filled',
          iconColor: 'testing.iconPassed',
        });
      } else if (this.layout === 'tree') {
        nodes.push(...this.convertTreeNodes(buildFileTree(unviewedFiles), comparison, 'active'));
      } else {
        for (const file of unviewedFiles) {
          nodes.push(this.createFileNode(file, comparison, 'active', formatListLabel(file)));
        }
      }

      if (viewedFiles.length > 0) {
        const groupId = `viewed-group:${this.mode}:${this.scopeKey ?? ''}`;
        nodes.push({
          kind: 'viewedGroup',
          id: groupId,
          mode: this.mode,
          expanded: this.viewedExpanded,
          totalCount: this.viewedCount(),
        });
        if (this.viewedExpanded) {
          for (const file of viewedFiles) {
            nodes.push(this.createFileNode(file, comparison, 'viewed', formatListLabel(file)));
          }
        }
      } else {
        this.viewedExpanded = false;
      }
    } else if (this.layout === 'tree') {
      nodes.push(...this.convertTreeNodes(buildFileTree(visible), comparison, 'inline'));
    } else {
      for (const file of visible) {
        nodes.push(this.createFileNode(file, comparison, 'inline', formatListLabel(file)));
      }
    }

    if (this.files.length > visible.length) {
      nodes.push({
        kind: 'info',
        id: 'info:truncated',
        label: vscode.l10n.t(
          '… {0} more file(s) not shown (exdiff.maxFilesInTree)',
          this.files.length - visible.length,
        ),
        icon: 'ellipsis',
      });
    }

    this.nodes = nodes;
  }

  private convertTreeNodes(
    treeNodes: readonly FileTreeNode[],
    comparison: Comparison,
    bucket: 'active' | 'inline',
    parent?: ChangesNode,
  ): ChangesNode[] {
    const result: ChangesNode[] = [];
    for (const node of treeNodes) {
      if (node.kind === 'file') {
        const label = formatTreeFileLabel(node.name, node.file);
        result.push(this.createFileNode(node.file, comparison, bucket, label, parent));
        continue;
      }

      const folder: ChangesFolderNode = {
        kind: 'folder',
        id: `folder:${this.mode}:${bucket}:${node.relDir}`,
        mode: this.mode,
        name: node.name,
        relDir: node.relDir,
        files: node.files,
        children: [],
        parent,
      };
      folder.children = this.convertTreeNodes(node.children, comparison, bucket, folder);
      result.push(folder);
    }
    return result;
  }

  private createFileNode(
    file: ChangedFile,
    comparison: Comparison,
    bucket: 'active' | 'viewed' | 'inline',
    label: string,
    parent?: ChangesNode,
  ): ChangesFileNode {
    const viewed = this.isFileViewed(file.newPath);
    const highlighted = this.isFileHighlighted(file.newPath);
    const commentCount = this.commentCountProvider
      ? this.commentCountProvider(comparison.repo.root, file.newPath)
      : 0;
    const node: ChangesFileNode = {
      kind: 'file',
      id: `file:${this.mode}:${bucket}:${file.newPath}`,
      mode: this.mode,
      file,
      comparison,
      viewed,
      highlighted,
      commentCount,
      updatedSinceViewed: !viewed && this.updatedSinceViewed.has(file.newPath),
      label,
      parent,
    };
    this.fileNodesByPath.set(file.newPath, node);
    return node;
  }

  private viewedCount(): number {
    let count = 0;
    for (const file of this.files) {
      if (this.isFileViewed(file.newPath)) count += 1;
    }
    return count;
  }

  private highlightedCount(): number {
    let count = 0;
    for (const file of this.files) {
      if (this.isFileHighlighted(file.newPath)) count += 1;
    }
    return count;
  }

  private commentTotal(): number {
    if (!this.comparison || !this.commentCountProvider) return 0;
    let total = 0;
    for (const file of this.files) {
      total += this.commentCountProvider(this.comparison.repo.root, file.newPath);
    }
    return total;
  }

  private describe(): string {
    const parts: string[] = [];
    if (this.comparison) {
      parts.push(`${this.comparison.leftLabel} → ${this.comparison.rightLabel}`);
    }
    if (this.emptyMessage) {
      parts.push(this.emptyMessage);
      return parts.join(' · ');
    }
    const viewed = this.viewedCount();
    if (viewed > 0) {
      parts.push(vscode.l10n.t('{0}/{1} viewed', viewed, this.files.length));
    } else {
      parts.push(vscode.l10n.t('{0} files', this.files.length));
    }
    const highlighted = this.highlightedCount();
    if (highlighted > 0) {
      parts.push(`★ ${highlighted}`);
    }
    const comments = this.commentTotal();
    if (comments > 0) {
      parts.push(`\u{1F5E8}\uFE0E ${comments}`);
    }
    const totals = this.totals();
    if (totals) parts.push(`+${totals.additions} −${totals.deletions}`);
    return parts.join(' · ');
  }

  private totals(): { additions: number; deletions: number } | null {
    let additions = 0;
    let deletions = 0;
    let hasStats = false;
    for (const file of this.files) {
      if (file.additions !== null) {
        additions += file.additions;
        hasStats = true;
      }
      if (file.deletions !== null) {
        deletions += file.deletions;
        hasStats = true;
      }
    }
    return hasStats ? { additions, deletions } : null;
  }

  // --- event handling -----------------------------------------------------

  private onDidSave(document: vscode.TextDocument): void {
    if (document.uri.scheme !== 'file') return;
    if (this.repo && !isSameOrInside(this.repo.root, document.uri.fsPath)) return;
    this.scheduleRefresh();
  }

  private onDidTouchFiles(uris: readonly vscode.Uri[]): void {
    if (!this.repo) return;
    const root = this.repo.root;
    if (uris.some((uri) => uri.scheme === 'file' && isSameOrInside(root, uri.fsPath))) {
      this.scheduleRefresh();
    }
  }

  private onDidChangeConfiguration(event: vscode.ConfigurationChangeEvent): void {
    if (!event.affectsConfiguration('exdiff')) return;
    if (this.mode === 'base' && !this.explicit && event.affectsConfiguration('exdiff.baseRef')) {
      this.comparison = null;
    }
    this.scheduleRefresh();
  }

  private scheduleRefresh(delay = 500): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
  }

  // --- .git watching ------------------------------------------------------

  private watch(repo: RepoInfo): void {
    this.repo = repo;
    const key = normalize(repo.root);
    if (this.watchedRoot === key) return;

    this.disposeWatchers();
    this.watchedRoot = key;

    const directories = new Set([path.resolve(repo.commondir), path.resolve(repo.gitdir)]);
    for (const directory of directories) {
      try {
        const watcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(vscode.Uri.file(directory), '{HEAD,index,logs/HEAD,refs/**}'),
        );
        const schedule = (): void => this.scheduleRefresh();
        this.watchers.push(
          watcher,
          watcher.onDidChange(schedule),
          watcher.onDidCreate(schedule),
          watcher.onDidDelete(schedule),
        );
      } catch {
        // Watching .git is a convenience only; never break the view over it.
      }
    }
  }

  private disposeWatchers(): void {
    for (const disposable of this.watchers) disposable.dispose();
    this.watchers = [];
    this.watchedRoot = null;
  }
}

export function readStoredLayout(state: vscode.Memento): ChangesLayout {
  return state.get<string>(LAYOUT_STORAGE_KEY) === 'tree' ? 'tree' : 'list';
}

export function readStoredFoldViewed(state: vscode.Memento): boolean {
  const value = state.get<boolean>(FOLD_VIEWED_STORAGE_KEY);
  return typeof value === 'boolean' ? value : false;
}

function fileContextValue(viewed: boolean, highlighted: boolean, hasComments: boolean): string {
  const parts = [
    'exdiff.changedFile',
    viewed ? 'viewed' : 'unviewed',
    highlighted ? 'highlighted' : 'unhighlighted',
  ];
  if (hasComments) parts.push('commented');
  return parts.join('.');
}

function formatListLabel(file: ChangedFile): string {
  const renamed = file.status === 'R' || file.status === 'C';
  return renamed && file.oldPath ? `${file.oldPath} → ${file.newPath}` : file.newPath;
}

function formatTreeFileLabel(baseName: string, file: ChangedFile): string {
  const renamed = file.status === 'R' || file.status === 'C';
  if (!renamed || !file.oldPath) return baseName;
  const oldBase = file.oldPath.split('/').pop() ?? file.oldPath;
  return oldBase !== baseName ? `${oldBase} → ${baseName}` : baseName;
}

function snapshotSha(side: Comparison['left']): string | null {
  return side.kind === 'snapshot' ? side.sha : null;
}

/** Localized status word for the file tooltip. */
function statusText(status: FileStatus): string {
  switch (status) {
    case 'A':
      return vscode.l10n.t('Added');
    case 'M':
      return vscode.l10n.t('Modified');
    case 'D':
      return vscode.l10n.t('Deleted');
    case 'R':
      return vscode.l10n.t('Renamed');
    case 'C':
      return vscode.l10n.t('Copied');
    case 'T':
      return vscode.l10n.t('Type changed');
    case 'U':
      return vscode.l10n.t('Unmerged');
    case 'X':
      return vscode.l10n.t('Unknown');
    case 'B':
      return vscode.l10n.t('Broken');
  }
}

function formatCounts(file: ChangedFile): string | undefined {
  const additions = file.additions === null ? '' : `+${file.additions}`;
  const deletions = file.deletions === null ? '' : `−${file.deletions}`;
  const text = [additions, deletions].filter((part) => part.length > 0).join(' ');
  return text.length > 0 ? text : undefined;
}
