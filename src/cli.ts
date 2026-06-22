import {
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { loadState } from "./state.js";
import { openJournal } from "./journal.js";
import { runLoop } from "./runLoop.js";
import { CliDriver } from "./drivers/cli.js";

function usage(): never {
  console.error(
    `loopkit — durable Claude Code loop orchestration

Usage:
  loopkit run <dir> [--force-resume]   run/resume a loop in <dir> (a .planning/<name>/ folder)
  loopkit status <dir>                 show phase / iter / cost / status
  loopkit tail <dir> [n]               show the last n journal events (default 20)
  loopkit stop <dir>                   request a graceful stop (writes STOP)
  loopkit new <name> [--pattern p]     scaffold .planning/<name>/ with loop.yaml + spec.md
`,
  );
  process.exit(2);
}

function resolveDir(d: string): string {
  return path.resolve(process.cwd(), d);
}

async function cmdRun(dir: string, force: boolean) {
  const result = await runLoop(dir, {
    driver: new CliDriver(),
    log: (m) => console.error(m),
    ignoreResumeAt: force,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "failed") process.exit(1);
}

async function cmdStatus(dir: string) {
  const state = await loadState(dir);
  let name = "?";
  let pattern = "?";
  try {
    const cfg = loadConfig(dir);
    name = cfg.name;
    pattern = cfg.pattern;
  } catch {
    /* config may not exist yet */
  }
  console.log(
    JSON.stringify(
      {
        name,
        pattern,
        status: state.status,
        phase: state.phase,
        iter: state.iter,
        costUsd: Number(state.costUsd.toFixed(4)),
        queue: `${state.queue.filter((i) => i.done).length}/${state.queue.length} done`,
        noProgressRounds: state.noProgressRounds,
        resumeAt: state.resumeAt,
        limitClass: state.limitClass,
        awaitingReason: state.awaitingReason,
        lock: state.lock,
        lastCheckpoint: state.lastCheckpoint,
      },
      null,
      2,
    ),
  );
}

function cmdTail(dir: string, n: number) {
  const journal = openJournal(dir, () => ({ iter: 0, phase: "" }), () => Date.now());
  const events = journal.events();
  for (const e of events.slice(-n)) {
    const extra = { ...e } as Record<string, unknown>;
    delete extra.ts;
    delete extra.iter;
    delete extra.phase;
    delete extra.event;
    console.log(
      `[${e.ts}] i${e.iter} ${e.phase} ${e.event} ${JSON.stringify(extra)}`,
    );
  }
}

function cmdStop(dir: string) {
  writeFileSync(path.join(dir, "STOP"), "stop requested\n");
  console.log(`stop requested for ${dir} (takes effect before the next iteration)`);
}

function cmdNew(name: string, pattern: string) {
  const dir = resolveDir(path.join(".planning", name));
  if (existsSync(path.join(dir, "loop.yaml"))) {
    console.error(`loop already exists: ${dir}`);
    process.exit(1);
  }
  mkdirSync(path.join(dir, "context"), { recursive: true });
  const loopYaml = `name: ${name}
version: 1
pattern: ${pattern}
model: { worker: sonnet, planner: opus, judge: opus }
caps:
  maxIters: 20
  maxBudgetUsd: 10
  maxNoProgressRounds: 3
worktree: true
autonomy: propose
preflight: ${pattern === "actor-critic"}
gates:
  validating:
    - judge: { mode: quality }
done_when:
  - pattern_done
  - all_gates_pass
context: [context/, spec.md]
`;
  const specMd = `# ${name}

## Goal
<what "done" looks like, concretely>

## In scope
-

## Out of scope
-

## Assumptions
-

## Definition of done (the bar)
- All objective gates pass (tests, etc.)
- A demanding reviewer would call this great, not merely adequate
`;
  writeFileSync(path.join(dir, "loop.yaml"), loopYaml);
  writeFileSync(path.join(dir, "spec.md"), specMd);
  console.log(`created ${dir}\n  edit spec.md + loop.yaml, then: loopkit run ${path.relative(process.cwd(), dir)}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const pos = rest.filter((a) => !a.startsWith("--"));

  switch (cmd) {
    case "run":
      if (!pos[0]) usage();
      await cmdRun(resolveDir(pos[0]), flags.has("--force-resume"));
      break;
    case "status":
      if (!pos[0]) usage();
      await cmdStatus(resolveDir(pos[0]));
      break;
    case "tail":
      if (!pos[0]) usage();
      cmdTail(resolveDir(pos[0]), pos[1] ? Number(pos[1]) : 20);
      break;
    case "stop":
      if (!pos[0]) usage();
      cmdStop(resolveDir(pos[0]));
      break;
    case "new": {
      if (!pos[0]) usage();
      const pIdx = rest.indexOf("--pattern");
      const pattern = pIdx >= 0 ? rest[pIdx + 1] ?? "ralph" : "ralph";
      cmdNew(pos[0], pattern);
      break;
    }
    default:
      usage();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
