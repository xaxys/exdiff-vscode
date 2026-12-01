import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';

import type { ChangedFile } from './types';

/** Maximum file size read into memory for SHA-1 content stamping (16 MiB). */
const MAX_HASH_BYTES = 16 * 1024 * 1024;

/** Maximum number of viewed-file records kept per scope so state stays bounded. */
export const MAX_VIEWED_ENTRIES = 500;

/** Persisted review mark for a single changed file path. */
export interface ViewedEntry {
  /** Composite fingerprint of the diff blobs/modes/paths and (optionally) working-tree file. */
  fingerprint: string;
  /** `Date.now()` when the file was marked viewed. */
  viewedAt: number;
}

/** Map from repository-relative posix `newPath` to its viewed record. */
export type ViewedMap = Record<string, ViewedEntry>;

/** Persisted highlight/flag for an important changed file to revisit later. */
export interface HighlightEntry {
  highlightedAt: number;
}

/** Map from repository-relative posix `newPath` to its highlight record. */
export type HighlightMap = Record<string, HighlightEntry>;

/** Outcome of pruning highlights against the currently present changed files. */
export interface HighlightPruneResult {
  highlights: HighlightMap;
  /** `true` when any highlight was migrated (on rename) or pruned (file disappeared). */
  changed: boolean;
}

/** Outcome of reconciling persisted viewed marks against the latest file fingerprints. */
export interface ReconcileResult {
  viewed: ViewedMap;
  /** Files whose viewed mark was automatically cleared because their content/diff changed. */
  invalidated: string[];
  /** `true` when `viewed` differs from the input map. */
  changed: boolean;
}

/** Compacted directory folder node for tree-mode rendering of changed files. */
export interface FileTreeFolderNode {
  kind: 'folder';
  /** Display label (may be compacted, e.g. `src/core`). */
  name: string;
  /** Full posix directory path relative to the repository root. */
  relDir: string;
  children: FileTreeNode[];
  /** Every changed file beneath this folder, in visual traversal order. */
  files: ChangedFile[];
}

/** Leaf file node for tree-mode rendering of changed files. */
export interface FileTreeFileNode {
  kind: 'file';
  /** File basename (or `oldName → newName` for renames). */
  name: string;
  file: ChangedFile;
}

export type FileTreeNode = FileTreeFolderNode | FileTreeFileNode;

/**
 * Computes a lightweight content stamp for a file on disk in the working tree.
 *
 * - Missing or non-regular paths yield `'missing'`.
 * - Files up to 16 MiB are SHA-1 hashed so timestamp-only touches do not cause
 *   false invalidations, while any real content edit immediately changes the stamp.
 * - Larger files fall back to size + mtime to avoid heavy memory usage.
 */
export async function computeWorktreeStamp(absoluteFilePath: string): Promise<string> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(absoluteFilePath);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'missing';

  if (stat.size > MAX_HASH_BYTES) {
    return `big:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  }

  try {
    const content = await fs.readFile(absoluteFilePath);
    const digest = crypto.createHash('sha1').update(content).digest('hex');
    return `f:${digest}`;
  } catch {
    return 'missing';
  }
}

/** Combines the Git diff signature with an optional working-tree stamp. */
export function buildFileFingerprint(diffSignature: string, worktreeStamp?: string): string {
  return worktreeStamp === undefined ? `${diffSignature}|wt:-` : `${diffSignature}|wt:${worktreeStamp}`;
}

/**
 * Drops viewed marks whose fingerprint no longer matches the current file state.
 *
 * Files that are untouched keep their viewed mark across commits, amends and
 * rebases. Files that are not in `currentFingerprints` are left alone so a
 * transient switch (e.g. stash) does not wipe marks; {@link pruneViewedMarks}
 * bounds total storage size.
 */
export function reconcileViewedMarks(
  stored: Readonly<ViewedMap>,
  currentFingerprints: ReadonlyMap<string, string>,
): ReconcileResult {
  let next: ViewedMap | null = null;
  const invalidated: string[] = [];

  for (const [filePath, currentFp] of currentFingerprints) {
    const entry = stored[filePath];
    if (!entry) continue;
    if (entry.fingerprint === currentFp) continue;

    if (!next) next = { ...stored };
    delete next[filePath];
    invalidated.push(filePath);
  }

  return next
    ? { viewed: next, invalidated, changed: true }
    : { viewed: { ...stored }, invalidated, changed: false };
}

/** Keeps at most `maxEntries` most recently marked entries. */
export function pruneViewedMarks(
  viewed: Readonly<ViewedMap>,
  maxEntries = MAX_VIEWED_ENTRIES,
): ViewedMap {
  const entries = Object.entries(viewed);
  if (entries.length <= maxEntries) return { ...viewed };

  entries.sort((a, b) => b[1].viewedAt - a[1].viewedAt);
  const pruned: ViewedMap = {};
  for (const [key, entry] of entries.slice(0, Math.max(0, maxEntries))) {
    pruned[key] = entry;
  }
  return pruned;
}

/** Safely validates a value restored from persistent `workspaceState`. */
export function sanitizeViewedMap(value: unknown): ViewedMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: ViewedMap = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key || !raw || typeof raw !== 'object') continue;
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.fingerprint !== 'string' || !candidate.fingerprint) continue;
    const viewedAt =
      typeof candidate.viewedAt === 'number' && Number.isFinite(candidate.viewedAt)
        ? candidate.viewedAt
        : 0;
    result[key] = { fingerprint: candidate.fingerprint, viewedAt };
  }
  return result;
}

/** Safely validates a highlight map restored from persistent `workspaceState`. */
export function sanitizeHighlightMap(value: unknown): HighlightMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: HighlightMap = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key || !raw || typeof raw !== 'object') continue;
    const candidate = raw as Record<string, unknown>;
    const highlightedAt =
      typeof candidate.highlightedAt === 'number' && Number.isFinite(candidate.highlightedAt)
        ? candidate.highlightedAt
        : 0;
    result[key] = { highlightedAt };
  }
  return result;
}

/**
 * Keeps highlights across edits and commits; migrates a highlight across a
 * rename (`oldPath` → `newPath`), and removes it only when the file disappears
 * completely from the comparison's changed-file list.
 */
export function pruneHighlights(
  stored: Readonly<HighlightMap>,
  files: readonly ChangedFile[],
): HighlightPruneResult {
  const present = new Set<string>();
  const renamedFrom = new Map<string, string>();
  for (const file of files) {
    present.add(file.newPath);
    if (file.status === 'R' && file.oldPath && file.oldPath !== file.newPath) {
      renamedFrom.set(file.oldPath, file.newPath);
    }
  }

  const next: HighlightMap = {};
  let changed = false;

  for (const [filePath, entry] of Object.entries(stored)) {
    if (present.has(filePath)) {
      next[filePath] = entry;
      continue;
    }

    const renamedTo = renamedFrom.get(filePath);
    if (renamedTo && !Object.prototype.hasOwnProperty.call(stored, renamedTo)) {
      next[renamedTo] = entry;
      changed = true;
      continue;
    }

    changed = true;
  }

  return { highlights: next, changed };
}

interface MutableFolder {
  name: string;
  relDir: string;
  folders: Map<string, MutableFolder>;
  files: FileTreeFileNode[];
}

/**
 * Organizes changed files into a sorted, single-child-compacted directory tree
 * matching VS Code's Explorer / Source Control presentation.
 */
export function buildFileTree(files: readonly ChangedFile[]): FileTreeNode[] {
  const root: MutableFolder = { name: '', relDir: '', folders: new Map(), files: [] };

  for (const file of files) {
    const segments = file.newPath.split('/').filter((segment) => segment.length > 0);
    if (segments.length === 0) continue;

    let current = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const part = segments[i];
      let child = current.folders.get(part);
      if (!child) {
        const relDir = current.relDir ? `${current.relDir}/${part}` : part;
        child = { name: part, relDir, folders: new Map(), files: [] };
        current.folders.set(part, child);
      }
      current = child;
    }

    const baseName = segments[segments.length - 1];
    current.files.push({ kind: 'file', name: baseName, file });
  }

  return finalizeChildren(root);
}

/** Returns every file in the tree in exact top-to-bottom display order. */
export function flattenTreeFiles(nodes: readonly FileTreeNode[]): ChangedFile[] {
  const result: ChangedFile[] = [];
  for (const node of nodes) {
    if (node.kind === 'file') {
      result.push(node.file);
    } else {
      result.push(...node.files);
    }
  }
  return result;
}

/**
 * Picks the next unviewed file in `orderedFiles`, starting after `currentRelPath`
 * and wrapping around. Returns `null` when every file is already viewed.
 */
export function pickNextUnviewedFile(
  orderedFiles: readonly ChangedFile[],
  isViewed: (relPath: string) => boolean,
  currentRelPath?: string,
): ChangedFile | null {
  if (orderedFiles.length === 0) return null;

  if (currentRelPath) {
    const currentIndex = orderedFiles.findIndex((file) => file.newPath === currentRelPath);
    if (currentIndex >= 0) {
      for (let offset = 1; offset <= orderedFiles.length; offset += 1) {
        const candidate = orderedFiles[(currentIndex + offset) % orderedFiles.length];
        if (!isViewed(candidate.newPath)) return candidate;
      }
      return null;
    }
  }

  return orderedFiles.find((file) => !isViewed(file.newPath)) ?? null;
}

function finalizeChildren(folder: MutableFolder): FileTreeNode[] {
  const subFolders = Array.from(folder.folders.values())
    .sort((a, b) => compareSegment(a.name, b.name))
    .map(compactAndFinalizeFolder);

  const leafFiles = [...folder.files].sort((a, b) => compareSegment(a.name, b.name));
  return [...subFolders, ...leafFiles];
}

function compactAndFinalizeFolder(folder: MutableFolder): FileTreeFolderNode {
  let current = folder;
  let displayName = current.name;

  while (current.files.length === 0 && current.folders.size === 1) {
    const [onlyChild] = current.folders.values();
    displayName = `${displayName}/${onlyChild.name}`;
    current = onlyChild;
  }

  const children = finalizeChildren(current);
  const files: ChangedFile[] = [];
  for (const child of children) {
    if (child.kind === 'file') {
      files.push(child.file);
    } else {
      files.push(...child.files);
    }
  }

  return {
    kind: 'folder',
    name: displayName,
    relDir: current.relDir,
    children,
    files,
  };
}

function compareSegment(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
}
