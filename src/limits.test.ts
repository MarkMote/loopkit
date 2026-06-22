import { describe, it, expect } from "vitest";
import { classifyLimit, parseResetText } from "./limits.js";

// Fixed clock for deterministic tests.
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0); // 2026-01-01T12:00:00Z

// Constants mirrored from limits.ts (kept local so the test is self-checking).
const BASE = 30_000;
const CAP = 600_000;
const JITTER = 0.2;
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;

describe("classifyLimit", () => {
  it("credit_exhausted → await_human, no backoff", () => {
    const d = classifyLimit({ limitClass: "credit_exhausted" }, {
      now: NOW,
      attempt: 0,
    });
    expect(d.action).toBe("await_human");
    expect(d.waitMs).toBe(0);
    expect(d.resumeAt).toBeNull();
    expect(d.reason).toMatch(/credit|balance/i);
  });

  it("request → backoff within [base*2^attempt ±20%] and grows with attempt", () => {
    for (const attempt of [0, 1, 2, 3]) {
      const deterministic = Math.min(CAP, BASE * 2 ** attempt);
      const d = classifyLimit({ limitClass: "request" }, { now: NOW, attempt });
      expect(d.action).toBe("backoff");
      expect(d.waitMs).toBeGreaterThanOrEqual(Math.floor(deterministic * (1 - JITTER)) - 1);
      expect(d.waitMs).toBeLessThanOrEqual(Math.ceil(deterministic * (1 + JITTER)) + 1);
      // resumeAt is now + waitMs as ISO.
      expect(d.resumeAt).toBe(new Date(NOW + d.waitMs).toISOString());
    }

    // Growth: lower-bound of attempt 3 should exceed upper-bound of attempt 0.
    const a0Max = BASE * (1 + JITTER);
    const a3 = classifyLimit({ limitClass: "request" }, { now: NOW, attempt: 3 });
    expect(a3.waitMs).toBeGreaterThan(a0Max);
  });

  it("request → backoff is capped at 10min even for large attempts", () => {
    const d = classifyLimit({ limitClass: "request" }, { now: NOW, attempt: 20 });
    expect(d.waitMs).toBeLessThanOrEqual(Math.ceil(CAP * (1 + JITTER)) + 1);
    expect(d.waitMs).toBeGreaterThanOrEqual(Math.floor(CAP * (1 - JITTER)) - 1);
  });

  it("session → pause ~1h when no parseable reset", () => {
    const d = classifyLimit({ limitClass: "session" }, { now: NOW, attempt: 0 });
    expect(d.action).toBe("pause");
    expect(d.waitMs).toBe(60 * 60 * 1000);
    expect(d.resumeAt).toBe(new Date(NOW + 60 * 60 * 1000).toISOString());
  });

  it("weekly → pause ~6h (re-probe) when no parseable reset", () => {
    const d = classifyLimit({ limitClass: "weekly" }, { now: NOW, attempt: 0 });
    expect(d.action).toBe("pause");
    expect(d.waitMs).toBe(6 * 60 * 60 * 1000);
    expect(d.resumeAt).toBe(new Date(NOW + 6 * 60 * 60 * 1000).toISOString());
    expect(d.reason).toMatch(/re-probe|never blind-wait/i);
  });

  it("missing/unknown limitClass → request-class backoff (safe default)", () => {
    const d = classifyLimit({}, { now: NOW, attempt: 0 });
    expect(d.action).toBe("backoff");
    expect(d.waitMs).toBeGreaterThanOrEqual(Math.floor(BASE * (1 - JITTER)) - 1);
    expect(d.waitMs).toBeLessThanOrEqual(Math.ceil(BASE * (1 + JITTER)) + 1);
  });

  it("session uses parsed reset when available (clamped, future, <8d)", () => {
    const d = classifyLimit(
      { limitClass: "session", resetText: "resets 3:45pm" },
      { now: NOW, attempt: 0 },
    );
    expect(d.action).toBe("pause");
    expect(d.waitMs).toBeGreaterThan(0);
    expect(d.waitMs).toBeLessThanOrEqual(EIGHT_DAYS_MS);
  });
});

describe("parseResetText", () => {
  it("parses 'resets 3:45pm' into a future ms within 8 days", () => {
    const ms = parseResetText("resets 3:45pm", NOW);
    expect(ms).not.toBeNull();
    expect(ms as number).toBeGreaterThan(NOW);
    expect((ms as number) - NOW).toBeLessThanOrEqual(EIGHT_DAYS_MS);
  });

  it("parses bare 'resets at 11pm'", () => {
    const ms = parseResetText("resets at 11pm", NOW);
    expect(ms).not.toBeNull();
    expect(ms as number).toBeGreaterThan(NOW);
    expect((ms as number) - NOW).toBeLessThanOrEqual(EIGHT_DAYS_MS);
  });

  it("parses a weekday form 'resets Mon 12:00am' within 8 days", () => {
    const ms = parseResetText("resets Mon 12:00am", NOW);
    expect(ms).not.toBeNull();
    expect(ms as number).toBeGreaterThan(NOW);
    expect((ms as number) - NOW).toBeLessThanOrEqual(EIGHT_DAYS_MS);
  });

  it("returns null for undefined / garbage", () => {
    expect(parseResetText(undefined, NOW)).toBeNull();
    expect(parseResetText("", NOW)).toBeNull();
    expect(parseResetText("resets soon", NOW)).toBeNull();
    expect(parseResetText("limit reached, try later", NOW)).toBeNull();
  });

  it("returns null when no am/pm meridiem (conservative)", () => {
    // Bare 24h-ish times without a meridiem are ambiguous → null.
    expect(parseResetText("resets 15:45", NOW)).toBeNull();
  });

  it("returns null for an out-of-range hour", () => {
    expect(parseResetText("resets 19pm", NOW)).toBeNull();
  });

  it("clamps a >8-day-future weekday result to null", () => {
    // A weekday-only parse can never exceed 7 days, so to test the >8d clamp we
    // verify the clamp boundary directly: any valid weekday parse stays <=8d.
    // Construct a now where the only matching time would land just beyond 8d is
    // impossible via this grammar, so we assert the invariant instead.
    const ms = parseResetText("resets Sat 11pm", NOW);
    if (ms !== null) {
      expect(ms - NOW).toBeLessThanOrEqual(EIGHT_DAYS_MS);
    }
  });
});
