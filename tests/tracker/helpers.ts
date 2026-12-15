import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A schema-valid event, with overrides. */
export function makeEvent(projectId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const event: Record<string, unknown> = {
    schema_version: 1,
    event: "turn.started",
    event_id: `evt_${Math.random().toString(16).slice(2, 14)}`,
    seq: 1,
    timestamp: "2026-12-15T12:00:00Z",
    connection_id: "conn_1",
    project_id: projectId,
    harness: "claude-code",
    session_id: "sess_1",
    agent_id: null,
    parent_agent_id: null,
    task_ref: null,
    provenance: {},
    turn_id: "turn_1",
    ...over,
  };
  // `undefined` means "leave this key out" (a tool event has no turn_id).
  for (const [k, v] of Object.entries(event)) if (v === undefined) delete event[k];
  return event;
}

export function tempTrackerHome(): string {
  return join(mkdtempSync(join(tmpdir(), "ahood-tracker-test-")), "tracker");
}

/** Every file under `dir`, recursively, with its bytes. */
export function allFiles(dir: string): { path: string; text: string; mode: number }[] {
  const out: { path: string; text: string; mode: number }[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push({ path: p, text: readFileSync(p, "utf-8"), mode: st.mode & 0o777 });
    }
  };
  try {
    walk(dir);
  } catch {
    // no folder yet
  }
  return out;
}
