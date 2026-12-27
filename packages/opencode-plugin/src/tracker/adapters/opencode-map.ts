import { SCHEMA_VERSION, type AgentActivityEvent, type Cost, type ToolInfo, type Usage } from "../agent-activity/schema.js";
import { checkExitHidden, failureClassFromExit, toolInfoFromShell } from "../classify.js";
import { opencodeToolKind } from "../tool-kinds.js";

// OpenCode (v2 bus events) -> schema_version 1 events (ahood#2140). Pure: no disk, no clock unless asked, no
// network. It is the one place that knows OpenCode's event shapes, and @ahood/opencode-plugin ships a verbatim
// copy of this file (the plugin cannot import CLI code), so what the CLI tests is exactly what runs in the plugin.
//
// WHAT IS READ. The mapper keeps a closed list of EVENT TYPES (OPENCODE_CAPTURED_TYPES). An event of any other
// type is dropped before its `data` is looked at, so the content-bearing events -- session.text.*,
// session.reasoning.*, session.compaction.delta, session.inbox.* (prompt text), session.renamed (title),
// session.instructions.updated, shell.* and tool.progress -- can never leak a field by someone adding one to a
// mapping later. Inside a listed type only the named fields are read:
//   session.created           sessionID, parentID, agent, model.id
//   session.forked            sessionID
//   session.execution.*       sessionID, error.type
//   session.step.started      assistantMessageID, model.id, started
//   session.step.ended        assistantMessageID, tokens, cost
//   session.usage.updated     tokens, cost (cumulative for the session; see USAGE below)
//   session.retry.scheduled   assistantMessageID, attempt, error.type
//   session.tool.input.started id, name
//   session.tool.called       id, input.command (shell only: classified and hashed by toolInfoFromShell, never kept)
//   session.tool.success/failed id, metadata.exit, metadata.files (a COUNT), error.type
//   permission.asked          id, sessionID, source.id (the tool call id, as an opaque tool_ref)
//   permission.replied        requestID, reply
//   session.compaction.started/ended/failed   inputID (opaque), reason is not read
//   session.archived/deleted  sessionID
// `error.message`, `error.response`, tool `content`, `input` other than `command`, `permission.asked.resources`
// and `.save` (command text), file paths and patches are never read.
//
// MEASURED RULES (R0 spike, ahood#2137 section 3):
//   - The tool NAME is only on session.tool.input.started; later tool events are joined to it by call id.
//   - A shell command that fails is a session.tool.success with metadata.exit != 0 (there is no tool.failed
//     for it): it becomes tool.failed with exit_code. exit 0 is tool.completed. A missing exit is an explicit
//     null, which the projection records as "unknown", never "passed".
//   - USAGE. session.step.ended is one request each (request_id = the assistant message id). session.usage.updated
//     is the CUMULATIVE session total and also counts requests that never produce a step (title generation,
//     compaction), and it persists across quit and resume. Both are kept without double counting: steps are
//     summed, and at the end of a turn the part of the total no step accounts for is emitted once as one extra
//     request (`<session>:untracked:<n>`). A session first seen mid-way (resume, server restart) starts from a
//     baseline so history before we were watching is not counted as new.
//   - cost 0 is "unknown" (the free model and subscription billing both report 0), never a zero cost.
//   - A child session (session.created with parentID) is an agent of its root session: its events carry the root's
//     session_id and agent_id = the child's own session id. A fork is NOT a child: session.forked marks the
//     session as independent, and a fork whose created event arrives first is unverified (spike did not test it).
//   - No event on resume or quit: nothing is emitted for them; the projection infers the end.
//   - Every tool call is a tool.* event whose kind comes from tool-kinds.ts (ahood#2178); the name is looked up and dropped.
//   - Not mapped: first-token time and generation rate (never emitted by OpenCode 2.1.2), plans (no to-do tool).

/** Event types the mapper reads. Everything else is dropped untouched. */
export const OPENCODE_CAPTURED_TYPES = [
  "session.created",
  "session.forked",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.ended",
  "session.usage.updated",
  "session.retry.scheduled",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "permission.asked",
  "permission.replied",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.archived",
  "session.deleted",
] as const;

const CAPTURED: ReadonlySet<string> = new Set(OPENCODE_CAPTURED_TYPES);

export function isCapturedOpencodeType(type: unknown): boolean {
  return typeof type === "string" && CAPTURED.has(type);
}

/** One event as `context.event.subscribe()` yields it. Read defensively: it is typed `unknown` on purpose. */
export type RawOpencodeEvent = { id?: unknown; type?: unknown; created?: unknown; location?: unknown; data?: unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The session an event belongs to, or null. */
export function opencodeEventSession(raw: RawOpencodeEvent): string | null {
  return isRecord(raw.data) && typeof raw.data.sessionID === "string" ? raw.data.sessionID : null;
}

/**
 * The directory the event says its session lives in: the envelope's `location.directory`, else (session.created
 * only) `data.location.directory`. Most events carry one; session.execution.*-started, usage and tool progress do
 * not, so a caller remembers the directory per session.
 */
export function opencodeEventDirectory(raw: RawOpencodeEvent): string | null {
  const fromLocation = (l: unknown) => (isRecord(l) && typeof l.directory === "string" && l.directory !== "" ? l.directory : null);
  return fromLocation(raw.location) ?? (isRecord(raw.data) ? fromLocation(raw.data.location) : null);
}

export interface EventMapper {
  /** Zero or more events for one raw event. Never throws. */
  map(raw: RawOpencodeEvent): AgentActivityEvent[];
}

export type OpencodeMapperOptions = {
  projectId: string;
  /** The device secret that keys check hashes; null leaves check_key out. */
  secret: Buffer | null;
  /** The queue holds a placeholder: the uploader assigns the real connection id and seq. */
  connectionId?: string;
  now?: () => number;
};

// --- helpers -------------------------------------------------------------------

const ID_OK = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** An opaque identifier from an OpenCode string, or null. Anything that is not already one is made one, never passed through. */
function idOf(v: unknown): string | null {
  if (typeof v !== "string" || v === "") return null;
  if (ID_OK.test(v)) return v;
  const cleaned = v.replace(/[^A-Za-z0-9_.:@-]/g, "_").slice(0, 128);
  return cleaned === "" ? null : cleaned;
}

const intOf = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const numOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** `error.type` of a structured error ("provider.invalid-request"): a short vocabulary, not the message. */
function errorClass(error: unknown): string | null {
  return isRecord(error) ? idOf(typeof error.type === "string" ? error.type.slice(0, 64) : null) : null;
}

type Tokens = { input: number; output: number; reasoning: number; cache_read: number; cache_write: number; cost: number };
const ZERO: Tokens = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cost: 0 };

function tokensOf(tokens: unknown, cost: unknown): Tokens | null {
  if (!isRecord(tokens)) return null;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  return {
    input: numOf(tokens.input) ?? 0,
    output: numOf(tokens.output) ?? 0,
    reasoning: numOf(tokens.reasoning) ?? 0,
    cache_read: numOf(cache.read) ?? 0,
    cache_write: numOf(cache.write) ?? 0,
    cost: numOf(cost) ?? 0,
  };
}

const KEYS = ["input", "output", "reasoning", "cache_read", "cache_write", "cost"] as const;
const add = (a: Tokens, b: Tokens): Tokens => Object.fromEntries(KEYS.map((k) => [k, a[k] + b[k]])) as Tokens;
const diff0 = (a: Tokens, b: Tokens): Tokens => Object.fromEntries(KEYS.map((k) => [k, Math.max(0, a[k] - b[k])])) as Tokens;
const isZero = (t: Tokens) => KEYS.every((k) => t[k] === 0);

function usageOf(t: Tokens | null): Usage {
  // input excludes cache reads and writes in OpenCode's accounting (spike: input_includes_cache = false).
  return t
    ? { input: t.input, output: t.output, cache_read: t.cache_read, cache_write: t.cache_write, reasoning: t.reasoning, input_includes_cache: false }
    : { input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: false };
}

/** OpenCode reports cost 0 for free and subscription models: that is "unknown", not free. Real figures are its own estimate, not a bill. */
function costOf(c: number | null): Cost {
  return { estimated_usd: c !== null && c > 0 ? c : null, billed_usd: null };
}

type SessionState = {
  root: string;
  agentId: string | null;
  parentAgentId: string | null;
  isChild: boolean;
  createdSeen: boolean;
  fork: boolean;
  steps: Map<string, { model: string | null; startedMs: number | null }>;
  stepSum: Tokens;
  usageTotal: Tokens | null;
  baseline: Tokens;
  residualEmitted: Tokens;
  residualN: number;
  compactionId: string | null;
};

type CallState = { base: ToolInfo; startedMs: number; exitHidden: boolean };

const MAX_SESSIONS = 500;
const MAX_CALLS = 500;

export class OpencodeMapper implements EventMapper {
  private readonly sessions = new Map<string, SessionState>();
  private readonly forked = new Set<string>();
  private readonly names = new Map<string, string>();
  private readonly calls = new Map<string, CallState>();
  private readonly attempts = new Map<string, number>();
  private counter = 0;
  private readonly connectionId: string;
  private readonly clock: () => number;

  constructor(private readonly opts: OpencodeMapperOptions) {
    this.connectionId = opts.connectionId ?? "conn_local";
    this.clock = opts.now ?? Date.now;
  }

  map(raw: RawOpencodeEvent): AgentActivityEvent[] {
    try {
      return this.mapInner(raw);
    } catch {
      return [];
    }
  }

  // --- state -----------------------------------------------------------------------

  private state(sid: string): SessionState {
    let s = this.sessions.get(sid);
    if (!s) {
      s = {
        root: sid,
        agentId: null,
        parentAgentId: null,
        isChild: false,
        createdSeen: false,
        fork: this.forked.has(sid),
        steps: new Map(),
        stepSum: ZERO,
        usageTotal: null,
        baseline: ZERO,
        residualEmitted: ZERO,
        residualN: 0,
        compactionId: null,
      };
      if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
      this.sessions.set(sid, s);
    }
    return s;
  }

  private nextId(raw: RawOpencodeEvent, n: number, session: string, type: string, at: number): string {
    const base = idOf(raw.id);
    this.counter += 1;
    const id = base ? base : `evt_${session}_${type.replace(/[^a-z]/g, "")}_${at}_${this.counter}`;
    return (n === 0 ? id : `${id}:${n}`).slice(0, 128);
  }

  /** Builds one event for `s`. `extra` is the kind-specific payload; the envelope is fixed here. */
  private make(raw: RawOpencodeEvent, s: SessionState, at: number, n: number, event: string, extra: Record<string, unknown>, provenance: Record<string, string>): AgentActivityEvent {
    return {
      schema_version: SCHEMA_VERSION,
      event,
      event_id: this.nextId(raw, n, s.root, event, at),
      seq: 0,
      timestamp: new Date(at).toISOString(),
      connection_id: this.connectionId,
      project_id: this.opts.projectId,
      harness: "opencode",
      session_id: s.root,
      agent_id: s.agentId,
      parent_agent_id: s.parentAgentId,
      task_ref: null,
      provenance,
      ...extra,
    } as unknown as AgentActivityEvent;
  }

  // --- the mapping -----------------------------------------------------------------

  private mapInner(raw: RawOpencodeEvent): AgentActivityEvent[] {
    const type = raw.type;
    // The allowlist, before anything in `data` is read.
    if (typeof type !== "string" || !CAPTURED.has(type)) return [];
    const data = isRecord(raw.data) ? raw.data : {};
    const sid = idOf(data.sessionID);
    if (sid === null) return [];
    const at = numOf(raw.created) ?? this.clock();
    const out: AgentActivityEvent[] = [];
    const emit = (s: SessionState, event: string, extra: Record<string, unknown>, provenance: Record<string, string>) =>
      out.push(this.make(raw, s, at, out.length, event, extra, provenance));

    if (type === "session.created") return this.created(raw, sid, data, at);
    if (type === "session.forked") {
      this.forked.add(sid);
      const known = this.sessions.get(sid);
      if (known) known.fork = true;
      return [];
    }
    const s = this.state(sid);

    switch (type) {
      case "session.execution.started":
        if (!s.isChild) emit(s, "turn.started", { turn_id: null }, { turn: "observed:event" });
        break;
      case "session.execution.succeeded":
        this.flushUsage(raw, s, at, out);
        if (s.isChild) emit(s, "agent.ended", { outcome: "completed" }, { outcome: "observed:event" });
        else emit(s, "turn.ended", { turn_id: null }, { turn: "observed:event" });
        break;
      case "session.execution.failed":
        this.flushUsage(raw, s, at, out);
        if (s.isChild) emit(s, "agent.ended", { outcome: "failed" }, { outcome: "observed:event" });
        else emit(s, "turn.failed", { turn_id: null, failure_class: errorClass(data.error) }, { turn: "observed:event", failure_class: "observed:event" });
        break;
      case "session.execution.interrupted":
        this.flushUsage(raw, s, at, out);
        if (s.isChild) emit(s, "agent.ended", { outcome: "interrupted" }, { outcome: "observed:event" });
        else emit(s, "turn.interrupted", { turn_id: null }, { turn: "observed:event" });
        break;
      case "session.step.started": {
        const id = idOf(data.assistantMessageID);
        const model = isRecord(data.model) ? idOf(data.model.id) : null;
        if (id) s.steps.set(id, { model, startedMs: numOf(data.started) });
        break;
      }
      case "session.step.ended": {
        const id = idOf(data.assistantMessageID);
        if (!id) break;
        const step = s.steps.get(id);
        s.steps.delete(id);
        const t = tokensOf(data.tokens, data.cost);
        if (t) s.stepSum = add(s.stepSum, t);
        const started = step?.startedMs ?? null;
        emit(
          s,
          "model.request.completed",
          {
            request_id: id,
            model: step?.model ?? null,
            usage: usageOf(t),
            cost: costOf(t ? t.cost : null),
            duration_ms: started !== null && at >= started ? Math.round(at - started) : null,
          },
          { usage: "observed:event", cost: "observed:event" },
        );
        break;
      }
      case "session.usage.updated": {
        const t = tokensOf(data.tokens, data.cost);
        if (!t) break;
        // Resumed or first seen mid-way: what the total holds beyond our steps is history, not new work.
        if (s.usageTotal === null && !s.createdSeen) s.baseline = diff0(t, s.stepSum);
        s.usageTotal = t;
        break;
      }
      case "session.retry.scheduled": {
        const id = idOf(data.assistantMessageID);
        const attempt = intOf(data.attempt);
        if (id && attempt !== null) emit(s, "model.request.retry", { request_id: id, attempt, failure_class: errorClass(data.error) }, { retry: "observed:event" });
        break;
      }
      case "session.tool.input.started": {
        const call = idOf(data.id);
        const name = typeof data.name === "string" ? data.name.slice(0, 64) : null;
        if (call && name) {
          if (this.names.size >= MAX_CALLS) this.names.delete(this.names.keys().next().value as string);
          this.names.set(call, name);
        }
        break;
      }
      case "session.tool.called":
        this.toolCalled(s, data, at, (extra, prov) => emit(s, "tool.started", extra, prov));
        break;
      case "session.tool.success":
      case "session.tool.failed":
        this.toolEnded(type === "session.tool.failed", s, data, at, (event, extra, prov) => emit(s, event, extra, prov));
        break;
      case "permission.asked": {
        const input = idOf(data.id);
        if (!input) break;
        const source = isRecord(data.source) && data.source.type === "tool" ? idOf(data.source.id) : null;
        emit(s, "input.requested", { input_id: input, input_kind: "permission", tool_ref: source }, { input: "observed:event", tool_ref: source ? "observed:permission_source" : "inferred:unjoinable" });
        break;
      }
      case "permission.replied": {
        const input = idOf(data.requestID);
        if (!input) break;
        const reply = data.reply;
        const outcome = reply === "once" || reply === "always" ? "approved" : reply === "reject" ? "denied" : "unknown";
        emit(s, "input.resolved", { input_id: input, outcome }, { outcome: "observed:event" });
        break;
      }
      case "session.compaction.started":
        s.compactionId = idOf(data.inputID);
        emit(s, "compaction.started", { compaction_id: s.compactionId }, { compaction: "observed:event" });
        break;
      case "session.compaction.ended":
      case "session.compaction.failed":
        emit(s, "compaction.ended", { compaction_id: s.compactionId }, { compaction: type === "session.compaction.failed" ? "observed:failed" : "observed:event" });
        s.compactionId = null;
        break;
      case "session.archived":
        if (!s.isChild) emit(s, "session.ended", { reason: "archive" }, { reason: "observed:event" });
        break;
      case "session.deleted":
        if (!s.isChild) emit(s, "session.ended", { reason: "other" }, { reason: "observed:event" });
        break;
    }
    return out;
  }

  private created(raw: RawOpencodeEvent, sid: string, data: Record<string, unknown>, at: number): AgentActivityEvent[] {
    const existing = this.sessions.get(sid);
    if (existing?.createdSeen) return [];
    const s = this.state(sid);
    s.createdSeen = true;
    const parentId = idOf(data.parentID);
    const model = isRecord(data.model) ? idOf(data.model.id) : null;
    // A fork is not a child (R0 spike: children verified, forks not): only a session known not to be a fork becomes an agent.
    if (parentId && !s.fork) {
      const parent = this.sessions.get(parentId);
      s.isChild = true;
      s.root = parent ? parent.root : parentId;
      s.agentId = sid;
      s.parentAgentId = parent ? parent.agentId : null;
      return [
        this.make(raw, s, at, 0, "agent.started", { agent_type: idOf(data.agent) }, { agent: "observed:event", parent: "observed:parent_id" }),
      ];
    }
    return [
      this.make(
        raw,
        s,
        at,
        0,
        "session.started",
        { source: "startup", model },
        { source: "observed:event", model: model ? "observed:event" : "inferred:unavailable", ...(parentId ? { fork: "inferred:fork_unverified" } : {}) },
      ),
    ];
  }

  private toolCalled(s: SessionState, data: Record<string, unknown>, at: number, emit: (extra: Record<string, unknown>, prov: Record<string, string>) => void): void {
    const call = idOf(data.id);
    if (!call) return;
    const name = this.names.get(call) ?? "unknown";
    this.names.delete(call);
    const kind = opencodeToolKind(name);
    const input = isRecord(data.input) ? data.input : {};
    let base: ToolInfo;
    let exitHidden = false;
    // Every call is an event, by kind only (ahood#2178): the name, the input and the output never leave this function.
    if (kind === "shell" && typeof input.command === "string") {
      const info = toolInfoFromShell({ command: input.command }, this.opts.secret);
      delete info.exit_code;
      delete info.failure_class;
      base = info;
      exitHidden = checkExitHidden(input.command);
    } else {
      base = { kind, category: kind === "edit" ? "file_change" : "other" };
    }
    if (this.calls.size >= MAX_CALLS) this.calls.delete(this.calls.keys().next().value as string);
    this.calls.set(call, { base, startedMs: at, exitHidden });
    base.tool_ref = call;
    emit({ tool: { ...base } }, { tool: "observed:event", ...(base.kind === "shell" ? { category: "derived:command_pattern", check_label: "derived:command_pattern" } : { category: "derived:tool_name" }) });
  }

  private toolEnded(failed: boolean, s: SessionState, data: Record<string, unknown>, at: number, emit: (event: string, extra: Record<string, unknown>, prov: Record<string, string>) => void): void {
    const callId = idOf(data.id);
    if (!callId) return;
    const call = this.calls.get(callId);
    this.calls.delete(callId);
    if (!call) return;
    const metadata = isRecord(data.metadata) ? data.metadata : {};
    const tool: ToolInfo = { ...call.base };
    const shell = tool.kind === "shell";
    let exit: number | null = null;
    let hidden = false;
    if (shell) {
      exit = intOf(metadata.exit);
      // The code is another command's than the check's (ahood-cli#323): not reported, never a pass.
      hidden = call.exitHidden && exit !== null;
      if (hidden) exit = null;
      if (!failed) {
        tool.exit_code = exit;
        tool.failure_class = failureClassFromExit(exit);
      } else {
        if (exit !== null) tool.exit_code = exit;
        tool.failure_class = errorClass(data.error) ?? failureClassFromExit(exit);
      }
      if (tool.check_key) {
        const n = (this.attempts.get(tool.check_key) ?? 0) + 1;
        this.attempts.set(tool.check_key, n);
        tool.attempt = n;
      }
    } else {
      if (failed) tool.failure_class = errorClass(data.error);
      if (Array.isArray(metadata.files)) tool.files_changed = metadata.files.length;
    }
    tool.duration_ms = at >= call.startedMs ? Math.round(at - call.startedMs) : null;
    const isFailure = failed || (shell && exit !== null && exit !== 0);
    emit(isFailure ? "tool.failed" : "tool.completed", { tool }, { tool: "observed:event", ...(shell ? { exit_code: hidden ? "derived:hidden_by_shape" : exit === null ? "inferred:unreported" : "observed:event_metadata" } : {}) });
  }

  /** At the end of a turn: the part of the session's usage total that no step accounts for, as one request. */
  private flushUsage(raw: RawOpencodeEvent, s: SessionState, at: number, out: AgentActivityEvent[]): void {
    if (!s.usageTotal) return;
    const target = diff0(diff0(s.usageTotal, s.baseline), s.stepSum);
    const delta = diff0(target, s.residualEmitted);
    if (isZero(delta)) return;
    s.residualEmitted = add(s.residualEmitted, delta);
    s.residualN += 1;
    out.push(
      this.make(
        raw,
        s,
        at,
        out.length,
        "model.request.completed",
        { request_id: `${s.root}${s.agentId ? `.${s.agentId}` : ""}:untracked:${s.residualN}`.slice(0, 128), model: null, usage: usageOf(delta), cost: costOf(delta.cost), duration_ms: null },
        { usage: "derived:session_usage_total", cost: "derived:session_usage_total" },
      ),
    );
  }
}

export function createOpencodeMapper(opts: OpencodeMapperOptions): EventMapper {
  return new OpencodeMapper(opts);
}
