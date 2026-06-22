import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { LoopContext, Pattern, PatternStepResult } from "../types.js";

const PlanSchema = z.object({
  items: z.array(z.object({ id: z.string(), desc: z.string() })),
});
const WorkSchema = z.object({ completed: z.boolean(), summary: z.string() });

function specText(ctx: LoopContext): string {
  try {
    return readFileSync(path.join(ctx.dir, "spec.md"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Ralph: the same instruction every iteration; state reconstructed from files.
 * The engine holds a queue; each step does the next undone item. Terminates on
 * an empty queue. Good for steady backlogs. Preflight off by default.
 */
export const ralphPattern: Pattern = {
  name: "ralph",

  async plan(ctx) {
    if (ctx.state.queue.length > 0) return; // pre-seeded or already planned
    const { value } = await ctx.ask({
      role: "planner",
      schema: PlanSchema,
      prompt: `Decompose this goal into a flat list of concrete, independently-completable work items.\n\nGOAL:\n${specText(ctx)}\n\nReturn JSON {"items":[{"id":"kebab-id","desc":"..."}]}.`,
      allowedTools: ["Read", "Grep", "Glob"],
      maxTurns: 10,
    });
    ctx.state.queue = value.items.map((i) => ({
      id: i.id,
      desc: i.desc,
      done: false,
    }));
    ctx.journal.append({ event: "plan", items: ctx.state.queue.length });
  },

  async step(ctx): Promise<PatternStepResult> {
    const item = ctx.state.queue.find((i) => !i.done);
    if (!item) return { progressed: false, note: "queue empty" };
    const desc = (item.desc as string | undefined) ?? item.id;
    const { value } = await ctx.ask({
      role: "worker",
      schema: WorkSchema,
      prompt: `You are working through a backlog. Do ONLY this one item, fully and well, making real edits in the working directory.\n\nOVERALL GOAL:\n${specText(ctx)}\n\nITEM (${item.id}): ${desc}\n\nWhen finished return JSON {"completed":true|false,"summary":"what you did"}. Set completed:false only if genuinely blocked.`,
      allowedTools: ["Read", "Write", "Edit", "Grep", "Glob", "Bash"],
      permissionMode: "acceptEdits",
      maxTurns: 30,
    });
    if (value.completed) item.done = true;
    ctx.journal.append({
      event: "item",
      id: item.id,
      completed: value.completed,
      summary: value.summary,
    });
    return { progressed: value.completed, note: `${item.id}: ${value.summary}` };
  },

  async isDone(ctx) {
    return ctx.state.queue.length > 0 && ctx.state.queue.every((i) => i.done);
  },
};
