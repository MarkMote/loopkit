import type { Gate } from "../types.js";
import { shellGate } from "./shell.js";
import { queueEmptyGate } from "./queue-empty.js";
import { sentinelGate } from "./sentinel.js";
import { judgeGate } from "./judge.js";

export const GATES: Record<string, Gate> = {
  [shellGate.type]: shellGate,
  [queueEmptyGate.type]: queueEmptyGate,
  [sentinelGate.type]: sentinelGate,
  [judgeGate.type]: judgeGate,
};

export function getGate(type: string): Gate {
  const g = GATES[type];
  if (!g) throw new Error(`unknown gate type: ${type}`);
  return g;
}

export { shellGate, queueEmptyGate, sentinelGate, judgeGate };
