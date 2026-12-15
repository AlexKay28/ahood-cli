// Ported from AlexKay28/ahood tests/lib/agent-activity-spike-rules.test.ts @3bef2182 (web-only UI mapping test omitted).
import { describe, expect, it } from "vitest";
import { validateEvent, CHECK_LABELS } from "../../src/tracker/agent-activity/schema.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import { ev } from "./agent-activity-helpers.js";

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

