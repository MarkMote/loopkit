import { describe, it, expect } from "vitest";
import { CliDriver } from "./cli.js";

/**
 * Opt-in live check (spends a few cents). Confirms the #1 assumption (SPEC §18.1):
 * `claude -p` runs on the Claude Code subscription login with NO API key.
 * Run with:  LOOPKIT_LIVE=1 npx vitest run src/drivers/cli.live.test.ts
 */
const LIVE = process.env.LOOPKIT_LIVE === "1";

describe.skipIf(!LIVE)("CliDriver (live)", () => {
  it("invokes claude -p and returns text + cost on the subscription", async () => {
    const driver = new CliDriver();
    const res = await driver.runStep({
      prompt: "Reply with exactly the single word: pong",
      cwd: process.cwd(),
      maxTurns: 1,
      permissionMode: "dontAsk",
    });
    expect(res.stopReason).toBe("success");
    expect(res.text.toLowerCase()).toContain("pong");
    expect(res.costUsd).toBeGreaterThanOrEqual(0);
  }, 120_000);
});
