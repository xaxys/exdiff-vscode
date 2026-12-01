import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { execGit } from './git';

/** A unified-diff hunk header (`@@ -oldStart,oldCount +newStart,newCount @@`). */
export interface DiffHunkRange {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Extracts hunk line ranges from `git diff --unified=0` output.
 *
 * When a line count is omitted (`@@ -5 +7 @@`), Unified Diff defines it as `1`.
 * Explicit `0` counts (`@@ -5,0 +6,2 @@`) mark pure insertions or deletions.
 */
export function parseUnifiedZeroHunks(diffStdout: string): DiffHunkRange[] {
  const hunks: DiffHunkRange[] = [];
  for (const rawLine of diffStdout.split(/\r?\n/)) {
    const match = HUNK_HEADER_PATTERN.exec(rawLine);
    if (!match) continue;
    hunks.push({
      oldStart: Number.parseInt(match[1], 10),
      oldCount: match[2] === undefined ? 1 : Number.parseInt(match[2], 10),
      newStart: Number.parseInt(match[3], 10),
      newCount: match[4] === undefined ? 1 : Number.parseInt(match[4], 10),
    });
  }
  return hunks;
}

/**
 * Maps a 1-based line number from the old/source file to the corresponding
 * 1-based line number in the new/target file across `git diff -U0` hunks.
 */
export function mapLineThroughHunks(
  line1Based: number,
  hunks: readonly DiffHunkRange[],
): number {
  const sourceLine = Math.max(1, Math.floor(line1Based));
  let delta = 0;

  for (const hunk of hunks) {
    if (hunk.oldCount === 0) {
      // Pure insertion right after `oldStart` (`0` means before line 1).
      if (sourceLine <= hunk.oldStart) {
        return Math.max(1, sourceLine + delta);
      }
      delta += hunk.newCount;
      continue;
    }

    if (sourceLine < hunk.oldStart) {
      return Math.max(1, sourceLine + delta);
    }

    const oldEndExclusive = hunk.oldStart + hunk.oldCount;
    if (sourceLine < oldEndExclusive) {
      if (hunk.newCount === 0) {
        // Pure deletion: the removed block lived right after `newStart`.
        return Math.max(1, hunk.newStart + 1);
      }
      const offset = sourceLine - hunk.oldStart;
      return Math.max(1, hunk.newStart + Math.min(offset, hunk.newCount - 1));
    }

    delta += hunk.newCount - hunk.oldCount;
  }

  return Math.max(1, sourceLine + delta);
}

/**
 * Computes the 1-based lines in `worktreeFile` corresponding to `lines1Based`
 * in `sourceFile` with a single `git diff --no-index --unified=0` call.
 */
export async function mapFileLines(
  sourceFile: string,
  worktreeFile: string,
  lines1Based: readonly number[],
  gitPath?: string,
): Promise<number[]> {
  if (lines1Based.length === 0) return [];
  const fallbacks = lines1Based.map((line) => Math.max(1, Math.floor(line)));
  if (sameFilePath(sourceFile, worktreeFile)) return fallbacks;

  // An empty source file has no real lines to anchor against; keep line 1.
  try {
    const stat = await fs.stat(sourceFile);
    if (stat.size === 0) return fallbacks.map(() => 1);
  } catch {
    return fallbacks;
  }

  const result = await execGit(
    [
      'diff',
      '--no-index',
      '--unified=0',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-cr-at-eol',
      '--',
      sourceFile,
      worktreeFile,
    ],
    { cwd: path.dirname(path.resolve(worktreeFile)), gitPath },
  );

  // `git diff --no-index` exits with 0 when identical, 1 when differences exist.
  if (result.exitCode === 0) return fallbacks;
  if (result.exitCode !== 1) return fallbacks;

  const hunks = parseUnifiedZeroHunks(result.stdout);
  return fallbacks.map((line) => mapLineThroughHunks(line, hunks));
}

/**
 * Computes the 1-based line in `worktreeFile` corresponding to `line1Based`
 * in `sourceFile` by running `git diff --no-index --unified=0`.
 */
export async function mapFileLine(
  sourceFile: string,
  worktreeFile: string,
  line1Based: number,
  gitPath?: string,
): Promise<number> {
  const [mapped] = await mapFileLines(sourceFile, worktreeFile, [line1Based], gitPath);
  return mapped ?? Math.max(1, Math.floor(line1Based));
}

function sameFilePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
