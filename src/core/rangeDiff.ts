import type { RangeDiffPair } from './types';

/**
 * Range-diff header line, e.g.
 *
 * ```
 * 1:  cee5f44 < -:  ------- my feature
 * -:  ------- > 1:  22a9e01 upstream change
 * 1:  9a104a9 ! 1:  882a3be feat: change b
 * ```
 */
const HEADER_PATTERN = /^(\d+|-):\s+([0-9a-f]{7,40}|-+)\s+([<>=!])\s+(\d+|-):\s+([0-9a-f]{7,40}|-+)\s+(.*)$/;

/**
 * Parses the pair headers of a `git range-diff` run.
 * Explanation lines before the first header are ignored.
 *
 * `index` is the 1-based position of the header in the output (it is *not* the
 * commit number shown in the header, which differs when commits are unpaired).
 */
export function parseRangeDiff(stdout: string): RangeDiffPair[] {
  const pairs: RangeDiffPair[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const match = HEADER_PATTERN.exec(line);
    if (!match) continue;

    pairs.push({
      index: pairs.length + 1,
      relation: match[3] as RangeDiffPair['relation'],
      oldIndex: match[1] === '-' ? null : Number.parseInt(match[1], 10),
      newIndex: match[4] === '-' ? null : Number.parseInt(match[4], 10),
      oldSha: normalizeSha(match[2]),
      newSha: normalizeSha(match[5]),
      subject: match[6].trim(),
    });
  }

  return pairs;
}

/**
 * Splits range-diff output into one chunk per pair: the header line plus the
 * indented patch that follows it. Text before the first header and the empty
 * tail after the last chunk are dropped.
 */
export function splitPairPatches(stdout: string): { header: string; patch: string }[] {
  const chunks: { header: string; patch: string }[] = [];
  let header: string | null = null;
  let patchLines: string[] = [];

  const flush = (): void => {
    if (header === null) return;
    chunks.push({ header, patch: patchLines.join('\n').replace(/\n+$/, '') });
  };

  for (const line of stdout.split(/\r?\n/)) {
    if (HEADER_PATTERN.test(line)) {
      flush();
      header = line;
      patchLines = [];
    } else if (header !== null) {
      patchLines.push(line);
    }
  }
  flush();

  return chunks;
}

/**
 * English source label for a range-diff relation character.
 *
 * Core cannot depend on `vscode`, so this returns the English string that the
 * UI layer feeds to `vscode.l10n.t()` for translation.
 */
export function relationshipLabel(relation: RangeDiffPair['relation']): string {
  switch (relation) {
    case '=':
      return 'unchanged';
    case '!':
      return 'rewritten';
    case '<':
      return 'only in old';
    case '>':
      return 'only in new';
    default:
      return 'unknown';
  }
}

/**
 * Non-removed code line and immediate context extracted from a `git range-diff`
 * patch, used to locate the line in the working-tree file when `range-diff`
 * omits inner hunk line numbers.
 */
export interface RangeDiffLineAnchor {
  lineText: string;
  before: string[];
  after: string[];
}

/** Target file (and optional 1-based line or line anchor) resolved from a `git range-diff --patch` document. */
export interface RangeDiffTarget {
  newPath: string;
  oldPath?: string;
  /** Approximate 1-based line in the new side when an inner hunk header was seen. */
  line?: number;
  /** Anchor line + surrounding context when the cursor is inside a file patch body. */
  anchor?: RangeDiffLineAnchor;
}

const OUTER_FILE_HEADER = /^\s+@@\s+(.+?)\s*$/;
const SECTION_FILE_HEADER = /^\s*[+-]?\s*##\s+(.+?)\s+##\s*$/;
const INNER_HUNK_HEADER = /^\s*[+-]?\s*@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;
const BARE_INNER_HUNK = /^\s*[+-]?\s*@@\s*$/;
const NO_NEWLINE_MARKER = /^\s*[+-]?\s*\\ No newline at end of file\s*$/;
/** Four-space range-diff indent + outer/inner diff markers that keep the line in the new side. */
const NEW_SIDE_PATCH_LINE = /^ {4}[ +][ +](.*)$/;

const ANCHOR_CONTEXT_LINES = 3;

type ParsedSection =
  | { kind: 'pseudo' }
  | { kind: 'file'; newPath: string; oldPath?: string };

/**
 * Resolves the file (and optional hunk start line or code-line anchor) under
 * `line0Based` inside a `git range-diff --patch` buffer.
 */
export function findRangeDiffFileAtLine(
  stdout: string,
  line0Based: number,
): RangeDiffTarget | null {
  const lines = stdout.split(/\r?\n/);
  if (lines.length === 0) return null;

  const clamped = Math.min(Math.max(0, Math.floor(line0Based)), lines.length - 1);
  let innerLine: number | undefined;

  for (let i = clamped; i >= 0; i -= 1) {
    const line = lines[i];
    if (i < clamped && HEADER_PATTERN.test(line)) break;

    if (innerLine === undefined) {
      const inner = INNER_HUNK_HEADER.exec(line);
      if (inner) {
        innerLine = Number.parseInt(inner[2], 10);
        continue;
      }
    }

    const section = parseSectionHeader(line);
    if (section) {
      if (section.kind === 'pseudo') return null;

      const target: RangeDiffTarget = {
        newPath: section.newPath,
        ...(section.oldPath ? { oldPath: section.oldPath } : {}),
        ...(innerLine !== undefined ? { line: innerLine } : {}),
      };

      if (innerLine === undefined && clamped > i) {
        const anchor = extractLineAnchor(lines, i, clamped);
        if (anchor) target.anchor = anchor;
      }
      return target;
    }
  }

  // If the cursor is on a pair header (or blank line before the first file section
  // of that pair), look forward to the first real file header inside the same pair.
  for (let i = clamped + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (HEADER_PATTERN.test(line)) break;
    const section = parseSectionHeader(line);
    if (section && section.kind === 'file') {
      return {
        newPath: section.newPath,
        ...(section.oldPath ? { oldPath: section.oldPath } : {}),
      };
    }
  }

  return null;
}

/**
 * Locates the 1-based line in `fileText` that best matches a `RangeDiffLineAnchor`.
 * Returns `null` when no confident match exists.
 */
export function findRangeDiffLineInText(
  fileText: string,
  anchor: RangeDiffLineAnchor,
): number | null {
  const fileLines = fileText.split(/\r?\n/);
  const matches: number[] = [];

  for (let i = 0; i < fileLines.length; i += 1) {
    if (fileLines[i] === anchor.lineText) matches.push(i);
  }
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0] + 1;

  let bestIndex = -1;
  let bestScore = 0;
  for (const candidate of matches) {
    let score = 0;
    for (let k = 0; k < anchor.before.length; k += 1) {
      const targetIdx = candidate - 1 - k;
      if (targetIdx >= 0 && fileLines[targetIdx] === anchor.before[k]) {
        score += 1;
      }
    }
    for (let k = 0; k < anchor.after.length; k += 1) {
      const targetIdx = candidate + 1 + k;
      if (targetIdx < fileLines.length && fileLines[targetIdx] === anchor.after[k]) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = candidate;
    }
  }

  return bestIndex >= 0 ? bestIndex + 1 : null;
}

function extractLineAnchor(
  lines: readonly string[],
  sectionStart: number,
  cursorIndex: number,
): RangeDiffLineAnchor | null {
  let sectionEnd = lines.length;
  for (let i = sectionStart + 1; i < lines.length; i += 1) {
    if (HEADER_PATTERN.test(lines[i]) || parseSectionHeader(lines[i]) !== null) {
      sectionEnd = i;
      break;
    }
  }

  const anchorIndex = findNearestNewSideLine(lines, sectionStart + 1, sectionEnd, cursorIndex);
  if (anchorIndex === -1) return null;

  const anchorText = extractNewSideText(lines[anchorIndex]);
  if (anchorText === null) return null;

  const before: string[] = [];
  for (let i = anchorIndex - 1; i > sectionStart && before.length < ANCHOR_CONTEXT_LINES; i -= 1) {
    const text = extractNewSideText(lines[i]);
    if (text !== null) before.push(text);
  }

  const after: string[] = [];
  for (let i = anchorIndex + 1; i < sectionEnd && after.length < ANCHOR_CONTEXT_LINES; i += 1) {
    const text = extractNewSideText(lines[i]);
    if (text !== null) after.push(text);
  }

  return { lineText: anchorText, before, after };
}

function findNearestNewSideLine(
  lines: readonly string[],
  start: number,
  end: number,
  cursor: number,
): number {
  const direct = extractNewSideText(lines[cursor]);
  if (direct !== null && direct.trim().length > 0) return cursor;

  const maxOffset = Math.max(cursor - start, end - 1 - cursor);
  for (let offset = 1; offset <= maxOffset; offset += 1) {
    const down = cursor + offset;
    if (down < end) {
      const text = extractNewSideText(lines[down]);
      if (text !== null && text.trim().length > 0) return down;
    }
    const up = cursor - offset;
    if (up >= start) {
      const text = extractNewSideText(lines[up]);
      if (text !== null && text.trim().length > 0) return up;
    }
  }
  return -1;
}

function extractNewSideText(line: string): string | null {
  if (BARE_INNER_HUNK.test(line) || INNER_HUNK_HEADER.test(line) || NO_NEWLINE_MARKER.test(line)) {
    return null;
  }
  if (parseSectionHeader(line) !== null) return null;
  const match = NEW_SIDE_PATCH_LINE.exec(line);
  return match ? match[1] : null;
}

function parseSectionHeader(line: string): ParsedSection | null {
  const sectionMatch = SECTION_FILE_HEADER.exec(line);
  if (sectionMatch) {
    return parseSectionSpec(sectionMatch[1], false);
  }

  if (INNER_HUNK_HEADER.test(line)) return null;
  const outerMatch = OUTER_FILE_HEADER.exec(line);
  if (outerMatch) {
    return parseSectionSpec(outerMatch[1], true);
  }

  return null;
}

function parseSectionSpec(rawSpec: string, stripFuncContext: boolean): ParsedSection | null {
  let spec = rawSpec.trim();
  if (stripFuncContext) {
    // Strip optional `: <funcname>` context suffix added by git range-diff on `@@` lines.
    const colonSpace = spec.indexOf(': ');
    if (colonSpace > 0) {
      spec = spec.slice(0, colonSpace).trim();
    }
  }
  if (isPseudoSection(spec)) return { kind: 'pseudo' };

  // Strip trailing status annotations such as `(new)`, `(deleted)`, `(mode change ...)`.
  spec = spec.replace(/\s+\((?:new|deleted|mode change [^)]*)\)\s*$/, '').trim();
  if (!spec) return null;
  if (isPseudoSection(spec)) return { kind: 'pseudo' };

  // Brace rename: `src/{old.ts => new.ts}` or `{old => new}/file.ts`.
  const braceRename = /^(.*?)\{([^{}]*?)\s*=>\s*([^{}]*?)\}(.*)$/.exec(spec);
  if (braceRename) {
    const prefix = braceRename[1];
    const oldMid = braceRename[2];
    const newMid = braceRename[3];
    const suffix = braceRename[4];
    const oldPath = normalizeRelPosix(`${prefix}${oldMid}${suffix}`);
    const newPath = normalizeRelPosix(`${prefix}${newMid}${suffix}`);
    if (newPath) return { kind: 'file', newPath, ...(oldPath ? { oldPath } : {}) };
  }

  // Plain rename: `old/path.ts => new/path.ts`.
  const arrowIndex = spec.indexOf(' => ');
  if (arrowIndex > 0) {
    const oldPath = normalizeRelPosix(spec.slice(0, arrowIndex));
    const newPath = normalizeRelPosix(spec.slice(arrowIndex + ' => '.length));
    if (newPath) return { kind: 'file', newPath, ...(oldPath ? { oldPath } : {}) };
  }

  const single = normalizeRelPosix(spec);
  return single ? { kind: 'file', newPath: single } : null;
}

function isPseudoSection(spec: string): boolean {
  return (
    spec === 'Metadata' ||
    spec === 'Commit message' ||
    spec === 'Notes' ||
    /^Notes\s*\([^)]*\)$/.test(spec)
  );
}

function normalizeRelPosix(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function normalizeSha(value: string): string | null {
  return /^-+$/.test(value) ? null : value;
}
