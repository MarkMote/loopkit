import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { LoopContext, Pattern, PatternStepResult } from "../types.js";

const WorkSchema = z.object({ summary: z.string() });
const CriticSchema = z.object({
  verdict: z.enum(["pass", "fail", "uncertain"]),
  feedback: z.string(),
});

function specText(ctx: LoopContext): string {
  try {
    return readFileSync(path.join(ctx.dir, "spec.md"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Actor-critic: a worker produces/improves the work, then a SEPARATE critic
 * agent reviews it; feedback loops back until the critic passes. The worker is
 * told reviewer feedback can contain false positives (see
 * feedback_subagent_review_false_positives) and to judge each point.
 */
export const actorCriticPattern: Pattern = {
  name: "actor-critic",

  async step(ctx): Promise<PatternStepResult> {
    const feedback = (ctx.state.scratch.feedback as string | undefined) ?? "";
    const round = (ctx.state.scratch.round as number | undefined) ?? 0;

    // ── WORKER ──
    const workerPrompt = [
      `Produce or improve the work described by the spec, making real edits in the working directory.`,
      `\nSPEC:\n${specText(ctx)}`,
      feedback
        ? `\nA reviewer flagged the following. NOTE: reviewer feedback can contain FALSE POSITIVES — evaluate each point, fix the genuine issues, and in your summary briefly note any point you believe is wrong and why.\n\nFEEDBACK:\n${feedback}`
        : "",
      `\nReturn JSON {"summary":"what you changed"}.`,
    ]
      .filter(Boolean)
      .join("\n");

    const { value: work } = await ctx.ask({
      role: "worker",
      schema: WorkSchema,
      prompt: workerPrompt,
      allowedTools: ["Read", "Write", "Edit", "Grep", "Glob", "Bash"],
      permissionMode: "acceptEdits",
      maxTurns: 30,
    });

    // ── CRITIC (independent agent) ──
    const { value: crit } = await ctx.ask({
      role: "judge",
      schema: CriticSchema,
      prompt: [
        `You are an independent, demanding reviewer — a DIFFERENT person than the author. Reviews can carry false positives, so only raise genuine, specific issues.`,
        `\nSPEC:\n${specText(ctx)}`,
        `\nInspect the actual work (read files, run \`git diff\`). Decide whether it genuinely meets the spec at a high quality bar — not merely "adequate".`,
        `\nReturn JSON {"verdict":"pass"|"fail"|"uncertain","feedback":"specific, actionable"}. Pass ONLY if it is truly done well.`,
      ].join("\n"),
      allowedTools: [
        "Read",
        "Grep",
        "Glob",
        "Bash(git diff:*)",
        "Bash(git status:*)",
        "Bash(ls:*)",
        "Bash(cat:*)",
      ],
      maxTurns: 14,
    });

    ctx.journal.append({
      event: "actor-critic",
      round,
      verdict: crit.verdict,
      summary: work.summary,
    });

    const accepted = crit.verdict === "pass";
    ctx.state.scratch.accepted = accepted;
    ctx.state.scratch.feedback = accepted ? "" : crit.feedback;
    ctx.state.scratch.round = round + 1;

    // Progress = accepted, or the feedback changed (else we're stuck repeating).
    const progressed = accepted || crit.feedback !== feedback;
    return { progressed, note: `round ${round}: ${crit.verdict}` };
  },

  async isDone(ctx) {
    return ctx.state.scratch.accepted === true;
  },
};
