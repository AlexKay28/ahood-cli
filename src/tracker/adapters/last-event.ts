import { readFileSync } from "node:fs";
import { join } from "node:path";
import { queueDir } from "../paths.js";
import { segmentsOf } from "../queue-append.js";
import type { Harness } from "../agent-activity/schema.js";

/**
 * The timestamp of the newest event from `harness` in a project's queue, read from the newest segment backwards
 * and without validating anything (it is a liveness hint for `status` and `doctor`, not data). null when there is none.
 */
export function lastEventAt(projectId: string, harness: Harness): string | null {
  const dir = queueDir(projectId);
  const segments = segmentsOf(dir).reverse();
  for (const name of segments) {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf-8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      try {
        const e = JSON.parse(lines[i]) as { harness?: unknown; timestamp?: unknown };
        if (e.harness === harness && typeof e.timestamp === "string") return e.timestamp;
      } catch {
        // torn line
      }
    }
  }
  return null;
}
