import { describe, expect, it } from "vitest";
import { project, PLAN_UNAVAILABLE_LABEL, normalizeEvents } from "../../src/tracker/agent-activity/project.js";
import { ev, loadFixture } from "./agent-activity-helpers.js";

const MIN = 60_000;

describe("cost is null, never 0, when no request carries one (#2157)", () => {
  const p = project(loadFixture("cost-unknown"));
  const s = p.sessions[0];

  it("the session total, the per-agent own and rollup, and the project totals are null with the unknown count", () => {
    expect(s.totals.usage.requests).toBe(2);
    expect(s.totals.cost).toEqual({ billed_usd: null, estimated_usd: null, usd: null, unknown_requests: 2 });
    expect(p.totals.cost).toEqual({ billed_usd: null, estimated_usd: null, usd: null, unknown_requests: 2 });
    for (const a of s.agents) {
      expect(a.own.cost.usd === null || a.own.usage.requests > a.own.cost.unknown_requests).toBe(true);
      expect(a.rollup.cost.usd === null || a.rollup.usage.requests > a.rollup.cost.unknown_requests).toBe(true);
    }
  });

  it("a partly known total stays a number, with the unknown count beside it", () => {
    const evs = loadFixture("cost-unknown").map((e) =>
      e.event === "model.request.completed" && e.request_id === "r1" ? ({ ...e, cost: { estimated_usd: 0.5, billed_usd: null } } as typeof e) : e,
    );
    expect(project(evs).sessions[0].totals.cost).toEqual({ billed_usd: 0, estimated_usd: 0.5, usd: 0.5, unknown_requests: 1 });
  });

  it("a known cost of exactly 0 is a number, not unknown", () => {
    const evs = loadFixture("cost-unknown").map((e) => (e.event === "model.request.completed" ? ({ ...e, cost: { estimated_usd: 0, billed_usd: null } } as typeof e) : e));
    expect(project(evs).sessions[0].totals.cost).toEqual({ billed_usd: 0, estimated_usd: 0, usd: 0, unknown_requests: 0 });
  });
});

describe("F1 · no plan", () => {
  const p = project(loadFixture("f1-no-plan"));
  const s = p.sessions[0];

  it("has no completion and says the plan is unavailable", () => {
    expect(s.plan_status).toBe("unavailable");
    expect(s.completion).toBeNull();
    expect(s.plan).toBeNull();
    expect(PLAN_UNAVAILABLE_LABEL).toBe("Observed activity · plan unavailable");
  });

  it("keeps one delegated branch and no task nodes", () => {
    expect(p.graph.nodes.filter((n) => n.type === "task")).toEqual([]);
    expect(p.graph.edges.filter((e) => e.type === "delegated_to")).toEqual([{ from: "s1", to: "s1@a1", type: "delegated_to" }]);
    expect(s.agents).toHaveLength(1);
    expect(s.agents[0].agent_type).toBe("explore");
  });

  it("keeps node identity across the compaction and the reconnect", () => {
    expect(s.compactions).toBe(1);
    expect(s.connections).toEqual(["c1", "c2"]);
    expect(p.sessions).toHaveLength(1);
    const checks = p.graph.nodes.filter((n) => n.type === "check").map((n) => n.node_id);
    expect(checks).toEqual(["s1:_:k_build", "s1:_:k_lint", "s1:_:k_test"]);
  });

  it("attributes the subagent request to the child, once", () => {
    const child = s.agents[0];
    expect(child.own.usage.input).toBe(500);
    expect(child.rollup.usage.requests).toBe(1);
    expect(s.totals.usage.requests).toBe(2);
    expect(s.totals.usage.input).toBe(1700);
  });
});

describe("F2 · failed check ×3 → change → matching pass", () => {
  const events = loadFixture("f2-failed-check");
  const upTo = (n: number) => events.filter((e) => Number(e.event_id.slice(4)) <= n);
  const check = (p: ReturnType<typeof project>) => p.graph.nodes.find((n) => n.node_id === "s1:t2:k_7f3a")!;

  it("raises likely_blocked on the 3rd failure, not before", () => {
    expect(check(project(upTo(14))).alerts).toEqual([]);
    const p = project(upTo(18));
    expect(check(p).alerts).toEqual([
      { kind: "likely_blocked", reason: "3 equal failures, no change between", raised_by: "evt_18", cleared_by: null, active: true },
    ]);
    expect(p.sessions[0].attention).toBe("likely_blocked");
    expect(check(p)).toMatchObject({ state: "failed", attempts: 3, evidence: ["evt_9", "evt_14", "evt_18"], label: "Task t2 · Test failed" });
  });

  it("is not cleared by an unrelated lint pass after the alert", () => {
    const p = project(upTo(19));
    expect(check(p).alerts[0].active).toBe(true);
    expect(p.sessions[0].alerts).toHaveLength(1);
  });

  it("is not cleared by a change alone", () => {
    expect(check(project(upTo(21))).alerts[0].active).toBe(true);
  });

  it("is cleared by the matching pass after a change, and failures stay visible", () => {
    const p = project(upTo(22));
    expect(check(p).alerts).toEqual([
      { kind: "likely_blocked", reason: "3 equal failures, no change between", raised_by: "evt_18", cleared_by: "evt_22", active: false },
    ]);
    expect(p.sessions[0].alerts).toEqual([]);
    expect(check(p)).toMatchObject({ state: "passed", attempts: 4, evidence: ["evt_9", "evt_14", "evt_18", "evt_22"] });
    const state = (id: string) => p.graph.nodes.find((n) => n.node_id === `s1:t2:k_7f3a#${id}`)!.state;
    expect(["evt_9", "evt_14", "evt_18", "evt_22"].map(state)).toEqual(["failed", "failed", "failed", "passed"]);
    const retries = p.graph.edges.filter((e) => e.type === "retry_of" && e.from.startsWith("s1:t2:k_7f3a#"));
    expect(retries).toHaveLength(3);
    expect(retries.map((e) => e.from.split("#")[1]).sort()).toEqual(["evt_14", "evt_18", "evt_22"]);
    expect(p.graph.edges).toContainEqual({ from: "s1:t2:k_7f3a", to: "s1:t2", type: "verifies" });
  });

  it("does not raise on a lint pass that was never failing, and never edges dependencies", () => {
    const p = project(events);
    expect(p.graph.nodes.find((n) => n.node_id === "s1:t2:k_lint")).toMatchObject({ attempts: 2, state: "passed", alerts: [] });
    expect(new Set(p.graph.edges.map((e) => e.type))).toEqual(new Set(["contains", "retry_of", "verifies"]));
  });

  it("failures separated by a file change do not count as equal failures", () => {
    const k = { kind: "shell", category: "test", check_key: "k_a", exit_code: 1, failure_class: "test_failure" };
    const fail = (sec: number) => ev("tool.failed", sec, { tool: k }, { task: "t1" });
    const edit = (sec: number) => ev("tool.completed", sec, { tool: { kind: "edit", category: "file_change" } }, { task: "t1" });
    const p = project([fail(1), fail(2), edit(3), fail(4), fail(5), edit(6), fail(7)]);
    expect(p.sessions[0].alerts).toEqual([]);
    const q = project([fail(1), fail(2), edit(3), fail(4), fail(5), fail(6)]);
    expect(q.sessions[0].alerts).toHaveLength(1);
  });

  it("a change in a different task does not interrupt the streak", () => {
    const k = { kind: "shell", category: "test", check_key: "k_a", exit_code: 1, failure_class: "test_failure" };
    const fail = (sec: number) => ev("tool.failed", sec, { tool: k }, { task: "t1" });
    const edit = ev("tool.completed", 2, { tool: { kind: "edit", category: "file_change" } }, { task: "t9" });
    expect(project([fail(1), edit, fail(3), fail(4)]).sessions[0].alerts).toHaveLength(1);
  });

  it("a pass with no intervening change does not clear the alert", () => {
    const k = { kind: "shell", category: "test", check_key: "k_a" };
    const f = (s: number) => ev("tool.failed", s, { tool: { ...k, exit_code: 1 } }, { task: "t1" });
    const pass = ev("tool.completed", 4, { tool: { ...k, exit_code: 0 } }, { task: "t1" });
    expect(project([f(1), f(2), f(3), pass]).sessions[0].alerts).toHaveLength(1);
  });
});

describe("likely blocked, when events share a timestamp a resend can reorder (#2263)", () => {
  const tool = { kind: "shell", category: "test", check_key: "k_a" };
  const fail = (sec: number, id: string) => ev("tool.failed", sec, { tool: { ...tool, exit_code: 1 } }, { task: "t1", id });
  const pass = (sec: number, id: string) => ev("tool.completed", sec, { tool: { ...tool, exit_code: 0 } }, { task: "t1", id });
  const edit = (sec: number, id: string, task = "t1") => ev("tool.completed", sec, { tool: { kind: "edit", category: "file_change" } }, { task, id });

  const permutations = <T,>(xs: readonly T[]): T[][] => (xs.length < 2 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])));
  /** The check's alerts, which have to be the same for every numbering, also when a second connection sends the events again. */
  const alertsOf = (events: ReturnType<typeof ev>[]) => {
    const sent = (order: ReturnType<typeof ev>[], connection_id: string) => order.map((e, i) => ({ ...e, seq: i + 1, connection_id }));
    const results = permutations(events).flatMap((order) => [sent(order, "c1"), [...sent(events, "c1"), ...sent(order, "c2")]]).map((all) => {
      const p = project(all);
      const alerts = p.graph.nodes.find((n) => n.node_id === "sx:t1:k_a")!.alerts;
      expect(p.sessions[0].attention).toBe(alerts.some((a) => a.active) ? "likely_blocked" : null);
      return alerts;
    });
    for (const other of results) expect(other).toEqual(results[0]);
    return results[0];
  };
  const raised = (raised_by: string, n = 3) => ({ kind: "likely_blocked", reason: `${n} equal failures, no change between`, raised_by, cleared_by: null, active: true });

  it("claims nothing when an edit or a pass may have come between the failures", () => {
    expect(alertsOf([fail(1, "f1"), fail(1, "f2"), fail(1, "f3"), edit(1, "e")])).toEqual([]);
    expect(alertsOf([fail(1, "f1"), fail(2, "f2"), fail(3, "f3"), edit(3, "e")])).toEqual([]);
    expect(alertsOf([fail(1, "f1"), fail(2, "f2"), pass(2, "p"), fail(3, "f3")])).toEqual([]);
    // Tied with the check's first run, when nothing is known of the check yet.
    expect(alertsOf([fail(1, "f1"), edit(1, "e"), fail(2, "f2"), fail(3, "f3")])).toEqual([]);
  });

  it("raises it when it is true in every order, on the same run", () => {
    expect(alertsOf([fail(1, "f1"), fail(1, "f2"), fail(1, "f3")])).toEqual([raised("f3")]);
    expect(alertsOf([fail(1, "f1"), fail(2, "f2"), fail(3, "f3"), edit(3, "e", "t2")])).toEqual([raised("f3")]);
    expect(alertsOf([edit(1, "e"), fail(1, "f1"), fail(2, "f2"), fail(3, "f3"), fail(4, "f4")])).toEqual([raised("f4")]);
  });

  it("clears it when an edit and then the pass may have followed", () => {
    const three = [fail(1, "f1"), fail(2, "f2"), fail(3, "f3")];
    expect(alertsOf([...three, edit(4, "e"), pass(4, "p")])).toEqual([{ ...raised("f3"), cleared_by: "p", active: false }]);
    expect(alertsOf([...three, edit(4, "e"), pass(5, "p2"), pass(5, "p1")])).toEqual([{ ...raised("f3"), cleared_by: "p1", active: false }]);
    expect(alertsOf([...three, pass(4, "p")])).toEqual([raised("f3")]);
  });

  it("is no claim any more once later events were refused (#2268), but the history keeps that it was raised", () => {
    const at = (sec: number) => new Date(Date.parse("2026-12-15T12:00:00Z") + sec * 1000).toISOString();
    const nodeOf = (events: ReturnType<typeof ev>[], full: number) => {
      const p = project(events, { full_since: { sx: at(full) } });
      expect(p.sessions[0].alerts).toEqual([]);
      expect(p.sessions[0].attention).toBeNull();
      return p.graph.nodes.find((n) => n.node_id === "sx:t1:k_a")!;
    };
    const three = [fail(1, "f1"), fail(2, "f2"), fail(3, "f3")];
    // An edit and a pass may have been refused.
    expect(nodeOf(three, 4)).toMatchObject({ attempts: 3, alerts: [{ ...raised("f3"), active: false }] });
    // An edit may have been refused between the failures: the third one proves nothing.
    expect(nodeOf(three, 3).alerts).toEqual([]);
    expect(nodeOf([...three.slice(0, 2), fail(9, "f9")], 5)).toMatchObject({ attempts: 3, alerts: [] });
  });

  it("keeps the last true count when an edit starts a new run under an active alert", () => {
    const four = [fail(1, "f1"), fail(2, "f2"), fail(3, "f3"), fail(4, "f4")];
    expect(alertsOf([...four, edit(5, "e"), fail(6, "f6")])).toEqual([raised("f3", 4)]);
  });
});

describe("reconciliation fixture", () => {
  const p = project(loadFixture("reconciliation"));

  it("10 active minutes, 14 summed worker minutes, $0.25, 1,000 input", () => {
    expect(p.totals.active_ms).toBe(10 * MIN);
    expect(p.totals.worker_ms).toBe(14 * MIN);
    expect(p.totals.cost).toMatchObject({ usd: 0.25, estimated_usd: 0.25, billed_usd: 0, unknown_requests: 0 });
    expect(p.totals.usage.requests).toBe(2);
    expect(p.sessions[0].agents[0].own.usage.input).toBe(1000);
    // 1,000 (incl. 400 cached) + 500: cache is not added again
    expect(p.totals.usage.input).toBe(1500);
    expect(p.totals.usage.cache_read).toBe(400);
  });

  it("attributes r1 to the child and not again to the parent summary", () => {
    const child = p.sessions[0].agents[0];
    expect(child.own.cost.usd).toBe(0.2);
    expect(child.rollup.cost.usd).toBe(0.2);
  });

  it("re-importing the same events (plus a duplicate delivery) changes nothing", () => {
    const events = loadFixture("reconciliation");
    expect(project([...events, ...events])).toEqual(p);
    expect(project([...events, ...events.filter((e) => e.event === "model.request.completed")])).toEqual(p);
  });

  it("adds cache tokens only when the provider excludes them from input", () => {
    const usage = (inc: boolean) => ({ input: 600, output: 10, cache_read: 400, cache_write: null, reasoning: null, input_includes_cache: inc });
    const req = (inc: boolean) => ev("model.request.completed", 1, { request_id: "r", model: null, duration_ms: null, cost: { estimated_usd: null, billed_usd: null }, usage: usage(inc) });
    expect(project([req(true)]).totals.usage.input).toBe(600);
    expect(project([req(false)]).totals.usage.input).toBe(1000);
  });

  it("keeps unknown as unknown, and billed beats estimated", () => {
    const req = (id: string, usage: object, cost: object) =>
      ev("model.request.completed", 1, { request_id: id, model: null, duration_ms: null, usage, cost }, { id });
    const none = { input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: true };
    const q = project([
      req("a", none, { estimated_usd: 1, billed_usd: 0.4 }),
      req("b", { ...none, input: 5 }, { estimated_usd: null, billed_usd: null }),
    ]);
    expect(q.totals.usage.input).toBe(5);
    expect(q.totals.usage.output).toBeNull();
    expect(q.totals.usage.unknown_requests.input).toBe(1);
    expect(q.totals.cost).toEqual({ billed_usd: 0.4, estimated_usd: 0, usd: 0.4, unknown_requests: 1 });
  });
});

describe("completion counting", () => {
  const events = loadFixture("completion");
  const v1 = events.filter((e) => e.event !== "plan.updated" || e.plan.version === 1);
  const p1 = project(v1).sessions[0];
  const p2 = project(events).sessions[0];

  it("7 done of 12 eligible leaves, once, ignoring parents, canceled, optional, retries and subagents", () => {
    expect(p1.completion).toMatchObject({
      plan_version: 1,
      done: 7,
      total: 12,
      percent: 58,
      tasks_added: 0,
      counts: { done: 7, running: 2, blocked: 1, pending: 2, waiting: 0, failed: 0 },
    });
  });

  it("adding two required tasks gives 7/14 and keeps the original plan", () => {
    expect(p2.completion).toMatchObject({ plan_version: 2, done: 7, total: 14, percent: 50, tasks_added: 2, original_total: 12 });
    expect(p2.plan!.original.version).toBe(1);
    expect(p2.plan!.original.tasks).toHaveLength(p1.plan!.current.tasks.length);
    expect(p2.plan!.current.tasks).toHaveLength(p1.plan!.current.tasks.length + 2);
  });

  it("a removed task stays as a superseded node and is not counted", () => {
    const plan = (version: number, refs: string[]) =>
      ev("plan.updated", version, { plan: { version, tasks: refs.map((r) => ({ task_ref: r, status: "done", required: true, parent_ref: null })) } });
    const p = project([plan(1, ["a", "b"]), plan(2, ["a"])]);
    expect(p.graph.nodes.find((n) => n.node_id === "sx:b")!.state).toBe("superseded");
    expect(p.sessions[0].completion).toMatchObject({ done: 1, total: 1 });
  });

  it("is null without plan data, and has no percent for an empty plan", () => {
    expect(project([ev("session.started", 0, { source: "startup", model: null })]).sessions[0].completion).toBeNull();
    const empty = project([ev("plan.updated", 1, { plan: { version: 1, tasks: [] } })]).sessions[0];
    expect(empty.completion).toMatchObject({ total: 0, percent: null });
  });
});

describe("session states", () => {
  const start = ev("session.started", 0, { source: "startup", model: null });
  const turn = ev("turn.started", 1, { turn_id: "t" });
  const at = (sec: number) => new Date(Date.parse("2026-12-15T12:00:00Z") + sec * 1000).toISOString();
  const state = (events: ReturnType<typeof ev>[], sec: number, opts = {}) => project(events, { now: at(sec), ...opts }).sessions[0].state;

  it("running, quiet at 60s, stale at 90s, ended_inferred after the idle limit", () => {
    expect(state([start, turn], 30)).toBe("running");
    expect(state([start, turn], 61)).toBe("quiet");
    expect(state([start, turn], 91)).toBe("stale");
    expect(state([start, turn], 30 * 60 + 2)).toBe("ended_inferred");
    expect(state([start, turn], 100, { stale_after_s: 200 })).toBe("quiet");
    expect(state([start, turn], 100, { ended_inferred_after_s: 99 })).toBe("ended_inferred");
  });

  it("a heartbeat keeps a silent session quiet rather than stale", () => {
    const hb = ev("tracker.heartbeat", 100);
    expect(state([start, turn, hb], 150)).toBe("quiet");
    expect(state([start, turn, hb], 191)).toBe("stale");
  });

  it("contact known from elsewhere counts like a heartbeat, and never takes one back (#2162)", () => {
    expect(state([start, turn], 150, { seen_at: { sx: at(100) } })).toBe("quiet");
    expect(state([start, turn], 150, { seen_at: { other: at(100) } })).toBe("stale");
    const [s] = project([start, turn, ev("tracker.heartbeat", 100)], { now: at(150), seen_at: { sx: at(50) } }).sessions;
    expect(Date.parse(s.last_seen_at)).toBe(Date.parse(at(100)));
    expect(project([start, turn], { now: at(150), seen_at: { sx: at(100) } }).sessions[0]).toMatchObject({ event_count: 2, last_event_at: "2026-12-15T12:00:01Z", last_seen_at: "2026-12-15T12:01:40Z" });
  });

  it("waiting_for_user until resolved, or until the agent acts again", () => {
    const ask = ev("input.requested", 5, { input_id: "i1", input_kind: "permission" });
    expect(state([start, turn, ask], 10)).toBe("waiting_for_user");
    expect(project([start, turn, ask], { now: at(10) }).sessions[0].attention).toBe("waiting_for_user");
    expect(state([start, turn, ask, ev("input.resolved", 6, { input_id: "i1", outcome: "approved" })], 10)).toBe("running");
    expect(state([start, turn, ask, ev("tool.completed", 7, { tool: { kind: "shell", category: "other" } })], 10)).toBe("running");
  });

  it("failed after a failed turn, running again after the next turn starts", () => {
    const fail = ev("turn.failed", 5, { turn_id: "t", failure_class: "api_error" });
    expect(state([start, turn, fail], 10)).toBe("failed");
    expect(state([start, turn, fail, ev("turn.started", 8, { turn_id: "t2" })], 10)).toBe("running");
  });

  it("ended on an observed end, which beats stale; a later event reopens it", () => {
    const end = ev("session.ended", 5, { reason: "exit" });
    expect(state([start, turn, end], 5000)).toBe("ended");
    expect(project([start, turn, end], { now: at(10) }).sessions[0].ended_at).not.toBeNull();
    expect(state([start, turn, end, ev("session.started", 9, { source: "resume", model: null }, { id: "again" })], 10)).toBe("running");
  });

  it("a session that is over has no running subagent, whether or not its end was seen", () => {
    const child = ev("agent.started", 2, { agent_type: null }, { agent: "a1" });
    const agentOf = (events: ReturnType<typeof ev>[], sec: number) => {
      const p = project(events, { now: at(sec) });
      expect(p.graph.nodes.find((n) => n.type === "agent")!.state).toBe(p.sessions[0].agents[0].state);
      return p.sessions[0].agents[0];
    };
    expect(agentOf([start, turn, child], 10).state).toBe("running");
    expect(agentOf([start, turn, child, ev("session.ended", 20, { reason: "exit" })], 30)).toMatchObject({ state: "ended", ended_at: null });
    expect(agentOf([start, turn, child], 40 * 60).state).toBe("ended");
  });

  it("orders by timestamp then seq, tolerating late events", () => {
    const a = ev("turn.started", 5, {}, { id: "a" });
    const b = { ...ev("turn.ended", 5, {}, { id: "b" }), seq: a.seq + 1 };
    expect(normalizeEvents([b, a]).map((e) => e.event_id)).toEqual(["a", "b"]);
  });
});
