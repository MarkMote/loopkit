import type {
  AskRequest,
  AskResult,
  Driver,
  Journal,
  LoopConfig,
  LoopState,
} from "./types.js";
import { LimitError } from "./types.js";

export interface AskDeps {
  driver: Driver;
  config: LoopConfig;
  state: LoopState;
  journal: Journal;
  cwd: string;
}

/**
 * Engine-owned wrapper around a single Claude invocation. Adds the things the
 * CLI does NOT do for us (SPEC §4): role→model selection, structured-output
 * parse/validate/retry, cost accrual into state, and limit→LimitError surfacing.
 */
export function makeAsk(deps: AskDeps) {
  return async function ask<T = string>(
    req: AskRequest<T>,
  ): Promise<AskResult<T>> {
    const role = req.role ?? "worker";
    const model = deps.config.model?.[role];
    const maxRetries = req.maxParseRetries ?? 2;

    const basePrompt = req.schema
      ? `${req.prompt}\n\nReturn ONLY a single JSON value matching the required schema — no prose, no markdown code fences.`
      : req.prompt;

    let lastErr = "";
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const prompt =
        attempt === 0
          ? basePrompt
          : `${basePrompt}\n\nYour previous reply could not be parsed (${lastErr}). Return ONLY valid JSON.`;

      const res = await deps.driver.runStep({
        prompt,
        model,
        cwd: deps.cwd,
        allowedTools: req.allowedTools,
        permissionMode: req.permissionMode ?? "dontAsk",
        maxTurns: req.maxTurns,
        systemPromptAppend: req.systemPromptAppend,
        sessionId: req.continueSession
          ? (deps.state.sessionId ?? undefined)
          : undefined,
      });

      deps.state.costUsd += res.costUsd;
      const blobRef = deps.journal.blob(
        `PROMPT:\n${prompt}\n\n---\nRESULT:\n${res.text}`,
      );
      deps.journal.append({
        event: "ask",
        role,
        costUsd: res.costUsd,
        stopReason: res.stopReason,
        blobRef,
      });

      if (res.stopReason === "limit") {
        throw new LimitError(res.limitClass ?? "request", res.resetText);
      }
      if (res.sessionId) deps.state.sessionId = res.sessionId;
      if (res.stopReason === "error") {
        lastErr = "driver error";
        if (attempt < maxRetries) continue;
        throw new Error("ask: driver returned an error");
      }

      if (!req.schema) {
        return {
          value: res.text as unknown as T,
          text: res.text,
          costUsd: res.costUsd,
          usage: res.usage,
        };
      }
      try {
        const value = req.schema.parse(extractJson(res.text));
        return { value, text: res.text, costUsd: res.costUsd, usage: res.usage };
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    throw new Error(
      `ask: could not produce valid schema output after ${maxRetries + 1} attempts (${lastErr})`,
    );
  };
}

/** Best-effort JSON extraction from an assistant reply. */
export function extractJson(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    /* fall through */
  }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* fall through */
    }
  }
  const first = t.search(/[[{]/);
  const last = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(t.slice(first, last + 1));
    } catch {
      /* fall through */
    }
  }
  throw new Error("no parseable JSON found in reply");
}
