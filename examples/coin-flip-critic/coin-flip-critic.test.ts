import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLoop } from "../../src/runLoop.js";
import { MockDriver } from "../../src/drivers/mock.js";
import { loadState } from "../../src/state.js";

/**
 * coin-flip-critic — actor-critic. The worker "produces" each round; the critic
 * rejects the first two rounds, then passes. Verifies worker→critic→revise→pass,
 * feedback looping, and termination via pattern_done (scratch.accepted).
 */
function setup(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "loopkit-ac-"));
  writeFileSync(
    path.join(dir, "loop.yaml"),
    `name: coin-flip-critic
version: 1
pattern: actor-critic
worktree: false
preflight: false
caps: { maxIters: 10, maxNoProgressRounds: 5 }
done_when: [pattern_done]
`,
  );
  writeFileSync(path.join(dir, "spec.md"), "# coin-flip\nMake the critic happy.\n");
  return dir;
}

describe("coin-flip-critic", () => {
  it("loops worker↔critic until the critic passes", async () => {
    const dir = setup();
    // Calls alternate worker (even) / critic (odd). Critic passes on its 3rd.
    const driver = new MockDriver({
      handler: (_input, i) => {
        if (i % 2 === 0) return `{"summary":"work round ${i / 2}"}`;
        const criticNum = (i - 1) / 2; // 0,1,2,...
        return criticNum >= 2
          ? '{"verdict":"pass","feedback":"great"}'
          : `{"verdict":"fail","feedback":"needs work ${criticNum}"}`;
      },
      defaultCostUsd: 0.05,
    });

    const result = await runLoop(dir, { driver, now: () => 1 });

    expect(result.status).toBe("done");
    expect(result.iter).toBe(3); // 3 worker+critic rounds
    const state = await loadState(dir);
    expect(state.scratch.accepted).toBe(true);
    // 3 rounds × (worker + critic) = 6 driver calls
    expect(driver.calls.length).toBe(6);
  });
});
