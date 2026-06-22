/**
 * Loopkit limit-reaction policy.
 *
 * There is NO structured reset-time from the Claude CLI; any reset info is a
 * human-formatted string ("resets 3:45pm"). So backoff is the PRIMARY mechanism
 * and a parsed reset time is only a clamped optimization (SPEC §11).
 *
 * Limit classes drive very different reactions:
 * - request:          per-request 429, seconds–minutes → in-process backoff + retry.
 * - session:          ~hours → durable pause.
 * - weekly:           days → durable pause, re-probe periodically (never blind-wait).
 * - credit_exhausted: needs a human → await-human, NO backoff.
 */

import type { LimitClass } from "./types.js";

export interface LimitDecision {
  action: "backoff" | "pause" | "await_human";
  waitMs: number;
  resumeAt: string | null;
  reason: string;
}

// ────────────────────────────── Backoff / clamp constants ──────────────────────────────

/** Exponential backoff base (request-class): 30s. */
const BACKOFF_BASE_MS = 30_000;
/** Exponential backoff cap (request-class): 10min. */
const BACKOFF_CAP_MS = 600_000;
/** Jitter fraction applied to the deterministic backoff (±20%). */
const BACKOFF_JITTER = 0.2;

/** Default pause when a session limit carries no parseable reset: 1h. */
const SESSION_DEFAULT_MS = 60 * 60 * 1000;
/** Re-probe interval for a weekly limit with no parseable reset: 6h. */
const WEEKLY_DEFAULT_MS = 6 * 60 * 60 * 1000;

/** Reject parsed reset times more than this far in the future (8 days). */
const RESET_MAX_FUTURE_MS = 8 * 24 * 60 * 60 * 1000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ────────────────────────────── Reset-text parsing ──────────────────────────────

const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/**
 * Best-effort parse of human reset strings into an epoch-ms target.
 *
 * Handles:
 *   - "resets 3:45pm"      (h:mm am/pm)
 *   - "resets at 11pm"     (bare Npm/Nam)
 *   - "resets Mon 12:00am" (optional weekday prefix)
 *
 * If only a time-of-day is given, assume the next occurrence of that time at or
 * after `now`. If a weekday is named, target the next such weekday with that time.
 *
 * CLAMP: returns null if the result is in the past relative to `now`, or more
 * than 8 days in the future. Returns null whenever unsure — backoff covers it.
 */
export function parseResetText(
  text: string | undefined,
  now: number,
): number | null {
  if (!text) return null;
  const lower = text.toLowerCase();

  // Match an optional weekday, then a time-of-day with required am/pm meridiem.
  // Examples: "3:45pm", "11pm", "12:00am", "mon 12:00am".
  const weekdayMatch = lower.match(
    /\b(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/,
  );
  const timeMatch = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/);
  if (!timeMatch) return null;

  let hour = Number(timeMatch[1]);
  const minute = timeMatch[2] !== undefined ? Number(timeMatch[2]) : 0;
  const meridiem = timeMatch[3];

  if (
    !Number.isFinite(hour) ||
    hour < 1 ||
    hour > 12 ||
    !Number.isFinite(minute) ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }

  // Convert 12-hour clock to 24-hour.
  if (meridiem === "am") {
    hour = hour === 12 ? 0 : hour;
  } else {
    hour = hour === 12 ? 12 : hour + 12;
  }

  // Build today's candidate in local time, then roll forward.
  const base = new Date(now);
  let target = new Date(now);
  target.setHours(hour, minute, 0, 0);

  if (weekdayMatch) {
    // Resolve target weekday index from the (possibly abbreviated) match.
    const token = weekdayMatch[1] ?? "";
    const targetDow = WEEKDAYS.findIndex((d) => d.startsWith(token.slice(0, 3)));
    if (targetDow < 0) return null;
    let dayDelta = (targetDow - base.getDay() + 7) % 7;
    // If it's the same weekday but the time has already passed, go next week.
    if (dayDelta === 0 && target.getTime() <= now) {
      dayDelta = 7;
    }
    target = new Date(target.getTime() + dayDelta * MS_PER_DAY);
  } else if (target.getTime() <= now) {
    // Time-only: assume the next occurrence at/after now → roll to tomorrow.
    target = new Date(target.getTime() + MS_PER_DAY);
  }

  const targetMs = target.getTime();

  // CLAMP: reject past or implausibly-far-future results.
  if (targetMs <= now) return null;
  if (targetMs - now > RESET_MAX_FUTURE_MS) return null;

  return targetMs;
}

// ────────────────────────────── Classification ──────────────────────────────

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Decide how to react to a usage limit. See module header for class semantics.
 *
 * `opts.attempt` is the zero-based retry count, used only for request-class
 * exponential backoff. `opts.now` is the injectable clock (epoch ms).
 */
export function classifyLimit(
  result: { limitClass?: LimitClass; resetText?: string },
  opts: { now: number; attempt: number },
): LimitDecision {
  const { now, attempt } = opts;
  // Missing/unknown class → treat as request (safe default: short backoff).
  const cls: LimitClass = result.limitClass ?? "request";

  switch (cls) {
    case "credit_exhausted":
      return {
        action: "await_human",
        waitMs: 0,
        resumeAt: null,
        reason:
          "credit exhausted (balance too low): needs a human to add credit; no backoff.",
      };

    case "session": {
      const parsed = parseResetText(result.resetText, now);
      const target = parsed ?? now + SESSION_DEFAULT_MS;
      return {
        action: "pause",
        waitMs: target - now,
        resumeAt: iso(target),
        reason: parsed
          ? `session limit: durable pause until parsed reset ${result.resetText}.`
          : "session limit: durable pause ~1h (no parseable reset time).",
      };
    }

    case "weekly": {
      const parsed = parseResetText(result.resetText, now);
      // Never blind-wait days: if no parseable reset, re-probe in 6h.
      const target = parsed ?? now + WEEKLY_DEFAULT_MS;
      return {
        action: "pause",
        waitMs: target - now,
        resumeAt: iso(target),
        reason: parsed
          ? `weekly limit: durable pause until parsed reset ${result.resetText}.`
          : "weekly limit: re-probe in ~6h (no parseable reset; never blind-wait the full week).",
      };
    }

    case "request":
    default: {
      // Exponential backoff with ±20% jitter.
      const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? attempt : 0;
      const deterministic = Math.min(
        BACKOFF_CAP_MS,
        BACKOFF_BASE_MS * 2 ** safeAttempt,
      );
      const jitterFactor = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER;
      const waitMs = Math.round(deterministic * jitterFactor);
      const target = now + waitMs;
      return {
        action: "backoff",
        waitMs,
        resumeAt: iso(target),
        reason:
          result.limitClass === undefined || result.limitClass === null
            ? `unknown limit class: treating as request-class backoff (attempt ${safeAttempt}).`
            : `request limit (429): exponential backoff + retry (attempt ${safeAttempt}).`,
      };
    }
  }
}
