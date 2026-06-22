import type {
  Driver,
  RunStepInput,
  RunStepResult,
  LimitClass,
} from "../types.js";

/**
 * Scriptable in-memory driver for offline tests and examples — spends no credits.
 *
 * Configure with either:
 *  - a queue of canned `responses` (consumed in order), or
 *  - a `handler(input, callIndex)` that computes a response, or
 *  - both (handler wins when present).
 *
 * Helpers `ok()` and `limit()` build well-formed results.
 */

export type MockResponse =
  | string // shorthand: a successful text reply
  | Partial<RunStepResult>;

export interface MockDriverOptions {
  responses?: MockResponse[];
  handler?: (
    input: RunStepInput,
    callIndex: number,
  ) => MockResponse | Promise<MockResponse>;
  /** Default cost charged per call when a response omits costUsd. */
  defaultCostUsd?: number;
}

export function ok(text: string, extra: Partial<RunStepResult> = {}): RunStepResult {
  return {
    text,
    stopReason: "success",
    costUsd: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...extra,
  };
}

export function limit(
  limitClass: LimitClass,
  resetText?: string,
): RunStepResult {
  return {
    text: "",
    stopReason: "limit",
    limitClass,
    resetText,
    costUsd: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function normalize(r: MockResponse, defaultCostUsd: number): RunStepResult {
  if (typeof r === "string") return ok(r, { costUsd: defaultCostUsd });
  return {
    text: r.text ?? "",
    sessionId: r.sessionId,
    stopReason: r.stopReason ?? "success",
    limitClass: r.limitClass,
    resetText: r.resetText,
    costUsd: r.costUsd ?? defaultCostUsd,
    usage: r.usage ?? { inputTokens: 0, outputTokens: 0 },
    raw: r.raw,
  };
}

export class MockDriver implements Driver {
  readonly name = "mock";
  /** All inputs received, in order — handy for assertions. */
  readonly calls: RunStepInput[] = [];
  private queue: MockResponse[];
  private callIndex = 0;

  constructor(private opts: MockDriverOptions = {}) {
    this.queue = [...(opts.responses ?? [])];
  }

  async runStep(input: RunStepInput): Promise<RunStepResult> {
    this.calls.push(input);
    const i = this.callIndex++;
    const cost = this.opts.defaultCostUsd ?? 0;

    if (this.opts.handler) {
      return normalize(await this.opts.handler(input, i), cost);
    }
    const next = this.queue.shift();
    if (next === undefined) {
      // Default behavior once the script is exhausted: succeed with an echo.
      return ok(`mock: ${input.prompt.slice(0, 40)}`, {
        costUsd: cost,
        sessionId: input.sessionId ?? "mock-session",
      });
    }
    return normalize(next, cost);
  }
}
