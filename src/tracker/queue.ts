import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../lockfile.js";
import { validateEvent, type AgentActivityEvent } from "./agent-activity/schema.js";
import { ensureDir, FILE_MODE, queueDir } from "./paths.js";
import {
  appendEventWith,
  enforceCapsWith,
  readCursor,
  recordDrop,
  segmentsOf,
  type AppendResult,
  type Cursor,
  type DroppedLine,
  type DropCounts,
  type QueueDropReason,
} from "./queue-append.js";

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

//
// The write half (append, rotation, caps, dropped accounting, the cursor reader) lives in queue-append.ts so the
// opencode plugin can ship a copy of it; this file adds the CLI's lock and the read, cursor-write and delete side.

export {
  MAX_LINE_BYTES,
  QUEUE_MAX_AGE_MS,
  QUEUE_MAX_BYTES,
  SEGMENT_MAX_BYTES,
  readCursor,
  recordDrop,
  segmentsOf,
  type AppendResult,
  type Cursor,
  type DropCounts,
  type QueueDropReason,
} from "./queue-append.js";

/** Validates, scans and queues one event for `projectId` (see appendEventWith), then enforces the caps under the CLI's lock. */
export function appendEvent(projectId: string, raw: unknown, now: Date = new Date()): AppendResult {
  return appendEventWith(projectId, raw, now, withLock);
}

export function enforceCaps(projectId: string, now: Date = new Date()): void {
  enforceCapsWith(projectId, now, withLock);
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

export function writeCursor(projectId: string, cursor: Cursor): void {
  const dir = queueDir(projectId);
  ensureDir(dir);
  writeFileSync(join(dir, "cursor.json"), `${JSON.stringify(cursor)}\n`, { mode: FILE_MODE });
  chmodSync(join(dir, "cursor.json"), FILE_MODE);
}

const cursorBefore = (a: Cursor, b: Cursor) => a.segment < b.segment || (a.segment === b.segment && a.offset < b.offset);

/**
 * Moves the cursor forward, never back. Two processes move it (the worker acknowledging a batch, and `pause`
 * skipping what was waiting); a stale acknowledgement arriving after a pause must not pull the cursor behind
 * the pause and make the paused-over events sendable again.
 */
export function advanceCursor(projectId: string, to: Cursor): void {
  const dir = queueDir(projectId);
  ensureDir(dir);
  withLock(join(dir, "cursor"), () => {
    const have = readCursor(projectId);
    if (!have || cursorBefore(have, to)) writeCursor(projectId, to);
  });
}

/** The end of everything queued right now. */
export function queueEnd(projectId: string): Cursor | null {
  const dir = queueDir(projectId);
  const last = segmentsOf(dir).pop();
  if (!last) return null;
  try {
    return { segment: last, offset: statSync(join(dir, last)).size };
  } catch {
    return null;
  }
}

export type PendingEntry = { event: AgentActivityEvent; end: Cursor };
export type PendingRead = { entries: PendingEntry[]; corrupt: number; /** Cursor after the last line examined, valid or not; null when nothing is pending. */ scanned: Cursor | null };

/**
 * Valid events after the cursor, oldest first, each with the cursor just past its line. A segment the caps
 * deleted under the cursor is skipped to the next one. Only complete lines are read (a torn tail is left for
 * the next call); an invalid complete line is counted and passed over. Stops after `maxEvents` events or once
 * `maxBytes` of line text, always taking at least one.
 */
export function readPending(projectId: string, maxEvents: number, maxBytes: number): PendingRead {
  const dir = queueDir(projectId);
  const cursor = readCursor(projectId);
  const entries: PendingEntry[] = [];
  let corrupt = 0;
  let bytes = 0;
  let scanned: Cursor | null = null;
  for (const name of segmentsOf(dir)) {
    if (cursor && name < cursor.segment) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(join(dir, name));
    } catch {
      continue;
    }
    let pos = cursor && name === cursor.segment ? Math.min(cursor.offset, buf.length) : 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl === -1) break; // torn tail: not a line yet
      const line = buf.subarray(pos, nl).toString("utf-8");
      const end = nl + 1;
      if (line !== "") {
        let ok = false;
        try {
          const checked = validateEvent(JSON.parse(line));
          if (checked.ok) {
            if (entries.length > 0 && (entries.length >= maxEvents || bytes + (end - pos) > maxBytes)) return { entries, corrupt, scanned };
            entries.push({ event: checked.event, end: { segment: name, offset: end } });
            bytes += end - pos;
            ok = true;
          }
        } catch {
          // counted below
        }
        if (!ok) corrupt++;
      }
      pos = end;
      scanned = { segment: name, offset: end };
    }
  }
  return { entries, corrupt, scanned };
}

/** Events past the cursor, cheaply: a byte count and the oldest event time, without validating. */
export function pendingBytes(projectId: string): number {
  const dir = queueDir(projectId);
  const cursor = readCursor(projectId);
  let total = 0;
  for (const name of segmentsOf(dir)) {
    if (cursor && name < cursor.segment) continue;
    try {
      const size = statSync(join(dir, name)).size;
      total += cursor && name === cursor.segment ? Math.max(0, size - cursor.offset) : size;
    } catch {
      // vanished
    }
  }
  return total;
}

/** Ranges the caps threw away (not what was uploaded first): how many events and the time they covered. */
export type DroppedRange = { reason: QueueDropReason; count: number; first_at: string | null; last_at: string | null; at: string };

export function readDroppedRanges(projectId: string): DroppedRange[] {
  const path = join(queueDir(projectId), "dropped.jsonl");
  const out: DroppedRange[] = [];
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf-8").split("\n")) {
    if (!raw) continue;
    try {
      const l = JSON.parse(raw) as DroppedLine;
      if (l.reason === "cap_size" || l.reason === "cap_age" || l.reason === "gap_reconnect") out.push({ reason: l.reason, count: l.count, first_at: l.first_at ?? null, last_at: l.last_at ?? null, at: l.ts });
    } catch {
      // skip
    }
  }
  return out;
}

/** Events waiting after the cursor. */
export function pendingCount(projectId: string): number {
  return readPending(projectId, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).entries.length;
}

/**
 * Moves the cursor to the end of the queue WITHOUT counting anything as dropped: the events stay on disk, local,
 * and are simply never sent. What `connect` does to what was recorded while the project was local-only, because
 * the consent those events were recorded under said nothing is uploaded.
 */
export function keepLocalOnly(projectId: string): number {
  const n = pendingCount(projectId);
  const end = queueEnd(projectId);
  if (end) advanceCursor(projectId, end);
  return n;
}

/**
 * Skips everything queued so far without sending it, and counts it under `reason`. What `pause` and a change
 * of account do to the backlog. Returns how many events were skipped.
 */
export function discardPending(projectId: string, reason: "paused" | "account_changed", now: Date = new Date()): number {
  const pending = readPending(projectId, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const end = queueEnd(projectId);
  if (end) advanceCursor(projectId, end);
  const n = pending.entries.length;
  if (n > 0) recordDrop(queueDir(projectId), { reason, count: n, first_at: pending.entries[0].event.timestamp, last_at: pending.entries[n - 1].event.timestamp }, now);
  return n;
}

/** Deletes this project's queue folder and nothing else. */
export function deleteQueue(projectId: string): boolean {
  const dir = queueDir(projectId);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}
