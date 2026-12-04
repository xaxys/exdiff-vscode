import * as crypto from 'node:crypto';
import * as vscode from 'vscode';

import {
  formatCommentsMarkdown,
  normalizeSnippet,
  sanitizeCommentList,
  type ReviewCommentRecord,
} from '../core/comments';
import type { UiHost } from './host';
import { resolveSourceFile } from './repo';
import { normalize } from './snapshots';

/** Controller ID referenced by `comments/*` menu `when` clauses in `package.json`. */
export const COMMENT_CONTROLLER_ID = 'exdiff.reviewComments';

interface ThreadMeta {
  repoRoot: string;
  relPath: string;
  side: string;
}

/** Resolved location metadata for a live `vscode.CommentThread`. */
export interface ResolvedCommentThreadInfo {
  repoRoot: string;
  relPath: string;
  side: string;
  /** 1-based inclusive start line. */
  startLine: number;
  /** 1-based inclusive end line. */
  endLine: number;
  /** First persisted comment record ID in this thread, if any. */
  recordId?: string;
}

/** Concrete `vscode.Comment` implementation carrying back-references for edit/delete actions. */
export class ExDiffComment implements vscode.Comment {
  readonly recordId: string;
  readonly repoRoot: string;
  readonly thread: vscode.CommentThread;
  savedBody: string;
  body: string | vscode.MarkdownString;
  mode: vscode.CommentMode;
  author: vscode.CommentAuthorInformation;
  contextValue: 'saved' | 'editing';
  label?: string;

  constructor(
    record: ReviewCommentRecord,
    repoRoot: string,
    thread: vscode.CommentThread,
  ) {
    this.recordId = record.id;
    this.repoRoot = repoRoot;
    this.thread = thread;
    this.savedBody = record.body;
    this.body = record.body;
    this.mode = vscode.CommentMode.Preview;
    this.author = { name: vscode.l10n.t('Review Comment') };
    this.contextValue = 'saved';
    this.label = formatLineSpan(record.startLine, record.endLine, record.side);
  }
}

export function isExDiffComment(value: unknown): value is ExDiffComment {
  return value instanceof ExDiffComment;
}

/**
 * Manages VS Code native code-block review comment threads across diff editors,
 * snapshots and working-tree files, persisting them per repository and
 * exporting them as structured Markdown.
 */
export class CommentManager implements vscode.Disposable {
  private readonly host: UiHost;
  private readonly isTrackedFile: (repoRoot: string, relPath: string) => boolean;
  private readonly controller: vscode.CommentController;
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly liveThreads = new Map<string, vscode.CommentThread>();
  private readonly threadMeta = new WeakMap<vscode.CommentThread, ThreadMeta>();
  /** In-memory cache of persisted comments keyed by normalized `repo.root`. */
  private readonly cache = new Map<string, ReviewCommentRecord[]>();

  readonly onDidChangeComments = this.emitter.event;

  constructor(
    host: UiHost,
    isTrackedFile: (repoRoot: string, relPath: string) => boolean,
  ) {
    this.host = host;
    this.isTrackedFile = isTrackedFile;

    this.controller = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'ExDiff');
    this.controller.options = {
      prompt: vscode.l10n.t('Add review comment…'),
      placeHolder: vscode.l10n.t('Write review feedback for this code block…'),
    };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: async (document) => await this.provideCommentingRanges(document),
    };

    this.disposables.push(
      this.controller,
      this.emitter,
      vscode.workspace.onDidOpenTextDocument((document) => {
        void this.hydrateDocument(document);
      }),
    );

    for (const document of vscode.workspace.textDocuments) {
      void this.hydrateDocument(document);
    }
    this.syncHasCommentsContext();
  }

  // --- query API ----------------------------------------------------------

  getRepoComments(repoRoot: string): ReviewCommentRecord[] {
    return [...this.readRepoComments(repoRoot)];
  }

  getFileComments(repoRoot: string, relPath: string): ReviewCommentRecord[] {
    return this.readRepoComments(repoRoot).filter((record) => record.relPath === relPath);
  }

  getFileCommentCount(repoRoot: string, relPath: string): number {
    let count = 0;
    for (const record of this.readRepoComments(repoRoot)) {
      if (record.relPath === relPath) count += 1;
    }
    return count;
  }

  getRepoCommentCount(repoRoot: string): number {
    return this.readRepoComments(repoRoot).length;
  }

  // --- interactive comment actions ----------------------------------------

  /** Opens a new inline comment box anchored to the active editor's selection. */
  async startCommentAtSelection(editor: vscode.TextEditor): Promise<boolean> {
    if (editor.document.uri.scheme !== 'file') return false;
    const resolved = await resolveSourceFile(editor.document.uri, this.host.getConfig());
    if (!resolved || resolved.isEmptyPlaceholder) return false;

    const range = selectionToLineRange(editor.document, editor.selection);
    const thread = this.controller.createCommentThread(editor.document.uri, range, []);
    thread.canReply = true;
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    thread.label = formatThreadHeader(
      resolved.relPath,
      range.start.line + 1,
      range.end.line + 1,
      resolved.snapshotSlot ?? 'worktree',
    );
    this.threadMeta.set(thread, {
      repoRoot: resolved.repo.root,
      relPath: resolved.relPath,
      side: resolved.snapshotSlot ?? 'worktree',
    });
    return true;
  }

  /** Persists a newly submitted comment from the VS Code inline comment box. */
  async submitReply(reply: vscode.CommentReply): Promise<void> {
    const body = reply.text.trim();
    if (!body) return;

    const thread = reply.thread;
    const meta = await this.resolveThreadMeta(thread);
    if (!meta) return;

    const doc = await vscode.workspace.openTextDocument(thread.uri);
    const maxLine = Math.max(0, doc.lineCount - 1);
    const startLine0 = Math.min(Math.max(0, thread.range.start.line), maxLine);
    const endLine0 = Math.min(Math.max(startLine0, thread.range.end.line), maxLine);
    const fullRange = new vscode.Range(
      startLine0,
      0,
      endLine0,
      doc.lineCount > 0 ? doc.lineAt(endLine0).text.length : 0,
    );
    const snippet = normalizeSnippet(doc.getText(fullRange));

    const record: ReviewCommentRecord = {
      id: crypto.randomUUID(),
      relPath: meta.relPath,
      side: meta.side,
      startLine: startLine0 + 1,
      endLine: endLine0 + 1,
      codeSnippet: snippet,
      body,
      createdAt: Date.now(),
    };

    const existing = this.readRepoComments(meta.repoRoot);
    await this.writeRepoComments(meta.repoRoot, [...existing, record]);

    const comment = new ExDiffComment(record, meta.repoRoot, thread);
    thread.range = fullRange;
    thread.canReply = true;
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    thread.label = formatThreadHeader(meta.relPath, record.startLine, record.endLine, meta.side);
    thread.comments = [...thread.comments, comment];
    this.liveThreads.set(record.id, thread);
    this.notifyChanged();
  }

  startEditComment(comment: ExDiffComment): void {
    comment.mode = vscode.CommentMode.Editing;
    comment.contextValue = 'editing';
    comment.thread.comments = [...comment.thread.comments];
  }

  async saveEditedComment(comment: ExDiffComment): Promise<void> {
    const raw = typeof comment.body === 'string' ? comment.body : comment.body.value;
    const trimmed = raw.trim();
    if (!trimmed) {
      this.cancelEditComment(comment);
      return;
    }

    const existing = this.readRepoComments(comment.repoRoot);
    const updated = existing.map((record) =>
      record.id === comment.recordId
        ? { ...record, body: trimmed, updatedAt: Date.now() }
        : record,
    );
    await this.writeRepoComments(comment.repoRoot, updated);

    comment.savedBody = trimmed;
    comment.body = trimmed;
    comment.mode = vscode.CommentMode.Preview;
    comment.contextValue = 'saved';
    comment.thread.comments = [...comment.thread.comments];
    this.notifyChanged();
  }

  cancelEditComment(comment: ExDiffComment): void {
    comment.body = comment.savedBody;
    comment.mode = vscode.CommentMode.Preview;
    comment.contextValue = 'saved';
    comment.thread.comments = [...comment.thread.comments];
  }

  async deleteComment(comment: ExDiffComment): Promise<void> {
    await this.deleteCommentById(comment.repoRoot, comment.recordId);
  }

  /** Deletes a single persisted comment by ID and updates/disposes any live thread holding it. */
  async deleteCommentById(repoRoot: string, recordId: string): Promise<boolean> {
    const existing = this.readRepoComments(repoRoot);
    const target = existing.find((record) => record.id === recordId);
    if (!target) return false;

    const next = existing.filter((record) => record.id !== recordId);
    await this.writeRepoComments(repoRoot, next);
    this.disposeRecords([target]);
    this.notifyChanged();
    return true;
  }

  /** Ensures a persisted comment thread is hydrated and expanded on `uri`. */
  async ensureCommentVisible(recordId: string, uri: vscode.Uri): Promise<void> {
    const existing = this.liveThreads.get(recordId);
    if (existing && existing.uri.scheme === uri.scheme) {
      if (uri.scheme !== 'file' || normalize(existing.uri.fsPath) === normalize(uri.fsPath)) {
        existing.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        return;
      }
    }
    if (uri.scheme !== 'file') return;

    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await this.hydrateDocument(doc);
      const hydrated = this.liveThreads.get(recordId);
      if (hydrated) {
        hydrated.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      }
    } catch {
      // Best-effort hydration only.
    }
  }

  /** Resolves repository path, side and 1-based line span for a live comment thread. */
  async resolveThreadInfo(thread: vscode.CommentThread): Promise<ResolvedCommentThreadInfo | null> {
    const firstComment = thread.comments.find((item): item is ExDiffComment => isExDiffComment(item));
    const meta = await this.resolveThreadMeta(thread);
    if (!meta) return null;

    const startLine = Math.max(1, thread.range.start.line + 1);
    const endLine = Math.max(startLine, thread.range.end.line + 1);
    return {
      repoRoot: firstComment?.repoRoot ?? meta.repoRoot,
      relPath: meta.relPath,
      side: meta.side,
      startLine,
      endLine,
      ...(firstComment ? { recordId: firstComment.recordId } : {}),
    };
  }

  async deleteThread(thread: vscode.CommentThread): Promise<void> {
    const idsByRepo = new Map<string, Set<string>>();
    for (const item of thread.comments) {
      if (!(item instanceof ExDiffComment)) continue;
      this.liveThreads.delete(item.recordId);
      let set = idsByRepo.get(item.repoRoot);
      if (!set) {
        set = new Set();
        idsByRepo.set(item.repoRoot, set);
      }
      set.add(item.recordId);
    }

    for (const [repoRoot, ids] of idsByRepo) {
      const existing = this.readRepoComments(repoRoot);
      const next = existing.filter((record) => !ids.has(record.id));
      await this.writeRepoComments(repoRoot, next);
    }

    thread.dispose();
    this.notifyChanged();
  }

  /** Clears every review comment belonging to a single repository file across all sides. */
  async clearFileComments(repoRoot: string, relPath: string): Promise<number> {
    const existing = this.readRepoComments(repoRoot);
    const removed = existing.filter((record) => record.relPath === relPath);
    if (removed.length === 0) return 0;

    const remaining = existing.filter((record) => record.relPath !== relPath);
    await this.writeRepoComments(repoRoot, remaining);
    this.disposeRecords(removed);
    this.notifyChanged();
    return removed.length;
  }

  /** Clears every review comment for a repository. */
  async clearRepoComments(repoRoot: string): Promise<number> {
    const existing = this.readRepoComments(repoRoot);
    if (existing.length === 0) return 0;

    await this.writeRepoComments(repoRoot, []);
    this.disposeRecords(existing);
    this.notifyChanged();
    return existing.length;
  }

  /** Formats all comments for `repoRoot` into clean Markdown. */
  formatRepoComments(repoRoot: string): { count: number; markdown: string } {
    const comments = this.readRepoComments(repoRoot);
    if (comments.length === 0) return { count: 0, markdown: '' };
    return {
      count: comments.length,
      markdown: formatCommentsMarkdown(comments),
    };
  }

  dispose(): void {
    const seen = new Set<vscode.CommentThread>();
    for (const thread of this.liveThreads.values()) {
      if (seen.has(thread)) continue;
      seen.add(thread);
      thread.dispose();
    }
    this.liveThreads.clear();
    for (const disposable of this.disposables) disposable.dispose();
  }

  // --- internals ----------------------------------------------------------

  private async provideCommentingRanges(document: vscode.TextDocument): Promise<vscode.Range[]> {
    if (document.uri.scheme !== 'file' || document.lineCount === 0) return [];
    const resolved = await resolveSourceFile(document.uri, this.host.getConfig());
    if (!resolved || resolved.isEmptyPlaceholder) return [];

    const allowed =
      resolved.isSnapshotOrEmpty ||
      isUriInAnyDiffTab(document.uri) ||
      this.isTrackedFile(resolved.repo.root, resolved.relPath);
    if (!allowed) return [];

    return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
  }

  private async hydrateDocument(document: vscode.TextDocument): Promise<void> {
    if (document.uri.scheme !== 'file') return;
    const resolved = await resolveSourceFile(document.uri, this.host.getConfig());
    if (!resolved || resolved.isEmptyPlaceholder) return;

    const side = resolved.snapshotSlot ?? 'worktree';
    const matching = this.readRepoComments(resolved.repo.root).filter(
      (record) => record.relPath === resolved.relPath && record.side === side,
    );
    if (matching.length === 0) return;

    // Group persisted comments that share the exact same line range into one thread.
    const groups = new Map<string, ReviewCommentRecord[]>();
    for (const record of matching) {
      if (this.liveThreads.has(record.id)) continue;
      const key = `${record.startLine}:${record.endLine}`;
      const bucket = groups.get(key);
      if (bucket) {
        bucket.push(record);
      } else {
        groups.set(key, [record]);
      }
    }

    const maxLine = Math.max(0, document.lineCount - 1);
    for (const records of groups.values()) {
      const first = records[0];
      const startLine0 = Math.min(Math.max(0, first.startLine - 1), maxLine);
      const endLine0 = Math.min(Math.max(startLine0, first.endLine - 1), maxLine);
      const range = new vscode.Range(
        startLine0,
        0,
        endLine0,
        document.lineCount > 0 ? document.lineAt(endLine0).text.length : 0,
      );

      const thread = this.controller.createCommentThread(document.uri, range, []);
      thread.canReply = true;
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      thread.label = formatThreadHeader(resolved.relPath, first.startLine, first.endLine, side);
      this.threadMeta.set(thread, {
        repoRoot: resolved.repo.root,
        relPath: resolved.relPath,
        side,
      });

      const comments = records.map((record) => {
        this.liveThreads.set(record.id, thread);
        return new ExDiffComment(record, resolved.repo.root, thread);
      });
      thread.comments = comments;
    }
  }

  private async resolveThreadMeta(thread: vscode.CommentThread): Promise<ThreadMeta | null> {
    const cached = this.threadMeta.get(thread);
    if (cached) return cached;
    if (thread.uri.scheme !== 'file') return null;

    const resolved = await resolveSourceFile(thread.uri, this.host.getConfig());
    if (!resolved || resolved.isEmptyPlaceholder) return null;

    const meta: ThreadMeta = {
      repoRoot: resolved.repo.root,
      relPath: resolved.relPath,
      side: resolved.snapshotSlot ?? 'worktree',
    };
    this.threadMeta.set(thread, meta);
    return meta;
  }

  private disposeRecords(records: readonly ReviewCommentRecord[]): void {
    const removedIds = new Set(records.map((record) => record.id));
    const affectedThreads = new Set<vscode.CommentThread>();

    for (const id of removedIds) {
      const thread = this.liveThreads.get(id);
      if (thread) {
        affectedThreads.add(thread);
        this.liveThreads.delete(id);
      }
    }

    for (const thread of affectedThreads) {
      const remaining = thread.comments.filter(
        (item) => !(item instanceof ExDiffComment && removedIds.has(item.recordId)),
      );
      if (remaining.length === 0) {
        thread.dispose();
      } else {
        thread.comments = remaining;
      }
    }
  }

  private readRepoComments(repoRoot: string): ReviewCommentRecord[] {
    const key = storageKey(repoRoot);
    const cached = this.cache.get(key);
    if (cached) return cached;
    const loaded = sanitizeCommentList(this.host.context.workspaceState.get(key));
    this.cache.set(key, loaded);
    return loaded;
  }

  private async writeRepoComments(
    repoRoot: string,
    comments: ReviewCommentRecord[],
  ): Promise<void> {
    const key = storageKey(repoRoot);
    this.cache.set(key, comments);
    await this.host.context.workspaceState.update(key, comments);
  }

  private notifyChanged(): void {
    this.syncHasCommentsContext();
    this.emitter.fire();
  }

  private syncHasCommentsContext(): void {
    let total = 0;
    for (const list of this.cache.values()) total += list.length;
    if (total === 0) {
      // Also check persisted keys in workspaceState on startup before any repo is touched.
      for (const key of this.host.context.workspaceState.keys()) {
        if (!key.startsWith(STORAGE_PREFIX)) continue;
        const list = sanitizeCommentList(this.host.context.workspaceState.get(key));
        if (list.length > 0) {
          total += list.length;
          break;
        }
      }
    }
    void vscode.commands.executeCommand('setContext', 'exdiff.hasReviewComments', total > 0);
  }
}

const STORAGE_PREFIX = 'exdiff.reviewComments:';

function storageKey(repoRoot: string): string {
  return `${STORAGE_PREFIX}${normalize(repoRoot)}`;
}

function selectionToLineRange(
  document: vscode.TextDocument,
  selection: vscode.Selection,
): vscode.Range {
  const maxLine = Math.max(0, document.lineCount - 1);
  const startLine = Math.min(Math.max(0, selection.start.line), maxLine);
  let endLine = Math.min(Math.max(startLine, selection.end.line), maxLine);
  // If a multi-line selection ends at column 0 of the next line, keep the range
  // strictly on the selected lines.
  if (endLine > startLine && selection.end.character === 0) {
    endLine -= 1;
  }
  const endCol = document.lineCount > 0 ? document.lineAt(endLine).text.length : 0;
  return new vscode.Range(startLine, 0, endLine, endCol);
}

export function formatLineSpan(startLine: number, endLine: number, side: string): string {
  const span = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  if (!side || side === 'head' || side === 'worktree') return span;
  return `${span} · ${side}`;
}

function formatThreadHeader(
  relPath: string,
  startLine: number,
  endLine: number,
  side: string,
): string {
  return `${relPath} (${formatLineSpan(startLine, endLine, side)})`;
}

function isUriInAnyDiffTab(uri: vscode.Uri): boolean {
  if (uri.scheme !== 'file') return false;
  const target = normalize(uri.fsPath);
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (typeof vscode.TabInputTextDiff !== 'function' || !(input instanceof vscode.TabInputTextDiff)) {
        continue;
      }
      if (
        (input.original.scheme === 'file' && normalize(input.original.fsPath) === target) ||
        (input.modified.scheme === 'file' && normalize(input.modified.fsPath) === target)
      ) {
        return true;
      }
    }
  }
  return false;
}
