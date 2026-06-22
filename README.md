# Loopkit

Durable, headless **Claude Code loop orchestration**. Describe a long-running job once; it runs
as a checkpointed loop that plans → executes → validates against gates, surviving rate-limit /
credit resets for hours or days. Runs on your Claude Code **subscription login (no API key)**.

- **Design & rationale:** [`docs/SPEC.md`](./docs/SPEC.md).
- **Authoring guide (for Claude):** [`GUIDE.md`](./GUIDE.md).

## Quick start

Requires Node 22+ and the [Claude Code](https://claude.com/claude-code) CLI logged in
(subscription or enterprise — no API key needed).

```bash
git clone https://github.com/MarkMote/loopkit.git
cd loopkit && npm install        # one-time
npm test                         # 49 offline tests (mock driver, no credits)
npm link                         # optional: global `loopkit` command

# author + run a loop in any repo:
loopkit new my-job --pattern ralph
#   edit .planning/my-job/spec.md and loop.yaml
loopkit run    .planning/my-job
loopkit status .planning/my-job
loopkit tail   .planning/my-job
```

Without `npm link`, invoke via `node /path/to/loopkit/bin/loopkit.mjs <command>`.

## What's in v0

- **Engine** (`src/runtime` + `runLoop.ts`): phase machine, atomic state + single-writer lock,
  JSONL journal, caps, gate-runner, limit classify/backoff/durable-pause/resume, worktrees.
- **Driver**: `CliDriver` (`claude -p`, subscription auth) + `MockDriver` (offline tests).
- **Patterns**: `ralph`, `actor-critic`.
- **Gates**: `shell`, `judge` (incl. quality mode), `queue-empty`, `sentinel` + `no-progress`
  backstop.
- **CLI**: `run | status | tail | stop | new`.
- **Examples = smoke tests**: `hello-ralph`, `coin-flip-critic`, `limit-sim`.

## Key invariants

- No API key — subscription login only; robust to limit resets (pause + resume across days).
- Resume reconstructs from files, not session ids.
- Worktree per loop; commit only explicit paths; **never push autonomously**.
- Termination hierarchy: objective gates → judge gates → hard backstops (un-bypassable).

## Live driver check (opt-in, spends a few cents)

```bash
LOOPKIT_LIVE=1 npx vitest run src/drivers/cli.live.test.ts
```
Confirms `claude -p` runs on the subscription with no API key.
