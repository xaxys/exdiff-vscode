import * as path from 'node:path';

/** Maximum number of source lines captured into a single exported snippet. */
const MAX_SNIPPET_LINES = 60;

/** Persisted code-block review comment anchored to a repository file & line range. */
export interface ReviewCommentRecord {
  id: string;
  /** Repository-relative posix path (always normalized to the real project path). */
  relPath: string;
  /** Which side the comment was created on (e.g. `base`, `head`, `amend`, `worktree`). */
  side: string;
  /** 1-based inclusive start line. */
  startLine: number;
  /** 1-based inclusive end line. */
  endLine: number;
  /** Source lines of the commented code block captured when the comment was saved. */
  codeSnippet: string;
  /** The reviewer's comment text. */
  body: string;
  createdAt: number;
  updatedAt?: number;
}

const EXTENSION_LANGUAGE: Record<string, string> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.sql': 'sql',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.dockerfile': 'dockerfile',
};

/** Validates and normalizes persisted review comments read from `workspaceState`. */
export function sanitizeCommentList(value: unknown): ReviewCommentRecord[] {
  if (!Array.isArray(value)) return [];
  const result: ReviewCommentRecord[] = [];
  const seen = new Set<string>();

  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const relPath = typeof item.relPath === 'string' ? item.relPath.trim() : '';
    const body = typeof item.body === 'string' ? item.body.trim() : '';
    if (!id || !relPath || !body || seen.has(id)) continue;

    const side =
      typeof item.side === 'string' && item.side.trim().length > 0 ? item.side.trim() : 'worktree';
    const rawStart = typeof item.startLine === 'number' && Number.isFinite(item.startLine) ? Math.floor(item.startLine) : 1;
    const rawEnd = typeof item.endLine === 'number' && Number.isFinite(item.endLine) ? Math.floor(item.endLine) : rawStart;
    const startLine = Math.max(1, Math.min(rawStart, rawEnd));
    const endLine = Math.max(startLine, rawStart, rawEnd);
    const codeSnippet = typeof item.codeSnippet === 'string' ? item.codeSnippet : '';
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0;
    const updatedAt =
      typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
        ? item.updatedAt
        : undefined;

    seen.add(id);
    result.push({
      id,
      relPath,
      side,
      startLine,
      endLine,
      codeSnippet,
      body,
      createdAt,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  }

  return result;
}

/** Caps a captured code block to a reasonable line count for Markdown export. */
export function normalizeSnippet(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const lines = normalized.split('\n');
  if (lines.length <= MAX_SNIPPET_LINES) return normalized;
  return [...lines.slice(0, MAX_SNIPPET_LINES), `... (${lines.length - MAX_SNIPPET_LINES} more lines omitted)`].join('\n');
}

/** Sorts comments deterministically by file path, start line, end line, and creation time. */
export function sortComments(comments: readonly ReviewCommentRecord[]): ReviewCommentRecord[] {
  return [...comments].sort((a, b) => {
    const pathCmp = a.relPath.localeCompare(b.relPath);
    if (pathCmp !== 0) return pathCmp;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    if (a.endLine !== b.endLine) return a.endLine - b.endLine;
    return a.createdAt - b.createdAt;
  });
}

/** Groups comments by `relPath` with each file's list sorted by line order. */
export function groupCommentsByFile(
  comments: readonly ReviewCommentRecord[],
): Map<string, ReviewCommentRecord[]> {
  const grouped = new Map<string, ReviewCommentRecord[]>();
  for (const comment of sortComments(comments)) {
    const list = grouped.get(comment.relPath);
    if (list) {
      list.push(comment);
    } else {
      grouped.set(comment.relPath, [comment]);
    }
  }
  return grouped;
}

/** Infers a Markdown code-fence language identifier from a repository-relative path. */
export function inferCodeLanguage(relPath: string): string {
  const base = path.posix.basename(relPath).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const ext = path.posix.extname(base);
  return EXTENSION_LANGUAGE[ext] ?? '';
}

/** Summarizes a possibly multi-line comment body into a single concise tree label. */
export function summarizeCommentBody(body: string, maxLength = 120): string {
  const lines = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstLine = (lines[0] ?? '').replace(/\s+/g, ' ');
  if (firstLine.length <= maxLength) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/**
 * Formats all review comments into clean Markdown sections with file paths,
 * line ranges, fenced code snippets, and comment text.
 */
export function formatCommentsMarkdown(comments: readonly ReviewCommentRecord[]): string {
  const sorted = sortComments(comments);
  if (sorted.length === 0) return '';

  const sections: string[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const comment = sorted[i];
    const lineSpan =
      comment.startLine === comment.endLine
        ? `L${comment.startLine}`
        : `L${comment.startLine}-L${comment.endLine}`;
    const sideBadge = formatSideBadge(comment.side);

    const block: string[] = [];
    block.push(`### ${i + 1}. \`${comment.relPath}\` (${lineSpan})${sideBadge}`);

    if (comment.codeSnippet.trim().length > 0) {
      const lang = inferCodeLanguage(comment.relPath);
      const fence = safeBacktickFence(comment.codeSnippet);
      block.push(`${fence}${lang}`);
      block.push(comment.codeSnippet);
      block.push(fence);
    }

    block.push('');
    block.push(comment.body.replace(/\r\n/g, '\n'));
    sections.push(block.join('\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

function formatSideBadge(side: string): string {
  // Current-side comments (`head`, `worktree`) are the default focus;
  // label older/alternative snapshot sides explicitly for context.
  if (!side || side === 'head' || side === 'worktree') return '';
  return ` [${side}]`;
}

/** Returns a backtick fence longer than any run of backticks inside `snippet`. */
export function safeBacktickFence(snippet: string): string {
  let maxRun = 2;
  const matches = snippet.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  return '`'.repeat(maxRun + 1);
}
