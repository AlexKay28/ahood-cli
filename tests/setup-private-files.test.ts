// Two promises about files that hold a token: "user-only" is made true even when nothing else in the file changes, and
// taking the token out reaches the file a link leads to.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

vi.mock("../src/confirm.js", async (orig) => ({
  ...(await orig<typeof import("../src/confirm.js")>()),
  isInteractive: vi.fn(() => false),
}));

import { applyChanges, formatChanges } from "../src/setup/file-changes.js";
import { setup } from "../src/setup/setup-command.js";
import { fakeClaude, fakeCodex, fakeOpencode, fakeRunner, setupHomeEnv } from "./helpers/harness-env.js";
import { captureConsole } from "./helpers/me-env.js";

const TOKEN = "ahd_made_up_token_320";
let env: ReturnType<typeof setupHomeEnv>;
let io: ReturnType<typeof captureConsole>;
let runner: ReturnType<typeof fakeRunner>;
const mode = (path: string) => statSync(path).mode & 0o777;

beforeEach(() => {
  env = setupHomeEnv();
  io = captureConsole();
  process.env.AHOOD_TOKEN = TOKEN;
  runner = fakeRunner({ claude: fakeClaude().bin, codex: fakeCodex().bin, opencode: fakeOpencode() });
});
afterEach(() => {
  runner.restore();
  env.restore();
});

const FILES = {
  claude: () => join(env.home, ".claude", "settings.json"),
  codex: () => join(env.home, ".codex", "config.toml"),
  opencode: () => join(env.home, ".config", "opencode", "opencode.json"),
};

describe.each(["claude", "codex", "opencode"] as const)("%s", (id) => {
  it("--store-token closes a file that already holds the token and is readable by others", async () => {
    await setup([id, "--yes", "--store-token"]);
    const file = FILES[id]();
    const text = readFileSync(file, "utf-8");
    expect(text).toContain(TOKEN);
    chmodSync(file, 0o644);
    const files = readdirSync(dirname(file));
    await setup([id, "--dry-run", "--store-token"]);
    expect(mode(file)).toBe(0o644);
    expect(io.stdout()).toMatch(/would restrict +~\/.*user-only/);
    await setup([id, "--yes", "--store-token"]);
    expect(mode(file)).toBe(0o600);
    expect(readFileSync(file, "utf-8")).toBe(text);
    expect(readdirSync(file && dirname(file))).toEqual(files); // no backup of a file whose content did not change
    expect(io.stdout()).toMatch(/restricted +~\//);
  });

  it("--remove through a link takes the token out of the file it leads to, and keeps the link", async () => {
    const file = FILES[id]();
    const target = join(env.home, "dotfiles", `real-${id}`);
    mkdirSync(dirname(target));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(target, id === "codex" ? "" : "{}\n");
    symlinkSync(target, file);
    await setup([id, "--yes", "--store-token"]);
    expect(readFileSync(target, "utf-8")).toContain(TOKEN);
    await setup(["--remove", id, "--yes"]);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf-8")).not.toContain(TOKEN);
  });
});

describe("applyChanges, deleting through a link", () => {
  it("empties the file the link leads to, keeps both, and says so", () => {
    for (const [name, left] of [["hooks.json", "{}\n"], ["config.toml", ""]] as const) {
      const target = join(env.home, `target-${name}`);
      const link = join(env.home, name);
      writeFileSync(target, `token ${TOKEN}`);
      symlinkSync(target, link);
      const change = { path: link, before: `token ${TOKEN}`, after: null, what: "x", secrets: [TOKEN] };
      expect(formatChanges(applyChanges([change], { dryRun: true, stamp: "s" }), true)[0]).toMatch(/would update .*a link; the file it leads to is emptied, not deleted/);
      const [applied] = applyChanges([change], { dryRun: false, stamp: "s" });
      expect(applied.action).toBe("update");
      expect(readFileSync(target, "utf-8")).toBe(left);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(applied.backup!, "utf-8")).not.toContain(TOKEN);
    }
  });

  it("still deletes a plain file", () => {
    const file = join(env.home, "hooks.json");
    writeFileSync(file, "x");
    applyChanges([{ path: file, before: "x", after: null, what: "x" }], { dryRun: false, stamp: "s" });
    expect(existsSync(file)).toBe(false);
  });
});
