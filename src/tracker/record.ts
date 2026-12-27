import { randomBytes } from "node:crypto";
import { consentFor, readDeviceSecret, resolveConsentRoot } from "./consent.js";
import { toolInfoFromShell } from "./classify.js";
import { SCHEMA_VERSION, type AgentActivityEvent } from "./agent-activity/schema.js";
import { admitEvent } from "./redact.js";
import { appendEvent, type AppendResult } from "./queue.js";
import { dropForgotten } from "./project-data.js";
import { ensureWorker } from "./worker.js";
import { noteSkippedRoot } from "./skipped.js";

// What an adapter will call (adapters themselves are a later step, ahood#2139
// is local-only). The single entry that turns "a hook fired in this directory"
// into at most one queued event, and that is where pause and consent bite.

export type RecordResult = AppendResult | { status: "skipped"; reason: "not_enabled" | "paused" };

/**
 * Queues `raw` for the project that owns `cwd`, if (and only if) tracking is
 * enabled and not paused there. With no consent nothing is read, created or
 * written: an adapter calling this on a machine that never opted in is a no-op.
 */
export function recordEvent(cwd: string, raw: unknown, now: Date = new Date()): RecordResult {
  const root = resolveConsentRoot(cwd);
  const consent = consentFor(root);
  if (!consent || !consent.enabled) {
    noteSkippedRoot(root, now);
    return { status: "skipped", reason: "not_enabled" };
  }
  if (consent.paused) return { status: "skipped", reason: "paused" };
  const result = appendEvent(consent.project_id, raw, now);
  dropForgotten(consent.project_id);
  // Sync mode only: queueing is all a local-only or never-enabled project does. The worker is what uploads,
  // and it is started here, lazily, the first time an event needs it.
  if (result.status === "queued" && consent.mode === "sync") ensureWorker();
  return result;
}

// --- the preview sample ---------------------------------------------------------

/** Placeholder used when nothing is enabled yet. Never a real id. */
export const PREVIEW_PROJECT_ID = "prj_preview";

/**
 * A synthetic `tool.completed` event built through the SAME path a real shell
 * observation takes (toolInfoFromShell, then the admission gate), so what
 * `ahood track preview` prints is what would be written, field for field.
 * The synthetic command and output exist only inside this function; both are
 * deliberately credential-shaped to show they do not survive.
 */
export function sampleToolEvent(projectId: string = PREVIEW_PROJECT_ID, now: Date = new Date()): AgentActivityEvent {
  const secret = readDeviceSecret() ?? Buffer.alloc(32);
  const tool = toolInfoFromShell(
    {
      command: "cd app && API_TOKEN=sample-not-a-secret npm run test -- --reporter dot",
      exitCode: 1,
      durationMs: 4200,
      attempt: 1,
      output: "FAIL src/example.test.ts -- Authorization: Bearer sample-not-a-secret",
    },
    secret,
  );
  const event = {
    schema_version: SCHEMA_VERSION,
    event: "tool.failed",
    event_id: `evt_${randomBytes(6).toString("hex")}`,
    seq: 1,
    timestamp: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    connection_id: "conn_preview",
    project_id: projectId,
    harness: "claude-code",
    session_id: "sess_preview",
    agent_id: null,
    parent_agent_id: null,
    task_ref: null,
    provenance: { tool: "observed:hook", check_key: "derived:command_pattern" },
    tool,
  };
  const admitted = admitEvent(event);
  if (!admitted.ok) throw new Error(`The preview sample was rejected by the admission gate (${admitted.reason}); this is a bug in the tracker.`);
  return admitted.event;
}

/** Every key path in a value, `tool.exit_code` style, for the preview's field list. Arrays contribute `[]`. */
export function fieldPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return value.length > 0 ? fieldPaths(value[0], `${prefix}[]`) : [prefix];
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => fieldPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  return [prefix];
}

/** What is never recorded, in the words the consent text uses. */
export const NEVER_RECORDED = ["prompts and replies", "commands", "file paths and contents", "command output", "error text", "environment values"];
