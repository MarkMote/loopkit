import { describe, it, expect } from "vitest";
import { promises as fsp } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import {
  defaultState,
  loadState,
  saveState,
  checkpoint,
  acquireLock,
  heartbeat,
  releaseLock,
} from "./state.js";

function freshDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "loopkit-"));
}

describe("defaultState", () => {
  it("has the expected initial shape", () => {
    expect(defaultState()).toEqual({
      status: "new",
      phase: "new",
      iter: 0,
      costUsd: 0,
      noProgressRounds: 0,
      resumeAt: null,
      limitClass: null,
      sessionId: null,
      worktreePath: null,
      lock: null,
      lastCheckpoint: null,
      awaitingReason: null,
      queue: [],
      scratch: {},
    });
  });
});

describe("save / load", () => {
  it("round-trips state", async () => {
    const dir = freshDir();
    const state = defaultState();
    state.status = "running";
    state.iter = 7;
    state.costUsd = 1.23;
    state.queue = [{ id: "a", done: false }];
    state.scratch = { foo: "bar" };

    await saveState(dir, state);
    const loaded = await loadState(dir);
    expect(loaded).toEqual(state);
  });

  it("returns default when file is missing", async () => {
    const dir = freshDir();
    const loaded = await loadState(path.join(dir, "does-not-exist"));
    expect(loaded).toEqual(defaultState());
  });

  it("merges missing fields over defaults (forward-compat)", async () => {
    const dir = freshDir();
    await fsp.writeFile(
      path.join(dir, "state.json"),
      JSON.stringify({ status: "paused", iter: 3 }),
      "utf8",
    );
    const loaded = await loadState(dir);
    expect(loaded.status).toBe("paused");
    expect(loaded.iter).toBe(3);
    // Field absent from the file falls back to default.
    expect(loaded.scratch).toEqual({});
    expect(loaded.queue).toEqual([]);
    expect(loaded.costUsd).toBe(0);
  });

  it("leaves no .tmp behind after an atomic save", async () => {
    const dir = freshDir();
    await saveState(dir, defaultState());
    const entries = await fsp.readdir(dir);
    expect(entries).toContain("state.json");
    expect(entries).not.toContain("state.json.tmp");
  });

  it("creates the dir if it does not exist", async () => {
    const dir = path.join(freshDir(), "nested", "deeper");
    await saveState(dir, defaultState());
    expect(fs.existsSync(path.join(dir, "state.json"))).toBe(true);
  });
});

describe("locking", () => {
  it("acquires on a fresh dir", async () => {
    const dir = freshDir();
    const res = await acquireLock(dir, defaultState(), {
      pid: 111,
      host: "h1",
      now: 1000,
    });
    expect(res.ok).toBe(true);
    expect(res.state.lock).toEqual({
      pid: 111,
      host: "h1",
      heartbeatAt: new Date(1000).toISOString(),
    });
    // Persisted.
    const loaded = await loadState(dir);
    expect(loaded.lock?.pid).toBe(111);
  });

  it("refuses a second acquire while the lock is fresh", async () => {
    const dir = freshDir();
    const first = await acquireLock(dir, defaultState(), {
      pid: 111,
      host: "h1",
      now: 1000,
    });
    expect(first.ok).toBe(true);

    // Another process loads the same state and tries shortly after.
    const reloaded = await loadState(dir);
    const second = await acquireLock(dir, reloaded, {
      pid: 222,
      host: "h2",
      now: 1000 + 5_000, // within default staleMs
    });
    expect(second.ok).toBe(false);
    expect(second.reason).toContain("111");
    // Lock unchanged on disk.
    expect((await loadState(dir)).lock?.pid).toBe(111);
  });

  it("reclaims a stale lock", async () => {
    const dir = freshDir();
    const first = await acquireLock(dir, defaultState(), {
      pid: 111,
      host: "h1",
      now: 1000,
    });
    expect(first.ok).toBe(true);

    const reloaded = await loadState(dir);
    const second = await acquireLock(dir, reloaded, {
      pid: 222,
      host: "h2",
      now: 1000 + 5_000,
      staleMs: 1_000, // heartbeat is 5s old → stale under a 1s threshold
    });
    expect(second.ok).toBe(true);
    expect(second.state.lock?.pid).toBe(222);
    expect((await loadState(dir)).lock?.pid).toBe(222);
  });

  it("heartbeat updates the timestamp", async () => {
    const dir = freshDir();
    const { state } = await acquireLock(dir, defaultState(), {
      pid: 111,
      host: "h1",
      now: 1000,
    });
    await heartbeat(dir, state, 9_000);
    expect(state.lock?.heartbeatAt).toBe(new Date(9_000).toISOString());
    expect((await loadState(dir)).lock?.heartbeatAt).toBe(
      new Date(9_000).toISOString(),
    );
  });

  it("heartbeat is a no-op without a lock", async () => {
    const dir = freshDir();
    const state = defaultState();
    await heartbeat(dir, state, 9_000);
    expect(state.lock).toBeNull();
  });

  it("releaseLock clears the lock", async () => {
    const dir = freshDir();
    const { state } = await acquireLock(dir, defaultState(), {
      pid: 111,
      host: "h1",
      now: 1000,
    });
    await releaseLock(dir, state);
    expect(state.lock).toBeNull();
    expect((await loadState(dir)).lock).toBeNull();
  });
});

describe("checkpoint", () => {
  it("stamps lastCheckpoint and persists", async () => {
    const dir = freshDir();
    const state = defaultState();
    await checkpoint(dir, state, 12_345);
    const expected = new Date(12_345).toISOString();
    expect(state.lastCheckpoint).toBe(expected);
    expect((await loadState(dir)).lastCheckpoint).toBe(expected);
  });
});
