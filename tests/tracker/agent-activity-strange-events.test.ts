// Ported from AlexKay28/ahood tests/lib/agent-activity-strange-events.test.ts @f6f0594e (without the parts about web-only modules).
import { describe, expect, it } from "vitest";
import { project, type SessionSummary } from "../../src/tracker/agent-activity/project.js";
import type { AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";
import { ev } from "./agent-activity-helpers.js";

// AlexKay28/ahood#2275: an event that passes the schema is stored, so the projection may not throw on it.

describe("agents that are their own ancestors", () => {
  const request = (sec: number, agent: string) =>
    ev("model.request.completed", sec, { request_id: `r_${agent}`, model: null, duration_ms: null, usage: { input: 1, output: 1, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: true }, cost: { estimated_usd: 1, billed_usd: null } }, { agent });
  const agent = (sec: number, id: string, parent: string | null) => ({ ...ev("agent.started", sec, { agent_type: null }, { agent: id }), parent_agent_id: parent });
  const summaryOf = (events: AgentActivityEvent[]): SessionSummary => project(events).sessions[0];
  const tree = (events: AgentActivityEvent[]) => Object.fromEntries(summaryOf(events).agents.map((a) => [a.agent_id, [a.parent_agent_id, a.rollup.usage.requests]]));

  it("the circle is cut at its first agent by id, whoever started first", () => {
    const cut = { a: [null, 3], b: ["a", 1], c: ["b", 0] };
    const loop = (order: [string, string][]) => [...order.map(([id, parent], i) => agent(i, id, parent)), request(10, "a"), request(11, "b"), request(12, "d"), agent(9, "d", "a")];
    for (const order of [[["a", "c"], ["b", "a"], ["c", "b"]], [["c", "b"], ["b", "a"], ["a", "c"]]] as [string, string][][]) {
      expect(tree(loop(order))).toEqual({ ...cut, d: ["a", 1] });
    }
  });

  it("an agent that is its own parent has none, and the graph hangs it on the session", () => {
    const events = [agent(0, "a", "a")];
    expect(tree(events)).toEqual({ a: [null, 0] });
    expect(project(events).graph.edges).toEqual([{ from: events[0].session_id, to: `${events[0].session_id}@a`, type: "delegated_to" }]);
  });

  it("a long line of agents is no problem either", () => {
    const line = Array.from({ length: 20_000 }, (_, i) => agent(i, `a${i}`, i === 0 ? null : `a${i - 1}`));
    const agents = summaryOf([...line, request(30_000, "a19999")]).agents;
    expect(agents.every((a) => a.rollup.usage.requests === 1)).toBe(true);
  });
});

it("of two check runs with one event id the earlier counts, and the later leaves no check without a run", () => {
  const run = (sec: number, key: string, conn: string) => ev("tool.completed", sec, { tool: { kind: "shell", category: "test", check_key: key } }, { id: "same", conn });
  const checks = (events: AgentActivityEvent[]) => project(events).graph.nodes.filter((n) => n.type === "check").map((n) => [n.node_id.split(":").pop(), n.attempts]);
  expect(checks([run(2, "k2", "d"), run(1, "k1", "c")])).toEqual([["k1", 1]]);
  expect(checks([run(1, "k1", "d"), run(1, "k2", "c")])).toEqual([["k2", 1]]);
});

it("a session named like a part of every object is an ordinary one", () => {
  const events = [ev("turn.started", 0, { turn_id: null }, { session: "constructor" }), ev("turn.started", 1, { turn_id: null }, { session: "other" })];
  const { sessions: both } = project(events, { seen_at: {}, full_since: {} });
  expect(both.map((s) => s.last_seen_at)).toEqual(["2026-12-15T12:00:00Z", "2026-12-15T12:00:01Z"]);
});
