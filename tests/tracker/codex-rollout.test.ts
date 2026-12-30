import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCodexHook } from "../../src/tracker/adapters/codex-hook.js";
import { codexExitCodesOn, readCodexExit, TAIL_BYTES } from "../../src/tracker/adapters/codex-rollout.js";
import { codexShimPath, installCodexRuntime } from "../../src/tracker/adapters/codex-runtime.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import type { AgentActivityEvent, ToolInfo } from "../../src/tracker/agent-activity/schema.js";
import { enableProject } from "../../src/tracker/consent.js";
import { readEvents } from "../../src/tracker/queue.js";
import { setupHomeEnv } from "../helpers/harness-env.js";
import { admitted, FIXTURE_DIR, loadRaw } from "./codex-helpers.js";
import { allFiles, tempTrackerHome } from "./helpers.js";

// ahood-cli#320: a shell command's exit code from Codex's own rollout record, joined by tool_use_id. The fixture has the
// record shape measured in ahood docs/research/codex-exit-codes-2151.md, with synthetic ids and no real content.

const ROLLOUT = readFileSync(join(FIXTURE_DIR, "t3-rollout.jsonl"), "utf-8");
const NAME = "rollout-2026-12-15T12-00-00-00000000-0000-4000-8000-000000000003.jsonl";

type Item = Record<string, unknown>;
/** One rollout line for a finished command, with overrides of the item and of its envelope. */
const record = (item: Item = {}, payload: Item = {}) =>
  `${JSON.stringify({ timestamp: "2026-12-15T12:00:02.000Z", type: "event_msg", payload: { type: "item_completed", thread_id: "t", turn_id: "turn-1", item: { type: "CommandExecution", id: "exec-1", command: ["x"], status: "failed", aggregated_output: "", exit_code: 1, ...item }, ...payload } })}\n`;

let env: ReturnType<typeof setupHomeEnv>;
let repo: string;
let sessions: string;
let rollout: string;
const saved = { tracker: process.env.AHOOD_TRACKER_HOME, flag: process.env.AHOOD_CODEX_EXIT_CODES };

beforeEach(() => {
  env = setupHomeEnv();
  process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
  delete process.env.AHOOD_CODEX_EXIT_CODES;
  sessions = join(env.home, ".codex", "sessions", "2026", "12", "15");
  mkdirSync(sessions, { recursive: true });
  rollout = join(sessions, NAME);
  repo = realpathSync(mkdtempSync(join(tmpdir(), "ahood-rollout-repo-")));
  mkdirSync(join(repo, ".git"));
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  env.restore();
  for (const [key, value] of [["AHOOD_TRACKER_HOME", saved.tracker], ["AHOOD_CODEX_EXIT_CODES", saved.flag]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("readCodexExit: one number or null", () => {
  const turn = "turn-1";
  const read = (text: string, id: unknown = "exec-1", inTurn: unknown = turn) => {
    writeFileSync(rollout, text);
    return readCodexExit(rollout, id, inTurn, 0);
  };

  it("finds the code of exactly the command that was asked for", async () => {
    expect(await read(ROLLOUT, "exec-t3-1", "t3-turn-1")).toBe(1);
    expect(await read(ROLLOUT, "exec-t3-5", "t3-turn-1")).toBe(0);
    expect(await read(ROLLOUT, "exec-t3-4", "t3-turn-1")).toBeNull();
    expect(await read(ROLLOUT, "exec-t3", "t3-turn-1")).toBeNull();
  });

  it("says nothing about a record of another shape", async () => {
    for (const item of [
      { exit_code: null },
      { exit_code: "1" },
      { exit_code: 1.5 },
      { exit_code: -1 }, // Codex's own "it never ran"
      { exit_code: 256 },
      { status: "declined" },
      { status: "in_progress" },
      { status: "completed" }, // contradicts exit_code 1
      { status: "failed", exit_code: 0 },
      { status: undefined },
      { type: "FileChange" },
    ])
      expect(await read(record(item)), JSON.stringify(item)).toBeNull();
    expect(await read(record({}, { type: "item_started" }))).toBeNull();
    expect(await read(record().replace("event_msg", "response_item"))).toBeNull();
    expect(await read(record())).toBe(1);
  });

  it("says nothing when two records of one id disagree, or one of them cannot be used", async () => {
    expect(await read(record() + record({ exit_code: 2 }))).toBeNull();
    expect(await read(record() + record({ exit_code: null }))).toBeNull();
    expect(await read(record() + record())).toBe(1);
  });

  it("takes a record of the hook's own turn only: an id that was used before never gives the old code", async () => {
    const old = record({}, { turn_id: "turn-0" });
    expect(await read(old)).toBeNull();
    expect(await read(old + record({ status: "completed", exit_code: 0 }))).toBe(0);
    expect(await read(record({}, { turn_id: undefined }))).toBeNull();
    writeFileSync(rollout, record());
    expect(await readCodexExit(rollout, "exec-1", undefined, 0)).toBeNull();
  });

  it("is not fooled by command output that looks like a record", async () => {
    const forged = record({ id: "exec-2", status: "completed", exit_code: 0 });
    expect(await read(record({ aggregated_output: forged }), "exec-2")).toBeNull();
    expect(await read(record({ aggregated_output: forged }))).toBe(1);
  });

  it("reads the end of the file only", async () => {
    const filler = `${JSON.stringify({ type: "response_item", payload: "x".repeat(1000) })}\n`.repeat(Math.ceil(TAIL_BYTES / 1000));
    expect(await read(record() + filler)).toBeNull();
    expect(await read(filler + record())).toBe(1);
  });

  it("waits briefly for a record that is being written, and no longer", async () => {
    const line = record();
    writeFileSync(rollout, line.slice(0, 80));
    setTimeout(() => appendFileSync(rollout, line.slice(80)), 60);
    expect(await readCodexExit(rollout, "exec-1", turn, 2000)).toBe(1);
    const started = Date.now();
    expect(await readCodexExit(rollout, "exec-9", turn, 100)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("opens nothing outside the Codex folder, through a link or directly, and nothing that is not a rollout", async () => {
    const outside = join(env.home, NAME);
    writeFileSync(outside, record());
    expect(await readCodexExit(outside, "exec-1", turn, 0)).toBeNull();
    symlinkSync(outside, rollout);
    expect(await readCodexExit(rollout, "exec-1", turn, 0)).toBeNull();
    const dir = join(env.home, "elsewhere");
    mkdirSync(dir);
    writeFileSync(join(dir, NAME), record());
    symlinkSync(dir, join(env.home, ".codex", "linked"));
    expect(await readCodexExit(join(env.home, ".codex", "linked", NAME), "exec-1", turn, 0)).toBeNull();
    writeFileSync(join(env.home, ".codex", "history.jsonl"), record());
    expect(await readCodexExit(join(env.home, ".codex", "history.jsonl"), "exec-1", turn, 0)).toBeNull();
    for (const bad of [null, undefined, 7, "", NAME, sessions]) expect(await readCodexExit(bad, "exec-1", turn, 0)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("a pipe in place of the file does not block it", async () => {
    expect(spawnSync("mkfifo", [rollout]).status).toBe(0);
    expect(await readCodexExit(rollout, "exec-1", turn, 0)).toBeNull();
  });

  it("without a usable id it says nothing", async () => {
    for (const id of [undefined, null, "", 'a"b', "x".repeat(200)]) expect(await read(record({ id }), id)).toBeNull();
  });
});

describe("the hook", () => {
  const toolOf = (e: AgentActivityEvent) => (e as unknown as { tool: ToolInfo }).tool;
  const provenanceOf = (e: AgentActivityEvent) => (e.provenance as Record<string, string>).exit_code;
  /** The T3 session (one check: fails three times, an edit, passes) through the hook; returns what was queued. */
  async function runT3(over: Record<string, unknown> = {}) {
    const { consent } = enableProject(repo);
    for (const [i, raw] of loadRaw("t3-failing-test").entries())
      await handleCodexHook(JSON.stringify({ ...raw, cwd: repo, transcript_path: rollout, ...over }), new Date(Date.UTC(2026, 11, 15, 12, 0, i)), 0);
    return readEvents(consent.project_id).events;
  }
  const shell = (events: AgentActivityEvent[]) => events.filter((e) => e.event.startsWith("tool.") && toolOf(e).kind === "shell");
  const expectUnreported = (events: AgentActivityEvent[]) => {
    expect(shell(events).length).toBeGreaterThanOrEqual(4);
    for (const e of shell(events)) expect([e.event, toolOf(e).exit_code, provenanceOf(e)]).toEqual(["tool.completed", null, "inferred:unreported"]);
  };

  it("records three failures and a pass, says where the code came from, and keeps nothing else of the file", async () => {
    writeFileSync(rollout, ROLLOUT);
    const events = admitted(await runT3());
    expect(shell(events).map((e) => [e.event, toolOf(e).exit_code, toolOf(e).failure_class, toolOf(e).attempt])).toEqual([
      ["tool.failed", 1, "exit_nonzero", 1],
      ["tool.failed", 1, "exit_nonzero", 2],
      ["tool.failed", 1, "exit_nonzero", 3],
      ["tool.completed", 0, null, 4],
    ]);
    for (const e of shell(events)) expect(provenanceOf(e)).toBe("observed:rollout");
    const attempts = project(events).graph.nodes.filter((n) => n.type === "attempt");
    expect(attempts.map((a) => a.state)).toEqual(["failed", "failed", "failed", "passed"]);
    for (const f of allFiles(process.env.AHOOD_TRACKER_HOME!)) for (const leak of ["CANARY", "rollout-2026", "/bin/bash", "node test"]) expect(f.text, f.path).not.toContain(leak);
  });

  it("without the record, without a transcript, or switched off, it records what it always did", async () => {
    expectUnreported(await runT3());
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    writeFileSync(rollout, ROLLOUT);
    expectUnreported(await runT3({ transcript_path: null }));
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    process.env.AHOOD_CODEX_EXIT_CODES = "off";
    expectUnreported(await runT3());
  });

  it("a check whose exit code its command hides stays not reported, whatever the record says", async () => {
    writeFileSync(rollout, ROLLOUT);
    expectUnreported(await runT3({ tool_name: "Bash", tool_input: { command: "npm test | tail -5" } }));
  });

  it("works in the installed copy, as the process Codex starts, and prints nothing", () => {
    const { consent } = enableProject(repo);
    installCodexRuntime();
    writeFileSync(rollout, ROLLOUT);
    const tool = loadRaw("t3-failing-test").find((r) => r.tool_use_id === "exec-t3-1")!;
    const input = JSON.stringify({ ...tool, cwd: repo, transcript_path: rollout });
    const run = spawnSync(process.execPath, [codexShimPath()], { input, env: process.env, encoding: "utf-8", timeout: 15_000 });
    expect([run.status, run.stdout, run.stderr]).toEqual([0, "", ""]);
    expect(shell(readEvents(consent.project_id).events).map((e) => [e.event, toolOf(e).exit_code])).toEqual([["tool.failed", 1]]);
  });

  it("is on unless it is switched off in words", () => {
    for (const v of [undefined, "", "1", "on"]) expect(codexExitCodesOn({ AHOOD_CODEX_EXIT_CODES: v })).toBe(true);
    for (const v of ["0", "off", "OFF", "false", "no"]) expect(codexExitCodesOn({ AHOOD_CODEX_EXIT_CODES: v })).toBe(false);
  });
});
