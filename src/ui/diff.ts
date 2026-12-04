import * as vscode from 'vscode';

import type { ExDiffConfig, RepoInfo, SnapshotPaths } from '../core/types';
import { mapFileLine } from '../core/lineMap';
import { emptySidePath } from '../core/paths';
import { ensureSnapshot, resolveSnapshotPaths } from '../core/snapshot';
import { withExProgress } from './progress';
import { fileExists, resolveInside } from './repo';
import { normalize } from './snapshots';
import { ensureAttached } from './workspaceFolders';

/**
 * One side of a diff.
 *
 * - `snapshot`: a materialized checkout of `sha` in the slot directory.
 * - `worktree`: the file as it is on disk right now.
 */
export type Side =
  | { kind: 'snapshot'; slot: string; sha: string; label: string }
  | { kind: 'worktree'; label: string };

/** A comparison between two sides of a repository (used by the Changes view). */
export interface Comparison {
  repo: RepoInfo;
  left: Side;
  right: Side;
  leftLabel: string;
  rightLabel: string;
}

/** Source location to map and reveal inside an opened diff editor. */
export interface DiffRevealLocation {
  /**
   * File URI where `range` originates (for example, a definition reported by
   * the language server). When omitted, `range` is applied directly to the
   * chosen diff pane without line remapping.
   */
  uri?: vscode.Uri;
  /** 0-based range inside `uri` (or directly on the target side when `uri` is omitted). */
  range: vscode.Range;
  /** Preferred diff pane to reveal/focus when both sides exist (defaults to `'right'`). */
  preferredSide?: 'left' | 'right';
}

/** URIs of the two sides opened by {@link openFileDiff}. */
export interface OpenedDiff {
  leftUri: vscode.Uri;
  rightUri: vscode.Uri;
}

export interface OpenDiffOptions {
  left: Side;
  right: Side;
  /** Path of the file on the right side. */
  relPath: string;
  /** Path of the file on the left side (defaults to `relPath`, set for renames). */
  oldRelPath?: string;
  title: string;
  /** Optional location to map and reveal once the diff editor opens. */
  revealLocation?: DiffRevealLocation;
}

/** `<basename> (<leftLabel> ↔ <rightLabel>)`, e.g. `git.ts (HEAD~1 ↔ Working Tree)`. */
export function diffTitle(relPath: string, leftLabel: string, rightLabel: string): string {
  const segments = relPath.split('/');
  const name = segments[segments.length - 1] || relPath;
  return `${name} (${leftLabel} ↔ ${rightLabel})`;
}

/**
 * Opens `vscode.diff` with both sides backed by real files.
 *
 * Snapshot sides are materialized (progress notification) and, when the file
 * does not exist in that revision (added/removed files), replaced by an empty
 * placeholder inside the snapshot root. The snapshot folders are attached to
 * the workspace *after* the diff is visible: converting a single-folder
 * workspace into a multi-root one can restart the extension host, and the
 * opened diff tab survives that.
 */
export async function openFileDiff(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  context: vscode.ExtensionContext,
  options: OpenDiffOptions,
): Promise<OpenedDiff> {
  if (!options.relPath) {
    throw new Error(vscode.l10n.t('Cannot determine the path of the file relative to the repository'));
  }

  const leftRelPath = options.oldRelPath ?? options.relPath;
  const left = await resolveSide(repo, cfg, options.left, leftRelPath);
  const right = await resolveSide(repo, cfg, options.right, options.relPath);

  let revealSide: 'left' | 'right' | null = null;
  let revealRange: vscode.Range | undefined;
  if (options.revealLocation) {
    const preferred = options.revealLocation.preferredSide ?? 'right';
    if (preferred === 'left') {
      revealSide = !left.isEmpty ? 'left' : !right.isEmpty ? 'right' : null;
    } else {
      revealSide = !right.isEmpty ? 'right' : !left.isEmpty ? 'left' : null;
    }
    const targetSide = revealSide === 'left' ? left : revealSide === 'right' ? right : null;
    if (targetSide && !targetSide.isEmpty) {
      revealRange = await resolveRangeForSide(options.revealLocation, targetSide.uri, cfg.gitPath);
    }
  }

  await vscode.commands.executeCommand('vscode.diff', left.uri, right.uri, options.title, {
    preview: true,
    ...(revealSide === 'right' && revealRange ? { selection: revealRange } : {}),
  });

  if (revealSide && revealRange) {
    const targetUri = revealSide === 'left' ? left.uri : right.uri;
    const targetEditor = vscode.window.visibleTextEditors.find((editor) =>
      sameUri(editor.document.uri, targetUri),
    );
    if (targetEditor) {
      const clamped = clampCaretRange(targetEditor.document, revealRange.start);
      targetEditor.selection = new vscode.Selection(clamped.start, clamped.end);
      targetEditor.revealRange(clamped, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  // Attaching before the diff opens is not required for the diff itself, and
  // doing it afterwards survives the possible extension-host restart.
  const attached = new Set<string>();
  for (const paths of [left.snapshot, right.snapshot]) {
    if (!paths || attached.has(paths.dir)) continue;
    attached.add(paths.dir);
    await ensureAttached(context, repo, paths, cfg);
  }

  return { leftUri: left.uri, rightUri: right.uri };
}

/** Opens the diff described by a Changes-view comparison for one file. */
export async function openPathDiff(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  context: vscode.ExtensionContext,
  comparison: Comparison,
  oldRelPath: string,
  newRelPath: string,
  options?: { revealLocation?: DiffRevealLocation },
): Promise<OpenedDiff> {
  return await openFileDiff(repo, cfg, context, {
    left: comparison.left,
    right: comparison.right,
    relPath: newRelPath,
    oldRelPath,
    title: diffTitle(newRelPath, comparison.leftLabel, comparison.rightLabel),
    ...(options?.revealLocation ? { revealLocation: options.revealLocation } : {}),
  });
}

interface ResolvedSide {
  uri: vscode.Uri;
  /** `true` when the file is missing on this side and replaced by an empty placeholder. */
  isEmpty: boolean;
  /** Set for snapshot sides; used to attach the folder after the diff opened. */
  snapshot?: SnapshotPaths;
}

async function resolveSide(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  side: Side,
  relPath: string,
): Promise<ResolvedSide> {
  if (side.kind === 'worktree') {
    const absolute = resolveInside(repo.root, relPath);
    const emptyBase = resolveSnapshotPaths(repo, 'base', cfg.snapshotDirTemplate).root;
    const resolved = await existingOrEmpty(emptyBase, absolute, relPath);
    return { uri: vscode.Uri.file(resolved.fsPath), isEmpty: resolved.isEmpty };
  }

  const paths = await withExProgress(
    vscode.l10n.t('Preparing snapshot "{0}" ({1})…', side.slot, side.label),
    async (report, signal) =>
      await ensureSnapshot(repo, side.slot, side.sha, cfg, { onProgress: report, signal }),
  );

  const absolute = resolveInside(paths.dir, relPath);
  const resolved = await existingOrEmpty(paths.root, absolute, relPath);
  return {
    uri: vscode.Uri.file(resolved.fsPath),
    isEmpty: resolved.isEmpty,
    snapshot: paths,
  };
}

async function existingOrEmpty(
  emptyBase: string,
  absolute: string,
  relPath: string,
): Promise<{ fsPath: string; isEmpty: boolean }> {
  if (await fileExists(absolute)) return { fsPath: absolute, isEmpty: false };
  return { fsPath: await emptySidePath(emptyBase, relPath), isEmpty: true };
}

async function resolveRangeForSide(
  location: DiffRevealLocation,
  targetUri: vscode.Uri,
  gitPath: string,
): Promise<vscode.Range> {
  const doc = await vscode.workspace.openTextDocument(targetUri);

  if (!location.uri || sameUri(location.uri, targetUri)) {
    return clampCaretRange(doc, location.range.start);
  }

  let targetLine0 = location.range.start.line;
  if (
    location.uri.scheme === 'file' &&
    targetUri.scheme === 'file' &&
    (await fileExists(location.uri.fsPath))
  ) {
    const mappedLine1 = await mapFileLine(
      location.uri.fsPath,
      targetUri.fsPath,
      location.range.start.line + 1,
      gitPath,
    );
    targetLine0 = Math.max(0, mappedLine1 - 1);
  }

  const maxLine = Math.max(0, doc.lineCount - 1);
  const clampedLine = Math.min(Math.max(0, targetLine0), maxLine);
  const character =
    doc.lineCount > 0 ? doc.lineAt(clampedLine).firstNonWhitespaceCharacterIndex : 0;
  return new vscode.Range(clampedLine, character, clampedLine, character);
}

function clampCaretRange(doc: vscode.TextDocument, position: vscode.Position): vscode.Range {
  const maxLine = Math.max(0, doc.lineCount - 1);
  const line = Math.min(Math.max(0, position.line), maxLine);
  const maxChar = doc.lineCount > 0 ? doc.lineAt(line).text.length : 0;
  const character = Math.min(Math.max(0, position.character), maxChar);
  return new vscode.Range(line, character, line, character);
}

function sameUri(a: vscode.Uri, b: vscode.Uri): boolean {
  if (a.scheme !== b.scheme) return false;
  if (a.scheme === 'file') return normalize(a.fsPath) === normalize(b.fsPath);
  return a.toString() === b.toString();
}
