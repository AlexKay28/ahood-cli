import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ui = vi.hoisted(() => ({ interactive: false }));
vi.mock("../../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/confirm.js")>()),
  isInteractive: () => ui.interactive,
  confirm: vi.fn(async () => true),
}));

import { track, trackStatus } from "../../src/commands/track.js";
import { codexAdapter } from "../../src/tracker/adapters/codex.js";
import { CODEX_HOOK_EVENTS } from "../../src/tracker/adapters/codex-map.js";
import { autoReviewIn, handleCodexHook, reviewerIn } from "../../src/tracker/adapters/codex-hook.js";
import { CODEX_SHIM_NAME, CODEX_SHIM_SOURCE, codexPointerPath, codexShimPath, installCodexRuntime, refreshCodexRuntime } from "../../src/tracker/adapters/codex-runtime.js";
import { readInstalls } from "../../src/tracker/adapters/capture-state.js";
import { ADAPTERS, inspectCaptures, refreshCaptures } from "../../src/tracker/adapters/index.js";
import { captureChecks } from "../../src/tracker/doctor.js";
import { consentFor, enableProject, setPaused } from "../../src/tracker/consent.js";
import { readEvents } from "../../src/tracker/queue.js";
import { codexHookCommand, CODEX_HOOK_ASYNC, hooksFilePath, withCaptureHooks, withoutCaptureHooks } from "../../src/setup/harnesses/codex-hooks.js";
import { fakeRunner, listFiles, setupHomeEnv } from "../helpers/harness-env.js";
import { tempTrackerHome } from "./helpers.js";
import { loadRaw } from "./codex-helpers.js";

// ahood#2146: Codex capture -- the hooks.json install and removal, the trust reading behind `status`/`doctor`, and the
// hook process itself. Every test runs on a temp HOME, a temp tracker home and a fake `codex`: none touches a real config.

describe("codex capture", () => {
  const saved = { tracker: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd() };
  let env: ReturnType<typeof setupHomeEnv>;
  let runner: ReturnType<typeof fakeRunner>;
  let repoA: string;
  let repoB: string;
  let out: string[];
  let err: string[];
  const codexDir = () => join(env.home, ".codex");
  const hooksFile = () => join(codexDir(), "hooks.json");
  const configFile = () => join(codexDir(), "config.toml");
  const hooks = () => JSON.parse(readFileSync(hooksFile(), "utf-8")) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
  const backups = () => readdirSync(codexDir()).filter((f) => f.startsWith("hooks.json.ahood-backup-"));
  const newRepo = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ahood-codex-repo-")));
    mkdirSync(join(dir, ".git"));
    return dir;
  };
  const inspect = (root = repoA) => codexAdapter.inspectCapture(root);

  /** hooks.state entries for our hooks, at the positions they are in now. */
  function trustAll(events: readonly string[] = CODEX_HOOK_EVENTS) {
    const names: Record<string, string> = { SessionStart: "session_start", PostModelRequest: "post_model_request", PostToolUse: "post_tool_use", PermissionRequest: "permission_request", Stop: "stop" };
    const file = hooks();
    const lines: string[] = [];
    for (const event of events) {
      const groups = file.hooks[event];
      const gi = groups.findIndex((g) => g.hooks.some((h) => String(h.command).includes(CODEX_SHIM_NAME)));
      lines.push(`[hooks.state."${hooksFile()}:${names[event]}:${gi}:0"]`, `trusted_hash = "sha256:${"ab".repeat(32)}"`, "");
    }
    return lines.join("\n");
  }

  beforeEach(() => {
    env = setupHomeEnv();
    runner = fakeRunner({ codex: () => "codex-cli 0.177.3" });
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

  describe("the registry entry", () => {
    it("is registered, whole, and detected from the codex binary or its config folder", () => {
      expect(ADAPTERS.map((a) => a.id)).toContain("codex");
      for (const fn of ["detect", "describeInstall", "installCapture", "removeCapture", "inspectCapture", "createMapper"] as const) expect(typeof codexAdapter[fn]).toBe("function");
      expect(codexAdapter.detect().detected).toBe(true);
      runner.restore();
      runner = fakeRunner({});
      expect(codexAdapter.detect().detected).toBe(false);
      mkdirSync(codexDir(), { recursive: true });
      expect(codexAdapter.detect().detected).toBe(true);
    });

    it("says in the consent text exactly what it adds, and the two-step first run", () => {
      const text = codexAdapter.describeInstall();
      expect(text).toContain(CODEX_HOOK_EVENTS.join(", "));
      expect(text).toContain("~/.codex/hooks.json");
      expect(text).toMatch(/first the folder/);
      expect(text).toMatch(/exit code, and nothing else, .*session file.*AHOOD_CODEX_EXIT_CODES=off/); // ahood-cli#320
      expect(text).toMatch(/Hooks need review/);
    });
  });

  describe("install and removal", () => {
    const FLEET = `{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "'/usr/local/bin/fleet' hook-handler" }] }
    ],
    "SessionStart": [
      { "matcher": "startup", "hooks": [{ "type": "command", "command": "other-tool" }] }
    ]
  }
}
`;
    const writeHooks = (text = FLEET) => {
      mkdirSync(codexDir(), { recursive: true });
      writeFileSync(hooksFile(), text);
    };

    it("adds five hooks after the user's own, one stable command, with the measured async flags, and backs the file up", () => {
      writeHooks();
      const { consent } = enableProject(repoA);
      const first = codexAdapter.installCapture(repoA);
      expect(first).toMatchObject({ harness: "codex", changed: true, installed_by_tracker: true, error: null });
      expect(backups()).toHaveLength(1);
      expect(readFileSync(join(codexDir(), backups()[0]), "utf-8")).toBe(FLEET);
      const file = hooks();
      expect(Object.keys(file.hooks).sort()).toEqual([...CODEX_HOOK_EVENTS].sort());
      const command = codexHookCommand(codexShimPath());
      for (const event of CODEX_HOOK_EVENTS) {
        const ours = file.hooks[event].flatMap((g) => g.hooks).filter((h) => String(h.command).includes(CODEX_SHIM_NAME));
        expect(ours).toEqual([{ type: "command", command, async: CODEX_HOOK_ASYNC[event], timeout: 5 }]);
      }
      // The user's groups keep their positions (Codex's trust key holds the index): ours go last.
      expect(file.hooks.Stop[0].hooks[0].command).toContain("fleet");
      expect(file.hooks.Stop).toHaveLength(2);
      expect(file.hooks.SessionStart[0]).toMatchObject({ matcher: "startup" });
      expect(file.hooks.SessionStart).toHaveLength(2);
      // Per event: the frequent tool hooks do not make Codex wait, the tail of a turn does (so a quick exit cannot lose it).
      expect(Object.fromEntries(CODEX_HOOK_EVENTS.map((e) => [e, file.hooks[e].flatMap((g) => g.hooks).find((h) => String(h.command).includes(CODEX_SHIM_NAME))!.async]))).toEqual({
        SessionStart: false,
        PostModelRequest: false,
        PostToolUse: true,
        PermissionRequest: true,
        Stop: false,
      });
      expect(readInstalls()).toMatchObject([{ harness: "codex", project_id: consent.project_id, added_by_tracker: true }]);
      // Idempotent: no rewrite, no second backup, and a re-run never forgets that this install added them.
      const again = codexAdapter.installCapture(repoA);
      expect(again).toMatchObject({ changed: false, installed_by_tracker: false });
      expect(backups()).toHaveLength(1);
      expect(readInstalls()[0].added_by_tracker).toBe(true);
      expect(existsSync(codexShimPath())).toBe(true);
    });

    it("removal restores the user's file byte for byte, and takes the shim and its copies away", () => {
      writeHooks();
      enableProject(repoA);
      codexAdapter.installCapture(repoA);
      const removed = codexAdapter.removeCapture(repoA);
      expect(removed).toMatchObject({ changed: true, error: null });
      expect(removed.note).toMatch(/may ask you to re-trust/); // ahood#2153: the trust index of hooks the user added later
      expect(readFileSync(hooksFile(), "utf-8")).toBe(FLEET);
      expect(backups()).toHaveLength(2);
      expect(readInstalls()).toEqual([]);
      expect(existsSync(codexShimPath())).toBe(false);
      expect(existsSync(codexPointerPath())).toBe(false);
      expect(readdirSync(join(process.env.AHOOD_TRACKER_HOME!, "runtime")).filter((n) => n.startsWith("codex-hook-"))).toEqual([]);
      expect(codexAdapter.removeCapture(repoA)).toMatchObject({ changed: false, error: null });
    });

    it("creates hooks.json when there is none, and removal deletes the file it created (after a backup)", () => {
      enableProject(repoA);
      expect(codexAdapter.installCapture(repoA).changed).toBe(true);
      expect(backups()).toHaveLength(0);
      expect(existsSync(hooksFile())).toBe(true);
      const removed = codexAdapter.removeCapture(repoA);
      expect(removed.changed).toBe(true);
      expect(existsSync(hooksFile())).toBe(false);
      expect(backups()).toHaveLength(1);
    });

    it("never removes hooks the tracker did not add, and says they were left", () => {
      enableProject(repoA);
      writeHooks(withCaptureHooks("", codexHookCommand(codexShimPath()), hooksFile()));
      const install = codexAdapter.installCapture(repoA);
      expect(install).toMatchObject({ changed: false, installed_by_tracker: false, error: null });
      const removed = codexAdapter.removeCapture(repoA);
      expect(removed).toMatchObject({ changed: false });
      expect(removed.note).toMatch(/left in place/);
      expect(hooks().hooks.Stop).toHaveLength(1);
    });

    it("hooks.json is global: the first project to leave hands the entries to the next, the last takes them out", () => {
      writeHooks();
      enableProject(repoA);
      enableProject(repoB);
      expect(codexAdapter.installCapture(repoA).installed_by_tracker).toBe(true);
      expect(codexAdapter.installCapture(repoB)).toMatchObject({ changed: false, installed_by_tracker: false });
      expect(codexAdapter.removeCapture(repoA)).toMatchObject({ changed: false });
      expect(hooks().hooks.Stop).toHaveLength(2);
      expect(readInstalls()).toMatchObject([{ added_by_tracker: true }]);
      expect(codexAdapter.removeCapture(repoB).changed).toBe(true);
      expect(readFileSync(hooksFile(), "utf-8")).toBe(FLEET);
    });

    it("refuses a hooks.json it cannot edit safely, changes nothing, records nothing, and says why", () => {
      enableProject(repoA);
      for (const [bad, why] of [
        ["{ not json", /not valid JSON/],
        ["[]", /not a JSON object/],
        ['{ "hooks": [] }', /"hooks" is not an object/],
        ['{ "hooks": { "Stop": {} } }', /hooks\.Stop is not a list/],
      ] as const) {
        writeHooks(bad);
        const result = codexAdapter.installCapture(repoA);
        expect(result.changed).toBe(false);
        expect(result.error).toMatch(why);
        expect(readFileSync(hooksFile(), "utf-8")).toBe(bad);
        expect(backups()).toHaveLength(0);
        expect(readInstalls()).toEqual([]);
      }
    });

    it("refuses without consent for the project, and writes nothing under HOME", () => {
      expect(codexAdapter.installCapture(repoA).error).toMatch(/not enabled/);
      expect(listFiles(env.home)).toEqual([]);
    });

    it("without a compiled hook to copy there is no runtime, so the adapter would install nothing", () => {
      expect(installCodexRuntime(null)).toBeNull();
      expect(existsSync(process.env.AHOOD_TRACKER_HOME!)).toBe(false);
    });

    it("withCaptureHooks / withoutCaptureHooks keep comments and the user's formatting", () => {
      const text = `{
  // my codex hooks
  "hooks": {
    "Stop": [ { "hooks": [ { "type": "command", "command": "mine" } ] } ], // keep
  },
}
`;
      const command = codexHookCommand("/t/hooks/" + CODEX_SHIM_NAME);
      const added = withCaptureHooks(text, command, "hooks.json");
      expect(added).toContain("// my codex hooks");
      expect(added).toContain("// keep");
      expect(withCaptureHooks(added, command, "hooks.json")).toBe(added);
      expect(withoutCaptureHooks(added, "hooks.json")).toBe(text);
    });

    it("keeps a comment where there is nothing else, in a file, an object or a list", () => {
      const command = codexHookCommand("/t/hooks/" + CODEX_SHIM_NAME);
      for (const text of ["{\n  // mine\n}\n", "{ /* mine */ }\n", '{\n  "hooks": {\n    // mine\n  }\n}\n', '{\n  "hooks": {\n    "Stop": [\n      // mine\n    ]\n  }\n}\n', "// mine\n"]) {
        const added = withCaptureHooks(text, command, "hooks.json");
        expect(added, text).toContain("mine");
        expect(withCaptureHooks(added, command, "hooks.json")).toBe(added);
        const removed = withoutCaptureHooks(added, "hooks.json");
        expect(removed, text).toContain("mine");
        expect(removed).not.toContain(CODEX_SHIM_NAME);
      }
      expect(withoutCaptureHooks(withCaptureHooks("{\n  // mine\n}\n", command, "hooks.json"), "hooks.json")).toBe("{\n  // mine\n}\n");
    });
  });

  describe("upgrades never touch hooks.json", () => {
    it("moves the pointer to the new copy and leaves the shim and the command byte for byte", () => {
      enableProject(repoA);
      codexAdapter.installCapture(repoA);
      const before = { file: readFileSync(hooksFile(), "utf-8"), shim: readFileSync(codexShimPath(), "utf-8"), pointer: readFileSync(codexPointerPath(), "utf-8") };
      expect(before.shim).toBe(CODEX_SHIM_SOURCE);
      // Codex's trust hash covers the command, so the shim it names must stay byte-identical (hash from before ahood#2153).
      expect(createHash("sha256").update(before.shim).digest("hex")).toBe("0448018ff8db924583fe5eea5654e659f7d440c50e6e5bc46462879049f8be3c");
      expect(before.pointer.trim()).toMatch(/codex-hook-[^/]+\/dist\/tracker\/adapters\/codex-hook-main\.js$/);
      writeFileSync(codexPointerPath(), "/stale/old/copy.js\n");
      refreshCaptures(); // what `ahood track` runs first
      expect(readFileSync(codexPointerPath(), "utf-8")).toBe(before.pointer);
      expect(readFileSync(codexShimPath(), "utf-8")).toBe(before.shim);
      expect(readFileSync(hooksFile(), "utf-8")).toBe(before.file);
    });

    it("does nothing on a machine where no Codex capture was installed", () => {
      expect(refreshCodexRuntime()).toBeNull();
      expect(existsSync(process.env.AHOOD_TRACKER_HOME!)).toBe(false);
    });
  });

  describe("trust: installed, not trusted, not firing, installed", () => {
    beforeEach(() => {
      enableProject(repoA);
    });

    it("not installed: no hooks.json, or no hooks of ours in it, and Codex missing is said", () => {
      expect(inspect()).toMatchObject({ state: "not_installed", harness: "codex" });
      expect(inspect().detail).toMatch(/not in/);
      runner.restore();
      runner = fakeRunner({});
      expect(inspect().detail).toMatch(/not found on this machine/);
      runner.restore();
      runner = fakeRunner({ codex: () => "x" });
      mkdirSync(codexDir(), { recursive: true });
      writeFileSync(hooksFile(), '{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "other" } ] } ] } }');
      expect(inspect().state).toBe("not_installed");
    });

    it("installed but no config.toml entry: installed_not_trusted, naming every event and how to trust", () => {
      codexAdapter.installCapture(repoA);
      const r = inspect();
      expect(r.state).toBe("installed_not_trusted");
      for (const e of CODEX_HOOK_EVENTS) expect(r.detail).toContain(e);
      expect(r.detail).toContain("5 of 5");
      expect(r.detail).toMatch(/Hooks need review/);
      expect(r.detail).toContain("/hooks");
    });

    it("the enable output tells the first-run flow: folder trust, then the hook review", () => {
      const result = codexAdapter.installCapture(repoA);
      expect(result.note).toMatch(/trust the folder/);
      expect(result.note).toMatch(/Hooks need review/);
      expect(result.note).toMatch(/Trust all/);
      // And when Codex already trusts them it says so instead.
      writeFileSync(configFile(), trustAll());
      expect(codexAdapter.installCapture(repoA).note).toMatch(/already trusts them/);
    });

    it("some trusted, some not: installed_not_trusted lists only the missing ones (Codex drops a hook per event)", () => {
      codexAdapter.installCapture(repoA);
      writeFileSync(configFile(), trustAll(["SessionStart", "PostModelRequest", "Stop"]));
      const r = inspect();
      expect(r.state).toBe("installed_not_trusted");
      expect(r.detail).toContain("2 of 5");
      expect(r.detail).toContain("PostToolUse");
      expect(r.detail).toContain("PermissionRequest");
      expect(r.detail).not.toMatch(/\(.*SessionStart.*\)/);
    });

    it("all trusted and nothing recorded yet: not_firing, saying to start a session and to re-review if one already ran", () => {
      codexAdapter.installCapture(repoA);
      writeFileSync(configFile(), `model = "x"\n\n${trustAll()}`);
      const r = inspect();
      expect(r.state).toBe("not_firing");
      expect(r.detail).toMatch(/trusted/);
      expect(r.detail).toMatch(/Start a Codex session/);
      expect(r.detail).toContain("/hooks");
      expect(r.last_event_at).toBeNull();
    });

    it("installed once an event from Codex is in the project's queue, and not_firing again for a project with none", async () => {
      codexAdapter.installCapture(repoA);
      writeFileSync(configFile(), trustAll());
      const raw = loadRaw("t1-edit-permission")[0];
      expect(await handleCodexHook(JSON.stringify({ ...raw, cwd: repoA }))).toBe("recorded");
      const r = inspect();
      expect(r.state).toBe("installed");
      expect(r.last_event_at).not.toBeNull();
      enableProject(repoB);
      expect(inspect(repoB).state).toBe("not_firing");
    });

    it("a trust entry for another position (a hook moved to a new index) does not count, and neither does enabled = false", () => {
      mkdirSync(codexDir(), { recursive: true });
      writeFileSync(hooksFile(), '{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "mine" } ] } ] } }\n');
      codexAdapter.installCapture(repoA);
      // Ours is group 1 of Stop. A trust entry for group 0 (the user's own hook) is not ours.
      const wrong = trustAll().replace("stop:1:0", "stop:0:0");
      writeFileSync(configFile(), wrong);
      expect(inspect().detail).toContain("Stop");
      const disabled = trustAll().replace(/(\[hooks\.state\.[^\n]*:stop:1:0"\]\n)/, "$1enabled = false\n");
      writeFileSync(configFile(), disabled);
      expect(inspect().state).toBe("installed_not_trusted");
      expect(inspect().detail).toContain("Stop");
      writeFileSync(configFile(), trustAll());
      expect(inspect().state).toBe("not_firing");
    });

    it("a config.toml that is not valid TOML does not hide the install: trust is reported as unknown", () => {
      codexAdapter.installCapture(repoA);
      writeFileSync(configFile(), "this is = = not toml");
      const r = inspect();
      expect(r.state).toBe("not_firing");
      expect(r.detail).toMatch(/could not check whether Codex trusts them/);
    });

    it("an incomplete or out-of-date install is not_installed, with the fix", () => {
      codexAdapter.installCapture(repoA);
      writeFileSync(hooksFile(), readFileSync(hooksFile(), "utf-8").replace('"async": true', '"async": false'));
      let r = inspect();
      expect(r.state).toBe("not_installed");
      expect(r.detail).toMatch(/out of date/);
      expect(r.detail).toContain("ahood track enable --local --consent");
      codexAdapter.installCapture(repoA);
      writeFileSync(hooksFile(), JSON.stringify({ hooks: { ...hooks().hooks, Stop: undefined } }));
      r = inspect();
      expect(r.state).toBe("not_installed");
      expect(r.detail).toMatch(/missing Stop/);
    });

    it("an unreadable hooks.json is unavailable, with the reason", () => {
      mkdirSync(codexDir(), { recursive: true });
      writeFileSync(hooksFile(), "{ nope");
      expect(inspect()).toMatchObject({ state: "unavailable" });
      expect(inspect().detail).toMatch(/not valid JSON/);
    });

    it("`track status` and `doctor` carry the state and the way to trust", () => {
      codexAdapter.installCapture(repoA);
      process.chdir(repoA);
      const status = trackStatus(repoA);
      expect(status.capture.find((c) => c.harness === "codex")).toMatchObject({ state: "installed_not_trusted" });
      expect(inspectCaptures(repoA).map((c) => c.harness)).toContain("codex");
      const row = captureChecks([repoA]).find((r) => r.name === "capture (Codex)")!;
      expect(row.status).toBe("warn");
      expect(row.detail).toMatch(/installed but not trusted/);
      expect(row.detail).toContain("/hooks");
      writeFileSync(configFile(), trustAll());
      expect(captureChecks([repoA]).find((r) => r.name === "capture (Codex)")!.detail).toMatch(/installed but not firing/);
    });
  });

  describe("`ahood track enable` and `disable`", () => {
    it("--yes never enables tracking, and nothing is written", async () => {
      process.chdir(repoA);
      await expect(track(["enable", "--local", "--yes"])).rejects.toThrow(/--yes does not enable tracking/);
      expect(existsSync(process.env.AHOOD_TRACKER_HOME!)).toBe(false);
      expect(listFiles(env.home)).toEqual([]);
    });

    it("enable --local --consent installs the hooks and prints the first-run steps; disable removes them", async () => {
      process.chdir(repoA);
      await track(["enable", "--local", "--consent"]);
      expect(existsSync(hooksFile())).toBe(true);
      const said = [...out, ...err].join("\n");
      expect(said).toMatch(/Codex: adds 5 hooks/);
      expect(said).toMatch(/Capture:\s+codex: 5 Codex hooks/);
      expect(said).toMatch(/trust the folder/);
      await track(["status"]);
      expect(out.join("\n")).toMatch(/Capture:\s+Codex: installed not trusted -- 5 of 5 hooks/);
      await track(["disable"]);
      expect(existsSync(hooksFile())).toBe(false);
      expect(consentFor(repoA)?.enabled ?? false).toBe(false);
    });

    it("--no-capture adds no hooks", async () => {
      process.chdir(repoA);
      await track(["enable", "--local", "--consent", "--no-capture"]);
      expect(existsSync(hooksFile())).toBe(false);
      expect(existsSync(join(process.env.AHOOD_TRACKER_HOME!, "hooks"))).toBe(false);
    });
  });

  describe("the hook itself", () => {
    const hook = (cwd: string, name = "t1-edit-permission", i = 0) => JSON.stringify({ ...loadRaw(name)[i], cwd });

    it("with no consent it returns before anything is created", async () => {
      expect(await handleCodexHook(hook(repoA))).toBe("skipped");
      expect(existsSync(process.env.AHOOD_TRACKER_HOME!)).toBe(false);
    });

    it("a project that is not enabled, or is paused, records nothing", async () => {
      enableProject(repoA);
      expect(await handleCodexHook(hook(repoB))).toBe("skipped");
      setPaused(repoA, true);
      expect(await handleCodexHook(hook(repoA))).toBe("skipped");
      expect(existsSync(join(process.env.AHOOD_TRACKER_HOME!, "queue"))).toBe(false);
    });

    it("garbage, a non-object, a missing cwd or session and a hook that is not ours are ignored without a trace", async () => {
      enableProject(repoA);
      const before = listFiles(process.env.AHOOD_TRACKER_HOME!);
      for (const bad of ["", "not json", "[]", "7", JSON.stringify({ session_id: "s" }), JSON.stringify({ cwd: repoA }), JSON.stringify({ cwd: repoA, session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "x" })]) {
        const r = await handleCodexHook(bad);
        expect(["ignored", "recorded"]).toContain(r);
      }
      expect(listFiles(process.env.AHOOD_TRACKER_HOME!).filter((f) => f.startsWith("queue/"))).toEqual(before.filter((f) => f.startsWith("queue/")));
      expect(readEvents(consentFor(repoA)!.project_id).events).toHaveLength(0);
    });

    it("a consented project's whole session is queued across separate hook calls, through the persisted state", async () => {
      const { consent } = enableProject(repoA);
      writeFileSync(join(env.home, ".keep"), "");
      for (const [i, raw] of loadRaw("t3-failing-test").entries()) expect(await handleCodexHook(JSON.stringify({ ...raw, cwd: repoA }), new Date(Date.UTC(2026, 11, 15, 12, 0, i)))).toBe("recorded");
      const events = readEvents(consent.project_id).events;
      const attempts = events
        .filter((e) => e.event === "tool.completed")
        .map((e) => (e as unknown as { tool: { kind: string; attempt: number; exit_code: number | null } }).tool)
        .filter((t) => t.kind === "shell");
      expect(attempts.map((t) => t.exit_code)).toEqual([null, null, null, null]);
      expect(attempts.map((t) => t.attempt)).toEqual([1, 2, 3, 4]);
      expect(events.filter((e) => e.event === "turn.started")).toHaveLength(1);
      expect(events.filter((e) => e.event === "turn.ended")).toHaveLength(1);
      const stateDir = join(process.env.AHOOD_TRACKER_HOME!, "hooks", "codex-state");
      expect(readdirSync(stateDir)).toHaveLength(1);
      expect(statSync(join(stateDir, readdirSync(stateDir)[0])).mode & 0o777).toBe(0o600);
      // The same hooks delivered again do not make a second set of attempts' ids.
      expect(new Set(events.map((e) => e.event_id)).size).toBe(events.length);
    });

    describe("permission and approvals_reviewer", () => {
      it("reads the top-level setting only, before the first table", () => {
        expect(reviewerIn('model = "x"\napprovals_reviewer = "auto_review"\n[tui]\n')).toBe("auto_review");
        expect(reviewerIn("approvals_reviewer = 'user'  # mine\n")).toBe("user");
        expect(reviewerIn('[profiles.fast]\napprovals_reviewer = "auto_review"\n')).toBeNull();
        expect(reviewerIn('model = "x"\n')).toBeNull();
      });

      it("a project's .codex/config.toml wins over the user's", () => {
        mkdirSync(codexDir(), { recursive: true });
        writeFileSync(configFile(), 'approvals_reviewer = "auto_review"\n');
        expect(autoReviewIn(repoA)).toBe(true);
        mkdirSync(join(repoA, ".codex"));
        writeFileSync(join(repoA, ".codex", "config.toml"), 'approvals_reviewer = "user"\n');
        expect(autoReviewIn(repoA)).toBe(false);
        expect(autoReviewIn(repoB)).toBe(true);
      });

      it("with auto_review in force a PermissionRequest is not queued; with a human reviewer it is", async () => {
        const { consent } = enableProject(repoA);
        mkdirSync(codexDir(), { recursive: true });
        const permission = loadRaw("t4-permission").find((r) => r.hook_event_name === "PermissionRequest")!;
        writeFileSync(configFile(), 'approvals_reviewer = "auto_review"\n');
        await handleCodexHook(JSON.stringify({ ...permission, cwd: repoA }));
        expect(readEvents(consent.project_id).events.filter((e) => e.event === "input.requested")).toHaveLength(0);
        writeFileSync(configFile(), 'approvals_reviewer = "user"\n');
        await handleCodexHook(JSON.stringify({ ...permission, cwd: repoA }));
        expect(readEvents(consent.project_id).events.filter((e) => e.event === "input.requested")).toHaveLength(1);
      });
    });
  });

  describe("the hook as Codex runs it: the shim, as a process", () => {
    const run = (input: string) => {
      const r = spawnSync(process.execPath, [codexShimPath()], { input, env: { ...process.env, HOME: env.home, AHOOD_TRACKER_HOME: process.env.AHOOD_TRACKER_HOME }, encoding: "utf-8", timeout: 15_000 });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };

    it("exits 0 and prints nothing for bad input, for a project that did not opt in, and for a consented one", () => {
      const { consent } = enableProject(repoA);
      codexAdapter.installCapture(repoA);
      const quiet = { status: 0, stdout: "", stderr: "" };
      expect(run("")).toEqual(quiet);
      expect(run("}{ not json")).toEqual(quiet);
      expect(run(JSON.stringify({ ...loadRaw("t1-edit-permission")[0], cwd: repoB }))).toEqual(quiet);
      expect(readEvents(consent.project_id).events).toHaveLength(0);
      expect(run(JSON.stringify({ ...loadRaw("t1-edit-permission")[0], cwd: repoA }))).toEqual(quiet);
      expect(readEvents(consent.project_id).events.map((e) => e.event)).toEqual(["session.started"]);
    });

    it("in a folder without consent it queues nothing; the only trace is the not-tracked note", () => {
      const home = process.env.AHOOD_TRACKER_HOME!;
      // The shim and its copy have to exist for the hook to run; the tracker home holds nothing else afterwards.
      enableProject(repoA);
      codexAdapter.installCapture(repoA);
      const before = listFiles(home);
      expect(run(JSON.stringify({ ...loadRaw("t1-edit-permission")[0], cwd: repoB }))).toMatchObject({ status: 0, stdout: "" });
      expect(listFiles(home).filter((f) => !before.includes(f))).toEqual(["skipped.json"]);
    });

    it("a shim whose pointer is gone does nothing and exits 0", () => {
      enableProject(repoA);
      codexAdapter.installCapture(repoA);
      writeFileSync(codexPointerPath(), "/nonexistent/entry.js\n");
      expect(run(JSON.stringify({ ...loadRaw("t1-edit-permission")[0], cwd: repoA }))).toEqual({ status: 0, stdout: "", stderr: "" });
    });
  });
});
