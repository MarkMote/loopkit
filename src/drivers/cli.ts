import { spawnSync } from "node:child_process";
import type {
  Driver,
  LimitClass,
  RunStepInput,
  RunStepResult,
  Usage,
} from "../types.js";

export interface CliDriverOptions {
  /** Binary to invoke. Default "claude". */
  bin?: string;
  /** Extra args appended to every invocation. */
  extraArgs?: string[];
}

const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0 });

function mapUsage(u: unknown): Usage {
  const o = (u ?? {}) as Record<string, number>;
  return {
    inputTokens: o.input_tokens ?? 0,
    outputTokens: o.output_tokens ?? 0,
    cacheReadTokens: o.cache_read_input_tokens,
    cacheCreateTokens: o.cache_creation_input_tokens,
  };
}

/**
 * Best-effort usage-limit detection from CLI output.
 *
 * ⚠️ HEURISTIC — the exact text/shape `claude -p` emits per limit class is the
 * #1 thing to verify against the real CLI (SPEC §18.1). Tune these patterns
 * once we've observed live limit messages.
 */
export function detectLimit(
  blob: string,
): { cls: LimitClass; reset?: string } | null {
  const t = blob.toLowerCase();
  const hasLimit =
    /limit|rate.?limit|429|too many requests|balance|quota|overloaded/.test(t);
  if (!hasLimit) return null;

  const resetMatch = blob.match(/resets?\s+(?:at\s+)?([^\n.;]+)/i);
  const reset = resetMatch?.[1]?.trim();

  let cls: LimitClass = "request";
  if (/balance|insufficient|credit/.test(t)) cls = "credit_exhausted";
  else if (/week/.test(t)) cls = "weekly";
  else if (/session|5.?hour|usage limit/.test(t)) cls = "session";
  return { cls, reset };
}

/**
 * v0 driver: spawns `claude -p` on the existing Claude Code subscription login
 * (no API key). The prompt is passed on stdin to avoid arg-length limits.
 */
export class CliDriver implements Driver {
  readonly name = "cli";
  constructor(private opts: CliDriverOptions = {}) {}

  async runStep(input: RunStepInput): Promise<RunStepResult> {
    const bin = this.opts.bin ?? "claude";
    const args = [
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      input.permissionMode ?? "dontAsk",
    ];
    if (input.maxTurns != null) args.push("--max-turns", String(input.maxTurns));
    if (input.model) args.push("--model", input.model);
    if (input.allowedTools?.length)
      args.push("--allowedTools", ...input.allowedTools);
    if (input.sessionId) args.push("--resume", input.sessionId);
    if (input.systemPromptAppend)
      args.push("--append-system-prompt", input.systemPromptAppend);
    if (this.opts.extraArgs) args.push(...this.opts.extraArgs);

    const proc = spawnSync(bin, args, {
      cwd: input.cwd,
      input: input.prompt,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });

    const stdout = proc.stdout ?? "";
    const stderr = proc.stderr ?? "";
    const blob = `${stderr}\n${stdout}`;

    if (proc.error) {
      return {
        text: "",
        stopReason: "error",
        costUsd: 0,
        usage: zeroUsage(),
        raw: { error: proc.error.message },
      };
    }

    const limit = detectLimit(blob);
    if (limit) {
      return {
        text: "",
        stopReason: "limit",
        limitClass: limit.cls,
        resetText: limit.reset,
        costUsd: 0,
        usage: zeroUsage(),
        raw: { stdout, stderr },
      };
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      /* not JSON */
    }
    if (!parsed) {
      return {
        text: "",
        stopReason: "error",
        costUsd: 0,
        usage: zeroUsage(),
        raw: { exit: proc.status, blob: blob.slice(0, 1000) },
      };
    }

    const text = String(parsed.result ?? "");
    const sessionId = parsed.session_id as string | undefined;
    const costUsd = Number(parsed.total_cost_usd ?? 0);
    const usage = mapUsage(parsed.usage);
    const isError = Boolean(parsed.is_error);
    const subtype = String(parsed.subtype ?? "");

    return {
      text,
      sessionId,
      costUsd,
      usage,
      stopReason: isError
        ? "error"
        : subtype === "error_max_turns"
          ? "max_turns"
          : "success",
      raw: parsed,
    };
  }
}
