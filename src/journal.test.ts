import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

import { openJournal } from "./journal.js";

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "loopkit-journal-"));
}

describe("openJournal", () => {
  let dir: string;
  let ctx: { iter: number; phase: string };
  let clock: number;

  const getCtx = () => ctx;
  const now = () => clock;

  beforeEach(() => {
    dir = mkTmp();
    ctx = { iter: 3, phase: "EXECUTING" };
    clock = 1_700_000_000_000; // fixed ms
  });

  it("append auto-fills ts/iter/phase and events() reads it back", () => {
    const j = openJournal(dir, getCtx, now);
    j.append({ event: "step_start" });

    const evs = j.events();
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      event: "step_start",
      iter: 3,
      phase: "EXECUTING",
      ts: new Date(clock).toISOString(),
    });
  });

  it("multiple appends preserve order", () => {
    const j = openJournal(dir, getCtx, now);
    j.append({ event: "a" });
    ctx = { iter: 4, phase: "PLANNING" };
    clock += 1000;
    j.append({ event: "b" });
    clock += 1000;
    j.append({ event: "c" });

    const evs = j.events();
    expect(evs.map((e) => e.event)).toEqual(["a", "b", "c"]);
    // second event picked up the mutated ctx
    expect(evs[1]).toMatchObject({ iter: 4, phase: "PLANNING" });
  });

  it("explicit fields on the event override the auto-filled ones", () => {
    const j = openJournal(dir, getCtx, now);
    j.append({
      event: "override",
      ts: "2099-01-01T00:00:00.000Z",
      iter: 99,
      phase: "CUSTOM",
    });

    const [e] = j.events();
    expect(e).toMatchObject({
      event: "override",
      ts: "2099-01-01T00:00:00.000Z",
      iter: 99,
      phase: "CUSTOM",
    });
  });

  it("blob returns a stable content-addressed ref, writes the file, and dedupes", () => {
    const j = openJournal(dir, getCtx, now);
    const content = "a very large prompt".repeat(100);
    const expectedSha = createHash("sha256").update(content, "utf8").digest("hex");
    const expectedRef = `blobs/${expectedSha}.txt`;

    const ref1 = j.blob(content);
    expect(ref1).toBe(expectedRef);

    const file = path.join(dir, "journal", expectedRef);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(content);

    // identical content yields the same ref (dedupe, no error)
    const ref2 = j.blob(content);
    expect(ref2).toBe(ref1);

    // different content yields a different ref
    const ref3 = j.blob("something else");
    expect(ref3).not.toBe(ref1);
  });

  it("events() returns [] on a missing journal", () => {
    const j = openJournal(dir, getCtx, now);
    expect(j.events()).toEqual([]);
  });

  it("skips a corrupt trailing line rather than throwing", () => {
    const j = openJournal(dir, getCtx, now);
    j.append({ event: "good" });

    // simulate a crash mid-write: append a partial/corrupt JSON line
    const eventsPath = path.join(dir, "journal", "events.jsonl");
    fs.appendFileSync(eventsPath, '{"event":"truncated","iter":');

    let evs: ReturnType<typeof j.events>;
    expect(() => {
      evs = j.events();
    }).not.toThrow();
    expect(evs!).toHaveLength(1);
    expect(evs![0]).toMatchObject({ event: "good" });
  });
});
