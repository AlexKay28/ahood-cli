import { describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SUBPROCESS_TEST_TIMEOUT } from "../helpers/subprocess-timeout.js";

vi.setConfig({ testTimeout: SUBPROCESS_TEST_TIMEOUT });

// ahood#2139 "done when": with tracking never enabled, an upgrade starts no
// process and writes no file. Checked on the built CLI, as a real subprocess,
// against a brand-new HOME with the default tracker location (no override).

const cli = resolve(__dirname, "..", "..", "dist", "index.js");

function run(args: string[], home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: undefined,
          AHOOD_TRACKER_HOME: undefined,
          AHOOD_TOKEN: "t",
          AHOOD_API_URL: "http://127.0.0.1:9",
          AHOOD_INSTALLED_FILE: join(home, "installed.json"),
          AHOOD_NO_UPDATE_CHECK: "1",
        } as NodeJS.ProcessEnv,
        encoding: "utf8",
      },
      (error, stdout, stderr) => done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

describe("upgrade safety: tracking never enabled", () => {
  it("no command creates the tracker folder or any file under the config home", async () => {
    const home = mkdtempSync(join(tmpdir(), "ahood-upgrade-"));
    const before = readdirSync(home).sort();
    for (const args of [
      ["--version"],
      ["help"],
      ["track"],
      ["track", "status", "--json"],
      ["track", "preview", "--json"],
      ["track", "pause"],
      ["track", "disable", "--json"],
      ["track", "connect"],
      ["activity"],
      ["activity", "--json"],
      ["activity", "show", "evt_1"],
      ["completion", "bash"],
    ]) {
      await run(args, home);
    }
    expect(existsSync(join(home, ".config", "ahood", "tracker"))).toBe(false);
    expect(readdirSync(home).sort()).toEqual(before);
  });

  it("doctor adds no tracking row and creates no tracker folder", async () => {
    // (doctor's own harness probe may create ~/.claude; that is not the tracker.)
    const home = mkdtempSync(join(tmpdir(), "ahood-upgrade-"));
    const r = await run(["doctor", "--offline", "--json"], home);
    const doc = JSON.parse(r.stdout) as { cli: { name: string }[] };
    expect(doc.cli.map((c) => c.name)).not.toContain("local tracking");
    expect(existsSync(join(home, ".config", "ahood", "tracker"))).toBe(false);
  });

  it("the local commands report what they are, with the documented exit codes", async () => {
    const home = mkdtempSync(join(tmpdir(), "ahood-upgrade-"));
    expect((await run(["track", "status", "--json"], home)).code).toBe(0);
    expect(JSON.parse((await run(["track", "status", "--json"], home)).stdout)).toMatchObject({ mode: "off" });
    expect((await run(["track", "connect"], home)).code).toBe(2);
    expect((await run(["track", "pause"], home)).code).toBe(2);
    expect((await run(["activity", "show", "evt_1", "--json"], home)).code).toBe(5);
    // enabling without consent in a pipe is refused and still leaves nothing behind
    const refused = await run(["track", "enable", "--local", "--yes"], home);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/--yes does not enable tracking/);
    expect(existsSync(join(home, ".config", "ahood", "tracker"))).toBe(false);
  });

  it("enable --consent then disable --delete-data returns the folder to holding no project data", async () => {
    const home = mkdtempSync(join(tmpdir(), "ahood-upgrade-"));
    const enabled = await run(["track", "enable", "--local", "--consent", "--json"], home);
    expect(enabled.code, enabled.stderr).toBe(0);
    expect(existsSync(join(home, ".config", "ahood", "tracker", "consent.json"))).toBe(true);
    const off = await run(["track", "disable", "--delete-data", "--json"], home);
    expect(JSON.parse(off.stdout)).toMatchObject({ disabled: true });
    const status = JSON.parse((await run(["track", "status", "--json"], home)).stdout);
    expect(status).toMatchObject({ mode: "off", consent: null });
  });
});
