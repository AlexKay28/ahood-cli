import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withLock } from "../lockfile.js";
import { validateEvent, type AgentActivityEvent } from "./agent-activity/schema.js";
import { ensureDir, FILE_MODE, queueDir } from "./paths.js";
import { admitEvent, type DropReason } from "./redact.js";

// The local event queue (ahood#2139): append-only JSONL segments, one folder
// per project, plain files only (no SQLite, no native modules).
//
//   <state home>/queue/<project_id>/seg-YYYYMMDD-NNNN.jsonl   events, one per line
//                                   cursor.json               where an uploader got to (unused until upload exists)
//                                   dropped.jsonl             one line per dropped event or deleted segment
//
// Concurrency: several harness hooks run as separate processes. Each event is
// ONE appendFileSync of a single line under 4 KB, which O_APPEND makes atomic
// on a local filesystem, so appenders never interleave and need no lock.
// Rotation picks the highest segment of the day and starts the next one when
// it is full; two processes racing at that edge may both overshoot the cap by
// a line, which is harmless. Only housekeeping (caps, compaction) takes a lock.

/** A line, newline included, must stay under this. Larger events are dropped and counted. */
export const MAX_LINE_BYTES = 4096;
export const SEGMENT_MAX_BYTES = 256 * 1024;
export const QUEUE_MAX_BYTES = 8 * 1024 * 1024;
export const QUEUE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DROPPED_COMPACT_BYTES = 64 * 1024;

export type QueueDropReason = DropReason | "cap_size" | "cap_age";
export type DropCounts = Partial<Record<QueueDropReason, number>>;

const SEGMENT_RE = /^seg-(\d{8})-(\d{4})\.jsonl$/;

export const segmentsOf = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => SEGMENT_RE.test(f)).sort() : []);

const dayOf = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");

// --- dropped accounting -------------------------------------------------------

type DroppedLine = { ts: string; reason: QueueDropReason; count: number; segments?: number; first_at?: string | null; last_at?: string | null };

function recordDrop(dir: string, line: Omit<DroppedLine, "ts">, now: Date): void {
  try {
    ensureDir(dir);
    const path = join(dir, "dropped.jsonl");
    appendFileSync(path, `${JSON.stringify({ ts: now.toISOString(), ...line })}\n`, { mode: FILE_MODE });
  } catch {
    // Accounting must never be the reason an agent's hook fails.
  }
}

export function readDropped(projectId: string): DropCounts & { total: number } {
  const path = join(queueDir(projectId), "dropped.jsonl");
  const out: DropCounts = {};
  let total = 0;
  if (existsSync(path)) {
    for (const raw of readFileSync(path, "utf-8").split("\n")) {
      if (!raw) continue;
      try {
        const line = JSON.parse(raw) as DroppedLine;
        if (typeof line.reason !== "string" || typeof line.count !== "number") continue;
        out[line.reason] = (out[line.reason] ?? 0) + line.count;
        total += line.count;
      } catch {
        // A torn accounting line is simply not counted.
      }
    }
  }
  return { ...out, total };
}

/** Rewrites a long dropped.jsonl as one summed line per reason. Housekeeping, under the lock. */
function compactDropped(dir: string, now: Date): void {
  const path = join(dir, "dropped.jsonl");
  try {
    if (!existsSync(path) || statSync(path).size < DROPPED_COMPACT_BYTES) return;
    const sums = new Map<QueueDropReason, DroppedLine>();
    for (const raw of readFileSync(path, "utf-8").split("\n")) {
      if (!raw) continue;
      try {
        const l = JSON.parse(raw) as DroppedLine;
        const have = sums.get(l.reason);
        if (have) {
          have.count += l.count;
          have.segments = (have.segments ?? 0) + (l.segments ?? 0);
          have.last_at = l.last_at ?? have.last_at;
        } else sums.set(l.reason, { ...l, ts: now.toISOString() });
      } catch {
        // skip
      }
    }
    writeFileSync(path, [...sums.values()].map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: FILE_MODE });
  } catch {
    // best effort
  }
}

// --- append -----------------------------------------------------------------------

export type AppendResult = { status: "queued"; bytes: number } | { status: "dropped"; reason: QueueDropReason };

function currentSegment(dir: string, now: Date): string {
  const day = dayOf(now);
  const today = segmentsOf(dir).filter((s) => s.slice(4, 12) === day);
  const last = today[today.length - 1];
  if (last) {
    const size = (() => {
      try {
        return statSync(join(dir, last)).size;
      } catch {
        return 0;
      }
    })();
    if (size < SEGMENT_MAX_BYTES) return last;
    const n = Number(SEGMENT_RE.exec(last)![2]) + 1;
    return `seg-${day}-${String(n).padStart(4, "0")}.jsonl`;
  }
  return `seg-${day}-0001.jsonl`;
}

function endsTorn(file: string): boolean {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    if (size === 0) return false;
    fd = openSync(file, "r");
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Validates, scans and queues one event for `projectId`. The event is checked
 * HERE, not by the caller: nothing reaches the disk without passing the schema
 * allowlist and the credential scan, whatever the caller did first.
 * Rejected input is dropped and counted by reason; it is never written.
 */
export function appendEvent(projectId: string, raw: unknown, now: Date = new Date()): AppendResult {
  const dir = queueDir(projectId);
  const admission = admitEvent(raw);
  if (!admission.ok) {
    recordDrop(dir, { reason: admission.reason, count: 1 }, now);
    return { status: "dropped", reason: admission.reason };
  }
  if (admission.event.project_id !== projectId) {
    recordDrop(dir, { reason: "wrong_project", count: 1 }, now);
    return { status: "dropped", reason: "wrong_project" };
  }
  const line = `${JSON.stringify(admission.event)}\n`;
  const bytes = Buffer.byteLength(line);
  if (bytes >= MAX_LINE_BYTES) {
    recordDrop(dir, { reason: "oversize", count: 1 }, now);
    return { status: "dropped", reason: "oversize" };
  }
  ensureDir(dir);
  const file = join(dir, currentSegment(dir, now));
  // A crash mid-write can leave a final line without its newline; appending straight after it would
  // glue this event onto the torn bytes and lose both. End that line first (a stray blank line is skipped on read).
  appendFileSync(file, endsTorn(file) ? `\n${line}` : line, { mode: FILE_MODE });
  // The mode option only applies to a file this call created; re-assert it, cheaply.
  chmodSync(file, FILE_MODE);
  enforceCaps(projectId, now);
  return { status: "queued", bytes };
}

// --- caps ---------------------------------------------------------------------------

function lineStats(path: string): { events: number; first: string | null; last: string | null } {
  let events = 0;
  let first: string | null = null;
  let last: string | null = null;
  try {
    for (const raw of readFileSync(path, "utf-8").split("\n")) {
      if (!raw) continue;
      events++;
      try {
        const ts = (JSON.parse(raw) as { timestamp?: unknown }).timestamp;
        if (typeof ts === "string") {
          first ??= ts;
          last = ts;
        }
      } catch {
        // torn line: counted, not dated
      }
    }
  } catch {
    // vanished under us
  }
  return { events, first, last };
}

/**
 * Deletes the oldest segments past the size or age cap and records what went:
 * how many segments and events, and the time range they covered, so "dropped
 * 120 events between X and Y" is something status can say. The newest segment
 * is never deleted. Runs only when a cap is actually crossed, under a lock.
 */
export function enforceCaps(projectId: string, now: Date = new Date()): void {
  const dir = queueDir(projectId);
  const segs = segmentsOf(dir);
  if (segs.length < 2) return;
  const info = segs.map((name) => {
    try {
      const st = statSync(join(dir, name));
      return { name, size: st.size, mtime: st.mtimeMs };
    } catch {
      return { name, size: 0, mtime: now.getTime() };
    }
  });
  let total = info.reduce((n, s) => n + s.size, 0);
  const tooOld = (s: { mtime: number }) => now.getTime() - s.mtime > QUEUE_MAX_AGE_MS;
  if (total <= QUEUE_MAX_BYTES && !tooOld(info[0])) {
    compactDropped(dir, now);
    return;
  }
  try {
    withLock(join(dir, "queue"), () => {
      const victims: { reason: "cap_size" | "cap_age"; name: string }[] = [];
      for (const s of info.slice(0, -1)) {
        if (tooOld(s)) victims.push({ reason: "cap_age", name: s.name });
        else if (total > QUEUE_MAX_BYTES) victims.push({ reason: "cap_size", name: s.name });
        else break;
        total -= s.size;
      }
      for (const reason of ["cap_age", "cap_size"] as const) {
        const mine = victims.filter((v) => v.reason === reason);
        if (mine.length === 0) continue;
        let events = 0;
        let first: string | null = null;
        let last: string | null = null;
        for (const v of mine) {
          const st = lineStats(join(dir, v.name));
          events += st.events;
          first = first ?? st.first;
          last = st.last ?? last;
          try {
            unlinkSync(join(dir, v.name));
          } catch {
            // already gone
          }
        }
        recordDrop(dir, { reason, count: events, segments: mine.length, first_at: first, last_at: last }, now);
      }
      compactDropped(dir, now);
    });
  } catch {
    // Housekeeping failing (a held lock) just means it runs on the next append.
  }
}

// --- read ---------------------------------------------------------------------------

export type ReadResult = { events: AgentActivityEvent[]; corrupt: number };

/**
 * Every queued event for a project, oldest segment first. A torn or invalid
 * line (a crash mid-write, a hand edit) is skipped and counted, never fatal.
 * Reads nothing outside the project's own folder.
 */
export function readEvents(projectId: string): ReadResult {
  const dir = queueDir(projectId);
  const events: AgentActivityEvent[] = [];
  let corrupt = 0;
  for (const name of segmentsOf(dir)) {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf-8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    // The last element is "" after a clean trailing newline; anything else there is a torn final line.
    const tail = lines.pop();
    if (tail) corrupt++;
    for (const raw of lines) {
      if (!raw) continue;
      try {
        const checked = validateEvent(JSON.parse(raw));
        if (checked.ok) events.push(checked.event);
        else corrupt++;
      } catch {
        corrupt++;
      }
    }
  }
  return { events, corrupt };
}

export type QueueStats = { segments: number; bytes: number; oldest_segment: string | null; newest_segment: string | null };

export function queueStats(projectId: string): QueueStats {
  const dir = queueDir(projectId);
  const segs = segmentsOf(dir);
  let bytes = 0;
  for (const s of segs) {
    try {
      bytes += statSync(join(dir, s)).size;
    } catch {
      // vanished
    }
  }
  return { segments: segs.length, bytes, oldest_segment: segs[0] ?? null, newest_segment: segs[segs.length - 1] ?? null };
}

// --- cursor ---------------------------------------------------------------------------

export type Cursor = { segment: string; offset: number };

/** Where an uploader has read up to. Nothing reads it yet; it exists so segments past the cursor are the ones still owed. */
export function readCursor(projectId: string): Cursor | null {
  try {
    const parsed = JSON.parse(readFileSync(join(queueDir(projectId), "cursor.json"), "utf-8")) as Partial<Cursor>;
    return typeof parsed.segment === "string" && typeof parsed.offset === "number" ? { segment: parsed.segment, offset: parsed.offset } : null;
  } catch {
    return null;
  }
}

export function writeCursor(projectId: string, cursor: Cursor): void {
  const dir = queueDir(projectId);
  ensureDir(dir);
  writeFileSync(join(dir, "cursor.json"), `${JSON.stringify(cursor)}\n`, { mode: FILE_MODE });
  chmodSync(join(dir, "cursor.json"), FILE_MODE);
}

/** Deletes this project's queue folder and nothing else. */
export function deleteQueue(projectId: string): boolean {
  const dir = queueDir(projectId);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}
