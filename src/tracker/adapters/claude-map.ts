import { randomBytes } from "node:crypto";
import { checkExitHidden, toolInfoFromShell } from "../classify.js";
import type { TaskStatus, ToolInfo } from "../agent-activity/schema.js";
import { claudeToolKind, type ToolKind } from "../tool-kinds.js";
import { readSubagentRequests, readTranscriptRequests, subagentTranscriptPath, type SubagentCursor, type TranscriptRequest } from "./claude-transcript.js";

// Claude Code hook input -> agent-activity events (ahood#2141). Pure apart from reading the transcript tail through
// the injected reader: no consent, no queue, no clock of its own, so the whole mapping is testable on recorded hook
// sequences. The hook script (claude-hook.ts) owns consent, the per-session state file and the queue.
//
// What each hook becomes, measured on Claude Code 2.1.330 (the R0 spike, #2137):
//   SessionStart        session.started (model only if the payload has one; otherwise it arrives with the first request)
//   UserPromptSubmit    turn.started. The prompt is never read: only `prompt_id`.
//   PreToolUse          tool.started for every tool; its kind comes from the closed vocabulary in tool-kinds.ts (ahood#2178)
//   PostToolUse         tool.completed; a shell tool has exit_code 0 because Claude only reports a non-zero exit through
//                       PostToolUseFailure. A check whose shape hides its exit (`... | tail`, `...; echo $?`) has
//                       exit_code null, "not reported" (ahood-cli#323); output is never read to repair it.
//                       So has a command that was started in the background: it has not ended yet.
//   PostToolUseFailure  tool.failed; exit_code is the number in the first line "Exit code N", the rest is dropped.
//                       When the shape hides the check's exit, N is another command's: tool.completed, exit_code null.
//                       Without an exit code the class says why: "timeout" (the harness's own first line) or "tool_error".
//   PermissionRequest   input.requested. It has no tool id, so tool_ref is joined by order only when exactly one open
//                       tool of that name could be the one; otherwise null. `Notification` arrives ~6 s late: ignored.
//   SubagentStart/Stop  agent.started / agent.ended, and at its end the usage in the subagent's own transcript, read
//                       on from a per-agent cursor so that a repeated or resumed stop adds only what is new. A stop whose agent
//                       never started and has no agent_type is the /compact summariser: dropped (ahood#2155)
//   PreCompact/PostCompact  compaction.started / compaction.ended
//   Stop                usage of the main transcript, then turn.ended -- once per turn: Stop may fire twice for one
//                       prompt, and may be missing altogether in headless runs
//   SessionEnd          the same flush, for the subagents too (one may never report its stop), closes an unclosed turn, session.ended. Enqueue only: the budget is shared.
//   TaskCreated/TaskCompleted  plan.updated, only on a version whose hooks were seen to fire (none yet; see below)

export const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Stop",
  "SessionEnd",
] as const;

/** Claude Code versions on which TaskCreated/TaskCompleted were observed to fire. None: 2.1.330 has no task tools. */
export const TASK_HOOK_VERSIONS: readonly string[] = [];

type OpenTool = { name: string; agent: string | null; attempt: number | null; claimed?: true };

export type ClaudeSessionState = {
  v: 1;
  /** check_key -> attempts so far in this session. */
  attempts: Record<string, number>;
  /** Tool calls started and not finished, by tool_use_id. */
  tools: Record<string, OpenTool>;
  /** message.id of every model request already emitted (bounded). */
  seen: string[];
  turnOpen: boolean;
  turnId: string | null;
  perm: { n: number; open: { id: string; ref: string | null } | null };
  compaction: { n: number; open: string | null };
  /** agent_id of every subagent whose SubagentStart was seen (bounded). Absent in state files written before #2155. */
  agents?: string[];
  /** How far each subagent's transcript was read, by agent_id (bounded). Absent in state files written before ahood-cli#321. */
  agentFiles?: Record<string, SubagentCursor>;
  ended: boolean;
  /** Claude Code version read off the transcript, or null before any request. */
  version: string | null;
  plan: { version: number; tasks: Record<string, TaskStatus> };
  /** The projects this session was recorded for: whose data this file is. Absent in files written by 1.0.3 and older. */
  projects?: string[];
  touched: number;
};

export const MAX_TOOLS = 200;
export const MAX_SEEN = 400;
export const MAX_AGENTS = 100;
export const MAX_AGENT_FILES = 500;

export const newSessionState = (now: Date): ClaudeSessionState => ({
  v: 1,
  attempts: {},
  tools: {},
  seen: [],
  turnOpen: false,
  turnId: null,
  perm: { n: 0, open: null },
  compaction: { n: 0, open: null },
  ended: false,
  version: null,
  plan: { version: 0, tasks: {} },
  touched: now.getTime(),
});

export type MapContext = {
  now: Date;
  projectId: string;
  secret: Buffer | null;
  /** Reads the model requests in a transcript's tail. Defaults to the real file reader. */
  readRequests?: (path: unknown) => TranscriptRequest[];
};

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** An opaque identifier, or null: anything that is not already one is made one, never passed through as text. */
export const idOf = (v: unknown): string | null => {
  const s = str(v);
  return s === null ? null : s.replace(/[^A-Za-z0-9_.:@-]/g, "_").slice(0, 128);
};

function toolOf(name: string): { kind: ToolKind; edit: boolean } {
  const kind = claudeToolKind(name);
  return { kind, edit: kind === "edit" };
}

/** "Exit code 1\n<output>" -> 1. Only the first line is read; the output is never looked at. */
export function exitCodeFromError(error: unknown): number | null {
  if (typeof error !== "string") return null;
  const m = /^Exit code (\d{1,3})(?:\s|$)/.exec(error.slice(0, 40));
  return m ? Number(m[1]) : null;
}

/**
 * Why a shell call failed when the harness gave no exit code: "timeout" for its own first line "Command timed out",
 * else "tool_error" (a refused command among them, which the projection reads as "unknown": ahood#2242). The same
 * limit as above: the start of the first line, never the output.
 */
function classOfError(error: unknown): "timeout" | "tool_error" {
  return typeof error === "string" && /^Command timed out(?:\s|$)/.test(error.slice(0, 40)) ? "timeout" : "tool_error";
}

/**
 * A command Claude Code only STARTED: PostToolUse comes at once and says nothing about how it will end. It was asked for
 * in the background, or moved there while it ran; of the response only the presence of a task id is looked at.
 */
export function runsInBackground(input: Raw, response: unknown): boolean {
  if (input.run_in_background === true || input.run_in_background === "true") return true;
  return typeof response === "object" && response !== null && str((response as Raw).backgroundTaskId) !== null;
}

/** Maps one hook input to zero or more events, updating `state` (the caller persists it). Never throws on odd input. */
export function mapClaudeHook(payload: Raw, state: ClaudeSessionState, ctx: MapContext): Raw[] {
  const sessionId = idOf(payload.session_id);
  const hook = str(payload.hook_event_name);
  if (!sessionId || !hook) return [];
  const read = ctx.readRequests ?? readTranscriptRequests;
  const out: Raw[] = [];
  const agentOf = (p: Raw) => idOf(p.agent_id);
  const iso = (at: Date) => at.toISOString();

  const emit = (event: string, body: Raw, provenance: Record<string, string>, agent: string | null = null, at: string = iso(ctx.now)) => {
    out.push({
      schema_version: 1,
      event,
      event_id: `evt_${randomBytes(6).toString("hex")}`,
      // The queue holds events with a placeholder seq and connection id; the uploader assigns both at batch build.
      seq: 0,
      timestamp: at,
      connection_id: "conn_pending",
      project_id: ctx.projectId,
      harness: "claude-code",
      session_id: sessionId,
      agent_id: agent,
      parent_agent_id: null,
      task_ref: null,
      provenance,
      ...body,
    });
  };

  const resolvePermission = (how: string) => {
    if (!state.perm.open) return;
    emit("input.resolved", { input_id: state.perm.open.id, outcome: "unknown" }, { outcome: `inferred:${how}` });
    state.perm.open = null;
  };

  const closeTurn = (how: string | null, turnId: string | null) => {
    if (!state.turnOpen) return;
    emit("turn.ended", { turn_id: state.turnId ?? turnId }, { turn: how ? `inferred:${how}` : "observed:hook" });
    state.turnOpen = false;
    state.turnId = null;
  };

  const emitRequest = (r: TranscriptRequest, agent: string | null) => {
    if (r.version) state.version = r.version;
    const known = r.usage.input !== null || r.usage.output !== null;
    emit(
      "model.request.completed",
      { request_id: r.id, model: r.model, usage: r.usage, cost: { estimated_usd: null, billed_usd: null }, duration_ms: null },
      { request: "observed:transcript", model: r.model ? "observed:transcript" : "derived:unavailable", usage: known ? "observed:transcript" : "derived:unavailable", cost: "derived:unavailable" },
      agent,
      r.timestamp ?? iso(ctx.now),
    );
  };

  /** Model requests in the main transcript's tail that were not emitted yet. */
  const flushUsage = (path: unknown) => {
    const seen = new Set(state.seen);
    for (const r of read(path)) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      state.seen.push(r.id);
      emitRequest(r, null);
    }
    if (state.seen.length > MAX_SEEN) state.seen = state.seen.slice(-MAX_SEEN);
  };

  /** What a subagent's own transcript gained since it was last read. Its ids stay out of `seen`, the main list. */
  const flushAgent = (agent: string, path: unknown) => {
    const files = (state.agentFiles ??= {});
    const { requests, cursor } = readSubagentRequests(path, agent, files[agent]);
    if (cursor.at === 0) return;
    delete files[agent]; // re-inserted as the newest: the oldest go first when the bound is reached
    files[agent] = cursor;
    const ids = Object.keys(files);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_AGENT_FILES))) delete files[old];
    for (const r of requests) emitRequest(r, agent);
  };

  switch (hook) {
    case "SessionStart": {
      state.ended = false;
      const source = ({ startup: "startup", resume: "resume", clear: "clear", compact: "compact" } as Record<string, string>)[String(payload.source)] ?? "unknown";
      const model = idOf(payload.model);
      emit("session.started", { source, model }, { source: "observed:hook", model: model ? "observed:hook" : "derived:unavailable" });
      break;
    }
    case "UserPromptSubmit": {
      // A turn still open means its Stop never came (headless runs): end it here rather than nest turns.
      closeTurn("next_prompt", null);
      const turnId = idOf(payload.prompt_id);
      emit("turn.started", { turn_id: turnId }, { turn: "observed:hook" });
      state.turnOpen = true;
      state.turnId = turnId;
      break;
    }
    case "PreToolUse": {
      const name = str(payload.tool_name) ?? "";
      const tool = toolOf(name);
      const ref = idOf(payload.tool_use_id);
      if (!ref) break;
      const input = (payload.tool_input ?? {}) as Raw;
      const agent = agentOf(payload);
      let info: ToolInfo;
      let attempt: number | null = null;
      if (tool.kind === "shell") {
        info = toolInfoFromShell({ command: str(input.command) ?? "" }, ctx.secret);
        delete info.exit_code;
        delete info.failure_class;
        if (info.check_key) attempt = state.attempts[info.check_key] = (state.attempts[info.check_key] ?? 0) + 1;
        if (attempt !== null) info.attempt = attempt;
      } else {
        info = { kind: tool.kind, category: tool.edit ? "file_change" : "other" };
      }
      info.tool_ref = ref;
      state.tools[ref] = { name, agent, attempt };
      const keys = Object.keys(state.tools);
      if (keys.length > MAX_TOOLS) for (const k of keys.slice(0, keys.length - MAX_TOOLS)) delete state.tools[k];
      emit("tool.started", { tool: info }, { tool: "observed:hook", category: tool.kind === "shell" ? "derived:command_pattern" : "derived:tool_name" }, agent);
      break;
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      let failed = hook === "PostToolUseFailure";
      const name = str(payload.tool_name) ?? "";
      const tool = toolOf(name);
      const ref = idOf(payload.tool_use_id);
      const open = ref ? state.tools[ref] : undefined;
      if (ref) delete state.tools[ref];
      if (state.perm.open && (state.perm.open.ref === null || state.perm.open.ref === ref)) resolvePermission("post_tool_use");
      if (!ref) break;
      const input = (payload.tool_input ?? {}) as Raw;
      const duration = typeof payload.duration_ms === "number" ? payload.duration_ms : undefined;
      const background = !failed && tool.kind === "shell" && runsInBackground(input, payload.tool_response);
      const exit = failed ? exitCodeFromError(payload.error) : background ? null : 0;
      let info: ToolInfo;
      const prov: Record<string, string> = { tool: "observed:hook" };
      if (tool.kind === "shell") {
        const command = str(input.command) ?? "";
        info = toolInfoFromShell({ command, exitCode: exit, durationMs: duration, attempt: open?.attempt ?? null }, ctx.secret);
        if (background) {
          prov.exit_code = "derived:background";
        } else if (exit !== null && checkExitHidden(command)) {
          failed = failed && payload.is_interrupt === true;
          if (failed) info.failure_class = "interrupted";
          prov.exit_code = "derived:hidden_by_shape";
        } else if (failed) {
          if (payload.is_interrupt === true) info.failure_class = "interrupted";
          else if (exit === null) info.failure_class = classOfError(payload.error);
          prov.exit_code = exit === null ? "derived:unavailable" : "derived:error_first_line";
        } else {
          prov.exit_code = "inferred:post_tool_use";
        }
      } else {
        info = { kind: tool.kind, category: tool.edit ? "file_change" : "other" };
        if (duration !== undefined) info.duration_ms = Math.max(0, Math.round(duration));
        if (failed) info.failure_class = payload.is_interrupt === true ? "interrupted" : "tool_error";
        else if (tool.edit) info.files_changed = 1;
      }
      info.tool_ref = ref;
      emit(failed ? "tool.failed" : "tool.completed", { tool: info }, prov, agentOf(payload));
      break;
    }
    case "PermissionRequest": {
      const name = str(payload.tool_name) ?? "";
      const agent = agentOf(payload);
      // No tool id on this hook. Join by order only when exactly one open, unclaimed tool of this name could be it.
      const candidates = Object.entries(state.tools).filter(([, t]) => t.name === name && t.agent === agent && !t.claimed);
      const ref = candidates.length === 1 ? candidates[0][0] : null;
      if (ref) state.tools[ref].claimed = true;
      state.perm.n += 1;
      const inputId = `perm_${sessionId.slice(0, 8)}_${state.perm.n}`;
      state.perm.open = { id: inputId, ref };
      emit("input.requested", { input_id: inputId, input_kind: "permission", tool_ref: ref }, { input: "observed:hook", tool_ref: ref ? "inferred:order" : "derived:unavailable" }, agent);
      break;
    }
    case "SubagentStart": {
      const started = agentOf(payload);
      if (started) state.agents = [...(state.agents ?? []).filter((a) => a !== started), started].slice(-MAX_AGENTS);
      emit("agent.started", { agent_type: idOf(payload.agent_type) }, { agent: "observed:hook" }, started);
      break;
    }
    case "SubagentStop": {
      const agent = agentOf(payload);
      // `/compact` fires a SubagentStop for its summariser, which never started and has no type: that is the
      // compaction (already its own marker), not a subagent (ahood#2155). A real subagent has a start or a type.
      const known = agent !== null && (state.agents ?? []).includes(agent);
      if (!known && idOf(payload.agent_type) === null) break;
      state.agents = (state.agents ?? []).filter((a) => a !== agent);
      if (agent !== null) flushAgent(agent, str(payload.agent_transcript_path) ?? subagentTranscriptPath(payload.transcript_path, agent));
      emit("agent.ended", { outcome: "unknown" }, { agent: "observed:hook", outcome: "derived:unavailable" }, agent);
      break;
    }
    case "PreCompact": {
      state.compaction.n += 1;
      state.compaction.open = `cmp_${sessionId.slice(0, 8)}_${state.compaction.n}`;
      emit("compaction.started", { compaction_id: state.compaction.open }, { compaction: "observed:hook" });
      break;
    }
    case "PostCompact": {
      emit("compaction.ended", { compaction_id: state.compaction.open }, { compaction: "observed:hook" });
      state.compaction.open = null;
      break;
    }
    case "Stop": {
      flushUsage(payload.transcript_path);
      resolvePermission("turn_end");
      closeTurn(null, idOf(payload.prompt_id));
      break;
    }
    case "SessionEnd": {
      if (state.ended) break;
      flushUsage(payload.transcript_path);
      for (const agent of new Set([...Object.keys(state.agentFiles ?? {}), ...(state.agents ?? [])])) flushAgent(agent, subagentTranscriptPath(payload.transcript_path, agent));
      resolvePermission("session_end");
      closeTurn("session_end", idOf(payload.prompt_id));
      const reason = payload.reason === "prompt_input_exit" ? "exit" : payload.reason === "clear" ? "clear" : "other";
      emit("session.ended", { reason }, { reason: "observed:hook" });
      state.ended = true;
      break;
    }
    case "TaskCreated":
    case "TaskCompleted": {
      // Behind the version allowlist: no installed version has been seen to fire these, and the install does not
      // register them. The subject is never read; only the id.
      if (!state.version || !TASK_HOOK_VERSIONS.includes(state.version)) break;
      const ref = idOf(payload.task_id);
      if (!ref) break;
      state.plan.tasks[ref] = hook === "TaskCompleted" ? "done" : (state.plan.tasks[ref] ?? "pending");
      state.plan.version += 1;
      emit(
        "plan.updated",
        { plan: { version: state.plan.version, tasks: Object.entries(state.plan.tasks).map(([task_ref, status]) => ({ task_ref, status, required: true, parent_ref: null })) } },
        { plan: "observed:hook" },
      );
      break;
    }
    default:
      // Notification, StopFailure, PermissionDenied and the rest: not a primary signal for anything the contract has.
      break;
  }
  return out;
}
