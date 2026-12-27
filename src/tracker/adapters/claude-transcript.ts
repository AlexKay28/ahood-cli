import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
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
// What is read: `type`, `isSidechain`, `agentId` (only compared), `version`, `timestamp`, `message.id`, `message.model` and the six counters of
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

/** One transcript line -> its model request, or null for anything that is not one. */
function requestOf(line: string): (TranscriptRequest & { sidechain: boolean; agent: unknown }) | null {
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof rec !== "object" || rec === null || rec.type !== "assistant") return null;
  const message = rec.message;
  if (typeof message !== "object" || message === null) return null;
  const msg = message as Record<string, unknown>;
  if (typeof msg.id !== "string" || !ID_RE.test(msg.id)) return null;
  if (typeof msg.model === "string" && msg.model.startsWith("<")) return null; // "<synthetic>"
  const version = typeof rec.version === "string" ? rec.version : null;
  return {
    id: msg.id,
    model: typeof msg.model === "string" && ID_RE.test(msg.model) ? msg.model : null,
    timestamp: typeof rec.timestamp === "string" && ISO_RE.test(rec.timestamp) ? rec.timestamp : null,
    version,
    usage: transcriptVersionAllowed(version) ? usageFromRecord(msg.usage) : { ...UNKNOWN_USAGE },
    sidechain: rec.isSidechain === true,
    agent: rec.agentId,
  };
}

/**
 * The model requests found in the tail of a session's MAIN transcript, de-duplicated by `message.id` (the last record
 * of an id wins; order is first appearance). Sidechain records and `<synthetic>` placeholders are skipped. A missing
 * or unreadable file is an empty list, never an error.
 */
export function readTranscriptRequests(path: unknown, maxBytes: number = TAIL_BYTES): TranscriptRequest[] {
  if (typeof path !== "string" || path === "") return [];
  const text = readTail(path, maxBytes);
  if (text === null) return [];
  const byId = new Map<string, TranscriptRequest>();
  for (const line of text.split("\n")) {
    if (line.length < 2 || !line.includes('"assistant"')) continue;
    const found = requestOf(line);
    if (!found || found.sidechain) continue;
    const { sidechain: _sidechain, agent: _agent, ...request } = found;
    byId.set(request.id, request);
  }
  return [...byId.values()];
}

// --- subagents (ahood-cli#321) --------------------------------------------------
//
// Measured on 2.1.330+ (377 files): a subagent has a transcript of its own, `<session>/subagents/agent-<agent id>.jsonl`
// beside the main `<session>.jsonl`. Every record in it is a sidechain record carrying that `agentId`, no request id
// is in two files, the records of one request are adjacent, and the file is only appended to. Half of the files are
// larger than TAIL_BYTES, and a stop is often the only read a file gets, so it is read from a cursor to its end and
// not by its tail: the cursor is what makes a second read add nothing.

/**
 * How far a subagent transcript was read: the byte after the last whole line, the last request id before it, and the
 * time (ms) of the newest record counted. `lastAt` is the byte where the line of `last` starts: the file is only appended
 * to, so when it is shorter than `at`, or that line is another one now, it was rewritten. `after` is set then: byte
 * offsets mean nothing, so it is read from the start and only records newer than `after` count, for good. Records
 * of one file are in time order, so an old request can never count twice, even when it is put back later; at worst a
 * request is missed (one without a timestamp, or in the same millisecond), which is the side to err on.
 */
export type SubagentCursor = { at: number; last: string | null; newest?: number; after?: number; lastAt?: number };

/** A bound on one read, so that a hook cannot be held up by a runaway file. What is past it waits for the next read. */
export const SUBAGENT_READ_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

/** The request id of the record whose line starts at byte `from` and ends before `to`, or null. */
function requestIdAt(fd: number, from: number, to: number): string | null {
  const parts: Buffer[] = [];
  for (let pos = from; pos < to; ) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, to - pos));
    const got = readSync(fd, chunk, 0, chunk.length, pos);
    const nl = chunk.subarray(0, got).indexOf(10);
    parts.push(chunk.subarray(0, nl === -1 ? got : nl));
    if (got === 0 || nl !== -1) break;
    pos += got;
  }
  return requestOf(Buffer.concat(parts).toString("utf-8"))?.id ?? null;
}

/** Where a subagent's transcript is, from the main transcript's path, or null when that is not a transcript path. */
export function subagentTranscriptPath(mainPath: unknown, agentId: string): string | null {
  if (typeof mainPath !== "string" || !mainPath.endsWith(".jsonl") || !ID_RE.test(agentId)) return null;
  return join(mainPath.slice(0, -".jsonl".length), "subagents", `agent-${agentId}.jsonl`);
}

/** The model requests of one subagent's transcript after `cursor`, and the cursor for the next read. Never throws. */
export function readSubagentRequests(path: unknown, agentId: string, cursor: SubagentCursor = { at: 0, last: null }): { requests: TranscriptRequest[]; cursor: SubagentCursor } {
  if (typeof path !== "string" || path === "") return { requests: [], cursor };
  const byId = new Map<string, TranscriptRequest>();
  let { at, last, newest, after, lastAt } = cursor;
  const take = (line: Buffer): boolean => {
    if (!line.includes('"assistant"')) return false;
    const found = requestOf(line.toString("utf-8"));
    if (!found) return false;
    const { sidechain: _sidechain, agent, ...request } = found;
    if (agent !== undefined && agent !== agentId) return true;
    const time = request.timestamp === null ? undefined : Date.parse(request.timestamp);
    if (after !== undefined && !(time !== undefined && time > after)) return true;
    if (time !== undefined) newest = Math.max(newest ?? time, time);
    // One record per content block: a request that was counted in an earlier read may have another block after the cursor.
    if (request.id !== cursor.last) byId.set(request.id, request);
    last = request.id;
    lastAt = at; // still the start of this line
    return true;
  };
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size < at || (lastAt !== undefined && requestIdAt(fd, lastAt, at) !== last)) {
      // Rewritten. Without a known time there is nothing to tell old from new by: only what is appended from here counts.
      after = newest;
      at = newest === undefined && last !== null ? size : 0;
      lastAt = undefined;
    }
    const parts: Buffer[] = []; // the pieces of a line that spans chunks
    let pos = at;
    const end = Math.min(size, pos + SUBAGENT_READ_BYTES);
    while (pos < end) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - pos));
      const got = readSync(fd, chunk, 0, chunk.length, pos);
      if (got === 0) break;
      let from = 0;
      for (let nl = chunk.indexOf(10); nl !== -1 && nl < got; nl = chunk.indexOf(10, from)) {
        parts.push(chunk.subarray(from, nl));
        take(parts.length === 1 ? parts[0] : Buffer.concat(parts));
        parts.length = 0;
        from = nl + 1;
        at = pos + from;
      }
      if (from < got) parts.push(chunk.subarray(from, got));
      pos += got;
    }
    // A last line without its newline counts once it is whole; a half-written one waits for the next read.
    if (parts.length > 0 && take(Buffer.concat(parts))) at = pos;
  } catch {
    // unreadable, or gone: what was read so far stands
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return { requests: [...byId.values()], cursor: { at, last, ...(newest !== undefined && { newest }), ...(after !== undefined && { after }), ...(lastAt !== undefined && { lastAt }) } };
}
