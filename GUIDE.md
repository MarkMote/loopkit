# Loopkit — Authoring Guide (for Claude)

How to design, propose, run, and verify a durable loop. Read this before building one.
The full design rationale is in [`docs/SPEC.md`](./docs/SPEC.md).

---

## 0. Is a loop even the right tool?

Use a loop ONLY when the work is long-horizon, repetitive, and must survive restarts
(credit/rate-limit resets). Do NOT use a loop for:
- a one-shot task → just do it, or use a `Workflow` fan-out within one turn;
- anything whose "done" can't be checked objectively → make it checkable first.

A loop adds failure modes (state, locking, resume). Only pay for them when the horizon earns it.

---

## 1. The shape of every loop

A loop is a folder: `<repo>/.planning/<name>/`
```
loop.yaml    config (pattern, caps, gates, done_when) — the reviewable artifact
spec.md      goal + in-scope / out-of-scope / assumptions / definition-of-done
context/     reference files fed to iterations
state.json   runtime (engine-owned; you rarely hand-edit it)
journal/     append-only log + blobs (gitignored)
```

Scaffold one: `loopkit new <name> --pattern <ralph|actor-critic>` then edit `spec.md` + `loop.yaml`.

---

## 2. Authoring workflow (what you do when asked for a loop)

1. **Write `spec.md` well.** Goal, explicit **in-scope / out-of-scope**, assumptions, and a
   high **definition of done** (the bar for *great*, not merely *done* — see §6). Anticipate
   misinterpretations and rule them out in writing.
2. **Pick a pattern** (§4) and **gates** (§5).
3. **Set caps** honestly: `maxIters`, `maxBudgetUsd`, `maxNoProgressRounds`.
4. **Propose it** to the user — show the `loop.yaml` and `spec.md`. This is the review artifact.
   Run only after the autonomy policy (§3) says you may.
5. **Run, then verify** (§7). Never claim it worked without the journal/tests.

For non-trivial specs, turn on `preflight: true` so the worker repeats back its understanding
before doing real work (catches spec misinterpretation early).

---

## 3. Autonomy policy (when you may run without asking)

| Tier | Criteria | Action |
|---|---|---|
| **auto** | small, reversible, in a worktree, low cap (≤ a few $ / ≤ ~10 iters), no push | run it, report after |
| **propose** | large/long/expensive, touches protected paths, or open-ended | propose `loop.yaml`+`spec.md`, run on approval |

Default new loops to **propose**. Toy/small bounded jobs are **auto**. Per-loop override via
`autonomy:` in `loop.yaml`. **Never push** from a loop — pushing is always a human action.

---

## 4. Patterns (v0)

- **ralph** — same instruction every iteration; engine holds a queue; each step does the next
  item; terminates on empty queue. For steady backlogs / bulk fixes. Preflight off by default.
  Seed the queue yourself in `state.json`, or let `plan()` decompose `spec.md`.
- **actor-critic** — a worker produces, a SEPARATE critic reviews; feedback loops until the
  critic passes. For quality-sensitive work. The worker is told reviewer feedback can contain
  **false positives** and to judge each point — keep that framing in any custom critic prompt.

Later patterns (fan-out, parallel-vote, supervised) are deferred; add them additively.

---

## 5. Gates & termination

Gates run in the `validating` phase and decide done. The hierarchy is enforced by the engine
and **cannot be bypassed**:
1. **objective** gates (`shell`, `queue-empty`, `sentinel`) are authoritative;
2. **judge** gates (`judge`) can confirm done but never override an objective failure;
3. **backstops** (`maxIters`, `maxBudgetUsd`, `maxNoProgressRounds`) always end the run.

`uncertain` is deterministic: objective→fail; judge→retry, then **awaiting_human** after 2.

Gate reference:
- `shell: "cmd"` — exit 0 = pass. Use for tests / typecheck / lint / any project gate.
- `judge: { mode: quality, rubric: rubric.md }` — demanding subagent review (see §6).
- `queue-empty: true` — no undone queue items.
- `sentinel: DONE` — a marker file the work writes.

`done_when` lists the conditions that must ALL hold, e.g. `[pattern_done, all_gates_pass]`,
`[queue_empty]`, or `[sentinel:DONE]`.

---

## 6. The quality bar — fight "stops before great"

Agents check tasks off before the work is excellent. Counter it:
- Put a high **definition of done** in `spec.md`.
- Add a `judge: { mode: quality, rubric: rubric.md }` gate. The rubric describes *great*, not
  *adequate*; the judge is prompted to default to "not yet" and cite specific gaps.
- Use **actor-critic** so a separate agent must be convinced.

---

## 7. Verification (do not skip)

After a run: `loopkit status <dir>` and `loopkit tail <dir>`. Confirm the real outcome — gates
that actually passed, items actually done, the diff in the worktree. A green HTTP/exit code is
not verification. If the loop claims done but the work is weak, the gates/rubric are too lax —
tighten them, don't wave it through. Mirror the project rules: don't stop early; show work
verbatim.

**Subagent reviews carry false positives.** When you read a critic/judge verdict, evaluate each
finding on its merits — keep the real ones, discard the wrong ones with reasoning. Never obey a
review reflexively (and say so in any prompt that feeds a review to another agent).

---

## 8. Running & ops

```
loopkit run <dir>            run or resume (idempotent; resumes from state.json)
loopkit run <dir> --force-resume   ignore a pending resumeAt
loopkit status <dir>         phase / iter / cost / status / lock / resumeAt
loopkit tail <dir> [n]       last n journal events
loopkit stop <dir>           graceful stop before the next iteration
```

**Durability:** on a usage limit the loop pauses (`status: paused`, `resumeAt` set), releases
its lock, and exits. Re-invoking `loopkit run` after `resumeAt` resumes — by reconstructing from
files, NOT from a session id. A resumer (you, cron, or `/loop`) just needs to re-invoke. Credit
exhaustion → `awaiting_human` (needs a human, no auto-retry).

**Worktrees:** `worktree: true` runs each loop in `<repo>/.loopkit/worktrees/<name>` on branch
`loopkit/<name>`. Commits use explicit paths only; never `git add -A`; never push.

---

## 9. Prompt craft (encode in worker/critic prompts)

- Small prompts beat giant ones. Trim.
- Prefer concrete examples over long instructions (keep example artifacts in `context/`).
- Separate planning from execution.
- Ten small focused agents beat one huge agent — keep each worker's scope tight.
- Summarize when context grows; write a summary file, drop old detail.
- Make worker edits idempotent ("replace section" / "skip if exists").

---

## 10. Conventions / gotchas

- Engine code is TS (ESM, NodeNext) — imports use `.js` extensions. Run via `tsx` (no build).
- `loop.yaml` records `version:` (engine version it was authored against).
- Don't hand-edit `state.json` mid-run (the lock guards single-writer; a stale lock >60s is
  reclaimable).
- The CliDriver's limit-detection is heuristic (SPEC §18.1) — if real limit messages misclassify,
  fix `detectLimit` in `src/drivers/cli.ts` against the observed text.
- All offline tests use the MockDriver and spend no credits; the one live test is opt-in
  (`LOOPKIT_LIVE=1`).
