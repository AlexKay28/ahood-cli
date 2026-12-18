import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { track } from "../../src/commands/track.js";
import { disableProject, enableProject, setPaused } from "../../src/tracker/consent.js";
import { handleClaudeHook } from "../../src/tracker/adapters/claude-hook.js";
import { handleCodexHook } from "../../src/tracker/adapters/codex-hook.js";
import { trackingChecks } from "../../src/tracker/doctor.js";
import { recordEvent } from "../../src/tracker/record.js";
import { describeNotTracked, noteSkippedRoot, notTrackedRoots, readSkipped, skippedFile, SKIPPED_CAP } from "../../src/tracker/skipped.js";
import { trackerHome } from "../../src/tracker/paths.js";
import { tempTrackerHome } from "./helpers.js";

// ahood#2176: a hook that skips for missing consent leaves a local note, so a session going untracked is not silent.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("folders skipped for missing consent", () => {
  const saved = { home: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd() };
  let enabledRepo: string;
  let otherRepo: string;
  let out: string[];

  const newRepo = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ahood-skipped-repo-")));
    mkdirSync(join(dir, ".git"));
    return dir;
  };
  const claudeInput = (cwd: string) => JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd, prompt_id: "p1" });

  beforeEach(() => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    enabledRepo = newRepo();
    otherRepo = newRepo();
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(saved.cwd);
    if (saved.home === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved.home;
  });

  describe("recording", () => {
    it("a Claude hook skipped for no consent writes an entry and counts repeats", async () => {
      enableProject(enabledRepo);
      expect(await handleClaudeHook(claudeInput(otherRepo), new Date("2026-12-18T10:00:00Z"))).toBe("skipped");
      expect(await handleClaudeHook(claudeInput(otherRepo), new Date("2026-12-18T11:00:00Z"))).toBe("skipped");
      expect(readSkipped()).toEqual([{ root: otherRepo, first_seen: "2026-12-18T10:00:00.000Z", last_seen: "2026-12-18T11:00:00.000Z", count: 2 }]);
    });

    it("a Codex hook and recordEvent skip the same way", async () => {
      enableProject(enabledRepo);
      expect(await handleCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: otherRepo }))).toBe("skipped");
      expect(readSkipped().map((r) => [r.root, r.count])).toEqual([[otherRepo, 1]]);
      expect(recordEvent(otherRepo, {})).toEqual({ status: "skipped", reason: "not_enabled" });
      expect(readSkipped().map((r) => r.count)).toEqual([2]);
    });

    it("a disabled project counts as not enabled", async () => {
      enableProject(otherRepo);
      enableProject(enabledRepo);
      disableProject(otherRepo, true);
      await handleClaudeHook(claudeInput(otherRepo));
      expect(readSkipped().map((r) => r.root)).toEqual([otherRepo]);
    });

    it("a paused project is never recorded", async () => {
      enableProject(enabledRepo);
      setPaused(enabledRepo, true);
      expect(await handleClaudeHook(claudeInput(enabledRepo))).toBe("skipped");
      expect(recordEvent(enabledRepo, {})).toEqual({ status: "skipped", reason: "paused" });
      expect(existsSync(skippedFile())).toBe(false);
    });

    it("an enabled project is never recorded", async () => {
      enableProject(enabledRepo);
      await handleClaudeHook(claudeInput(enabledRepo));
      expect(existsSync(skippedFile())).toBe(false);
    });

    it("on a machine that never opted in nothing is created", async () => {
      expect(await handleClaudeHook(claudeInput(otherRepo))).toBe("skipped");
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("the cap holds and the oldest entry is dropped", () => {
      enableProject(enabledRepo);
      for (let i = 0; i < SKIPPED_CAP + 5; i++) noteSkippedRoot(`/r/${i}`, new Date(Date.UTC(2026, 11, 1, 0, i)));
      const roots = readSkipped();
      expect(roots).toHaveLength(SKIPPED_CAP);
      expect(roots.some((r) => r.root === "/r/0")).toBe(false);
      expect(roots.some((r) => r.root === `/r/${SKIPPED_CAP + 4}`)).toBe(true);
    });

    it("never throws, whatever is in the way", () => {
      enableProject(enabledRepo);
      writeFileSync(skippedFile(), "{ not json");
      expect(() => noteSkippedRoot(otherRepo)).not.toThrow();
      expect(readSkipped().map((r) => r.root)).toEqual([otherRepo]);
      // the file's path is now a directory: the write fails, the hook does not
      mkdirSync(join(trackerHome(), "x"));
      process.env.AHOOD_TRACKER_HOME = join(trackerHome(), "x");
      mkdirSync(skippedFile(), { recursive: true });
      writeFileSync(join(trackerHome(), "consent.json"), "{}");
      expect(() => noteSkippedRoot(otherRepo)).not.toThrow();
    });
  });

  describe("clearing", () => {
    it("enabling a folder clears its entry and leaves the others", () => {
      enableProject(enabledRepo);
      noteSkippedRoot(otherRepo);
      noteSkippedRoot("/elsewhere");
      enableProject(otherRepo);
      expect(readSkipped().map((r) => r.root)).toEqual(["/elsewhere"]);
    });
  });

  describe("reporting", () => {
    it("lists roots seen within 7 days that are still not enabled, newest first", () => {
      enableProject(enabledRepo);
      const now = new Date("2026-12-18T12:00:00Z");
      noteSkippedRoot("/old", new Date(now.getTime() - 8 * DAY));
      noteSkippedRoot("/a", new Date(now.getTime() - 5 * HOUR));
      noteSkippedRoot("/b", new Date(now.getTime() - 2 * HOUR));
      noteSkippedRoot(enabledRepo, new Date(now.getTime() - HOUR));
      expect(notTrackedRoots(now).map((r) => r.root)).toEqual(["/b", "/a"]);
    });

    it("describes a root with its age and hook count", () => {
      const now = new Date("2026-12-18T12:00:00Z");
      const r = { root: "/p", first_seen: "2026-12-18T09:00:00Z", last_seen: "2026-12-18T10:00:00Z", count: 14 };
      expect(describeNotTracked(r, now)).toBe("/p (last 2h ago, 14 hooks)");
      expect(describeNotTracked({ ...r, count: 1 }, now)).toBe("/p (last 2h ago, 1 hook)");
    });

    it("`ahood track status` lists them with the enable hint, and --json carries them", async () => {
      enableProject(enabledRepo);
      noteSkippedRoot(otherRepo);
      process.chdir(enabledRepo);
      await track(["status"]);
      const text = out.join("\n");
      expect(text).toContain("Not tracked (no consent)");
      expect(text).toContain(`${otherRepo} (last just now, 1 hook)`);
      expect(text).toContain("ahood track enable --local");
      out.length = 0;
      await track(["status", "--json"]);
      expect(JSON.parse(out[out.length - 1]).not_tracked.map((r: { root: string }) => r.root)).toEqual([otherRepo]);
    });

    it("`ahood track status` says nothing about it when there is nothing", async () => {
      enableProject(enabledRepo);
      process.chdir(enabledRepo);
      await track(["status"]);
      expect(out.join("\n")).not.toContain("Not tracked");
    });

    it("`ahood doctor` warns with the folder and the hint, and is quiet once enabled", () => {
      enableProject(enabledRepo);
      noteSkippedRoot(otherRepo);
      const row = trackingChecks().find((c) => c.name === "untracked sessions");
      expect(row).toMatchObject({ status: "warn" });
      expect(row!.detail).toContain(otherRepo);
      expect(row!.detail).toContain("ahood track enable --local");
      enableProject(otherRepo);
      expect(trackingChecks().find((c) => c.name === "untracked sessions")).toBeUndefined();
    });
  });

  it("the note is the only thing a skip writes", async () => {
    enableProject(enabledRepo);
    const before = readFileSync(join(trackerHome(), "consent.json"), "utf-8");
    await handleClaudeHook(claudeInput(otherRepo));
    expect(readFileSync(join(trackerHome(), "consent.json"), "utf-8")).toBe(before);
    expect(existsSync(join(trackerHome(), "queue"))).toBe(false);
  });
});
