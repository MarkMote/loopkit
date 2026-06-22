import { execSync } from "node:child_process";
import type { Gate, GateResult, LoopContext } from "../types.js";

/** Runs a shell command in the worktree; exit 0 = pass. Authoritative. */
export const shellGate: Gate = {
  type: "shell",
  kind: "objective",
  async run(spec: unknown, ctx: LoopContext): Promise<GateResult> {
    const cmd =
      typeof spec === "string"
        ? spec
        : ((spec as { cmd?: string } | null)?.cmd ?? "");
    if (!cmd) {
      return { gate: "shell", verdict: "fail", reason: "no command configured" };
    }
    try {
      const out = execSync(cmd, {
        cwd: ctx.cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        gate: "shell",
        verdict: "pass",
        reason: `\`${cmd}\` exited 0`,
        details: out.slice(-2000),
      };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return {
        gate: "shell",
        verdict: "fail",
        reason: `\`${cmd}\` exited ${err.status ?? "non-zero"}`,
        details: `${err.stdout ?? ""}${err.stderr ?? ""}`.slice(-2000),
      };
    }
  },
};
