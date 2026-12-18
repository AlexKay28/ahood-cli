import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { CLAUDE_TOOL_KINDS, claudeToolKind, OPENCODE_TOOL_KINDS, opencodeToolKind, TOOL_KINDS } from "../../src/tracker/tool-kinds.js";
import { mapClaudeHook, newSessionState } from "../../src/tracker/adapters/claude-map.js";
import { createOpencodeMapper, type RawOpencodeEvent } from "../../src/tracker/adapters/opencode-map.js";
import { admitEvent } from "../../src/tracker/redact.js";
import { createCapture } from "../../packages/opencode-plugin/src/capture.js";
import type { OpencodeEvent } from "../../packages/opencode-plugin/src/opencode-api.js";
import { enableProject } from "../../src/tracker/consent.js";
import { readEvents } from "../../src/tracker/queue.js";
import { tempTrackerHome } from "./helpers.js";

// ahood#2178: every tool call is a tool.* event carrying one kind from a closed set, and nothing else about the call.

const SECRET = Buffer.alloc(32, 7);
const T0 = new Date("2026-12-18T12:00:00Z");

describe("tool kind tables", () => {
  const claude: Array<[string, string]> = [
    ["Bash", "shell"], ["Edit", "edit"], ["Write", "edit"], ["MultiEdit", "edit"], ["NotebookEdit", "edit"],
    ["mcp__ahood__search_skills", "mcp"], ["Read", "read"], ["Grep", "search"], ["Glob", "search"], ["LS", "search"],
    ["WebFetch", "web"], ["WebSearch", "web"], ["Task", "agent"], ["Agent", "agent"],
    ["TodoWrite", "other"], ["SomethingNew", "other"], ["", "other"],
  ];
  it.each(claude)("Claude %s -> %s", (name, kind) => expect(claudeToolKind(name)).toBe(kind));

  const opencode: Array<[string, string]> = [
    ["shell", "shell"], ["bash", "shell"], ["edit", "edit"], ["write", "edit"], ["patch", "edit"], ["apply_patch", "edit"],
    ["read", "read"], ["grep", "search"], ["glob", "search"], ["list", "search"], ["webfetch", "web"], ["websearch", "web"],
    ["task", "agent"], ["subagent", "agent"], ["mcp__srv__tool", "mcp"], ["Read", "read"], ["todowrite", "other"], ["unheardof", "other"],
  ];
  it.each(opencode)("OpenCode %s -> %s", (name, kind) => expect(opencodeToolKind(name)).toBe(kind));

  it("every table value is in the closed vocabulary", () => {
    for (const k of [...CLAUDE_TOOL_KINDS.values(), ...OPENCODE_TOOL_KINDS.values()]) expect(TOOL_KINDS).toContain(k);
  });
});

describe("Claude Code emits a tool event for every tool", () => {
  const ctx = { now: T0, projectId: "prj_test", secret: SECRET, readRequests: () => [] };
  const run = (tool_name: string, tool_input: Record<string, unknown>) => {
    const state = newSessionState(T0);
    const base = { session_id: "s1", tool_use_id: "toolu_1", tool_name, tool_input };
    return [
      ...mapClaudeHook({ ...base, hook_event_name: "PreToolUse" }, state, ctx),
      ...mapClaudeHook({ ...base, hook_event_name: "PostToolUse", duration_ms: 12 }, state, ctx),
    ];
  };

  it.each([
    ["Read", { file_path: "/home/secret/SENTINEL_PATH.ts" }, "read"],
    ["Grep", { pattern: "SENTINEL_PATTERN", path: "/home/secret" }, "search"],
    ["WebFetch", { url: "https://SENTINEL.example/x", prompt: "SENTINEL_PROMPT" }, "web"],
    ["Task", { description: "SENTINEL_TASK", prompt: "SENTINEL_PROMPT" }, "agent"],
    ["TodoWrite", { todos: [{ content: "SENTINEL_TODO" }] }, "other"],
  ])("%s becomes started+completed of kind %s, with nothing about the call", (name, input, kind) => {
    const events = run(name, input);
    expect(events.map((e) => e.event)).toEqual(["tool.started", "tool.completed"]);
    for (const e of events) {
      expect(e.tool).toMatchObject({ kind, category: "other", tool_ref: "toolu_1" });
      expect(admitEvent(e as never).ok).toBe(true);
    }
    const text = JSON.stringify(events);
    for (const raw of [name === "TodoWrite" ? "TodoWrite" : name, "SENTINEL", "/home/secret", "file_path", "pattern"]) {
      if (raw === "Task" || raw === "Read" || raw === "Grep" || raw === "WebFetch") expect(text).not.toContain(`"${raw}"`);
      else expect(text).not.toContain(raw);
    }
  });

  it("a failed Read is tool.failed of kind read", () => {
    const state = newSessionState(T0);
    const base = { session_id: "s1", tool_use_id: "toolu_2", tool_name: "Read", tool_input: { file_path: "/x" } };
    mapClaudeHook({ ...base, hook_event_name: "PreToolUse" }, state, ctx);
    const [e] = mapClaudeHook({ ...base, hook_event_name: "PostToolUseFailure", error: "SENTINEL_ERR" }, state, ctx);
    expect(e.event).toBe("tool.failed");
    expect(e.tool).toMatchObject({ kind: "read", failure_class: "tool_error" });
    expect(JSON.stringify(e)).not.toContain("SENTINEL_ERR");
  });
});

const oc = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): RawOpencodeEvent => ({ id: `evt_${type}_${Math.random()}`, type, created: T0.getTime(), location: { directory: "/work/repo" }, data: { sessionID: "ses_1", ...data }, ...extra });

describe("OpenCode emits a tool event for every tool", () => {
  function callTool(name: string, input: Record<string, unknown>) {
    const mapper = createOpencodeMapper({ projectId: "prj_test", secret: SECRET });
    return [
      oc("session.created", {}),
      oc("session.tool.input.started", { id: "call_1", name }),
      oc("session.tool.called", { id: "call_1", input }),
      oc("session.tool.success", { id: "call_1", metadata: {} }),
    ].flatMap((r) => mapper.map(r));
  }

  it.each([
    ["read", { filePath: "/home/secret/SENTINEL_PATH.ts" }, "read"],
    ["grep", { pattern: "SENTINEL_PATTERN" }, "search"],
    ["glob", { pattern: "**/SENTINEL*" }, "search"],
    ["webfetch", { url: "https://SENTINEL.example" }, "web"],
    ["task", { prompt: "SENTINEL_PROMPT" }, "agent"],
    ["brandnew", { x: "SENTINEL" }, "other"],
  ])("%s becomes started+completed of kind %s, with nothing about the call", (name, input, kind) => {
    const tools = callTool(name, input).filter((e) => e.event.startsWith("tool."));
    expect(tools.map((e) => e.event)).toEqual(["tool.started", "tool.completed"]);
    for (const e of tools) {
      expect(e.tool).toMatchObject({ kind, category: "other", tool_ref: "call_1" });
      expect(admitEvent(e).ok).toBe(true);
    }
    expect(JSON.stringify(tools)).not.toMatch(/SENTINEL|\/home\/secret|"(grep|glob|webfetch|brandnew)"/);
  });

  it("an edit tool is kind edit, never its own name", () => {
    const [started] = callTool("write", { filePath: "/p" }).filter((e) => e.event === "tool.started");
    expect(started.tool).toMatchObject({ kind: "edit", category: "file_change" });
  });
});

describe("the OpenCode plugin tracks a linked worktree outside the repository", () => {
  const saved = process.env.AHOOD_TRACKER_HOME;
  let base: string;
  beforeEach(() => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    base = realpathSync(mkdtempSync(join(tmpdir(), "ahood-oc-wt-")));
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  });

  it("records a session whose directory is a worktree elsewhere, and still drops an unrelated one", () => {
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@e.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: "pipe" });
    const repo = join(base, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a"), "a");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "i");
    const wt = join(base, "elsewhere");
    git(repo, "worktree", "add", "-q", wt, "-b", "w");
    const other = join(base, "other");
    mkdirSync(other);

    const { consent } = enableProject(repo);
    const cap = createCapture({ now: () => T0.getTime() });
    const at = (dir: string, sid: string) => [
      oc("session.created", { sessionID: sid }, { location: { directory: dir } }),
      oc("session.execution.started", { sessionID: sid }, { location: undefined }),
    ];
    for (const e of at(wt, "ses_wt")) cap.handle(e as unknown as OpencodeEvent);
    const queued = readEvents(consent.project_id).events;
    expect(queued.map((e) => e.event)).toEqual(["session.started", "turn.started"]);
    for (const e of at(other, "ses_other")) cap.handle(e as unknown as OpencodeEvent);
    expect(readEvents(consent.project_id).events).toHaveLength(2);
  });
});
