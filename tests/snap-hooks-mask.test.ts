// The failed commands that failure-flag.mjs keeps for a drift snap are masked before they are written and again when they
// are read, in files only the user can read.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_PLUGIN_DIR } from "../src/setup/templates/claude-plugin.js";

const ROOT = join(import.meta.dirname, "..");
const HOOKS = join(ROOT, CLAUDE_PLUGIN_DIR, "hooks");
const S = "Zq7mXw2Lp9Rt";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ahood-snap-mask-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `data` null: Claude Code gave no CLAUDE_PLUGIN_DATA, so the state goes under the temp folder. */
function hook(script: string, input: unknown, data: string | null = dir) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", TMPDIR: dir, AHOOD_SNAP_HOOK: "1", ...(data === null ? {} : { CLAUDE_PLUGIN_DATA: data }) };
  const run = spawnSync(process.execPath, [join(HOOKS, script)], { input: JSON.stringify(input), env, encoding: "utf-8" });
  expect([run.status, run.stderr]).toEqual([0, ""]);
  return run.stdout;
}
const fail = (command: string, data?: string | null) =>
  hook("failure-flag.mjs", { session_id: "s1", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command }, error: "x" }, data);
const stop = (data?: string | null) => hook("snap-prompt.mjs", { session_id: "s1", hook_event_name: "Stop", stop_hook_active: false }, data);
const own = (folder: string) => writeFileSync(join(folder, "session-s1.json"), JSON.stringify({ owned: [{ ref: "me/builder", needles: ["npm run build:docs"] }] }));
const kept = (folder: string) => readFileSync(join(folder, "failures-s1.json"), "utf-8");

describe("failed commands kept for snap suggestions", () => {
  it.each([
    `PGPASSWORD=${S} npm run build:docs`,
    `npm run build:docs --password ${S}`,
    `curl -H "Authorization: Bearer ${S}" x && npm run build:docs`,
    `npm run build:docs https://me:${S}@host/x`,
    `npm run build:docs ghp_${S}${S}`,
  ])("%j is counted, and kept and repeated without its secret", (command) => {
    own(dir);
    fail(command);
    fail(command);
    expect(JSON.parse(kept(dir))["me/builder"].count).toBe(2);
    const reason = JSON.parse(stop()).reason;
    expect(reason).toContain("npm run build:docs");
    for (const text of [kept(dir), reason]) {
      expect(text).toContain("[removed]");
      expect(text).not.toContain(S);
    }
  });

  it("are masked before they are cut, so a secret across the cut leaves no half", () => {
    own(dir);
    const command = `npm run build:docs ${"x ".repeat(44)} ghp_${S}${S}`;
    expect(command.slice(0, 120)).toContain("ghp_Zq7m");
    fail(command);
    expect(kept(dir)).not.toContain("Zq7m");
  });

  it("are written for the user only, over an older file with wider permissions too", () => {
    own(dir);
    writeFileSync(join(dir, "failures-s1.json"), "{}");
    chmodSync(join(dir, "failures-s1.json"), 0o664);
    fail("npm run build:docs");
    expect(statSync(join(dir, "failures-s1.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.includes("tmp-"))).toEqual([]);
  });

  it("from an older version are masked when they are read, and rewritten; those of other sessions are deleted", () => {
    own(dir);
    const cut = `PGPASSWORD=${S} npm run build:docs ${"y ".repeat(60)}`.slice(0, 116);
    const old = { "me/builder": { count: 5, samples: [`PGPASSWORD=${S} npm run build:docs`, `${cut} ghp`.padEnd(120, "Q")] } };
    for (const id of ["s1", "s0"]) writeFileSync(join(dir, `failures-${id}.json`), JSON.stringify(old), { mode: 0o664 });
    const reason = JSON.parse(stop()).reason;
    expect(reason).toContain("5 command(s)");
    expect(reason).toContain("npm run build:docs");
    for (const text of [reason, kept(dir)]) {
      expect(text).not.toContain(S);
      expect(text).not.toContain("ghpQ"); // the last word of a cut sample may be half a key
    }
    expect(statSync(join(dir, "failures-s1.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "failures-s0.json"))).toBe(false);
  });

  describe.skipIf(process.platform === "win32")("without CLAUDE_PLUGIN_DATA", () => {
    const uid = process.getuid?.();
    const fallback = () => join(dir, `ahood-snap-hook-${uid}`);

    it("go into a private folder of this user, and what an older version left in the shared one is deleted", () => {
      mkdirSync(join(dir, "ahood-snap-hook"));
      writeFileSync(join(dir, "ahood-snap-hook", "failures-s0.json"), JSON.stringify({ a: { count: 1, samples: [S] } }));
      hook("correction-flag.mjs", { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "No, that's wrong" }, null);
      expect(statSync(fallback()).mode & 0o777).toBe(0o700);
      own(fallback());
      fail(`npm run build:docs --token ${S}`, null);
      expect(kept(fallback())).toContain("[removed]");
      expect(statSync(join(fallback(), "failures-s1.json")).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dir, "ahood-snap-hook", "failures-s0.json"))).toBe(false);
    });

    it("are not kept in a folder that is open to others or is a link", () => {
      mkdirSync(fallback());
      chmodSync(fallback(), 0o777);
      own(fallback());
      fail("npm run build:docs", null);
      expect(existsSync(join(fallback(), "failures-s1.json"))).toBe(false);
      rmSync(fallback(), { recursive: true });
      const elsewhere = join(dir, "elsewhere");
      mkdirSync(elsewhere, { mode: 0o700 });
      own(elsewhere);
      symlinkSync(elsewhere, fallback());
      fail("npm run build:docs", null);
      expect(existsSync(join(elsewhere, "failures-s1.json"))).toBe(false);
    });
  });
});

it("hooks/mask.mjs is the compiled src/mask.ts (run `npm run sync-plugin`)", () => {
  const text = readFileSync(join(HOOKS, "mask.mjs"), "utf-8");
  expect(text.slice(text.indexOf("\n") + 1)).toBe(readFileSync(join(ROOT, "dist", "mask.js"), "utf-8"));
  expect(text.split("\n")[0]).toMatch(/^\/\/ Generated from src\/mask\.ts/);
  expect(text).not.toMatch(/^import /m);
});
