import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { project } from "../../src/tracker/agent-activity/project.js";
import { validateEvent, type AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";
import { mapClaudeHook, newSessionState, TASK_HOOK_VERSIONS, type ClaudeSessionState } from "../../src/tracker/adapters/claude-map.js";
import { readTranscriptRequests, transcriptVersionAllowed } from "../../src/tracker/adapters/claude-transcript.js";
import { handleClaudeHook } from "../../src/tracker/adapters/claude-hook.js";
import { enableProject, setPaused, disableProject } from "../../src/tracker/consent.js";
import { readEvents } from "../../src/tracker/queue.js";
import { tempTrackerHome } from "./helpers.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "tracker", "claude");
const TRANSCRIPT = join(FIX, "transcript-2.1.330.jsonl");
const SECRET = Buffer.alloc(32, 7);
const T0 = Date.parse("2026-12-15T12:00:00Z");

type Row = { t: number; payload: Record<string, unknown> };
const rows = (name: string): Row[] =>
  readFileSync(join(FIX, `${name}.jsonl`), "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Row);

/** Replays a recorded hook sequence through the mapper and assigns seq the way the uploader does. */
function replay(name: string, opts: { readRequests?: (p: unknown) => ReturnType<typeof readTranscriptRequests>; state?: ClaudeSessionState; swapCommand?: string } = {}) {
  const state = opts.state ?? newSessionState(new Date(T0));
  const events: Record<string, unknown>[] = [];
  for (const row of rows(name)) {
    // The captured sessions ran the spike's own `node test.js`, which no classifier calls a test; a real runner is swapped in where a check is the point.
    const input = row.payload.tool_input as { command?: string } | undefined;
    if (opts.swapCommand && input?.command) input.command = input.command.replace("node test.js", opts.swapCommand);
    events.push(...mapClaudeHook(row.payload, state, { now: new Date(T0 + row.t), projectId: "prj_test", secret: SECRET, readRequests: opts.readRequests ?? (() => []) }));
  }
  events.forEach((e, i) => {
    e.seq = i + 1;
    e.connection_id = "conn_test";
  });
  return { events, state };
}

const kinds = (events: Record<string, unknown>[]) => events.map((e) => e.event);

describe("mapper on recorded hook sequences", () => {
  it("every event of every fixture is schema-valid", () => {
    for (const name of ["t1-permission-edit", "t3-masked-exit", "t3b-three-failures", "t4-permission-bash", "t5-subagent", "t6-compaction", "t7-compact-summariser"]) {
      for (const e of replay(name).events) {
        const v = validateEvent(e);
        expect(v.ok, `${name}: ${JSON.stringify(e)} ${v.ok ? "" : v.errors.join("; ")}`).toBe(true);
      }
    }
  });

  it("T3b: three failing runs of the same check raise likely_blocked, with exit codes from the failure hook", () => {
    const { events } = replay("t3b-three-failures", { swapCommand: "npm test" });
    expect(kinds(events)).toEqual(["session.started", "turn.started", "tool.started", "tool.failed", "tool.started", "tool.failed", "tool.started", "tool.failed", "turn.ended", "session.ended"]);
    const failed = events.filter((e) => e.event === "tool.failed").map((e) => e.tool as Record<string, unknown>);
    expect(failed.map((t) => t.exit_code)).toEqual([1, 1, 1]);
    expect(failed.map((t) => t.attempt)).toEqual([1, 2, 3]);
    expect(new Set(failed.map((t) => t.check_key)).size).toBe(1);
    expect(failed[0]).toMatchObject({ kind: "shell", category: "test", check_label: "npm test", failure_class: "exit_nonzero" });
    // The session ended with its turn still open (headless: no Stop): the turn is closed, and says it was inferred.
    expect(events[8]).toMatchObject({ event: "turn.ended", provenance: { turn: "inferred:session_end" } });
    // attention is null once a session has ended, so project the live part
    const live = events.filter((e) => e.event !== "session.ended") as unknown as AgentActivityEvent[];
    expect(project(live).sessions[0].attention).toBe("likely_blocked");
  });

  it("T3: a check that masks its exit (`; echo $?`) is not reported, never passed; output is never parsed (ahood-cli#323)", () => {
    const { events } = replay("t3-masked-exit", { swapCommand: "npm test" });
    const done = events.filter((e) => e.event === "tool.completed").map((e) => e.tool as Record<string, unknown>);
    expect(done.filter((t) => t.kind === "shell")).toHaveLength(4);
    for (const t of done.filter((x) => x.kind === "shell")) expect(t.exit_code).toBeNull();
    expect(kinds(events)).not.toContain("tool.failed");
    // the command text itself is gone: only the keyed hash and the closed label survive
    expect(JSON.stringify(events)).not.toContain("echo");
    expect(JSON.stringify(events)).not.toContain("test.js");
  });

  it("T3: the masked-exit run's file edit is a file_change and counts one file", () => {
    const edit = replay("t3-masked-exit").events.find((e) => e.event === "tool.completed" && (e.tool as { kind: string }).kind === "edit");
    expect(edit).toMatchObject({ tool: { kind: "edit", category: "file_change", files_changed: 1 } });
  });

  it("T4: a permission request joins its tool by order, and is resolved when the tool finishes", () => {
    const { events } = replay("t4-permission-bash");
    const req = events.find((e) => e.event === "input.requested")!;
    const started = events.find((e) => e.event === "tool.started")!;
    expect(req).toMatchObject({ input_kind: "permission", tool_ref: (started.tool as { tool_ref: string }).tool_ref });
    const resolved = events.find((e) => e.event === "input.resolved")!;
    expect(resolved).toMatchObject({ input_id: req.input_id, outcome: "unknown", provenance: { outcome: "inferred:post_tool_use" } });
    expect(kinds(events).indexOf("input.resolved")).toBeGreaterThan(kinds(events).indexOf("input.requested"));
    // Notification is not a signal
    expect(kinds(events).filter((k) => k === "input.requested")).toHaveLength(1);
  });

  it("T3: parallel same-name tools make the join ambiguous, so tool_ref is null rather than guessed", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    const pre = (id: string) => mapClaudeHook({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: id, tool_input: { command: "npm test" } }, state, ctx);
    pre("toolu_a");
    pre("toolu_b");
    const [req] = mapClaudeHook({ session_id: "s1", hook_event_name: "PermissionRequest", tool_name: "Bash" }, state, ctx);
    expect(req).toMatchObject({ event: "input.requested", tool_ref: null, provenance: { tool_ref: "derived:unavailable" } });
  });

  it("T1: a permission left open is resolved at turn end, and a duplicate Stop adds nothing", () => {
    const { events } = replay("t1-permission-edit");
    expect(kinds(events).filter((k) => k === "turn.ended")).toHaveLength(1);
    expect(kinds(events).filter((k) => k === "turn.started")).toHaveLength(1);
    // The Read is a tool pair of its own (ahood#2178); the Edit is started, asked about, then completed (which resolves the ask).
    expect(kinds(events)).toEqual(["session.started", "turn.started", "tool.started", "tool.completed", "tool.started", "input.requested", "input.resolved", "tool.completed", "turn.ended", "session.ended"]);
    const ended = events.filter((e) => e.event === "session.ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ reason: "exit" });
  });

  it("a Stop with no open turn emits no turn.ended, however often it fires", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    const hooks = ["UserPromptSubmit", "Stop", "Stop", "Stop"].map((h) => mapClaudeHook({ session_id: "s1", prompt_id: "p1", hook_event_name: h }, state, ctx));
    expect(hooks.flat().map((e) => e.event)).toEqual(["turn.started", "turn.ended"]);
  });

  it("a prompt that arrives while the previous turn is still open ends that turn first", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    const out = ["p1", "p2"].flatMap((id) => mapClaudeHook({ session_id: "s1", prompt_id: id, hook_event_name: "UserPromptSubmit" }, state, ctx));
    expect(out.map((e) => [e.event, e.turn_id])).toEqual([["turn.started", "p1"], ["turn.ended", "p1"], ["turn.started", "p2"]]);
  });

  it("T5: a subagent is an agent.started/agent.ended pair, its tools carry the agent id, and the Task and a Read are tools of kind agent and read", () => {
    const { events } = replay("t5-subagent");
    const start = events.find((e) => e.event === "agent.started")!;
    expect(start).toMatchObject({ agent_type: "general-purpose" });
    expect(start.agent_id).toMatch(/^agent-fixture-/);
    expect(events.find((e) => e.event === "agent.ended")).toMatchObject({ agent_id: start.agent_id });
    const started = events.filter((e) => e.event === "tool.started");
    expect(started).toHaveLength(2);
    expect(started.map((e) => (e.tool as { kind: string }).kind)).toEqual(["agent", "read"]);
    expect(kinds(events).filter((k) => k === "turn.started")).toHaveLength(2);
  });

  it("T6: compaction is a started/ended pair with the same id, and the compact SessionStart is a source", () => {
    const { events } = replay("t6-compaction");
    const s = events.find((e) => e.event === "compaction.started")!;
    const e = events.find((x) => x.event === "compaction.ended")!;
    expect(s.compaction_id).toBe(e.compaction_id);
    expect(events.find((x) => x.event === "session.started")).toMatchObject({ source: "compact" });
  });

  it("T7: the summariser's SubagentStop during /compact (no start, no type) is not an agent (ahood#2155)", () => {
    const { events } = replay("t7-compact-summariser");
    expect(kinds(events)).toEqual(["session.started", "turn.started", "turn.ended", "compaction.started", "session.started", "compaction.ended"]);
    const p = project(events as unknown as AgentActivityEvent[]);
    expect(p.sessions[0].agents).toEqual([]);
  });

  it("a SubagentStop without a start but with an agent_type, and one whose start was seen, are still agents", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    const run = (p: Record<string, unknown>) => mapClaudeHook({ session_id: "s1", ...p }, state, ctx).map((e) => e.event);
    expect(run({ hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "Explore" })).toEqual(["agent.ended"]);
    expect(run({ hook_event_name: "SubagentStart", agent_id: "a2" })).toEqual(["agent.started"]);
    expect(run({ hook_event_name: "SubagentStop", agent_id: "a2" })).toEqual(["agent.ended"]);
    expect(run({ hook_event_name: "SubagentStop", agent_id: "a3" })).toEqual([]);
  });

  it("never reads prompt, reply, tool output or error text: poisoned fields do not appear in any event", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    const poison = "POISON-do-not-record";
    const all = [
      { hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: poison },
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: `npm test ${poison}` } },
      { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: `npm test ${poison}` }, error: `Exit code 2\n${poison}`, tool_response: poison },
      { hook_event_name: "Stop", last_assistant_message: poison },
      { hook_event_name: "PostCompact", compact_summary: poison },
    ].flatMap((p) => mapClaudeHook({ session_id: "s1", ...p }, state, ctx));
    expect(JSON.stringify(all)).not.toContain(poison);
    expect(all.find((e) => e.event === "tool.failed")).toMatchObject({ tool: { exit_code: 2, check_label: "npm test" } });
  });

  it("an error without an exit code leaves it null, never zero, and tells a timeout from a refusal (ahood#2242)", () => {
    const failed = (error: unknown, over: Record<string, unknown> = {}, command = "make test") => {
      const state = newSessionState(new Date(T0));
      const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
      const [e] = mapClaudeHook({ session_id: "s1", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command }, error, is_interrupt: false, ...over }, state, ctx);
      expect(validateEvent({ ...e, seq: 1 }).ok).toBe(true);
      return e;
    };
    const as = (failure_class: string) => ({ event: "tool.failed", tool: { exit_code: null, failure_class, check_label: "make test" } });
    expect(failed("Command timed out")).toMatchObject(as("timeout"));
    expect(failed("Command timed out after 2m 0s\nsome output")).toMatchObject(as("timeout"));
    expect(failed("Command timed out", {}, "make test | tail")).toMatchObject(as("timeout"));
    expect(failed("Command timed out", { is_interrupt: true })).toMatchObject(as("interrupted"));
    // Only the harness's own first line counts: the same words in output, or anywhere else, say nothing.
    expect(failed("Permission denied\nCommand timed out")).toMatchObject(as("tool_error"));
    expect(failed("refused: Command timed out")).toMatchObject(as("tool_error"));
    expect(failed(undefined)).toMatchObject(as("tool_error"));
    expect(failed("Exit code 1\nCommand timed out")).toMatchObject({ event: "tool.failed", tool: { exit_code: 1, failure_class: "exit_nonzero" } });
  });

  it("task hooks map to plan.updated only on a version where they were seen to fire (none today)", () => {
    expect(TASK_HOOK_VERSIONS).toEqual([]);
    const state = newSessionState(new Date(T0));
    state.version = "2.1.330";
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    expect(mapClaudeHook({ session_id: "s1", hook_event_name: "TaskCreated", task_id: "t1", task_subject: "secret subject" }, state, ctx)).toEqual([]);
  });

  it("SessionStart takes the model only when the payload carries one", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
    const [a] = mapClaudeHook({ session_id: "s1", hook_event_name: "SessionStart", source: "startup" }, state, ctx);
    const [b] = mapClaudeHook({ session_id: "s2", hook_event_name: "SessionStart", source: "startup", model: "claude-haiku-5-5" }, state, ctx);
    expect(a).toMatchObject({ model: null, provenance: { model: "derived:unavailable" } });
    expect(b).toMatchObject({ model: "claude-haiku-5-5", provenance: { model: "observed:hook" } });
  });
});

describe("transcript tail", () => {
  it("records are de-duplicated by message.id and equal the summary totals of the session (8 in, 935 out, 175843 read, 2436 written)", () => {
    const raw = readFileSync(TRANSCRIPT, "utf-8").trim().split("\n");
    expect(raw).toHaveLength(7); // 7 records ...
    const reqs = readTranscriptRequests(TRANSCRIPT);
    expect(reqs).toHaveLength(4); // ... for 4 requests
    const sum = (k: "input" | "output" | "cache_read" | "cache_write") => reqs.reduce((n, r) => n + (r.usage[k] ?? 0), 0);
    expect([sum("input"), sum("output"), sum("cache_read"), sum("cache_write")]).toEqual([8, 935, 175843, 2436]);
    expect(reqs.every((r) => r.model === "claude-haiku-5-5" && r.usage.input_includes_cache === false)).toBe(true);
  });

  it("Stop emits each request once; a second Stop and SessionEnd emit nothing new", () => {
    const state = newSessionState(new Date(T0));
    const ctx = { now: new Date(T0), projectId: "prj_test", secret: SECRET };
    const input = { session_id: "s1", transcript_path: TRANSCRIPT };
    const first = mapClaudeHook({ ...input, hook_event_name: "Stop" }, state, ctx);
    expect(first.filter((e) => e.event === "model.request.completed")).toHaveLength(4);
    expect(mapClaudeHook({ ...input, hook_event_name: "Stop" }, state, ctx)).toEqual([]);
    expect(mapClaudeHook({ ...input, hook_event_name: "SessionEnd", reason: "other" }, state, ctx).map((e) => e.event)).toEqual(["session.ended"]);
    const total = first.filter((e) => e.event === "model.request.completed").reduce((n, e) => n + ((e.usage as { output: number }).output ?? 0), 0);
    expect(total).toBe(935);
    for (const e of first) expect(validateEvent({ ...e, seq: 1 }).ok).toBe(true);
    const p = project(first.map((e, i) => ({ ...e, seq: i + 1 })) as unknown as AgentActivityEvent[]);
    expect(p.totals.usage.output).toBe(935);
  });

  it("an unknown Claude Code version gives usage null, never a guess", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahood-tr-"));
    try {
      const text = readFileSync(TRANSCRIPT, "utf-8").replaceAll('"2.1.330"', '"3.0.1"');
      writeFileSync(join(dir, "t.jsonl"), text);
      const reqs = readTranscriptRequests(join(dir, "t.jsonl"));
      expect(reqs).toHaveLength(4);
      for (const r of reqs) expect(r.usage).toEqual({ input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: false });
      const state = newSessionState(new Date(T0));
      const out = mapClaudeHook({ session_id: "s1", transcript_path: join(dir, "t.jsonl"), hook_event_name: "Stop" }, state, { now: new Date(T0), projectId: "prj_test", secret: SECRET });
      expect(out[0]).toMatchObject({ event: "model.request.completed", provenance: { usage: "derived:unavailable" } });
      expect(validateEvent({ ...out[0], seq: 1 }).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the version allowlist is 2.1.330 and later 2.1.x only", () => {
    expect(["2.1.330", "2.1.400"].map(transcriptVersionAllowed)).toEqual([true, true]);
    expect(["2.1.329", "2.2.0", "3.0.0", "2.1", "", null, undefined, 2].map(transcriptVersionAllowed)).toEqual([false, false, false, false, false, false, false, false]);
  });

  it("malformed counters, sidechain and synthetic records, and a missing file degrade quietly", () => {
    const dir = mkdtempSync(join(tmpdir(), "ahood-tr-"));
    try {
      const rec = (over: Record<string, unknown>, usage: unknown = { input_tokens: 1, output_tokens: 2 }) =>
        JSON.stringify({ type: "assistant", version: "2.1.330", message: { id: "msg_x", model: "claude-haiku-5-5", usage }, ...over });
      const file = join(dir, "t.jsonl");
      writeFileSync(file, [rec({ isSidechain: true }), rec({ message: { id: "msg_s", model: "<synthetic>", usage: {} } }), "not json", rec({}, { input_tokens: -1, output_tokens: "2" }), ""].join("\n"));
      const reqs = readTranscriptRequests(file);
      expect(reqs).toHaveLength(1);
      expect(reqs[0].usage.input).toBeNull();
      expect(readTranscriptRequests(join(dir, "missing.jsonl"))).toEqual([]);
      expect(readTranscriptRequests(undefined)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the hook with consent", () => {
  let home: string;
  let saved: string | undefined;
  let repo: string;
  beforeEach(() => {
    saved = process.env.AHOOD_TRACKER_HOME;
    home = tempTrackerHome();
    process.env.AHOOD_TRACKER_HOME = home;
    repo = mkdtempSync(join(tmpdir(), "ahood-repo-"));
    mkdirSync(join(repo, ".git"));
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
    rmSync(dirname(home), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  const hook = (over: Record<string, unknown>) => JSON.stringify({ session_id: "sess-1", cwd: repo, ...over });

  it("with no consent nothing is read, created or written", async () => {
    expect(await handleClaudeHook(hook({ hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: "x" }))).toBe("skipped");
    expect(existsSync(home)).toBe(false);
  });

  it("with consent a turn is queued; paused and disabled stop it at once", async () => {
    const { consent } = enableProject(repo);
    expect(await handleClaudeHook(hook({ hook_event_name: "UserPromptSubmit", prompt_id: "p1" }))).toBe("recorded");
    expect(readEvents(consent.project_id).events.map((e) => e.event)).toEqual(["turn.started"]);
    setPaused(repo, true);
    expect(await handleClaudeHook(hook({ hook_event_name: "Stop", prompt_id: "p1" }))).toBe("skipped");
    setPaused(repo, false);
    disableProject(repo, true);
    expect(await handleClaudeHook(hook({ hook_event_name: "Stop", prompt_id: "p1" }))).toBe("skipped");
    expect(readEvents(consent.project_id).events).toHaveLength(1);
  });

  it("bad input is ignored without throwing", async () => {
    enableProject(repo);
    for (const input of ["", "not json", "[]", "null", "42", "{}", JSON.stringify({ hook_event_name: "Stop" })]) expect(await handleClaudeHook(input)).toBe("ignored");
  });

  it("state survives between hook processes: the second failing run is attempt 2, a duplicate Stop ends one turn", async () => {
    const { consent } = enableProject(repo);
    const run = (over: Record<string, unknown>) => handleClaudeHook(hook(over));
    await run({ hook_event_name: "UserPromptSubmit", prompt_id: "p1" });
    for (const id of ["toolu_1", "toolu_2"]) {
      await run({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: id, tool_input: { command: "npm test" } });
      await run({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: id, tool_input: { command: "npm test" }, error: "Exit code 1\nFAIL", duration_ms: 5 });
    }
    await run({ hook_event_name: "Stop", prompt_id: "p1" });
    await run({ hook_event_name: "Stop", prompt_id: "p1" });
    const events = readEvents(consent.project_id).events;
    expect(events.filter((e) => e.event === "turn.ended")).toHaveLength(1);
    const attempts = events.filter((e) => e.event === "tool.failed").map((e) => (e as { tool: { attempt: number } }).tool.attempt);
    expect(attempts).toEqual([1, 2]);
    expect(JSON.stringify(events)).not.toContain("FAIL");
  });
});

describe("the hook as a process", () => {
  const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "tracker", "adapters", "claude-hook-main.js");
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "ahood-hookproc-"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const run = (input: string, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [DIST], { input, encoding: "utf-8", env: { ...process.env, AHOOD_TRACKER_HOME: join(base, "tracker"), ...env }, timeout: 15000 });

  it.skipIf(!existsSync(DIST))("exits 0 and prints nothing on bad input, on no consent, and on empty stdin", () => {
    for (const input of ["", "garbage", "{}", JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: base })]) {
      const r = run(input);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
    }
    expect(existsSync(join(base, "tracker"))).toBe(false);
  });

  it.skipIf(!existsSync(DIST))("with consent it queues the event and still exits 0 silently", () => {
    const repo = join(base, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const env = { AHOOD_TRACKER_HOME: join(base, "tracker") };
    const before = process.env.AHOOD_TRACKER_HOME;
    process.env.AHOOD_TRACKER_HOME = env.AHOOD_TRACKER_HOME;
    try {
      const { consent } = enableProject(repo);
      const r = run(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s", cwd: repo, prompt_id: "p1", prompt: "secret words" }), env);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
      const events = readEvents(consent.project_id).events;
      expect(events.map((e) => e.event)).toEqual(["turn.started"]);
      expect(JSON.stringify(events)).not.toContain("secret words");
    } finally {
      if (before === undefined) delete process.env.AHOOD_TRACKER_HOME;
      else process.env.AHOOD_TRACKER_HOME = before;
    }
  });
});

