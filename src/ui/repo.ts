import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { ExDiffConfig, RepoInfo, SnapshotPaths } from '../core/types';
import { resolveRepo } from '../core/git';
import { relativeInside } from '../core/paths';
import { resolveSnapshotPaths } from '../core/snapshot';
import { listSnapshotPaths, normalize } from './snapshots';

/** A worktree file plus the repository that contains it. */
export interface FileTarget {
  repo: RepoInfo;
  /** Repository-relative, posix separators. Never empty. */
  relPath: string;
}

/** A resolved file URI together with whether it lives inside a snapshot/empty folder. */
export interface ResolvedSourceFile extends FileTarget {
  /** `true` when `uri` points to a snapshot checkout or an empty placeholder rather than the live working tree. */
  isSnapshotOrEmpty: boolean;
  /** `true` when `uri` is an `<root>/empty/<relPath>` placeholder for a missing diff side. */
  isEmptyPlaceholder: boolean;
  /** Snapshot slot name (e.g. `base`, `head`, `amend`) when `uri` points inside a materialized slot. */
  snapshotSlot?: string;
}

/** Joins a repository-relative posix path onto a native absolute directory. */
export function resolveInside(base: string, relPath: string): string {
  const segments = relPath.split('/').filter((segment) => segment.length > 0);
  return segments.length > 0 ? path.join(base, ...segments) : base;
}

/** Repository-relative posix path for `absolute`, or `null` when it is outside. */
export function relativePath(repo: RepoInfo, absolute: string): string | null {
  const relative = relativeInside(repo.root, absolute);
  return relative && relative.length > 0 ? relative : null;
}

export async function fileExists(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/** URI of the active editor when it is a real file, otherwise `undefined`. */
export function activeFileUri(): vscode.Uri | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  return uri && uri.scheme === 'file' ? uri : undefined;
}

/** Every distinct repository reachable through the current workspace folders. */
export async function workspaceRepos(cfg: ExDiffConfig): Promise<RepoInfo[]> {
  const result: RepoInfo[] = [];
  const seen = new Set<string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== 'file') continue;
    const repo = await resolveRepo(folder.uri.fsPath, cfg.gitPath);
    if (!repo) continue;
    const key = normalize(repo.root);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(repo);
  }
  return result;
}

/**
 * Repository used by the views when no file is passed: the active editor's
 * repository first, then the first workspace folder that is a repository.
 */
export async function resolveActiveRepo(cfg: ExDiffConfig): Promise<RepoInfo | null> {
  const active = activeFileUri();
  if (active) {
    const repo = await resolveRepo(path.dirname(active.fsPath), cfg.gitPath);
    if (repo) return repo;
  }
  const repos = await workspaceRepos(cfg);
  return repos[0] ?? null;
}

/**
 * Resolves a URI to `{ repo, relPath }`.
 *
 * Snapshots live inside the repository by default, so files below the
 * snapshot root are mapped back to their repository-relative path *before*
 * they are treated as ordinary worktree files. Empty placeholders
 * (`<root>/empty/<relPath>`) are handled by the same rule.
 *
 * Custom templates may place snapshots outside the repository; those are
 * resolved through the snapshot sidecars.
 */
export async function resolveTarget(
  uri: vscode.Uri,
  cfg: ExDiffConfig,
): Promise<FileTarget | null> {
  const resolved = await resolveSourceFile(uri, cfg);
  return resolved ? { repo: resolved.repo, relPath: resolved.relPath } : null;
}

/**
 * Like {@link resolveTarget}, and additionally reports whether `uri` comes from
 * a snapshot / empty placeholder directory or the live working tree.
 */
export async function resolveSourceFile(
  uri: vscode.Uri,
  cfg: ExDiffConfig,
): Promise<ResolvedSourceFile | null> {
  if (uri.scheme !== 'file') return null;

  const direct = await resolveRepo(path.dirname(uri.fsPath), cfg.gitPath);
  if (direct) {
    const inRepoSnapshot = await matchRepoSnapshot(direct, uri.fsPath, cfg);
    if (inRepoSnapshot) return inRepoSnapshot;

    // Bookkeeping files directly inside `<root>` (e.g. `.exdiff/base.json`, `.exdiff/.tmp/...`)
    // are not repository files.
    if (!cfg.snapshotDirTemplate.includes('${slot}')) {
      const root = resolveSnapshotPaths(direct, 'base', cfg.snapshotDirTemplate).root;
      if (relativeInside(root, uri.fsPath) !== null) return null;
    }

    const relPath = relativePath(direct, uri.fsPath);
    if (relPath) {
      return {
        repo: direct,
        relPath,
        isSnapshotOrEmpty: false,
        isEmptyPlaceholder: false,
      };
    }
  }

  const repos = await workspaceRepos(cfg);
  for (const repo of repos) {
    const externalSnapshot = await matchRepoSnapshot(repo, uri.fsPath, cfg);
    if (externalSnapshot) return externalSnapshot;
  }

  return null;
}

async function matchRepoSnapshot(
  repo: RepoInfo,
  fsPath: string,
  cfg: ExDiffConfig,
): Promise<ResolvedSourceFile | null> {
  if (!cfg.snapshotDirTemplate.includes('${slot}')) {
    const root = resolveSnapshotPaths(repo, 'base', cfg.snapshotDirTemplate).root;
    const withinRoot = relativeInside(root, fsPath);
    if (withinRoot) {
      const segments = withinRoot.split('/');
      if (segments.length >= 2 && segments[0] !== '.tmp') {
        const isEmptyPlaceholder = segments[0] === 'empty';
        return {
          repo,
          relPath: segments.slice(1).join('/'),
          isSnapshotOrEmpty: true,
          isEmptyPlaceholder,
          ...(!isEmptyPlaceholder ? { snapshotSlot: segments[0] } : {}),
        };
      }
      return null;
    }
  }

  let snapshotPaths: SnapshotPaths[] = [];
  try {
    snapshotPaths = await listSnapshotPaths(repo, cfg);
  } catch {
    snapshotPaths = [];
  }

  for (const paths of snapshotPaths) {
    const relInDir = relativeInside(paths.dir, fsPath);
    if (relInDir) {
      return {
        repo,
        relPath: relInDir,
        isSnapshotOrEmpty: true,
        isEmptyPlaceholder: false,
        snapshotSlot: path.basename(paths.dir),
      };
    }
    const relInEmpty = relativeInside(path.join(paths.root, 'empty'), fsPath);
    if (relInEmpty) {
      return {
        repo,
        relPath: relInEmpty,
        isSnapshotOrEmpty: true,
        isEmptyPlaceholder: true,
      };
    }
  }

  const baseEmpty = path.join(resolveSnapshotPaths(repo, 'base', cfg.snapshotDirTemplate).root, 'empty');
  const relInBaseEmpty = relativeInside(baseEmpty, fsPath);
  if (relInBaseEmpty) {
    return {
      repo,
      relPath: relInBaseEmpty,
      isSnapshotOrEmpty: true,
      isEmptyPlaceholder: true,
    };
  }

  return null;
}
