import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The consent prompt needs a terminal; tests pick the answer.
const ui = vi.hoisted(() => ({ interactive: false, answer: true }));
vi.mock("../../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/confirm.js")>()),
  isInteractive: () => ui.interactive,
  confirm: vi.fn(async () => ui.answer),
}));

import { track } from "../../src/commands/track.js";
import { activity } from "../../src/commands/activity.js";
import { UsageError } from "../../src/usage-error.js";
import { NotInstalledError } from "../../src/not-installed-error.js";
import { consentFor, readConsent } from "../../src/tracker/consent.js";
import { trackingChecks } from "../../src/tracker/doctor.js";
import { appendEvent, readEvents } from "../../src/tracker/queue.js";
import { queueDir, trackerHome } from "../../src/tracker/paths.js";
import { fieldPaths, recordEvent, sampleToolEvent } from "../../src/tracker/record.js";
import { allFiles, makeEvent, tempTrackerHome } from "./helpers.js";
import { fakeRunner, setupHomeEnv } from "../helpers/harness-env.js";

describe("ahood track / ahood activity", () => {
  const saved = { home: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd() };
  // `enable` sets up capture in the coding agents it finds: a temp HOME and a PATH with none keep these tests off the real configs.
  let homeEnv: ReturnType<typeof setupHomeEnv>;
  let runner: ReturnType<typeof fakeRunner>;
  let repo: string;
  let out: string[];
  let err: string[];

  function newRepo(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ahood-track-repo-")));
    mkdirSync(join(dir, ".git"));
    return dir;
  }
  const json = () => JSON.parse(out[out.length - 1]);

  beforeEach(() => {
    homeEnv = setupHomeEnv();
    runner = fakeRunner({});
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    process.env.AHOOD_API_URL = "http://127.0.0.1:9"; // restored by homeEnv
    repo = newRepo();
    process.chdir(repo);
    ui.interactive = false;
    ui.answer = true;
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });
  afterEach(() => {
    runner.restore();
    homeEnv.restore();
    process.chdir(saved.cwd);
    if (saved.home === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved.home;
  });

  describe("status", () => {
    it("is off and reads without creating anything when tracking was never enabled", async () => {
      await track(["status", "--json"]);
      expect(json()).toMatchObject({ mode: "off", enabled: false, paused: false, consent: null, capabilities: [], project: { id: null, root: repo } });
      expect(json().queue).toEqual({ segments: 0, bytes: 0, events: 0, corrupt_lines: 0 });
      await track([]);
      expect(out.join("\n")).toContain("Tracking: off");
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("reports mode, project, consent, paused, queue size and dropped counts once enabled", async () => {
      await track(["enable", "--local", "--consent"]);
      const id = consentFor(repo)!.project_id;
      expect(recordEvent(repo, makeEvent(id, { event_id: "evt_1" })).status).toBe("queued");
      expect(recordEvent(repo, makeEvent(id, { prompt: "x" })).status).toBe("dropped");
      out.length = 0;
      await track(["status", "--json"]);
      expect(json()).toMatchObject({
        mode: "local",
        enabled: true,
        paused: false,
        project: { id, root: repo },
        consent: { version: 1, fields: { metadata: true, sanitized_names: false } },
        queue: { segments: 1, events: 1 },
        dropped: { invalid: 1, total: 1 },
        capabilities: [],
      });
    });
  });

  describe("enable", () => {
    it("needs --local", async () => {
      await expect(track(["enable", "--consent"])).rejects.toThrow(/Choose a mode: --local/);
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("refuses without --consent when there is no terminal, writing nothing", async () => {
      await expect(track(["enable", "--local"])).rejects.toThrow(/explicit consent.*--consent/s);
      await expect(track(["enable", "--local", "--json"])).rejects.toBeInstanceOf(UsageError);
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("a generic --yes or -y never enables tracking", async () => {
      for (const flag of ["--yes", "-y"]) {
        for (const extra of [[], ["--json"], ["--consent"]]) {
          await expect(track(["enable", "--local", flag, ...extra]), `${flag} ${extra}`).rejects.toThrow(/--yes does not enable tracking/);
        }
      }
      expect(existsSync(trackerHome())).toBe(false);
      expect(consentFor(repo)).toBeNull();
    });

    it("enables with --consent: consent file and device secret 0600, folder 0700, random opaque id", async () => {
      await track(["enable", "--local", "--consent", "--json"]);
      expect(err.join("\n")).toContain("never records prompts");
      const doc = json();
      expect(doc).toMatchObject({ enabled: true, already_enabled: false, mode: "local", paused: false, consent_version: 1 });
      expect(doc.project_id).toMatch(/^prj_[0-9a-f]{24}$/);
      expect(doc.project_id).not.toContain(repo);
      const home = trackerHome();
      expect(statSync(home).mode & 0o777).toBe(0o700);
      for (const f of ["consent.json", "device.key"]) expect(statSync(join(home, f)).mode & 0o777, f).toBe(0o600);
      const secret = readFileSync(join(home, "device.key"), "utf-8").trim();
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(join(home, "consent.json"), "utf-8")).not.toContain(secret);
      expect(consentFor(repo)).toMatchObject({ mode: "local", enabled: true, paused: false, fields: { metadata: true, sanitized_names: false } });
    });

    it("ids are random per project and not derived from the path", async () => {
      await track(["enable", "--local", "--consent"]);
      const a = consentFor(repo)!.project_id;
      await track(["disable", "--delete-data"]);
      await track(["enable", "--local", "--consent"]);
      const b = consentFor(repo)!.project_id;
      expect(a).not.toBe(b);
      const other = newRepo();
      process.chdir(other);
      await track(["enable", "--local", "--consent"]);
      expect(consentFor(other)!.project_id).not.toBe(b);
    });

    it("a subdirectory belongs to the repository's project; a directory with no repository is its own", async () => {
      const sub = join(repo, "packages", "app");
      mkdirSync(sub, { recursive: true });
      process.chdir(sub);
      await track(["enable", "--local", "--consent"]);
      expect(consentFor(repo)).not.toBeNull();
      expect(consentFor(sub)).toBeNull();
      const loose = realpathSync(mkdtempSync(join(tmpdir(), "ahood-track-loose-")));
      process.chdir(loose);
      await track(["status", "--json"]);
      expect(json().project.root).toBe(loose);
      expect(json().enabled).toBe(false);
    });

    it("is idempotent", async () => {
      await track(["enable", "--local", "--consent"]);
      const id = consentFor(repo)!.project_id;
      out.length = 0;
      await track(["enable", "--local", "--json"]); // no --consent needed: nothing changes
      expect(json()).toMatchObject({ already_enabled: true, project_id: id });
      expect(readConsent().projects).toHaveLength(1);
    });

    it("asks on a terminal: yes enables, anything else leaves tracking off and writes nothing", async () => {
      ui.interactive = true;
      ui.answer = false;
      await track(["enable", "--local"]);
      expect(err.join("\n")).toContain("Aborted");
      expect(existsSync(trackerHome())).toBe(false);
      ui.answer = true;
      await track(["enable", "--local"]);
      expect(consentFor(repo)?.enabled).toBe(true);
      expect(err.join("\n")).toContain("never records prompts");
    });
  });

  describe("preview", () => {
    it("prints exactly the fields a real event carries and writes nothing", async () => {
      await track(["preview", "--json"]);
      const doc = json();
      expect(doc.synthetic).toBe(true);
      expect(doc.enabled).toBe(false);
      expect(doc.fields).toEqual(fieldPaths(doc.sample_event));
      expect(doc.fields).toContain("tool.check_key");
      expect(doc.fields).not.toContain("tool.command");
      expect(doc.never_recorded).toContain("commands");
      expect(JSON.stringify(doc)).not.toMatch(/sample-not-a-secret|API_TOKEN|Bearer/);
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("uses the real project id once enabled, and the sample goes through the same gate", async () => {
      await track(["enable", "--local", "--consent"]);
      const id = consentFor(repo)!.project_id;
      const sample = sampleToolEvent(id);
      expect(appendEvent(id, sample).status).toBe("queued");
      await track(["preview"]);
      expect(out.join("\n")).toContain(id);
      expect(out.join("\n")).toContain("Never recorded");
    });
  });

  describe("pause and resume", () => {
    it("pause stops recording, resume restarts it; both need an enabled project", async () => {
      await expect(track(["pause"])).rejects.toThrow(/not enabled/);
      await expect(track(["resume"])).rejects.toBeInstanceOf(UsageError);
      await track(["enable", "--local", "--consent"]);
      const id = consentFor(repo)!.project_id;
      await track(["pause", "--json"]);
      expect(json()).toMatchObject({ paused: true, project_id: id });
      expect(recordEvent(repo, makeEvent(id))).toEqual({ status: "skipped", reason: "paused" });
      expect(readEvents(id).events).toHaveLength(0);
      await track(["status", "--json"]);
      expect(json()).toMatchObject({ enabled: true, paused: true });
      await track(["resume", "--json"]);
      expect(json().paused).toBe(false);
      expect(recordEvent(repo, makeEvent(id)).status).toBe("queued");
    });
  });

  describe("disable", () => {
    it("without --delete-data stops recording but keeps the queued data, still reachable", async () => {
      await track(["enable", "--local", "--consent"]);
      const id = consentFor(repo)!.project_id;
      recordEvent(repo, makeEvent(id, { event_id: "evt_keep" }));
      await track(["disable", "--json"]);
      expect(json()).toMatchObject({ disabled: true, data_deleted: false, data_kept: true, project_id: id });
      expect(recordEvent(repo, makeEvent(id))).toEqual({ status: "skipped", reason: "not_enabled" });
      await track(["status", "--json"]);
      expect(json()).toMatchObject({ mode: "off", queue: { events: 1 } });
      expect(readEvents(id).events.map((e) => e.event_id)).toEqual(["evt_keep"]);
      // enabling again reuses the id, and with it the kept data
      await track(["enable", "--local", "--consent"]);
      expect(consentFor(repo)!.project_id).toBe(id);
    });

    it("--delete-data removes this project's queue and record and nothing else", async () => {
      await track(["enable", "--local", "--consent"]);
      const mine = consentFor(repo)!.project_id;
      const other = newRepo();
      process.chdir(other);
      await track(["enable", "--local", "--consent"]);
      const theirs = consentFor(other)!.project_id;
      recordEvent(other, makeEvent(theirs, { event_id: "evt_theirs" }));
      process.chdir(repo);
      recordEvent(repo, makeEvent(mine, { event_id: "evt_mine" }));
      const secret = readFileSync(join(trackerHome(), "device.key"), "utf-8");
      await track(["disable", "--delete-data", "--json"]);
      expect(json()).toMatchObject({ disabled: true, data_deleted: true });
      expect(existsSync(queueDir(mine))).toBe(false);
      expect(consentFor(repo)).toBeNull();
      expect(readEvents(theirs).events.map((e) => e.event_id)).toEqual(["evt_theirs"]);
      expect(consentFor(other)?.enabled).toBe(true);
      expect(readFileSync(join(trackerHome(), "device.key"), "utf-8")).toBe(secret);
    });

    it("with nothing queued the record is removed outright; disabling twice is not an error", async () => {
      await track(["enable", "--local", "--consent"]);
      await track(["disable"]);
      expect(consentFor(repo)).toBeNull();
      await track(["disable", "--json"]);
      expect(json()).toMatchObject({ disabled: false, was_enabled: false });
    });
  });

  describe("verbs", () => {
    it("`connect` needs consent of its own (exit 2) and an unknown verb is a usage error", async () => {
      await expect(track(["connect"])).rejects.toThrow(/explicit consent/);
      await expect(track(["connect"])).rejects.toBeInstanceOf(UsageError);
      await expect(track(["frobnicate"])).rejects.toThrow(/Unknown track command: frobnicate/);
      expect(existsSync(trackerHome())).toBe(false);
    });
  });

  describe("activity", () => {
    const FIXTURE = join(__dirname, "..", "..", "src", "tracker", "agent-activity", "fixtures", "f2-failed-check.jsonl");

    it("with tracking never enabled says so, creates nothing and shows no event", async () => {
      await activity(["--json"]);
      expect(json()).toMatchObject({ project_id: null, tracking: "off", events: 0, sessions: [] });
      await activity([]);
      expect(out.join("\n")).toContain("Tracking is off");
      await expect(activity(["show", "evt_1"])).rejects.toBeInstanceOf(NotInstalledError);
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("projects the local queue: overview and one event", async () => {
      await track(["enable", "--local", "--consent"]);
      const id = consentFor(repo)!.project_id;
      const events = readFileSync(FIXTURE, "utf-8").trim().split("\n").map((l) => ({ ...JSON.parse(l), project_id: id }));
      for (const e of events) expect(recordEvent(repo, e).status, e.event_id).toBe("queued");
      out.length = 0;
      await activity(["--json"]);
      const doc = json();
      expect(doc).toMatchObject({ project_id: id, tracking: "on", events: events.length, corrupt_lines: 0 });
      expect(doc.sessions.length).toBeGreaterThan(0);
      expect(doc.totals.sessions).toBe(doc.sessions.length);
      out.length = 0;
      await activity([]);
      expect(out.join("\n")).toContain(doc.sessions[0].session_id);
      out.length = 0;
      await activity(["show", events[1].event_id, "--json"]);
      expect(json().event.event_id).toBe(events[1].event_id);
      expect(json().session.session_id).toBe(events[1].session_id);
      await expect(activity(["show", "evt_nope"])).rejects.toBeInstanceOf(NotInstalledError);
      await expect(activity(["show"])).rejects.toBeInstanceOf(UsageError);
      await expect(activity(["nope"])).rejects.toBeInstanceOf(UsageError);
    });
  });

  describe("doctor", () => {
    it("reports tracking only when a consent file exists", async () => {
      expect(trackingChecks()).toEqual([]);
      await track(["enable", "--local", "--consent"]);
      const [check] = trackingChecks();
      expect(check).toMatchObject({ name: "local tracking", status: "ok" });
      expect(check.detail).toContain("1 project(s) enabled");
    });
  });

  it("files written are only under the tracker home", async () => {
    await track(["enable", "--local", "--consent"]);
    const id = consentFor(repo)!.project_id;
    recordEvent(repo, makeEvent(id));
    for (const f of allFiles(trackerHome())) expect(f.path.startsWith(trackerHome())).toBe(true);
    for (const f of allFiles(trackerHome()).filter((f) => !f.path.endsWith(".lock"))) expect(f.mode, f.path).toBe(0o600);
  });
});
