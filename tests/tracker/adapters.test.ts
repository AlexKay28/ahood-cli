import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ui = vi.hoisted(() => ({ interactive: false, answer: true }));
vi.mock("../../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/confirm.js")>()),
  isInteractive: () => ui.interactive,
  confirm: vi.fn(async () => ui.answer),
}));

import { track } from "../../src/commands/track.js";
import { ADAPTERS, adapterFor, detectedAdapters, inspectCaptures, installCaptures, removeCaptures } from "../../src/tracker/adapters/index.js";
import { opencodeAdapter } from "../../src/tracker/adapters/opencode.js";
import { codexAdapter } from "../../src/tracker/adapters/codex.js";
import { readInstalls } from "../../src/tracker/adapters/capture-state.js";
import { captureChecks, trackingChecks } from "../../src/tracker/doctor.js";
import { consentFor, enableProject } from "../../src/tracker/consent.js";
import { appendEvent } from "../../src/tracker/queue.js";
import { opencodeHarness } from "../../src/setup/harnesses/opencode.js";
import { OPENCODE_PLUGIN_PACKAGE } from "../../src/setup/templates/opencode-plugin.js";
import { fakeRunner, listFiles, setupHomeEnv } from "../helpers/harness-env.js";
import { makeEvent, tempTrackerHome } from "./helpers.js";
import { applyChanges, backupStamp } from "../../src/setup/file-changes.js";

// ahood#2140: the adapter registry and the OpenCode adapter's install, removal and inspection, against a temp HOME.

describe("capture adapters", () => {
  const saved = { tracker: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd() };
  let env: ReturnType<typeof setupHomeEnv>;
  let runner: ReturnType<typeof fakeRunner>;
  let repoA: string;
  let repoB: string;
  let out: string[];
  let err: string[];
  const configDir = () => join(env.home, ".config", "opencode");
  const configFile = () => join(configDir(), "opencode.json");
  const config = () => readFileSync(configFile(), "utf-8");
  const backups = () => (readdirSync(configDir()).filter((f) => f.includes(".ahood-backup-")));
  const json = () => JSON.parse(out[out.length - 1]);
  const newRepo = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ahood-adapter-repo-")));
    mkdirSync(join(dir, ".git"));
    return dir;
  };

  function withOpencode(on: boolean) {
    runner.restore();
    runner = fakeRunner(on ? { opencode: () => "opencode v2.1.2" } : {});
  }

  beforeEach(() => {
    env = setupHomeEnv();
    runner = fakeRunner({ opencode: () => "opencode v2.1.2" });
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    repoA = newRepo();
    repoB = newRepo();
    out = [];
    err = [];
    ui.interactive = false;
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });
  afterEach(() => {
    runner.restore();
    env.restore();
    process.chdir(saved.cwd);
    if (saved.tracker === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved.tracker;
  });

  const USER_CONFIG = `{
  // my opencode settings
  "theme": "dark",
  "plugins": ["some-other-plugin"],
}
`;
  const writeUserConfig = (text = USER_CONFIG) => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configFile(), text);
  };

  describe("the registry", () => {
    it("lists the adapters by harness id, each with the whole interface", () => {
      expect(ADAPTERS.map((a) => a.id)).toEqual(["opencode", "claude-code", "codex"]);
      expect(adapterFor("opencode")).toBe(opencodeAdapter);
      expect(adapterFor("codex")).toBe(codexAdapter);
      expect(adapterFor("nope" as never)).toBeUndefined();
      for (const a of ADAPTERS) {
        for (const fn of ["detect", "describeInstall", "installCapture", "removeCapture", "inspectCapture", "createMapper"] as const) expect(typeof a[fn], `${a.id}.${fn}`).toBe("function");
      }
      expect(typeof opencodeAdapter.createMapper({ projectId: "prj_x", secret: null }).map).toBe("function");
    });

    it("detects OpenCode from its binary or its config folder, and not otherwise", () => {
      expect(detectedAdapters().map((a) => a.id)).toEqual(["opencode"]);
      withOpencode(false);
      expect(detectedAdapters()).toEqual([]);
      mkdirSync(configDir(), { recursive: true });
      expect(detectedAdapters().map((a) => a.id)).toEqual(["opencode"]);
    });
  });

  describe("OpenCode install and removal", () => {
    it("adds the plugin to the user's own list, keeps their comments, backs the file up, and is idempotent", () => {
      writeUserConfig();
      const { consent } = enableProject(repoA);
      const first = opencodeAdapter.installCapture(repoA);
      expect(first).toMatchObject({ harness: "opencode", changed: true, installed_by_tracker: true, error: null });
      expect(config()).toBe(USER_CONFIG.replace('["some-other-plugin"]', `["some-other-plugin", "${OPENCODE_PLUGIN_PACKAGE}"]`));
      expect(backups()).toHaveLength(1);
      expect(readFileSync(join(configDir(), backups()[0]), "utf-8")).toBe(USER_CONFIG);
      // The tracker's record exists, and only the plugin entry went in: no MCP entry, no token.
      expect(readInstalls()).toMatchObject([{ harness: "opencode", project_id: consent.project_id, added_by_tracker: true }]);
      expect(config()).not.toContain("mcp");

      const again = opencodeAdapter.installCapture(repoA);
      expect(again).toMatchObject({ changed: false, installed_by_tracker: false });
      expect(backups()).toHaveLength(1);
      expect(readInstalls()[0].added_by_tracker).toBe(true); // a re-run never forgets that this install added it
    });

    it("creates the config when there is none, and removal deletes exactly what was added", () => {
      enableProject(repoA);
      expect(opencodeAdapter.installCapture(repoA).changed).toBe(true);
      expect(JSON.parse(config())).toEqual({ plugins: [OPENCODE_PLUGIN_PACKAGE] });
      const removed = opencodeAdapter.removeCapture(repoA);
      expect(removed).toMatchObject({ changed: true });
      expect(JSON.parse(config())).toEqual({});
      expect(readInstalls()).toEqual([]);
    });

    it("removal restores the user's file byte for byte, with a backup of the edited one", () => {
      writeUserConfig();
      enableProject(repoA);
      opencodeAdapter.installCapture(repoA);
      const removed = opencodeAdapter.removeCapture(repoA);
      expect(removed.changed).toBe(true);
      expect(config()).toBe(USER_CONFIG);
      expect(backups().length).toBe(2);
      // And a second removal has nothing left to do.
      expect(opencodeAdapter.removeCapture(repoA)).toMatchObject({ changed: false, error: null });
      expect(config()).toBe(USER_CONFIG);
    });

    it("never removes a plugin entry the tracker did not add (the user's, or `ahood setup`'s)", () => {
      writeUserConfig(`{ "plugins": ["${OPENCODE_PLUGIN_PACKAGE}"] }\n`);
      enableProject(repoA);
      const install = opencodeAdapter.installCapture(repoA);
      expect(install).toMatchObject({ changed: false, installed_by_tracker: false });
      expect(backups()).toHaveLength(0);
      const removed = opencodeAdapter.removeCapture(repoA);
      expect(removed).toMatchObject({ changed: false });
      expect(removed.note).toMatch(/left in place/);
      expect(config()).toContain(OPENCODE_PLUGIN_PACKAGE);
    });

    it("keeps the plugin when `ahood setup` has since taken it over (its MCP entry is in the file)", () => {
      enableProject(repoA);
      opencodeAdapter.installCapture(repoA);
      const setupPlan = opencodeHarness.planSetup({ yes: true, token: null, releaseBranch: null, autoUpdate: false });
      applyChanges(setupPlan.files, { dryRun: false, stamp: backupStamp() });
      const removed = opencodeAdapter.removeCapture(repoA);
      expect(removed.changed).toBe(false);
      expect(removed.note).toMatch(/ahood setup/);
      expect(config()).toContain(OPENCODE_PLUGIN_PACKAGE);
      expect(config()).toContain('"ahood"');
    });

    it("the plugin list is shared: the first project to leave hands the entry to the next, the last one takes it out", () => {
      writeUserConfig();
      enableProject(repoA);
      enableProject(repoB);
      expect(opencodeAdapter.installCapture(repoA).installed_by_tracker).toBe(true);
      expect(opencodeAdapter.installCapture(repoB)).toMatchObject({ changed: false, installed_by_tracker: false });
      expect(opencodeAdapter.removeCapture(repoA)).toMatchObject({ changed: false });
      expect(config()).toContain(OPENCODE_PLUGIN_PACKAGE);
      expect(readInstalls()).toMatchObject([{ added_by_tracker: true }]);
      expect(opencodeAdapter.removeCapture(repoB).changed).toBe(true);
      expect(config()).toBe(USER_CONFIG);
    });

    it("refuses an opencode config it cannot edit safely, changes nothing, and says why", () => {
      writeUserConfig("{ not json");
      enableProject(repoA);
      const result = opencodeAdapter.installCapture(repoA);
      expect(result.changed).toBe(false);
      expect(result.error).toMatch(/not valid JSON/);
      expect(config()).toBe("{ not json");
      expect(backups()).toHaveLength(0);
      expect(readInstalls()).toEqual([]);
    });

    it("refuses without consent for the project", () => {
      expect(opencodeAdapter.installCapture(repoA).error).toMatch(/not enabled/);
      expect(listFiles(configDir())).toEqual([]);
    });
  });

  describe("inspection: status and doctor rows", () => {
    it("not installed, then not firing, then installed once an event from OpenCode is recorded", () => {
      const { consent } = enableProject(repoA);
      expect(inspectCaptures(repoA)[0]).toMatchObject({ harness: "opencode", state: "not_installed", last_event_at: null });
      opencodeAdapter.installCapture(repoA);
      expect(inspectCaptures(repoA)[0]).toMatchObject({ state: "not_firing", last_event_at: null });
      expect(inspectCaptures(repoA)[0].detail).toMatch(/no OpenCode event/);
      appendEvent(consent.project_id, makeEvent(consent.project_id, { harness: "opencode", event_id: "evt_oc1", timestamp: "2026-12-15T12:00:00Z" }));
      appendEvent(consent.project_id, makeEvent(consent.project_id, { harness: "claude-code", event_id: "evt_cc1", timestamp: "2026-12-15T12:05:00Z" }));
      expect(inspectCaptures(repoA)[0]).toMatchObject({ state: "installed", last_event_at: "2026-12-15T12:00:00Z" });
    });

    it("is unavailable, with the reason, when the config is unreadable; and says OpenCode is missing when it is", () => {
      enableProject(repoA);
      writeUserConfig("{ not json");
      expect(inspectCaptures(repoA)[0]).toMatchObject({ state: "unavailable" });
      writeUserConfig("{}\n");
      withOpencode(false);
      expect(inspectCaptures(repoA)[0].detail).toMatch(/not in/);
      writeFileSync(configFile(), "{}");
      expect(inspectCaptures(repoA)[0].state).toBe("not_installed");
    });

    it("doctor: skip when OpenCode is absent, warn when capture is missing or silent, ok when it fires", () => {
      const { consent } = enableProject(repoA);
      // One row per registered adapter; Codex is not on this machine here, so its row is a skip throughout.
      const opencodeRow = (roots: string[]) => captureChecks(roots).filter((c) => c.name === "capture (OpenCode)");
      expect(captureChecks([])).toEqual([]);
      withOpencode(false);
      const oc = () => captureChecks([repoA]).filter((c) => c.name === "capture (OpenCode)");
      expect(oc()).toMatchObject([{ name: "capture (OpenCode)", status: "skip" }]);
      expect(captureChecks([repoA]).find((c) => c.name === "capture (Codex)")).toMatchObject({ status: "skip" });
      withOpencode(true);
      expect(oc()).toMatchObject([{ status: "warn", detail: expect.stringMatching(/not installed for 1 of 1/) }]);
      opencodeAdapter.installCapture(repoA);
      expect(oc()).toMatchObject([{ status: "warn", detail: expect.stringMatching(/not firing/) }]);
      appendEvent(consent.project_id, makeEvent(consent.project_id, { harness: "opencode", event_id: "evt_oc1" }));
      expect(oc()).toMatchObject([{ status: "ok", detail: expect.stringMatching(/firing for 1 of 1/) }]);
      expect(trackingChecks().map((c) => c.name)).toEqual(["local tracking", "capture (OpenCode)", "capture (Claude Code)", "capture (Codex)"]);
    });
  });

  describe("ahood track enable, status and disable", () => {
    it("enable shows what it will change in the consent text, installs capture, and says so in --json", async () => {
      process.chdir(repoA);
      writeUserConfig();
      await track(["enable", "--local", "--consent", "--json"]);
      const said = err.join("\n");
      expect(said).toMatch(/Capture is set up for the coding agents found on this machine/);
      expect(said).toMatch(/OpenCode: adds the @ahood\/opencode-plugin plugin to opencode's global config/);
      expect(said).toMatch(/--no-capture/);
      expect(json()).toMatchObject({ enabled: true, capture_skipped: false, capture: [{ harness: "opencode", changed: true, installed_by_tracker: true, error: null }] });
      expect(config()).toContain(OPENCODE_PLUGIN_PACKAGE);
    });

    it("--no-capture records consent and touches no harness config", async () => {
      process.chdir(repoA);
      writeUserConfig();
      await track(["enable", "--local", "--consent", "--no-capture", "--json"]);
      expect(json()).toMatchObject({ enabled: true, capture: [], capture_skipped: true });
      expect(config()).toBe(USER_CONFIG);
      expect(readInstalls()).toEqual([]);
      expect(err.join("\n")).toMatch(/Capture: skipped/);
    });

    it("with no supported agent on the machine, says so and installs nothing", async () => {
      withOpencode(false);
      process.chdir(repoA);
      await track(["enable", "--local", "--consent", "--json"]);
      expect(err.join("\n")).toMatch(/no supported coding agent \(OpenCode, Claude Code, Codex\)/);
      expect(json().capture).toEqual([]);
      expect(listFiles(configDir())).toEqual([]);
    });

    it("a refused config does not fail enable: consent is recorded and the failure is in --json", async () => {
      process.chdir(repoA);
      writeUserConfig("{ not json");
      await track(["enable", "--local", "--consent", "--json"]);
      expect(json()).toMatchObject({ enabled: true, capture: [{ changed: false, error: expect.stringMatching(/not valid JSON/) }] });
      expect(consentFor(repoA)?.enabled).toBe(true);
    });

    it("the consent prompt in a terminal shows the capture lines before it asks", async () => {
      ui.interactive = true;
      ui.answer = false;
      process.chdir(repoA);
      await track(["enable", "--local"]);
      expect(err.join("\n")).toMatch(/OpenCode: adds the @ahood\/opencode-plugin plugin/);
      expect(consentFor(repoA)).toBeNull();
      expect(listFiles(configDir())).toEqual([]);
    });

    it("--yes never enables tracking, and capture is not touched", async () => {
      process.chdir(repoA);
      await expect(track(["enable", "--local", "--yes"])).rejects.toThrow(/--yes does not enable tracking/);
      expect(listFiles(configDir())).toEqual([]);
    });

    it("status reports capture per harness, in --json and in prose", async () => {
      process.chdir(repoA);
      await track(["enable", "--local", "--consent"]);
      out.length = 0;
      await track(["status", "--json"]);
      expect(json().capture).toMatchObject([{ harness: "opencode", state: "not_firing" }, { harness: "claude-code", state: "not_installed" }, { harness: "codex", state: "not_installed" }]);
      out.length = 0;
      await track(["status"]);
      expect(out.join("\n")).toMatch(/Capture:\s+OpenCode: not firing -- /);
    });

    it("re-running enable on an enabled project repairs capture only with --consent, and otherwise just reports", async () => {
      process.chdir(repoA);
      await track(["enable", "--local", "--consent", "--no-capture"]);
      out.length = 0;
      await track(["enable", "--local", "--json"]);
      expect(json()).toMatchObject({ already_enabled: true, capture: [], capture_state: [{ state: "not_installed" }, { state: "not_installed" }, { state: "not_installed" }] });
      out.length = 0;
      await track(["enable", "--local", "--consent", "--json"]);
      expect(json()).toMatchObject({ already_enabled: true, capture: [{ changed: true }], capture_state: [{ state: "not_firing" }, { state: "not_installed" }, { state: "not_installed" }] });
    });

    it("disable removes only what enable added, and says what it did", async () => {
      process.chdir(repoA);
      writeUserConfig();
      await track(["enable", "--local", "--consent"]);
      expect(config()).toContain(OPENCODE_PLUGIN_PACKAGE);
      out.length = 0;
      await track(["disable", "--json"]);
      expect(json()).toMatchObject({ disabled: true, capture: [{ harness: "opencode", changed: true }] });
      expect(config()).toBe(USER_CONFIG);
      expect(readInstalls()).toEqual([]);
    });

    it("disable of a project that never had capture mentions none", async () => {
      process.chdir(repoA);
      await track(["enable", "--local", "--consent", "--no-capture"]);
      out.length = 0;
      await track(["disable", "--json"]);
      expect(json().capture).toEqual([]);
    });
  });
});

// A bare registry-level run: every detected adapter installs, every adapter's removal is safe to run unprompted.
describe("registry helpers", () => {
  it("installCaptures installs for detected harnesses only, removeCaptures is silent when there is nothing to remove", () => {
    const env = setupHomeEnv();
    const saved = process.env.AHOOD_TRACKER_HOME;
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    const runner = fakeRunner({});
    try {
      const repo = realpathSync(mkdtempSync(join(tmpdir(), "ahood-adapter-repo-")));
      mkdirSync(join(repo, ".git"));
      enableProject(repo);
      expect(installCaptures(repo)).toEqual([]);
      expect(removeCaptures(repo)).toEqual([]);
    } finally {
      runner.restore();
      env.restore();
      if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
      else process.env.AHOOD_TRACKER_HOME = saved;
    }
  });
});
