# Changelog

All notable changes to the ExDiff extension are documented here.

## 0.3.3

### Added

- **Dedicated Review Comments Panel (`exdiff.comments`) & Comments Panel Actions**:
  - Added a **Review Comments** (`审阅评论`) sidebar view in the ExDiff Activity Bar listing all persisted review comments grouped by file (with line spans, side indicators, and Markdown code-snippet tooltips).
  - Clicking a comment in **Review Comments** opens ExDiff's real-file diff editor positioned directly at the commented side (left or right) and line with the comment thread expanded (`exdiff.openCommentInDiff`), instead of opening a plain single file.
  - Right-clicking a file or comment item offers **ExDiff: Open File in Working Tree** (mapping snapshot lines to the working-tree source file), plus inline and context actions to delete individual comments (`exdiff.deleteReviewComment`) or clear all comments for a file (`exdiff.clearFileComments`).
  - Added one-click **Export Review Comments to Clipboard** and **Clear All Review Comments** buttons to both the **Review Comments** title bar and VS Code's built-in **Comments** panel (`workbench.panel.comments`) title bar, plus an **Open Comment in Diff** inline button on comment thread headers outside diff editors.
  - Added **ExDiff: Show Review Comments** (`exdiff.showComments`) to focus the panel from the Command Palette.

### Changed

- **Real Branch Checkout in Review Worktrees**:
  - Checking out a local branch into a review worktree now attaches the actual branch (`git worktree add <dir> <branch>` / `git checkout <branch>`) instead of always detaching HEAD, and checking out a remote branch (e.g. `origin/feat/foo`) automatically creates and attaches a local tracking branch (`--track -b`) or reuses an identical unused local branch.
  - Safely falls back to detached HEAD with an informative notification if the target branch is already checked out in another worktree or a local branch with the same name points to a different commit.
  - Records the actual checked-out branch name in `<gitdir>/exdiff-state.json`.

### Fixed

- **Review Worktrees Panel Indentation Alignment**:
  - Replaced `ThemeIcon('folder')` (which VS Code delegates to the File Icon Theme and renders blank in the default Seti theme, leaving an empty left indent) with the `root-folder` codicon so normal, dirty, current, and prunable worktree rows align uniformly.

## 0.3.2

### Added

- **Cancellable Long-Running Background Tasks**:
  - Every ExDiff progress notification now exposes a **Cancel** button (`cancellable: true`) wired to an end-to-end `AbortSignal` across snapshot preparation/materialization, multi-batch incremental snapshot updates (`updating N file(s)…` with live batch counts), snapshot restoration, snapshot deletion/pruning, PR/remote fetches (`git fetch` & `gh`), worktree creation/update/removal, local checkout, ref loading, index tree capture, and `git range-diff`.
  - Clicking **Cancel** immediately terminates the active `git` / `gh` subprocess tree (including Windows helper child processes via `taskkill /T /F`), unblocks queued snapshot waits on the slot lock, and dismisses cleanly without surfacing spurious error notifications.
  - **Safe Snapshot & Worktree Recovery**:
    - Cancelling a snapshot update mid-write invalidates its sidecar (`sha: ""`) so a partial directory is never mistaken for a complete revision or attached to the workspace, while remaining discoverable by **Delete Snapshots** and rebuilding cleanly on the next diff open.
    - Cancelling mid-incremental update never falls back to a full rebuild; cancelling a newly started `git worktree add` cleans up the partial folder and prunes bookkeeping automatically.
    - Dismissing the **Checkout PR / Branch for Review…** picker cancels any in-flight remote fetch or `gh pr list` query, and superseding **Changes** refreshes abort stale background Git queries.

## 0.3.1

### Changed

- Synchronized English and Simplified Chinese documentation (`README.md`, `README.zh-CN.md`) for all `0.3.0` commands, workflows, settings, and privacy/read-only notes.

## 0.3.0

### Added

- **One-Click PR / Branch Review Checkout & Worktree Management**:
  - **ExDiff: Checkout PR / Branch for Review…** (`exdiff.checkoutForReview`):
    fuzzy-filter local branches, remote branches, tags, and open GitHub PRs
    (loaded via `gh` when available), or type any PR number / GitHub PR URL
    directly, then check out into a new/existing Git worktree (with
    customizable directory/name and `exdiff.reviewWorktreeDir` setting) or in
    the current repository.
  - Automatically detects the PR's target base branch via `gh` (or prompts via
    a fuzzy ref picker when `gh` is unavailable) and records it in
    `<gitdir>/exdiff-state.json` — completely invisible to `git status` — so
    `exdiff.baseRef: "auto"` resolves the exact PR/branch diff with zero
    `.vscode/settings.json` edits.
  - Lets you choose whether to open the review worktree in a **New Window** or
    **Current Window**, and warns clearly if a pinned `exdiff.baseRef` setting
    overrides `auto`.
  - **Review Worktrees** sidebar view (`exdiff.worktrees`): dedicated Activity
    Bar panel with a prominent **Checkout PR / Branch for Review…** CTA button
    and live list of linked worktrees (branch/base ref/dirty indicators,
    one-click open in new/current window, inline remove with confirmation, and
    prune).
  - **ExDiff: Manage / Remove Review Worktrees…** (`exdiff.manageWorktrees`):
    quick-pick companion command to open, remove, or prune linked worktrees from
    the Command Palette.

- **Open File in Working Tree** (`exdiff.openInWorkingTree`): jump straight to
  the real working-tree file — mapping the cursor/selection to the corresponding
  line — from the **Changes** / **Amend Changes** inline button and context menu,
  diff editor title bar and context menu, snapshot editors, or rebase range-diff
  patches.
- **Go to Definition in Diff** (`exdiff.goToDefinitionInDiff`): resolves the
  definition of the symbol under the cursor and, when the target file belongs to
  the active **Changes** / **Amend Changes** comparison, opens it directly in
  that diff at the mapped line (deduplicating multi-root snapshot hits and
  falling back cleanly to normal Go to Definition for unchanged or external
  files).
- **GitHub-style Viewed review & optional folding** in **Changes** and **Amend
  Changes**:
  - Native per-file (and per-folder in tree layout) **Viewed** checkboxes that
    keep files in their original order by default and show live review progress
    (`x/y viewed`).
  - **Automatic invalidation on edit**: if a viewed file is modified later (by a
    working-tree edit, new commit, amend or rebase), its viewed mark
    automatically resets and flags the file as **Updated** while untouched files
    stay marked.
  - **Tree / List view toggle** (`exdiff.viewAsTree` / `exdiff.viewAsList`) and
    an adjacent title-bar **Fold Viewed / Keep Viewed in Place** toggle
    (`exdiff.foldViewed` / `exdiff.unfoldViewed`), so you can switch at any time
    between in-place checkboxes (default) and folding viewed files into a
    collapsible `Viewed (N)` group.
  - **In-editor review flow**: toggle Viewed right from the diff/snapshot title
    bar or context menu, plus **Mark File as Viewed and Open Next**
    (`exdiff.markViewedAndNext`), **Open Next Unviewed File**
    (`exdiff.openNextUnviewed`), **Mark All Files as Viewed**, and **Clear All
    Viewed Marks**.
- **Persistent File Highlights**:
  - Click the inline star (`☆` / `★`) button next to **Open File in Working
    Tree** on any changed file row (or in the diff/snapshot editor title bar) to
    highlight important or large diff files to revisit later.
  - Highlights persist across working-tree edits, commits, amends and rebases
    (automatically migrating across renames), auto-clean only when the file
    disappears from the diff, and can be cleared in one click via **ExDiff: Clear
    All Highlights**.
- **Code-Block Review Comments & One-Click Export**:
  - Add inline review comments on any line or multi-line code block via the
    editor gutter `+` button (supports dragging across lines) or right-click
    **ExDiff: Add Review Comment**.
  - **ExDiff: Export Review Comments to Clipboard** (`exdiff.exportCommentsToClipboard`,
    title-bar icon) copies all review comments directly to the clipboard, while
    **ExDiff: Export Review Comments** (`exdiff.exportComments`, `…` menu) opens
    an editable untitled Markdown editor with file paths, line ranges, fenced
    code snippets and comment text.
  - Supports editing/deleting individual comments, **Clear File Comments** (per
    file), and **Clear All Review Comments** (per repository).
- **Decluttered Context Menus**:
  - High-frequency actions (**Open File in Working Tree**, **Add Review Comment**,
    **Mark File as Viewed**) sit at the top of editor and sidebar context menus,
    while secondary actions fold cleanly into **ExDiff: More…**.
- **Read-only Snapshots & One-Click Restore**:
  - New `exdiff.readonlySnapshots` setting (enabled by default) automatically
    locks snapshot editors read-only in the current session to prevent
    accidental edits inside `.exdiff` while keeping working-tree diff sides
    editable.
  - **ExDiff: Restore Snapshot File** (`exdiff.restoreSnapshotFile`) reverts any
    accidentally edited snapshot file back to its clean Git revision in one
    click without touching the working tree.

## 0.2.7

### Added

- **Amend Changes** view in the ExDiff Activity Bar. It lists the files changed
  by the last `git commit --amend` (`HEAD@{1} ↔ HEAD`); clicking a file opens a
  real-file diff of the amend.
- **ExDiff: Show Amend Changes** command to focus the view.
- When the last HEAD update was not an amend, the view explains that instead of
  showing a stale comparison.

## 0.2.6

### Fixed

- When the branch creation point and the nearest branch fork differ, use the
  candidate closest to `HEAD`. After a rebase this selects the new base fork
  instead of the original creation commit.

## 0.2.5

### Fixed

- `auto` no longer assumes `main` or `master`. It reads the current branch's
  reflog creation entry (`branch: Created from …`) to find the real parent
  branch/commit, falls back to the nearest merge-base among local and remote
  branches, then `HEAD~1`. This handles branches forked from arbitrary branches
  (for example `team/feature-a`) and amended branches.

> 0.2.4 introduced fork-point comparison but used main/master heuristics.
> 0.2.5 replaces that heuristic.

## 0.2.4

### Added

- **Fork-point base comparison.** **ExDiff: Open Changes with Base** now compares
  from `git merge-base <baseRef> HEAD`, so it shows only the current branch's
  changes. Commits that landed on the base branch after divergence are excluded.
- `exdiff.baseRef` defaults to `auto`, which detects `origin/HEAD`,
  `upstream/HEAD`, `origin/main`, `origin/master`, `upstream/main`,
  `upstream/master`, `main`, `master`, then falls back to `HEAD~1`.
- **ExDiff: Set Base Ref…** now offers **Auto-detect base branch**.

### Changed

- Base labels include the resolved ref and fork commit, for example
  `origin/main@abc1234`.

> Upgrading from 0.2.3: if `exdiff.baseRef` is explicitly set to `HEAD~1`,
> change it to `auto` or to a base branch such as `origin/main`.

## 0.2.3 — First public release

### Added

- **Real-file diffs with full language support.** Every revision is materialized
  into `<repoRoot>/.exdiff/<snapshot>` with a temporary index and
  `git checkout-index`, then added to the workspace. Hover, Go to Definition,
  Find References, Find Implementations and diagnostics work on both sides of
  the diff.
- **Comparisons:** base, previous commit, previous amend, working tree, staged
  only (`HEAD ↔ index`), and any two refs.
- **Rebase review:** `git range-diff` commit pairs with per-pair patches,
  including conflict resolutions.
- **Changes view:** statuses, line counts, renames and automatic refresh.
- **Localization:** English and Simplified Chinese UI, following VS Code's
  display language.
- **Snapshot cleanup:** `exdiff.snapshotRetentionDays` (default 7) prunes stale
  ad-hoc snapshots at startup; **ExDiff: Prune Stale Snapshots** removes all
  expired snapshots.
- **Marketplace metadata:** icon, categories, keywords, gallery banner and
  bilingual documentation.

### Fixed

- Use the valid Marketplace category `SCM Providers` (`Source Control` is only its display name).
