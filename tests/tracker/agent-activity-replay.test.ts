import { describe, expect, it } from "vitest";
import { project } from "../../src/tracker/agent-activity/project.js";
import { FIXTURES, deliveries, loadFixture } from "./agent-activity-helpers.js";

// Every fixture is replayed in order, reversed, shuffled, duplicated, with a
// late second half, and across the compaction and reconnect each fixture
// already contains. The projection must be byte-identical.
describe.each(FIXTURES)("replay · %s", (name) => {
  const events = loadFixture(name);
  const expected = JSON.stringify(project(events));

  it.each(Object.entries(deliveries(events)))("%s projects identically", (_label, delivered) => {
    expect(JSON.stringify(project(delivered))).toBe(expected);
  });

  it("a partial feed then the rest equals the whole feed", () => {
    const cut = Math.floor(events.length / 3);
    const early = project(events.slice(0, cut));
    expect(early.sessions.length).toBeGreaterThan(0);
    expect(JSON.stringify(project([...events.slice(0, cut), ...events]))).toBe(expected);
  });
});

describe("node identity across a reconnect", () => {
  it("F2 nodes after the reconnect events equal the nodes before, plus nothing new", () => {
    const events = loadFixture("f2-failed-check");
    const before = project(events.filter((e) => e.connection_id === "c1"));
    const after = project(events);
    expect(after.sessions[0].connections).toEqual(["c1", "c2"]);
    const ids = new Set(after.graph.nodes.map((n) => n.node_id));
    for (const n of before.graph.nodes) expect(ids.has(n.node_id)).toBe(true);
    expect(after.graph.nodes.length).toBe(before.graph.nodes.length);
  });
});
