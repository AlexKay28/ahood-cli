import { randomBytes } from "node:crypto";
import { parseRetryAfterMs } from "../http.js";
import { CLI_VERSION } from "../version.js";
import { uploadContext } from "./upload-context.js";
import { validateEvent, type AgentActivityEvent, type EventKind, type Harness } from "./agent-activity/schema.js";
import { readConnection, type TrackerConnection } from "./connection.js";
import { readConsent, type ProjectConsent } from "./consent.js";
import { queueDir } from "./paths.js";
import { advanceCursor, discardPending, pendingBytes, readPending, recordDrop } from "./queue.js";
import {
  abandonInflight,
  clearInflight,
  newBatchId,
  newConnectionId,
  readInflight,
  readSyncState,
  updateSyncState,
  writeInflight,
  type InflightBatch,
  type SyncState,
} from "./sync-state.js";

// The uploader (ahood#2143): reads one project's queue from its cursor and sends it to
// POST /api/v1/activity/batches, one batch at a time. It owns no timers and no process: `uploadTick` is one
// step ("do whatever is due now"), driven by the worker's loop or, in tests, by hand with a fake clock.
//
// What the server needs from this side (lib/agent-activity in the web repo):
//   - per connection, seq starts at 1 and is contiguous; the server's cursor is the highest N with 1..N stored.
//     The queue holds events with a placeholder seq and connection id, so BOTH are assigned here, at batch
//     build time, from sync.json's counters. One connection is one project AND one harness (the server refuses
//     an event for another harness as scope_mismatch), so each harness gets its own connection id and counter.
//   - a record the server refuses for a reason a resend can never fix (invalid_event, scope_mismatch, expired,
//     timestamp_in_future, session_event_cap) is committed server-side as a tombstone (web #2152), so the cursor
//     moves past it. The client therefore treats a 200 as final for every record in it: rejections are counted by
//     reason in sync.json (`track status`), the queue cursor moves on, nothing is resent, and the connection is
//     NOT retired. Only a whole batch that is refused or in conflict (400/413/409) retires the connection.
//   - a batch id is unique per connection and a resend of the same id with other content is a 409: the built
//     batch is persisted (inflight.json) before the first send and every retry sends those exact events.
//   - 512 KB body, 500 events, 120 requests a minute.

/**
 * Failures, session end and the two edges of a "waiting for you" state are worth a request of their own;
 * everything else waits for the routine flush. `input.resolved` clears a prompt on the Live row and
 * `session.started` makes a new session appear; both are rare, so the extra batches are cheap (ahood#2158).
 */
export const PRIORITY_KINDS: ReadonlySet<EventKind> = new Set<EventKind>([
  "tool.failed",
  "turn.failed",
  "input.requested",
  "input.resolved",
  "session.started",
  "session.ended",
]);
/** Priority events that arrive within this long of the previous flush ride in one batch instead of one request each. */
export const PRIORITY_COALESCE_MS = 250;

export const MAX_BATCH_EVENTS = 500;
/** Under the server's 512 KB body cap with room for the envelope and the heartbeats added to a batch. */
export const MAX_BATCH_BYTES = 360 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
const RETRY_AFTER_MAX_MS = 15 * 60_000;
const SERVER_PAUSED_DEFAULT_MS = 5 * 60_000;
/** A server without the route is asked again this often (it may be upgraded while the worker runs). */
const UNAVAILABLE_RETRY_MS = 60 * 60_000;
/** A session with no event for this long no longer gets heartbeats. */
export const ACTIVE_WINDOW_MS = 10 * 60_000;
const MAX_BATCHES_PER_TICK = 8;

export type Tuning = { routineMs: number; heartbeatMs: number; pollMs: number; idleMs: number };

/** Defaults from the issue (10 s routine flush, 30 s heartbeat); the env names exist for tests and for tuning, not for users. */
export function tuning(env: NodeJS.ProcessEnv = process.env): Tuning {
  const num = (name: string, fallback: number) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    routineMs: num("AHOOD_TRACKER_ROUTINE_MS", 10_000),
    heartbeatMs: num("AHOOD_TRACKER_HEARTBEAT_MS", 30_000),
    pollMs: num("AHOOD_TRACKER_POLL_MS", 1_000),
    idleMs: num("AHOOD_TRACKER_IDLE_MS", 5 * 60_000),
  };
}

export type UploadOptions = {
  now: () => Date;
  fetch?: typeof fetch;
  tuning?: Tuning;
};

export type TickStatus =
  | "idle" // nothing to send
  | "sent" // at least one batch was acknowledged
  | "waiting" // something is due but backoff, a server pause or the routine timer says later
  | "retry" // a send failed and will be retried
  | "halted" // revoked / unavailable
  | "refused" // consent, credential or account does not allow uploading
  | "paused"; // the user paused

export type TickInfo = {
  status: TickStatus;
  detail?: string;
  /** Anything queued or in flight: the worker does not idle out while this is true. */
  pending: boolean;
  /** Sessions still receiving heartbeats. */
  activeSessions: number;
  batches: number;
};

const isoNoMs = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Whether this project may upload right now, read fresh from disk: consent is checked before every send. */
export function uploadAllowed(projectId: string): { ok: true; consent: ProjectConsent } | { ok: false; why: "not_syncing" | "paused" } {
  // More than one only when a record was copied by hand: then one folder's pause does not stop the other's uploads.
  const syncing = readConsent().projects.filter((p) => p.project_id === projectId && p.enabled && p.mode === "sync" && p.sync);
  const consent = syncing.find((p) => !p.paused) ?? syncing[0];
  if (!consent) return { ok: false, why: "not_syncing" };
  if (consent.paused) return { ok: false, why: "paused" };
  return { ok: true, consent };
}

function heartbeatEvent(projectId: string, conn: { connection_id: string; seq: number }, harness: Harness, sessionId: string, now: Date): AgentActivityEvent {
  const raw = {
    schema_version: 1,
    event: "tracker.heartbeat",
    event_id: `evt_${randomBytes(6).toString("hex")}`,
    seq: conn.seq,
    timestamp: isoNoMs(now),
    connection_id: conn.connection_id,
    project_id: projectId,
    harness,
    session_id: sessionId,
    agent_id: null,
    parent_agent_id: null,
    task_ref: null,
    provenance: {},
  };
  const checked = validateEvent(raw);
  if (!checked.ok) throw new Error(`heartbeat event is invalid (${checked.errors.join("; ")}); this is a bug in the tracker`);
  return checked.event;
}

/** Sessions that should get a heartbeat now, oldest due first. */
function dueHeartbeats(state: SyncState, now: Date, heartbeatMs: number): { key: string; harness: Harness; session_id: string }[] {
  const out: { key: string; harness: Harness; session_id: string; since: number }[] = [];
  for (const [key, s] of Object.entries(state.sessions)) {
    if (now.getTime() - Date.parse(s.last_event_at) > ACTIVE_WINDOW_MS) continue;
    const since = Date.parse(s.last_heartbeat_at ?? s.last_event_at);
    if (now.getTime() - since >= heartbeatMs) out.push({ key, harness: s.harness, session_id: s.session_id, since });
  }
  return out.sort((a, b) => a.since - b.since);
}

function activeCount(state: SyncState, now: Date): number {
  return Object.values(state.sessions).filter((s) => now.getTime() - Date.parse(s.last_event_at) <= ACTIVE_WINDOW_MS).length;
}

// --- building a batch ------------------------------------------------------------------

type Built = { batch: InflightBatch } | { batch: null; pending: boolean };

function buildBatch(projectId: string, state: SyncState, now: Date, t: Tuning, continuing: boolean): Built {
  const read = readPending(projectId, MAX_BATCH_EVENTS, MAX_BATCH_BYTES);
  if (read.corrupt > 0) recordDrop(queueDir(projectId), { reason: "invalid", count: read.corrupt }, now);
  const heartbeats = dueHeartbeats(state, now, t.heartbeatMs);

  if (read.entries.length === 0) {
    // Only lines that did not validate: step over them so they are not read again.
    if (read.scanned) advanceCursor(projectId, read.scanned);
    if (heartbeats.length === 0) return { batch: null, pending: false };
  }

  const first = read.entries[0];
  const harness: Harness = first ? first.event.harness : heartbeats[0].harness;
  // A batch carries one harness (one connection). The next harness's events follow in the next batch.
  let take = 0;
  while (take < read.entries.length && read.entries[take].event.harness === harness) take++;
  const entries = read.entries.slice(0, take);

  const priority = entries.some((e) => PRIORITY_KINDS.has(e.event.event));
  // A flush that already sent something this tick carries on through the rest of the backlog (more than one
  // batch of events, or a second harness) instead of making it wait out the routine timer again.
  const routineDue = entries.length > 0 && (continuing || state.last_flush_at === null || now.getTime() - Date.parse(state.last_flush_at) >= t.routineMs);
  const beats = heartbeats.filter((h) => h.harness === harness);
  // A burst (a session start followed at once by a prompt, say) is held for the coalescing window and sent as one batch.
  const priorityDue = priority && (continuing || state.last_flush_at === null || now.getTime() - Date.parse(state.last_flush_at) >= PRIORITY_COALESCE_MS);
  if (!priorityDue && !routineDue && beats.length === 0) return { batch: null, pending: true };

  const conn = state.connections[harness] ?? { connection_id: newConnectionId(), next_seq: 1, server_cursor: null };
  let seq = conn.next_seq;
  const events: unknown[] = [];
  for (const e of entries) events.push({ ...e.event, connection_id: conn.connection_id, seq: seq++ });
  for (const b of beats) events.push(heartbeatEvent(projectId, { connection_id: conn.connection_id, seq: seq++ }, harness, b.session_id, now));

  // Past the last event taken; when every pending event is taken, past any invalid lines after it too.
  const end = take === 0 ? null : take === read.entries.length && read.scanned ? read.scanned : entries[take - 1].end;
  const batch: InflightBatch = {
    version: 1,
    batch_id: newBatchId(),
    connection_id: conn.connection_id,
    harness,
    events,
    end,
    from_queue: entries.length,
    observed_at: now.toISOString(),
    attempted: false,
  };
  // The batch first, then the counters: a crash between the two is repaired by `reconcile` from the batch.
  writeInflight(projectId, batch);
  updateSyncState(projectId, (s) => {
    s.connections[harness] = { ...conn, next_seq: seq };
    s.last_flush_at = now.toISOString();
    for (const e of entries) trackSession(s, e.event, now);
    for (const b of beats) if (s.sessions[b.key]) s.sessions[b.key].last_heartbeat_at = now.toISOString();
    pruneSessions(s, now);
  });
  return { batch };
}

const sessionKey = (event: AgentActivityEvent): string => `${event.harness}:${event.session_id}`;

function trackSession(state: SyncState, event: AgentActivityEvent, now: Date): void {
  if (event.event === "tracker.heartbeat") return;
  const key = sessionKey(event);
  if (event.event === "session.ended") {
    delete state.sessions[key];
    return;
  }
  const have = state.sessions[key];
  const at = Date.parse(event.timestamp);
  state.sessions[key] = {
    harness: event.harness,
    session_id: event.session_id,
    last_event_at: have && Date.parse(have.last_event_at) > at ? have.last_event_at : event.timestamp,
    last_heartbeat_at: have?.last_heartbeat_at ?? now.toISOString(),
    ...(have?.at_limit && { at_limit: true }),
  };
}

function pruneSessions(state: SyncState, now: Date): void {
  for (const [key, s] of Object.entries(state.sessions)) {
    if (now.getTime() - Date.parse(s.last_event_at) > ACTIVE_WINDOW_MS) delete state.sessions[key];
  }
}

/** After a crash between writing the batch and updating the counters: the batch is the truth about which seqs are taken. */
function reconcile(projectId: string, batch: InflightBatch): void {
  const last = batch.events[batch.events.length - 1] as { seq?: number } | undefined;
  const taken = typeof last?.seq === "number" ? last.seq + 1 : 1;
  updateSyncState(projectId, (s) => {
    const conn = s.connections[batch.harness];
    if (!conn || conn.connection_id !== batch.connection_id) s.connections[batch.harness] = { connection_id: batch.connection_id, next_seq: taken, server_cursor: null };
    else if (conn.next_seq < taken) conn.next_seq = taken;
  });
}

// --- sending ----------------------------------------------------------------------------

type ServerBody = { error?: unknown; code?: unknown; cursor?: unknown; accepted?: unknown; duplicates?: unknown; rejected?: unknown };

type Refused = { index?: number; code?: string };

type Outcome =
  | { kind: "ok"; body: { cursor: number; accepted: number; duplicates: number; rejected: Refused[] } }
  | { kind: "halt"; reason: "revoked" | "unavailable"; detail: string }
  | { kind: "server_paused"; retryAfterMs: number }
  | { kind: "permanent"; status: number; detail: string }
  | { kind: "conflict"; detail: string }
  | { kind: "retry"; retryAfterMs: number | undefined; detail: string };

async function post(conn: TrackerConnection, batch: InflightBatch, consent: ProjectConsent, doFetch: typeof fetch): Promise<Outcome> {
  const body = JSON.stringify({
    batch_id: batch.batch_id,
    connection_id: batch.connection_id,
    ...uploadContext(consent.sync?.consent_version ?? 0),
    events: batch.events,
  });
  let res: Response;
  try {
    res = await doFetch(`${conn.api_url}/api/v1/activity/batches`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${conn.token}`,
        "content-type": "application/json",
        "user-agent": `@ahood/cli/${CLI_VERSION}`,
        "x-ahood-client": `cli/${CLI_VERSION}`,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: "retry", retryAfterMs: undefined, detail: `network: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200) };
  }
  let parsed: ServerBody = {};
  try {
    parsed = (await res.json()) as ServerBody;
  } catch {
    // A non-JSON body (a proxy page) says nothing more than the status.
  }
  const code = typeof parsed.code === "string" ? parsed.code : "";
  const message = typeof parsed.error === "string" ? parsed.error.slice(0, 200) : `HTTP ${res.status}`;
  const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
  const s = res.status;
  if (s === 200 && typeof parsed.cursor === "number" && typeof parsed.accepted === "number") {
    const rejected = Array.isArray(parsed.rejected) ? (parsed.rejected as Refused[]) : [];
    return { kind: "ok", body: { cursor: parsed.cursor, accepted: parsed.accepted, duplicates: typeof parsed.duplicates === "number" ? parsed.duplicates : 0, rejected } };
  }
  if (s === 401 || s === 403) return { kind: "halt", reason: "revoked", detail: code || message };
  if (s === 404) return { kind: "halt", reason: "unavailable", detail: "tracking unavailable on this server" };
  if (s === 409) return { kind: "conflict", detail: code || message };
  if (s === 400 || s === 413 || s === 422) return { kind: "permanent", status: s, detail: code || message };
  if (s === 503 && code === "agent_activity_ingest_disabled") return { kind: "server_paused", retryAfterMs: retryAfter ?? SERVER_PAUSED_DEFAULT_MS };
  return { kind: "retry", retryAfterMs: s === 429 || s === 503 ? retryAfter : undefined, detail: `${s}${code ? ` ${code}` : ""}` };
}

function backoffMs(failures: number, retryAfterMs: number | undefined): number {
  const own = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
  if (retryAfterMs === undefined) return own;
  return Math.min(Math.max(retryAfterMs, 1_000), RETRY_AFTER_MAX_MS);
}

function applyOutcome(projectId: string, batch: InflightBatch, outcome: Outcome, now: Date): "sent" | "retry" | "halted" {
  const iso = now.toISOString();
  switch (outcome.kind) {
    case "ok": {
      advanceCursorIfQueue(projectId, batch);
      clearInflight(projectId);
      updateSyncState(projectId, (s) => {
        s.last_success_at = iso;
        s.last_contact_at = iso;
        s.uploaded_events += outcome.body.accepted + outcome.body.duplicates;
        for (const r of outcome.body.rejected) {
          const k = typeof r.code === "string" ? r.code : "unknown";
          s.rejected[k] = (s.rejected[k] ?? 0) + 1;
          // A full session. Its events are still sent: the server keeps those that decide its state, and the others
          // show that it is alive (ahood#2268). The mark is for `track status` and goes with the session.
          if (k === "session_event_cap") {
            const event = Number.isInteger(r.index) ? (batch.events[r.index!] as AgentActivityEvent | undefined) : undefined;
            const session = event && s.sessions[sessionKey(event)];
            if (session) session.at_limit = true;
          }
        }
        const conn = s.connections[batch.harness];
        if (conn && conn.connection_id === batch.connection_id) conn.server_cursor = outcome.body.cursor;
        s.failures = 0;
        s.next_attempt_at = null;
        s.last_error = null;
        s.server_paused = null;
        s.halted = null;
        const newest = (batch.events as { timestamp: string }[]).reduce((m, e) => (e.timestamp > m ? e.timestamp : m), "");
        s.last_batch = { batch_id: batch.batch_id, events: batch.events.length, newest_event_at: newest, observed_at: batch.observed_at, acked_at: iso };
      });
      return "sent";
    }
    case "halt":
      updateSyncState(projectId, (s) => {
        s.last_contact_at = iso;
        s.last_error = outcome.detail;
        s.halted = { reason: outcome.reason, at: iso, retry_at: outcome.reason === "unavailable" ? new Date(now.getTime() + UNAVAILABLE_RETRY_MS).toISOString() : null, detail: outcome.detail };
      });
      return "halted";
    case "server_paused":
      updateSyncState(projectId, (s) => {
        s.last_contact_at = iso;
        s.server_paused = { since: s.server_paused?.since ?? iso, until: new Date(now.getTime() + Math.min(outcome.retryAfterMs, RETRY_AFTER_MAX_MS)).toISOString() };
        s.last_error = "agent_activity_ingest_disabled";
      });
      return "retry";
    case "permanent": {
      // The server will never take this batch. Its events are counted and skipped; its seqs are retired with the connection.
      advanceCursorIfQueue(projectId, batch);
      recordDrop(queueDir(projectId), { reason: "batch_rejected", count: batch.from_queue }, now);
      abandonInflight(projectId);
      updateSyncState(projectId, (s) => {
        s.last_contact_at = iso;
        s.batches_refused += 1;
        s.last_error = `${outcome.status} ${outcome.detail}`;
      });
      return "retry";
    }
    case "conflict":
      // Same id, other content: never resend under it. Rebuild from the queue as a new batch on a fresh connection.
      abandonInflight(projectId);
      updateSyncState(projectId, (s) => {
        s.last_contact_at = iso;
        s.failures += 1;
        s.last_error = `409 ${outcome.detail}`;
        s.next_attempt_at = new Date(now.getTime() + backoffMs(s.failures, undefined)).toISOString();
      });
      return "retry";
    case "retry":
      updateSyncState(projectId, (s) => {
        s.failures += 1;
        s.last_error = outcome.detail;
        s.next_attempt_at = new Date(now.getTime() + backoffMs(s.failures, outcome.retryAfterMs)).toISOString();
        // Any answer at all is contact; a network error is not.
        if (!outcome.detail.startsWith("network")) s.last_contact_at = iso;
      });
      return "retry";
  }
}

function advanceCursorIfQueue(projectId: string, batch: InflightBatch): void {
  // A heartbeat-only batch has no end: nothing came from the queue, so the cursor stays where it is.
  if (batch.end) advanceCursor(projectId, batch.end);
}

// --- one step ---------------------------------------------------------------------------

/**
 * Does whatever is due for one project at `now`, up to a few batches, and says what it found. Never throws on
 * a server or network problem (those become backoff state); it can throw only on a local bug.
 */
export async function uploadTick(projectId: string, options: UploadOptions): Promise<TickInfo> {
  const t = options.tuning ?? tuning();
  const doFetch = options.fetch ?? fetch;
  const now = options.now();
  const info = (status: TickStatus, extra: Partial<TickInfo> = {}, detail?: string): TickInfo => ({ status, pending: false, activeSessions: 0, batches: 0, ...(detail ? { detail } : {}), ...extra });

  let allowed = uploadAllowed(projectId);
  if (!allowed.ok) {
    if (allowed.why === "paused") {
      // Nothing recorded around a pause is ever sent: what was waiting is dropped (the pause command did this
      // already; this repeats it for anything a racing hook appended since), and so is an unsent built batch.
      discardPending(projectId, "paused", now);
      abandonInflight(projectId);
      return info("paused");
    }
    return info("refused", {}, allowed.why);
  }
  const conn = readConnection(projectId);
  if (!conn) return info("refused", {}, "no_credential");
  let state = readSyncState(projectId);
  // Queued data belongs to the account it was bound to at connect. A credential for another account never gets it.
  if (state.account !== null && conn.account !== null && state.account !== conn.account) return info("refused", {}, "account_mismatch");

  if (state.halted) {
    const retryAt = state.halted.retry_at ? Date.parse(state.halted.retry_at) : null;
    if (retryAt === null || now.getTime() < retryAt) return info("halted", { pending: false, activeSessions: activeCount(state, now) }, state.halted.reason);
    updateSyncState(projectId, (s) => {
      s.halted = null;
    });
    state = readSyncState(projectId);
  }

  let batches = 0;
  let sent = false;
  for (let i = 0; i < MAX_BATCHES_PER_TICK; i++) {
    state = readSyncState(projectId);
    const inflight = readInflight(projectId);
    const pending = inflight !== null || pendingBytes(projectId) > 0;
    const active = activeCount(state, now);
    const waitingUntil = [state.next_attempt_at, state.server_paused?.until].filter((x): x is string => !!x).map(Date.parse);
    if (waitingUntil.some((at) => now.getTime() < at)) return info("waiting", { pending: true, activeSessions: active, batches }, state.server_paused && now.getTime() < Date.parse(state.server_paused.until) ? "server_paused" : "backoff");

    let batch = inflight;
    if (batch) reconcile(projectId, batch);
    else {
      if (!pending && dueHeartbeats(state, now, t.heartbeatMs).length === 0) return info(sent ? "sent" : "idle", { pending: false, activeSessions: active, batches });
      const built = buildBatch(projectId, state, now, t, sent);
      if (!built.batch) return info(sent ? "sent" : built.pending ? "waiting" : "idle", { pending: built.pending, activeSessions: activeCount(readSyncState(projectId), now), batches }, built.pending ? "routine" : undefined);
      batch = built.batch;
    }

    // Consent is checked again right before the bytes leave: a pause that landed while this tick was reading must win.
    allowed = uploadAllowed(projectId);
    if (!allowed.ok) {
      if (allowed.why === "paused") {
        discardPending(projectId, "paused", now);
        abandonInflight(projectId);
        return info("paused");
      }
      return info("refused", {}, allowed.why);
    }
    if (!batch.attempted) writeInflight(projectId, { ...batch, attempted: true });
    const outcome = await post(conn, batch, allowed.consent, doFetch);
    batches++;
    const result = applyOutcome(projectId, batch, outcome, options.now());
    if (result === "halted") return info("halted", { pending: true, batches }, outcome.kind === "halt" ? outcome.reason : undefined);
    if (result === "retry") {
      const after = readSyncState(projectId);
      return info("retry", { pending: true, activeSessions: activeCount(after, now), batches }, after.last_error ?? undefined);
    }
    sent = true;
  }
  const after = readSyncState(projectId);
  return info("sent", { pending: pendingBytes(projectId) > 0, activeSessions: activeCount(after, now), batches });
}

/** Projects the worker should upload for: enabled, in sync mode, with a recorded sync consent. */
export function syncProjects(): ProjectConsent[] {
  return readConsent().projects.filter((p) => p.enabled && p.mode === "sync" && p.sync);
}
