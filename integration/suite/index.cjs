'use strict';

/**
 * Runs inside a real VS Code extension host.
 *
 * Verifies that the extension activates, that every contributed command is
 * registered, and that the diff/editor commands really open diffs whose two
 * sides are on-disk files (the whole point of ExDiff).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const COMMANDS = [
  'exdiff.openFileWithBase',
  'exdiff.openFileWithAmendPrev',
  'exdiff.openFileWithPreviousCommit',
  'exdiff.openFileWorkingTree',
  'exdiff.openFileStaged',
  'exdiff.showChanges',
  'exdiff.showAmendChanges',
  'exdiff.showComments',
  'exdiff.compareRefs',
  'exdiff.checkoutForReview',
  'exdiff.manageWorktrees',
  'exdiff.openWorktreeNewWindow',
  'exdiff.openWorktreeCurrentWindow',
  'exdiff.removeWorktreeItem',
  'exdiff.showRebaseChanges',
  'exdiff.openBaseSide',
  'exdiff.openInWorkingTree',
  'exdiff.goToDefinitionInDiff',
  'exdiff.openChangedFile',
  'exdiff.markFileViewed',
  'exdiff.markFileUnviewed',
  'exdiff.markViewedAndNext',
  'exdiff.openNextUnviewed',
  'exdiff.markFolderViewed',
  'exdiff.unmarkFolderViewed',
  'exdiff.markAllViewed',
  'exdiff.clearViewedMarks',
  'exdiff.highlightFile',
  'exdiff.unhighlightFile',
  'exdiff.clearHighlights',
  'exdiff.addReviewComment',
  'exdiff.submitReviewComment',
  'exdiff.editReviewComment',
  'exdiff.saveReviewComment',
  'exdiff.cancelEditReviewComment',
  'exdiff.deleteReviewComment',
  'exdiff.deleteReviewThread',
  'exdiff.openCommentInDiff',
  'exdiff.clearFileComments',
  'exdiff.clearAllComments',
  'exdiff.exportComments',
  'exdiff.exportCommentsToClipboard',
  'exdiff.restoreSnapshotFile',
  'exdiff.foldViewed',
  'exdiff.unfoldViewed',
  'exdiff.toggleFoldViewed',
  'exdiff.viewAsTree',
  'exdiff.viewAsList',
  'exdiff.swapSides',
  'exdiff.pickBaseRef',
  'exdiff.refresh',
  'exdiff.attachSnapshots',
  'exdiff.detachSnapshots',
  'exdiff.cleanSnapshots',
  'exdiff.pruneSnapshots',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function allTabs() {
  return vscode.window.tabGroups.all.flatMap((group) => group.tabs);
}

function isTextDiff(tab) {
  return (
    typeof vscode.TabInputTextDiff === 'function' &&
    tab.input instanceof vscode.TabInputTextDiff
  );
}

async function execute(id) {
  const timeout = new Promise((_, reject) =>
    setTimeout(
      () => reject(new Error(`${id} did not finish within 60s (a notification may be blocking)`)),
      60000,
    ),
  );
  await Promise.race([Promise.resolve(vscode.commands.executeCommand(id)), timeout]);
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension('xaxys.exdiff');
  assert.ok(extension, 'xaxys.exdiff extension was not discovered');
  await extension.activate();

  const commands = await vscode.commands.getCommands(true);
  for (const id of COMMANDS) {
    assert.ok(commands.includes(id), `${id} is not registered`);
  }

  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'the test workspace folder is missing');
  const repo = folder.uri.fsPath;

  await vscode.workspace
    .getConfiguration('exdiff')
    .update('autoAttach', 'always', vscode.ConfigurationTarget.Workspace);

  const file = path.join(repo, 'a.txt');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));

  await execute('exdiff.openFileWithBase');

  const firstDiff = await waitFor('the base diff editor', () =>
    allTabs().find(
      (tab) =>
        isTextDiff(tab) &&
        tab.input.original.fsPath.includes(`${path.sep}.exdiff${path.sep}`) &&
        tab.input.original.fsPath.endsWith('a.txt'),
    ),
  );
  assert.equal(path.resolve(firstDiff.input.modified.fsPath), path.resolve(file));
  assert.match(firstDiff.label, /HEAD~1/, `unexpected diff title: ${firstDiff.label}`);

  const snapshotFolder = await waitFor('the base snapshot workspace folder', () =>
    (vscode.workspace.workspaceFolders ?? []).find((item) => item.name.endsWith('[base]')),
  );
  assert.equal(path.basename(snapshotFolder.uri.fsPath), 'base');
  assert.equal(
    path.dirname(snapshotFolder.uri.fsPath),
    path.join(repo, '.exdiff'),
    'the snapshot must live inside the repository',
  );
  assert.equal(
    fs.existsSync(path.join(path.dirname(repo), '.exdiff')),
    false,
    'snapshots must not be created next to the repository',
  );

  // Staged-only comparison: left = HEAD snapshot, right = index snapshot.
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
  await execute('exdiff.openFileStaged');
  const stagedDiff = await waitFor('the staged diff editor', () =>
    allTabs().find((tab) => isTextDiff(tab) && /Index/.test(tab.label)),
  );
  assert.match(stagedDiff.input.original.fsPath, /[\\/]head[\\/]a\.txt$/);
  assert.match(stagedDiff.input.modified.fsPath, /[\\/]index[\\/]a\.txt$/);
  const indexed = await vscode.workspace.openTextDocument(stagedDiff.input.modified);
  assert.match(indexed.getText(), /three/, 'the index side must contain the staged content');

  // HEAD~1 ↔ HEAD: both sides are committed snapshots and the staged edit must
  // not leak into the diff.
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
  await execute('exdiff.openFileWithPreviousCommit');
  const commitDiff = await waitFor('the previous-commit diff editor', () =>
    allTabs().find((tab) => isTextDiff(tab) && tab.label.includes('HEAD~1')),
  );
  assert.match(commitDiff.input.original.fsPath, /[\\/]prev[\\/]a\.txt$/);
  assert.match(commitDiff.input.modified.fsPath, /[\\/]head[\\/]a\.txt$/);
  const committed = await vscode.workspace.openTextDocument(commitDiff.input.modified);
  assert.doesNotMatch(committed.getText(), /three/, 'the HEAD side must not include staged changes');

  // Uncommitted comparison and the base side as a normal editor.
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
  await execute('exdiff.openFileWorkingTree');
  await execute('exdiff.openBaseSide');

  const baseSide = await waitFor('the base version editor', () =>
    vscode.window.visibleTextEditors.find((editor) =>
      editor.document.uri.fsPath.includes(`${path.sep}base${path.sep}`),
    ),
  );
  assert.ok(baseSide.document.uri.fsPath.endsWith('a.txt'));

  // Jumping from a snapshot editor back to the real working-tree file.
  await execute('exdiff.openInWorkingTree');
  await waitFor(
    'the working-tree editor opened from the base snapshot',
    () =>
      vscode.window.activeTextEditor &&
      path.resolve(vscode.window.activeTextEditor.document.uri.fsPath) === path.resolve(file),
  );

  // Jumping from a snapshot-vs-snapshot diff editor back to the real working-tree file.
  await execute('exdiff.openFileStaged');
  await waitFor(
    'the staged diff tab to be active',
    () =>
      isTextDiff(vscode.window.tabGroups.activeTabGroup.activeTab) &&
      /Index/.test(vscode.window.tabGroups.activeTabGroup.activeTab.label),
  );
  await execute('exdiff.openInWorkingTree');
  await waitFor(
    'the working-tree editor opened from the staged diff editor',
    () =>
      !isTextDiff(vscode.window.tabGroups.activeTabGroup.activeTab) &&
      vscode.window.activeTextEditor &&
      path.resolve(vscode.window.activeTextEditor.document.uri.fsPath) === path.resolve(file),
  );

  // The Changes view must refresh and support review mark/fold/layout commands without throwing.
  await execute('exdiff.showChanges');
  await execute('exdiff.refresh');
  await execute('exdiff.viewAsTree');
  await execute('exdiff.viewAsList');
  await execute('exdiff.unfoldViewed');
  await execute('exdiff.foldViewed');
  await execute('exdiff.markFileViewed');
  await execute('exdiff.toggleFoldViewed');
  await execute('exdiff.toggleFoldViewed');
  await execute('exdiff.markFileUnviewed');
  await execute('exdiff.openNextUnviewed');
  await waitFor(
    'the diff editor opened by openNextUnviewed',
    () =>
      isTextDiff(vscode.window.tabGroups.activeTabGroup.activeTab) &&
      vscode.window.tabGroups.activeTabGroup.activeTab.input.modified.fsPath.endsWith('a.txt'),
  );
  await execute('exdiff.markAllViewed');
  await execute('exdiff.clearViewedMarks');
  await execute('exdiff.highlightFile');
  await execute('exdiff.unhighlightFile');
  await execute('exdiff.highlightFile');
  await execute('exdiff.clearHighlights');
  await execute('exdiff.exportComments');
  await execute('exdiff.exportCommentsToClipboard');
  await execute('exdiff.clearAllComments');

  // Go to Definition in Diff: target in Changes opens the Changes diff (deduplicating
  // multi-slot hits) and lands on the mapped line; target outside Changes falls back
  // to opening the definition directly.
  const fileB = path.join(repo, 'b.txt');
  let mockTargets = [];
  const defProvider = vscode.languages.registerDefinitionProvider(
    { scheme: 'file' },
    {
      provideDefinition() {
        return mockTargets;
      },
    },
  );
  try {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(fileB)));
    mockTargets = [
      new vscode.Location(vscode.Uri.file(file), new vscode.Position(1, 0)),
      new vscode.Location(vscode.Uri.file(path.join(repo, '.exdiff', 'base', 'a.txt')), new vscode.Position(0, 0)),
    ];
    await execute('exdiff.goToDefinitionInDiff');
    await waitFor(
      'the Changes diff editor opened by goToDefinitionInDiff',
      () =>
        isTextDiff(vscode.window.tabGroups.activeTabGroup.activeTab) &&
        /[\\/]base[\\/]a\.txt$/.test(vscode.window.tabGroups.activeTabGroup.activeTab.input.original.fsPath) &&
        /[\\/]head[\\/]a\.txt$/.test(vscode.window.tabGroups.activeTabGroup.activeTab.input.modified.fsPath),
    );
    const diffModifiedEditor = vscode.window.visibleTextEditors.find((ed) =>
      /[\\/]head[\\/]a\.txt$/.test(ed.document.uri.fsPath),
    );
    assert.ok(diffModifiedEditor, 'modified pane editor must be visible');
    assert.equal(diffModifiedEditor.selection.active.line, 1);

    mockTargets = [new vscode.Location(vscode.Uri.file(fileB), new vscode.Position(0, 0))];
    await execute('exdiff.goToDefinitionInDiff');
    await waitFor(
      'the fallback editor opened by goToDefinitionInDiff for a non-diff file',
      () =>
        !isTextDiff(vscode.window.tabGroups.activeTabGroup.activeTab) &&
        vscode.window.activeTextEditor &&
        path.resolve(vscode.window.activeTextEditor.document.uri.fsPath) === path.resolve(fileB),
    );
  } finally {
    defProvider.dispose();
  }

  // Restore a tampered snapshot file cleanly without modifying the working tree.
  const baseSnapshotFile = path.join(repo, '.exdiff', 'base', 'a.txt');
  const beforeSnapshot = fs.readFileSync(baseSnapshotFile, 'utf8');
  const beforeWorktree = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(baseSnapshotFile, 'tampered-in-test\n', 'utf8');
  await vscode.window.showTextDocument(
    await vscode.workspace.openTextDocument(vscode.Uri.file(baseSnapshotFile)),
  );
  await execute('exdiff.restoreSnapshotFile');
  assert.equal(fs.readFileSync(baseSnapshotFile, 'utf8'), beforeSnapshot);
  assert.equal(fs.readFileSync(file, 'utf8'), beforeWorktree);

  // Detach every snapshot folder, then re-attach them from disk.
  const folderNames = () => (vscode.workspace.workspaceFolders ?? []).map((item) => item.name).join(', ');
  console.log(`[ExDiff IT] folders before detach: ${folderNames()}`);
  await execute('exdiff.detachSnapshots');
  console.log(`[ExDiff IT] folders after detach: ${folderNames()}`);
  await waitFor(
    'all snapshot folders to be detached',
    () =>
      (vscode.workspace.workspaceFolders ?? []).every(
        (item) => !/\[(base|head|index|amend)\]$/.test(item.name),
      ),
  );

  await execute('exdiff.attachSnapshots');
  await waitFor(
    'the base snapshot folder to be re-attached',
    () => (vscode.workspace.workspaceFolders ?? []).some((item) => item.name.endsWith('[base]')),
  );
};
