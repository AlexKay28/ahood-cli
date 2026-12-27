import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCapture } from "../../packages/opencode-plugin/src/capture.js";
import { track } from "../../src/commands/track.js";
import { handleClaudeHook } from "../../src/tracker/adapters/claude-hook.js";
import { handleCodexHook } from "../../src/tracker/adapters/codex-hook.js";
import { consentFor, disableProject, enableProject } from "../../src/tracker/consent.js";
import { consentFile, queueDir, trackerHome } from "../../src/tracker/paths.js";
import { deleteProjectData } from "../../src/tracker/project-data.js";
import { appendEvent } from "../../src/tracker/queue.js";
import { recordEvent } from "../../src/tracker/record.js";
import { noteSkippedRoot } from "../../src/tracker/skipped.js";
import { tuning } from "../../src/tracker/uploader.js";
import { runWorker } from "../../src/tracker/worker.js";
import { fakeRunner, setupHomeEnv } from "../helpers/harness-env.js";
import { startFakeServer } from "./fake-server.js";
import { allFiles, makeEvent, tempTrackerHome } from "./helpers.js";
import { newRepo, syncedProject, tev } from "./sync-helpers.js";

// `track disable --delete-data` deletes everything this machine keeps for one project, and nothing of another's.
describe("track disable --delete-data", () => {
  const saved = { home: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd() };
  let homeEnv: ReturnType<typeof setupHomeEnv>;
  let runner: ReturnType<typeof fakeRunner>;
  let mine: string;
  let other: string;
  let out: string[];

  beforeEach(() => {
    homeEnv = setupHomeEnv();
    runner = fakeRunner({});
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    [mine, other] = [newRepo(), newRepo()];
    process.chdir(mine);
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    runner.restore();
    homeEnv.restore();
    process.chdir(saved.cwd);
    if (saved.home === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved.home;
  });

  const CLAUDE = () => join(trackerHome(), "hooks", "state");
  const CODEX = () => join(trackerHome(), "hooks", "codex-state");
  const claude = (cwd: string, session: string) => handleClaudeHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt_id: "p1", cwd }));
  const codex = (cwd: string, session: string) => handleCodexHook(JSON.stringify({ hook_event_name: "PostToolUse", session_id: session, turn_id: "t1", tool_name: "Bash", tool_use_id: "u1", tool_input: { command: "npm test" }, cwd }));
  const wipe = () => track(["disable", "--delete-data", "--json"]);
  /** Every file or folder whose path or text names one of `needles`. */
  const naming = (...needles: string[]) => allFiles(trackerHome()).filter((f) => needles.some((n) => f.path.includes(n) || f.text.includes(n))).map((f) => f.path);

  it("leaves no file that names the project, its folder or its sessions, and every file of another project unchanged", async () => {
    const id = enableProject(mine).consent.project_id;
    const theirs = enableProject(other).consent.project_id;
    await claude(mine, "ses_mine_claude");
    await codex(mine, "ses_mine_codex");
    await claude(other, "ses_their_claude");
    await codex(other, "ses_their_codex");
    noteSkippedRoot(mine);
    noteSkippedRoot(other);
    expect(naming(id, mine, "ses_mine").length).toBeGreaterThan(4);
    const theirsBefore = allFiles(trackerHome()).filter((f) => f.path.includes(theirs) || f.path.includes("ses_their"));
    expect(theirsBefore.length).toBeGreaterThan(2);
    await wipe();
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ disabled: true, data_deleted: true });
    expect(naming(id, mine, "ses_mine")).toEqual([]);
    expect(existsSync(queueDir(id))).toBe(false);
    expect(allFiles(trackerHome()).filter((f) => f.path.includes(theirs) || f.path.includes("ses_their"))).toEqual(theirsBefore);
    expect(readFileSync(join(trackerHome(), "skipped.json"), "utf-8")).toContain(other);
  });

  it("a session that also ran in another project keeps its state for that one", async () => {
    const id = enableProject(mine).consent.project_id;
    enableProject(other);
    await claude(mine, "ses_both");
    await claude(other, "ses_both");
    await wipe();
    expect(readdirSync(CLAUDE())).toEqual(["ses_both.json"]);
    expect(naming(id)).toEqual([]);
  });

  it("session state of an earlier version, which names no project, is found through the queued events", async () => {
    enableProject(mine);
    enableProject(other);
    for (const [cwd, s] of [[mine, "ses_old_mine"], [other, "ses_old_theirs"]] as const) {
      await claude(cwd, s);
      const file = join(CLAUDE(), `${s}.json`);
      const { projects, ...old } = JSON.parse(readFileSync(file, "utf-8"));
      expect(projects).toHaveLength(1);
      writeFileSync(file, JSON.stringify(old));
    }
    writeFileSync(join(CLAUDE(), "ses_unknown.json"), "{}");
    await wipe();
    expect(readdirSync(CLAUDE()).sort()).toEqual(["ses_old_theirs.json", "ses_unknown.json"]);
    // With no project left there is nobody else it could belong to.
    process.chdir(other);
    await wipe();
    expect(readdirSync(CLAUDE())).toEqual([]);
  });

  it("works on a project that was disabled before with its data kept, and plain disable keeps the data", async () => {
    const id = enableProject(mine).consent.project_id;
    await claude(mine, "ses_mine");
    await track(["disable"]);
    expect(naming("ses_mine").length).toBeGreaterThan(1);
    await wipe();
    expect(naming(id, mine, "ses_mine")).toEqual([]);
  });

  it("plain disable with nothing queued leaves no state that could never be reached again", async () => {
    const id = enableProject(mine).consent.project_id;
    mkdirSync(queueDir(id), { recursive: true });
    writeFileSync(join(queueDir(id), "sync.json"), "{}");
    await track(["disable"]);
    expect(consentFor(mine)).toBeNull();
    expect(naming(id)).toEqual([]);
  });

  describe("something running at that moment does not write it back", () => {
    /** The project is deleted, as `disable --delete-data` does it. */
    const goneAfter = (id: string) => {
      disableProject(mine, false);
      deleteProjectData(id);
    };

    it("a Claude Code hook and a Codex hook that had already read consent", async () => {
      for (const [run, dir] of [[claude, CLAUDE], [codex, CODEX]] as const) {
        const id = enableProject(mine).consent.project_id;
        const hook = run(mine, "ses_late"); // consent is read; the modules it needs are still loading
        goneAfter(id);
        await hook;
        expect(naming(id, "ses_late")).toEqual([]);
        expect(existsSync(queueDir(id))).toBe(false);
        expect(existsSync(dir()) ? readdirSync(dir()) : []).toEqual([]);
      }
    });

    it("the opencode plugin, which trusts a consent reading for a moment", () => {
      const id = enableProject(mine).consent.project_id;
      const capture = createCapture({ now: () => 1_765_800_000_000 }); // its clock stands still: the reading never expires
      const event = (n: number) => ({ id: `evt_${n}`, type: "session.created", created: 1_765_800_000_000 + n, location: { directory: mine }, data: { sessionID: `ses_${n}`, location: { directory: mine } } });
      capture.handle(event(1) as never);
      expect(existsSync(queueDir(id))).toBe(true);
      goneAfter(id);
      capture.handle(event(2) as never);
      capture.markGap();
      expect(existsSync(queueDir(id))).toBe(false);
    });

    it("the worker, whose upload was on its way", async () => {
      const server = await startFakeServer();
      try {
        const { projectId } = syncedProject(mine, server);
        const at = Date.now();
        appendEvent(projectId, tev(projectId, "tool.failed", at), new Date(at));
        let sent = false;
        const slow: typeof fetch = async (...args) => {
          const res = await fetch(...args);
          sent = true;
          goneAfter(projectId);
          return res;
        };
        expect(await runWorker({ fetch: slow, tuning: { ...tuning({}), pollMs: 5 } })).toBe("no_projects");
        expect(sent).toBe(true);
        expect(naming(projectId)).toEqual([]);
        expect(existsSync(queueDir(projectId))).toBe(false);
      } finally {
        await server.stop();
      }
    });

    it("but a consent file that cannot be read, or a record this version does not understand, deletes nothing", async () => {
      const id = enableProject(mine).consent.project_id;
      const text = readFileSync(consentFile(), "utf-8");
      for (const broken of ["{ not json", text.replace('"mode": "local"', '"mode": "later"')]) {
        recordEvent(mine, makeEvent(id));
        const hook = claude(mine, "ses_1");
        writeFileSync(consentFile(), broken);
        await hook;
        expect(readdirSync(queueDir(id)).some((f) => f.startsWith("seg-"))).toBe(true);
        writeFileSync(consentFile(), text);
      }
    });
  });

  it("the folder may hold unrelated files", async () => {
    enableProject(mine);
    await claude(mine, "ses_mine");
    mkdirSync(join(CLAUDE(), "folder.json"));
    writeFileSync(join(CLAUDE(), "notes.txt"), "x");
    await wipe();
    expect(readdirSync(CLAUDE()).sort()).toEqual(["folder.json", "notes.txt"]);
  });
});
