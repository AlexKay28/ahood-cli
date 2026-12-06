import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SUBPROCESS_TEST_TIMEOUT } from "./helpers/subprocess-timeout.js";

vi.setConfig({ testTimeout: SUBPROCESS_TEST_TIMEOUT, hookTimeout: SUBPROCESS_TEST_TIMEOUT });

// Mocked so the "invokes the underlying handler" test below can assert on
// call args without hitting the network. Other exports of add.js are kept
// real via importOriginal, in case anything besides index.ts ever needs them.
vi.mock("../src/commands/add.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/commands/add.js")>();
  return { ...actual, add: vi.fn(async () => {}) };
});

// Mocked so the "agent outdated forces --dry-run" test below can assert on call
// args without hitting the network or touching a lockfile.
vi.mock("../src/commands/update.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/commands/update.js")>();
  return { ...actual, update: vi.fn(async () => {}) };
});

// ahood#1552 step 5: so the "hidden refresh command"/"notifier runs after a
// successful command" tests below (in-process, like dispatchGroup/
// dispatchSnap's own) can assert on main()'s wiring without touching the
// network or a real cache file.
vi.mock("../src/update-notifier.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/update-notifier.js")>();
  return { ...actual, performRefresh: vi.fn(async () => {}), maybeNotifyUpdate: vi.fn() };
});

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(here, "..", "dist", "index.js");

// These four scenarios are exercised against the real *built* CLI
// (dist/index.js), rather than by importing src/index.ts in-process,
// because what's being verified is genuinely observable process behavior --
// stdout/stderr text and the process exit code -- not an internal call.
function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
    return { stdout, stderr: "", status: 0 };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; status?: number | null };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", status: e.status ?? 1 };
  }
}

describe("ahood skill dispatch (built CLI)", () => {
  it("`ahood skill` with no args prints the skill group help and exits 0", () => {
    const { stdout, status } = runCli(["skill"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood skill -- manage skills in the ahood registry");
    expect(stdout).toContain("ahood skill search");
  });

  it("`ahood skill badverb` prints 'Unknown skill command', a did-you-mean, and exits 2", () => {
    const { stderr, status } = runCli(["skill", "badverb"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Unknown skill command: badverb");
    expect(stderr).toContain("Run `ahood skill --help` for a list of commands.");
  });

  it("`ahood skill search --help` prints that command's specific help, not the group help", () => {
    const { stdout, status } = runCli(["skill", "search", "--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood skill search <query>");
    expect(stdout).toContain("Flags:");
    expect(stdout).not.toContain("ahood skill -- manage skills in the ahood registry");
  });

  it("`ahood search` (old flat form) is now an unknown top-level command, suggesting `ahood skill search`", () => {
    const { stderr, status } = runCli(["search", "pdf"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Unknown command: search");
    expect(stderr).toContain("Did you mean 'ahood skill search'?");
  });
});

describe("ahood group dispatch (built CLI)", () => {
  it("`ahood group` with no args prints the group help and exits 0", () => {
    const { stdout, status } = runCli(["group"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood group -- create private groups");
    expect(stdout).toContain("ahood group create");
  });

  it("`ahood group badverb` prints 'Unknown group command', a did-you-mean, and exits 2", () => {
    const { stderr, status } = runCli(["group", "badverb"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Unknown group command: badverb");
    expect(stderr).toContain("Run `ahood group --help` for a list of commands.");
  });

  it("`ahood group create --help` prints that command's specific help, not the group help", () => {
    const { stdout, status } = runCli(["group", "create", "--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood group create <name>");
    expect(stdout).not.toContain("ahood group -- create private groups");
  });

  it("`ahood group` is registered alongside `ahood skill` at the top level", () => {
    const { stdout, status } = runCli(["--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood group <command>");
  });
});

describe("ahood snap dispatch (built CLI)", () => {
  it("`ahood snap` with no args prints the snap help and exits 0", () => {
    const { stdout, status } = runCli(["snap"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood snap -- capture and search private, session-scoped notes");
    expect(stdout).toContain("ahood snap create");
  });

  it("`ahood snap badverb` prints 'Unknown snap command', a did-you-mean, and exits 2", () => {
    const { stderr, status } = runCli(["snap", "badverb"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Unknown snap command: badverb");
    expect(stderr).toContain("Run `ahood snap --help` for a list of commands.");
  });

  it("`ahood snap show --help` prints that command's specific help, not the group help", () => {
    const { stdout, status } = runCli(["snap", "show", "--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood snap show <id>");
    expect(stdout).not.toContain("ahood snap -- capture and search private, session-scoped notes");
  });

  it("`ahood snap` is registered alongside `ahood skill`/`ahood group` at the top level", () => {
    const { stdout, status } = runCli(["--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood snap <command>");
  });
});

describe("plural kind alias (ahood-cli#190)", () => {
  // `ahood <kind>s` dispatches exactly as `ahood <kind>` would, for every
  // existing kind -- same group help, same unknown-verb error, same --help
  // interception path (the GROUP_COMMANDS check keys off the resolved
  // singular, not the literal word typed).
  for (const kind of ["skill", "agent", "mcp", "doc", "project"]) {
    it(`\`ahood ${kind}s\` prints the same group help as \`ahood ${kind}\``, () => {
      const plural = runCli([`${kind}s`]);
      const singular = runCli([kind]);
      expect(plural.status).toBe(singular.status);
      expect(plural.stdout).toBe(singular.stdout);
    });

    it(`\`ahood ${kind}s --help\` prints the same help as \`ahood ${kind} --help\` (not the generic top-level help)`, () => {
      const plural = runCli([`${kind}s`, "--help"]);
      const singular = runCli([kind, "--help"]);
      expect(plural.status).toBe(0);
      expect(plural.stdout).toBe(singular.stdout);
    });

    it(`an unknown verb under \`ahood ${kind}s\` fails exactly like under \`ahood ${kind}\``, () => {
      const plural = runCli([`${kind}s`, "badverb"]);
      const singular = runCli([kind, "badverb"]);
      expect(plural.status).toBe(2);
      expect(plural.stderr).toBe(singular.stderr);
    });
  }

  it("`ahood projects search ...` behaves identically to `ahood project search ...`", () => {
    const plural = runCli(["projects", "search", "--help"]);
    const singular = runCli(["project", "search", "--help"]);
    expect(plural.status).toBe(0);
    expect(plural.stdout).toBe(singular.stdout);
  });

  it("a genuine near-miss typo (`ahood projcts`) still gets the existing did-you-mean suggestion, not a false plural match", () => {
    const { stderr, status } = runCli(["projcts"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Unknown command: projcts");
    expect(stderr).toContain("Did you mean 'project'?");
  });

  it("no top-level command collides with a plural kind alias", async () => {
    const { COMMANDS } = await import("../src/index.js");
    // `status` (ahood#979) ends in "s" but its singular is no kind.
    const { isCliKind } = await import("../src/kinds.js");
    const collisions = Object.keys(COMMANDS).filter((name) => name.endsWith("s") && isCliKind(name.slice(0, -1)));
    expect(collisions).toEqual([]);
  });

  it("`ahood snaps`/`ahood groups` are not kind plurals and still fail as unknown commands (group/snap are entities, not kinds)", () => {
    for (const bad of ["snaps", "groups"]) {
      const { status, stderr } = runCli([bad]);
      expect(status).toBe(2);
      expect(stderr).toContain(`Unknown command: ${bad}`);
    }
  });
});

describe("invocation via a symlink (how npm's installed `ahood` bin actually works)", () => {
  // Regression test for a real incident: npm's installed bin is a symlink
  // to dist/index.js (`npm install -g` / npx both create one), not a copy.
  // Node resolves the symlink when computing import.meta.url but does NOT
  // resolve it in process.argv[1] -- an entrypoint guard that compares
  // those two raw strings (`import.meta.url === file://${process.argv[1]}`)
  // silently NEVER matches for any real npm-installed invocation, so
  // main() never ran: every command exited 0 with zero output. This test
  // invokes the built CLI through a real symlink, exactly reproducing how
  // npm links the `ahood` binary, so this class of bug can't ship silently
  // again -- runCli() above (invoking dist/index.js directly) cannot catch
  // it, since process.argv[1] equals import.meta.url's path exactly when
  // there's no symlink in between.
  it("prints real output when invoked through a symlink, not silently no-op", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ahood-symlink-test-"));
    const linkPath = path.join(dir, "ahood");
    try {
      symlinkSync(cliPath, linkPath);
      // Invoking `node <symlink>` (rather than executing the symlink
      // directly via its shebang) reproduces the identical argv[1]-vs-
      // import.meta.url mismatch without depending on the sandbox allowing
      // direct execution of a freshly created temp binary -- process.argv[1]
      // is the unresolved symlink path either way, which is the only thing
      // that matters for this regression.
      const stdout = execFileSync(process.execPath, [linkPath, "--version"], { encoding: "utf8" });
      expect(stdout.trim().length).toBeGreaterThan(0);
      expect(stdout).toMatch(/^@ahood\/cli \d+\.\d+\.\d+/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dispatchSkill (in-process)", () => {
  it("`ahood skill add ...` invokes the underlying add handler with the sliced args", async () => {
    const { add } = await import("../src/commands/add.js");
    const { dispatchSkill } = await import("../src/index.js");

    await dispatchSkill(["add", "alice/pdf-tools", "--json"]);

    expect(add).toHaveBeenCalledWith(["alice/pdf-tools", "--json"]);
  });

  it("`ahood agent outdated ...` reaches update()'s existing dry-run path by forcing --dry-run onto whatever args were given", async () => {
    const { update } = await import("../src/commands/update.js");
    const { dispatchAgent } = await import("../src/index.js");

    await dispatchAgent(["outdated", "alice/reviewer", "--json"]);

    expect(update).toHaveBeenCalledWith(["alice/reviewer", "--json", "--dry-run"], { noun: "agent", kind: "agent" });
  });

  it("`ahood agent outdated` with no args still forces --dry-run", async () => {
    const { update } = await import("../src/commands/update.js");
    const { dispatchAgent } = await import("../src/index.js");

    await dispatchAgent(["outdated"]);

    expect(update).toHaveBeenCalledWith(["--dry-run"], { noun: "agent", kind: "agent" });
  });

  // ahood#995: the legacy, cross-kind `ahood skill update`/`ahood skill
  // outdated` (deprecated in ahood#990) are removed: an unknown skill command,
  // exit 2, naming the top-level replacement -- and nothing runs.
  for (const [verb, replacement] of [
    ["update", "ahood sync"],
    ["outdated", "ahood status"],
  ]) {
    for (const extra of [[], ["--help"], ["alice/pdf-tools", "--dry-run"]]) {
      it(`\`ahood skill ${[verb, ...extra].join(" ")}\` is removed and points at \`${replacement}\``, async () => {
        const { update } = await import("../src/commands/update.js");
        vi.mocked(update).mockClear();
        const { dispatchSkill } = await import("../src/index.js");
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          throw new Error(`exit ${code}`);
        }) as never);

        await expect(dispatchSkill([verb, ...extra])).rejects.toThrow("exit 2");

        const err = errorSpy.mock.calls.map((c) => String(c[0])).join("\n");
        expect(err).toContain(`Unknown skill command: ${verb}`);
        expect(err).toContain(`use \`${replacement}\``);
        expect(err).not.toContain("Did you mean");
        expect(update).not.toHaveBeenCalled();
        expect(logSpy).not.toHaveBeenCalled();
        errorSpy.mockRestore();
        logSpy.mockRestore();
        exitSpy.mockRestore();
      });
    }
  }

  it("`ahood agent update` (kind-scoped, not legacy) still runs update() and prints nothing on stderr", async () => {
    const { update } = await import("../src/commands/update.js");
    const { dispatchAgent } = await import("../src/index.js");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await dispatchAgent(["update"]);

    expect(update).toHaveBeenCalledWith([], { noun: "agent", kind: "agent" });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("dispatchMcp (in-process)", () => {
  // ahood#995 / #1018: the one-release REMOVED_NOTICE for the old local stdio
  // server is gone too. Bare `ahood mcp` is the mcp group's help, like every
  // other noun; `ahood mcp serve` is an unknown mcp command.
  it("bare `ahood mcp` prints the mcp-kind help", async () => {
    const { dispatchMcp } = await import("../src/index.js");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await dispatchMcp([]);

    expect(String(logSpy.mock.calls[0]?.[0])).toContain("ahood mcp add <owner>/<server>");
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it("`ahood mcp serve` is an unknown mcp command, exit 2", async () => {
    const { dispatchMcp } = await import("../src/index.js");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);

    await expect(dispatchMcp(["serve"])).rejects.toThrow("exit 2");

    expect(errorSpy).toHaveBeenCalledWith("Unknown mcp command: serve");
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });
});

describe("dispatchGroup (in-process)", () => {
  it("`ahood group list ...` invokes the underlying handler with the sliced args", async () => {
    const { dispatchGroup, GROUP_VERBS } = await import("../src/index.js");
    const spy = vi.spyOn(GROUP_VERBS, "list").mockImplementation(async () => {});

    await dispatchGroup(["list", "--json"]);

    expect(spy).toHaveBeenCalledWith(["--json"]);
    spy.mockRestore();
  });
});

describe("dispatchSnap (in-process)", () => {
  it("`ahood snap list ...` invokes the underlying handler with the sliced args", async () => {
    const { dispatchSnap, SNAP_VERBS } = await import("../src/index.js");
    const spy = vi.spyOn(SNAP_VERBS, "list").mockImplementation(async () => {});

    await dispatchSnap(["list", "--json"]);

    expect(spy).toHaveBeenCalledWith(["--json"]);
    spy.mockRestore();
  });
});

describe("authHint (main()'s follow-up line on an auth failure)", () => {
  it("drops the AHOOD_TOKEN suggestion for the token group, which refuses API tokens by design", async () => {
    const { authHint } = await import("../src/index.js");
    const { ApiError } = await import("../src/http.js");
    expect(authHint("token", new ApiError(401, "Unauthorized"))).toBe("Run `ahood login` first.");
    expect(authHint("token", new ApiError(403, "requires a logged-in browser session"))).toBe("Run `ahood login` first.");
  });

  it("keeps the AHOOD_TOKEN suggestion elsewhere, the scope hint for scope 403s, and nothing for non-auth errors", async () => {
    const { authHint } = await import("../src/index.js");
    const { ApiError } = await import("../src/http.js");
    expect(authHint("whoami", new ApiError(401, "Unauthorized"))).toBe("Run `ahood login` first (or set AHOOD_TOKEN).");
    expect(authHint("status", new ApiError(403, "This token's scopes do not include 'read'"))).toMatch(/missing a scope/);
    expect(authHint("token", new ApiError(404, "Not found"))).toBeNull();
    expect(authHint("token", new Error("boom"))).toBeNull();
  });
});

// ahood#1552 step 5: main()'s own wiring for the passive update notifier --
// the hidden background-refresh subcommand, and the post-success call
// every other command gets. update-notifier.ts's own test file covers the
// notifier's actual logic (cache, suppression, wording); this is only
// "does main() call the right thing, with the right argument".
describe("main() -- update notifier wiring (in-process)", () => {
  it("the hidden __update-check-refresh subcommand calls performRefresh with its argument and returns before any normal dispatch", async () => {
    const { main } = await import("../src/index.js");
    const { performRefresh, maybeNotifyUpdate } = await import("../src/update-notifier.js");
    const refreshSpy = vi.mocked(performRefresh);
    const notifySpy = vi.mocked(maybeNotifyUpdate);
    refreshSpy.mockClear();
    notifySpy.mockClear();
    const originalArgv = process.argv;
    process.argv = [originalArgv[0], originalArgv[1], "__update-check-refresh", "/tmp/update-check.json"];
    try {
      await main();
    } finally {
      process.argv = originalArgv;
    }
    expect(refreshSpy).toHaveBeenCalledWith("/tmp/update-check.json");
    // Never the ambient post-command notice too -- this path returns before it.
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it("calls maybeNotifyUpdate once, with this invocation's --json flag, after a command succeeds", async () => {
    const { main } = await import("../src/index.js");
    const { add } = await import("../src/commands/add.js");
    const { maybeNotifyUpdate } = await import("../src/update-notifier.js");
    const notifySpy = vi.mocked(maybeNotifyUpdate);
    notifySpy.mockClear();
    vi.mocked(add).mockResolvedValueOnce(undefined);
    const originalArgv = process.argv;
    process.argv = [originalArgv[0], originalArgv[1], "skill", "add", "alice/foo"];
    try {
      await main();
    } finally {
      process.argv = originalArgv;
    }
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith({ json: false });
  });

  it("skips the generic post-command call for `status` (it calls the richer version itself -- see status.test.ts)", async () => {
    // Pure string-comparison check on main()'s own guard, not a real
    // `status` run (which would hit the network) -- resolvedCommand is
    // just "status" either way, so this is enough to prove main() itself
    // takes the branch that skips its generic call.
    const indexSource = await import("node:fs").then((fs) => fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8"));
    expect(indexSource).toContain('if (resolvedCommand !== "status") maybeNotifyUpdate(');
  });
});

describe("ahood task dispatch (built CLI)", () => {
  it("`ahood task` prints the task help and exits 0", () => {
    const { stdout, status } = runCli(["task"]);
    expect(status).toBe(0);
    expect(stdout).toContain("ahood task new");
    expect(stdout).toContain("ahood task drop");
  });

  it("`ahood task badverb` exits 2 with a did-you-mean", () => {
    const { stderr, status } = runCli(["task", "shw"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Unknown task command: shw");
    expect(stderr).toContain("Did you mean 'show'?");
  });

  it("`ahood task done --help` prints that command's help, and the top-level help lists task", () => {
    expect(runCli(["task", "done", "--help"]).stdout).toContain("ahood task done <id>");
    expect(runCli(["--help"]).stdout).toContain("ahood task <command>");
  });
});
