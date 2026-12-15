import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { track } from "../../src/commands/track.js";
import { fakeRunner } from "../helpers/harness-env.js";
import { parse } from "jsonc-parser";
import { claudeAdapter } from "../../src/tracker/adapters/claude.js";
import { CLAUDE_HOOK_EVENTS } from "../../src/tracker/adapters/claude-map.js";
import { HOOK_SHIM_SOURCE, hookPointerPath, hookShimPath, installHookRuntime, refreshHookRuntime } from "../../src/tracker/adapters/claude-runtime.js";
import { settingsPath, SettingsRefusedError, withCaptureEntries } from "../../src/tracker/adapters/claude-settings.js";
import { importClosure } from "../../src/tracker/worker.js";
import { consentFor, enableProject } from "../../src/tracker/consent.js";
import { readEvents } from "../../src/tracker/queue.js";
import { tempTrackerHome } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_HOOK = join(ROOT, "dist", "tracker", "adapters", "claude-hook-main.js");

let base: string;
let repo: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = { AHOOD_TRACKER_HOME: process.env.AHOOD_TRACKER_HOME, HOME: process.env.HOME };
  base = mkdtempSync(join(tmpdir(), "ahood-capture-"));
  process.env.AHOOD_TRACKER_HOME = join(base, "tracker");
  process.env.HOME = join(base, "home");
  repo = join(base, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  // Consent comes first, as in `track enable`; the settings written are the temp project's own, HOME is a temp dir.
  enableProject(repo);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(base, { recursive: true, force: true });
});

const settings = () => readFileSync(settingsPath(repo), "utf-8");
const handlersOf = (text: string, event: string) => (parse(text).hooks[event] as { hooks: { command: string; async?: boolean }[] }[]).flatMap((g) => g.hooks);
const backups = () => readdirSync(join(repo, ".claude")).filter((f) => f.includes(".ahood-backup-"));

describe.skipIf(!existsSync(DIST_HOOK))("installCapture / removeCapture", () => {
  it("writes one async handler per tracked event, all with the same stable command", () => {
    const r = claudeAdapter.installCapture(repo);
    expect(r).toMatchObject({ harness: "claude-code", changed: true, backup: null, error: null });
    const root = parse(settings());
    expect(Object.keys(root.hooks).sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort());
    const commands = new Set<string>();
    for (const event of CLAUDE_HOOK_EVENTS) {
      const hs = handlersOf(settings(), event);
      expect(hs).toHaveLength(1);
      expect(hs[0]).toMatchObject({ type: "command", async: true });
      commands.add(hs[0].command);
    }
    expect([...commands]).toEqual([`node "${hookShimPath()}"`]);
    expect(hookShimPath()).toBe(join(process.env.AHOOD_TRACKER_HOME!, "hooks", "ahood-claude-hook.mjs"));
    // no matcher: every tool, every event; and no option beyond the command, async and a timeout
    expect(JSON.stringify(root)).not.toMatch(/matcher/i);
    expect(Object.keys(root.hooks.UserPromptSubmit[0].hooks[0]).sort()).toEqual(["async", "command", "timeout", "type"]);
  });

  it("is idempotent: a second install changes nothing and writes no backup", () => {
    claudeAdapter.installCapture(repo);
    const first = settings();
    const again = claudeAdapter.installCapture(repo);
    expect(again.changed).toBe(false);
    expect(settings()).toBe(first);
    expect(backups()).toEqual([]);
    expect(claudeAdapter.inspectCapture(repo)).toMatchObject({ state: "not_firing", config_path: settingsPath(repo) });
  });

  it("keeps every other key, comment and hook, backs the file up first, and removes exactly what it added", () => {
    mkdirSync(join(repo, ".claude"), { recursive: true });
    const original = `{
  // my permissions
  "permissions": { "allow": ["Bash(npm test)"] },
  "env": { "FOO": "bar" },
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "node ~/snap.mjs" }] }],
    "Notification": [{ "matcher": "idle", "hooks": [{ "type": "command", "command": "notify-send hi" }] }]
  }
}
`;
    writeFileSync(settingsPath(repo), original);
    const r = claudeAdapter.installCapture(repo);
    expect(r.backup).not.toBeNull();
    expect(readFileSync(r.backup!, "utf-8")).toBe(original);
    const after = settings();
    expect(after).toContain("// my permissions");
    const root = parse(after);
    expect(root.permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(root.env).toEqual({ FOO: "bar" });
    expect(handlersOf(after, "Stop").map((h) => h.command)).toEqual(["node ~/snap.mjs", `node "${hookShimPath()}"`]);
    expect(root.hooks.Notification).toHaveLength(1);
    const removal = claudeAdapter.removeCapture(repo);
    expect(removal.changed).toBe(true);
    expect(parse(settings())).toEqual(parse(original));
    expect(settings()).toContain("// my permissions");
    expect(claudeAdapter.removeCapture(repo).changed).toBe(false);
  });

  it("a compact, comment-bearing, user-formatted file: our entries leave the user's text byte-identical, and removal restores it exactly (ahood#2153)", () => {
    mkdirSync(join(repo, ".claude"), { recursive: true });
    const original =
      '{"permissions":{"allow":["Bash(npm test)"]}, // mine\n' +
      '  "hooks":{"Stop":[{"hooks":[{"type":"command","command":"node ~/snap.mjs"}]}],\n' +
      '\t"PreToolUse":[ {"matcher":"Bash","hooks":[{"type":"command","command":"lint-guard"}]} ]},\n' +
      '  /* trailing */ "model":"x"}';
    writeFileSync(settingsPath(repo), original);
    claudeAdapter.installCapture(repo);
    const after = settings();
    // The user's own groups are still there as the exact bytes they wrote.
    expect(after).toContain('"Stop":[{"hooks":[{"type":"command","command":"node ~/snap.mjs"}]}');
    expect(after).toContain('"PreToolUse":[ {"matcher":"Bash","hooks":[{"type":"command","command":"lint-guard"}]}');
    expect(after).toContain('{"permissions":{"allow":["Bash(npm test)"]}, // mine\n');
    expect(after).toContain('/* trailing */ "model":"x"');
    expect(handlersOf(after, "Stop").map((h) => h.command)).toEqual(["node ~/snap.mjs", `node "${hookShimPath()}"`]);
    expect(claudeAdapter.removeCapture(repo).changed).toBe(true);
    expect(settings()).toBe(original);
  });

  it("removing from a file that held only our hooks deletes the file, after backing it up", () => {
    claudeAdapter.installCapture(repo);
    const removal = claudeAdapter.removeCapture(repo);
    expect(removal).toMatchObject({ changed: true });
    expect(existsSync(settingsPath(repo))).toBe(false);
    expect(existsSync(removal.backup!)).toBe(true);
  });

  it("refuses a file it cannot parse and leaves it alone", () => {
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(settingsPath(repo), '{ "hooks": { "Stop": [ ');
    expect(claudeAdapter.installCapture(repo)).toMatchObject({ changed: false, error: expect.stringContaining("not valid JSON") });
    expect(claudeAdapter.inspectCapture(repo).state).toBe("unavailable");
    expect(settings()).toBe('{ "hooks": { "Stop": [ ');
    expect(backups()).toEqual([]);
    expect(() => withCaptureEntries('{"hooks": []}', "x")).toThrow(SettingsRefusedError);
    expect(() => withCaptureEntries('{"hooks": {"Stop": {}}}', "x")).toThrow(SettingsRefusedError);
  });

  it("repairs a stale entry (no async, old command) and collapses duplicates, touching nothing else", () => {
    mkdirSync(join(repo, ".claude"), { recursive: true });
    const stale = (extra: Record<string, unknown> = {}) => ({ hooks: [{ type: "command", command: `node "/old/place/ahood-claude-hook.mjs"`, ...extra }] });
    writeFileSync(settingsPath(repo), JSON.stringify({ model: "x", hooks: { Stop: [stale(), stale(), { hooks: [{ type: "command", command: "mine" }] }], PreToolUse: [stale()] } }, null, 2));
    expect(claudeAdapter.inspectCapture(repo).state).toBe("not_installed");
    claudeAdapter.installCapture(repo);
    expect(handlersOf(settings(), "Stop").map((h) => h.command)).toEqual(["mine", `node "${hookShimPath()}"`]);
    expect(handlersOf(settings(), "PreToolUse")).toEqual([expect.objectContaining({ async: true, command: `node "${hookShimPath()}"` })]);
    expect(parse(settings()).model).toBe("x");
    expect(claudeAdapter.inspectCapture(repo).state).toBe("not_firing");
  });

  it("inspect reports a missing capture without creating anything", () => {
    expect(claudeAdapter.inspectCapture(repo)).toMatchObject({ harness: "claude-code", state: "not_installed" });
    expect(existsSync(join(repo, ".claude"))).toBe(false);
    expect(existsSync(hookShimPath())).toBe(false);
  });

  it("detect looks for the claude binary or its config folder (fake runner: nothing real is asked)", () => {
    const runner = fakeRunner({});
    try {
      expect(claudeAdapter.detect().detected).toBe(false); // temp HOME has no ~/.claude
      mkdirSync(join(process.env.HOME!, ".claude"), { recursive: true });
      expect(claudeAdapter.detect().detected).toBe(true);
    } finally {
      runner.restore();
    }
  });

  it("track enable and disable install and remove it through the registry, on a temp HOME and the fake runner", async () => {
    const runner = fakeRunner({ claude: () => "2.1.330 (Claude Code)" });
    const logs: string[] = [];
    const cwd = process.cwd();
    vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      process.chdir(repo);
      await track(["enable", "--local", "--consent", "--json"]);
      const enabled = JSON.parse(logs[logs.length - 1]);
      expect(enabled.capture).toMatchObject([{ harness: "claude-code", changed: true, error: null }]);
      expect(existsSync(settingsPath(repo))).toBe(true);
      expect(claudeAdapter.inspectCapture(repo).state).toBe("not_firing");
      await track(["status", "--json"]);
      expect(JSON.parse(logs[logs.length - 1]).capture).toContainEqual(expect.objectContaining({ harness: "claude-code", state: "not_firing" }));
      await track(["disable", "--json"]);
      expect(JSON.parse(logs[logs.length - 1]).capture).toMatchObject([{ harness: "claude-code", changed: true }]);
      expect(existsSync(settingsPath(repo))).toBe(false);
    } finally {
      process.chdir(cwd);
      runner.restore();
      vi.restoreAllMocks();
    }
  });
});

describe.skipIf(!existsSync(DIST_HOOK))("the stable hook path survives an upgrade", () => {
  it("the shim never changes; only the pointer and the copy do, and the settings are not touched", () => {
    claudeAdapter.installCapture(repo);
    const shim = readFileSync(hookShimPath(), "utf-8");
    const pointer = readFileSync(hookPointerPath(), "utf-8");
    const settingsBefore = settings();
    expect(shim).toBe(HOOK_SHIM_SOURCE);
    // The shim is what Claude's settings name: its bytes are pinned (hash taken from the release before ahood#2153).
    expect(createHash("sha256").update(shim).digest("hex")).toBe("26b0ffc32e5eb4f6a1541a60b764ccd222c978927a2e7a91a6cba3f111c17247");
    expect(shim).not.toMatch(/\d+\.\d+\.\d+/); // no version, no hash: byte-identical in every release

    // a "new release": the same dist with different hook code
    const dist2 = join(base, "dist2");
    cpSync(join(ROOT, "dist"), dist2, { recursive: true });
    appendFileSync(join(dist2, "tracker", "adapters", "claude-hook.js"), "\n// a later release\n");
    const upgraded = installHookRuntime(join(dist2, "tracker", "adapters", "claude-hook-main.js"));
    expect(upgraded?.copied).toBe(true);
    expect(readFileSync(hookShimPath(), "utf-8")).toBe(shim);
    expect(readFileSync(hookPointerPath(), "utf-8")).not.toBe(pointer);
    expect(readFileSync(hookPointerPath(), "utf-8").trim()).toBe(upgraded!.entry);
    expect(settings()).toBe(settingsBefore);
    expect(installHookRuntime(join(dist2, "tracker", "adapters", "claude-hook-main.js"))?.copied).toBe(false);
  });

  it("refresh does nothing where no capture was ever installed", () => {
    expect(refreshHookRuntime()).toBeNull();
    claudeAdapter.refresh!();
    expect(existsSync(hookShimPath())).toBe(false);
  });

  it("the copied hook needs no third-party package and carries the worker entry", () => {
    const { files, bare } = importClosure(DIST_HOOK);
    expect(bare).toEqual([]);
    expect(files.some((f) => f.endsWith("claude-map.js"))).toBe(true);
    const r = installHookRuntime()!;
    expect(existsSync(join(dirname(r.entry), "..", "worker-main.js"))).toBe(true);
  });

  it("runs end to end through the installed command: consent, queue, exit 0, no output", () => {
    const consent = consentFor(repo)!;
    claudeAdapter.installCapture(repo);
    const command = parse(settings()).hooks.UserPromptSubmit[0].hooks[0].command as string;
    const script = /^node "(.*)"$/.exec(command)![1];
    const run = (payload: Record<string, unknown>) =>
      spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: "sess-e2e", cwd: repo, ...payload }), encoding: "utf-8", env: { ...process.env }, timeout: 15000 });
    for (const r of [run({ hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: "never stored" }), run({ hook_event_name: "Stop", prompt_id: "p1", last_assistant_message: "never stored" })]) {
      expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
    }
    const events = readEvents(consent.project_id).events;
    expect(events.map((e) => e.event)).toEqual(["turn.started", "turn.ended"]);
    expect(JSON.stringify(events)).not.toContain("never stored");
  });
});
