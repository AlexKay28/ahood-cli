import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeConnection } from "../../src/tracker/connection.js";
import { enableProject, setSyncMode, type ProjectConsent } from "../../src/tracker/consent.js";
import { appendEvent } from "../../src/tracker/queue.js";
import { sampleToolEvent } from "../../src/tracker/record.js";
import { updateSyncState } from "../../src/tracker/sync-state.js";
import { uploadTick, type TickInfo, type Tuning } from "../../src/tracker/uploader.js";
import type { FakeServer } from "./fake-server.js";

export const T0 = Math.floor(Date.now() / 1000) * 1000;
export const TUNING: Tuning = { routineMs: 10_000, heartbeatMs: 30_000, pollMs: 50, idleMs: 400 };

export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function newRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ahood-sync-repo-")));
  mkdirSync(join(dir, ".git"));
  return dir;
}

let counter = 0;

/** A schema-valid event of `kind` stamped at `atMs`, for the project, with the payload that kind needs. */
export function tev(projectId: string, kind: string, atMs: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const payloads: Record<string, Record<string, unknown>> = {
    "session.started": { source: "startup", model: null },
    "session.ended": { reason: "exit" },
    "turn.started": { turn_id: "turn_1" },
    "turn.ended": { turn_id: "turn_1" },
    "turn.failed": { turn_id: "turn_1", failure_class: null },
    "tool.completed": { tool: sampleToolEvent(projectId).tool },
    "tool.failed": { tool: sampleToolEvent(projectId).tool },
    "input.requested": { input_id: "in_1", input_kind: "question" },
    "input.resolved": { input_id: "in_1", outcome: "answered" },
  };
  return {
    schema_version: 1,
    event: kind,
    event_id: `evt_${(++counter).toString(16).padStart(8, "0")}${Math.random().toString(16).slice(2, 8)}`,
    seq: 1,
    timestamp: iso(atMs),
    connection_id: "conn_placeholder",
    project_id: projectId,
    harness: "claude-code",
    session_id: "sess_1",
    agent_id: null,
    parent_agent_id: null,
    task_ref: null,
    provenance: {},
    ...(payloads[kind] ?? {}),
    ...over,
  };
}

/** Puts a project straight into sync mode against `server`, as a finished `track connect` would leave it. */
export function syncedProject(root: string, server: FakeServer, account = "alice"): { projectId: string; consent: ProjectConsent; token: string } {
  const { consent } = enableProject(root);
  const token = `ahd_test${Math.random().toString(36).slice(2, 12)}`;
  server.tokens.set(token, account);
  writeConnection({ version: 1, project_id: consent.project_id, token, api_url: server.url, account, created_at: new Date(T0).toISOString() });
  updateSyncState(consent.project_id, (s) => {
    s.account = account;
  });
  const synced = setSyncMode(root)!;
  return { projectId: consent.project_id, consent: synced, token };
}

export function append(projectId: string, raw: Record<string, unknown>, atMs: number): void {
  const r = appendEvent(projectId, raw, new Date(atMs));
  if (r.status !== "queued") throw new Error(`test event was not queued: ${JSON.stringify(r)}`);
}

/** A manual clock and the tick that runs on it. */
export function clockFor(projectId: string, start = T0) {
  const c = {
    t: start,
    now: () => new Date(c.t),
    tick: (): Promise<TickInfo> => uploadTick(projectId, { now: c.now, tuning: TUNING }),
    advance(ms: number) {
      c.t += ms;
    },
  };
  return c;
}
