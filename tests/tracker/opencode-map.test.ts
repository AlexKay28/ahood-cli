import { describe, expect, it } from "vitest";
import { createOpencodeMapper, isCapturedOpencodeType, OPENCODE_CAPTURED_TYPES, opencodeEventDirectory, opencodeEventSession, type RawOpencodeEvent } from "../../src/tracker/adapters/opencode-map.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import { CHECK_LABELS, type AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";
import { admitted, kinds, loadRaw, mapAll, mapFixture, PROJECT, SECRET } from "./opencode-helpers.js";

type Tool = { kind: string; category: string; check_key?: string | null; check_label?: string | null; tool_ref?: string | null; exit_code?: number | null; attempt?: number; failure_class?: string | null; files_changed?: number };
const toolOf = (e: AgentActivityEvent) => (e as unknown as { tool: Tool }).tool;
const of = (events: AgentActivityEvent[], kind: string) => events.filter((e) => e.event === kind);

describe("opencode mapper: what is read", () => {
  it("every mapped event of every fixture passes the queue's admission gate", () => {
    for (const name of ["T1-single-turn", "T3-failing-test", "T4-permission", "T5-child-session", "T6-compaction", "T7-resume", "Q5-other-project"]) {
      expect(() => admitted(mapFixture(name)), name).not.toThrow();
    }
  });

  it("drops every event type that is not on the allowlist before reading its data", () => {
    const content = ["session.text.delta", "session.text.started", "session.reasoning.delta", "session.reasoning.ended", "session.compaction.delta", "session.inbox.enqueued", "session.renamed", "session.instructions.updated", "session.tool.progress", "session.tool.input.ended", "session.tool.input.delta", "session.step.streamed", "shell.created", "shell.exited", "session.viewed", "project.updated", "session.model.selected", "session.synthetic"];
    const mapper = createOpencodeMapper({ projectId: PROJECT, secret: SECRET });
    for (const type of content) {
      // The data is a trap: reading ANY field of it throws, so passing proves it was never looked at.
      const trap = new Proxy({}, { get: () => { throw new Error(`${type}: data was read`); } });
      expect(mapper.map({ type, created: 1, data: trap } as RawOpencodeEvent), type).toEqual([]);
      expect(isCapturedOpencodeType(type), type).toBe(false);
    }
  });

  it("the allowlist is exactly the documented list of types", () => {
    expect([...OPENCODE_CAPTURED_TYPES].sort()).toEqual(
      [
        "permission.asked", "permission.replied", "session.archived", "session.compaction.ended", "session.compaction.failed", "session.compaction.started", "session.created",
        "session.deleted", "session.execution.failed", "session.execution.interrupted", "session.execution.started", "session.execution.succeeded", "session.forked",
        "session.retry.scheduled", "session.step.ended", "session.step.started", "session.tool.called", "session.tool.failed", "session.tool.input.started", "session.tool.success", "session.usage.updated",
      ].sort(),
    );
  });

  it("no content, path or command text of any fixture reaches an event", () => {
    for (const name of ["T1-single-turn", "T3-failing-test", "T4-permission", "T5-child-session", "T6-compaction"]) {
      const text = JSON.stringify(mapFixture(name));
      expect(text, name).not.toMatch(/SENTINEL|work\/repo|test\.js|approval-marker|touch|deepseek-v4.*Exited/);
    }
  });

  it("reads the directory and session of an event, from the envelope or from session.created", () => {
    expect(opencodeEventDirectory({ type: "x", location: { directory: "/a" } })).toBe("/a");
    expect(opencodeEventDirectory({ type: "session.created", data: { location: { directory: "/b" } } })).toBe("/b");
    expect(opencodeEventDirectory({ type: "session.usage.updated", data: {} })).toBeNull();
    expect(opencodeEventSession({ type: "x", data: { sessionID: "ses_1" } })).toBe("ses_1");
  });
});

describe("T3 · a failing test reported as success with exit 1", () => {
  const events = mapFixture("T3-failing-test");
  const shell = events.filter((e) => e.event.startsWith("tool.") && toolOf(e).kind === "shell");

  it("is three tool.failed with the exit code, then a pass: there is no tool.failed in the raw stream for a shell failure", () => {
    expect(loadRaw("T3-failing-test").some((r) => r.type === "session.tool.failed")).toBe(false);
    expect(shell.map((e) => e.event)).toEqual(["tool.started", "tool.started", "tool.started", "tool.failed", "tool.failed", "tool.failed", "tool.started", "tool.completed"]);
    const failed = of(events, "tool.failed").map(toolOf);
    expect(failed).toHaveLength(3);
    for (const t of failed) expect(t).toMatchObject({ kind: "shell", category: "test", exit_code: 1, failure_class: "exit_nonzero" });
    expect(new Set(failed.map((t) => t.check_key)).size).toBe(1);
    expect(failed.map((t) => t.attempt)).toEqual([1, 2, 3]);
    const pass = toolOf(of(events, "tool.completed").find((e) => toolOf(e).kind === "shell")!);
    expect(pass).toMatchObject({ exit_code: 0, attempt: 4, category: "test" });
    expect(pass.check_key).toBe(failed[0].check_key);
  });

  it("labels the check from the closed vocabulary, never from the command", () => {
    for (const t of shell.map(toolOf)) expect(CHECK_LABELS).toContain(t.check_label);
    expect(toolOf(shell[0]).check_label).toBe("shell check");
  });

  it("joins every tool event to the name from session.tool.input.started, by call id", () => {
    const refs = shell.map(toolOf).map((t) => t.tool_ref);
    expect(refs.every((r) => typeof r === "string" && r.startsWith("call_"))).toBe(true);
    const edit = events.find((e) => toolOf(e as AgentActivityEvent)?.kind === "edit")!;
    expect(toolOf(edit)).toMatchObject({ kind: "edit", category: "file_change" });
    const done = of(events, "tool.completed").map(toolOf).find((t) => t.kind === "edit")!;
    expect(done.files_changed).toBe(1);
  });

  it("projects to likely_blocked on the third failure and clears it with a pass after the edit", () => {
    const upToThird = events.slice(0, events.findIndex((e, i) => of(events.slice(0, i + 1), "tool.failed").length === 3) + 1);
    const blocked = project(upToThird);
    expect(blocked.sessions[0].attention).toBe("likely_blocked");
    expect(blocked.sessions[0].alerts).toHaveLength(1);

    const whole = project(events);
    const s = whole.sessions[0];
    expect(s.attention).toBeNull();
    const checks = whole.graph.nodes.filter((n) => n.type === "check");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ state: "passed", attempts: 4 });
    expect(checks[0].alerts).toMatchObject([{ kind: "likely_blocked", active: false }]);
    expect(whole.graph.nodes.filter((n) => n.type === "attempt")).toHaveLength(4);
    expect(whole.graph.edges.filter((e) => e.type === "retry_of")).toHaveLength(3);
    expect(s.plan_status).toBe("unavailable");
  });

  it("counts every request once: five steps plus the title-generation request the usage total adds", () => {
    const requests = of(events, "model.request.completed") as unknown as { request_id: string; usage: { input: number }; cost: { estimated_usd: number | null } }[];
    expect(requests.map((r) => r.usage.input)).toEqual([8209, 407, 119, 172, 75]);
    expect(requests.at(-1)!.request_id).toMatch(/:untracked:1$/);
    expect(project(events).sessions[0].totals.usage.requests).toBe(5);
    expect(project(events).sessions[0].totals.usage.input).toBe(8209 + 407 + 119 + 172 + 75 + 4 * 0 + sumCache(events));
  });

  it("treats cost 0 as unknown, never as a zero cost", () => {
    for (const r of of(events, "model.request.completed") as unknown as { cost: { estimated_usd: number | null; billed_usd: number | null } }[]) {
      expect(r.cost).toEqual({ estimated_usd: null, billed_usd: null });
    }
    expect(project(events).sessions[0].totals.cost).toMatchObject({ unknown_requests: 5 });
  });
});

function sumCache(events: AgentActivityEvent[]): number {
  return (of(events, "model.request.completed") as unknown as { usage: { cache_read: number; cache_write: number } }[]).reduce((n, r) => n + r.usage.cache_read + r.usage.cache_write, 0);
}

describe("usage: steps and the session total are both kept and never counted twice", () => {
  const raw = (type: string, data: Record<string, unknown>, created = 1000): RawOpencodeEvent => ({ id: `evt_${type}_${created}`, type, created, data });
  const tokens = (input: number) => ({ input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });

  it("emits the part of the cumulative total that no step accounts for, once per turn, never twice", () => {
    const events = mapAll([
      raw("session.created", { sessionID: "ses_a", model: { id: "m" } }, 1),
      raw("session.execution.started", { sessionID: "ses_a" }, 2),
      raw("session.usage.updated", { sessionID: "ses_a", tokens: tokens(10), cost: 0 }, 3),
      raw("session.step.started", { sessionID: "ses_a", assistantMessageID: "msg_1", model: { id: "m" }, started: 4 }, 4),
      raw("session.step.ended", { sessionID: "ses_a", assistantMessageID: "msg_1", tokens: tokens(100), cost: 0 }, 5),
      raw("session.usage.updated", { sessionID: "ses_a", tokens: tokens(110), cost: 0 }, 6),
      raw("session.execution.succeeded", { sessionID: "ses_a" }, 7),
      raw("session.execution.started", { sessionID: "ses_a" }, 8),
      raw("session.step.ended", { sessionID: "ses_a", assistantMessageID: "msg_2", tokens: tokens(50), cost: 0 }, 9),
      raw("session.usage.updated", { sessionID: "ses_a", tokens: tokens(170), cost: 0 }, 10),
      raw("session.execution.succeeded", { sessionID: "ses_a" }, 11),
    ]);
    const inputs = (of(events, "model.request.completed") as unknown as { usage: { input: number } }[]).map((r) => r.usage.input);
    // msg_1 100, the 10 of title generation (flushed at the first turn end), msg_2 50, and the extra 10 the second total carries.
    expect(inputs).toEqual([100, 10, 50, 10]);
    expect(inputs.reduce((a, b) => a + b, 0)).toBe(170);
  });

  it("a session first seen mid-way (resume, server restart) does not count its history as new work", () => {
    const events = mapAll([
      raw("session.execution.started", { sessionID: "ses_r" }, 1),
      raw("session.usage.updated", { sessionID: "ses_r", tokens: tokens(5000), cost: 0 }, 2),
      raw("session.step.ended", { sessionID: "ses_r", assistantMessageID: "msg_9", tokens: tokens(40), cost: 0 }, 3),
      raw("session.usage.updated", { sessionID: "ses_r", tokens: tokens(5040), cost: 0 }, 4),
      raw("session.execution.succeeded", { sessionID: "ses_r" }, 5),
    ]);
    expect((of(events, "model.request.completed") as unknown as { usage: { input: number } }[]).map((r) => r.usage.input)).toEqual([40]);
    expect(of(events, "session.started")).toHaveLength(0);
  });

  it("a real cost is kept as an estimate, never as a bill", () => {
    const events = mapAll([raw("session.step.ended", { sessionID: "ses_c", assistantMessageID: "msg_c", tokens: tokens(1), cost: 0.0123 }, 2)]);
    expect((events[0] as unknown as { cost: unknown }).cost).toEqual({ estimated_usd: 0.0123, billed_usd: null });
  });
});

describe("T4 · permission", () => {
  const events = mapFixture("T4-permission");
  it("joins the request to its tool call with tool_ref and resolves it as approved", () => {
    const req = of(events, "input.requested")[0] as unknown as { input_id: string; input_kind: string; tool_ref: string };
    const started = of(events, "tool.started").map(toolOf)[0];
    expect(req).toMatchObject({ input_kind: "permission" });
    expect(req.tool_ref).toBe(started.tool_ref);
    expect(of(events, "input.resolved")[0]).toMatchObject({ input_id: req.input_id, outcome: "approved" });
    expect(kinds(events).indexOf("input.requested")).toBeLessThan(kinds(events).indexOf("input.resolved"));
  });

  it("maps the other replies, and an unjoinable request keeps tool_ref null", () => {
    const mk = (reply: unknown) => mapAll([{ id: "evt_r", type: "permission.replied", created: 1, data: { sessionID: "ses_p", requestID: "per_1", reply } }]);
    expect((mk("always")[0] as unknown as { outcome: string }).outcome).toBe("approved");
    expect((mk("reject")[0] as unknown as { outcome: string }).outcome).toBe("denied");
    expect((mk("???")[0] as unknown as { outcome: string }).outcome).toBe("unknown");
    const asked = mapAll([{ id: "evt_a", type: "permission.asked", created: 1, data: { sessionID: "ses_p", id: "per_1", action: "shell", resources: ["rm -rf /"], save: ["rm *"] } }]);
    expect((asked[0] as unknown as { tool_ref: unknown }).tool_ref).toBeNull();
    expect(JSON.stringify(asked)).not.toContain("rm -rf");
  });

  it("the projection shows the session waiting while the request is open", () => {
    const upToAsk = events.slice(0, kinds(events).indexOf("input.requested") + 1);
    expect(project(upToAsk, { now: new Date(Date.parse(events[0].timestamp) + 1000) }).sessions[0].state).toBe("waiting_for_user");
  });
});

describe("T5 · a child session", () => {
  const events = mapFixture("T5-child-session");
  const root = events.find((e) => e.event === "session.started")!;

  it("is an agent of the root session, with the child's own id as agent_id", () => {
    const started = of(events, "agent.started")[0];
    expect(started.session_id).toBe(root.session_id);
    expect(started.agent_id).toMatch(/^ses_/);
    expect(started.agent_id).not.toBe(root.session_id);
    expect(started.parent_agent_id).toBeNull();
    expect((started as unknown as { agent_type: string }).agent_type).toBe("explore");
    expect(of(events, "agent.ended")[0]).toMatchObject({ agent_id: started.agent_id, outcome: "completed" });
    expect(new Set(events.map((e) => e.session_id)).size).toBe(1);
  });

  it("keeps the child's usage on the child and the parent's on the parent (the spike's 2313 and 7338)", () => {
    const requests = of(events, "model.request.completed") as unknown as { agent_id: string | null; usage: { input: number; cache_read: number; cache_write: number } }[];
    const raw = (own: boolean) => requests.filter((r) => (r.agent_id !== null) === own).reduce((n, r) => n + r.usage.input, 0);
    expect(raw(true)).toBe(2313);
    expect(raw(false)).toBe(7338);
    const withCache = (own: boolean) => requests.filter((r) => (r.agent_id !== null) === own).reduce((n, r) => n + r.usage.input + r.usage.cache_read + r.usage.cache_write, 0);
    const p = project(events);
    expect(p.sessions).toHaveLength(1);
    expect(p.sessions[0].agents[0].own.usage.input).toBe(withCache(true));
    expect(p.sessions[0].totals.usage.input).toBe(withCache(true) + withCache(false));
    expect(p.graph.edges.filter((e) => e.type === "delegated_to")).toHaveLength(1);
  });

  it("a fork is not a child: it stays an independent session and is marked unverified", () => {
    const forkFirst = mapAll([
      { id: "evt_f", type: "session.forked", created: 1, data: { sessionID: "ses_fork", parentID: "ses_root" } },
      { id: "evt_c", type: "session.created", created: 2, data: { sessionID: "ses_fork", parentID: "ses_root", model: { id: "m" } } },
    ]);
    expect(kinds(forkFirst)).toEqual(["session.started"]);
    expect(forkFirst[0].session_id).toBe("ses_fork");
    expect(forkFirst[0].provenance).toMatchObject({ fork: "inferred:fork_unverified" });
    const child = mapAll([{ id: "evt_c", type: "session.created", created: 2, data: { sessionID: "ses_kid", parentID: "ses_root", agent: "explore" } }]);
    expect(kinds(child)).toEqual(["agent.started"]);
    expect(child[0].provenance).toMatchObject({ parent: "observed:parent_id" });
  });

  it("a grandchild hangs off the child agent", () => {
    const events3 = mapAll([
      { id: "evt_1", type: "session.created", created: 1, data: { sessionID: "ses_root", model: { id: "m" } } },
      { id: "evt_2", type: "session.created", created: 2, data: { sessionID: "ses_kid", parentID: "ses_root" } },
      { id: "evt_3", type: "session.created", created: 3, data: { sessionID: "ses_grand", parentID: "ses_kid" } },
    ]);
    const grand = of(events3, "agent.started")[1];
    expect(grand).toMatchObject({ session_id: "ses_root", agent_id: "ses_grand", parent_agent_id: "ses_kid" });
  });
});

describe("compaction, resume, failure and retry", () => {
  it("T6: compaction.started and .ended, the summary text and deltas dropped", () => {
    const events = mapFixture("T6-compaction");
    expect(kinds(events).filter((k) => k.startsWith("compaction"))).toEqual(["compaction.started", "compaction.ended"]);
    const [a, b] = [of(events, "compaction.started")[0], of(events, "compaction.ended")[0]] as unknown as { compaction_id: string | null }[];
    expect(a.compaction_id).toBe(b.compaction_id);
    expect(JSON.stringify(events)).not.toContain("SENTINEL");
  });

  it("T7: a resumed session emits no session event, no end, and counts only new usage", () => {
    const events = mapFixture("T7-resume");
    expect(kinds(events)).toEqual(["turn.started", "model.request.completed", "turn.ended"]);
  });

  it("a failed turn carries only the error class, never the message", () => {
    const events = mapAll([{ id: "evt_x", type: "session.execution.failed", created: 5, data: { sessionID: "ses_f", error: { type: "provider.invalid-request", message: "Authorization: Bearer sk-secret-123456789" } } }]);
    expect(events[0]).toMatchObject({ event: "turn.failed", failure_class: "provider.invalid-request" });
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("interrupted, retry, archive and delete map to their kinds", () => {
    const events = mapAll([
      { id: "evt_1", type: "session.execution.interrupted", created: 1, data: { sessionID: "ses_i", reason: "user" } },
      { id: "evt_2", type: "session.retry.scheduled", created: 2, data: { sessionID: "ses_i", assistantMessageID: "msg_1", attempt: 2, at: 99, error: { type: "provider.rate-limit", message: "x" } } },
      { id: "evt_3", type: "session.archived", created: 3, data: { sessionID: "ses_i" } },
      { id: "evt_4", type: "session.deleted", created: 4, data: { sessionID: "ses_j" } },
    ]);
    expect(kinds(events)).toEqual(["turn.interrupted", "model.request.retry", "session.ended", "session.ended"]);
    expect(events[1]).toMatchObject({ request_id: "msg_1", attempt: 2, failure_class: "provider.rate-limit" });
  });

  it("session.tool.failed becomes tool.failed with the error class; a shell with no reported exit is an explicit null", () => {
    const base = (name: string, input: unknown) => [
      { id: "evt_a", type: "session.tool.input.started", created: 1, data: { sessionID: "ses_t", id: "call_1", name } },
      { id: "evt_b", type: "session.tool.called", created: 2, data: { sessionID: "ses_t", id: "call_1", input } },
    ];
    const failed = mapAll([...base("shell", { command: "npm test" }), { id: "evt_c", type: "session.tool.failed", created: 5, data: { sessionID: "ses_t", id: "call_1", error: { type: "tool.timeout", message: "secret" } } }]);
    expect(failed.at(-1)).toMatchObject({ event: "tool.failed" });
    expect(toolOf(failed.at(-1)!)).toMatchObject({ failure_class: "tool.timeout", check_label: "npm test", category: "test" });
    const noExit = mapAll([...base("shell", { command: "npm test" }), { id: "evt_c", type: "session.tool.success", created: 5, data: { sessionID: "ses_t", id: "call_1", metadata: {} } }]);
    expect(noExit.at(-1)).toMatchObject({ event: "tool.completed" });
    expect(toolOf(noExit.at(-1)!).exit_code).toBeNull();
    expect(project(noExit).graph.nodes.find((n) => n.type === "attempt")).toMatchObject({ state: "unknown" });
  });

  it("without a device secret there is no check_key, so nothing keys on an unkeyed hash", () => {
    const events = mapFixture("T3-failing-test", null);
    for (const t of events.filter((e) => e.event.startsWith("tool.")).map(toolOf)) expect(t.check_key ?? null).toBeNull();
  });

  it("never throws on junk", () => {
    const mapper = createOpencodeMapper({ projectId: PROJECT, secret: SECRET });
    for (const junk of [null, 1, "x", {}, { type: 3 }, { type: "session.created" }, { type: "session.created", data: 5 }, { type: "session.tool.called", data: { sessionID: "s", id: "c", input: null } }]) {
      expect(() => mapper.map(junk as RawOpencodeEvent)).not.toThrow();
    }
  });
});

describe("the mapped sessions are deterministic", () => {
  it("the same raw sequence maps to the same events", () => {
    expect(mapFixture("T3-failing-test")).toEqual(mapFixture("T3-failing-test"));
  });
});
