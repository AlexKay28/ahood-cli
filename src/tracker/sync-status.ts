import { readConnection } from "./connection.js";
import type { ProjectConsent } from "./consent.js";
import { readCursor, readDroppedRanges, readPending, type DroppedRange } from "./queue.js";
import { readSyncState } from "./sync-state.js";
import { ACTIVE_WINDOW_MS } from "./uploader.js";
import { liveWorker } from "./worker.js";

// What `ahood track status` says about syncing (ahood#2143). Read-only: nothing here writes, and a project
// that is not in sync mode has no sync section at all.

export type SyncStateName =
  | "syncing" // uploading normally
  | "waiting" // backing off after a failure
  | "paused" // the user paused
  | "server_paused" // the server has upload switched off; retried later
  | "revoked" // the server refused the credential; run `track connect` again
  | "unavailable" // the server has no activity upload
  | "account_mismatch"
  | "no_credential";

export type SyncStatus = {
  state: SyncStateName;
  destination: { api_url: string; account: string | null } | null;
  worker: { running: boolean; pid: number | null };
  last_success_at: string | null;
  last_contact_at: string | null;
  uploaded_events: number;
  /** Events recorded and not yet acknowledged, and how old the oldest is. */
  pending: { events: number; oldest_age_ms: number | null };
  /** Of the last acknowledged batch: newest event -> noticed in the queue by the worker, and noticed -> acknowledged by the server. */
  lag: { event_to_queue_ms: number | null; queue_to_server_ms: number | null };
  cursor: { local: { segment: string; offset: number } | null; server: Record<string, number | null> };
  connections: Record<string, { connection_id: string; next_seq: number }>;
  rejected: Record<string, number> & { batches?: number };
  /** Sessions active in the last few minutes that are full on the server: it stores no more ordinary events of them. */
  sessions_at_limit: number;
  dropped_ranges: DroppedRange[];
  last_error: string | null;
  detail: string | null;
};

export function syncStatus(consent: ProjectConsent, now: Date = new Date()): SyncStatus | null {
  if (!consent.enabled || consent.mode !== "sync") return null;
  const id = consent.project_id;
  const state = readSyncState(id);
  const conn = readConnection(id);
  const worker = liveWorker();
  const pendingRead = readPending(id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const oldest = pendingRead.entries[0]?.event.timestamp ?? null;
  const batch = state.last_batch;

  let name: SyncStateName = "syncing";
  let detail: string | null = null;
  if (!conn) name = "no_credential";
  else if (state.account !== null && conn.account !== null && state.account !== conn.account) name = "account_mismatch";
  else if (state.halted) {
    name = state.halted.reason;
    detail = state.halted.detail;
  } else if (consent.paused) name = "paused";
  else if (state.server_paused && now.getTime() < Date.parse(state.server_paused.until)) name = "server_paused";
  else if (state.next_attempt_at && now.getTime() < Date.parse(state.next_attempt_at)) name = "waiting";

  const rejected: SyncStatus["rejected"] = { ...state.rejected };
  if (state.batches_refused > 0) rejected.batches = state.batches_refused;
  return {
    state: name,
    destination: conn ? { api_url: conn.api_url, account: conn.account } : null,
    worker: { running: worker !== null, pid: worker?.pid ?? null },
    last_success_at: state.last_success_at,
    last_contact_at: state.last_contact_at,
    uploaded_events: state.uploaded_events,
    pending: {
      events: pendingRead.entries.length,
      oldest_age_ms: oldest ? Math.max(0, now.getTime() - Date.parse(oldest)) : null,
    },
    lag: batch
      ? { event_to_queue_ms: Date.parse(batch.observed_at) - Date.parse(batch.newest_event_at), queue_to_server_ms: Date.parse(batch.acked_at) - Date.parse(batch.observed_at) }
      : { event_to_queue_ms: null, queue_to_server_ms: null },
    cursor: {
      local: readCursor(id),
      server: Object.fromEntries(Object.entries(state.connections).map(([h, c]) => [h, c?.server_cursor ?? null])),
    },
    connections: Object.fromEntries(Object.entries(state.connections).map(([h, c]) => [h, { connection_id: c!.connection_id, next_seq: c!.next_seq }])),
    rejected,
    sessions_at_limit: Object.values(state.sessions).filter((s) => s.at_limit && now.getTime() - Date.parse(s.last_event_at) <= ACTIVE_WINDOW_MS).length,
    dropped_ranges: readDroppedRanges(id),
    last_error: state.last_error,
    detail,
  };
}
