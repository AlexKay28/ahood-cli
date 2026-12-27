import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapClaudeHook, MAX_SEEN, newSessionState, type ClaudeSessionState } from "../../src/tracker/adapters/claude-map.js";
import { handleClaudeHook } from "../../src/tracker/adapters/claude-hook.js";
import { readSubagentRequests, subagentTranscriptPath, TAIL_BYTES } from "../../src/tracker/adapters/claude-transcript.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import { validateEvent, type AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";
import { enableProject } from "../../src/tracker/consent.js";
import { readEvents } from "../../src/tracker/queue.js";
import { tempTrackerHome } from "./helpers.js";

// ahood-cli#321: a subagent's model requests are in a transcript of its own, `<session>/subagents/agent-<id>.jsonl`
// next to the main `<session>.jsonl`, and every record in it is a sidechain record. All data here is synthetic.
const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "tracker", "claude", "with-subagents");
const MAIN = join(FIX, "session.jsonl");
const ctx = { now: new Date("2026-12-15T15:30:00Z"), projectId: "prj_test", secret: Buffer.alloc(32, 7) };

type Raw = Record<string, unknown>;
const KEYS = ["input", "output", "cache_read", "cache_write"] as const;
const requests = (events: Raw[]) => events.filter((e) => e.event === "model.request.completed");
const sum = (events: Raw[]) => KEYS.map((k) => requests(events).reduce((n, e) => n + ((e.usage as Record<string, number | null>)[k] ?? 0), 0));

/** The truth, computed from the files without the code under test: one usage per message.id, its last record. */
function truth(...files: string[]) {
  const byId = new Map<string, Record<string, number>>();
  for (const f of files) for (const line of readFileSync(f, "utf-8").trim().split("\n")) {
    const r = JSON.parse(line);
    if (r.type === "assistant") byId.set(r.message.id, r.message.usage);
  }
  const total = (k: string) => [...byId.values()].reduce((n, u) => n + u[k], 0);
  return { count: byId.size, totals: [total("input_tokens"), total("output_tokens"), total("cache_read_input_tokens"), total("cache_creation_input_tokens")] };
}

const agentFile = (id: string, main = MAIN) => subagentTranscriptPath(main, id)!;
const hook = (state: ClaudeSessionState, name: string, over: Raw = {}) => mapClaudeHook({ session_id: "s1", transcript_path: MAIN, hook_event_name: name, ...over }, state, ctx);
const stop = (state: ClaudeSessionState, id: string, over: Raw = {}) => hook(state, "SubagentStop", { agent_id: id, agent_type: "general-purpose", agent_transcript_path: agentFile(id), ...over });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ahood-sub-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rec = (id: string, output: number, over: Raw = {}) =>
  `${JSON.stringify({ type: "assistant", isSidechain: true, agentId: "a1", version: "2.1.330", timestamp: "2026-12-15T15:26:00.000Z", message: { id, model: "claude-haiku-5-5", usage: { input_tokens: 1, output_tokens: output } }, ...over })}\n`;
/** A session with one subagent file in a temporary folder. */
const session = (text: string) => {
  const main = join(dir, "s1.jsonl");
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  writeFileSync(main, "");
  writeFileSync(agentFile("a1", main), text);
  return { main, file: agentFile("a1", main) };
};

describe("the fixture session: a main transcript and two subagents", () => {
  it("records every request once, with its agent_id, and the totals equal the transcripts", () => {
    const state = newSessionState(ctx.now);
    const events = [
      ...hook(state, "SubagentStart", { agent_id: "a1", agent_type: "general-purpose" }),
      ...hook(state, "SubagentStart", { agent_id: "a2", agent_type: "Explore" }),
      ...stop(state, "a1"),
      ...hook(state, "Stop"),
      ...stop(state, "a2"),
      ...hook(state, "SessionEnd", { reason: "other" }),
    ];
    const all = truth(MAIN, agentFile("a1"), agentFile("a2"));
    expect(requests(events)).toHaveLength(all.count);
    expect(new Set(requests(events).map((e) => e.request_id)).size).toBe(all.count);
    expect(sum(events)).toEqual(all.totals);
    for (const id of ["a1", "a2"]) {
      const own = events.filter((e) => e.agent_id === id);
      expect([requests(own).length, sum(own)]).toEqual([truth(agentFile(id)).count, truth(agentFile(id)).totals]);
    }
    const main = events.filter((e) => e.agent_id === null);
    expect(sum(main)).toEqual(truth(MAIN).totals);
    events.forEach((e, i) => expect(validateEvent({ ...e, seq: i + 1 }).ok).toBe(true));
    const p = project(events.map((e, i) => ({ ...e, seq: i + 1 })) as unknown as AgentActivityEvent[]);
    // The projection counts the cache into `input` (Anthropic reports the uncached part only).
    const [input, output, read, write] = all.totals;
    // The subagents run on another model and make the newest requests; the session shows the main agent's.
    expect(p.sessions[0].model).toBe("claude-sonnet-5-5");
    expect(p.totals.usage).toMatchObject({ input: input + read + write, output, cache_read: read, cache_write: write });
  });

  it("carries usage, model and time only: no text, path or tool input of the transcript", () => {
    const text = JSON.stringify(stop(newSessionState(ctx.now), "a1"));
    expect(readFileSync(agentFile("a1"), "utf-8")).toContain("SENTINEL");
    expect(text).not.toMatch(/SENTINEL|subagents|\/work/);
  });

  it("the main transcript still skips sidechain records", () => {
    const { file } = session(rec("msg_1", 5));
    expect(requests(hook(newSessionState(ctx.now), "Stop", { transcript_path: file }))).toEqual([]);
  });
});

describe("nothing is counted twice", () => {
  it("a second SubagentStop, a Stop and a SessionEnd read nothing again", () => {
    const state = newSessionState(ctx.now);
    expect(requests(stop(state, "a1"))).toHaveLength(truth(agentFile("a1")).count);
    expect(requests(stop(state, "a1"))).toEqual([]);
    hook(state, "Stop");
    expect(requests(hook(state, "SessionEnd"))).toEqual([]);
  });

  it("a resumed subagent adds only its new requests, also after the state went through its file", () => {
    const { main, file } = session(rec("msg_1", 5) + rec("msg_2", 6));
    let state = newSessionState(ctx.now);
    const over = { transcript_path: main, agent_transcript_path: file };
    expect(requests(stop(state, "a1", over)).map((e) => e.request_id)).toEqual(["msg_1", "msg_2"]);
    state = JSON.parse(JSON.stringify(state));
    // the last request repeated (one record per content block), then a new one
    appendFileSync(file, rec("msg_2", 6) + rec("msg_3", 7));
    expect(requests(stop(state, "a1", over)).map((e) => e.request_id)).toEqual(["msg_3"]);
  });

  it("compaction and a resumed session do not start the count again", () => {
    const { main, file } = session(rec("msg_1", 5));
    const state = newSessionState(ctx.now);
    const over = { transcript_path: main, agent_transcript_path: file };
    stop(state, "a1", over);
    for (const [name, extra] of [["PreCompact", {}], ["SessionStart", { source: "compact" }], ["PostCompact", {}], ["SessionEnd", {}], ["SessionStart", { source: "resume" }]] as const) expect(requests(hook(state, name, { transcript_path: main, ...extra }))).toEqual([]);
    expect(requests(stop(state, "a1", over))).toEqual([]);
    expect(requests(hook(state, "SessionEnd", { transcript_path: main }))).toEqual([]);
  });

  it("a busy subagent does not push the main transcript's requests out of the seen list", () => {
    const many = Array.from({ length: MAX_SEEN + 50 }, (_, i) => rec(`msg_sub_${i}`, 1)).join("");
    const { main, file } = session(many);
    writeFileSync(main, readFileSync(MAIN));
    const state = newSessionState(ctx.now);
    expect(requests(hook(state, "Stop", { transcript_path: main }))).toHaveLength(truth(MAIN).count);
    expect(requests(stop(state, "a1", { transcript_path: main, agent_transcript_path: file }))).toHaveLength(MAX_SEEN + 50);
    expect(requests(hook(state, "Stop", { transcript_path: main }))).toEqual([]);
  });

  it("a file that became shorter is not read again from the start", () => {
    const { main, file } = session(rec("msg_1", 5) + rec("msg_2", 6));
    const state = newSessionState(ctx.now);
    const over = { transcript_path: main, agent_transcript_path: file };
    stop(state, "a1", over);
    writeFileSync(file, rec("msg_1", 5));
    expect(requests(stop(state, "a1", over))).toEqual([]);
  });

  it("a file that was rewritten shorter goes on with what is new, and never counts an old request again", () => {
    const at = (s: string) => ({ timestamp: `2026-12-15T15:26:${s}Z` });
    const [one, two] = [rec("msg_1", 5, at("01.000")), rec("msg_2", 6, at("02.500"))];
    const { main, file } = session(one + two);
    let state = newSessionState(ctx.now);
    const over = { transcript_path: main, agent_transcript_path: file };
    const ids = () => requests(stop(state, "a1", over)).map((e) => e.request_id);
    expect(ids()).toEqual(["msg_1", "msg_2"]);
    writeFileSync(file, one); // seen while it is being rewritten
    expect(ids()).toEqual([]);
    state = JSON.parse(JSON.stringify(state));
    appendFileSync(file, two); // the old records are put back
    expect(ids()).toEqual([]);
    appendFileSync(file, rec("msg_3", 7, at("03")));
    expect(ids()).toEqual(["msg_3"]);
    writeFileSync(file, rec("msg_4", 8, at("04.000"))); // and once more, with a new request already in it
    expect(ids()).toEqual(["msg_4"]);
  });

  it("a file that was rewritten longer than before counts each request once (ahood-cli#328)", () => {
    const at = (s: string) => ({ timestamp: `2026-12-15T15:26:${s}Z` });
    const [one, two] = [rec("msg_1", 5, at("01.000")), rec("msg_2", 6, at("02.000"))];
    const note = `${JSON.stringify({ type: "user", isSidechain: true, message: { content: "x".repeat(5000) } })}\n`;
    const { main, file } = session(one + two);
    let state = newSessionState(ctx.now);
    const over = { transcript_path: main, agent_transcript_path: file };
    const ids = () => requests(stop(state, "a1", over)).map((e) => e.request_id);
    expect(ids()).toEqual(["msg_1", "msg_2"]);
    state = JSON.parse(JSON.stringify(state));
    writeFileSync(file, note + one + two + rec("msg_3", 7, at("03.000"))); // everything moved past the cursor
    expect(ids()).toEqual(["msg_3"]);
    appendFileSync(file, rec("msg_4", 8, at("04.000")));
    expect(ids()).toEqual(["msg_4"]);
  });

  it("a file rewritten longer whose requests have no time counts only what is appended after that", () => {
    const untimed = (id: string) => rec(id, 5, { timestamp: null });
    const { main, file } = session(untimed("msg_1") + untimed("msg_2"));
    const state = newSessionState(ctx.now);
    const ids = () => requests(stop(state, "a1", { transcript_path: main, agent_transcript_path: file })).map((e) => e.request_id);
    expect(ids()).toEqual(["msg_1", "msg_2"]);
    writeFileSync(file, `{"note":"${"x".repeat(3000)}"}\n${untimed("msg_1")}${untimed("msg_2")}`);
    expect(ids()).toEqual([]);
    appendFileSync(file, untimed("msg_3"));
    expect(ids()).toEqual(["msg_3"]);
  });

  it("a cursor written by 1.0.3, which has no lastAt, goes on where it was", () => {
    const { file } = session(rec("msg_1", 5) + rec("msg_2", 6));
    const { lastAt, ...old } = readSubagentRequests(file, "a1").cursor;
    expect(lastAt).toBe(rec("msg_1", 5).length);
    appendFileSync(file, rec("msg_3", 7));
    const next = readSubagentRequests(file, "a1", old);
    expect(next.requests.map((r) => r.id)).toEqual(["msg_3"]);
    expect(next.cursor.lastAt).toBe((rec("msg_1", 5) + rec("msg_2", 6)).length);
  });

  it("the cursor holds an id, offsets and times, and nothing made from the transcript's content", () => {
    const { cursor } = readSubagentRequests(agentFile("a1"), "a1");
    expect(Object.keys(cursor).sort()).toEqual(["at", "last", "lastAt", "newest"]);
    for (const k of ["at", "lastAt", "newest"] as const) expect(cursor[k]).toEqual(expect.any(Number));
  });

  it("a file rewritten twice, and one whose last record spans several reads", () => {
    const at = (s: string) => ({ timestamp: `2026-12-15T15:26:${s}Z` });
    const long = (id: string, s: string) => rec(id, 5, { ...at(s), padding: "x".repeat(200_000) });
    const { file } = session(long("msg_1", "01.000"));
    let { cursor } = readSubagentRequests(file, "a1");
    const ids = () => {
      const r = readSubagentRequests(file, "a1", cursor);
      cursor = r.cursor;
      return r.requests.map((q) => q.id);
    };
    expect(ids()).toEqual([]);
    const note = '{"note":1}\n';
    writeFileSync(file, note + long("msg_1", "01.000") + long("msg_2", "02.000"));
    expect(ids()).toEqual(["msg_2"]);
    writeFileSync(file, note + note + long("msg_1", "01.000") + long("msg_2", "02.000") + long("msg_3", "03.000"));
    expect(ids()).toEqual(["msg_3"]);
  });

  it("a record that names another agent is not this agent's", () => {
    const { file } = session(rec("msg_1", 5) + rec("msg_9", 9, { agentId: "a9" }));
    expect(readSubagentRequests(file, "a1").requests.map((r) => r.id)).toEqual(["msg_1"]);
  });
});

describe("nothing is missed", () => {
  it("a transcript larger than the main transcript's tail is read whole", () => {
    const padding = `${JSON.stringify({ type: "user", isSidechain: true, message: { content: "x".repeat(4000) } })}\n`;
    const { file } = session(rec("msg_first", 5) + padding.repeat(Math.ceil((TAIL_BYTES * 2) / padding.length)) + rec("msg_last", 6));
    expect(readSubagentRequests(file, "a1").requests.map((r) => r.id)).toEqual(["msg_first", "msg_last"]);
  });

  it("the last record of a request wins: its output count grows while it streams", () => {
    const { file } = session(rec("msg_1", 1) + rec("msg_1", 40));
    expect(readSubagentRequests(file, "a1").requests).toMatchObject([{ id: "msg_1", usage: { output: 40 } }]);
  });

  it("a half-written last line waits for the next read; a complete one without a newline does not", () => {
    const { file } = session(rec("msg_1", 5) + rec("msg_2", 6).slice(0, 40));
    const first = readSubagentRequests(file, "a1");
    expect(first.requests.map((r) => r.id)).toEqual(["msg_1"]);
    appendFileSync(file, rec("msg_2", 6).slice(40).trimEnd());
    const second = readSubagentRequests(file, "a1", first.cursor);
    expect(second.requests.map((r) => r.id)).toEqual(["msg_2"]);
    appendFileSync(file, `\n${rec("msg_3", 7)}`);
    expect(readSubagentRequests(file, "a1", second.cursor).requests.map((r) => r.id)).toEqual(["msg_3"]);
  });

  it("SessionEnd picks up a subagent that never reported its stop, and records written after a stop", () => {
    const { main, file } = session(rec("msg_1", 5));
    const state = newSessionState(ctx.now);
    hook(state, "SubagentStart", { agent_id: "a1", agent_type: "Explore", transcript_path: main });
    expect(requests(hook(state, "SessionEnd", { transcript_path: main }))).toMatchObject([{ request_id: "msg_1", agent_id: "a1" }]);
    hook(state, "SessionStart", { source: "resume", transcript_path: main });
    appendFileSync(file, rec("msg_2", 6));
    expect(requests(hook(state, "SessionEnd", { transcript_path: main }))).toMatchObject([{ request_id: "msg_2", agent_id: "a1" }]);
  });

  it("without agent_transcript_path the file is found beside the main transcript", () => {
    expect(requests(stop(newSessionState(ctx.now), "a1", { agent_transcript_path: undefined }))).toHaveLength(truth(agentFile("a1")).count);
  });

  it("a session already running when the tracker was upgraded: an earlier subagent is counted when it stops again", () => {
    // State written by the old hook: no cursors, the agent already stopped once with nothing recorded.
    const old = newSessionState(ctx.now) as ClaudeSessionState;
    old.seen = ["msg_main"];
    expect(requests(stop(JSON.parse(JSON.stringify(old)), "a1"))).toHaveLength(truth(agentFile("a1")).count);
  });
});

describe("odd input", () => {
  it("a missing file, a missing path and an unknown version degrade quietly", () => {
    expect(readSubagentRequests(join(dir, "none.jsonl"), "a1").requests).toEqual([]);
    expect(readSubagentRequests(undefined, "a1").requests).toEqual([]);
    expect(subagentTranscriptPath("not-a-transcript", "a1")).toBeNull();
    expect(subagentTranscriptPath(undefined, "a1")).toBeNull();
    const { file } = session(rec("msg_1", 5, { version: "3.0.0" }));
    expect(readSubagentRequests(file, "a1").requests).toMatchObject([{ id: "msg_1", usage: { input: null, output: null } }]);
  });

  it("the /compact summariser is still not an agent, and its transcript is not read", () => {
    expect(hook(newSessionState(ctx.now), "SubagentStop", { agent_id: "a1", agent_transcript_path: agentFile("a1") })).toEqual([]);
  });
});

describe("through the hook, with consent", () => {
  let home: string;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.AHOOD_TRACKER_HOME;
    home = tempTrackerHome();
    process.env.AHOOD_TRACKER_HOME = home;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
    rmSync(dirname(home), { recursive: true, force: true });
  });

  it("a content hash left in the state by an unreleased build is gone after the next hook, whatever it is about", async () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    enableProject(repo);
    const hookInput = JSON.stringify({ session_id: "s1", cwd: repo, prompt_id: "p1", hook_event_name: "UserPromptSubmit" });
    await handleClaudeHook(hookInput);
    const file = join(home, "hooks", "state", "s1.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf-8")), agentFiles: { a1: { at: 5, last: "msg_1", mark: "0123456789abcdef" } } }));
    await handleClaudeHook(hookInput);
    expect(JSON.parse(readFileSync(file, "utf-8")).agentFiles).toEqual({ a1: { at: 5, last: "msg_1" } });
  });

  it("a large subagent transcript (20 MB, 300 requests) is queued once and well inside the hook's 5 s", async () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const { consent } = enableProject(repo);
    const filler = `${JSON.stringify({ type: "user", isSidechain: true, message: { content: "x".repeat(68000) } })}\n`;
    const { main, file } = session(Array.from({ length: 300 }, (_, i) => rec(`msg_${i}`, 1) + filler).join(""));
    const input = JSON.stringify({ session_id: "s1", cwd: repo, transcript_path: main, agent_transcript_path: file, agent_id: "a1", agent_type: "Explore", hook_event_name: "SubagentStop" });
    const start = performance.now();
    expect(await handleClaudeHook(input)).toBe("recorded");
    expect(performance.now() - start).toBeLessThan(2500);
    expect(await handleClaudeHook(input)).toBe("recorded");
    expect(requests(readEvents(consent.project_id).events as unknown as Raw[])).toHaveLength(300);
  });
});
