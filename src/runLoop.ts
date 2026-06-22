import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  Driver,
  GateResult,
  LoopConfig,
  LoopContext,
  LoopState,
  LoopStatus,
  Pattern,
} from "./types.js";
import { LimitError } from "./types.js";
import { loadConfig } from "./config.js";
import {
  acquireLock,
  checkpoint,
  heartbeat,
  loadState,
  releaseLock,
} from "./state.js";
import { openJournal } from "./journal.js";
import { makeAsk } from "./ask.js";
import { getPattern } from "./patterns/index.js";
import { getGate } from "./gates/index.js";
import { classifyLimit } from "./limits.js";
import { ensureWorktree, findRepoRoot } from "./worktree.js";

export interface RunLoopDeps {
  driver: Driver;
  now?: () => number;
  log?: (m: string) => void;
  /** Ignore a pending resumeAt (force resume now). */
  ignoreResumeAt?: boolean;
}

export interface RunLoopResult {
  status: LoopStatus;
  iter: number;
  costUsd: number;
  reason: string;
}

function safeRepoRoot(dir: string): string | null {
  try {
    return findRepoRoot(dir);
  } catch {
    return null;
  }
}

export async function runLoop(
  dir: string,
  deps: RunLoopDeps,
): Promise<RunLoopResult> {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const config = loadConfig(dir);
  let state = await loadState(dir);

  const lock = await acquireLock(dir, state, { now: now() });
  if (!lock.ok) {
    return {
      status: state.status,
      iter: state.iter,
      costUsd: state.costUsd,
      reason: `locked by another process: ${lock.reason}`,
    };
  }
  state = lock.state;

  const ret = (status: LoopStatus, reason: string): RunLoopResult => ({
    status,
    iter: state.iter,
    costUsd: state.costUsd,
    reason,
  });

  try {
    // Terminal / waiting states: don't run.
    if (state.status === "done" || state.status === "failed") {
      return ret(state.status, "already terminal");
    }
    if (state.status === "awaiting_human") {
      return ret("awaiting_human", state.awaitingReason ?? "awaiting human");
    }
    if (
      state.status === "paused" &&
      state.resumeAt &&
      !deps.ignoreResumeAt &&
      now() < Date.parse(state.resumeAt)
    ) {
      return ret("paused", `not yet — resumeAt ${state.resumeAt}`);
    }

    // Working directory: a worktree (isolated) or the repo root.
    let cwd: string;
    if (config.worktree) {
      const repoRoot = findRepoRoot(dir);
      const wt = await ensureWorktree(repoRoot, config.name);
      cwd = wt.path;
      state.worktreePath = wt.path;
    } else {
      cwd = safeRepoRoot(dir) ?? path.resolve(dir);
    }

    const journal = openJournal(
      dir,
      () => ({ iter: state.iter, phase: state.phase }),
      now,
    );
    const pattern = getPattern(config.pattern);
    const ask = makeAsk({ driver: deps.driver, config, state, journal, cwd });
    const ctx: LoopContext = {
      dir,
      cwd,
      config,
      state,
      driver: deps.driver,
      journal,
      log,
      now,
      ask,
    };

    // A fresh run clears any prior stop request.
    const stopFile = path.join(dir, "STOP");
    if (existsSync(stopFile)) rmSync(stopFile);

    state.status = "running";
    state.resumeAt = null;
    state.limitClass = null;
    journal.append({ event: "run_start", pattern: config.pattern });
    log(`loopkit: ${config.name} (${config.pattern}) starting at iter ${state.iter}`);

    let result: RunLoopResult | null = null;

    while (!result) {
      // ── Graceful stop (loopkit stop writes a STOP file) ──
      if (existsSync(stopFile)) {
        rmSync(stopFile);
        state.status = "paused";
        state.awaitingReason = "stopped by user";
        result = ret("paused", "stop requested");
        break;
      }

      // ── Backstops (un-bypassable) ──
      if (state.iter >= config.caps.maxIters) {
        result = ret("failed", `hit maxIters (${config.caps.maxIters})`);
        state.status = "failed";
        break;
      }
      if (
        config.caps.maxBudgetUsd != null &&
        state.costUsd >= config.caps.maxBudgetUsd
      ) {
        state.status = "awaiting_human";
        state.awaitingReason = `budget tripwire: $${state.costUsd.toFixed(2)} ≥ $${config.caps.maxBudgetUsd}`;
        result = ret("awaiting_human", state.awaitingReason);
        break;
      }
      if (
        config.caps.maxNoProgressRounds != null &&
        state.noProgressRounds >= config.caps.maxNoProgressRounds
      ) {
        state.status = "failed";
        result = ret("failed", `no progress for ${state.noProgressRounds} rounds`);
        break;
      }

      try {
        // ── PLANNING (once) ──
        if (!state.scratch.__planned && pattern.plan) {
          state.phase = "planning";
          await pattern.plan(ctx);
        }
        state.scratch.__planned = true;

        // ── PREFLIGHT (opt-in, once) ──
        if (config.preflight && pattern.preflight && !state.scratch.__preflighted) {
          state.phase = "preflight";
          const pf = await pattern.preflight(ctx);
          journal.append({ event: "preflight", verdict: pf.verdict, reason: pf.reason });
          if (pf.verdict === "fail") {
            state.status = "awaiting_human";
            state.awaitingReason = `preflight failed: ${pf.reason}`;
            result = ret("awaiting_human", state.awaitingReason);
            break;
          }
          if (pf.verdict === "uncertain") {
            const c = ((state.scratch.__pfUncertain as number) ?? 0) + 1;
            state.scratch.__pfUncertain = c;
            if (c >= 2) {
              state.status = "awaiting_human";
              state.awaitingReason = "preflight uncertain twice";
              result = ret("awaiting_human", state.awaitingReason);
              break;
            }
          } else {
            state.scratch.__preflighted = true;
          }
        }

        // ── EXECUTING ──
        state.phase = "executing";
        const stepRes = await pattern.step(ctx);
        state.iter++;
        state.noProgressRounds = stepRes.progressed ? 0 : state.noProgressRounds + 1;
        state.scratch.__limitAttempt = 0; // a successful step clears backoff
        journal.append({
          event: "step",
          progressed: stepRes.progressed,
          note: stepRes.note,
        });

        // ── VALIDATING ──
        state.phase = "validating";
        const term = await evaluateDone(config, ctx, pattern);
        journal.append({ event: "validate", done: term.done, reason: term.reason });
        await checkpoint(dir, state, now());
        await heartbeat(dir, state, now());

        if (term.done) {
          state.status = "done";
          result = ret("done", "all done conditions met");
        } else if (term.escalate) {
          state.status = "awaiting_human";
          state.awaitingReason = term.reason;
          result = ret("awaiting_human", term.reason);
        }
      } catch (e) {
        if (e instanceof LimitError) {
          const attempt = (state.scratch.__limitAttempt as number) ?? 0;
          const decision = classifyLimit(
            { limitClass: e.limitClass, resetText: e.resetText },
            { now: now(), attempt },
          );
          journal.append({
            event: "limit",
            limitClass: e.limitClass,
            action: decision.action,
            resumeAt: decision.resumeAt,
          });
          state.limitClass = e.limitClass;
          if (decision.action === "await_human") {
            state.status = "awaiting_human";
            state.awaitingReason = `usage limit needs a human: ${e.message}`;
            result = ret("awaiting_human", state.awaitingReason);
          } else {
            // Durable pause: persist resumeAt and exit cleanly; a resumer
            // re-invokes `loopkit run` after the wait (SPEC §11).
            state.status = "paused";
            state.resumeAt = decision.resumeAt;
            state.scratch.__limitAttempt = attempt + 1;
            result = ret(
              "paused",
              `${decision.action} until ${decision.resumeAt}: ${decision.reason}`,
            );
          }
        } else {
          throw e;
        }
      }
    }

    journal.append({
      event: "run_end",
      status: result.status,
      reason: result.reason,
    });
    log(`loopkit: ${config.name} → ${result.status} (${result.reason})`);
    await checkpoint(dir, state, now());
    return result;
  } finally {
    await releaseLock(dir, state);
  }
}

// ─────────────────────── termination evaluation ───────────────────────

interface TermResult {
  done: boolean;
  escalate: boolean;
  reason: string;
  gateResults: GateResult[];
}

function defaultTokens(config: LoopConfig, pattern: Pattern): string[] {
  if (config.done_when && config.done_when.length) return config.done_when;
  const tokens: string[] = [];
  if (pattern.isDone) tokens.push("pattern_done");
  if (config.gates?.["validating"]?.length) tokens.push("all_gates_pass");
  return tokens.length ? tokens : ["pattern_done"];
}

async function evaluateDone(
  config: LoopConfig,
  ctx: LoopContext,
  pattern: Pattern,
): Promise<TermResult> {
  const tokens = defaultTokens(config, pattern);
  const gateResults: GateResult[] = [];
  const failed: string[] = [];
  let escalate = false;

  for (const token of tokens) {
    if (token === "queue_empty") {
      const pending = ctx.state.queue.filter((i) => !i.done).length;
      const ok = ctx.state.queue.length > 0 && pending === 0;
      if (!ok) failed.push(`queue: ${pending} pending`);
    } else if (token === "pattern_done") {
      const ok = pattern.isDone ? await pattern.isDone(ctx) : true;
      if (!ok) failed.push("pattern not done");
    } else if (token === "all_gates_pass") {
      const r = await runValidatingGates(config, ctx);
      gateResults.push(...r.results);
      if (!r.done) failed.push(r.reason);
      if (r.escalate) escalate = true;
    } else if (token.startsWith("sentinel:")) {
      const g = getGate("sentinel");
      const r = await g.run(token.slice("sentinel:".length), ctx);
      gateResults.push(r);
      if (r.verdict !== "pass") failed.push(r.reason);
    } else {
      failed.push(`unknown done_when token: ${token}`);
    }
  }

  return {
    done: failed.length === 0,
    escalate,
    reason: failed.length ? failed.join("; ") : "all conditions met",
    gateResults,
  };
}

/** Objective gates first (authoritative); judge gates can't override them. */
async function runValidatingGates(
  config: LoopConfig,
  ctx: LoopContext,
): Promise<{ done: boolean; escalate: boolean; reason: string; results: GateResult[] }> {
  const specs = config.gates?.["validating"] ?? [];
  const results: GateResult[] = [];

  const record = async (gs: { type: string; spec: unknown }) => {
    const g = getGate(gs.type);
    const r = await g.run(gs.spec, ctx);
    results.push(r);
    ctx.journal.append({
      event: "gate",
      gate: r.gate,
      kind: g.kind,
      verdict: r.verdict,
      reason: r.reason,
    });
    return { g, r };
  };

  let objectiveFailed = false;
  for (const gs of specs) {
    if (getGate(gs.type).kind !== "objective") continue;
    const { r } = await record(gs);
    if (r.verdict !== "pass") objectiveFailed = true; // uncertain treated as fail
  }
  if (objectiveFailed) {
    return { done: false, escalate: false, reason: "objective gate failed", results };
  }

  let judgeFailed = false;
  let judgeUncertain = false;
  for (const gs of specs) {
    if (getGate(gs.type).kind !== "judge") continue;
    const { r } = await record(gs);
    if (r.verdict === "fail") judgeFailed = true;
    if (r.verdict === "uncertain") judgeUncertain = true;
  }
  if (judgeFailed) {
    return { done: false, escalate: false, reason: "judge gate failed", results };
  }
  if (judgeUncertain) {
    const c = ((ctx.state.scratch.__judgeUncertain as number) ?? 0) + 1;
    ctx.state.scratch.__judgeUncertain = c;
    return {
      done: false,
      escalate: c >= 2,
      reason: `judge uncertain (${c}×)`,
      results,
    };
  }
  ctx.state.scratch.__judgeUncertain = 0;
  return { done: true, escalate: false, reason: "all gates pass", results };
}
