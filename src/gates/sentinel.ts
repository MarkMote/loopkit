import { existsSync } from "node:fs";
import path from "node:path";
import type { Gate, GateResult, LoopContext } from "../types.js";

/** Passes when a marker file the work writes on true completion exists. */
export const sentinelGate: Gate = {
  type: "sentinel",
  kind: "objective",
  async run(spec: unknown, ctx: LoopContext): Promise<GateResult> {
    const file =
      typeof spec === "string"
        ? spec
        : ((spec as { file?: string } | null)?.file ?? "");
    if (!file) {
      return { gate: "sentinel", verdict: "fail", reason: "no sentinel file configured" };
    }
    const p = path.isAbsolute(file) ? file : path.join(ctx.cwd, file);
    return existsSync(p)
      ? { gate: "sentinel", verdict: "pass", reason: `${file} exists` }
      : { gate: "sentinel", verdict: "fail", reason: `${file} not found` };
  },
};
