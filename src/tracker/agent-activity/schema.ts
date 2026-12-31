// Verbatim copy of lib/agent-activity/schema.ts from AlexKay28/ahood@f6f0594e (decision D2, ahood#2135); no changes.
/**
 * Normalized agent-activity event contract, schema_version 1.
 *
 * Pure and dependency-free on purpose: no Next, no Supabase, no `@/` imports,
 * no Node-only APIs. The CLI copies this folder verbatim.
 *
 * Metadata only by construction. There is no free-text field anywhere in an
 * event: every string is an opaque identifier or a member of a closed set, and
 * the validator rejects any key that is not listed here (so a `prompt`,
 * `command`, `path` or `error` field can never be enqueued by accident).
 * `null` always means "unknown", never zero.
 */

export const SCHEMA_VERSION = 1 as const;

export const HARNESSES = ["claude-code", "codex", "opencode"] as const;
export type Harness = (typeof HARNESSES)[number];

export const EVENT_KINDS = [
  "session.started",
  "turn.started",
  "turn.ended",
  "turn.failed",
  "turn.interrupted",
  "model.request.completed",
  "model.request.retry",
  "tool.started",
  "tool.completed",
  "tool.failed",
  "input.requested",
  "input.resolved",
  "agent.started",
  "agent.ended",
  "plan.updated",
  "compaction.started",
  "compaction.ended",
  "session.ended",
  "tracker.heartbeat",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const TOOL_CATEGORIES = ["test", "lint", "build", "file_change", "other"] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

/**
 * Closed vocabulary for `ToolInfo.check_label` (owner decision on #2132,
 * 2026-12-15): executable plus sub-command from this fixed list, never
 * arguments or paths. Anything not on the list is sent as "shell check".
 * Adding a value is a schema change: update both copies and the fixtures.
 */
export const CHECK_LABELS = [
  "npm test", "pnpm test", "yarn test", "bun test", "npm run test", "npm run lint", "npm run build",
  "npm run typecheck", "vitest", "jest", "mocha", "pytest", "go test", "go vet", "go build",
  "cargo test", "cargo nextest", "cargo clippy", "cargo fmt", "cargo build", "cargo check",
  "make test", "make lint", "make build", "make", "deno test", "playwright test", "dotnet test",
  "mvn test", "gradle test", "eslint", "ruff", "mypy", "pyright", "flake8", "pylint", "prettier",
  "biome", "shellcheck", "tsc", "next lint", "next build", "vite build", "webpack", "rollup",
  "esbuild", "docker build", "shell check",
] as const;
export type CheckLabel = (typeof CHECK_LABELS)[number];

export const TASK_STATUSES = [
  "pending",
  "running",
  "waiting",
  "blocked",
  "failed",
  "done",
  "canceled",
  "superseded",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** "observed:hook", "derived:command_pattern", "inferred:idle_timeout". */
export type Provenance = Record<string, string>;

/** Token counters. null = unknown. See `input_includes_cache`. */
export interface Usage {
  /** Input tokens as the provider reported them. */
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  /** Reasoning tokens. Treated as a subset of `output`, never added to it. */
  reasoning: number | null;
  /**
   * true: `input` already contains cache_read and cache_write, so they are not
   * added again. false: `input` is the uncached part only.
   */
  input_includes_cache: boolean;
}

/** Money in USD. null = unknown. Billed beats estimated when both exist. */
export interface Cost {
  estimated_usd: number | null;
  billed_usd: number | null;
}

export interface ToolInfo {
  /** Opaque kind such as "shell", "edit", "mcp". */
  kind: string;
  category: ToolCategory;
  /** Opaque keyed hash of the normalized command; never the command itself. */
  check_key?: string | null;
  /** Human label from the closed CHECK_LABELS vocabulary; never free text. */
  check_label?: CheckLabel | null;
  /**
   * Opaque per-call reference so a permission request can be joined to its
   * tool call where the harness allows it. Never derived from content.
   */
  tool_ref?: string | null;
  /**
   * Exit status. Explicit null = the harness cannot report one (e.g. Codex
   * shell hooks): the projection records the attempt as "unknown", never
   * "passed". Absent = not applicable; the event kind decides. A non-zero value
   * on tool.completed is treated as a failure.
   */
  exit_code?: number | null;
  failure_class?: string | null;
  duration_ms?: number | null;
  attempt?: number | null;
  files_changed?: number | null;
}

export interface PlanTask {
  task_ref: string;
  status: TaskStatus;
  /** false = optional / out of scope: excluded from the denominator. */
  required: boolean;
  parent_ref: string | null;
}

export interface PlanSnapshot {
  version: number;
  tasks: PlanTask[];
}

export interface Envelope {
  schema_version: typeof SCHEMA_VERSION;
  event_id: string;
  /** Monotonic per connection. Ordering is (timestamp, seq). */
  seq: number;
  /** ISO 8601 UTC. */
  timestamp: string;
  connection_id: string;
  project_id: string;
  harness: Harness;
  session_id: string;
  agent_id: string | null;
  parent_agent_id: string | null;
  task_ref: string | null;
  provenance: Provenance;
}

type E<K extends EventKind, P> = Envelope & { event: K } & P;

export type SessionStarted = E<
  "session.started",
  { source: "startup" | "resume" | "clear" | "compact" | "unknown"; model: string | null }
>;
export type TurnStarted = E<"turn.started", { turn_id: string | null }>;
export type TurnEnded = E<"turn.ended", { turn_id: string | null }>;
export type TurnFailed = E<"turn.failed", { turn_id: string | null; failure_class: string | null }>;
export type TurnInterrupted = E<"turn.interrupted", { turn_id: string | null }>;
export type ModelRequestCompleted = E<
  "model.request.completed",
  { request_id: string; model: string | null; usage: Usage; cost: Cost; duration_ms: number | null }
>;
export type ModelRequestRetry = E<
  "model.request.retry",
  { request_id: string; attempt: number; failure_class: string | null }
>;
export type ToolStarted = E<"tool.started", { tool: ToolInfo }>;
export type ToolCompleted = E<"tool.completed", { tool: ToolInfo }>;
export type ToolFailed = E<"tool.failed", { tool: ToolInfo }>;
export type InputRequested = E<
  "input.requested",
  { input_id: string; input_kind: "permission" | "question" | "other"; tool_ref?: string | null }
>;
export type InputResolved = E<
  "input.resolved",
  { input_id: string; outcome: "approved" | "denied" | "answered" | "unknown" }
>;
export type AgentStarted = E<"agent.started", { agent_type: string | null }>;
export type AgentEnded = E<"agent.ended", { outcome: "completed" | "failed" | "interrupted" | "unknown" }>;
export type PlanUpdated = E<"plan.updated", { plan: PlanSnapshot }>;
export type CompactionStarted = E<"compaction.started", { compaction_id: string | null }>;
export type CompactionEnded = E<"compaction.ended", { compaction_id: string | null }>;
export type SessionEnded = E<
  "session.ended",
  { reason: "exit" | "clear" | "archive" | "idle" | "other" }
>;
export type TrackerHeartbeat = E<"tracker.heartbeat", Record<never, never>>;

export type AgentActivityEvent =
  | SessionStarted
  | TurnStarted
  | TurnEnded
  | TurnFailed
  | TurnInterrupted
  | ModelRequestCompleted
  | ModelRequestRetry
  | ToolStarted
  | ToolCompleted
  | ToolFailed
  | InputRequested
  | InputResolved
  | AgentStarted
  | AgentEnded
  | PlanUpdated
  | CompactionStarted
  | CompactionEnded
  | SessionEnded
  | TrackerHeartbeat;

// ---------------------------------------------------------------------------
// Validator: a small table-driven checker. Every object is closed (unknown
// keys are errors), which is what makes the contract metadata-only.
// ---------------------------------------------------------------------------

type Spec =
  | { t: "id" }
  | { t: "int" }
  | { t: "num" }
  | { t: "bool" }
  | { t: "time" }
  | { t: "enum"; values: readonly string[] }
  | { t: "nullable"; of: Spec }
  | { t: "optional"; of: Spec }
  | { t: "obj"; fields: Record<string, Spec> }
  | { t: "arr"; of: Spec; max: number }
  | { t: "provenance" };

const id: Spec = { t: "id" };
const int: Spec = { t: "int" };
const num: Spec = { t: "num" };
const bool: Spec = { t: "bool" };
const time: Spec = { t: "time" };
const en = (values: readonly string[]): Spec => ({ t: "enum", values });
const nullable = (of: Spec): Spec => ({ t: "nullable", of });
const optional = (of: Spec): Spec => ({ t: "optional", of });
const obj = (fields: Record<string, Spec>): Spec => ({ t: "obj", fields });

/** Opaque identifiers only: no spaces, no slashes, no free text. */
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const PROVENANCE_RE = /^(observed|derived|inferred)(:[a-z0-9_.-]{1,64})?$/;

const nInt = nullable(int);
const nNum = nullable(num);

const USAGE: Spec = obj({
  input: nInt,
  output: nInt,
  cache_read: nInt,
  cache_write: nInt,
  reasoning: nInt,
  input_includes_cache: bool,
});
const COST: Spec = obj({ estimated_usd: nNum, billed_usd: nNum });
const TOOL: Spec = obj({
  kind: id,
  category: en(TOOL_CATEGORIES),
  check_key: optional(nullable(id)),
  check_label: optional(nullable(en(CHECK_LABELS))),
  tool_ref: optional(nullable(id)),
  exit_code: optional(nInt),
  failure_class: optional(nullable(id)),
  duration_ms: optional(nInt),
  attempt: optional(nInt),
  files_changed: optional(nInt),
});
const PLAN: Spec = obj({
  version: int,
  tasks: {
    t: "arr",
    max: 2000,
    of: obj({
      task_ref: id,
      status: en(TASK_STATUSES),
      required: bool,
      parent_ref: nullable(id),
    }),
  },
});

const ENVELOPE: Record<string, Spec> = {
  schema_version: en(["1"]),
  event: en(EVENT_KINDS),
  event_id: id,
  seq: int,
  timestamp: time,
  connection_id: id,
  project_id: id,
  harness: en(HARNESSES),
  session_id: id,
  agent_id: nullable(id),
  parent_agent_id: nullable(id),
  task_ref: nullable(id),
  provenance: { t: "provenance" },
};

const TURN = { turn_id: nullable(id) };
const PAYLOADS: Record<EventKind, Record<string, Spec>> = {
  "session.started": {
    source: en(["startup", "resume", "clear", "compact", "unknown"]),
    model: nullable(id),
  },
  "turn.started": TURN,
  "turn.ended": TURN,
  "turn.failed": { ...TURN, failure_class: nullable(id) },
  "turn.interrupted": TURN,
  "model.request.completed": {
    request_id: id,
    model: nullable(id),
    usage: USAGE,
    cost: COST,
    duration_ms: nInt,
  },
  "model.request.retry": { request_id: id, attempt: int, failure_class: nullable(id) },
  "tool.started": { tool: TOOL },
  "tool.completed": { tool: TOOL },
  "tool.failed": { tool: TOOL },
  "input.requested": {
    input_id: id,
    input_kind: en(["permission", "question", "other"]),
    tool_ref: optional(nullable(id)),
  },
  "input.resolved": {
    input_id: id,
    outcome: en(["approved", "denied", "answered", "unknown"]),
  },
  "agent.started": { agent_type: nullable(id) },
  "agent.ended": { outcome: en(["completed", "failed", "interrupted", "unknown"]) },
  "plan.updated": { plan: PLAN },
  "compaction.started": { compaction_id: nullable(id) },
  "compaction.ended": { compaction_id: nullable(id) },
  "session.ended": { reason: en(["exit", "clear", "archive", "idle", "other"]) },
  "tracker.heartbeat": {},
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function check(spec: Spec, value: unknown, path: string, errors: string[]): void {
  switch (spec.t) {
    case "id":
      if (typeof value !== "string" || !ID_RE.test(value)) errors.push(`${path}: expected an opaque identifier`);
      return;
    case "int":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        errors.push(`${path}: expected a non-negative integer`);
      }
      return;
    case "num":
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        errors.push(`${path}: expected a non-negative number`);
      }
      return;
    case "bool":
      if (typeof value !== "boolean") errors.push(`${path}: expected a boolean`);
      return;
    case "time":
      if (typeof value !== "string" || !ISO_RE.test(value) || Number.isNaN(Date.parse(value))) {
        errors.push(`${path}: expected an ISO 8601 UTC timestamp`);
      }
      return;
    case "enum": {
      // schema_version arrives as a number; compare on its string form.
      const s = typeof value === "number" ? String(value) : value;
      if (typeof s !== "string" || !spec.values.includes(s)) {
        errors.push(`${path}: expected one of ${spec.values.join(", ")}`);
      }
      return;
    }
    case "nullable":
      if (value !== null) check(spec.of, value, path, errors);
      return;
    case "optional":
      if (value !== undefined) check(spec.of, value, path, errors);
      return;
    case "arr":
      if (!Array.isArray(value) || value.length > spec.max) {
        errors.push(`${path}: expected an array of at most ${spec.max}`);
        return;
      }
      value.forEach((v, i) => check(spec.of, v, `${path}[${i}]`, errors));
      return;
    case "provenance":
      if (!isRecord(value)) {
        errors.push(`${path}: expected a provenance map`);
        return;
      }
      for (const [k, v] of Object.entries(value)) {
        if (!ID_RE.test(k)) errors.push(`${path}.${k}: bad provenance key`);
        if (typeof v !== "string" || !PROVENANCE_RE.test(v)) {
          errors.push(`${path}.${k}: expected observed|derived|inferred[:source]`);
        }
      }
      return;
    case "obj": {
      if (!isRecord(value)) {
        errors.push(`${path}: expected an object`);
        return;
      }
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(spec.fields, key)) errors.push(`${path}.${key}: unknown field`);
      }
      for (const [key, sub] of Object.entries(spec.fields)) {
        if (!Object.hasOwn(value, key) && sub.t !== "optional") {
          errors.push(`${path}.${key}: required`);
          continue;
        }
        check(sub, value[key], `${path}.${key}`, errors);
      }
      return;
    }
  }
}

export type ValidationResult =
  | { ok: true; event: AgentActivityEvent }
  | { ok: false; errors: string[] };

/**
 * Validate one untrusted value as a schema_version 1 event. Unknown keys at
 * any depth are errors. The returned event is the input itself, not a copy.
 */
export function validateEvent(input: unknown): ValidationResult {
  if (!isRecord(input)) return { ok: false, errors: ["event: expected an object"] };
  const kind = input.event;
  if (typeof kind !== "string" || !(EVENT_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, errors: ["event.event: unknown event kind"] };
  }
  if (input.schema_version !== SCHEMA_VERSION) {
    return { ok: false, errors: ["event.schema_version: expected 1"] };
  }
  const errors: string[] = [];
  check(obj({ ...ENVELOPE, ...PAYLOADS[kind as EventKind] }), input, "event", errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, event: input as unknown as AgentActivityEvent };
}

/** Parse JSONL (one event per line, blank lines ignored). Throws on the first invalid line. */
export function parseEventsJsonl(text: string): AgentActivityEvent[] {
  const out: AgentActivityEvent[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") continue;
    const result = validateEvent(JSON.parse(line));
    if (!result.ok) throw new Error(`line ${i + 1}: ${result.errors.join("; ")}`);
    out.push(result.event);
  }
  return out;
}
