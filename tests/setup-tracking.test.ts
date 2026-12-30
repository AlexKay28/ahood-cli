// Interactive `ahood setup` offers session tracking for the current project (ahood-cli#319). The default is no, --yes and a
// run without a terminal never turn it on, and nothing is written for tracking before the user agrees.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ui = vi.hoisted(() => ({ interactive: true, apply: true }));
vi.mock("../src/confirm.js", async (orig) => ({
  ...(await orig<typeof import("../src/confirm.js")>()),
  isInteractive: () => ui.interactive,
  confirm: vi.fn(async () => false),
  confirmYesNo: vi.fn(async () => ui.apply),
  askLine: vi.fn(async () => ""),
}));

import { confirm, PromptUnansweredError } from "../src/confirm.js";
import { track } from "../src/commands/track.js";
import { setup } from "../src/setup/setup-command.js";
import { consentFor, CONSENT_TEXT, disableProject, enableProject, SYNC_CONSENT_TEXT } from "../src/tracker/consent.js";
import { trackerHome } from "../src/tracker/paths.js";
import { fakeCodex, fakeOpencode, fakeRunner, listFiles, setupHomeEnv } from "./helpers/harness-env.js";
import { captureConsole } from "./helpers/me-env.js";

let env: ReturnType<typeof setupHomeEnv>;
let io: ReturnType<typeof captureConsole>;
let runner: ReturnType<typeof fakeRunner>;
let repo: string;
const saved = { cwd: process.cwd(), tracker: process.env.AHOOD_TRACKER_HOME };
const asked = () => vi.mocked(confirm).mock.calls.map(([question]) => question);
const hooks = () => join(env.home, ".codex", "hooks.json");
/** What tracking would leave behind: its own folder (under this test's HOME) and a hook in an agent's config. */
const expectNoTrace = () => {
  expect(existsSync(trackerHome())).toBe(false);
  expect(existsSync(hooks())).toBe(false);
};

beforeEach(() => {
  env = setupHomeEnv();
  delete process.env.AHOOD_TRACKER_HOME;
  process.env.AHOOD_TOKEN = "t"; // no login question
  io = captureConsole();
  runner = fakeRunner({ codex: fakeCodex().bin, opencode: fakeOpencode() });
  repo = realpathSync(mkdtempSync(join(tmpdir(), "ahood-319-")));
  mkdirSync(join(repo, ".git"));
  process.chdir(repo);
  ui.interactive = true;
  ui.apply = true;
  vi.mocked(confirm).mockImplementation(async () => false);
});
afterEach(() => {
  process.chdir(saved.cwd);
  runner.restore();
  env.restore();
  rmSync(repo, { recursive: true, force: true });
  if (saved.tracker !== undefined) process.env.AHOOD_TRACKER_HOME = saved.tracker;
});

describe("the offer", () => {
  it("comes last, once, with the words of `track enable` and of `track connect`, and changes nothing on a no", async () => {
    vi.mocked(confirm).mockImplementation(async () => {
      expectNoTrace(); // setup itself is done, tracking has written nothing
      expect(existsSync(join(env.home, ".codex", "config.toml"))).toBe(true);
      return false;
    });
    await setup(["--no-store-token"]);
    expect(asked()).toEqual([expect.stringMatching(/^Type yes to enable local tracking for this project/)]);
    const said = io.stderr();
    for (const line of [...CONSENT_TEXT, ...SYNC_CONSENT_TEXT.slice(0, 3)]) expect(said).toContain(line);
    expect(said).toContain(repo);
    expect(said).toMatch(/Codex: adds 5 hooks/);
    expect(said).toContain("`ahood track connect`");
    expect(said).toContain("`ahood track enable --local --no-capture` skips this"); // setup itself has no such flag
    expect(said).toMatch(/Tracking stays off.*`ahood track enable --local`/);
    expectNoTrace();
    expect(consentFor(repo)).toBeNull();
    expect(process.exitCode).toBe(0);
  });

  it("on a yes does what `track enable --local` does: local mode, consent recorded, capture set up", async () => {
    vi.mocked(confirm).mockImplementation(async () => true);
    await setup(["codex", "--no-store-token"]);
    expect(consentFor(repo)).toMatchObject({ enabled: true, mode: "local", consent_version: 1 });
    expect(readFileSync(hooks(), "utf-8")).toContain("ahood-codex-hook.mjs");
    expect(io.stdout()).toContain(`Local tracking is on for ${repo}`);
    expect(io.stdout()).toMatch(/Capture: {2}codex: 5 Codex hooks/);
  });

  it("an unanswered question is a no, and setup itself has succeeded", async () => {
    vi.mocked(confirm).mockRejectedValue(new PromptUnansweredError("x", "stdin closed"));
    await setup(["codex", "--no-store-token"]);
    expectNoTrace();
    expect(process.exitCode).toBe(0);
  });

  it("is made on a re-run that has nothing to change, too", async () => {
    await setup(["codex", "--no-store-token"]);
    await setup(["codex", "--no-store-token"]);
    expect(io.stdout()).toContain("Already set up");
    expect(asked()).toHaveLength(2);
    expectNoTrace();
  });
});

describe("no offer, and no trace of tracking", () => {
  it("with --yes, --dry-run, --remove, without a terminal, or when nothing was set up", async () => {
    await setup(["codex", "--yes", "--no-store-token"]);
    await setup(["codex", "--dry-run"]);
    await setup(["--remove", "codex"]);
    ui.apply = false;
    await setup(["codex", "--no-store-token"]);
    ui.interactive = false;
    await expect(setup(["codex", "--no-store-token"])).rejects.toThrow(/without consent/);
    await setup(["codex", "--yes", "--no-store-token"]);
    expect(asked()).toEqual([]);
    expectNoTrace();
  });

  it("where the user has decided before: tracking is on, or was turned off", async () => {
    enableProject(repo);
    const before = readFileSync(join(trackerHome(), "consent.json"), "utf-8");
    await setup(["codex", "--no-store-token"]);
    expect(readFileSync(join(trackerHome(), "consent.json"), "utf-8")).toBe(before);
    disableProject(repo, true);
    await setup(["codex", "--no-store-token"]);
    expect(consentFor(repo)?.enabled).toBe(false);
    expect(asked()).toEqual([]);
    expect(existsSync(hooks())).toBe(false);
  });

  it("where the consent file cannot be read: it is left as it is", async () => {
    mkdirSync(trackerHome(), { recursive: true });
    writeFileSync(join(trackerHome(), "consent.json"), "{ broken");
    await setup(["codex", "--no-store-token"]);
    expect(asked()).toEqual([]);
    expect(readFileSync(join(trackerHome(), "consent.json"), "utf-8")).toBe("{ broken");
    expect(listFiles(trackerHome())).toEqual(["consent.json"]);
  });

  it("in the home folder, which is no project: it only says how to turn tracking on in one", async () => {
    process.chdir(env.home);
    await setup(["codex", "--no-store-token"]);
    expect(asked()).toEqual([]);
    expect(io.stdout()).toMatch(/run `ahood track enable --local` in a project/);
    expectNoTrace();
  });
});

it("`ahood track enable --local` still asks its own question in its own words", async () => {
  await track(["enable", "--local"]);
  expect(asked()).toEqual(["Type yes to enable local tracking for this project: "]);
  expect(io.stderr()).toContain("Aborted. Tracking stays off.");
  expect(io.stderr()).not.toContain(SYNC_CONSENT_TEXT[0]);
  expectNoTrace();
});
