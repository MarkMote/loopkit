/**
 * Loopkit core contract.
 *
 * Every module in the engine builds against these types. Treat this file as the
 * source of truth — import from here, never redefine a shape locally.
 *
 * Design notes:
 * - Files are memory (resume reconstructs from state.json + spec.md + context/,
 *   NOT from sessionId — see SPEC §1.2, §11).
 * - The driver returns raw text; the engine owns budget caps, structured-output
 *   parse/validate/retry, and rate-limit handling (CLI enforces none of these).
 */

// ────────────────────────────── Driver ──────────────────────────────

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
}

/** Why a single Claude invocation stopped. */
export type StopReason = "success" | "max_turns" | "error" | "limit";

/**
 * Class of usage limit hit. Drives wildly different waits (see SPEC §11):
 * - request:          per-request 429, seconds–minutes → in-process backoff
 * - session:          ~hours → durable pause
 * - weekly:           days → durable pause, never hammer
 * - credit_exhausted: needs a human → AWAITING_HUMAN, no backoff
 */
export type LimitClass = "request" | "session" | "weekly" | "credit_exhausted";

export interface RunStepInput {
  prompt: string;
  /** Appended to the default system prompt (e.g. loop guardrails). */
  systemPromptAppend?: string;
  /** Explicit tool allow-list → `claude -p --allowedTools`. */
  allowedTools?: string[];
  /** → `claude -p --permission-mode`. Default "dontAsk" (never hangs unattended). */
  permissionMode?: "dontAsk" | "acceptEdits" | "plan";
  /** Per-step backstop → `claude -p --max-turns`. */
  maxTurns?: number;
  /** Working directory for this invocation (usually a worktree). */
  cwd: string;
  /** Best-effort context continuity. Allowed to be stale/missing (SPEC §4). */
  sessionId?: string;
  /** Model alias → `claude -p --model` (e.g. "opus", "sonnet"). */
  model?: string;
  /** Abort signal for cancellation/timeout. */
  signal?: AbortSignal;
}

export interface RunStepResult {
  /** Raw assistant text. Structured-output parsing is the engine's job. */
  text: string;
  sessionId?: string;
  usage: Usage;
  /** Cost estimate (for caps, NOT billing — SPEC §4). */
  costUsd: number;
  stopReason: StopReason;
  /** Present when stopReason === "limit". */
  limitClass?: LimitClass;
  /** Raw, human-formatted reset string if the limit message carried one
   *  (e.g. "resets 3:45pm"). Parsed best-effort + clamped by limits.ts. */
  resetText?: string;
  /** Driver-specific raw envelope, for the journal. */
  raw?: unknown;
}

export interface Driver {
  readonly name: string;
  runStep(input: RunStepInput): Promise<RunStepResult>;
}

// ────────────────────────────── Config (loop.yaml) ──────────────────────────────

export interface LoopCaps {
  maxIters: number;
  /** Engine-enforced soft tripwire → pause + notify (CLI doesn't enforce budgets). */
  maxBudgetUsd?: number;
  /** Stop after K iterations with no measurable progress. */
  maxNoProgressRounds?: number;
}

export interface ModelRoles {
  worker?: string;
  planner?: string;
  judge?: string;
}

export type Autonomy = "auto" | "propose";

/**
 * A gate is configured in loop.yaml as a single-key object, e.g.
 *   - shell: "npm run verify-cards"
 *   - judge: { rubric: rubric.md, mode: quality }
 *   - no-progress: true
 *   - queue-empty: true
 *   - sentinel: DONE
 * Parsed into { type, spec }.
 */
export interface GateSpec {
  type: string;
  spec: unknown;
}

export interface LoopConfig {
  name: string;
  /** Engine version this loop was authored against. */
  version: number;
  pattern: string;
  model?: ModelRoles;
  caps: LoopCaps;
  worktree?: boolean;
  autonomy?: Autonomy;
  /** Preflight handshake on/off (default off; patterns may force on). */
  preflight?: boolean;
  phases?: string[];
  /** phase name → ordered gates to run in that phase. */
  gates?: Record<string, GateSpec[]>;
  /** Termination conditions, e.g. ["queue_empty", "all_gates_pass"]. */
  done_when?: string[];
  /** Files/dirs (relative to the loop dir) fed to iterations as context. */
  context?: string[];
}

// ────────────────────────────── State (state.json) ──────────────────────────────

export type LoopStatus =
  | "new"
  | "running"
  | "paused"
  | "awaiting_human"
  | "done"
  | "failed";

export interface Lock {
  pid: number;
  host: string;
  /** ISO8601. Stale heartbeats (older than threshold) may be reclaimed. */
  heartbeatAt: string;
}

export interface QueueItem {
  id: string;
  done: boolean;
  [k: string]: unknown;
}

export interface LoopState {
  status: LoopStatus;
  phase: string;
  iter: number;
  costUsd: number;
  noProgressRounds: number;
  /** ISO8601 — earliest time a paused loop should resume. */
  resumeAt: string | null;
  limitClass: LimitClass | null;
  /** Best-effort context continuity; never the basis for durable resume. */
  sessionId: string | null;
  worktreePath: string | null;
  lock: Lock | null;
  /** ISO8601, stamped by the engine on each checkpoint. */
  lastCheckpoint: string | null;
  /** Why we're paused/awaiting (human-readable). */
  awaitingReason: string | null;
  queue: QueueItem[];
  /** Pattern-specific durable scratch state. */
  scratch: Record<string, unknown>;
}

// ────────────────────────────── Journal ──────────────────────────────

export interface JournalEvent {
  ts: string;
  iter: number;
  phase: string;
  event: string;
  costUsd?: number;
  durationMs?: number;
  tools?: string[];
  exit?: string;
  /** Reference to a large blob (full prompt/result) stored under journal/blobs/. */
  blobRef?: string;
  [k: string]: unknown;
}

export interface Journal {
  /** Append one event line (ts/iter/phase auto-filled from context if omitted). */
  append(e: Partial<JournalEvent> & { event: string }): void;
  /** Persist a large string as a blob; returns its blobRef for the event. */
  blob(content: string): string;
  /** All events recorded for this run (for `status`/`tail`/replay). */
  events(): JournalEvent[];
}

// ────────────────────────────── Gates ──────────────────────────────

export type GateVerdict = "pass" | "fail" | "uncertain";

export interface GateResult {
  gate: string;
  verdict: GateVerdict;
  reason: string;
  details?: unknown;
}

export interface Gate {
  readonly type: string;
  /**
   * "objective" gates (tests, queue-empty, sentinel) are authoritative.
   * "judge" gates (subagent review) can confirm done but CANNOT override an
   * objective failure (SPEC §7).
   */
  readonly kind: "objective" | "judge";
  run(spec: unknown, ctx: LoopContext): Promise<GateResult>;
}

// ────────────────────────────── Patterns ──────────────────────────────

export interface PatternStepResult {
  /** Did this iteration make measurable progress? Drives no-progress detection. */
  progressed: boolean;
  note?: string;
}

export interface Pattern {
  readonly name: string;
  /** Optional one-time planning (PLANNING phase). */
  plan?(ctx: LoopContext): Promise<void>;
  /** Optional handshake; returns a gate-style verdict (PREFLIGHT phase). */
  preflight?(ctx: LoopContext): Promise<GateResult>;
  /** One iteration of work (EXECUTING phase). */
  step(ctx: LoopContext): Promise<PatternStepResult>;
  /** Pattern-intrinsic completion check, separate from configured gates. */
  isDone?(ctx: LoopContext): Promise<boolean>;
}

// ────────────────────────────── Runtime context ──────────────────────────────

export type LogFn = (msg: string) => void;

/** Everything a pattern/gate needs at runtime. Passed by the engine. */
export interface LoopContext {
  /** Absolute path to the loop dir (.planning/<name>/). */
  dir: string;
  /** Working dir where edits happen (worktree or repo root). */
  cwd: string;
  config: LoopConfig;
  state: LoopState;
  driver: Driver;
  journal: Journal;
  log: LogFn;
  /** Injectable clock (epoch ms) for deterministic tests. Default Date.now. */
  now: () => number;
  /**
   * Run a Claude step with engine-owned structured output: if `schema` is given,
   * the engine parses the assistant text, validates, and retries on mismatch.
   * Also accrues cost into state and surfaces limits as a thrown LimitError.
   */
  ask: <T = string>(req: AskRequest<T>) => Promise<AskResult<T>>;
}

export interface AskRequest<T = string> {
  role?: keyof ModelRoles;          // selects model from config.model
  prompt: string;
  systemPromptAppend?: string;
  allowedTools?: string[];
  permissionMode?: RunStepInput["permissionMode"];
  maxTurns?: number;
  /** Zod schema (or any { parse(x):T }) → engine validates + retries. */
  schema?: { parse: (x: unknown) => T };
  /** Max parse/validate retries before giving up (default 2). */
  maxParseRetries?: number;
  /** Continue prior context if a sessionId is available. */
  continueSession?: boolean;
}

export interface AskResult<T = string> {
  value: T;            // parsed (if schema) or raw text
  text: string;        // raw text
  costUsd: number;
  usage: Usage;
}

// ────────────────────────────── Errors ──────────────────────────────

/** Thrown by the engine's `ask` when a usage limit is hit; runLoop catches it
 *  to drive the pause/resume/await-human flow (SPEC §11). */
export class LimitError extends Error {
  constructor(
    public limitClass: LimitClass,
    public resetText?: string,
  ) {
    super(`usage limit hit: ${limitClass}${resetText ? ` (${resetText})` : ""}`);
    this.name = "LimitError";
  }
}
