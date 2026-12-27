// Ported from AlexKay28/ahood tests/lib/agent-activity-phases.test.ts @33c0fc96; only the imports differ.
import { describe, expect, it } from "vitest";
import { project, normalizeEvents } from "../../src/tracker/agent-activity/project.js";
import { MAX_PHASE_EVIDENCE, PHASES_VERSION, phaseKindOf, phases, type FlowPhase, type FlowResult } from "../../src/tracker/agent-activity/phases.js";
import { FIXTURES, deliveries, ev, loadFixture } from "./agent-activity-helpers.js";

const flowOf = (name: (typeof FIXTURES)[number]) => phases(loadFixture(name)).sessions[0];
const lane = (name: (typeof FIXTURES)[number], agent: string | null = null) => flowOf(name).lanes.find((l) => l.agent_id === agent)!;
const kinds = (ps: readonly FlowPhase[]) => ps.map((p) => p.kind);

describe("phases · kind table", () => {
  it.each([
    [{ kind: "read", category: "other" }, "explore"],
    [{ kind: "search", category: "other" }, "explore"],
    [{ kind: "web", category: "other" }, "explore"],
    [{ kind: "edit", category: "file_change" }, "edit"],
    [{ kind: "patch", category: "other" }, "edit"],
    [{ kind: "shell", category: "file_change" }, "edit"],
    [{ kind: "shell", category: "test" }, "verify"],
    [{ kind: "mcp", category: "lint" }, "verify"],
    [{ kind: "shell", category: "build" }, "verify"],
    [{ kind: "agent", category: "other" }, "delegate"],
    [{ kind: "mcp", category: "other" }, "other"],
    [{ kind: "shell", category: "other" }, "other"],
    [{ kind: "constructor", category: "other" }, "other"],
    [{ kind: "something_new", category: "other" }, "other"],
  ] as const)("%j is %s", (tool, expected) => {
    expect(phaseKindOf(tool)).toBe(expected);
  });
});

describe("phases · explore, edit, test fail, edit, test pass", () => {
  const main = lane("flow-edit-test-loop");
  const turn1 = main.phases.filter((p) => p.turn === 1);

  it("folds runs of like work, bounded by the turn", () => {
    expect(kinds(turn1)).toEqual(["explore", "edit", "verify", "edit", "verify", "verify", "other"]);
    expect(turn1[0]).toMatchObject({ count: 4, start: "2026-12-18T09:00:04Z", end: "2026-12-18T09:00:10Z" });
    expect(turn1[1]).toMatchObject({ count: 1, files_changed: 2 });
    expect(turn1.map((p) => p.id.replace(/^.*:/, ""))).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
    expect(turn1[0].id).toBe("s_loop@root:t1:p1");
  });

  it("links Verify to the graph's check node and counts a loop on the later Verify", () => {
    const graph = project(loadFixture("flow-edit-test-loop")).graph.nodes;
    const [failed, passed, lint] = turn1.filter((p) => p.kind === "verify");
    expect(failed).toMatchObject({ category: "test", results: { passed: 0, failed: 1, unknown: 0 }, check_id: "s_loop:_:k_unit" });
    expect(failed.loop_count).toBeUndefined();
    expect(passed).toMatchObject({ results: { passed: 1, failed: 0, unknown: 0 }, check_id: "s_loop:_:k_unit", loop_count: 1 });
    expect(lint).toMatchObject({ category: "lint", check_id: "s_loop:_:k_lint" });
    for (const p of [failed, passed, lint]) expect(graph.some((n) => n.type === "check" && n.node_id === p.check_id)).toBe(true);
  });

  it("never spans two turns and closes at the turn's end", () => {
    expect(main.turns.map((t) => [t.turn, t.outcome])).toEqual([[1, "ended"], [2, "ended"]]);
    expect(main.phases.filter((p) => p.turn === 2)).toHaveLength(1);
    expect(main.phases.every((p) => p.end !== null)).toBe(true);
    for (const p of main.phases) {
      const t = main.turns.find((x) => x.turn === p.turn)!;
      expect(p.start >= t.start && p.end! <= t.end!).toBe(true);
    }
  });

  it("a failed or interrupted turn closes its phase and says so", () => {
    for (const [event, outcome] of [["turn.failed", "failed"], ["turn.interrupted", "interrupted"]] as const) {
      const lane = phases([ev("turn.started", 1, { turn_id: null }), ev("tool.completed", 2, { tool: { kind: "read", category: "other" } }), ev(event, 3, { turn_id: null })]).sessions[0].lanes[0];
      expect(lane.turns[0]).toMatchObject({ outcome });
      expect(lane.phases[0].end).toBe(lane.phases[0].start);
    }
  });

  it("an unknown tool kind is Other, still a phase", () => {
    expect(turn1[6]).toMatchObject({ kind: "other", count: 1 });
  });

  it("chains phases with next edges", () => {
    const edges = flowOf("flow-edit-test-loop").edges.filter((e) => e.type === "next");
    expect(edges).toHaveLength(main.phases.length - 1);
  });
});

describe("phases · wait", () => {
  const main = lane("flow-permission-wait");
  it("spans request to resolve, and a request nobody resolved ends at the next activity", () => {
    expect(kinds(main.phases)).toEqual(["explore", "wait", "edit", "wait", "explore"]);
    expect(main.phases[1]).toMatchObject({ input_kind: "permission", start: "2026-12-18T09:00:05Z", end: "2026-12-18T09:01:05Z", evidence: ["flow-permission-wait_4", "flow-permission-wait_5"] });
    expect(main.phases[3]).toMatchObject({ input_kind: "question", end: "2026-12-18T09:01:35Z" });
  });
});

describe("phases · subagent", () => {
  const flow = flowOf("flow-subagent");
  it("gives each agent a lane and marks the delegation once", () => {
    expect(flow.lanes.map((l) => l.id)).toEqual(["s_sub@root", "s_sub@a_child"]);
    expect(kinds(lane("flow-subagent").phases)).toEqual(["explore", "delegate", "edit"]);
    expect(kinds(lane("flow-subagent", "a_child").phases)).toEqual(["explore"]);
    const delegate = lane("flow-subagent").phases[1];
    expect(delegate.end).toBe(delegate.start);
    expect(flow.edges).toContainEqual({ type: "delegates_to", from: delegate.id, to: "s_sub@a_child" });
  });
  it("an agent tool event with no child lane is a marker of its own", () => {
    const events = [ev("turn.started", 1, { turn_id: null }), ev("tool.completed", 2, { tool: { kind: "agent", category: "other" } })];
    expect(kinds(phases(events).sessions[0].lanes[0].phases)).toEqual(["delegate"]);
  });
});

describe("phases · compaction", () => {
  const main = lane("flow-compaction");
  it("spans started to ended; a compaction never ended stays open", () => {
    expect(kinds(main.phases)).toEqual(["explore", "compact", "edit", "compact", "explore"]);
    expect(main.phases[1]).toMatchObject({ start: "2026-12-18T09:00:10Z", end: "2026-12-18T09:00:14Z" });
    expect(main.phases[3].end).toBe("2026-12-18T09:00:24Z");
  });
});

describe("phases · no plan, no tests", () => {
  it("still produces phases", () => {
    const main = lane("flow-no-plan");
    expect(project(loadFixture("flow-no-plan")).sessions[0].plan_status).toBe("unavailable");
    expect(kinds(main.phases)).toEqual(["other", "edit", "other"]);
    expect(main.phases[0].count).toBe(2);
    expect(main.phases[1].files_changed).toBeUndefined();
  });
});

describe("phases · open phase", () => {
  it("only the newest phase of a lane is open", () => {
    const events = loadFixture("flow-edit-test-loop").slice(0, 7);
    const main = phases(events).sessions[0].lanes[0];
    expect(main.phases.filter((p) => p.end === null)).toHaveLength(1);
    expect(main.phases[main.phases.length - 1].end).toBeNull();
  });
});

describe.each(FIXTURES)("phases · invariants · %s", (name) => {
  const events = loadFixture(name);
  const expected = JSON.stringify(phases(events));

  it.each(Object.entries(deliveries(events)))("%s gives identical phases", (_label, delivered) => {
    expect(JSON.stringify(phases(delivered))).toBe(expected);
  });

  it("appending events never changes a closed phase, an id, or a closed turn", () => {
    const sorted = normalizeEvents(events);
    const full = phases(sorted);
    const closed = (r: FlowResult) =>
      new Map(r.sessions.flatMap((s) => s.lanes.flatMap((l) => l.phases.filter((p) => p.end !== null).map((p) => [p.id, JSON.stringify(p)] as const))));
    const finalIds = new Map(full.sessions.flatMap((s) => s.lanes.flatMap((l) => l.phases.map((p) => [p.id, JSON.stringify(p)] as const))));
    for (let n = 1; n <= sorted.length; n++) {
      const prefix = phases(sorted.slice(0, n));
      for (const [id, json] of closed(prefix)) expect(finalIds.get(id), `prefix ${n}, phase ${id}`).toBe(json);
      // every lane holds at most one open phase, and it is the newest
      for (const s of prefix.sessions) {
        for (const l of s.lanes) {
          const open = l.phases.filter((p) => p.end === null);
          expect(open.length).toBeLessThanOrEqual(1);
          if (open.length === 1) expect(l.phases[l.phases.length - 1]).toBe(open[0]);
        }
      }
    }
  });

  it("carries no free text: only ids, numbers, timestamps and closed sets", () => {
    const ID = /^[A-Za-z0-9_.:@|-]{1,200}$/;
    const walk = (v: unknown, path: string): void => {
      if (typeof v === "string") expect(ID.test(v), `${path}: ${v}`).toBe(true);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    walk(JSON.parse(expected), "phases");
  });
});

describe("phases · bounds", () => {
  it("caps evidence per phase but keeps the count exact", () => {
    const events = [ev("turn.started", 0, { turn_id: null })];
    for (let i = 1; i <= MAX_PHASE_EVIDENCE + 10; i++) events.push(ev("tool.completed", i, { tool: { kind: "read", category: "other" } }));
    const p = phases(events).sessions[0].lanes[0].phases[0];
    expect(p.count).toBe(MAX_PHASE_EVIDENCE + 10);
    expect(p.evidence).toHaveLength(MAX_PHASE_EVIDENCE);
  });
  it("is versioned and ignores heartbeats", () => {
    expect(phases([]).version).toBe(PHASES_VERSION);
    expect(phases([ev("tracker.heartbeat", 1, {})]).sessions[0].lanes).toEqual([]);
  });
});
