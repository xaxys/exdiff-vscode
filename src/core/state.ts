import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { RepoInfo } from './types';

/**
 * Per-worktree / per-repo state stored inside `<repo.gitdir>/exdiff-state.json`.
 *
 * Living inside `$GIT_DIR` (`.git/` for the main repository, or
 * `.git/worktrees/<name>/` for a linked worktree) gives three guarantees:
 * 1. Git inherently ignores everything under `$GIT_DIR`, so `git status` stays
 *    completely clean without touching `.gitignore` or `.vscode/settings.json`.
 * 2. Each linked worktree automatically gets its own isolated state file that
 *    is cleaned up by `git worktree remove`.
 * 3. Deleting `.exdiff/` snapshots never wipes persisted review metadata, and
 *    future fields (viewed marks, highlights, comments) can share the same file.
 */

export const STATE_FILENAME = 'exdiff-state.json';

/** Review base ref hint recorded by "Checkout PR / Branch for Review…". */
export interface ReviewBaseHint {
  /** Target base ref (e.g. `origin/main`, `origin/release-2.0`). */
  baseRef: string;
  /** Commit SHA that was checked out when the hint was recorded. */
  headSha?: string;
  /** Local branch name if a branch was checked out, or `null` for detached HEAD. */
  branch?: string | null;
  /** Optional display label (e.g. `PR #123`). */
  label?: string;
  /** Epoch milliseconds when the hint was saved. */
  updatedAt: number;
}

/** Extensible schema for `<repo.gitdir>/exdiff-state.json`. */
export interface ExDiffRepoState {
  version: number;
  review?: ReviewBaseHint;
  [key: string]: unknown;
}

/** Absolute path to the repository/worktree state file inside `$GIT_DIR`. */
export function stateFilePath(repo: RepoInfo): string {
  return path.join(repo.gitdir, STATE_FILENAME);
}

/** Reads `<repo.gitdir>/exdiff-state.json`, returning a clean empty object if missing/invalid. */
export async function readRepoState(repo: RepoInfo): Promise<ExDiffRepoState> {
  let raw: string;
  try {
    raw = await fs.readFile(stateFilePath(repo), 'utf8');
  } catch {
    return { version: 1 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { version: 1 };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1 };
  }

  const record = parsed as Record<string, unknown>;
  const state: ExDiffRepoState = { ...record, version: 1 };
  const review = sanitizeReviewHint(record.review);
  if (review) {
    state.review = review;
  } else {
    delete state.review;
  }
  return state;
}

/** Saves (or replaces) the `review` hint in `<repo.gitdir>/exdiff-state.json`, preserving all other keys. */
export async function writeReviewBaseHint(repo: RepoInfo, hint: ReviewBaseHint): Promise<void> {
  const sanitized = sanitizeReviewHint(hint);
  if (!sanitized) {
    await clearReviewBaseHint(repo);
    return;
  }

  const current = await readRepoState(repo);
  const next: ExDiffRepoState = {
    ...current,
    version: 1,
    review: sanitized,
  };
  await writeStateAtomic(stateFilePath(repo), next);
}

/** Removes the `review` hint from `<repo.gitdir>/exdiff-state.json` (and drops the file if no other keys remain). */
export async function clearReviewBaseHint(repo: RepoInfo): Promise<void> {
  const filePath = stateFilePath(repo);
  const current = await readRepoState(repo);
  if (!current.review) return;

  const rest: Record<string, unknown> = { ...current };
  delete rest.review;
  delete rest.version;

  if (Object.keys(rest).length === 0) {
    await fs.rm(filePath, { force: true });
    return;
  }

  await writeStateAtomic(filePath, { ...rest, version: 1 });
}

function sanitizeReviewHint(raw: unknown): ReviewBaseHint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const baseRef = typeof record.baseRef === 'string' ? record.baseRef.trim() : '';
  if (!baseRef || baseRef === 'auto') return null;

  const headSha =
    typeof record.headSha === 'string' && record.headSha.trim().length > 0
      ? record.headSha.trim()
      : undefined;
  const branch =
    record.branch === null
      ? null
      : typeof record.branch === 'string' && record.branch.trim().length > 0
        ? record.branch.trim()
        : undefined;
  const label =
    typeof record.label === 'string' && record.label.trim().length > 0
      ? record.label.trim()
      : undefined;
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : Date.now();

  return {
    baseRef,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(label !== undefined ? { label } : {}),
    updatedAt,
  };
}

async function writeStateAtomic(filePath: string, state: ExDiffRepoState): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  try {
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}
