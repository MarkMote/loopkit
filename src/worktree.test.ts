import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import {
  findRepoRoot,
  ensureWorktree,
  commitPaths,
  isClean,
  cleanupIfUnchanged,
} from "./worktree.js";

/** Is a usable `git` binary on PATH? Skip the whole suite gracefully if not. */
function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

const HAS_GIT = gitAvailable();

/** Build a throwaway git repo in a temp dir with one initial commit. */
function makeRepo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "loopkit-wt-")));
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });

  run(["init", "-q"]);
  // Avoid depending on the machine's global git identity.
  run(["config", "user.email", "test@loopkit.local"]);
  run(["config", "user.name", "Loopkit Test"]);
  run(["config", "commit.gpgsign", "false"]);

  fs.writeFileSync(path.join(root, "README.md"), "initial\n", "utf8");
  run(["add", "--", "README.md"]);
  run(["commit", "-q", "-m", "initial", "--", "README.md"]);

  return root;
}

function worktreeCount(root: string): number {
  const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
  });
  return out.split("\n").filter((l) => l.startsWith("worktree ")).length;
}

describe.skipIf(!HAS_GIT)("worktree", () => {
  let repoRoot: string;

  beforeAll(() => {
    repoRoot = makeRepo();
  });

  it("findRepoRoot resolves the toplevel from a subdir", () => {
    const sub = path.join(repoRoot, "nested");
    fs.mkdirSync(sub, { recursive: true });
    expect(findRepoRoot(sub)).toBe(repoRoot);
  });

  it("ensureWorktree creates a worktree + branch", async () => {
    const before = worktreeCount(repoRoot);
    const wt = await ensureWorktree(repoRoot, "alpha");

    expect(wt.repoRoot).toBe(repoRoot);
    expect(wt.branch).toBe("loopkit/alpha");
    expect(wt.path).toBe(
      path.join(repoRoot, ".loopkit", "worktrees", "alpha"),
    );
    expect(fs.existsSync(wt.path)).toBe(true);
    expect(fs.existsSync(path.join(wt.path, "README.md"))).toBe(true);
    expect(worktreeCount(repoRoot)).toBe(before + 1);

    // Branch exists.
    const branches = execFileSync(
      "git",
      ["branch", "--list", "loopkit/alpha"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(branches).toContain("loopkit/alpha");
  });

  it("ensureWorktree reattaches on a second call (idempotent)", async () => {
    const first = await ensureWorktree(repoRoot, "alpha");
    const countAfterFirst = worktreeCount(repoRoot);

    const second = await ensureWorktree(repoRoot, "alpha");
    expect(second).toEqual(first);
    // No new worktree was created.
    expect(worktreeCount(repoRoot)).toBe(countAfterFirst);
  });

  it("commitPaths commits only the given path and returns committed:true", async () => {
    const wt = await ensureWorktree(repoRoot, "alpha");

    // Two new files; commit only one of them.
    fs.writeFileSync(path.join(wt.path, "tracked.txt"), "hello\n", "utf8");
    fs.writeFileSync(path.join(wt.path, "ignored.txt"), "nope\n", "utf8");

    const res = await commitPaths(wt, "add tracked", ["tracked.txt"]);
    expect(res.committed).toBe(true);

    // The committed file is in the tree; the other is still untracked.
    const lsFiles = execFileSync("git", ["ls-files"], {
      cwd: wt.path,
      encoding: "utf8",
    });
    expect(lsFiles).toContain("tracked.txt");
    expect(lsFiles).not.toContain("ignored.txt");

    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: wt.path,
      encoding: "utf8",
    });
    expect(status).toContain("ignored.txt");
  });

  it("commitPaths with nothing to commit returns committed:false", async () => {
    const wt = await ensureWorktree(repoRoot, "alpha");
    // README.md is unchanged in this worktree → nothing to commit for it.
    const res = await commitPaths(wt, "noop", ["README.md"]);
    expect(res.committed).toBe(false);
  });

  it("isClean reflects worktree state", async () => {
    const wt = await ensureWorktree(repoRoot, "beta");
    expect(await isClean(wt)).toBe(true);

    fs.writeFileSync(path.join(wt.path, "dirty.txt"), "x\n", "utf8");
    expect(await isClean(wt)).toBe(false);

    await commitPaths(wt, "commit dirty", ["dirty.txt"]);
    expect(await isClean(wt)).toBe(true);
  });

  it("cleanupIfUnchanged removes a clean worktree and returns true", async () => {
    const wt = await ensureWorktree(repoRoot, "gamma");
    expect(await isClean(wt)).toBe(true);

    const before = worktreeCount(repoRoot);
    const removed = await cleanupIfUnchanged(wt);
    expect(removed).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(worktreeCount(repoRoot)).toBe(before - 1);
  });

  it("cleanupIfUnchanged leaves a dirty worktree and returns false", async () => {
    const wt = await ensureWorktree(repoRoot, "delta");
    fs.writeFileSync(path.join(wt.path, "pending.txt"), "wip\n", "utf8");

    const removed = await cleanupIfUnchanged(wt);
    expect(removed).toBe(false);
    expect(fs.existsSync(wt.path)).toBe(true);
  });
});
