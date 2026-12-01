/**
 * Pure normalization, slot-preference ranking, and deduplication for
 * "Go to Definition in Diff" targets.
 *
 * When ExDiff attaches snapshot folders (`.exdiff/base`, `.exdiff/head`, …) to
 * the workspace, multi-root language servers often return duplicate locations
 * for the same logical file across several snapshot slots and the working tree
 * (sometimes at slightly shifted line numbers). Grouping by logical repository
 * path and keeping only the single highest-ranked slot per file removes
 * cross-snapshot duplicates while preserving genuine multi-definition targets
 * (function overloads, interface merges, header + source, etc.).
 */

export interface DefinitionCandidate<T = unknown> {
  /** Normalized repository root, or `null` when outside any Git repository. */
  repoKey: string | null;
  /**
   * Canonical logical path used for grouping:
   * - For files matched in a diff comparison: the comparison's canonical `newPath`
   *   (so renamed `oldPath` and `newPath` collapse together).
   * - For other repository files: repository-relative posix path.
   * - For external files (`repoKey === null`): normalized path or URI string.
   */
  logicalPath: string;
  /** Snapshot slot name (e.g. `'head'`, `'base'`, `'amend'`), or `null` for worktree/external. */
  slot: string | null;
  /** `true` when the location points inside a snapshot or empty placeholder. */
  isSnapshot: boolean;
  /** 0-based start line. */
  line: number;
  /** 0-based start character. */
  character: number;
  /** `true` when the file belongs to the target diff comparison. */
  inDiff: boolean;
  /** Caller-owned payload (URI, range, matched comparison/file, etc.). */
  payload: T;
}

export interface DefinitionSlotPreferences {
  /** Preferred slot for diff targets' right side (`null` = working tree, `undefined` = none). */
  rightSlot?: string | null;
  /** Slot of the editor where the command was invoked (`null` = working tree, `undefined` = none). */
  sourceSlot?: string | null;
  /** Preferred slot for diff targets' left side (`null` = working tree, `undefined` = none). */
  leftSlot?: string | null;
}

const EMPTY_SLOT_SENTINEL = '__exdiff_empty__';

/**
 * Deduplicates raw definition candidates across workspace snapshots and orders
 * diff-participating targets ahead of non-diff targets (preserving LSP order
 * within each group).
 */
export function deduplicateDefinitions<T>(
  candidates: readonly DefinitionCandidate<T>[],
  prefs: DefinitionSlotPreferences = {},
): DefinitionCandidate<T>[] {
  if (candidates.length === 0) return [];

  const groups = new Map<string, DefinitionCandidate<T>[]>();
  for (const candidate of candidates) {
    const fileKey =
      candidate.repoKey !== null
        ? `repo:${candidate.repoKey}\0${candidate.logicalPath}`
        : `ext:${candidate.logicalPath}`;
    let group = groups.get(fileKey);
    if (!group) {
      group = [];
      groups.set(fileKey, group);
    }
    group.push(candidate);
  }

  const inDiffResults: DefinitionCandidate<T>[] = [];
  const otherResults: DefinitionCandidate<T>[] = [];

  for (const group of groups.values()) {
    const isRepoGroup = group[0].repoKey !== null;
    let selected = group;

    if (isRepoGroup && group.length > 1) {
      let bestRank = Number.POSITIVE_INFINITY;
      let bestSlotKey: string | null = null;
      for (const candidate of group) {
        const rank = rankCandidateSlot(candidate, prefs);
        if (rank < bestRank) {
          bestRank = rank;
          bestSlotKey = slotKeyOf(candidate);
        }
      }
      selected = group.filter((candidate) => slotKeyOf(candidate) === bestSlotKey);
    }

    const seenPositions = new Set<string>();
    for (const candidate of selected) {
      const posKey = `${candidate.line}:${candidate.character}`;
      if (seenPositions.has(posKey)) continue;
      seenPositions.add(posKey);
      if (candidate.inDiff) {
        inDiffResults.push(candidate);
      } else {
        otherResults.push(candidate);
      }
    }
  }

  return [...inDiffResults, ...otherResults];
}

function slotKeyOf(candidate: DefinitionCandidate<unknown>): string | null {
  if (!candidate.isSnapshot) return null;
  return candidate.slot ?? EMPTY_SLOT_SENTINEL;
}

function rankCandidateSlot(
  candidate: DefinitionCandidate<unknown>,
  prefs: DefinitionSlotPreferences,
): number {
  const key = slotKeyOf(candidate);
  if (key === EMPTY_SLOT_SENTINEL) return 100;

  if (candidate.inDiff) {
    if (prefs.rightSlot !== undefined && key === prefs.rightSlot) return 0;
    if (prefs.sourceSlot !== undefined && key === prefs.sourceSlot) return 1;
    if (prefs.leftSlot !== undefined && key === prefs.leftSlot) return 2;
    if (!candidate.isSnapshot) return 3;
    return 4;
  }

  if (prefs.sourceSlot !== undefined && key === prefs.sourceSlot) return 0;
  if (!candidate.isSnapshot) return 1;
  if (prefs.rightSlot !== undefined && key === prefs.rightSlot) return 2;
  if (prefs.leftSlot !== undefined && key === prefs.leftSlot) return 3;
  return 4;
}
