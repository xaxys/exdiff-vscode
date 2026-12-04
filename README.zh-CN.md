# ExDiff

[English](README.md) | **简体中文**

[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=xaxys.ExDiff) · [GitHub 源码](https://github.com/xaxys/exdiff-vscode)

在 VS Code 的 diff 视图里保留完整的语言功能：两边的旧版本和新版本都是磁盘上的真实文件，hover、Go to Definition、Find References、Find Implementations 和诊断（lint）在**左右两侧**都能正常工作。

## 为什么需要 ExDiff

VS Code 自带的 Git diff 把旧版本作为虚拟文档（`git:` scheme）打开。它不在磁盘上，也不属于任何工作区，因此语言服务器会忽略它：

- 没有 hover，没有 `F12`，没有 Find References；
- 没有 lint 或类型诊断；
- 无法在旧版本代码里跳转。

ExDiff 把每个 revision 物化成仓库内的真实快照，并把快照目录加入工作区。diff 的两侧都成为普通的 `file://` 文档，语言服务器会把旧版本当作正常源码来索引。

```
自带 diff：  [ 虚拟 git: 文档 ]  →  没有语言服务器  →  [ 工作区文件 ]
ExDiff：     [ 真实快照文件    ]  →  语言服务器 ✅  →  [ 工作区文件 ]
```

查看 diff 全程只读，不会在后台修改你的工作区、index、ref 或 reflog；仅在你主动执行**「检出 PR / 分支开始审阅…」**或**审阅 Worktree 管理**命令时才会按需 fetch 或操作 worktree。

## 功能

- **两侧都有语言功能**：hover、Go to Definition（含 **在 Diff 中转到定义**）、Find References、Find Implementations（语言服务器支持时）和诊断。
- **一键审阅 PR / 分支与 Worktree 管理**：在独立侧边栏 **审阅 Worktree** 视图中模糊筛选 GitHub PR、远程分支或本地分支，一键将真实本地分支或远程跟踪分支检出到隔离 worktree 或当前仓库（分支被其他 worktree 占用或本地分支已分叉时安全回退到 detached HEAD），并通过 `<gitdir>/exdiff-state.json` 自动识别目标 base ref，完全不污染 `git status`。
- **完整代码审阅工具链**：仿 GitHub 的「已审阅」复选框（默认原位显示，可一键切换分组折叠，文件修改自动重置）、持久文件高亮标记、代码块行内审阅评论与独立的 **审阅评论** 侧边栏视图（点击直达 ExDiff diff 对应侧与行号，右键打开源文件，支持逐条/按文件删除与一键清空及干净的 Markdown 导出）、树形/列表视图切换，以及带行号映射的 **在工作区中打开此文件**。
- **快照只读保护与一键还原**：会话级自动将 `.exdiff` 快照编辑器设为只读，避免误改，并支持一键还原。
- **覆盖常见 Git 审阅场景**：分叉点 base 比较、`HEAD~1 ↔ HEAD`、上一次 `git commit --amend`、`git range-diff` rebase 复盘、仅已暂存 `HEAD ↔ index`，以及任意两个 ref 对比。
- **无遥测**：无后台网络请求与遥测收集。

## 环境要求

- VS Code **1.85** 或更新版本。
- Git 在 `PATH` 中（或通过 `exdiff.gitPath` 指定）。
- 可选：安装 GitHub CLI（`gh`）可在**检出 PR / 分支开始审阅…**中直接列出 Open PR 并自动识别 PR 目标分支。
- 支持 multi-root workspace 的语言服务器。TypeScript/JavaScript、Go、Python 开箱可用；Rust、C/C++ 等见「限制」。

## 安装

- **Marketplace**：从 Visual Studio Marketplace 安装 [ExDiff](https://marketplace.visualstudio.com/items?itemName=xaxys.ExDiff)。
- **VSIX**：`code --install-extension exdiff-0.3.3.vsix`

安装后重载窗口。

## 快速开始

1. 在 VS Code 中打开一个 Git 仓库。
2. 打开一个文件，右键选择 **ExDiff: Open Changes with Base**（也可以从命令面板执行）。
3. 在左侧（旧版本）使用 hover、`F12` 或 `Shift+F12`。

第一次使用时，VS Code 会询问是否把快照目录加入工作区。选择 **Add** —— 这是旧版本能获得语言功能的关键。选择会被记住。

## 命令

| 命令 | 作用 |
|---|---|
| **ExDiff: Open Changes with Base** | 当前文件 vs `exdiff.baseRef` 与 `HEAD` 的 **merge-base（分叉点）**。默认 `auto` 会找分支的创建点或最近的分支分叉。右侧由 `exdiff.rightSide` 决定：工作区或 `HEAD`。 |
| **ExDiff: Open Changes with Previous Amend** | `HEAD@{1}` vs 当前版本。适合刚执行完 `git commit --amend` 时使用。最后一次 reflog 不是 amend 时会先确认。 |
| **ExDiff: Open Changes with Previous Commit** | `HEAD~1` vs `HEAD`。只看最新一个 commit 改了什么，不受设置和未提交改动影响。 |
| **ExDiff: Open Changes with HEAD (uncommitted)** | `HEAD` vs 工作区，包含未暂存和未跟踪改动。 |
| **ExDiff: Open Changes with HEAD (staged only)** | `HEAD` vs index，只看已暂存改动。 |
| **ExDiff: Show Changed Files** | 聚焦当前仓库的 **Changes** 视图。 |
| **ExDiff: Show Review Comments** | 聚焦当前仓库的 **审阅评论（Review Comments）** 视图。 |
| **ExDiff: Show Amend Changes** | 聚焦当前仓库的 **Amend Changes** 视图。 |
| **ExDiff: Compare Two Refs…** | 选择任意两个分支、tag、commit 或 reflog 条目，列出改动文件。 |
| **ExDiff: Checkout PR / Branch for Review…** | 模糊筛选 GitHub PR（支持 PR 编号、链接或通过 `gh` 加载 Open PR 列表）、远程分支或本地分支，一键检出到独立的 Git worktree 或当前仓库——选择本地/远程分支时会真实附着分支或创建远程跟踪分支（若分支已被其他 worktree 占用或本地同名分支指向不同提交则安全回退为 detached HEAD 并提示），并将目标 base ref 记录在 `<gitdir>/exdiff-state.json` 中（不污染 `git status`）供 `auto` 自动识别。 |
| **ExDiff: Manage / Remove Review Worktrees…** | 列出当前仓库关联的 Git worktree，支持一键重新打开、安全移除或清理失效记录。 |
| **ExDiff: Show Rebase Changes** | 推断最近一次 rebase，显示 `git range-diff` 的 commit 对和逐对 patch。 |
| **ExDiff: Open Base Version of This File** | 把 base 版本作为普通编辑器打开，获得完整语言服务器能力。 |
| **ExDiff: Open File in Working Tree** | 从改动文件列表、**审阅评论**列表、diff 界面、快照文件或 rebase patch 直接打开原项目（工作区）中的对应文件，并自动映射到当前光标或评论对应的行。 |
| **ExDiff: Go to Definition in Diff** | 跳转到光标处符号的定义：若目标文件位于当前 **Changes** / **Amend Changes** 列表中，则直接在同一比较的 diff 界面打开并定位到对应行；否则回退到普通文件跳转。 |
| **ExDiff: Mark File as Viewed / Unviewed** | 标记或取消当前文件的「已审阅」状态（也可直接点击侧边栏复选框或 diff 标题栏按钮）。默认原位显示复选框不改变文件顺序，也可在标题栏一键切换为折叠到 `已审阅（N）` 分组；文件修改时自动重置标记。 |
| **ExDiff: Mark File as Viewed and Open Next** | 将当前文件标记为已审阅，并立即打开下一个未审阅文件的 diff。 |
| **ExDiff: Open Next Unviewed File** | 打开当前 Changes / Amend Changes 视图中的下一个未审阅文件。 |
| **ExDiff: Mark All Files as Viewed / Clear All Viewed Marks** | 一键全部标记为已审阅，或清除当前比较的全部已审阅标记。 |
| **ExDiff: Toggle Fold Viewed Files** | 在「自动折叠到已审阅分组」与「原位显示复选框」之间切换。 |
| **ExDiff: Highlight File / Remove Highlight** | 对重点或大改动文件添加高亮标记（`★`）便于回头复看；不随提交/修改消除，仅在文件离开 diff 时自动清理。 |
| **ExDiff: Clear All Highlights** | 一键清除当前比较中的全部高亮标记。 |
| **ExDiff: Add Review Comment** | 对选中的代码行或代码块添加行内审阅评论（也可直接点击行号栏 `+` 并拖拽多行）。 |
| **ExDiff: Open Comment in Diff** | 在 ExDiff diff 编辑器中打开对应评论所在侧和行号并展开该评论线程（**审阅评论**视图的默认点击操作，也在非 diff 编辑器的行内评论标题栏提供）。 |
| **ExDiff: Export Review Comments / Export to Clipboard** | 在临时 Markdown 编辑器中打开全部代码块评论以便编辑或复制（`…` 菜单中的「导出审阅评论」），或直接一键复制到剪贴板（**Changes**、**审阅评论**及 VS Code 内置**评论**面板标题栏图标）。 |
| **ExDiff: Clear File Comments / Clear All Review Comments** | 按单文件或整个仓库粒度一键清除审阅评论（在**审阅评论**面板与 VS Code 内置**评论**面板标题栏均可一键清空，**审阅评论**面板还支持单条删除与按文件删除）。 |
| **ExDiff: Restore Snapshot File** | 一键将 `.exdiff` 中误修改的快照文件还原为对应的干净 Git 版本，不触碰工作区。 |
| **ExDiff: Swap Sides** | 交换当前比较的左右两侧。 |
| **ExDiff: Set Base Ref…** | 选择 base 分支/ref（或 **Auto-detect**）并写入 `exdiff.baseRef`。 |
| **ExDiff: Refresh** | 重新读取 Changes、审阅评论、Amend Changes、Rebase Changes 和 Review Worktrees 视图。 |
| **ExDiff: Attach Snapshots** | 把已存在的快照目录加入工作区。 |
| **ExDiff: Detach Snapshots** | 从工作区移除快照目录，但不删除磁盘文件。用于消除 Find References 的重复结果。 |
| **ExDiff: Delete Snapshots** | 移除并删除该仓库的所有快照。 |
| **ExDiff: Prune Stale Snapshots** | 确认后删除超过 `exdiff.snapshotRetentionDays` 的快照。 |

### 命令入口

- **命令面板**：`Ctrl+Shift+P` 输入 `ExDiff`。
- **改动文件列表（Changes / Amend Changes）**：悬停点击行尾的星标高亮（`☆`/`★`）与「在工作区中打开此文件」按钮（或右键文件项）。
- **编辑器标题栏**：普通文件中可与 base 比较、打开 base 版本；diff 界面或快照文件中可一键打开工作区对应行、星标高亮（`☆`/`★`）与切换已审阅状态。
- **编辑器右键**：高频操作（**在工作区中打开此文件**、**在 Diff 中转到定义**、**添加代码评论**、**标记为已审阅**）置顶，次级操作收纳于 **ExDiff: 更多…**。
- **资源管理器右键**：文件上可「与 base 比较」。
- **审阅评论视图与内置评论面板**：在 **审阅评论** 视图中点击条目默认打开 ExDiff 的 diff 界面并定位到对应侧和行号，悬停可逐条删除或按文件清空，右键可 **在工作区中打开此文件**；视图标题栏及 VS Code 内置**评论**面板标题栏均提供一键导出与一键清空按钮。
- **Activity Bar**：ExDiff 图标打开 **Changes**、**审阅评论**、**Amend Changes**、**Rebase Changes** 和 **Review Worktrees** 视图。

## 视图

### Changes

列出从分叉点（`exdiff.baseRef` 与 `HEAD` 的 merge-base）以来所有改动文件，显示状态（新增、修改、删除、rename…）、增删行数和 rename 映射。点击文件打开两侧都是真实文件的 diff；支持在平铺列表与目录树之间一键切换，并通过复选框勾选单个文件或整个文件夹为**已审阅**（默认保持文件原位不折叠，可在标题栏一键切换为折叠到 `已审阅（N）` 分组）。当已审阅文件后续被修改（工作区保存、新提交、amend 或 rebase）时，会自动刷新并取消该文件的已审阅标记且标出**已修改**提示。保存文件、窗口重新获得焦点、配置变化和 Git ref/index 变化时自动刷新。

### 审阅评论（Review Comments）

按文件分组集中展示当前仓库所有持久化的代码块审阅评论（含行号范围、快照侧标记与悬停代码片段预览）。点击评论默认直接打开 ExDiff 真实文件 diff 界面并定位到对应侧与行号、自动展开评论线程；右键支持 **在工作区中打开此文件**（自动映射对应行号）、**删除评论** 与 **清除此文件评论**；标题栏提供一键导出剪贴板与一键清除全部评论按钮（同时也贡献到 VS Code 内置底部**评论**面板标题栏）。

### Amend Changes

列出最近一次 `git commit --amend` 改动的文件（`HEAD@{1} ↔ HEAD`）。点击文件打开该次 amend 的真实文件 diff。如果最近一次 HEAD 更新不是 amend，视图会直接说明，而不是显示过期的比较。

### Rebase Changes

rebase 之后列出 `git range-diff` 报告的 commit 对：

| 标记 | 含义 |
|---|---|
| `=` | 未改动 |
| `!` | 被改写（patch 会显示改了什么，包括冲突解决） |
| `<` | 只存在于旧范围 |
| `>` | 只存在于新范围 |

选择某一对查看 patch，或打开完整 range diff。

### 审阅 Worktree（Review Worktrees）

侧边栏独立视图，用于一键检出 GitHub PR / 分支并集中管理关联的 Git worktree。尚未创建审阅 worktree 时直接展示醒目的**「检出 PR / 分支开始审阅…」**主按钮；创建后实时列出所有关联 worktree 的分支/commit、已记录的 base ref、脏状态标记，支持一键新窗口/当前窗口打开与安全移除，标题栏同时提供一键检出按钮。检出本地或远程分支时会自动附着真实本地分支（或为远程分支创建本地跟踪分支），仅在目标分支已被其他 worktree 占用或本地同名分支指向不同提交时安全回退为 detached HEAD 并提示原因。目标 base ref 保存在 `<gitdir>/exdiff-state.json` 中（位于 `.git/` 内部，不污染 `git status`），默认 `exdiff.baseRef: "auto"` 即可自动精确识别 diff。

## 设置

| 设置 | 默认 | 说明 |
|---|---|---|
| `exdiff.baseRef` | `auto` | base 分支或 revision。`auto` 会优先读取 `<gitdir>/exdiff-state.json` 中记录的审阅 base 提示，其次读取当前分支的创建 reflog（`branch: Created from …`），没有时取本地/远程分支（含默认分支）中最近的 merge-base，最后回退 `HEAD~1`。diff 从它与 `HEAD` 的 merge-base（分叉点）开始。 |
| `exdiff.snapshotDir` | `${repoRoot}/.exdiff` | 快照存放位置。支持 `${repoRoot}`、`${repoParent}`、`${repoName}`、`${slot}`。默认在仓库内，并带自忽略 `.gitignore`，`git status` 保持干净。删除仓库会一并删除它。 |
| `exdiff.autoAttach` | `ask` | 是否自动把快照目录加入工作区：`ask` / `always` / `never`。 |
| `exdiff.rightSide` | `workingTree` | diff 右侧：工作区（含未提交改动）或 `HEAD` 快照。 |
| `exdiff.gitPath` | `git` | Git 可执行文件路径。 |
| `exdiff.maxFilesInTree` | `2000` | Changes 视图最多列出的文件数。 |
| `exdiff.snapshotRetentionDays` | `7` | 超过天数的快照会被清理。启动时只自动清理临时的 `ref-*` 快照；Prune 命令会清理所有过期快照。`0` 关闭自动清理。 |
| `exdiff.readonlySnapshots` | `true` | 自动在当前会话中将快照编辑器设为只读，避免误修改 `.exdiff` 中的快照代码。 |
| `exdiff.reviewWorktreeDir` | `""` | **ExDiff: 检出 PR / 分支开始审阅…** 创建新 Git worktree 时的默认根目录，支持 `${repoParent}`、`${repoName}`、`${repoRoot}`；留空时默认为主仓库同级目录 `${repoParent}`。 |

## 典型工作流

### 查看分支自分叉点以来的改动

`Open Changes with Base` 从 **分叉点**（`git merge-base <baseRef> HEAD`）开始比较，因此只显示你分支上的改动，不会混入分叉后 base 分支新增的 commit。

1. 运行 **ExDiff: Open Changes with Base**。
2. 左侧是分叉点的真实快照，右侧是你的工作文件。
3. 在任意一侧使用 hover、`F12`、Find References。

默认 `auto` 会读取当前分支的创建记录（`branch: Created from …`），没有时取本地/远程分支中最近的 merge-base，最后回退 `HEAD~1`。这适用于任意父分支（例如 `team/feature-a`），不局限于 `main` 或 `master`。也可以把 `exdiff.baseRef` 明确设为某个分支覆盖。

如果想忽略未提交改动，把 `exdiff.rightSide` 设为 `ref`。

### 精确查看最新 commit

运行 **ExDiff: Open Changes with Previous Commit**。它只比较 `HEAD~1` 和 `HEAD`，不受设置和未提交编辑影响。

### Amend 循环

1. `git commit --amend`。
2. 运行 **ExDiff: Open Changes with Previous Amend**。
3. 左侧是 amend 前的 commit（`HEAD@{1}`），右侧按 `exdiff.rightSide` 决定。

### Rebase 复盘

1. `git fetch upstream && git rebase upstream/master`。
2. 运行 **ExDiff: Show Rebase Changes**。
3. 打开某个 commit 对查看 patch 的变化。标记为 `!` 的 commit 被改写，通常是冲突解决导致的。

推断出的范围按仓库缓存在 `workspaceState`，重载窗口后仍可复盘。

### 只看已暂存改动

运行 **ExDiff: Open Changes with HEAD (staged only)**。index 通过 `git write-tree` 物化，未暂存改动不会出现。

### 比较任意 revision

运行 **ExDiff: Compare Two Refs…**，选择两个分支、tag、commit 或 reflog 条目。Changes 视图会切换到该比较。

### 一键检出 PR 或分支开始审阅

1. 打开 ExDiff 侧边栏的 **审阅 Worktree（Review Worktrees）** 视图，点击 **检出 PR / 分支开始审阅…**。
2. 输入筛选本地/远程分支、从列表选择 Open GitHub PR（安装 `gh` 时自动加载），或直接输入 PR 编号/链接（例如 `#123`）。
3. 选择 **检出到 Git Worktree**（独立目录、不打断当前开发）或 **在当前仓库直接 Checkout**，确认路径后选择在新窗口或当前窗口打开。
4. ExDiff 会把目标 base ref 记录在 `<gitdir>/exdiff-state.json` 中（`git status` 保持干净），默认 `exdiff.baseRef: "auto"` 即可直接展示精准的 PR diff。审阅结束后可在 **审阅 Worktree** 视图一键移除。

## 工作原理

- ExDiff 用临时 index 和 `git checkout-index` 把 revision 物化到 `<repoRoot>/.exdiff/<快照>`。快照里没有 `.git`，不会被识别成另一个仓库。
- 通过 `vscode.workspace.updateWorkspaceFolders()` 把快照目录加入工作区，语言服务器才会索引它。
- revision 变化时增量更新快照；revision 不变时直接复用。
- 所有长耗时后台任务（快照全量物化与分批增量更新、删除/清理快照、PR 与远程拉取、创建/更新/移除 worktree、读取 ref、运行 `git range-diff` 等）均支持在进度通知中点击**取消**：会立即终止底层 `git`/`gh` 子进程树并保持快照与 worktree 状态一致，方便随时重试。
- `.exdiff` 自带 `.gitignore`，所以快照、sidecar 和临时文件不会出现在 `git status` 中。
- **base 比较**使用 `exdiff.baseRef` 与 `HEAD` 的 merge-base（分叉点）；`auto` 会优先读取 `<gitdir>/exdiff-state.json` 的审阅提示，再从分支 reflog 的创建点或最近的分支分叉推导 base，不会把 base 分支后来新增的 commit 混进来。
- 查看 diff 不写你的工作区、index、ref 或 reflog（`git write-tree` 只会为 staged-only 比较写入一个不可达的 tree 对象）；仅在你主动执行**检出 PR / 分支开始审阅…**与 **审阅 Worktree** 管理命令时才会按需 fetch 或增删 worktree。

## 限制

1. **Find References 重复**：快照和真实仓库都包含代码，引用会出现两次。不 review 时执行 **Detach Snapshots**。
2. **Multi-root 语言服务器**：TypeScript/JavaScript、Go、Python 表现良好。Rust（`linkedProjects`）、C/C++（`compile_commands.json`）和部分 JVM/Kotlin 语言服务器需要额外配置，跨快照跳转不保证。
3. **磁盘与内存**：每个快照约等于 tracked 文件大小，挂载多个快照会有多套 LSP 索引。用 **Detach Snapshots** 或 **Delete Snapshots** 回收。
4. **首次物化较慢**：大仓库首次需要全量 checkout；之后是增量更新，revision 不变时直接复用。
5. **子模块**：不会物化，快照中对应位置是空目录。
6. **单文件夹工作区**：第一次加入快照目录时，VS Code 可能重启扩展宿主（单文件夹工作区变成 multi-root 时的既定行为）。diff 标签会恢复；如果命令被中断，重跑一次即可。保存成 multi-root `.code-workspace` 可以避免。
7. **diff 编辑器本身的限制**：peek、部分 rename 重构和部分 code action 仍不如普通编辑器。需要完整能力时使用 **Open Base Version of This File**。
8. **快照是 disposable 的**：手动修改不会被检测到。需要时删除快照重新生成。
9. **清理**：启动时自动清理超过 `exdiff.snapshotRetentionDays`（默认 7 天）的临时 `ref-*` 快照；**Prune Stale Snapshots** 可清理所有过期快照。**Detach** 只改工作区，**Delete** 才删除磁盘文件。
10. **快照位于仓库内**：扫描整个工作树的工具（部分 linter、测试运行器、构建脚本）也可能访问 `.exdiff`。必要时把 `.exdiff` 加入它们的忽略配置，或用 `exdiff.snapshotDir` 把快照放到仓库外。

## 故障排查

| 现象 | 处理 |
|---|---|
| 旧版本一侧没有 hover / `F12` / 诊断 | 快照目录不在工作区。运行 **ExDiff: Attach Snapshots**，或把 `exdiff.autoAttach` 设为 `always`。 |
| 「当前文件不在 Git 仓库中」 | 文件不在任何仓库中，或仓库是 bare。确认 `git rev-parse --show-toplevel` 可用；Git 不在 `PATH` 时设置 `exdiff.gitPath`。 |
| 「找不到 base ref」 | 仓库没有父提交，或 `exdiff.baseRef` 无效。用 **ExDiff: Set Base Ref…** 选择 `HEAD`、分支或 commit。 |
| 「还没有提交」 | 先创建第一个 commit，再执行命令。 |
| Find References 出现两次 | 正常现象：快照和真实仓库各一次。review 结束后执行 **ExDiff: Detach Snapshots**。 |
| 快照内容与 revision 不一致 | 快照被手动修改过。可运行 **ExDiff: Restore Snapshot File** 单文件还原，或运行 **ExDiff: Delete Snapshots** 后重新打开 diff。 |
| 「无法把快照目录加入工作区」 | 工作区文件只读、目录已存在，或工作区不受信任。手动添加目录，或让工作区可写。 |
| **ExDiff: Show Rebase Changes** 检测不到 | 需要 `ORIG_HEAD` 和 `rebase (start)` reflog 条目。后续操作可能覆盖了 `ORIG_HEAD`；此时用 **Compare Two Refs…** 手动比较两个范围。 |
| 快照占用磁盘过多 | 运行 **ExDiff: Delete Snapshots**，调小 `exdiff.snapshotRetentionDays`，或 detach 后手动删除 `<repoRoot>/.exdiff`。 |
| 大仓库第一次打开很慢 | 首次是全量物化，之后增量更新；可以用 `exdiff.snapshotDir` 指向更快的磁盘。 |

## 界面语言

ExDiff 提供英文和简体中文界面。它会跟随 VS Code 的显示语言；通过 **Configure Display Language** 切换并重启即可。其它语言回落到英文。

## 隐私

ExDiff 没有遥测、不发后台网络请求、不会上传代码。仅在你主动执行**检出 PR / 分支开始审阅…**时通过本地 `git`（或可选 `gh` CLI）拉取对应 PR / 分支。

## 许可证

MIT © 2026 xaxys。见 [LICENSE](LICENSE)。
