import { describe, expect, it } from "vitest";
import { validateEvent, EVENT_KINDS, parseEventsJsonl } from "../../src/tracker/agent-activity/schema.js";
import { FIXTURES, loadFixture } from "./agent-activity-helpers.js";

const envelope = {
  schema_version: 1,
  event_id: "evt_1",
  seq: 1,
  timestamp: "2026-12-15T12:00:00Z",
  connection_id: "c1",
  project_id: "p1",
  harness: "claude-code",
  session_id: "s1",
  agent_id: null,
  parent_agent_id: null,
  task_ref: null,
  provenance: { turn_id: "observed:hook" },
};
const turn = { ...envelope, event: "turn.started", turn_id: "turn_1" };
const usage = { input: 1, output: 1, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: true };
const cost = { estimated_usd: null, billed_usd: null };
const request = { ...envelope, event: "model.request.completed", request_id: "r", model: null, duration_ms: null, usage, cost };

describe("agent-activity event validator", () => {
  it("accepts every fixture event", () => {
    for (const name of FIXTURES) expect(loadFixture(name).length).toBeGreaterThan(0);
  });

  it("validates the kinds the fixtures do not use", () => {
    const seen = new Set(FIXTURES.flatMap((n) => loadFixture(n).map((e) => e.event)));
    const missing = EVENT_KINDS.filter((k) => !seen.has(k)).sort();
    expect(missing).toEqual(["model.request.retry", "tool.started", "tracker.heartbeat", "turn.failed", "turn.interrupted"]);
    const extra = [
      { event: "model.request.retry", request_id: "r1", attempt: 2, failure_class: "rate_limit" },
      { event: "tool.started", tool: { kind: "shell", category: "test", check_key: "k_1" } },
      { event: "tracker.heartbeat" },
      { event: "turn.interrupted", turn_id: null },
      { event: "turn.failed", turn_id: null, failure_class: "api_error" },
    ];
    for (const e of extra) expect(validateEvent({ ...envelope, ...e }), e.event).toMatchObject({ ok: true });
  });

  it.each(["prompt", "command", "path", "error", "cwd", "text"])("rejects an unlisted top-level field %s", (key) => {
    const r = validateEvent({ ...turn, [key]: "rm -rf /" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain(`${key}: unknown field`);
  });

  // Every object inherits these names; a field with one of them is as unlisted as any other.
  it.each(Object.getOwnPropertyNames(Object.prototype))("rejects a field named %s at every depth", (key) => {
// As JSON.parse makes it, also for __proto__: the object's own field.
    const withField = (value: object): object => Object.defineProperty({ ...value }, key, { value: "rm -rf /\u0000", enumerable: true });
    const tool = { kind: "shell", category: "test" };
    const task = { task_ref: "t1", status: "done", required: true, parent_ref: null };
    const events = [
      withField(turn),
      { ...envelope, event: "tool.completed", tool: withField(tool) },
      { ...request, usage: withField(usage) },
      { ...request, cost: withField(cost) },
      { ...envelope, event: "plan.updated", plan: withField({ version: 1, tasks: [task] }) },
      { ...envelope, event: "plan.updated", plan: { version: 1, tasks: [withField(task)] } },
      { ...turn, provenance: withField({}) },
    ];
    expect(events.map((e) => validateEvent(e).ok)).toEqual(events.map(() => false));
  });

  it("rejects unlisted fields nested in tool, usage, cost and plan objects", () => {
    const tool = { kind: "shell", category: "test", command: "npm test" };
    expect(validateEvent({ ...envelope, event: "tool.completed", tool }).ok).toBe(false);
    expect(validateEvent({ ...request, usage: { ...usage, text: "x" } }).ok).toBe(false);
    expect(validateEvent({ ...request, cost: { ...cost, note: "x" } }).ok).toBe(false);
    const plan = { version: 1, tasks: [{ task_ref: "t1", status: "done", required: true, parent_ref: null, title: "do it" }] };
    expect(validateEvent({ ...envelope, event: "plan.updated", plan }).ok).toBe(false);
  });

  it("rejects free text in identifier fields", () => {
    expect(validateEvent({ ...turn, turn_id: "please fix the auth bug" }).ok).toBe(false);
    expect(validateEvent({ ...turn, task_ref: "/home/me/secret.ts" }).ok).toBe(false);
  });

  it("rejects bad provenance, timestamps, versions and kinds", () => {
    expect(validateEvent({ ...turn, provenance: { turn_id: "guessed" } }).ok).toBe(false);
    expect(validateEvent({ ...turn, timestamp: "yesterday" }).ok).toBe(false);
    expect(validateEvent({ ...turn, schema_version: 2 }).ok).toBe(false);
    expect(validateEvent({ ...turn, event: "tool.exploded" }).ok).toBe(false);
    expect(validateEvent(null).ok).toBe(false);
  });

  it("treats null as unknown and rejects negative or fractional counters", () => {
    const unknown = { input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: false };
    expect(validateEvent({ ...request, usage: unknown }).ok).toBe(true);
    expect(validateEvent({ ...request, usage: { ...unknown, input: -1 } }).ok).toBe(false);
    expect(validateEvent({ ...request, usage: { ...unknown, output: 1.5 } }).ok).toBe(false);
  });

  it("parseEventsJsonl names the failing line", () => {
    const text = `${JSON.stringify(turn)}\n${JSON.stringify({ ...turn, prompt: "x" })}\n`;
    expect(() => parseEventsJsonl(text)).toThrow(/line 2/);
  });
});
