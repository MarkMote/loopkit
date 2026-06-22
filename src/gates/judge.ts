import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Gate, GateResult, LoopContext } from "../types.js";

const Verdict = z.object({
  verdict: z.enum(["pass", "fail", "uncertain"]),
  reasons: z.string(),
});

interface JudgeSpec {
  rubric?: string;
  mode?: "default" | "quality";
  prompt?: string;
}

function readLoopFile(dir: string, file: string): string {
  try {
    return readFileSync(path.join(dir, file), "utf8");
  } catch {
    return "";
  }
}

/**
 * Subagent review gate. `kind: "judge"` — confirms done but cannot override an
 * objective failure (SPEC §7). In `mode: quality` it holds a high bar against a
 * rubric (the "stops before great" countermeasure, SPEC §14).
 */
export const judgeGate: Gate = {
  type: "judge",
  kind: "judge",
  async run(spec: unknown, ctx: LoopContext): Promise<GateResult> {
    const s = (spec ?? {}) as JudgeSpec;
    const quality = s.mode === "quality";
    const specMd = readLoopFile(ctx.dir, "spec.md");
    const rubric = s.rubric ? readLoopFile(ctx.dir, s.rubric) : "";

    const prompt = [
      `You are an independent${quality ? ", demanding" : ""} reviewer. Judge whether the work in this directory meets the bar described below.`,
      specMd ? `\nGOAL / SPEC:\n${specMd}` : "",
      rubric
        ? `\nQUALITY RUBRIC (the bar for "great", not merely "done"):\n${rubric}`
        : "",
      s.prompt ? `\nEXTRA INSTRUCTIONS:\n${s.prompt}` : "",
      `\nInspect the ACTUAL work — read the changed files and run \`git diff\` / \`git status\`. Do not assume.`,
      `\nReturn JSON: {"verdict":"pass"|"fail"|"uncertain","reasons":"specific, cited findings"}.`,
      `Rules: "pass" ONLY if the bar is genuinely met. "fail" for concrete, specific deficiencies. "uncertain" only if you truly cannot tell.`,
      quality
        ? `Hold a high bar — do NOT pass work that is merely adequate; name what would make it great.`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    const { value } = await ctx.ask({
      role: "judge",
      prompt,
      schema: Verdict,
      permissionMode: "dontAsk",
      maxTurns: 14,
      allowedTools: [
        "Read",
        "Grep",
        "Glob",
        "Bash(git diff:*)",
        "Bash(git status:*)",
        "Bash(git log:*)",
        "Bash(ls:*)",
        "Bash(cat:*)",
      ],
    });
    return { gate: "judge", verdict: value.verdict, reason: value.reasons };
  },
};
