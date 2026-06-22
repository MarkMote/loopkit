/**
 * Git worktree management: one isolated worktree per loop.
 *
 * Loopkit's hard rule (SPEC §worktree): each loop runs in its own git worktree
 * so the working tree AND the git index are private to that loop. That isolation
 * is what makes `git add -- <paths>` safe here — in a shared checkout staging
 * pollutes a common index, but a dedicated worktree has its own.
 *
 * Two more inviolable rules enforced by this module:
 *  - commit ONLY the explicit paths passed in (`git add -- <paths>` +
 *    `git commit -m <msg> -- <paths>`), never `git add -A`/`.`;
 *  - NEVER `git push` — there is no push call anywhere in this file.
 *
 * Everything here is idempotent: ensureWorktree reattaches to an existing
 * worktree rather than recreating it, so it is safe to call again after a
 * pause/crash/restart (files are memory — SPEC §1.2).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface WorktreeHandle {
  path: string;
  branch: string;
  repoRoot: string;
}

/**
 * Run `git <args>`. `cwd` defaults to repoRoot. Returns stdout trimmed; on a
 * non-zero exit, throws an Error carrying git's stderr (execFileSync hides it
 * in a generic message otherwise).
 */
function git(repoRoot: string, args: string[], cwd?: string): string {
  try {
    const out = execFileSync("git", args, {
      cwd: cwd ?? repoRoot,
      encoding: "utf8",
    });
    return out.trim();
  } catch (err) {
    const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const stderr = e.stderr ? e.stderr.toString().trim() : "";
    const stdout = e.stdout ? e.stdout.toString().trim() : "";
    const detail = stderr || stdout || e.message || "unknown error";
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
}

/** Resolve the repository root containing `startDir`. */
export function findRepoRoot(startDir: string): string {
  // Use -C so we don't depend on the process cwd.
  return git(startDir, ["-C", startDir, "rev-parse", "--show-toplevel"]);
}

/** True if a local branch with this exact name exists. */
function branchExists(repoRoot: string, branch: string): boolean {
  try {
    git(repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse `git worktree list --porcelain` into the set of absolute worktree
 * paths. Each record starts with a `worktree <path>` line.
 */
function listWorktreePaths(repoRoot: string): Set<string> {
  const out = git(repoRoot, ["worktree", "list", "--porcelain"]);
  const paths = new Set<string>();
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      paths.add(path.resolve(line.slice("worktree ".length).trim()));
    }
  }
  return paths;
}

/**
 * Create (or reattach to) a deterministic worktree for `name`.
 *
 * - path:   opts.base ?? <repoRoot>/.loopkit/worktrees/<name>
 * - branch: opts.branch ?? "loopkit/<name>"
 *
 * If a worktree already lives at that path, return its handle untouched
 * (reattach). Otherwise create it: reuse the branch if it exists, else create
 * a new branch off the current HEAD. Idempotent across restarts.
 */
export async function ensureWorktree(
  repoRoot: string,
  name: string,
  opts?: { base?: string; branch?: string },
): Promise<WorktreeHandle> {
  const wtPath = path.resolve(
    opts?.base ?? path.join(repoRoot, ".loopkit", "worktrees", name),
  );
  const branch = opts?.branch ?? `loopkit/${name}`;
  const handle: WorktreeHandle = { path: wtPath, branch, repoRoot };

  // Reattach if a worktree is already registered at this path.
  if (listWorktreePaths(repoRoot).has(wtPath)) {
    return handle;
  }

  // Ensure the parent directory exists; `git worktree add` requires the
  // target itself to NOT exist, but its parent must.
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });

  if (branchExists(repoRoot, branch)) {
    git(repoRoot, ["worktree", "add", wtPath, branch]);
  } else {
    git(repoRoot, ["worktree", "add", "-b", branch, wtPath]);
  }

  return handle;
}

/**
 * Commit ONLY `paths` inside the worktree. Stages then commits with an explicit
 * pathspec (safe because the worktree index is private). Returns
 * { committed: false } when there is nothing to commit, otherwise
 * { committed: true }. Never pushes.
 */
export async function commitPaths(
  wt: WorktreeHandle,
  message: string,
  paths: string[],
): Promise<{ committed: boolean }> {
  // Stage exactly the requested paths.
  git(wt.repoRoot, ["add", "--", ...paths], wt.path);

  try {
    git(wt.repoRoot, ["commit", "-m", message, "--", ...paths], wt.path);
    return { committed: true };
  } catch (err) {
    // `git commit` exits non-zero when the working tree is clean for the given
    // pathspec. Treat that as a no-op rather than an error.
    const msg = (err as Error).message ?? "";
    if (/nothing to commit|no changes added|nothing added to commit/i.test(msg)) {
      return { committed: false };
    }
    throw err;
  }
}

/** True if the worktree has no uncommitted changes (tracked or untracked). */
export async function isClean(wt: WorktreeHandle): Promise<boolean> {
  const out = git(wt.repoRoot, ["status", "--porcelain"], wt.path);
  return out === "";
}

/**
 * Remove the worktree IFF it is clean. Returns true if removed, false if it
 * had pending changes (left in place for the caller to surface). Removal runs
 * from repoRoot so it works even after the worktree dir is gone.
 */
export async function cleanupIfUnchanged(wt: WorktreeHandle): Promise<boolean> {
  if (!(await isClean(wt))) return false;
  git(wt.repoRoot, ["worktree", "remove", wt.path]);
  return true;
}
