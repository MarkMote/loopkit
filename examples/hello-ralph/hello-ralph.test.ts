import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLoop } from "../../src/runLoop.js";
import { MockDriver } from "../../src/drivers/mock.js";
import { loadState } from "../../src/state.js";

/**
 * hello-ralph — the simplest loop. A pre-seeded queue of items; each iteration
 * the worker completes one; the loop terminates when the queue is empty.
 * Verifies: plan-skip on pre-seeded queue, one-item-per-iteration, termination.
 */
function setup(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "loopkit-ralph-"));
  writeFileSync(
    path.join(dir, "loop.yaml"),
    `name: hello-ralph
version: 1
pattern: ralph
worktree: false
caps: { maxIters: 10, maxNoProgressRounds: 3 }
done_when: [pattern_done]
`,
  );
  writeFileSync(path.join(dir, "spec.md"), "# hello-ralph\nAppend three lines.\n");
  // Pre-seed the queue so plan() is skipped.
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
      queue: [
        { id: "one", desc: "line one", done: false },
        { id: "two", desc: "line two", done: false },
        { id: "three", desc: "line three", done: false },
      ],
      scratch: {},
    }),
  );
  return dir;
}

describe("hello-ralph", () => {
  let dir: string;
  beforeEach(() => {
    dir = setup();
  });

  it("completes every queue item and terminates done", async () => {
    const driver = new MockDriver({
      handler: () => '{"completed":true,"summary":"did it"}',
      defaultCostUsd: 0.01,
    });
    const result = await runLoop(dir, { driver, now: () => 1 });

    expect(result.status).toBe("done");
    expect(result.iter).toBe(3);

    const state = await loadState(dir);
    expect(state.queue.every((i) => i.done)).toBe(true);
    expect(state.lock).toBeNull(); // released on exit
    expect(state.costUsd).toBeCloseTo(0.03, 5);
    // one worker call per item
    expect(driver.calls.length).toBe(3);
  });

  it("stops via the no-progress backstop when the worker never completes", async () => {
    const driver = new MockDriver({
      handler: () => '{"completed":false,"summary":"blocked"}',
    });
    const result = await runLoop(dir, { driver, now: () => 1 });
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/no progress/);
  });
});
