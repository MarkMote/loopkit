/**
 * Append-only JSONL journal with large-blob offloading.
 *
 * Layout under <dir>/journal/:
 *   - events.jsonl   one JSON event per line (append-only)
 *   - blobs/<sha>.txt content-addressed large strings (prompts/results)
 *
 * Synchronous appends so events survive a crash mid-iteration.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

import type { Journal, JournalEvent } from "./types.js";

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function openJournal(
  dir: string,
  getCtx: () => { iter: number; phase: string },
  now: () => number,
): Journal {
  const journalDir = path.join(dir, "journal");
  const eventsPath = path.join(journalDir, "events.jsonl");
  const blobsDir = path.join(journalDir, "blobs");

  return {
    append(e) {
      const ctx = getCtx();
      const full: JournalEvent = {
        ts: new Date(now()).toISOString(),
        iter: ctx.iter,
        phase: ctx.phase,
        ...e,
      };
      fs.mkdirSync(journalDir, { recursive: true });
      fs.appendFileSync(eventsPath, JSON.stringify(full) + "\n");
    },

    blob(content) {
      const sha = sha256(content);
      const ref = `blobs/${sha}.txt`;
      const file = path.join(blobsDir, `${sha}.txt`);
      if (!fs.existsSync(file)) {
        fs.mkdirSync(blobsDir, { recursive: true });
        fs.writeFileSync(file, content);
      }
      return ref;
    },

    events() {
      let raw: string;
      try {
        raw = fs.readFileSync(eventsPath, "utf8");
      } catch {
        return [];
      }
      const out: JournalEvent[] = [];
      const lines = raw.split("\n");
      for (const line of lines) {
        if (line.trim() === "") continue;
        try {
          out.push(JSON.parse(line) as JournalEvent);
        } catch {
          // Tolerate a trailing partial/corrupt line (e.g. crash mid-write).
          continue;
        }
      }
      return out;
    },
  };
}
