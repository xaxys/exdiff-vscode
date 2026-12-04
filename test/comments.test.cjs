'use strict';

/**
 * Headless tests for `out/core/comments.js`.
 *
 * Covers persistence sanitization, snippet capping, deterministic file/line
 * ordering, and Markdown export (including code blocks containing triple
 * backticks).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  formatCommentsMarkdown,
  groupCommentsByFile,
  inferCodeLanguage,
  normalizeSnippet,
  safeBacktickFence,
  sanitizeCommentList,
  sortComments,
  summarizeCommentBody,
} = require('../out/core/comments.js');

test('sanitizeCommentList filters invalid records, deduplicates IDs and clamps line ranges', () => {
  const sanitized = sanitizeCommentList([
    {
      id: 'c1',
      relPath: 'src/a.ts',
      side: 'head',
      startLine: 20,
      endLine: 12, // swapped -> normalized to 12..20
      codeSnippet: 'const x = 1;',
      body: '  check edge case  ',
      createdAt: 100,
    },
    { id: 'c1', relPath: 'src/a.ts', side: 'head', startLine: 1, endLine: 1, body: 'duplicate id' },
    { id: '', relPath: 'src/b.ts', body: 'missing id' },
    { id: 'c2', relPath: 'src/b.ts', body: '   ' },
    null,
    {
      id: 'c3',
      relPath: 'src/c.py',
      startLine: 0,
      codeSnippet: 'pass',
      body: 'add docstring',
      createdAt: Number.NaN,
    },
  ]);

  assert.equal(sanitized.length, 2);
  assert.deepEqual(sanitized[0], {
    id: 'c1',
    relPath: 'src/a.ts',
    side: 'head',
    startLine: 12,
    endLine: 20,
    codeSnippet: 'const x = 1;',
    body: 'check edge case',
    createdAt: 100,
  });
  assert.deepEqual(sanitized[1], {
    id: 'c3',
    relPath: 'src/c.py',
    side: 'worktree',
    startLine: 1,
    endLine: 1,
    codeSnippet: 'pass',
    body: 'add docstring',
    createdAt: 0,
  });
});

test('normalizeSnippet trims trailing newlines and caps huge selections', () => {
  assert.equal(normalizeSnippet('a\r\nb\r\n\r\n'), 'a\nb');

  const huge = Array.from({ length: 75 }, (_, i) => `line ${i + 1}`).join('\n');
  const capped = normalizeSnippet(huge).split('\n');
  assert.equal(capped.length, 61);
  assert.match(capped[60], /15 more lines omitted/);
});

test('sortComments and groupCommentsByFile order comments by file path then line number', () => {
  const comments = [
    { id: '1', relPath: 'src/z.ts', side: 'head', startLine: 5, endLine: 5, codeSnippet: '', body: 'z5', createdAt: 1 },
    { id: '2', relPath: 'src/a.ts', side: 'head', startLine: 30, endLine: 35, codeSnippet: '', body: 'a30', createdAt: 2 },
    { id: '3', relPath: 'src/a.ts', side: 'base', startLine: 10, endLine: 12, codeSnippet: '', body: 'a10', createdAt: 3 },
  ];

  assert.deepEqual(
    sortComments(comments).map((c) => c.id),
    ['3', '2', '1'],
  );

  const grouped = groupCommentsByFile(comments);
  assert.deepEqual(Array.from(grouped.keys()), ['src/a.ts', 'src/z.ts']);
  assert.deepEqual(
    grouped.get('src/a.ts').map((c) => c.id),
    ['3', '2'],
  );
});

test('inferCodeLanguage detects common extensions and special filenames', () => {
  assert.equal(inferCodeLanguage('src/ui/commands.ts'), 'ts');
  assert.equal(inferCodeLanguage('scripts/deploy.sh'), 'bash');
  assert.equal(inferCodeLanguage('docker/Dockerfile'), 'dockerfile');
  assert.equal(inferCodeLanguage('unknown.xyz'), '');
});

test('formatCommentsMarkdown builds clean Markdown without prompt framing and safely fences nested backticks', () => {
  assert.equal(formatCommentsMarkdown([]), '');

  const comments = [
    {
      id: '1',
      relPath: 'src/ui/commands.ts',
      side: 'head',
      startLine: 10,
      endLine: 12,
      codeSnippet: 'const a = 1;\nconst b = 2;',
      body: '这里需要检查 null 边界',
      createdAt: 1,
    },
    {
      id: '2',
      relPath: 'docs/guide.md',
      side: 'base',
      startLine: 4,
      endLine: 4,
      codeSnippet: '```js\nconsole.log(1);\n```',
      body: '旧文档这段例子删掉了，确认是否需要保留',
      createdAt: 2,
    },
  ];

  const output = formatCommentsMarkdown(comments);
  // Starts directly with the first entry — no prompt preamble.
  assert.ok(output.startsWith('### 1. `docs/guide.md` (L4) [base]\n'));
  assert.doesNotMatch(output, /请根据以下|Please address|意见|Comment:/);
  assert.match(output, /````markdown\n```js\nconsole\.log\(1\);\n```\n````\n\n旧文档这段例子删掉了，确认是否需要保留/);
  assert.match(
    output,
    /### 2\. `src\/ui\/commands\.ts` \(L10-L12\)\n```ts\nconst a = 1;\nconst b = 2;\n```\n\n这里需要检查 null 边界\n$/,
  );
});

test('summarizeCommentBody extracts first non-empty line, collapses spaces and truncates cleanly', () => {
  assert.equal(summarizeCommentBody('\n  \n  first   line \nsecond line'), 'first line');
  assert.equal(summarizeCommentBody('short comment', 40), 'short comment');
  const longText = 'a'.repeat(30);
  const summarized = summarizeCommentBody(longText, 10);
  assert.equal(summarized.length, 10);
  assert.ok(summarized.endsWith('…'));
  assert.equal(safeBacktickFence('plain code'), '```');
  assert.equal(safeBacktickFence('```ts\nx\n```'), '````');
});
