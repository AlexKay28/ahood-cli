import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { Usage } from "../agent-activity/schema.js";

// The read-only tail of a Claude Code transcript (ahood#2141, decision D5 in #2135). Claude's hooks carry no token
// usage and, on 2.1.330, no model; the transcript is the only place both exist. The measured facts this relies on
// (the R0 spike, #2137):
//   - an `assistant` record is written once PER CONTENT BLOCK, each repeating the same `message.id` and `usage`
//     (39 records for 23 requests in one session), so records are de-duplicated by `message.id`; the sum then equals
//     the `-p --output-format json` totals exactly;
//   - the file lags the tool hooks (the record of a tool call lands after its PostToolUse) and is complete by
//     SessionEnd, so it is read at Stop and SessionEnd, never at a tool hook.
//
// What is read: `type`, `isSidechain`, `version`, `timestamp`, `message.id`, `message.model` and the six counters of
// `message.usage`. Nothing else is looked at, kept or returned: no content, no tool input, no path.

/** The Claude Code versions whose transcript shape was measured. Anything else reads as "usage unknown". */
export const TRANSCRIPT_VERSION_ALLOWLIST: ReadonlyArray<{ major: number; minor: number; minPatch: number }> = [{ major: 2, minor: 1, minPatch: 330 }];

export function transcriptVersionAllowed(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return TRANSCRIPT_VERSION_ALLOWLIST.some((v) => v.major === major && v.minor === minor && patch >= v.minPatch);
}

/** How much of the end of the file is read: a turn's records are far smaller, and a bound keeps SessionEnd fast. */
export const TAIL_BYTES = 1024 * 1024;

export type TranscriptRequest = {
  /** `message.id`: the de-duplication key and the event's request id. */
  id: string;
  model: string | null;
  /** ISO timestamp of the record, when it is one. */
  timestamp: string | null;
  version: string | null;
  /** All-null (and `input_includes_cache: false`) when the version is not on the allowlist or the counters are malformed. */
  usage: Usage;
};

const UNKNOWN_USAGE: Usage = { input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: false };
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** Anthropic counters -> contract Usage. `input_tokens` excludes the cache, so `input_includes_cache` is false. */
export function usageFromRecord(usage: unknown): Usage {
  if (typeof usage !== "object" || usage === null) return { ...UNKNOWN_USAGE };
  const u = usage as Record<string, unknown>;
  const input = count(u.input_tokens);
  const output = count(u.output_tokens);
  // A record with neither base counter is not the shape that was measured: guess nothing.
  if (input === null && output === null) return { ...UNKNOWN_USAGE };
  const details = typeof u.output_tokens_details === "object" && u.output_tokens_details !== null ? (u.output_tokens_details as Record<string, unknown>) : {};
  return {
    input,
    output,
    cache_read: count(u.cache_read_input_tokens),
    cache_write: count(u.cache_creation_input_tokens),
    reasoning: count(details.thinking_tokens),
    input_includes_cache: false,
  };
}

function readTail(path: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString("utf-8");
    // A window that starts mid-file starts mid-line: drop the partial first line.
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The model requests found in the tail of a transcript, de-duplicated by `message.id` (the last record of an id
 * wins; order is first appearance). Sidechain records and `<synthetic>` placeholders are skipped. A missing or
 * unreadable file is an empty list, never an error.
 */
export function readTranscriptRequests(path: unknown, maxBytes: number = TAIL_BYTES): TranscriptRequest[] {
  if (typeof path !== "string" || path === "") return [];
  const text = readTail(path, maxBytes);
  if (text === null) return [];
  const byId = new Map<string, TranscriptRequest>();
  for (const line of text.split("\n")) {
    if (line.length < 2 || !line.includes('"assistant"')) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type !== "assistant" || rec.isSidechain === true) continue;
    const message = rec.message;
    if (typeof message !== "object" || message === null) continue;
    const msg = message as Record<string, unknown>;
    if (typeof msg.id !== "string" || !ID_RE.test(msg.id)) continue;
    if (typeof msg.model === "string" && msg.model.startsWith("<")) continue; // "<synthetic>"
    const version = typeof rec.version === "string" ? rec.version : null;
    byId.set(msg.id, {
      id: msg.id,
      model: typeof msg.model === "string" && ID_RE.test(msg.model) ? msg.model : null,
      timestamp: typeof rec.timestamp === "string" && ISO_RE.test(rec.timestamp) ? rec.timestamp : null,
      version,
      usage: transcriptVersionAllowed(version) ? usageFromRecord(msg.usage) : { ...UNKNOWN_USAGE },
    });
  }
  return [...byId.values()];
}
