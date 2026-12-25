// Ported from AlexKay28/ahood tests/lib/agent-activity-spike-rules.test.ts @33c0fc96 (the web-only UI mapping and timeline tests are omitted).
import { describe, expect, it } from "vitest";
import { validateEvent, CHECK_LABELS } from "../../src/tracker/agent-activity/schema.js";
import { phases } from "../../src/tracker/agent-activity/phases.js";
import { project, toolResult } from "../../src/tracker/agent-activity/project.js";
import { ev, loadFixture } from "./agent-activity-helpers.js";

// Rules added after the R0 spike (#2137) and the owner's decisions on #2132
// (2026-12-15): a closed-vocabulary check label, an opaque tool_ref, a
// non-zero exit on a "completed" event counts as a failure (OpenCode), and an
// explicit null exit code is "result not reported" (Codex), never "passed".

const tool = (over: Record<string, unknown> = {}) => ({ kind: "shell", category: "test", check_key: "ck_a", ...over });
const run = (sec: number, event: string, over: Record<string, unknown> = {}) =>
  ev(event, sec, { tool: tool(over) }, { task: "t1" });
const checkNode = (events: ReturnType<typeof ev>[]) =>
  project(events).graph.nodes.find((n) => n.type === "check")!;

describe("check_label and tool_ref", () => {
  it("accepts every label in the closed vocabulary and nothing else", () => {
    for (const label of CHECK_LABELS) {
      expect(validateEvent(run(1, "tool.completed", { check_label: label })).ok, label).toBe(true);
    }
    for (const bad of ["npm test --watch", "pytest tests/test_auth.py", "rm -rf /", "custom"]) {
      expect(validateEvent(run(1, "tool.completed", { check_label: bad })).ok, bad).toBe(false);
    }
  });

  it("accepts an opaque tool_ref on tools and permission requests, but not free text", () => {
    expect(validateEvent(run(1, "tool.started", { tool_ref: "call_42" })).ok).toBe(true);
    expect(
      validateEvent(ev("input.requested", 2, { input_id: "in_1", input_kind: "permission", tool_ref: "call_42" })).ok,
    ).toBe(true);
    expect(validateEvent(run(1, "tool.started", { tool_ref: "npm test" })).ok).toBe(false);
  });

  it("uses the label in the check node and falls back to the category", () => {
    expect(checkNode([run(1, "tool.completed", { check_label: "pytest", exit_code: 0 })]).label).toBe(
      "Task t1 · pytest passed",
    );
    expect(checkNode([run(1, "tool.completed", { exit_code: 0 })]).label).toBe("Task t1 · Test passed");
  });
});

describe("exit codes the harness reports differently", () => {
  it("counts a non-zero exit on a completed event as a failure and raises the alert", () => {
    const n = checkNode([1, 2, 3].map((s) => run(s, "tool.completed", { exit_code: 1 })));
    expect(n.state).toBe("failed");
    expect(n.alerts.map((a) => a.kind)).toEqual(["likely_blocked"]);
  });

  it("records an explicit null exit code as result not reported, never passed", () => {
    const n = checkNode([1, 2, 3, 4].map((s) => run(s, "tool.completed", { exit_code: null })));
    expect(n.state).toBe("unknown");
    expect(n.label).toBe("Task t1 · Test result not reported");
    expect(n.alerts).toEqual([]);
  });

  it("an unknown result neither raises nor clears an alert", () => {
    const fails = [1, 2, 3].map((s) => run(s, "tool.failed"));
    const change = ev("tool.completed", 4, { tool: { kind: "edit", category: "file_change" } }, { task: "t1" });
    const unknown = run(5, "tool.completed", { exit_code: null });
    const n = checkNode([...fails, change, unknown]);
    expect(n.alerts.filter((a) => a.active)).toHaveLength(1);
    const pass = run(6, "tool.completed", { exit_code: 0 });
    const cleared = checkNode([...fails, change, unknown, pass]);
    expect(cleared.alerts.filter((a) => a.active)).toHaveLength(0);
  });
});

// The fixture runs four checks three times each, every run a tool.failed with no edit between: refused (null
// exit, tool_error), a non-zero exit, a timeout (null exit, its own class), and an older tracker (no exit_code).
describe("a refused command is unknown, not failed (#2242)", () => {
  const events = loadFixture("refused-check");
  const p = project(events);
  const check = (key: string) => p.graph.nodes.find((n) => n.node_id === `s_refused:t1:${key}`)!;

  it("shows a refused run as result not reported and raises no alert", () => {
    expect(check("k_refused")).toMatchObject({ state: "unknown", attempts: 3, alerts: [], label: "Task t1 · npm test result not reported" });
    const attempts = p.graph.nodes.filter((n) => n.type === "attempt" && n.node_id.startsWith("s_refused:t1:k_refused#"));
    expect(attempts.map((n) => n.state)).toEqual(["unknown", "unknown", "unknown"]);
  });

  it.each(["k_exit", "k_timeout", "k_absent"])("still fails and raises likely blocked for %s", (key) => {
    expect(check(key).state).toBe("failed");
    expect(check(key).alerts.map((a) => a.active)).toEqual([true]);
  });

  it("counts a refused run as unknown in check_counts, and still as a failed tool call in tool_counts", () => {
    expect(p.sessions[0].check_counts).toEqual({ attempts: 12, failed: 9, unknown: 3 });
    expect(p.sessions[0].tool_counts).toEqual({ completed: 0, failed: 12 });
  });

  it("Flow gives the same result as the graph", () => {
    const verify = phases(events).sessions[0].lanes[0].phases.filter((x) => x.kind === "verify");
    expect(verify.map((x) => x.results)).toEqual([
      { passed: 0, failed: 0, unknown: 3 },
      { passed: 0, failed: 3, unknown: 0 },
      { passed: 0, failed: 3, unknown: 0 },
      { passed: 0, failed: 3, unknown: 0 },
    ]);
  });

  it("needs all three signals: tool.failed, an explicit null exit and the tool_error class", () => {
    expect(toolResult("tool.failed", { exit_code: null, failure_class: "tool_error" })).toBe("unknown");
    expect(toolResult("tool.failed", { exit_code: null, failure_class: null })).toBe("failed");
    expect(toolResult("tool.failed", { exit_code: null })).toBe("failed");
    expect(toolResult("tool.failed", { exit_code: null, failure_class: "interrupted" })).toBe("failed");
    expect(toolResult("tool.failed", { exit_code: 0, failure_class: "tool_error" })).toBe("failed");
    expect(toolResult("tool.failed", { exit_code: 1, failure_class: "tool_error" })).toBe("failed");
    expect(toolResult("tool.failed", { failure_class: "tool_error" })).toBe("failed");
    expect(toolResult("tool.completed", { exit_code: 1, failure_class: "tool_error" })).toBe("failed");
  });

  it("a refusal between real failures neither breaks the streak nor adds to it", () => {
    const refused = { exit_code: null, failure_class: "tool_error" };
    const two = [run(1, "tool.failed", { exit_code: 1 }), run(2, "tool.failed", refused), run(3, "tool.failed", { exit_code: 1 })];
    expect(checkNode(two).alerts).toEqual([]);
    expect(checkNode([...two, run(4, "tool.failed", { exit_code: 1 })]).alerts).toHaveLength(1);
  });

  it("Flow keeps the retry round when a refusal follows the failure", () => {
    const edit = ev("tool.completed", 3, { tool: { kind: "edit", category: "file_change", files_changed: 1 } }, { task: "t1" });
    const events = [
      run(1, "tool.failed", { exit_code: 1 }),
      run(2, "tool.failed", { exit_code: null, failure_class: "tool_error" }),
      edit,
      run(4, "tool.failed", { exit_code: 1 }),
    ];
    const verify = phases(events).sessions[0].lanes[0].phases.filter((x) => x.kind === "verify");
    expect(verify.map((x) => x.loop_count)).toEqual([undefined, 1]);
  });

  it("Flow keeps counting retry rounds when the refusal is a phase of its own", () => {
    const other = (sec: number, kind: string, category: string) => ev("tool.completed", sec, { tool: { kind, category } }, { task: "t1" });
    const fail = (sec: number) => run(sec, "tool.failed", { exit_code: 1 });
    const refused = (sec: number) => run(sec, "tool.failed", { exit_code: null, failure_class: "tool_error" });
    const rounds = (events: ReturnType<typeof ev>[]) =>
      phases(events).sessions[0].lanes[0].phases.filter((x) => x.kind === "verify").map((x) => x.loop_count);
    // a read between the failure and the refusal, then an edit
    expect(rounds([fail(1), other(2, "read", "other"), refused(3), other(4, "edit", "file_change"), fail(5)])).toEqual([undefined, undefined, 1]);
    // an edit on both sides of the refusal: two rounds
    expect(rounds([fail(1), other(2, "edit", "file_change"), refused(3), other(4, "edit", "file_change"), fail(5)])).toEqual([undefined, 1, 2]);
    // a pass in between still ends the loop
    const passed = run(3, "tool.completed", { exit_code: 0 });
    expect(rounds([fail(1), other(2, "edit", "file_change"), passed, other(4, "edit", "file_change"), fail(5)])).toEqual([undefined, 1, 1]);
  });
});

describe("the session's model", () => {
  const usage = { input: 10, output: 5, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: true };
  const cost = { estimated_usd: null, billed_usd: null, pricing_version: null };
  const request = (sec: number, model: string, agent: string | null) =>
    ev("model.request.completed", sec, { request_id: `r${sec}`, model, usage, cost }, { agent });

  it("is the main agent's, even when a subagent's request comes last", () => {
    const [s] = project([request(1, "claude-opus-5-5", null), request(2, "claude-haiku-5-5", "a1")]).sessions;
    expect(s.model).toBe("claude-opus-5-5");
    expect(s.totals.usage.input).toBe(20);
  });
});
