'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { deduplicateDefinitions } = require('../out/core/definition.js');

function candidate(overrides) {
  return {
    repoKey: '/repo',
    logicalPath: 'src/a.ts',
    slot: null,
    isSnapshot: false,
    line: 10,
    character: 4,
    inDiff: true,
    payload: 'default',
    ...overrides,
  };
}

test('deduplicateDefinitions collapses cross-snapshot duplicates and prefers rightSlot for diff files', () => {
  const results = deduplicateDefinitions(
    [
      candidate({ slot: 'base', isSnapshot: true, line: 8, payload: 'base' }),
      candidate({ slot: null, isSnapshot: false, line: 10, payload: 'worktree' }),
      candidate({ slot: 'head', isSnapshot: true, line: 10, payload: 'head' }),
    ],
    { rightSlot: 'head', sourceSlot: 'base', leftSlot: 'base' },
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].payload, 'head');
  assert.equal(results[0].line, 10);
});

test('deduplicateDefinitions falls back to sourceSlot, then leftSlot, then worktree for diff files', () => {
  const fromSource = deduplicateDefinitions(
    [
      candidate({ slot: 'amend', isSnapshot: true, line: 5, payload: 'amend' }),
      candidate({ slot: 'base', isSnapshot: true, line: 6, payload: 'base' }),
      candidate({ slot: null, isSnapshot: false, line: 7, payload: 'worktree' }),
    ],
    { rightSlot: 'head', sourceSlot: 'base', leftSlot: 'base' },
  );
  assert.equal(fromSource.length, 1);
  assert.equal(fromSource[0].payload, 'base');

  const fromWorktree = deduplicateDefinitions(
    [
      candidate({ slot: 'ref-old', isSnapshot: true, line: 5, payload: 'other-snap' }),
      candidate({ slot: null, isSnapshot: false, line: 7, payload: 'worktree' }),
    ],
    { rightSlot: 'head', sourceSlot: 'base', leftSlot: 'base' },
  );
  assert.equal(fromWorktree.length, 1);
  assert.equal(fromWorktree[0].payload, 'worktree');
});

test('deduplicateDefinitions prefers sourceSlot then worktree for non-diff files', () => {
  const matchSource = deduplicateDefinitions(
    [
      candidate({ inDiff: false, slot: null, isSnapshot: false, line: 20, payload: 'worktree' }),
      candidate({ inDiff: false, slot: 'base', isSnapshot: true, line: 20, payload: 'base' }),
    ],
    { rightSlot: 'head', sourceSlot: 'base', leftSlot: 'base' },
  );
  assert.equal(matchSource.length, 1);
  assert.equal(matchSource[0].payload, 'base');

  const preferWorktree = deduplicateDefinitions(
    [
      candidate({ inDiff: false, slot: 'head', isSnapshot: true, line: 20, payload: 'head' }),
      candidate({ inDiff: false, slot: null, isSnapshot: false, line: 20, payload: 'worktree' }),
    ],
    { rightSlot: 'head', sourceSlot: 'base', leftSlot: 'base' },
  );
  assert.equal(preferWorktree.length, 1);
  assert.equal(preferWorktree[0].payload, 'worktree');
});

test('deduplicateDefinitions never prefers an empty placeholder over a real file', () => {
  const results = deduplicateDefinitions(
    [
      candidate({ slot: null, isSnapshot: true, line: 0, payload: 'empty-placeholder' }),
      candidate({ slot: 'base', isSnapshot: true, line: 42, payload: 'base' }),
    ],
    { rightSlot: 'head', sourceSlot: 'base', leftSlot: 'base' },
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].payload, 'base');
});

test('deduplicateDefinitions preserves genuine multiple definitions in the winning slot', () => {
  const results = deduplicateDefinitions(
    [
      candidate({ slot: 'head', isSnapshot: true, line: 10, character: 2, payload: 'overload-1' }),
      candidate({ slot: 'head', isSnapshot: true, line: 25, character: 2, payload: 'overload-2' }),
      candidate({ slot: 'base', isSnapshot: true, line: 8, character: 2, payload: 'old-1' }),
      candidate({ slot: 'base', isSnapshot: true, line: 23, character: 2, payload: 'old-2' }),
      // Duplicate exact position in the same slot should collapse.
      candidate({ slot: 'head', isSnapshot: true, line: 10, character: 2, payload: 'overload-1-dup' }),
    ],
    { rightSlot: 'head', sourceSlot: 'head', leftSlot: 'base' },
  );

  assert.deepEqual(
    results.map((r) => r.payload),
    ['overload-1', 'overload-2'],
  );
});

test('deduplicateDefinitions sorts in-diff targets ahead of non-diff and external targets', () => {
  const results = deduplicateDefinitions(
    [
      candidate({
        repoKey: null,
        logicalPath: '/ext/types.d.ts',
        inDiff: false,
        line: 5,
        payload: 'external',
      }),
      candidate({
        repoKey: '/repo',
        logicalPath: 'src/header.h',
        inDiff: false,
        line: 12,
        payload: 'header',
      }),
      candidate({
        repoKey: '/repo',
        logicalPath: 'src/impl.cpp',
        slot: 'head',
        isSnapshot: true,
        inDiff: true,
        line: 88,
        payload: 'impl',
      }),
      candidate({
        repoKey: null,
        logicalPath: '/ext/types.d.ts',
        inDiff: false,
        line: 5,
        payload: 'external-dup',
      }),
    ],
    { rightSlot: 'head', sourceSlot: 'head', leftSlot: 'base' },
  );

  assert.deepEqual(
    results.map((r) => r.payload),
    ['impl', 'external', 'header'],
  );
});

test('deduplicateDefinitions returns empty array for empty input', () => {
  assert.deepEqual(deduplicateDefinitions([]), []);
});
