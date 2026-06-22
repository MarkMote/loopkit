import type { Pattern } from "../types.js";
import { ralphPattern } from "./ralph.js";
import { actorCriticPattern } from "./actor-critic.js";

export const PATTERNS: Record<string, Pattern> = {
  [ralphPattern.name]: ralphPattern,
  [actorCriticPattern.name]: actorCriticPattern,
};

export function getPattern(name: string): Pattern {
  const p = PATTERNS[name];
  if (!p) throw new Error(`unknown pattern: ${name}`);
  return p;
}

export { ralphPattern, actorCriticPattern };
