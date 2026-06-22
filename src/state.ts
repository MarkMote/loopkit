/**
 * Durable loop state: state.json I/O with atomic writes and a single-writer lock.
 *
 * Files are memory (SPEC §1.2, §11): resume reconstructs from state.json, never
 * from a sessionId. Writes are atomic (write-tmp + rename) so a crash mid-write
 * can never leave a half-written state.json. The lock prevents two processes
 * (e.g. a resumer firing while a run is still alive) from racing one loop dir.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

import type { LoopState, Lock } from "./types.js";

const STATE_FILE = "state.json";
const TMP_FILE = "state.json.tmp";
const DEFAULT_STALE_MS = 60_000;

/** Epoch ms → ISO8601. */
function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function defaultState(): LoopState {
  return {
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
  };
}

export async function loadState(dir: string): Promise<LoopState> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, STATE_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultState();
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<LoopState>;
  // Spread over defaults so older/partial files forward-merge missing fields.
  return { ...defaultState(), ...parsed };
}

export async function saveState(dir: string, state: LoopState): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, TMP_FILE);
  const dest = path.join(dir, STATE_FILE);
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(tmp, dest);
}

export async function checkpoint(
  dir: string,
  state: LoopState,
  now: number,
): Promise<void> {
  state.lastCheckpoint = iso(now);
  await saveState(dir, state);
}

export async function acquireLock(
  dir: string,
  state: LoopState,
  opts?: { pid?: number; host?: string; now?: number; staleMs?: number },
): Promise<{ ok: boolean; state: LoopState; reason?: string }> {
  const now = opts?.now ?? Date.now();
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS;
  const existing = state.lock;

  if (existing) {
    const age = now - Date.parse(existing.heartbeatAt);
    if (age < staleMs) {
      return {
        ok: false,
        state,
        reason: `locked by pid ${existing.pid} on ${existing.host} (heartbeat ${existing.heartbeatAt})`,
      };
    }
    // Stale lock → reclaimable.
  }

  const lock: Lock = {
    pid: opts?.pid ?? process.pid,
    host: opts?.host ?? os.hostname(),
    heartbeatAt: iso(now),
  };
  state.lock = lock;
  await saveState(dir, state);
  return { ok: true, state };
}

export async function heartbeat(
  dir: string,
  state: LoopState,
  now?: number,
): Promise<void> {
  if (!state.lock) return;
  state.lock.heartbeatAt = iso(now ?? Date.now());
  await saveState(dir, state);
}

export async function releaseLock(
  dir: string,
  state: LoopState,
): Promise<void> {
  state.lock = null;
  await saveState(dir, state);
}
