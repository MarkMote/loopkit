import { readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { LoopConfig, GateSpec } from "./types.js";

/** A gate is authored as a single-key object: `{ shell: "cmd" }` → `{type, spec}`. */
export function parseGateEntry(entry: Record<string, unknown>): GateSpec {
  const keys = Object.keys(entry);
  const type = keys[0];
  if (!type) throw new Error("gate entry has no key");
  return { type, spec: entry[type] };
}

export function normalizeConfig(raw: Record<string, unknown>): LoopConfig {
  const gates: Record<string, GateSpec[]> = {};
  const rawGates = raw.gates as Record<string, unknown[]> | undefined;
  if (rawGates) {
    for (const [phase, list] of Object.entries(rawGates)) {
      gates[phase] = (list ?? []).map((e) =>
        parseGateEntry(e as Record<string, unknown>),
      );
    }
  }
  const caps = (raw.caps ?? {}) as LoopConfig["caps"];
  if (typeof caps.maxIters !== "number") {
    throw new Error("loop.yaml: caps.maxIters is required");
  }
  return {
    name: String(raw.name ?? "unnamed"),
    version: Number(raw.version ?? 1),
    pattern: String(raw.pattern ?? ""),
    model: raw.model as LoopConfig["model"],
    caps,
    worktree: raw.worktree as boolean | undefined,
    autonomy: (raw.autonomy as LoopConfig["autonomy"]) ?? "propose",
    preflight: (raw.preflight as boolean | undefined) ?? false,
    phases: raw.phases as string[] | undefined,
    gates,
    done_when: raw.done_when as string[] | undefined,
    context: raw.context as string[] | undefined,
  };
}

export function loadConfig(dir: string): LoopConfig {
  const raw = YAML.parse(readFileSync(path.join(dir, "loop.yaml"), "utf8")) as
    | Record<string, unknown>
    | null;
  if (!raw || typeof raw !== "object") {
    throw new Error(`loop.yaml in ${dir} is empty or invalid`);
  }
  const cfg = normalizeConfig(raw);
  if (!cfg.pattern) throw new Error("loop.yaml: pattern is required");
  return cfg;
}
