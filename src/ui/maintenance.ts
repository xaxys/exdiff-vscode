import * as path from 'node:path';
import * as vscode from 'vscode';

import type { ExDiffConfig, RepoInfo, SnapshotPaths } from '../core/types';
import { throwIfAborted } from '../core/types';
import { readSnapshotMeta, removeSnapshot, selectStaleSnapshots } from '../core/snapshot';
import { detachSnapshotDirs } from './workspaceFolders';
import { listSnapshotPaths } from './snapshots';

/** A snapshot slot on disk together with its sidecar timestamp. */
export interface StaleSnapshot {
  paths: SnapshotPaths;
  slot: string;
  syncedAt: number;
}

export interface PruneResult {
  removed: number;
  slots: string[];
}

/**
 * Finds snapshot slots older than `exdiff.snapshotRetentionDays`.
 *
 * `onlyAdHoc` restricts the result to `ref-*` slots (the automatic startup
 * cleanup). Returns `[]` when retention is 0/disabled.
 */
export async function findStaleSnapshots(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  options: { onlyAdHoc?: boolean; now?: number } = {},
): Promise<StaleSnapshot[]> {
  const retention = cfg.snapshotRetentionDays;
  if (!Number.isFinite(retention) || retention <= 0) return [];

  const entries: StaleSnapshot[] = [];
  for (const paths of await listSnapshotPaths(repo, cfg)) {
    const meta = await readSnapshotMeta(paths);
    if (!meta) continue;
    entries.push({ paths, slot: path.basename(paths.dir), syncedAt: meta.syncedAt });
  }

  const stale = new Set(
    selectStaleSnapshots(entries, retention, options.now ?? Date.now(), options.onlyAdHoc ?? false),
  );
  return entries.filter((entry) => stale.has(entry.slot));
}

/** Detaches stale snapshot folders and deletes them from disk. */
export async function pruneStaleSnapshots(
  repo: RepoInfo,
  cfg: ExDiffConfig,
  options: {
    onlyAdHoc?: boolean;
    now?: number;
    onProgress?: (message: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<PruneResult> {
  const { onProgress, signal } = options;
  throwIfAborted(signal);

  const stale = await findStaleSnapshots(repo, cfg, options);
  if (stale.length === 0) return { removed: 0, slots: [] };

  throwIfAborted(signal);
  await detachSnapshotDirs(stale.map((entry) => entry.paths.dir));

  const removedSlots: string[] = [];
  for (let index = 0; index < stale.length; index += 1) {
    throwIfAborted(signal);
    const entry = stale[index];
    onProgress?.(
      vscode.l10n.t('Deleting snapshot "{0}" ({1}/{2})…', entry.slot, index + 1, stale.length),
    );
    await removeSnapshot(entry.paths, { signal });
    removedSlots.push(entry.slot);
  }

  return { removed: removedSlots.length, slots: removedSlots };
}
