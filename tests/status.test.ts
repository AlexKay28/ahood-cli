import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { status, toRow, loadStatusRows, type ServerStatus } from "../src/commands/status.js";
import { installedPathFor, recordInstall, updateInstalled } from "../src/installed.js";
import { ApiError } from "../src/http.js";
import { exitCodeFor } from "../src/exit-code.js";
import { json } from "./helpers/fake-registry.js";
import { captureConsole, setupEnv, statusFrom, stubMeApi } from "./helpers/me-env.js";

// ahood#1552 step 5 / ahood#1554 step 5: status.ts calls the shared
// notifier directly (with the server's own optional ahood.client/notices,
// fresher than the local npm-registry cache update-notifier.ts's own tests
// cover) -- mocked here so these tests assert on the call, not the
// notifier's internal logic.
vi.mock("../src/update-notifier.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/update-notifier.js")>();
  return { ...actual, maybeNotifyUpdate: vi.fn() };
});

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf-8"));

// Records an install and puts something at its path, as a real install would.
function seed(owner: string, slug: string, version: string, kind: "skill" | "agent" | "doc" = "skill") {
  recordInstall({ owner, slug, version, kind, checksum_sha256: "c" });
  const path = installedPathFor(kind, owner, slug);
  if (kind === "skill") mkdirSync(path, { recursive: true });
  else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
  }
}

describe("ahood status (ahood#979)", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  beforeEach(() => {
    env = setupEnv();
    io = captureConsole();
    stubMeApi(() => json({ error: "unexpected" }, 500));
  });
  afterEach(() => env.restore());

  it("with nothing installed, makes one best-effort call for consent/plan and still prints the empty state", async () => {
    const calls = stubMeApi(() => json({ error: "unexpected" }, 500));
    await status([]);
    expect(calls).toHaveLength(1);
    expect(io.stdout()).toContain("Nothing installed with ahood yet");
  });

  it("POSTs the lockfile as {installed: [{owner, slug, version}]}", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    seed("me", "my-agent", "2.0.0", "agent");
    const calls = stubMeApi(() => json(fixture("me-status.json")));
    await status(["--json"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].path).toBe("/api/v1/me/status");
    expect(calls[0].body).toEqual({
      installed: [
        { owner: "alice", slug: "pdf-tools", version: "1.0.0" },
        { owner: "me", slug: "my-agent", version: "2.0.0" },
      ],
    });
  });

  it("--json reports installed vs latest, update, pin and evolution per install (contract fixture)", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    seed("me", "my-agent", "2.0.0", "agent");
    seed("bob", "gone", "0.1.0");
    updateInstalled((f) => void (f.items[0].pinned = "1.0.0"));
    stubMeApi(() => json(fixture("me-status.json")));
    await status(["--json"]);
    const out = JSON.parse(io.out[0]);
    expect(out.plan).toEqual({ evolution_available: true, consented: true });
    const [pdf, agent, gone] = out.items;
    expect(pdf).toMatchObject({
      owner: "alice", slug: "pdf-tools", kind: "skill", installed_version: "1.0.0", latest_version: "1.1.0",
      update_available: true, pinned: "1.0.0", sync_target: null, status: "ok", is_owner: false, evolution: null,
    });
    expect(agent).toMatchObject({
      update_available: false, sync_target: null, is_owner: true,
      evolution: { enabled: true, promotion_mode: "review", probe_mode: "shadow", pending_proposals: 2 },
    });
    expect(gone).toMatchObject({ status: "not_found", latest_version: null, sync_target: null });
  });

  it("flags an install whose files were deleted by hand", async () => {
    recordInstall({ owner: "alice", slug: "pdf-tools", version: "1.0.0", kind: "skill", checksum_sha256: "c" });
    stubMeApi(() => json(fixture("me-status.json")));
    await status([]);
    expect(io.stdout()).toContain("files missing");
    expect(io.stdout()).not.toContain("Everything is up to date.");
    expect(io.stdout()).toContain("alice/pdf-tools: files missing from");
    expect(io.stdout()).toContain("reinstall with `ahood skill add alice/pdf-tools`");
  });

  it("prints a table, the update count, and own-artifact evolution with a review pointer", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    seed("me", "my-agent", "2.0.0", "agent");
    stubMeApi(() => json(fixture("me-status.json")));
    await status([]);
    const text = io.stdout();
    expect(text).toMatch(/alice\/pdf-tools\s+skill\s+1\.0\.0\s+1\.1\.0\s+update available/);
    expect(text).toContain("1 update(s) available -- run `ahood sync`");
    expect(text).toContain("me/my-agent: evolution on, review mode, probe shadow; 2 pending proposal(s)");
    expect(text).toContain("Run `ahood review`");
  });

  it("computes update_available per install, not per artifact", () => {
    const server = fixture("me-status.json") as ServerStatus;
    const item = { owner: "alice", slug: "pdf-tools", version: "1.1.0", kind: "skill" as const, installedPath: "/x", projectDir: "/", installedAt: "t" };
    expect(toRow(item, server.items[0])).toMatchObject({ update_available: false, sync_target: null });
    expect(toRow({ ...item, version: "1.0.0", pinned: "0.9.0" }, server.items[0])).toMatchObject({ sync_target: "0.9.0" });
  });

  it("imports the current project's legacy lockfile pins before asking", async () => {
    const { writeLockfileEntry } = await import("../src/lockfile.js");
    writeLockfileEntry(".claude/skills.lock.json", "alice/pdf-tools", { version: "1.0.0", checksum_sha256: "c" });
    const calls = stubMeApi(statusFrom({ "alice/pdf-tools": { kind: "skill", latest: "1.0.0" } }));
    await status(["--json"]);
    expect((calls[0].body as { installed: unknown[] }).installed).toEqual([{ owner: "alice", slug: "pdf-tools", version: "1.0.0" }]);
  });

  it("sends one request per 500 distinct artifacts", async () => {
    updateInstalled((f) => {
      for (let i = 0; i < 501; i++) {
        f.items.push({ owner: "o", slug: `s${i}`, version: "1.0.0", kind: "skill", installedPath: `/p/${i}`, projectDir: "/p", installedAt: "t" });
      }
    });
    const calls = stubMeApi(statusFrom({}));
    await status(["--json"]);
    expect(calls.map((c) => (c.body as { installed: unknown[] }).installed.length)).toEqual([500, 1]);
  });

  it("401 surfaces as an auth error (exit 4) so main() tells the user to log in", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json({ error: "Unauthorized" }, 401));
    const error = await status([]).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(exitCodeFor(error)).toBe(4);
  });

  it("403 on a token without 'read' carries the server's scope message", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json({ error: "This token's scopes do not include 'read'" }, 403));
    await expect(status([])).rejects.toMatchObject({ status: 403, message: "This token's scopes do not include 'read'" });
  });

  it("429 honours Retry-After and then succeeds", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    let n = 0;
    const calls = stubMeApi(() =>
      n++ === 0
        ? new Response(JSON.stringify({ error: "Too many" }), { status: 429, headers: { "Retry-After": "0" } })
        : json(fixture("me-status.json")),
    );
    await status(["--json"]);
    expect(calls).toHaveLength(2);
  });

  it("rejects unknown arguments", async () => {
    await expect(status(["--verbose"])).rejects.toThrow(/Unknown argument: --verbose/);
  });
});

// ahood-cli#1320 contract §5: the project lockfile entry's skillId is
// reconciled against the server's skill_id/canonical_owner every time
// loadStatusRows() runs (status, sync).
describe("skillId reconciliation (ahood-cli#1320 contract §5)", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  beforeEach(() => {
    env = setupEnv();
    io = captureConsole();
  });
  afterEach(() => env.restore());

  it("records a missing skillId onto the project lockfile entry the first time status sees it", async () => {
    const { writeLockfileEntry, readLockfile } = await import("../src/lockfile.js");
    seed("alice", "pdf-tools", "1.0.0");
    writeLockfileEntry(".claude/skills.lock.json", "alice/pdf-tools", { version: "1.0.0", checksum_sha256: "c" });
    stubMeApi(() =>
      json({
        items: [
          {
            owner: "alice", slug: "pdf-tools", installed_version: "1.0.0", status: "ok", kind: "skill",
            latest_version: "1.0.0", update_available: false, is_owner: false, skill_id: "skill-1",
          },
        ],
        plan: { evolution_available: true, consented: true },
      }),
    );

    await loadStatusRows();

    expect(readLockfile(".claude/skills.lock.json")["alice/pdf-tools"]).toEqual({
      version: "1.0.0", checksum_sha256: "c", skillId: "skill-1",
    });
  });

  it("warns and blocks sync_target when the recorded skillId disagrees with the server's", async () => {
    const { writeLockfileEntry, readLockfile } = await import("../src/lockfile.js");
    seed("alice", "pdf-tools", "1.0.0");
    writeLockfileEntry(".claude/skills.lock.json", "alice/pdf-tools", {
      version: "1.0.0", checksum_sha256: "c", skillId: "skill-OLD",
    });
    stubMeApi(() =>
      json({
        items: [
          {
            owner: "alice", slug: "pdf-tools", installed_version: "1.0.0", status: "ok", kind: "skill",
            latest_version: "2.0.0", update_available: true, is_owner: false, skill_id: "skill-NEW",
          },
        ],
        plan: { evolution_available: true, consented: true },
      }),
    );

    const { rows } = await loadStatusRows();

    expect(rows[0]).toMatchObject({ sync_target: null, skill_id_mismatch: true, update_available: true });
    expect(io.stderr()).toContain(
      "alice/pdf-tools now points to a different skill -- refusing to update; reinstall explicitly if intended",
    );
    // Untouched: no version bump, no skillId overwrite.
    expect(readLockfile(".claude/skills.lock.json")["alice/pdf-tools"]).toEqual({
      version: "1.0.0", checksum_sha256: "c", skillId: "skill-OLD",
    });
  });

  it("moves the lockfile entry to the canonical owner and prints a one-line notice", async () => {
    const { writeLockfileEntry, readLockfile } = await import("../src/lockfile.js");
    seed("alice", "pdf-tools", "1.0.0");
    writeLockfileEntry(".claude/skills.lock.json", "alice/pdf-tools", {
      version: "1.0.0", checksum_sha256: "c", skillId: "skill-1",
    });
    stubMeApi(() =>
      json({
        items: [
          {
            owner: "alice", slug: "pdf-tools", installed_version: "1.0.0", status: "ok", kind: "skill",
            latest_version: "1.0.0", update_available: false, is_owner: false, skill_id: "skill-1",
            canonical_owner: "alice2",
          },
        ],
        plan: { evolution_available: true, consented: true },
      }),
    );

    await loadStatusRows();

    const lockfile = readLockfile(".claude/skills.lock.json");
    expect(lockfile["alice/pdf-tools"]).toBeUndefined();
    expect(lockfile["alice2/pdf-tools"]).toEqual({ version: "1.0.0", checksum_sha256: "c", skillId: "skill-1" });
    // A notice, so stderr: stdout is the --json document's alone.
    expect(io.stderr()).toContain("alice/pdf-tools is now alice2/pdf-tools");
    expect(io.stdout()).not.toContain("is now");
  });

  // status --json and sync --json both run loadStatusRows(); the plugin's
  // SessionStart hook JSON.parses status's stdout, so the rename notice
  // must never land there.
  it.each([
    ["status --json", async () => (await import("../src/commands/status.js")).status(["--json"])],
    ["sync --dry-run --json", async () => (await import("../src/commands/sync.js")).sync(["--dry-run", "--json"])],
  ])("%s stdout stays one parseable document when an account was renamed", async (_name, run) => {
    const { writeLockfileEntry } = await import("../src/lockfile.js");
    seed("alice", "pdf-tools", "1.0.0");
    writeLockfileEntry(".claude/skills.lock.json", "alice/pdf-tools", {
      version: "1.0.0", checksum_sha256: "c", skillId: "skill-1",
    });
    stubMeApi(() =>
      json({
        items: [
          {
            owner: "alice", slug: "pdf-tools", installed_version: "1.0.0", status: "ok", kind: "skill",
            latest_version: "1.0.0", update_available: false, is_owner: false, skill_id: "skill-1",
            canonical_owner: "alice2",
          },
        ],
        plan: { evolution_available: true, consented: true },
      }),
    );

    await run();

    expect(() => JSON.parse(io.stdout())).not.toThrow();
    expect(io.stderr()).toContain("alice/pdf-tools is now alice2/pdf-tools");
  });
});

// ahood#1552 step 4: the server's optional `ahood` block on POST
// /api/v1/me/status (web origin/dev e6601682). Additive and absent from
// every fixture above, which already proves the older-server case
// (nothing crashes, nothing is printed).
describe("ahood.client (ahood#1552 step 5)", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  beforeEach(async () => {
    env = setupEnv();
    io = captureConsole();
    const { maybeNotifyUpdate } = await import("../src/update-notifier.js");
    vi.mocked(maybeNotifyUpdate).mockClear();
  });
  afterEach(() => env.restore());

  const AHOOD_BLOCK = {
    server: { version: "0.1.0+abc1234", sha: "abc1234", built_at: "2026-11-18T00:00:00.000Z" },
    client: { surface: "cli", version: "0.18.0", latest: "0.19.0", update_available: true, below_minimum: false, upgrade_command: "npx @ahood/cli@latest setup" },
  };

  it("--json passes ahood through verbatim, additive to the existing shape", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json({ ...fixture("me-status.json"), ahood: AHOOD_BLOCK }));
    await status(["--json"]);
    const out = JSON.parse(io.out[0]);
    expect(out.ahood).toEqual(AHOOD_BLOCK);
  });

  it("calls the shared notifier with belowMinimum/latest from ahood.client, and with --json's own flag", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json({ ...fixture("me-status.json"), ahood: { ...AHOOD_BLOCK, client: { ...AHOOD_BLOCK.client, below_minimum: true } } }));
    await status(["--json"]);
    const { maybeNotifyUpdate } = await import("../src/update-notifier.js");
    expect(maybeNotifyUpdate).toHaveBeenCalledWith({ json: true, belowMinimum: true, latest: "0.19.0" });
  });

  it("calls the notifier with undefined/undefined when the server sends no ahood block (older server)", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json(fixture("me-status.json")));
    await status([]);
    const { maybeNotifyUpdate } = await import("../src/update-notifier.js");
    expect(maybeNotifyUpdate).toHaveBeenCalledWith({ json: false, belowMinimum: undefined, latest: undefined });
  });
});

// ahood#1554 step 2: the server's optional top-level `notices[]` on the
// same response. Additive and absent from every fixture above.
describe("notices[] (ahood#1554 step 5)", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  beforeEach(() => {
    env = setupEnv();
    io = captureConsole();
  });
  afterEach(() => env.restore());

  const NOTICE = {
    id: "client-update-2026-11",
    kind: "client_update",
    severity: "action",
    message: "A newer ahood client is available.",
    action: { label: "Update", command: "npx @ahood/cli@latest setup" },
  };

  it("--json passes notices through verbatim, additive to the existing shape", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json({ ...fixture("me-status.json"), notices: [NOTICE] }));
    await status(["--json"]);
    const out = JSON.parse(io.out[0]);
    expect(out.notices).toEqual([NOTICE]);
  });

  it("prints the highest-severity notice on the human-readable path, after the table", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    const required = {
      id: "x",
      kind: "client_update",
      severity: "required",
      message: "Below the minimum supported version.",
      action: { label: "Update", command: "npx @ahood/cli@latest setup" },
    };
    stubMeApi(() => json({ ...fixture("me-status.json"), notices: [NOTICE, required] }));
    await status([]);
    expect(io.stderr()).toContain("ahood notice (required): Below the minimum supported version.");
    expect(io.stderr()).toContain("npx @ahood/cli@latest setup");
    expect(io.stderr()).not.toContain("A newer ahood client is available.");
  });

  it("prints nothing extra when notices is empty or absent", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json(fixture("me-status.json")));
    await status([]);
    expect(io.stderr()).toBe("");
  });

  it("never prints a notice line in --json mode", async () => {
    seed("alice", "pdf-tools", "1.0.0");
    stubMeApi(() => json({ ...fixture("me-status.json"), notices: [NOTICE] }));
    await status(["--json"]);
    expect(io.stderr()).toBe("");
  });
});
