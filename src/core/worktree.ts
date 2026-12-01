import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { RepoInfo } from './types';
import { CancelledError, isCancelledError, throwIfAborted } from './types';
import { execGit, git, killChildProcess, revParse } from './git';
import { expandTemplate } from './paths';

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/** Parsed entry from `git worktree list --porcelain`. */
export interface WorktreeInfo {
  /** Absolute path to the worktree working directory. */
  path: string;
  /** Commit SHA at `HEAD`, or empty string for bare/unborn worktrees. */
  head: string;
  /** Short branch name (e.g. `main`), or `null` when detached or bare. */
  branch: string | null;
  /** Full branch ref (e.g. `refs/heads/main`), or `null`. */
  branchRef: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  /** `true` for the repository's primary worktree (first entry in `git worktree list`). */
  isMain: boolean;
}

/** Configured Git remote fetch URL. */
export interface RemoteInfo {
  name: string;
  url: string;
}

/** Pull request summary retrieved from the optional `gh` CLI. */
export interface PullRequestSummary {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  author?: string;
  isDraft?: boolean;
  url?: string;
}

/** Parsed PR reference typed or pasted by the user. */
export interface ParsedPullRequestInput {
  number: number;
  /** `owner/repo` extracted when the user pasted a full GitHub PR URL. */
  repoSlug?: string;
}

const PR_URL_PATTERN = /^https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/pull\/(\d{1,7})(?:[/?#].*)?$/i;
const PR_NUMBER_PATTERN = /^(?:#|pr[\s#-]*)?(\d{1,7})$/i;

/**
 * Parses a GitHub PR number or URL (`123`, `#123`, `PR-123`,
 * `https://github.com/owner/repo/pull/123/files`). Returns `null` for other
 * inputs.
 */
export function parsePullRequestInput(input: string): ParsedPullRequestInput | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const urlMatch = PR_URL_PATTERN.exec(trimmed);
  if (urlMatch) {
    const num = Number.parseInt(urlMatch[2], 10);
    if (Number.isFinite(num) && num > 0) {
      return { number: num, repoSlug: urlMatch[1] };
    }
    return null;
  }

  const numMatch = PR_NUMBER_PATTERN.exec(trimmed);
  if (numMatch) {
    const num = Number.parseInt(numMatch[1], 10);
    if (Number.isFinite(num) && num > 0) {
      return { number: num };
    }
  }
  return null;
}

/** Extracts `owner/repo` from common HTTPS or SSH Git remote URLs. */
export function parseRepoSlugFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // SSH SCP-like syntax: git@github.com:owner/repo.git
  const scpMatch = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) return scpMatch[1];

  // HTTPS / SSH URL: https://github.com/owner/repo.git or ssh://git@host/owner/repo.git
  const urlMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (urlMatch) return urlMatch[1];

  return null;
}

/** `true` when the remote URL host looks like GitHub or GitHub Enterprise. */
export function isGitHubRemoteUrl(remoteUrl: string): boolean {
  const trimmed = remoteUrl.trim().toLowerCase();
  if (!trimmed) return false;
  const scpHost = /^[^@\s]+@([^:\s]+):/.exec(trimmed)?.[1];
  if (scpHost) return scpHost.includes('github');
  const urlHost = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@\s]+@)?([^:/\s]+)/.exec(trimmed)?.[1];
  return urlHost ? urlHost.includes('github') : false;
}

/**
 * Selects the best Git remote for fetching a PR or remote ref.
 *
 * Priority: exact `preferredSlug` match → `origin` → `upstream` → first GitHub
 * remote → first remote.
 */
export function pickPreferredRemote(
  remotes: readonly RemoteInfo[],
  preferredSlug?: string,
): RemoteInfo | null {
  if (remotes.length === 0) return null;

  if (preferredSlug) {
    const target = preferredSlug.trim().toLowerCase();
    const bySlug = remotes.find((remote) => {
      const slug = parseRepoSlugFromRemoteUrl(remote.url);
      return slug !== null && slug.toLowerCase() === target;
    });
    if (bySlug) return bySlug;
  }

  const origin = remotes.find((remote) => remote.name === 'origin');
  if (origin) return origin;

  const upstream = remotes.find((remote) => remote.name === 'upstream');
  if (upstream) return upstream;

  const github = remotes.find((remote) => isGitHubRemoteUrl(remote.url));
  if (github) return github;

  return remotes[0];
}

/** Parses `git worktree list --porcelain` output into structured entries. */
export function parseWorktreeListPorcelain(stdout: string): WorktreeInfo[] {
  const blocks = stdout
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  const result: WorktreeInfo[] = [];

  for (const block of blocks) {
    let worktreePath = '';
    let head = '';
    let branchRef: string | null = null;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;

    for (const rawLine of block.split('\n')) {
      const line = rawLine.trimEnd();
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        branchRef = line.slice('branch '.length).trim();
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
      }
    }

    if (!worktreePath) continue;
    const branch = branchRef ? branchRef.replace(/^refs\/heads\//, '') : null;

    result.push({
      path: path.resolve(worktreePath),
      head,
      branch,
      branchRef,
      bare,
      detached,
      locked,
      prunable,
      isMain: result.length === 0,
    });
  }

  return result;
}

/** Produces a filesystem-safe, concise directory slug from a PR/branch label. */
export function sanitizeWorktreeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
    .replace(/[.-]+$/g, '');

  const base = cleaned || 'review';
  return WINDOWS_RESERVED_NAMES.has(base.toLowerCase()) ? `wt-${base}` : base;
}

/**
 * Resolves the parent folder where new review worktrees are created.
 *
 * An empty template defaults to `${repoParent}` (sibling folder next to the
 * repository). Relative templates resolve against the repository root.
 */
export function resolveReviewWorktreeRoot(repo: RepoInfo, template: string): string {
  const repoParent = path.dirname(repo.root);
  const trimmed = template.trim();
  if (!trimmed) return repoParent;

  const expanded = expandTemplate(trimmed, {
    repoParent,
    repoName: path.basename(repo.root),
    repoRoot: repo.root,
    slot: '',
  });
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(repo.root, expanded);
}

/** Computes the default worktree directory path `<baseDir>/<repoName>-review-<slug>`. */
export function defaultReviewWorktreePath(
  repo: RepoInfo,
  reviewWorktreeDir: string,
  slug: string,
): string {
  const root = resolveReviewWorktreeRoot(repo, reviewWorktreeDir);
  const repoName = path.basename(repo.root);
  return path.join(root, `${repoName}-review-${sanitizeWorktreeSlug(slug)}`);
}

// --- Git operations --------------------------------------------------------

/** Lists all worktrees (main + linked) of `repo`. */
export async function listWorktrees(repo: RepoInfo, gitPath?: string): Promise<WorktreeInfo[]> {
  const result = await execGit(['worktree', 'list', '--porcelain'], { cwd: repo.root, gitPath });
  if (result.exitCode !== 0) return [];
  return parseWorktreeListPorcelain(result.stdout);
}

/** `true` when `dir` has staged, unstaged, or untracked changes. */
export async function isWorktreeDirty(dir: string, gitPath?: string): Promise<boolean> {
  const result = await execGit(['status', '--porcelain'], { cwd: dir, gitPath });
  if (result.exitCode !== 0) return false;
  return result.stdout.trim().length > 0;
}

/** Lists configured remotes and their fetch URLs. */
export async function listRemotes(repo: RepoInfo, gitPath?: string): Promise<RemoteInfo[]> {
  const result = await execGit(['remote', '-v'], { cwd: repo.root, gitPath });
  if (result.exitCode !== 0) return [];

  const remotes: RemoteInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(rawLine.trim());
    if (!match) continue;
    const [, name, url] = match;
    if (seen.has(name)) continue;
    seen.add(name);
    remotes.push({ name, url });
  }
  return remotes;
}

/** Runs `git fetch --all --prune` to refresh remote-tracking branches. */
export async function fetchAllRemotes(
  repo: RepoInfo,
  gitPath?: string,
  signal?: AbortSignal,
): Promise<void> {
  await git(['fetch', '--all', '--prune'], { cwd: repo.root, gitPath, signal });
}

/**
 * Fetches GitHub pull request `#prNumber` via `git fetch <remote> pull/<num>/head`
 * and returns the fetched commit SHA.
 */
export async function fetchPullRequestHead(
  repo: RepoInfo,
  remote: string,
  prNumber: number,
  gitPath?: string,
  signal?: AbortSignal,
): Promise<string> {
  await git(['fetch', '--no-tags', remote, `pull/${prNumber}/head`], {
    cwd: repo.root,
    gitPath,
    signal,
  });
  const sha = await revParse(repo, 'FETCH_HEAD', gitPath, signal);
  if (!sha) {
    throw new Error(`Could not resolve FETCH_HEAD after fetching PR #${prNumber} from ${remote}`);
  }
  return sha;
}

/**
 * Ensures `refs/remotes/<remote>/<branchName>` is up to date (works even in
 * single-branch clones where `git fetch <remote> <branch>` only updates
 * `FETCH_HEAD`).
 */
export async function fetchRemoteBranch(
  repo: RepoInfo,
  remote: string,
  branchName: string,
  gitPath?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const cleanBranch = branchName.trim().replace(/^refs\/heads\//, '');
  if (!cleanBranch) return null;

  const refspec = `+refs/heads/${cleanBranch}:refs/remotes/${remote}/${cleanBranch}`;
  const result = await execGit(['fetch', '--no-tags', remote, refspec], {
    cwd: repo.root,
    gitPath,
    signal,
  });
  if (result.exitCode !== 0) return null;
  return await revParse(repo, `refs/remotes/${remote}/${cleanBranch}`, gitPath, signal);
}

/** Creates a new Git worktree at `targetDir` checked out at `commitOrRef`. */
export async function addReviewWorktree(
  repo: RepoInfo,
  targetDir: string,
  commitOrRef: string,
  opts: { detach?: boolean; gitPath?: string; signal?: AbortSignal } = {},
): Promise<void> {
  throwIfAborted(opts.signal);
  const resolved = path.resolve(targetDir);
  const existedBefore = await fsPathExists(resolved);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  throwIfAborted(opts.signal);

  const args = ['worktree', 'add'];
  if (opts.detach !== false) args.push('--detach');
  args.push(resolved, commitOrRef);
  try {
    await git(args, { cwd: repo.root, gitPath: opts.gitPath, signal: opts.signal });
  } catch (error) {
    if (isCancelledError(error) && !existedBefore) {
      // Best-effort cleanup of the partially created directory and bookkeeping
      // so the user can retry immediately without "directory already exists".
      try {
        await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Ignore cleanup errors.
      }
      try {
        await execGit(['worktree', 'prune'], { cwd: repo.root, gitPath: opts.gitPath });
      } catch {
        // Ignore cleanup errors.
      }
    }
    throw error;
  }
}

/** Moves an existing clean linked worktree to `commitOrRef` (detached HEAD). */
export async function updateReviewWorktree(
  worktreeDir: string,
  commitOrRef: string,
  gitPath?: string,
  signal?: AbortSignal,
): Promise<void> {
  await git(['checkout', '--detach', commitOrRef], {
    cwd: path.resolve(worktreeDir),
    gitPath,
    signal,
  });
}

/** Removes a linked worktree and prunes stale worktree bookkeeping. */
export async function removeReviewWorktree(
  repo: RepoInfo,
  targetDir: string,
  opts: { force?: boolean; gitPath?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const args = ['worktree', 'remove'];
  if (opts.force) args.push('--force');
  args.push(path.resolve(targetDir));
  await git(args, { cwd: repo.root, gitPath: opts.gitPath, signal: opts.signal });
  await execGit(['worktree', 'prune'], { cwd: repo.root, gitPath: opts.gitPath, signal: opts.signal });
}

/** Runs `git worktree prune` to clean up missing worktree records. */
export async function pruneWorktrees(
  repo: RepoInfo,
  gitPath?: string,
  signal?: AbortSignal,
): Promise<void> {
  await git(['worktree', 'prune'], { cwd: repo.root, gitPath, signal });
}

/** Checks out a local branch or detached commit inside `repo.root`. */
export async function checkoutLocal(
  repo: RepoInfo,
  target: { branchName?: string; commitOrRef: string },
  gitPath?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (target.branchName) {
    await git(['checkout', target.branchName], { cwd: repo.root, gitPath, signal });
  } else {
    await git(['checkout', '--detach', target.commitOrRef], { cwd: repo.root, gitPath, signal });
  }
}

// --- Optional `gh` CLI helpers ---------------------------------------------

/** Lists open GitHub PRs via `gh pr list` if `gh` is installed & authenticated; otherwise `null`. */
export async function listGitHubPullRequests(
  repo: RepoInfo,
  limit = 30,
  signal?: AbortSignal,
): Promise<PullRequestSummary[] | null> {
  const output = await runGh(
    [
      'pr',
      'list',
      '--state',
      'open',
      '--limit',
      String(limit),
      '--json',
      'number,title,headRefName,baseRefName,author,isDraft,url',
    ],
    repo.root,
    15000,
    signal,
  );
  if (output === null) return null;

  try {
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map(parsePullRequestJson)
      .filter((entry): entry is PullRequestSummary => entry !== null);
  } catch {
    return null;
  }
}

/** Fetches metadata (including exact `baseRefName`) for one GitHub PR via `gh pr view`. */
export async function viewGitHubPullRequest(
  repo: RepoInfo,
  prNumber: number,
  repoSlug?: string,
  signal?: AbortSignal,
): Promise<PullRequestSummary | null> {
  const args = [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'number,title,headRefName,baseRefName,author,isDraft,url',
  ];
  if (repoSlug) {
    args.push('--repo', repoSlug);
  }
  const output = await runGh(args, repo.root, 15000, signal);
  if (output === null) return null;

  try {
    return parsePullRequestJson(JSON.parse(output));
  } catch {
    return null;
  }
}

function parsePullRequestJson(raw: unknown): PullRequestSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const num = typeof item.number === 'number' ? item.number : Number.NaN;
  const title = typeof item.title === 'string' ? item.title : '';
  const headRefName = typeof item.headRefName === 'string' ? item.headRefName : '';
  const baseRefName = typeof item.baseRefName === 'string' ? item.baseRefName : '';
  if (!Number.isFinite(num) || num <= 0 || !baseRefName) return null;

  const authorObj = item.author as { login?: unknown } | undefined;
  const author = typeof authorObj?.login === 'string' ? authorObj.login : undefined;
  const isDraft = typeof item.isDraft === 'boolean' ? item.isDraft : undefined;
  const url = typeof item.url === 'string' ? item.url : undefined;

  return {
    number: num,
    title,
    headRefName,
    baseRefName,
    ...(author ? { author } : {}),
    ...(isDraft !== undefined ? { isDraft } : {}),
    ...(url ? { url } : {}),
  };
}

async function fsPathExists(candidate: string): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}

function runGh(
  args: string[],
  cwd: string,
  timeoutMs = 15000,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return Promise.reject(new CancelledError());

  return new Promise<string | null>((resolve, reject) => {
    let settled = false;
    let aborted = false;
    let abortFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (abortFallbackTimer) clearTimeout(abortFallbackTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      abortFallbackTimer = undefined;
      sigkillTimer = undefined;
      signal?.removeEventListener('abort', onAbort);
    };

    const child = execFile(
      'gh',
      args,
      {
        cwd,
        windowsHide: true,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout) => {
        if (settled) return;
        settled = true;
        cleanup();

        if (aborted || signal?.aborted) {
          reject(new CancelledError());
          return;
        }
        if (error || typeof stdout !== 'string') {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );

    const onAbort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      killChildProcess(child);

      if (process.platform !== 'win32') {
        sigkillTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }, 500);
        sigkillTimer.unref();
      }

      abortFallbackTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new CancelledError());
      }, 2000);
      abortFallbackTimer.unref();
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdin?.on('error', () => undefined);
    child.stdin?.end();
  });
}
