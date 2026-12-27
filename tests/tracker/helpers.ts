import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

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

const created: string[] = [];
// Only what this file's tests made. Retried: a worker that a test started may still be writing its last file.
afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A tracker folder that does not exist yet, inside a temporary folder that is removed after the test file. */
export function tempTrackerHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahood-tracker-test-"));
  created.push(dir);
  return join(dir, "tracker");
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
