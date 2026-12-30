import { chmodSync, existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { withLock, writeJsonFileAtomic } from "../lockfile.js";
import type { Harness } from "./agent-activity/schema.js";
import { deleteInside, ensureDir, FILE_MODE, inflightFile, queueDir, syncStateFile } from "./paths.js";
import type { Cursor } from "./queue.js";

// Upload progress of one project (ahood#2143): everything the uploader must remember across a crash, in two
// small files next to the project's queue.
//
//   sync.json      connection ids and their seq counters, the server's cursor, last contact, rejected counts,
//                  backoff and halt state, and the sessions that get a heartbeat.
//   inflight.json  the ONE batch built but not yet acknowledged, exactly as it was (or will be) sent.
//
// Why a persisted inflight batch: the server stores a batch under its id with a hash of the events, and a
// resend of the same id with other content is a 409. Persisting the built batch (events with their seq,
// connection id and batch id) before the first send is what makes "never re-send a different batch under the
// same id" true across timeouts, crashes and restarts: every retry sends these same bytes or nothing.

export type HaltReason = "revoked" | "unavailable";

export type ConnectionSeq = {
  connection_id: string;
  /** The seq the next event on this connection gets. Starts at 1: the server's cursor needs 1..N with no gap. */
  next_seq: number;
  /** The highest N the server reported as contiguously stored; null before the first answer. */
  server_cursor: number | null;
};

export type SessionTrack = { harness: Harness; session_id: string; last_event_at: string; last_heartbeat_at: string | null; /** The server refused an event of it because it is full (session_event_cap). */ at_limit?: true };

export type LastBatch = {
  batch_id: string;
  events: number;
  /** Newest event time in the batch; the worker noticed the batch's events at `observed_at`, the server answered at `acked_at`. */
  newest_event_at: string;
  observed_at: string;
  acked_at: string;
};

export type SyncState = {
  version: 1;
  /** The account this project's queue is bound to. Survives disable (data kept) so a later connect as another account cannot inherit the backlog. */
  account: string | null;
  connections: Partial<Record<Harness, ConnectionSeq>>;
  last_success_at: string | null;
  last_contact_at: string | null;
  last_batch: LastBatch | null;
  uploaded_events: number;
  /** Per-record reasons the server refused, summed. The server commits each permanent refusal as a tombstone, so none of these holds its cursor back. */
  rejected: Record<string, number>;
  /** Whole batches the server refused for good (400/413/409). */
  batches_refused: number;
  halted: { reason: HaltReason; at: string; retry_at: string | null; detail: string | null } | null;
  /** Server says upload is off (503 agent_activity_ingest_disabled): sync is paused by the server, not by the user. */
  server_paused: { since: string; until: string } | null;
  failures: number;
  next_attempt_at: string | null;
  last_error: string | null;
  last_flush_at: string | null;
  sessions: Record<string, SessionTrack>;
};

export function emptyState(): SyncState {
  return {
    version: 1,
    account: null,
    connections: {},
    last_success_at: null,
    last_contact_at: null,
    last_batch: null,
    uploaded_events: 0,
    rejected: {},
    batches_refused: 0,
    halted: null,
    server_paused: null,
    failures: 0,
    next_attempt_at: null,
    last_error: null,
    last_flush_at: null,
    sessions: {},
  };
}

export function readSyncState(projectId: string): SyncState {
  const path = syncStateFile(projectId);
  if (!existsSync(path)) return emptyState();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<SyncState>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return emptyState();
    return { ...emptyState(), ...parsed };
  } catch {
    return emptyState();
  }
}

export function writeSyncState(projectId: string, state: SyncState): void {
  ensureDir(queueDir(projectId));
  const path = syncStateFile(projectId);
  writeJsonFileAtomic(path, state, FILE_MODE);
  chmodSync(path, FILE_MODE);
}

/** Read-modify-write under a lock: the worker and `track connect`/`pause` both change this file. */
export function updateSyncState<T>(projectId: string, change: (state: SyncState) => T): T {
  ensureDir(queueDir(projectId));
  return withLock(join(queueDir(projectId), "sync"), () => {
    const state = readSyncState(projectId);
    const result = change(state);
    writeSyncState(projectId, state);
    return result;
  });
}

export const newConnectionId = () => `conn_${randomBytes(8).toString("hex")}`;
export const newBatchId = () => `bat_${randomBytes(8).toString("hex")}`;

// --- the inflight batch ---------------------------------------------------------------

export type InflightBatch = {
  version: 1;
  batch_id: string;
  connection_id: string;
  harness: Harness;
  /** The events array exactly as sent (seq and connection_id already set). */
  events: unknown[];
  /** The queue cursor to move to once the server has answered 200; null for a batch of heartbeats only. */
  end: Cursor | null;
  /** How many of `events` came from the queue (the rest are heartbeats made for this batch). */
  from_queue: number;
  observed_at: string;
  /** Set once a send was attempted: the server may or may not have stored it, so its seqs must never be reused for other events. */
  attempted: boolean;
};

export function readInflight(projectId: string): InflightBatch | null {
  const path = inflightFile(projectId);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as InflightBatch;
    return parsed.version === 1 && typeof parsed.batch_id === "string" && Array.isArray(parsed.events) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeInflight(projectId: string, batch: InflightBatch): void {
  ensureDir(queueDir(projectId));
  writeJsonFileAtomic(inflightFile(projectId), batch, FILE_MODE);
}

export function clearInflight(projectId: string): void {
  deleteInside(queueDir(projectId), inflightFile(projectId));
}

/**
 * Gives up the built batch without it having been acknowledged. Its seqs may or may not be stored on the
 * server, so nothing is renumbered into them: the connection is retired and the harness starts a new one at
 * seq 1, which keeps the new connection's cursor contiguous. A batch never attempted has no such risk and its
 * seqs are simply handed back.
 */
export function abandonInflight(projectId: string): boolean {
  const batch = readInflight(projectId);
  if (!batch) return false;
  updateSyncState(projectId, (state) => {
    const conn = state.connections[batch.harness];
    if (conn && conn.connection_id === batch.connection_id) {
      if (batch.attempted) delete state.connections[batch.harness];
      else conn.next_seq -= batch.events.length;
    }
  });
  clearInflight(projectId);
  return true;
}
