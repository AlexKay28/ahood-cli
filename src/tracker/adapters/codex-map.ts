import { createHash } from "node:crypto";
import { SCHEMA_VERSION, type AgentActivityEvent, type Cost, type ToolInfo, type Usage } from "../agent-activity/schema.js";
import { classifyToolKind, failureClassFromExit, toolInfoFromShell } from "../classify.js";

// Codex CLI hook input -> schema_version 1 events (ahood#2146). Pure: no disk, no clock unless given one. It is the
// one place that knows the shape of Codex's hook payloads (codex-cli 0.177.3, measured in the R0 spike, ahood#2137).
//
// THE HOOK SET IS MINIMAL ON PURPOSE (owner decision on ahood#2132). Every hook Codex runs costs a process spawn
// (about 160 ms when synchronous), so capture asks for five events and nothing else:
//   SessionStart       session_id, model, source
//   PostModelRequest   request_id, attempt_number, kind, status, model, token_usage, agent_id
//   PostToolUse        turn_id, tool_name, tool_input.command (classified and hashed, never kept), tool_response
//                      (only apply_patch's first line, "Exit code: N"), tool_use_id, agent_id
//   PermissionRequest  turn_id, tool_name, agent_id
//   Stop               turn_id
// Prompts, assistant messages, tool output, patches, paths (cwd, transcript_path) and `tool_input` other than the
// command are never read into an event (transcript_path only says where the exit code is, see below).
//
// WHAT THE SET DOES NOT SHOW, AND WHAT THE MAPPER DOES ABOUT IT:
//   - There is no UserPromptSubmit, so a turn starts when its first request, tool or permission is seen
//     (turn.started, provenance "inferred:first_event_of_turn"); Stop ends it.
//   - A shell command's result carries NO exit code at the hook (tool_response is the bare stdout). The caller may
//     find it in Codex's rollout (`shellExit`, codex-rollout.ts, ahood-cli#320): then the result is that code, with
//     provenance "observed:rollout". Otherwise it is tool.completed with an explicit `exit_code: null` ("result not
//     reported"), never 0. apply_patch is the exception: its response starts with "Exit code: N".
//   - Hooks carry no duration, so tool and request durations are null.
//   - There is no tool id on PermissionRequest, so a permission is not joined to its tool (tool_ref null). Its
//     answer is not observable either: the next PostToolUse of the same kind of tool is taken as "approved"
//     (provenance "inferred:tool_completed"); a denied one is cleared by any later activity of the agent.
//   - `approvals_reviewer = "auto_review"` makes Codex resolve a PermissionRequest itself in 2.5-4.3 s with nobody
//     waiting. The caller says so (`autoReview`), and then no input.requested is emitted at all.
//   - Subagents: there is no SubagentStart. The first hook that carries an `agent_id` announces the agent
//     (agent.started, "inferred:first_event_of_agent"); its end is not observable (no SubagentStop), so there is no
//     agent.ended. Codex's collaboration tools (their names are concatenated: `collaborationspawn_agent`) carry no
//     agent id of the child and are not mapped.
//   - A compaction request (PostModelRequest kind "foreground_compaction") is counted as one compaction: it is a
//     request that happened, but only its end is seen, so start and end are both stamped at the end.
//   - Not in the set, not mapped: SessionEnd (it only fires on /quit, where an async hook is killed with Codex),
//     interrupts (never verified), plans (Codex 0.177.3 has no update_plan), cost (Codex reports none).

export const CODEX_HOOK_EVENTS = ["SessionStart", "PostModelRequest", "PostToolUse", "PermissionRequest", "Stop"] as const;
export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

/** The names Codex writes into `hooks.state` keys (`<hooks.json>:<name>:<group>:<handler>`), verified in the 0.177.3 binary. */
export const CODEX_HOOK_STATE_NAMES: Record<CodexHookEvent, string> = {
  SessionStart: "session_start",
  PostModelRequest: "post_model_request",
  PostToolUse: "post_tool_use",
  PermissionRequest: "permission_request",
  Stop: "stop",
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ID_OK = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** An opaque identifier from a Codex string, or null. Anything that is not already one is made one, never passed through. */
export function idOf(v: unknown): string | null {
  if (typeof v !== "string" || v === "") return null;
  if (ID_OK.test(v)) return v;
  const cleaned = v.replace(/[^A-Za-z0-9_.:@-]/g, "_").slice(0, 128);
  return cleaned === "" ? null : cleaned;
}

const intOf = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** An event id from its parts: ':' joins them (a run of id characters never reaches the credential scan's 48-character blob rule), and an overlong one is cut and hashed. */
function eventId(...parts: (string | number)[]): string {
  const id = ["cx", ...parts].join(":").replace(/[^A-Za-z0-9_.:@-]/g, "_");
  if (id.length <= 128) return id;
  return `${id.slice(0, 110)}:${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

/** What survives between two hook processes of one session. Small and JSON-safe: the hook writes it to a file. */
export type CodexSessionState = {
  v: 1;
  /** The open root turn, or null. */
  turn: string | null;
  /** Recently ended root turns, so a repeated Stop is not a second turn.ended. */
  endedTurns: string[];
  /** Agents already announced. */
  agents: string[];
  /** check_key -> how many attempts so far. */
  attempts: Record<string, number>;
  /** Open permission requests, oldest first: the tool kind asked about, for the "approved" inference. */
  inputs: { id: string; tool: string }[];
  inputN: number;
  /** Tool events seen, for the id of one whose hook carried no tool_use_id. */
  calls: number;
  starts: number;
  /** The projects this session was recorded for: whose data this file is. Absent in files written by 1.0.3 and older. */
  projects?: string[];
  /** Milliseconds since the epoch of the newest hook seen; the hook prunes old state files by file time. */
  touched: number;
};

export function newCodexState(now: Date = new Date()): CodexSessionState {
  return { v: 1, turn: null, endedTurns: [], agents: [], attempts: {}, inputs: [], inputN: 0, calls: 0, starts: 0, touched: now.getTime() };
}

const MAX_ENDED_TURNS = 20;
const MAX_AGENTS = 50;
const MAX_ATTEMPT_KEYS = 200;
const MAX_INPUTS = 10;

export type CodexMapContext = {
  now: Date;
  projectId: string;
  /** The device secret that keys check hashes; null leaves check_key out. */
  secret: Buffer | null;
  connectionId?: string;
  /** `approvals_reviewer = "auto_review"` is in force: Codex answers permission requests itself, so nobody waits. */
  autoReview?: boolean;
  /** The exit code Codex recorded for this hook's shell command; null or absent when it is not known. */
  shellExit?: number | null;
};

const SHELL_TOOLS = /^(bash|shell|exec_command|local_shell)$/i;
const MCP_TOOL = /^mcp__/i;

/** What a hook's `tool_input.command` is, as one string to classify: a string, or an argv list. Null when it is neither. */
function commandOf(input: unknown): string | null {
  if (!isRecord(input)) return null;
  const c = input.command ?? input.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) return c.join(" ");
  return null;
}

/** The command of a PostToolUse hook for a shell tool, or null for any other hook. */
export function shellCommandOf(payload: Record<string, unknown>): string | null {
  return payload.hook_event_name === "PostToolUse" && toolKindOf(payload.tool_name) === "shell" ? commandOf(payload.tool_input) : null;
}

/** How many files an apply_patch touches: the "*** Add|Update|Delete File:" headers, counted and dropped. */
function patchFileCount(input: unknown): number | null {
  const text = isRecord(input) && typeof input.command === "string" ? input.command : null;
  if (text === null) return null;
  return (text.match(/^\*\*\* (?:Add|Update|Delete) File:/gm) ?? []).length;
}

/** "Exit code: N" at the start of an apply_patch response, or null. Only the number leaves this function. */
function patchExit(response: unknown): number | null {
  if (typeof response !== "string") return null;
  const m = /^Exit code: (\d{1,3})\b/.exec(response);
  return m ? Number(m[1]) : null;
}

function usageOf(raw: unknown): Usage {
  if (!isRecord(raw)) return { input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: true };
  // input_tokens already contains the cached part (R0 spike: input_includes_cache = true).
  return {
    input: intOf(raw.input_tokens),
    output: intOf(raw.output_tokens),
    cache_read: intOf(raw.cached_input_tokens),
    cache_write: intOf(raw.cache_write_input_tokens),
    reasoning: intOf(raw.reasoning_output_tokens),
    input_includes_cache: true,
  };
}

/** Codex reports no cost: unknown, never zero. */
const NO_COST: Cost = { estimated_usd: null, billed_usd: null };

const SOURCES = ["startup", "resume", "clear", "compact"] as const;

type Out = AgentActivityEvent[];

/**
 * One hook input in, the events it stands for out; `state` is updated in place and is what the next hook of the same
 * session gets. Never throws: unknown or content-bearing input maps to [].
 */
export function mapCodexHook(payload: unknown, state: CodexSessionState, ctx: CodexMapContext): Out {
  try {
    return mapInner(payload, state, ctx);
  } catch {
    return [];
  }
}

function mapInner(payload: unknown, state: CodexSessionState, ctx: CodexMapContext): Out {
  if (!isRecord(payload)) return [];
  const name = payload.hook_event_name;
  if (typeof name !== "string" || !(CODEX_HOOK_EVENTS as readonly string[]).includes(name)) return [];
  const sessionId = idOf(payload.session_id);
  if (!sessionId) return [];
  const agentId = idOf(payload.agent_id);
  const turnId = idOf(payload.turn_id);
  const at = ctx.now.getTime();
  const out: Out = [];
  const make = (event: string, id: string, extra: Record<string, unknown>, provenance: Record<string, string>, agent: string | null = agentId): void => {
    out.push({
      schema_version: SCHEMA_VERSION,
      event,
      event_id: id,
      seq: 0,
      timestamp: ctx.now.toISOString(),
      connection_id: ctx.connectionId ?? "conn_local",
      project_id: ctx.projectId,
      harness: "codex",
      session_id: sessionId,
      agent_id: agent,
      parent_agent_id: null,
      task_ref: null,
      provenance,
      ...extra,
    } as unknown as AgentActivityEvent);
  };

  // A subagent's first hook announces it. Its turns are the parent's business (agent hooks carry their own turn ids,
  // which would read as the root session starting and ending turns), so agent-scoped events never touch the turn.
  if (agentId !== null && !state.agents.includes(agentId)) {
    state.agents.push(agentId);
    if (state.agents.length > MAX_AGENTS) state.agents.shift();
    make("agent.started", eventId(sessionId, "agent", agentId), { agent_type: null }, { agent: "inferred:first_event_of_agent" });
  }
  const openTurn = (): void => {
    if (agentId !== null || turnId === null || state.turn === turnId || state.endedTurns.includes(turnId)) return;
    state.turn = turnId;
    make("turn.started", eventId(sessionId, "turn", turnId, "start"), { turn_id: turnId }, { turn: "inferred:first_event_of_turn" });
  };

  switch (name as CodexHookEvent) {
    case "SessionStart": {
      if (agentId !== null) break;
      state.starts += 1;
      const source = SOURCES.find((s) => s === payload.source) ?? "unknown";
      const model = idOf(payload.model);
      make(
        "session.started",
        eventId(sessionId, "start", state.starts),
        { source, model },
        { source: source === "unknown" ? "inferred:unavailable" : "observed:hook", model: model ? "observed:hook" : "inferred:unavailable" },
      );
      break;
    }
    case "PostModelRequest": {
      openTurn();
      const requestId = idOf(payload.request_id);
      if (!requestId) break;
      const attempt = intOf(payload.attempt_number);
      const status = payload.status;
      const model = idOf(payload.model);
      const compaction = payload.kind === "foreground_compaction";
      if (attempt !== null && attempt > 1) {
        make("model.request.retry", eventId(sessionId, "retry", requestId, attempt), { request_id: requestId, attempt, failure_class: null }, { retry: "observed:hook" });
      }
      // A failed request has no usage to count: only a completed one (or one that carries usage) is a request.
      if (status === "completed" || (status === undefined && isRecord(payload.token_usage))) {
        make(
          "model.request.completed",
          eventId(sessionId, "request", requestId, attempt ?? 1),
          { request_id: requestId, model, usage: usageOf(payload.token_usage), cost: NO_COST, duration_ms: null },
          { usage: isRecord(payload.token_usage) ? "observed:hook" : "inferred:unavailable", cost: "inferred:unavailable" },
        );
        if (compaction) {
          make("compaction.started", eventId(sessionId, "compaction", requestId, "start"), { compaction_id: requestId }, { compaction: "inferred:compaction_request" });
          make("compaction.ended", eventId(sessionId, "compaction", requestId, "end"), { compaction_id: requestId }, { compaction: "inferred:compaction_request" });
        }
      }
      break;
    }
    case "PermissionRequest": {
      openTurn();
      if (ctx.autoReview) break;
      const tool = toolKindOf(payload.tool_name);
      state.inputN += 1;
      const inputId = eventId(sessionId, "input", turnId ?? "none", state.inputN);
      state.inputs.push({ id: inputId, tool });
      if (state.inputs.length > MAX_INPUTS) state.inputs.shift();
      make("input.requested", inputId, { input_id: inputId, input_kind: "permission", tool_ref: null }, { input: "observed:hook", tool_ref: "inferred:unjoinable" });
      break;
    }
    case "PostToolUse": {
      openTurn();
      mapTool(payload, state, ctx, sessionId, make);
      // The tool ran, so the permission it asked for (the oldest open one for this kind of tool) was approved.
      const kind = toolKindOf(payload.tool_name);
      const idx = state.inputs.findIndex((i) => i.tool === kind);
      if (idx >= 0 && !ctx.autoReview) {
        const [open] = state.inputs.splice(idx, 1);
        make("input.resolved", eventId(sessionId, "resolved", open.id), { input_id: open.id, outcome: "approved" }, { outcome: "inferred:tool_completed" });
      }
      break;
    }
    case "Stop": {
      if (agentId !== null || turnId === null) break;
      if (state.endedTurns.includes(turnId)) break; // a repeated Stop
      openTurn();
      state.turn = null;
      state.endedTurns.push(turnId);
      if (state.endedTurns.length > MAX_ENDED_TURNS) state.endedTurns.shift();
      make("turn.ended", eventId(sessionId, "turn", turnId, "end"), { turn_id: turnId }, { turn: "observed:hook" });
      break;
    }
  }
  return out;
}

/** "shell", "patch", "mcp", "other": what a permission or a tool is about, never its name. */
function toolKindOf(toolName: unknown): string {
  if (typeof toolName !== "string") return "other";
  if (SHELL_TOOLS.test(toolName)) return "shell";
  if (classifyToolKind(toolName) === "file_change") return "patch";
  if (MCP_TOOL.test(toolName)) return "mcp";
  return "other";
}

type Emit = (event: string, id: string, extra: Record<string, unknown>, provenance: Record<string, string>) => void;

function mapTool(payload: Record<string, unknown>, state: CodexSessionState, ctx: CodexMapContext, sessionId: string, emit: Emit): void {
  const kind = toolKindOf(payload.tool_name);
  const call = idOf(payload.tool_use_id);
  state.calls += 1;
  const callPart = call ?? `n${state.calls}`;
  const id = (suffix: string) => eventId(sessionId, "tool", callPart, suffix);
  if (kind === "shell") {
    const command = commandOf(payload.tool_input);
    if (command === null) return;
    // An explicit null when the code is not known, or when the command's shape hides the check's own. Never 0.
    const tool: ToolInfo = toolInfoFromShell({ command, exitCode: ctx.shellExit ?? null }, ctx.secret);
    if (tool.check_key) {
      const next = (state.attempts[tool.check_key] ?? 0) + 1;
      state.attempts[tool.check_key] = next;
      tool.attempt = next;
      const keys = Object.keys(state.attempts);
      if (keys.length > MAX_ATTEMPT_KEYS) delete state.attempts[keys[0]];
    }
    if (call) tool.tool_ref = call;
    const exit = tool.exit_code ?? null;
    const failed = exit !== null && exit !== 0;
    emit(
      failed ? "tool.failed" : "tool.completed",
      id(failed ? "failed" : "done"),
      { tool },
      { tool: "observed:hook", category: "derived:command_pattern", check_label: "derived:command_pattern", exit_code: exit === null ? "inferred:unreported" : "observed:rollout" },
    );
    return;
  }
  if (kind === "patch") {
    const base: ToolInfo = { kind: idOf(payload.tool_name)?.toLowerCase() ?? "apply_patch", category: "file_change" };
    if (call) base.tool_ref = call;
    const files = patchFileCount(payload.tool_input);
    if (files !== null) base.files_changed = files;
    const exit = patchExit(payload.tool_response);
    if (exit !== null && exit !== 0) {
      emit("tool.failed", id("failed"), { tool: { ...base, exit_code: exit, failure_class: failureClassFromExit(exit) } }, { tool: "observed:hook", category: "derived:tool_name", exit_code: "observed:hook" });
      return;
    }
    emit("tool.completed", id("done"), { tool: base }, { tool: "observed:hook", category: "derived:tool_name" });
    return;
  }
  if (kind === "mcp") {
    // Not exercised in the R0 spike: recognized by the `mcp__<server>__<tool>` naming convention only. The server
    // and tool names are not kept.
    const tool: ToolInfo = { kind: "mcp", category: "other" };
    if (call) tool.tool_ref = call;
    emit("tool.completed", id("done"), { tool }, { tool: "observed:hook", kind: "inferred:name_prefix" });
  }
  // Anything else (web search, collaboration tools, ...) is not an event.
}
