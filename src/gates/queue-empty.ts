import type { Gate, GateResult, LoopContext } from "../types.js";

/** Passes when no queue item remains undone. Authoritative. */
export const queueEmptyGate: Gate = {
  type: "queue-empty",
  kind: "objective",
  async run(_spec: unknown, ctx: LoopContext): Promise<GateResult> {
    const pending = ctx.state.queue.filter((i) => !i.done);
    return pending.length === 0
      ? { gate: "queue-empty", verdict: "pass", reason: "all queue items done" }
      : {
          gate: "queue-empty",
          verdict: "fail",
          reason: `${pending.length} item(s) pending`,
        };
  },
};
