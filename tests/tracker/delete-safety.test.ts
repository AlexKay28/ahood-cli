import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { activity } from "../../src/commands/activity.js";
import { track } from "../../src/commands/track.js";
import { recordInstall } from "../../src/tracker/adapters/capture-state.js";
import { deleteConnection, writeConnection } from "../../src/tracker/connection.js";
import { consentFor, enableProject, readConsent } from "../../src/tracker/consent.js";
import { trackingChecks } from "../../src/tracker/doctor.js";
import { connectionFile, consentFile, inflightFile, isProjectId, queueDir, syncStateFile, trackerHome } from "../../src/tracker/paths.js";
import * as projectData from "../../src/tracker/project-data.js";
import { appendEvent, deleteQueue, pendingCount, readEvents } from "../../src/tracker/queue.js";
import { recordEvent } from "../../src/tracker/record.js";
import { tuning, uploadTick } from "../../src/tracker/uploader.js";
import { runWorker } from "../../src/tracker/worker.js";
import { fakeRunner, setupHomeEnv } from "../helpers/harness-env.js";
import { startFakeServer } from "./fake-server.js";
import { allFiles, makeEvent } from "./helpers.js";
import { newRepo, syncedProject, tev } from "./sync-helpers.js";

// A project id comes out of consent.json, a file anyone may edit, and names what is deleted. The tracker folder sits
// deep inside a folder of its own here, so that even a delete that escapes it stays in the sandbox.
describe("what a project id may delete", () => {
  const saved = { home: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd() };
  let homeEnv: ReturnType<typeof setupHomeEnv>;
  let runner: ReturnType<typeof fakeRunner>;
  let sandbox: string;
  let mine: string;
  let out: string[];

  beforeEach(() => {
    homeEnv = setupHomeEnv();
    runner = fakeRunner({});
    sandbox = mkdtempSync(join(tmpdir(), "ahood-delete-safety-"));
    process.env.AHOOD_TRACKER_HOME = join(sandbox, "a", "b", "c", "ahood", "tracker");
    mine = newRepo();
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

  const BAD = ["../../../victim", "../..", "..", ".", "", "/", "prj_", "prj_0123456789abcdef0123456", "prj_0123456789abcdef012345678", "prj_0123456789ABCDEF01234567", "prj_0123456789abcdef01234567/..", "prj_0123456789abcdef01234567\n", "../queue/prj_0123456789abcdef01234567", "constructor"];
  const put = (path: string, text = "keep") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const setId = (from: string, to: string) => writeFileSync(consentFile(), readFileSync(consentFile(), "utf-8").replaceAll(JSON.stringify(from), JSON.stringify(to)));

  it("every id the CLI makes is accepted, and nothing else", () => {
    for (let i = 0; i < 50; i++) expect(isProjectId(enableProject(`/work/${i}`).consent.project_id)).toBe(true);
    for (const id of [...BAD, undefined, null, 1, ["prj_0123456789abcdef01234567"]]) expect(isProjectId(id)).toBe(false);
  });

  it("no path is built from any other id, to read, to write or to delete", () => {
    for (const id of BAD)
      for (const use of [queueDir, connectionFile, syncStateFile, inflightFile, deleteQueue, deleteConnection, readEvents, projectData.deleteProjectData, (x: string) => appendEvent(x, makeEvent(x)), (x: string) => writeConnection({ version: 1, project_id: x, token: "t", api_url: "u", account: null, created_at: "" })])
        expect(() => use(id), `${use.name} ${JSON.stringify(id)}`).toThrow(/not a project id/);
    expect(existsSync(trackerHome())).toBe(false);
  });

  it.each(BAD)("disable with the id %j in consent.json says what is wrong and deletes nothing", async (bad) => {
    const good = enableProject(mine).consent.project_id;
    const theirs = enableProject(newRepo()).consent.project_id;
    appendEvent(theirs, makeEvent(theirs));
    put(join(trackerHome(), "..", "credentials.json"));
    put(join(trackerHome(), "..", "..", "victim", "file"));
    put(join(trackerHome(), "victim", "file"));
    put(join(trackerHome(), "connections", "x.json"));
    setId(good, bad);
    const before = allFiles(sandbox);
    for (const args of [["disable", "--delete-data"], ["disable"], ["pause"], ["resume"], ["enable", "--local", "--consent"], ["connect", "--consent"]]) await expect(track(args), args.join(" ")).rejects.toThrow(/consent\.json.*id.*not.*project id.*nothing was (changed|deleted)/is);
    expect(allFiles(sandbox)).toEqual(before);
    // The other project goes on, and a change to it does not drop the record that is wrong.
    process.chdir(readConsent().projects[0].root);
    await track(["pause"]);
    expect(consentFor(process.cwd())).toMatchObject({ project_id: theirs, paused: true });
    expect(JSON.parse(readFileSync(consentFile(), "utf-8")).projects).toHaveLength(2);
    expect(trackingChecks()[0]).toMatchObject({ status: "warn", detail: expect.stringMatching(/not a project id/) });
    process.chdir(mine);
    await track(["status", "--json"]);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ enabled: false, consent_file_unreadable: true });
  });

  describe("a consent file that cannot be used is never read as \"not enabled\"", () => {
    const VERBS = [["disable", "--delete-data"], ["disable"], ["pause"], ["resume"], ["enable", "--local", "--consent"], ["enable", "--local", "--consent", "--json"], ["connect", "--consent"]];

    it.each(["[]", "{ not json", "", "null", '{"projects":{}}'])("%j: every command fails, says where things are, and changes nothing", async (text) => {
      const { project_id: id } = enableProject(mine).consent;
      appendEvent(id, makeEvent(id));
      writeFileSync(consentFile(), text);
      const before = allFiles(sandbox);
      for (const args of VERBS) {
        const failed = expect(track(args), args.join(" ")).rejects;
        await failed.toThrow(/cannot be read.*nothing was changed or deleted.*queue/is);
        await expect(track(args)).rejects.toThrow(consentFile());
        await expect(track(args)).rejects.toThrow(join(trackerHome(), "queue"));
      }
      for (const args of [[], ["show", "evt_1"], ["--json"]]) await expect(activity(args), `activity ${args}`).rejects.toThrow(/cannot be read/);
      expect(allFiles(sandbox)).toEqual(before);
      out = [];
      await track(["status"]);
      expect(out.join("\n")).toMatch(/cannot be read/);
      expect(out.join("\n")).not.toMatch(/none for this project|turns local tracking on|0 event/);
      out = [];
      await track(["preview"]);
      expect(out.join("\n")).toMatch(/cannot be read/);
    });

    it("a record of a form this version does not know is neither ignored nor dropped by the next change", async () => {
      const { project_id: id } = enableProject(mine).consent;
      const theirs = enableProject(newRepo()).consent;
      const file = JSON.parse(readFileSync(consentFile(), "utf-8"));
      const strange = { ...file.projects[0], mode: "later" };
      writeFileSync(consentFile(), JSON.stringify({ ...file, projects: [strange, file.projects[1], null] }));
      for (const args of VERBS) await expect(track(args), args.join(" ")).rejects.toThrow(/record of this project.*does not know.*nothing was changed or deleted/is);
      process.chdir(theirs.root);
      await track(["pause"]);
      expect(JSON.parse(readFileSync(consentFile(), "utf-8")).projects).toEqual([expect.objectContaining({ paused: true }), strange, null]);
      expect(strange.project_id).toBe(id);
    });

    it("no file at all still means that tracking was never enabled", async () => {
      await track(["disable", "--delete-data"]);
      expect(out.at(-1)).toMatch(/Tracking was not enabled for this project; nothing to remove/);
      await expect(track(["pause"])).rejects.toThrow(/not enabled for this project/);
      expect(existsSync(trackerHome())).toBe(false);
    });
  });

  it.each([true, false])("pause where another folder has the same id keeps what waits, for the worker too (paused record first: %s)", async (first) => {
    const server = await startFakeServer();
    try {
      const { projectId: id } = syncedProject(mine, server);
      const other = newRepo();
      const file = JSON.parse(readFileSync(consentFile(), "utf-8"));
      const records = [file.projects[0], { ...file.projects[0], root: other }];
      writeFileSync(consentFile(), JSON.stringify({ ...file, projects: first ? records : records.reverse() }));
      const at = Date.now();
      for (let i = 0; i < 2; i++) appendEvent(id, tev(id, "tool.failed", at), new Date(at));
      await track(["pause"]);
      expect(out.at(-1)).toMatch(/Tracking paused.*another folder.*same project id.*2 recorded event\(s\).*kept/is);
      await track(["pause", "--json"]);
      expect(JSON.parse(out.at(-1)!)).toMatchObject({ paused: true, unsent_dropped: 0, unsent_kept: 2, shared_id: true });
      expect(consentFor(mine)?.paused).toBe(true);
      expect(consentFor(other)?.paused).toBe(false);
      expect(pendingCount(id)).toBe(2);
      expect((await uploadTick(id, { now: () => new Date(at + 1000), tuning: tuning({}) })).status).toBe("sent");
      expect(server.allStored()).toHaveLength(2);
      // Both paused: now nothing that waits may be sent.
      appendEvent(id, tev(id, "tool.failed", at), new Date(at));
      process.chdir(other);
      await track(["pause", "--json"]);
      expect((await uploadTick(id, { now: () => new Date(at + 2000), tuning: tuning({}) })).status).toBe("paused");
      expect(pendingCount(id)).toBe(0);
      expect(server.allStored()).toHaveLength(2);
    } finally {
      await server.stop();
    }
  });

  it("a queue folder that is a link to somewhere else is not followed or removed", () => {
    const { project_id: id } = enableProject(mine).consent;
    put(join(sandbox, "elsewhere", "file"));
    mkdirSync(join(trackerHome(), "queue"));
    symlinkSync(join(sandbox, "elsewhere"), queueDir(id));
    expect(() => deleteQueue(id)).toThrow(/outside/);
    expect(readdirSync(join(sandbox, "elsewhere"))).toEqual(["file"]);
  });

  it.each([[["disable", "--delete-data"]], [["disable"]]])("%j where another record has the same id turns off this folder only and deletes nothing of the id", async (args) => {
    const server = await startFakeServer();
    try {
      const { projectId: id } = syncedProject(mine, server);
      const other = newRepo();
      const file = JSON.parse(readFileSync(consentFile(), "utf-8"));
      writeFileSync(consentFile(), JSON.stringify({ ...file, projects: [...file.projects, { ...file.projects[0], root: other }] }));
      appendEvent(id, makeEvent(id));
      put(inflightFile(id), "{}");
      put(join(trackerHome(), "hooks", "state", "s1.json"), JSON.stringify({ projects: [id] }));
      recordInstall({ harness: "opencode", project_id: id, config_path: "x", added_by_tracker: true, installed_at: "t" });
      recordInstall({ harness: "codex", project_id: id, config_path: "x", added_by_tracker: true, installed_at: "t" });
      recordInstall({ harness: "claude-code", project_id: id, config_path: "x", added_by_tracker: true, installed_at: "t" });
      const kept = () => allFiles(trackerHome()).filter((f) => f.path !== consentFile());
      const before = kept();
      const theirs = consentFor(other);
      await track(args);
      expect(out.join("\n")).toMatch(/another folder.*same project id.*nothing.*deleted/is);
      expect(consentFor(mine)).toBeNull();
      expect(consentFor(other)).toEqual(theirs);
      expect(kept()).toEqual(before);
      // The last one that has the id takes its data along.
      process.chdir(other);
      await track(["disable", "--delete-data", "--json"]);
      expect(JSON.parse(out.at(-1)!)).toMatchObject({ data_deleted: true, credential_deleted: true });
      expect(existsSync(queueDir(id))).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it("a deletion that was left unfinished under an id another record has is not finished, by anyone", async () => {
    const { project_id: id } = enableProject(mine).consent;
    const other = newRepo();
    const file = JSON.parse(readFileSync(consentFile(), "utf-8"));
    writeFileSync(consentFile(), JSON.stringify({ ...file, projects: [{ ...file.projects[0], enabled: false, deleting: true }, { ...file.projects[0], root: other }] }));
    recordEvent(other, makeEvent(id, { event_id: "evt_theirs" }));
    expect(readEvents(id).events).toHaveLength(1);
    await track(["enable", "--local", "--consent"]);
    expect(readEvents(id).events).toHaveLength(1);
    expect(consentFor(mine)?.project_id).not.toBe(id);
  });

  describe("a delete that fails", () => {
    it("is reported, tracking is off all the same, and the next run finishes the job", async () => {
      const { project_id: id } = enableProject(mine).consent;
      appendEvent(id, makeEvent(id));
      put(join(trackerHome(), "hooks", "state", "s1.json"), JSON.stringify({ projects: [id] }));
      chmodSync(queueDir(id), 0o500);
      await expect(track(["disable", "--delete-data"])).rejects.toThrow(/Tracking is off.*could not be deleted.*queue.*again/s);
      expect(consentFor(mine)).toMatchObject({ project_id: id, enabled: false });
      expect(existsSync(join(trackerHome(), "hooks", "state", "s1.json"))).toBe(false); // one failure does not stop the rest
      chmodSync(queueDir(id), 0o700);
      await track(["disable", "--delete-data", "--json"]);
      expect(JSON.parse(out.at(-1)!)).toMatchObject({ disabled: true, data_deleted: true });
      expect(existsSync(queueDir(id))).toBe(false);
      expect(consentFor(mine)).toBeNull();
    });

    it("of session state is a failure too", async () => {
      const { project_id: id } = enableProject(mine).consent;
      const dir = join(trackerHome(), "hooks", "codex-state");
      put(join(dir, "s1.json"), JSON.stringify({ projects: [id] }));
      chmodSync(dir, 0o500);
      await expect(track(["disable", "--delete-data"])).rejects.toThrow(/could not be deleted.*s1\.json/s);
      chmodSync(dir, 0o700);
      appendEvent(id, makeEvent(id));
      await track(["disable"]); // plain disable finishes it as well
      expect(out.at(-1)).toMatch(/Everything recorded for it on this machine was deleted/);
      expect(out.join()).not.toMatch(/were kept/);
      expect(existsSync(queueDir(id))).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
      expect(consentFor(mine)).toBeNull();
    });

    it("does not come back with a new consent: enabling finishes the deletion and starts under a new id", async () => {
      const { project_id: id } = enableProject(mine).consent;
      appendEvent(id, makeEvent(id));
      chmodSync(queueDir(id), 0o500);
      await expect(track(["disable", "--delete-data"])).rejects.toThrow();
      await expect(track(["enable", "--local", "--consent"])).rejects.toThrow(/could not be deleted/);
      expect(consentFor(mine)?.enabled).toBe(false);
      chmodSync(queueDir(id), 0o700);
      await track(["enable", "--local", "--consent"]);
      expect(consentFor(mine)?.project_id).not.toBe(id);
      expect(existsSync(queueDir(id))).toBe(false);
    });

    it("in the worker does not stop it for the other projects", async () => {
      const server = await startFakeServer();
      try {
        const a = syncedProject(mine, server);
        const b = syncedProject(newRepo(), server);
        const at = Date.now();
        for (const { projectId } of [a, b]) appendEvent(projectId, tev(projectId, "tool.failed", at), new Date(at));
        const stop = new AbortController();
        const slow: typeof fetch = async (...args) => {
          const res = await fetch(...args);
          if (consentFor(mine)?.enabled) {
            // Deleted while its upload is on its way, and its folder cannot be emptied.
            const file = JSON.parse(readFileSync(consentFile(), "utf-8"));
            writeFileSync(consentFile(), JSON.stringify({ ...file, projects: file.projects.filter((p: { root: string }) => p.root !== mine) }));
            mkdirSync(join(queueDir(a.projectId), "stuck"));
            put(join(queueDir(a.projectId), "stuck", "file"));
            chmodSync(join(queueDir(a.projectId), "stuck"), 0o500);
          }
          return res;
        };
        const until = setInterval(() => server.allStored().length === 2 && stop.abort(), 5);
        expect(await runWorker({ fetch: slow, signal: stop.signal, tuning: { ...tuning({}), pollMs: 5 } })).toBe("stopped");
        clearInterval(until);
        expect(server.allStored()).toHaveLength(2);
        chmodSync(join(queueDir(a.projectId), "stuck"), 0o700);
      } finally {
        await server.stop();
      }
    });
  });
});
