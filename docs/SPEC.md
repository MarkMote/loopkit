# Loopkit — Spec

A personal, cross-project toolkit for orchestrating Claude Code in durable loops.

> **Status:** v0 implemented. This repo is the engine; install it once per machine and invoke it
> from any project. Per-run state lives in each target repo under `.planning/<loop-name>/`.

---

## 0. One-paragraph summary

Loopkit lets you (or Claude) describe a long-running job once, then run it headlessly as a
**checkpointed loop** that plans, executes, validates against gates, and either finishes or
pauses for a human — surviving rate-limit/credit resets for hours or days. It is built from a
small, stable **engine** plus a growing library of **patterns** (ralph, actor-critic, fan-out,
parallel-vote, supervised). Each loop instance is a tiny, reviewable folder of declarative
config. The guiding principle: **simple core, capability through composition.**

---

## 1. Philosophy & principles

Think of it less as "calling an LLM" and more as **a tiny distributed OS where the workers
speak natural language.** Everything below follows from that.

1. **Simple core, compose for power.** Complexity is a cost. The engine stays small; capability
   comes from composing patterns and gates, not from engine features.
2. **Files are memory.** Every iteration starts fresh. Durable state lives in files
   (`state.json`, `spec.md`, `context/`), never only in conversation history. **The resume
   contract is "reconstruct from files," not from a session id** (see §4, §11).
3. **State machine, not a `while` blob.** Explicit phases (`PLANNING → EXECUTING → VALIDATING …`)
   make runs debuggable and resumable.
4. **Separate planning from execution.** A planner decides; workers do. Different calls,
   often different prompts/models.
5. **Cheap workers, expensive planner.** Many small focused agents beat one giant agent.
   Ten 5-minute agents usually beat one 50-minute agent holding everything in its head.
6. **Validation > another generation pass.** A gate that checks is worth more than re-rolling.
7. **Idempotent & restartable.** Any iteration may run twice or be killed mid-flight. Work is
   checkpointed; re-running continues, it doesn't duplicate.
8. **Structured outputs at boundaries.** Decisions Claude hands back to the engine are JSON —
   but with the CLI driver this is **best-effort: parse + validate + retry**, not guaranteed.
9. **Explicit guardrails.** Tools, paths, and git actions are allow-listed. The default posture
   is restrictive; loops earn capability.
10. **Smaller prompts, more examples.** Short prompts with concrete examples beat long
    instruction walls. Examples are first-class assets in a loop folder.

**When NOT to use a loop** (the guide must say this): one-shot tasks, anything an in-session
`Workflow` fan-out or a single agent handles in one turn, or work whose "done" can't be checked.
A loop adds failure modes; only pay for them when the horizon is long or the run must survive
restarts.

---

## 2. Architecture — three layers + a guide

```
~/.claude/loopkit/                 GLOBAL ENGINE (rarely changes; versioned)
  runtime/
    runLoop.ts        the loop: phase machine, checkpoint, caps, gate-runner
    driver.ts         pluggable Claude invocation — v0: CliDriver only (§4)
    state.ts          load/save state.json + loop.yaml; atomic writes; lock/heartbeat
    journal.ts        append-only JSONL event log
    limits.ts         rate-limit/credit classification, backoff, pause/resume — see §11
    worktree.ts       create/reattach/cleanup git worktrees; commit-own-paths helper
  patterns/           parametrized loop SHAPES (each ships a toy + smoke test) — see §8
    ralph.ts  actor-critic.ts  fanout.ts  parallel-vote.ts  supervised.ts
  gates/              composable pass/fail/uncertain checks — see §7
    shell.ts  judge.ts  sentinel.ts  queue-empty.ts  no-progress.ts
  cli.ts              `loopkit run|status|tail|stop|new <dir>`  ← single entrypoint
  GUIDE.md            authoring guide for Claude (conventions, recipes, checklists) — see §15
  examples/           toy loops that double as smoke tests — see §16
  SPEC.md             this document

<repo>/.planning/<loop-name>/      PER-RUN STATE (lives with the work)
  loop.yaml           pattern + caps + gates + phases   (committed, reviewable)
  spec.md             the declarative goal + scope/out-of-scope/assumptions (committed)
  context/            reference files fed to iterations (committed)
  state.json          mutable runtime: phase, iter, cost, status, lock, worktree path, resumeAt
  journal/*.jsonl     append-only event log + full prompt/result blobs (gitignored)
  artifacts/          worker outputs, isolated per worker to avoid races (gitignored)
```

- **Engine** is generic — knows nothing about any task. Stable; changes are versioned (§5).
- **Patterns** are loop shapes. Adding one is additive — never edits the engine or live loops.
- **Loop instance** = `loop.yaml` + `spec.md`. *This is the artifact Claude proposes for review.*
- **Guide** is how Claude assembles instances correctly and follows conventions.

Engine lives in `~/.claude` (synced everywhere). State lives in the target repo so a loop's
config/spec/context are version-controlled next to the work; verbose logs are gitignored.

---

## 3. Relationship to existing tools

| Tool | Scope | Loopkit's relation |
|---|---|---|
| `Workflow` tool | fan-out *within one Claude turn* | Loopkit may *call* it inside an iteration; not a replacement |
| `/loop` skill | recurring prompt on interval, session-bound | Loopkit is the durable, many-turn, restartable layer; can be *driven* by a `/loop` resumer (deferred, §17) |
| subagents (`Agent`) | parallelism within a turn | Patterns use them; Loopkit adds durability + gates across turns |

Loopkit is the **outer, durable** layer. It composes the others; it does not reinvent them.

---

## 4. The driver abstraction (no API key)

The single most important constraint: **runs on the Claude Code subscription/enterprise login,
never an API key.** Cost is bounded by plan credits; the loop must be **robust to hitting those
limits** (pause + resume across hours/days, §11).

**v0 driver: `CliDriver` only.** It spawns `claude -p --output-format json` and uses the
existing logged-in Claude Code subscription — the one path *known* to run without an API key.
(`SdkDriver`, the TS Agent SDK, is **deferred to "later / API-key mode"** — sources conflict on
whether the SDK can use the subscription login, and it doesn't matter for v0 since CliDriver is
safe. We only revisit it if we want SDK features and can verify its auth empirically.)

`Driver` interface (one method the engine depends on):

```ts
interface Driver {
  runStep(input: {
    prompt: string;
    systemPromptAppend?: string;
    allowedTools: string[];                 // explicit allow-list → claude -p --allowedTools
    permissionMode: "dontAsk" | "acceptEdits" | "plan";   // → claude -p --permission-mode
    maxTurns?: number;                      // → claude -p --max-turns (per-step backstop)
    cwd: string;                            // usually a worktree
    sessionId?: string;                     // BEST-EFFORT context optimization only (see below)
    schema?: object;                        // engine parses+validates+retries (CLI ≠ guaranteed)
  }): Promise<{
    result: unknown;                        // validated JSON if schema given+parses, else text
    sessionId: string;
    usage: Usage;
    costUsd: number;                        // from result JSON; estimate, for caps not billing
    stopReason: "success" | "max_turns" | "error" | "limit";
    limitClass?: "request" | "session" | "weekly" | "credit_exhausted";  // when stopReason=limit
    raw: unknown;
  }>;
}
```

**Things the CLI does NOT do for us (engine must own them):**
- **Budget cap** — there is no CLI budget enforcement. The engine sums `costUsd` across steps
  and enforces `maxBudgetUsd` itself (soft tripwire → pause + notify).
- **Guaranteed structured output** — `--output-format json` is an *envelope*; the model's answer
  is still text. The engine parses, validates against `schema`, and retries on mismatch.
- **Session durability** — `--resume <id>` is local JSONL under `~/.claude/projects/<proj>/`,
  directory-scoped, ~30-day cleanup, not synced. So **`sessionId` is a best-effort context
  optimization, allowed to be stale/missing.** Durable resume = reconstruct from `state.json` +
  `spec.md` + `context/` (Principle #2). This is what makes restart-after-days and other-machine
  runs work.

---

## 5. State model & file conventions

**`loop.yaml`** (declarative, committed, the thing you review):
```yaml
name: verb-object-rewrites
version: 1                      # engine version this was authored against
pattern: actor-critic          # which shape from patterns/
model: { worker: sonnet, planner: opus, judge: opus }   # → claude -p --model per role
caps:
  maxIters: 40
  maxBudgetUsd: 15             # engine-enforced soft tripwire → pause + notify
  maxNoProgressRounds: 3
worktree: true                 # run in isolated git worktree
autonomy: propose              # auto | propose  (see §12)
preflight: true                # handshake on/off per loop (default off for ralph) (§6)
phases: [planning, executing, validating]
gates:
  validating:
    - shell: "npm test"
    - judge: { rubric: rubric.md, mode: quality }   # demanding reviewer (§14)
done_when:
  - queue_empty
  - all_gates_pass
context: [context/, spec.md]
```

**`state.json`** (mutable runtime, atomic writes):
```json
{
  "status": "running|paused|done|failed|awaiting_human",
  "phase": "executing",
  "iter": 7,
  "costUsd": 4.21,
  "noProgressRounds": 0,
  "resumeAt": null,
  "limitClass": null,
  "sessionId": "…",
  "worktreePath": "/…/.worktrees/verb-object-rewrites",
  "lock": { "pid": 12345, "host": "…", "heartbeatAt": "<iso8601>" },
  "lastCheckpoint": "<iso8601, stamped by engine>",
  "queue": [ { "id": "...", "done": false } ]
}
```

- **Lock + heartbeat** prevent two processes (e.g. a resumer firing while a run is alive) from
  operating one loop dir. A stale heartbeat (older than threshold) may be reclaimed.
- **`worktreePath`** persists so a resumer can *reattach* the same worktree across a pause.
- **Engine stamps `lastCheckpoint`** itself (not the caller).
- Convention (project-state-file idea): spec+state together always answer *goal, current plan,
  completed, known issues, next step, constraints* — so any cold iteration reconstructs "where
  we are."

---

## 6. Phase / state machine

```
NEW → PLANNING → [PREFLIGHT] → EXECUTING → VALIDATING → (SUPERVISE) → DONE
                     │             │            │             │
                     │             │            └─ fail ──────┘ (back to EXECUTING w/ feedback)
                     └─ handshake mismatch → re-plan / escalate
   any phase → PAUSED (limit / budget tripwire) → resume (§11)
   any phase → AWAITING_HUMAN (checkpoint gate / credit_exhausted / K uncertains) → resume on approval
   any phase → FAILED (unrecoverable / max backstops)
```

- **PLANNING** — planner decomposes spec into a queue/plan; writes it to state.
- **PREFLIGHT (handshake) — opt-in per loop** (`preflight: true`; default **off for ralph**, on
  for actor-critic/supervised). Worker repeats back its understanding (in-scope / out-of-scope /
  first actions) as JSON; engine checks it against `spec.md`'s declared scope (objective where
  possible, judge otherwise). Mismatch → re-plan or escalate. **Specs aren't enough; we verify
  interpretation before non-trivial work.**
- **EXECUTING** — workers do units of work, write artifacts, checkpoint.
- **VALIDATING** — gates run (§7). Fail → feedback back into EXECUTING (validation loop).
- **SUPERVISE** (optional outer loop) — every N iters an oversight agent re-reads state+journal
  and may: continue / re-plan / update spec / pause / kill. Handles "plans change as we discover
  more." Off for simple loops, on for open-ended ones.
- **PAUSED / AWAITING_HUMAN / FAILED** — see §11, §12.

---

## 7. Gates & termination (the hard part)

A **gate** returns `pass | fail | uncertain` with a reason. Composable; any loop lists which
gates run in which phase. Termination uses a **fixed hierarchy no loop can bypass**:

1. **Objective gates first** — tests (`shell`), `queue_empty`, `sentinel` file. Authoritative.
2. **Judge gates second** — subagent review (optionally rubric-driven, §14), schema'd
   `{verdict, reasons}`, prompted to be skeptical. Can *confirm* done; **cannot override an
   objective failure.**
3. **Hard backstops always** — `maxIters`, `maxBudgetUsd`, `maxNoProgressRounds` (K rounds with
   no measurable progress → stop). End a run regardless of what any agent claims.

**`uncertain` is handled deterministically** (no dangling third state):
- objective gate `uncertain` → treated as **fail**.
- judge gate `uncertain` → retry as feedback; after **K consecutive uncertains → AWAITING_HUMAN**
  (never an infinite "not sure" loop).

Built-in gate types (**v0 ships `shell` + `judge` + `no-progress` + `queue-empty`**; `judge`
covers quality-rubric via a `rubric`/`mode` arg — one gate type, two configs):
- `shell` — run a command; exit 0 = pass.
- `judge` — subagent verdict; `mode: quality` + `rubric:` makes it the demanding reviewer (§14).
- `sentinel` — a file/marker the work writes when truly done.
- `queue-empty` — no undone items remain.
- `no-progress` — diff/metric unchanged across K rounds.

**Why this matters:** "done when a subagent says so" fails both ways — false-done stops early,
false-not-done loops forever. The hierarchy + backstops + `uncertain` mapping make both bounded.

---

## 8. Pattern library

Each pattern is a parametrized shape. **Each ships with a toy example that doubles as a smoke
test** (§16). v0 ships **ralph** and **actor-critic**; the rest are designed-for, added as needed.

| Pattern | Shape | Good for |
|---|---|---|
| **ralph** | same prompt every iter; state reconstructed from files; loop until gate | steady backlogs, content fixes |
| **actor-critic** (coder/reviewer separate) | worker produces → independent critic reviews → revise until critic + gates pass | quality-sensitive code/content |
| **fan-out** | N independent workers on N items, isolated output dirs, merge | reviews, classification, summarization, parallel tasks |
| **parallel-vote / tree-search** | N solutions in parallel → judge ranks → take best (graft runners-up) | wide solution spaces, hard problems |
| **supervised (outer loop)** | any inner pattern + periodic oversight agent that can re-plan / update spec / kill | open-ended work where the plan evolves |

Cross-cutting conventions baked into patterns:
- **Coder ≠ reviewer** — always separate calls/agents.
- **Handshake** — preflight repeat-back (§6) before non-trivial execution (opt-in).
- **Parallel isolation** — concurrent workers write to separate dirs; never edit the same file.

---

## 9. Worktree & concurrency management

- **Default: each loop runs in its own `git worktree`** (`worktree: true`). Eliminates the
  shared-index collision class that has bitten this checkout. Path persisted in `state.json`;
  a resumer **reattaches** the same worktree across a pause.
- **Commit only own paths** — `git commit -m … -- <explicit paths>`. Never `git add -A`,
  never `git add` + commit. Helper in `worktree.ts` enforces it.
- **Never push autonomously.** Pushing is always a human action.
- **Single-writer per loop dir** — lock + heartbeat (§5) ensures one process owns a loop.
- **Fan-out**: worker *i* → `artifacts/worker-i/`. Merge is a deliberate later step, never
  concurrent edits to one file.
- Worktrees auto-cleaned if unchanged; kept if they hold uncommitted work (surfaced in `status`).

---

## 10. Logging & observability

- **Journal**: append-only JSONL under `journal/`, one event per line:
  `{ts, iter, phase, event, costUsd, durationMs, tools, exit, blobRef}`. Full prompts/results
  are stored as **blobs in `journal/blobs/` referenced by `blobRef`** (can be large / contain
  repo content) — the whole `journal/` is **gitignored**. A run is thus **replayable**.
- **CLI**: `loopkit status <dir>` (phase/iter/cost/status/lock at a glance), `loopkit tail <dir>`
  (live journal), `loopkit stop <dir>` (graceful checkpoint + release lock + stop).
- Everything needed to answer "what did it ask, what did it do, what did it cost, why did it
  stop" is in the journal.

---

## 11. Rate-limit & failure handling (durability)

This is what makes Loopkit usable on subscription credits. **Backoff-first**, because there is
**no structured reset-time** from the CLI — reset times appear only inside human-formatted
message strings ("resets 3:45pm"), timezone-ambiguous and often absent.

- **Classify** the limit (`limitClass` on the driver result), because waits differ by orders of
  magnitude:
  | class | typical wait | engine action |
  |---|---|---|
  | `request` (429) | seconds–minutes | in-process backoff, retry |
  | `session` | ~hours | pause durably, `resumeAt` ≈ backoff (clamped) |
  | `weekly` | days | pause durably, long `resumeAt`; never hammer |
  | `credit_exhausted` ("balance too low") | needs a human | **AWAITING_HUMAN + notify**, no backoff |
- **Reset time = optimization, not foundation.** If a reset string is parseable, use it but
  **sanity-clamp** (never trust > N hours out; cap to known cadences ~5h session / weekly).
  Otherwise pure exponential backoff.
- **Pause durably**: write `status: paused` + `resumeAt` + `limitClass`, checkpoint, release
  lock, and **exit cleanly** (don't hold a process for hours/days). Short `request` waits may
  sleep in-process; longer waits exit + resume.
- **Resumer (v0): idempotent `loopkit run` re-invoked by a human or Claude.** `loopkit run` on an
  existing `.planning/<loop>/` resumes from `state.json` (respects `resumeAt`; reattaches
  worktree; acquires lock). Automated resumers (OS cron / self-paced `/loop`) are **deferred**
  (§17) — but because resume is idempotent + file-driven, adding one later is trivial and v0 is
  still durable (it just needs a re-invoke trigger).
- **Restartable across days, and across machines via files**: a fresh checkout with the same
  `.planning/<loop>/` resumes by reconstructing from files (`sessionId` may be stale — fine).
  Cross-machine via `sessionId` is *not* supported; cross-machine via file-reconstruction is.
- **Retries**: transient errors → retry x3 with backoff. Still failing → AWAITING_HUMAN + notify.
  Impossible/unrecoverable → `failed` with partial results kept.
- **Treat the model like an unreliable network service**: assume every call can fail; never lose
  committed progress to a crash.

---

## 12. Invocation & autonomy policy

Both invocation paths, one entrypoint (`cli.ts`):
- **Slash command** `/loop-run <dir>` (skill in `~/.claude/skills/`) — you invoke explicitly.
- **Direct** — Claude runs `loopkit run …` via Bash.

**Autonomy thresholds** (codified in the guide so Claude applies them consistently):

| Tier | Criteria | Claude's action |
|---|---|---|
| **auto** | small, reversible, sandboxed (worktree), low cap (e.g. ≤ a few $ / ≤ N iters), no push | run without asking; report after |
| **propose** | large/long/expensive, touches main app paths, or open-ended | write `loop.yaml`+`spec.md`, **propose for review**, run only on approval |

Default for new/unknown loops is **propose**. Toy examples and clearly-bounded small jobs are
**auto**. Override per loop via `autonomy:` in `loop.yaml`.

---

## 13. Prompt conventions (built-in wisdom)

The guide encodes these; patterns enforce where possible:
- **Small prompts > giant prompts.** Trim ruthlessly.
- **Examples > long instructions** — keep example artifacts in the loop folder.
- **Separate planning from execution** (distinct prompts/phases).
- **Ten 5-min agents > one 50-min agent.** Decompose; keep each worker's context small.
- **Summarize on a schedule** — when context grows, write a summary file, drop old history.
- **Structured outputs** at engine boundaries (schema → parse + validate + retry).
- **Idempotent edits** — "replace section" / "skip if exists", not blind "append".
- **Handshake** — repeat-back understanding before executing (opt-in).

---

## 14. The quality bar (the "stops before great" problem)

Agents check off tasks without caring whether the result is *good* — they build a frontend and
stop before it's a *great* frontend. Countermeasures, first-class in Loopkit:

- **`judge` gate in `mode: quality` with a `rubric.md`**: the rubric defines an explicit,
  demanding standard ("definition of great", not just "done"). The judge is prompted to be a
  **hard-to-satisfy reviewer** — default to "not yet" when uncertain, cite specific deficiencies,
  pass only when the bar is genuinely met. Gaps feed back into EXECUTING.
- **High Definition-of-Done in `spec.md`** — the bar is stated up front, not improvised.
- **Adversarial framing** — the critic's job is to find what's missing, not to bless (pairs with
  actor-critic).
- **Visual work** can plug into a screenshot → vision-critic review loop.

---

## 15. The authoring guide (`GUIDE.md`) — for Claude

The piece that makes Claude reliable at building loops. Contents:
- **Decision tree**: is a loop even the right tool? Which pattern? Which gates?
- **Recipes**: copy-paste skeletons per pattern with the knobs explained.
- **Conventions**: file layout, naming, commit rules, worktree rules, autonomy tiers.
- **Prompt-craft checklist** (§13) and **quality-bar checklist** (§14).
- **Verification rule**: never claim a loop "works" without running its smoke test / showing the
  journal. (Mirrors the project's no-stopping-early / verify-before-claim rules.)
- **Spec-writing checklist**: goal, in/out-of-scope, assumptions, definition-of-done,
  anticipated misinterpretations — and *use the preflight handshake* to confirm interpretation.

---

## 16. Testing strategy

**Non-negotiable: every engine component and pattern ships a toy example that is also a smoke
test**, runnable offline with a **mock driver** (no credits spent):
- `examples/hello-ralph/` — ralph loop appends N lines until `queue_empty`. Verifies: loop runs,
  checkpoints, resumes, terminates.
- `examples/coin-flip-critic/` — actor-critic where the critic rejects until a trivial rubric is
  met. Verifies: worker→critic→revise→pass, and `uncertain`→retry handling.
- `examples/limit-sim/` — mock driver that emits **each `limitClass`** (request/session/weekly/
  credit_exhausted) **and a stale `resumeAt`**. Verifies: backoff vs durable-pause vs
  awaiting-human routing, lock reattach, worktree reattach.
- Gate unit tests: shell / judge / no-progress / queue-empty in isolation; `uncertain` mapping.
- **One** real-driver smoke test behind a flag: confirms `CliDriver` runs on the subscription
  login (no API key) and that `--model` aliases resolve for worker/planner/judge roles.

Goal: `loopkit test` runs green offline; the one credentialed test is opt-in.

---

## 17. Scope: v0 vs later

**v0 — the spine (build first, get it right):**
- `runtime/`: runLoop + phase machine + state (atomic + lock/heartbeat) + journal + caps +
  gate-runner + limits (classify/backoff/durable-pause/resume) + worktree (create/reattach/commit).
- `driver.ts`: **`CliDriver` only**; engine-enforced budget + schema-parse/validate/retry.
- Patterns: **ralph**, **actor-critic**.
- Gates: **shell**, **judge** (incl. quality mode), **no-progress**, **queue-empty**.
- `cli.ts`: `run | status | tail | stop | new`.
- `GUIDE.md`, `/loop-run` skill.
- `examples/`: hello-ralph, coin-flip-critic, limit-sim + gate unit tests. **All green offline.**

**Later (additive, when a real need appears):**
- `SdkDriver` (API-key / SDK-feature mode) — only if SDK auth verified and SDK features wanted.
- Patterns: fan-out, parallel-vote/tree-search, supervised/outer-loop.
- Supervisor oversight agent; automated resumer (cron / self-paced `/loop`).
- Richer observability (web view, cost dashboards).

**Explicitly cut from v0** to keep it simple: no DB (files only), no web UI, no SdkDriver, no
multi-loop global scheduler, no auto-push, no fan-out merge tooling, no automated resumer.

---

## 18. Resolved decisions & remaining unknowns

**Resolved (was open, now decided):**
- **Auth/driver:** CliDriver on subscription login, no API key. SdkDriver deferred. (§4)
- **Budget & structured output:** engine-enforced; CLI enforces neither. (§4)
- **Resume contract:** reconstruct from files; `sessionId` best-effort. (§4, §11)
- **Rate limits:** backoff-first, classify by `limitClass`, reset-time only as clamped
  optimization, credit-exhaustion → human. (§11)
- **Resumer (v0):** idempotent `loopkit run` re-invoked by human/Claude; automation deferred. (§11)
- **`uncertain` gate result:** objective→fail, judge→retry then human after K. (§7)

**Remaining unknowns — verify empirically during v0, don't assume:**
1. Exact `claude -p` error/text shapes per `limitClass` (drives the classifier in `limits.ts`)
   and whether any reset time is ever parseable.
2. That `claude -p --model <alias>` resolves opus/sonnet for all three roles.
3. Enterprise (5k) credit pool: confirm limit/reset semantics match the personal pool.
4. If/when SdkDriver is wanted: does the SDK run on subscription auth or require an API key?
   (Two prior sources conflict; irrelevant to v0.)

---

## 19. First milestone (proving ground)

Toy examples first (§16) — prove the spine end-to-end offline with the mock driver, plus the one
credentialed smoke test for auth. Then a user-provided real task as the first substantive run.
