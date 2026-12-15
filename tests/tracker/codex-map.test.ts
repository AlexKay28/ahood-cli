import { describe, expect, it } from "vitest";
import { mapCodexHook, newCodexState } from "../../src/tracker/adapters/codex-map.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import type { AgentActivityEvent, ToolInfo } from "../../src/tracker/agent-activity/schema.js";
import { admitted, kinds, loadRaw, mapAll, mapFixture, of, PROJECT, SECRET, T0 } from "./codex-helpers.js";

// ahood#2146: Codex hook input -> schema v1 events, on sanitized sequences from the R0 spike (codex-cli 0.177.3).

const toolOf = (e: AgentActivityEvent) => (e as unknown as { tool: ToolInfo }).tool;
const usageOf = (e: AgentActivityEvent) => (e as unknown as { usage: { input: number; output: number; cache_read: number; cache_write: number; reasoning: number; input_includes_cache: boolean } }).usage;

describe("T1: a turn that reads a file and edits it, with permission prompts", () => {
  const raws = loadRaw("t1-edit-permission");
  const events = admitted(mapFixture("t1-edit-permission"));

  it("is one session and one turn, in order, started by the first thing seen (there is no prompt hook)", () => {
    expect(kinds(events).filter((k) => k.startsWith("session.") || k.startsWith("turn."))).toEqual(["session.started", "turn.started", "turn.ended"]);
    expect(events[0]).toMatchObject({ event: "session.started", source: "startup", model: "gpt-6-luna", harness: "codex", project_id: PROJECT, agent_id: null });
    const started = of(events, "turn.started")[0];
    expect(started.provenance).toMatchObject({ turn: "inferred:first_event_of_turn" });
    expect(of(events, "turn.ended")[0].provenance).toMatchObject({ turn: "observed:hook" });
  });

  it("counts each request once, and the usage totals equal the sum of the hooks' token_usage", () => {
    const wanted = raws.filter((r) => r.hook_event_name === "PostModelRequest").map((r) => r.token_usage as Record<string, number>);
    const requests = of(events, "model.request.completed");
    expect(requests).toHaveLength(wanted.length);
    expect(requests).toHaveLength(4);
    const sum = (f: (u: ReturnType<typeof usageOf>) => number) => requests.reduce((n, e) => n + f(usageOf(e)), 0);
    expect(sum((u) => u.input)).toBe(wanted.reduce((n, u) => n + u.input_tokens, 0));
    expect(sum((u) => u.output)).toBe(wanted.reduce((n, u) => n + u.output_tokens, 0));
    expect(sum((u) => u.cache_read)).toBe(wanted.reduce((n, u) => n + u.cached_input_tokens, 0));
    expect(requests.every((e) => usageOf(e).input_includes_cache === true)).toBe(true);
    // The projection's own totals agree (input includes the cache: not added twice).
    const totals = project(events).sessions[0].totals.usage;
    expect(totals.input).toBe(sum((u) => u.input));
    expect(totals.output).toBe(sum((u) => u.output));
  });

  it("reports no cost (Codex has none), never 0", () => {
    for (const e of of(events, "model.request.completed")) expect(e).toMatchObject({ cost: { estimated_usd: null, billed_usd: null }, duration_ms: null });
  });

  it("maps a shell tool to a completed tool with exit_code null (never 0), a category, a label and an opaque tool_ref", () => {
    const shell = of(events, "tool.completed").map(toolOf).filter((t) => t.kind === "shell");
    expect(shell.length).toBeGreaterThan(0);
    for (const t of shell) {
      expect(t.exit_code).toBeNull();
      expect(t.failure_class).toBeNull();
      expect(t.check_label).toBe("shell check");
      expect(t.check_key).toMatch(/^ck_[0-9a-f]{16}$/);
      expect(t.tool_ref).toMatch(/^exec-t1-/);
    }
  });

  it("maps apply_patch to a file_change with the number of files, and never reads the patch", () => {
    const edit = of(events, "tool.completed").map(toolOf).find((t) => t.kind === "apply_patch");
    expect(edit).toMatchObject({ kind: "apply_patch", category: "file_change", files_changed: 1 });
    expect(edit).not.toHaveProperty("exit_code");
  });

  it("emits a permission per PermissionRequest, joins none to a tool, and takes the next tool end as the approval", () => {
    const asked = of(events, "input.requested");
    expect(asked).toHaveLength(2);
    for (const a of asked) expect(a).toMatchObject({ input_kind: "permission", tool_ref: null, provenance: { input: "observed:hook", tool_ref: "inferred:unjoinable" } });
    const resolved = of(events, "input.resolved");
    expect(resolved.map((r) => (r as unknown as { input_id: string }).input_id)).toEqual(asked.map((a) => (a as unknown as { input_id: string }).input_id));
    for (const r of resolved) expect(r).toMatchObject({ outcome: "approved", provenance: { outcome: "inferred:tool_completed" } });
  });

  it("carries no content and no path: nothing of the raw input but ids, counts and names from closed lists", () => {
    const text = JSON.stringify(events);
    for (const leak of ["add.js", "/work/repo", "cat ", "Begin Patch", "node test"]) expect(text).not.toContain(leak);
  });

  it("projects to an ended turn with the session still open (no SessionEnd hook is installed)", () => {
    const s = project(events).sessions[0];
    expect(s.plan_status).toBe("unavailable");
    expect(s.totals.usage.requests).toBe(4);
  });
});

describe("T3: the same check four times", () => {
  const events = admitted(mapFixture("t3-failing-test"));
  const checks = of(events, "tool.completed")
    .map(toolOf)
    .filter((t) => t.kind === "shell");

  it("records four attempts of one check, every one with exit_code null, numbered 1 to 4", () => {
    expect(checks).toHaveLength(4);
    expect(checks.map((t) => t.exit_code)).toEqual([null, null, null, null]);
    expect(checks.map((t) => t.attempt)).toEqual([1, 2, 3, 4]);
    expect(new Set(checks.map((t) => t.check_key)).size).toBe(1);
    expect(of(events, "tool.failed")).toHaveLength(0);
  });

  it("projects every attempt as 'result not reported' and never raises likely_blocked", () => {
    const p = project(events);
    const attempts = p.graph.nodes.filter((n) => n.type === "attempt");
    expect(attempts).toHaveLength(4);
    for (const a of attempts) expect(a).toMatchObject({ state: "unknown" });
    expect(JSON.stringify(attempts)).toContain("result not reported");
    expect(p.sessions[0].alerts).toEqual([]);
    expect(p.sessions[0].attention).toBeNull();
    expect(p.graph.nodes.filter((n) => n.type === "check")[0]).toMatchObject({ state: "unknown", attempts: 4 });
  });

  it("an edit between the attempts is a file_change, and the check key does not change with it", () => {
    expect(of(events, "tool.completed").map(toolOf).filter((t) => t.category === "file_change")).toHaveLength(1);
  });
});

describe("T4: a permission request", () => {
  const raws = loadRaw("t4-permission");

  it("without auto_review it is shown as input.requested, then approved by the tool that ran", () => {
    const events = admitted(mapAll(raws));
    expect(kinds(events)).toContain("input.requested");
    expect(kinds(events).indexOf("input.requested")).toBeLessThan(kinds(events).indexOf("input.resolved"));
    // Open until the tool ends: the projection says the session is waiting for the user.
    const untilRequest = events.slice(0, kinds(events).indexOf("input.requested") + 1);
    expect(project(untilRequest, { now: new Date(T0 + 20_000).toISOString() }).sessions[0].state).toBe("waiting_for_user");
  });

  it("with approvals_reviewer = auto_review nothing waits: no permission event at all", () => {
    const events = admitted(mapAll(raws, { autoReview: true }));
    expect(of(events, "input.requested")).toHaveLength(0);
    expect(of(events, "input.resolved")).toHaveLength(0);
    // Everything else is the same.
    expect(kinds(events)).toEqual(kinds(mapAll(raws)).filter((k) => !k.startsWith("input.")));
  });
});

describe("T5: a subagent", () => {
  const events = admitted(mapFixture("t5-subagent"));

  it("announces the agent from its first hook, keeps its events on its id, and leaves the parent's turn alone", () => {
    const started = of(events, "agent.started");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ agent_id: "t5-agent-1", agent_type: null, provenance: { agent: "inferred:first_event_of_agent" } });
    const mine = events.filter((e) => e.agent_id === "t5-agent-1");
    expect(mine.length).toBeGreaterThan(2);
    expect(of(events, "turn.started")).toHaveLength(1);
    expect(of(events, "turn.started")[0].agent_id).toBeNull();
    expect(of(events, "turn.ended")).toHaveLength(1);
    expect(of(mine, "model.request.completed").length).toBeGreaterThan(0);
  });

  it("does not map the collaboration tools (their names are concatenated, and they carry no child id)", () => {
    const raws = loadRaw("t5-subagent");
    expect(raws.some((r) => r.tool_name === "collaborationspawn_agent")).toBe(true);
    const tools = of(events, "tool.completed").map(toolOf);
    expect(tools.map((t) => t.kind)).toEqual(["shell", "shell"]);
  });

  it("there is no agent.ended (no SubagentStop in the set), and the projection still shows the agent", () => {
    expect(of(events, "agent.ended")).toHaveLength(0);
    expect(project(events).graph.nodes.filter((n) => n.type === "agent")).toHaveLength(1);
  });
});

describe("T6: compaction", () => {
  it("counts the compaction request as one compaction, and its usage as a request", () => {
    const events = admitted(mapFixture("t6-compaction"));
    expect(of(events, "compaction.started")).toHaveLength(1);
    expect(of(events, "compaction.ended")).toHaveLength(1);
    expect(of(events, "compaction.started")[0].provenance).toMatchObject({ compaction: "inferred:compaction_request" });
    expect(of(events, "model.request.completed")).toHaveLength(2);
    expect(project(events).sessions[0].compactions).toBe(1);
  });
});

describe("Stop and repeated hooks", () => {
  it("a second Stop for the same turn is not a second turn.ended, and a late request after Stop does not reopen the turn", () => {
    const raws = loadRaw("t1-edit-permission");
    const stop = raws.find((r) => r.hook_event_name === "Stop")!;
    const lateRequest = raws.filter((r) => r.hook_event_name === "PostModelRequest").pop()!;
    const events = mapAll([...raws, stop, { ...lateRequest, request_id: "late" }]);
    expect(of(events, "turn.ended")).toHaveLength(1);
    expect(of(events, "turn.started")).toHaveLength(1);
  });

  it("a second turn is a second turn.started", () => {
    const raws = loadRaw("t1-edit-permission");
    const again = raws.filter((r) => r.hook_event_name !== "SessionStart").map((r) => ({ ...r, turn_id: "next-turn", request_id: r.request_id ? `${String(r.request_id)}-b` : undefined, tool_use_id: r.tool_use_id ? `${String(r.tool_use_id)}-b` : undefined }));
    const events = mapAll([...raws, ...again]);
    expect(of(events, "turn.started")).toHaveLength(2);
    expect(of(events, "turn.ended")).toHaveLength(2);
  });

  it("the same hook delivered twice has the same event ids, so a re-send is not a new fact", () => {
    const raws = loadRaw("t1-edit-permission");
    const a = mapAll(raws);
    const b = mapAll(raws);
    expect(a.map((e) => e.event_id)).toEqual(b.map((e) => e.event_id));
    expect(new Set(a.map((e) => e.event_id)).size).toBe(a.length);
  });
});

describe("what the mapper refuses", () => {
  const ctx = { now: new Date(T0), projectId: PROJECT, secret: SECRET };

  it("ignores hooks that are not in the set, input that is not an object, and input without a session", () => {
    const state = newCodexState();
    for (const bad of [null, "x", 3, [], {}, { hook_event_name: "UserPromptSubmit", session_id: "s", prompt: "secret prompt" }, { hook_event_name: "Stop" }, { hook_event_name: "SessionEnd", session_id: "s", reason: "other" }]) {
      expect(mapCodexHook(bad, state, ctx)).toEqual([]);
    }
  });

  it("an unknown tool is not an event, and an MCP tool is kind mcp with no name", () => {
    const base = { session_id: "s1", turn_id: "t1", hook_event_name: "PostToolUse", cwd: "/work/repo" };
    const state = newCodexState();
    expect(of(mapCodexHook({ ...base, tool_name: "web_search", tool_input: { query: "private" }, tool_use_id: "u1" }, state, ctx), "tool.completed")).toHaveLength(0);
    const mcp = of(mapCodexHook({ ...base, tool_name: "mcp__db__query", tool_input: { sql: "select 1" }, tool_use_id: "u2" }, state, ctx), "tool.completed");
    expect(mcp).toHaveLength(1);
    expect(toolOf(mcp[0])).toEqual({ kind: "mcp", category: "other", tool_ref: "u2" });
    expect(JSON.stringify(mcp)).not.toContain("select");
    expect(JSON.stringify(mcp)).not.toContain("db");
  });

  it("a failed apply_patch (non-zero first line) is tool.failed with its exit code, and the rest of the response is never read", () => {
    const state = newCodexState();
    const events = mapCodexHook(
      { session_id: "s1", turn_id: "t1", hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: a\n*** Add File: b\n*** End Patch" }, tool_response: "Exit code: 1\nWall time: 0 seconds\nOutput:\nsecret text", tool_use_id: "u3" },
      state,
      ctx,
    );
    const failed = of(events, "tool.failed");
    expect(failed).toHaveLength(1);
    expect(toolOf(failed[0])).toMatchObject({ kind: "apply_patch", category: "file_change", exit_code: 1, failure_class: "exit_nonzero", files_changed: 2 });
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("without a device secret there is no check_key, and the label and category stay", () => {
    const events = mapFixture("t3-failing-test", { secret: null });
    const t = of(events, "tool.completed").map(toolOf).find((x) => x.kind === "shell")!;
    expect(t.check_key).toBeNull();
    expect(t.check_label).toBeDefined();
  });

  it("a retried request adds a retry event, and a failed request counts no usage", () => {
    const state = newCodexState();
    const req = { session_id: "s1", turn_id: "t1", hook_event_name: "PostModelRequest", request_id: "r1", model: "m", kind: "sampling" };
    const retried = mapCodexHook({ ...req, attempt_number: 2, status: "completed", token_usage: { input_tokens: 5, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 6 } }, state, ctx);
    expect(kinds(retried)).toEqual(expect.arrayContaining(["model.request.retry", "model.request.completed"]));
    const failed = mapCodexHook({ ...req, request_id: "r2", attempt_number: 1, status: "failed", token_usage: null }, state, ctx);
    expect(of(failed, "model.request.completed")).toHaveLength(0);
  });

  it("never throws on hostile field types", () => {
    const state = newCodexState();
    const hostile = { session_id: "s", turn_id: {}, agent_id: [], hook_event_name: "PostToolUse", tool_name: 5, tool_input: "x", tool_use_id: {}, tool_response: { a: 1 } };
    expect(() => mapCodexHook(hostile, state, ctx)).not.toThrow();
    expect(() => mapCodexHook({ ...hostile, hook_event_name: "PostModelRequest", token_usage: "a", request_id: 5 }, state, ctx)).not.toThrow();
  });
});
