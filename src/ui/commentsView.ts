import * as path from 'node:path';
import * as vscode from 'vscode';

import {
  groupCommentsByFile,
  inferCodeLanguage,
  safeBacktickFence,
  summarizeCommentBody,
  type ReviewCommentRecord,
} from '../core/comments';
import type { RepoInfo } from '../core/types';
import { formatLineSpan, type CommentManager } from './commentManager';
import type { UiHost } from './host';
import { resolveActiveRepo, resolveInside } from './repo';
import { normalize } from './snapshots';

/** Command invoked when clicking a comment row (opens ExDiff's diff editor at the comment). */
export const OPEN_COMMENT_IN_DIFF_COMMAND = 'exdiff.openCommentInDiff';

/** File-level grouping item exposed by the Review Comments tree view. */
export interface CommentFileNode {
  kind: 'commentFile';
  id: string;
  repo: RepoInfo;
  relPath: string;
  comments: ReviewCommentRecord[];
  children: CommentItemNode[];
}

/** Individual review comment row exposed by the Review Comments tree view. */
export interface CommentItemNode {
  kind: 'commentItem';
  id: string;
  repo: RepoInfo;
  record: ReviewCommentRecord;
  parent: CommentFileNode;
}

type CommentsNode = CommentFileNode | CommentItemNode;

/** Type guard for file nodes passed from `view/item/context`. */
export function isCommentFileNode(value: unknown): value is CommentFileNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CommentFileNode>;
  return (
    candidate.kind === 'commentFile' &&
    typeof candidate.relPath === 'string' &&
    Boolean(candidate.repo) &&
    Array.isArray(candidate.comments)
  );
}

/** Type guard for individual comment items passed from `view/item/context` or item clicks. */
export function isCommentItemNode(value: unknown): value is CommentItemNode {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CommentItemNode>;
  return (
    candidate.kind === 'commentItem' &&
    Boolean(candidate.repo && candidate.record && typeof candidate.record.id === 'string')
  );
}

/**
 * Dedicated sidebar view (`exdiff.comments`) listing every persisted review
 * comment for the active repository grouped by file.
 *
 * Clicking a comment opens ExDiff's diff view positioned on the commented line
 * and side; right-clicking offers opening the working-tree source file or
 * deleting comments individually / per file / all at once.
 */
export class CommentsView implements vscode.TreeDataProvider<CommentsNode>, vscode.Disposable {
  private readonly host: UiHost;
  private readonly commentManager: CommentManager;
  private readonly view: vscode.TreeView<CommentsNode>;
  private readonly emitter = new vscode.EventEmitter<CommentsNode | undefined | void>();
  private readonly disposables: vscode.Disposable[] = [];
  private repo: RepoInfo | null = null;
  private nodes: CommentFileNode[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refreshSequence = 0;
  private disposed = false;

  readonly onDidChangeTreeData = this.emitter.event;

  constructor(host: UiHost, commentManager: CommentManager) {
    this.host = host;
    this.commentManager = commentManager;
    this.view = vscode.window.createTreeView('exdiff.comments', {
      treeDataProvider: this,
      showCollapseAll: true,
    });

    this.disposables.push(
      this.view,
      this.emitter,
      this.commentManager.onDidChangeComments(() => {
        void this.refresh();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleRefresh(200)),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) this.scheduleRefresh(200);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh(200)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('exdiff.gitPath')) this.scheduleRefresh(200);
      }),
    );

    void this.refresh();
  }

  getRepo(): RepoInfo | null {
    return this.repo;
  }

  async refresh(): Promise<void> {
    const token = ++this.refreshSequence;
    const cfg = this.host.getConfig();
    const repo = await resolveActiveRepo(cfg);
    if (this.disposed || token !== this.refreshSequence) return;

    this.repo = repo;
    if (!repo) {
      this.nodes = [];
      this.view.description = undefined;
      this.emitter.fire();
      return;
    }

    const comments = this.commentManager.getRepoComments(repo.root);
    const grouped = groupCommentsByFile(comments);
    const repoKey = normalize(repo.root);
    const nextNodes: CommentFileNode[] = [];

    for (const [relPath, fileComments] of grouped) {
      const fileNode: CommentFileNode = {
        kind: 'commentFile',
        id: `comment-file:${repoKey}:${relPath}`,
        repo,
        relPath,
        comments: fileComments,
        children: [],
      };
      fileNode.children = fileComments.map((record) => ({
        kind: 'commentItem',
        id: `comment-item:${repoKey}:${record.id}`,
        repo,
        record,
        parent: fileNode,
      }));
      nextNodes.push(fileNode);
    }

    this.nodes = nextNodes;
    this.view.description = comments.length > 0 ? String(comments.length) : undefined;
    this.emitter.fire();
  }

  getChildren(element?: CommentsNode): vscode.ProviderResult<CommentsNode[]> {
    if (!element) return this.nodes;
    if (element.kind === 'commentFile') return element.children;
    return [];
  }

  getParent(element: CommentsNode): vscode.ProviderResult<CommentsNode> {
    return element.kind === 'commentItem' ? element.parent : undefined;
  }

  getTreeItem(node: CommentsNode): vscode.TreeItem {
    if (node.kind === 'commentFile') {
      const baseName = path.posix.basename(node.relPath) || node.relPath;
      const dirName = path.posix.dirname(node.relPath);
      const item = new vscode.TreeItem(baseName, vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.id;
      item.resourceUri = vscode.Uri.file(resolveInside(node.repo.root, node.relPath));
      item.iconPath = vscode.ThemeIcon.File;
      item.description =
        dirName && dirName !== '.'
          ? `${dirName} · ${node.comments.length}`
          : String(node.comments.length);
      item.tooltip = `${node.relPath}\n${vscode.l10n.t('{0} review comment(s)', node.comments.length)}`;
      item.contextValue = 'exdiff.commentFile';
      return item;
    }

    const { record } = node;
    const item = new vscode.TreeItem(
      summarizeCommentBody(record.body),
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = node.id;
    item.description = formatLineSpan(record.startLine, record.endLine, record.side);
    item.iconPath = new vscode.ThemeIcon('comment');
    item.tooltip = buildCommentTooltip(record);
    item.contextValue = 'exdiff.commentItem';
    item.command = {
      command: OPEN_COMMENT_IN_DIFF_COMMAND,
      title: vscode.l10n.t('Open in Diff'),
      arguments: [node],
    };
    return item;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const disposable of this.disposables) disposable.dispose();
  }

  private scheduleRefresh(delay = 250): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delay);
  }
}

function buildCommentTooltip(record: ReviewCommentRecord): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const headerSpan = formatLineSpan(record.startLine, record.endLine, record.side);
  md.appendMarkdown(`**\`${record.relPath}\`** (${headerSpan})\n\n`);

  const snippet = record.codeSnippet.trim();
  if (snippet.length > 0) {
    const lang = inferCodeLanguage(record.relPath);
    const fence = safeBacktickFence(record.codeSnippet);
    md.appendMarkdown(`${fence}${lang}\n${record.codeSnippet}\n${fence}\n\n`);
  }

  md.appendText(record.body);
  return md;
}
