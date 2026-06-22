import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLoop } from "../../src/runLoop.js";
import { MockDriver, limit, ok } from "../../src/drivers/mock.js";
import { loadState } from "../../src/state.js";

/**
 * limit-sim — exercises the durability path with NO real credits: each usage
 * limit class, durable pause + resumeAt gating, cross-invocation resume from
 * files, and credit-exhaustion → awaiting_human.
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const HOUR = 3_600_000;

function setup(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "loopkit-limit-"));
  writeFileSync(
    path.join(dir, "loop.yaml"),
    `name: limit-sim
version: 1
pattern: ralph
worktree: false
caps: { maxIters: 10, maxNoProgressRounds: 5 }
done_when: [pattern_done]
`,
  );
  writeFileSync(path.join(dir, "spec.md"), "# limit-sim\nOne item.\n");
  writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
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
      queue: [{ id: "only", desc: "the item", done: false }],
      scratch: {},
    }),
  );
  return dir;
}

describe("limit-sim", () => {
  it("credit_exhausted → awaiting_human (no backoff)", async () => {
    const dir = setup();
    const driver = new MockDriver({ responses: [limit("credit_exhausted")] });
    const result = await runLoop(dir, { driver, now: () => NOW });
    expect(result.status).toBe("awaiting_human");
    const state = await loadState(dir);
    expect(state.limitClass).toBe("credit_exhausted");
    expect(state.lock).toBeNull();
  });

  it("session limit → durable pause ~1h ahead", async () => {
    const dir = setup();
    const driver = new MockDriver({ responses: [limit("session")] });
    const result = await runLoop(dir, { driver, now: () => NOW });
    expect(result.status).toBe("paused");
    const state = await loadState(dir);
    expect(state.limitClass).toBe("session");
    expect(state.resumeAt).not.toBeNull();
    expect(Date.parse(state.resumeAt!)).toBeCloseTo(NOW + HOUR, -3);
  });

  it("request limit → backoff pause within minutes", async () => {
    const dir = setup();
    const driver = new MockDriver({ responses: [limit("request")] });
    const result = await runLoop(dir, { driver, now: () => NOW });
    expect(result.status).toBe("paused");
    const state = await loadState(dir);
    const waitMs = Date.parse(state.resumeAt!) - NOW;
    expect(waitMs).toBeGreaterThan(20_000); // ~30s base ±20% jitter
    expect(waitMs).toBeLessThan(40_000);
  });

  it("resumes from files across invocations, respecting resumeAt", async () => {
    const dir = setup();

    // Run 1: hit a session limit → paused with resumeAt ≈ NOW+1h.
    const r1 = await runLoop(dir, {
      driver: new MockDriver({ responses: [limit("session")] }),
      now: () => NOW,
    });
    expect(r1.status).toBe("paused");
    const paused = await loadState(dir);
    expect(paused.lock).toBeNull(); // released so a resumer can acquire

    // Run 2: too early (before resumeAt) → stays paused, driver never called.
    const earlyDriver = new MockDriver({ responses: [ok('{"completed":true,"summary":"x"}')] });
    const r2 = await runLoop(dir, { driver: earlyDriver, now: () => NOW + 30 * 60_000 });
    expect(r2.status).toBe("paused");
    expect(r2.reason).toMatch(/not yet/);
    expect(earlyDriver.calls.length).toBe(0);

    // Run 3: after resumeAt → worker succeeds, loop completes.
    const r3 = await runLoop(dir, {
      driver: new MockDriver({ responses: [ok('{"completed":true,"summary":"done"}')] }),
      now: () => NOW + 2 * HOUR,
    });
    expect(r3.status).toBe("done");
    const final = await loadState(dir);
    expect(final.queue[0]!.done).toBe(true);
  });

  it("--force-resume ignores resumeAt", async () => {
    const dir = setup();
    await runLoop(dir, {
      driver: new MockDriver({ responses: [limit("weekly")] }),
      now: () => NOW,
    });
    const r = await runLoop(dir, {
      driver: new MockDriver({ responses: [ok('{"completed":true,"summary":"done"}')] }),
      now: () => NOW + 60_000, // well before a weekly reset
      ignoreResumeAt: true,
    });
    expect(r.status).toBe("done");
  });
});
