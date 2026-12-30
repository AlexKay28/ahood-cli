// applyChanges checks, before it writes anything, that every file of the set is still what was read when the change was
// computed (ahood ADR 0015, section 8 and Q8): an edit made while the question was open is never replaced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../src/confirm.js", async (orig) => ({
  ...(await orig<typeof import("../src/confirm.js")>()),
  isInteractive: vi.fn(() => true),
  confirm: vi.fn(async () => false),
  confirmYesNo: vi.fn(async () => true),
  askLine: vi.fn(async () => ""),
}));

import { confirmYesNo } from "../src/confirm.js";
import { applyChanges, type FileChange } from "../src/setup/file-changes.js";
import { setup } from "../src/setup/setup-command.js";
import { fakeCodex, fakeOpencode, fakeRunner, listFiles, setupHomeEnv } from "./helpers/harness-env.js";
import { captureConsole } from "./helpers/me-env.js";

let env: ReturnType<typeof setupHomeEnv>;
beforeEach(() => {
  env = setupHomeEnv();
});
afterEach(() => env.restore());

const opts = { dryRun: false, stamp: "s" };

describe("applyChanges", () => {
  const path = (name: string) => join(env.home, name);
  /** a: update, b: create, c: delete; as planned on the files as they are now. */
  const plan = (): FileChange[] => {
    writeFileSync(path("a"), "a1");
    writeFileSync(path("c"), "c1");
    return [
      { path: path("a"), before: "a1", after: "a2", what: "a" },
      { path: path("b"), before: null, after: "b2", what: "b" },
      { path: path("c"), before: "c1", after: null, what: "c" },
    ];
  };

  it("writes nothing of the set, backups included, when one file is no longer what was read, and names it", () => {
    for (const [name, change] of [
      ["a", () => writeFileSync(path("a"), "edited")],
      ["a", () => rmSync(path("a"))],
      ["b", () => writeFileSync(path("b"), "appeared")],
      ["c", () => writeFileSync(path("c"), "edited")],
      ["c", () => rmSync(path("c"))],
    ] as const) {
      const changes = plan();
      change();
      const before = listFiles(env.home).map((f) => [f, readFileSync(path(f), "utf-8")]);
      expect(() => applyChanges(changes, opts)).toThrow(`~/${name} changed after`);
      expect(listFiles(env.home).map((f) => [f, readFileSync(path(f), "utf-8")])).toEqual(before);
      rmSync(path("b"), { force: true });
    }
  });

  it("names every file that changed", () => {
    const changes = plan();
    writeFileSync(path("a"), "edited");
    writeFileSync(path("b"), "appeared");
    expect(() => applyChanges(changes, opts)).toThrow(/~\/a, ~\/b changed after/);
  });

  it("writes the set when nothing changed; a file it would leave alone does not matter", () => {
    const changes = [...plan(), { path: path("d"), before: "d1", after: "d1", what: "d" }];
    writeFileSync(path("d"), "edited");
    applyChanges(changes, opts);
    expect(readFileSync(path("a"), "utf-8")).toBe("a2");
    expect(readFileSync(path("b"), "utf-8")).toBe("b2");
    expect(existsSync(path("c"))).toBe(false);
    expect(readFileSync(path("d"), "utf-8")).toBe("edited");
  });
});

describe("ahood setup", () => {
  it("keeps an edit made while its question was open, runs no command for that harness, and goes on with the next", async () => {
    const io = captureConsole();
    process.env.AHOOD_TOKEN = "t"; // no login question
    const config = join(env.home, ".codex", "config.toml");
    mkdirSync(join(env.home, ".codex"));
    writeFileSync(config, 'model = "a"\n');
    const runner = fakeRunner({ codex: fakeCodex().bin, opencode: fakeOpencode() });
    vi.mocked(confirmYesNo).mockImplementationOnce(async () => {
      writeFileSync(config, 'model = "b"\n');
      return true;
    });
    try {
      await setup(["--no-store-token"]);
      expect(readFileSync(config, "utf-8")).toBe('model = "b"\n');
      expect(listFiles(join(env.home, ".codex"))).toEqual(["config.toml"]);
      expect(io.stderr()).toMatch(/Codex: refused -- ~\/\.codex\/config\.toml changed after .*nothing was written/);
      expect(runner.calls.filter((c) => c.args.includes("add") || c.args.includes("upgrade"))).toEqual([]);
      expect(existsSync(join(env.home, ".config", "opencode", "opencode.json"))).toBe(true);
      expect(process.exitCode).toBe(1);
    } finally {
      runner.restore();
    }
  });
});
