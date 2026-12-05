// ahood-cli#287 (server ahood#1987): `structured.context` on `ahood snap create`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createSnap } from "../src/commands/snap.js";
import { MAX_MODEL_LENGTH, MAX_USED, parseUsedRef, sanitizeRemote } from "../src/session-context.js";
import { json } from "./helpers/fake-registry.js";
import { captureConsole, setupEnv } from "./helpers/me-env.js";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (...args: string[]) => execFileSync("git", args, { env: { ...process.env, ...GIT_ENV }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

describe("sanitizeRemote", () => {
  it.each([
    ["https://github.com/Acme/Repo.git", "github.com/acme/repo"],
    ["https://user:ghp_secret@github.com/acme/repo.git", "github.com/acme/repo"],
    ["https://token@github.com/acme/repo", "github.com/acme/repo"],
    ["git@github.com:acme/repo.git", "github.com/acme/repo"],
    ["ssh://git@gitlab.example.com:2222/group/sub/repo.git", "gitlab.example.com/group/sub/repo"],
    ["https://github.com/acme/repo.git?token=abc#frag", "github.com/acme/repo"],
  ])("%s -> %s", (raw, expected) => {
    const out = sanitizeRemote(raw);
    expect(out).toBe(expected);
    expect(out).not.toMatch(/secret|token|@|:\/\//);
  });

  it.each(["", "not a remote", "file:///srv/repo.git", "/local/path/repo", "https://github.com/onlyone"])("drops %j", (raw) => {
    expect(sanitizeRemote(raw)).toBeUndefined();
  });
});

describe("parseUsedRef", () => {
  it("takes owner/slug with an optional semver, and refuses anything else", () => {
    expect(parseUsedRef("alice/pdf", "--used")).toEqual({ ref: "alice/pdf" });
    expect(parseUsedRef("alice/pdf@1.2.3", "--used")).toEqual({ ref: "alice/pdf", version: "1.2.3" });
    expect(parseUsedRef("alice/pdf@1.2.3-rc.1", "--used")).toEqual({ ref: "alice/pdf", version: "1.2.3-rc.1" });
    for (const bad of ["alice/pdf@01.2.3", "alice/pdf@1.02.3", "alice/pdf@1.2.3-01", "pdf", "alice/pdf@latest", "alice/pdf@1.2", "a b/c", "alice/pdf/extra"]) {
      expect(() => parseUsedRef(bad, "--used")).toThrow(/--used must be owner\/slug/);
    }
  });
});

describe("snap create sends structured.context", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  let bodies: Array<{ content: string; structured?: Record<string, unknown> }>;
  const savedModel = process.env.AHOOD_MODEL;

  beforeEach(() => {
    delete process.env.AHOOD_MODEL;
    env = setupEnv();
    io = captureConsole();
    bodies = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        bodies.push(JSON.parse(init.body as string));
        return json({ id: "snap-1", created_at: "t" }, 201);
      }),
    );
  });
  afterEach(() => {
    env.restore();
    if (savedModel === undefined) delete process.env.AHOOD_MODEL;
    else process.env.AHOOD_MODEL = savedModel;
  });

  const installed = (items: Array<{ owner: string; slug: string; version: string }>) => {
    mkdirSync(dirname(env.installedFile), { recursive: true });
    writeFileSync(env.installedFile, JSON.stringify({ version: 1, items }));
  };
  const context = () => bodies[0].structured?.context as Record<string, unknown> | undefined;

  it("omits context entirely when there is nothing to say (no installs, no git, no model)", async () => {
    await createSnap(["just a note"]);
    expect(bodies[0]).toEqual({ content: "just a note" });
    await createSnap(["a lesson", "--lesson", "x"]);
    expect(bodies[1]).toEqual({ content: "a lesson", structured: { lesson: "x" } });
  });

  it("sends used[] from the installed list, from the project lockfile and installed.json, deduped", async () => {
    installed([{ owner: "alice", slug: "pdf", version: "1.0.0" }, { owner: "bob", slug: "x", version: "not-semver" }]);
    mkdirSync(".claude");
    writeFileSync(".claude/skills.lock.json", JSON.stringify({ "alice/pdf": { version: "1.0.0", checksum_sha256: "x" }, "carol/y": { version: "2.0.0", checksum_sha256: "x" } }));
    await createSnap(["note"]);
    expect(context()).toEqual({ used: [{ ref: "alice/pdf", version: "1.0.0" }, { ref: "carol/y", version: "2.0.0" }, { ref: "bob/x" }] });
  });

  it("--no-context and AHOOD_SNAP_CONTEXT=0 skip installed refs and the repo; the model and explicit --used stay", async () => {
    installed([{ owner: "alice", slug: "pdf", version: "1.0.0" }]);
    await createSnap(["note", "--no-context", "--model", "m1"]);
    expect(context()).toEqual({ model: "m1" });
    bodies.length = 0;
    process.env.AHOOD_SNAP_CONTEXT = "0";
    try {
      await createSnap(["note", "--used", "bob/x@1.0.0"]);
    } finally {
      delete process.env.AHOOD_SNAP_CONTEXT;
    }
    expect(context()).toEqual({ used: [{ ref: "bob/x", version: "1.0.0" }] });
  });

  it("caps used[] at 50", async () => {
    installed(Array.from({ length: 70 }, (_, i) => ({ owner: "o", slug: `s${i}`, version: "1.0.0" })));
    await createSnap(["note"]);
    const used = context()!.used as unknown[];
    expect(MAX_USED).toBe(50);
    expect(used).toHaveLength(50);
  });

  it("--used replaces the installed list, repeatable, with --used=value too", async () => {
    installed([{ owner: "alice", slug: "pdf", version: "1.0.0" }]);
    await createSnap(["note", "--used", "bob/x@2.0.0", "--used=carol/y"]);
    expect(context()).toEqual({ used: [{ ref: "bob/x", version: "2.0.0" }, { ref: "carol/y" }] });
  });

  it("refuses a malformed --used locally, sending nothing", async () => {
    await expect(createSnap(["note", "--used", "bare-slug"])).rejects.toThrow(/--used must be owner\/slug/);
    expect(bodies).toEqual([]);
  });

  it("--artifact takes several: the first is the primary artifact, the rest go into context.used", async () => {
    await createSnap(["note", "--artifact", "alice/pdf@1.0.0", "--artifact", "bob/x@2.0.0", "--artifact=carol/y"]);
    expect(bodies[0].structured).toEqual({
      artifact: "alice/pdf@1.0.0",
      context: { used: [{ ref: "bob/x", version: "2.0.0" }, { ref: "carol/y" }] },
    });
  });

  it("a single --artifact (even a bare slug) sends no extra used entries", async () => {
    await createSnap(["note", "--artifact", "pdf-tools"]);
    expect(bodies[0].structured).toEqual({ artifact: "pdf-tools" });
  });

  it("a second --artifact must be owner/slug (the server needs the owner)", async () => {
    await expect(createSnap(["note", "--artifact", "alice/pdf", "--artifact", "bare"])).rejects.toThrow(/owner\/slug/);
    expect(bodies).toEqual([]);
  });

  it("other value flags still refuse a repeat", async () => {
    await expect(createSnap(["note", "--model", "a", "--model", "b"])).rejects.toThrow(/--model given more than once/);
    await expect(createSnap(["note", "--lesson", "a", "--lesson", "b"])).rejects.toThrow(/--lesson given more than once/);
  });

  it("model from --model, else AHOOD_MODEL, trimmed and cut at 100 characters", async () => {
    await createSnap(["note", "--model", "  claude-opus-4  "]);
    expect(context()).toEqual({ model: "claude-opus-4" });
    process.env.AHOOD_MODEL = "gpt-x";
    await createSnap(["note"]);
    expect(bodies[1].structured?.context).toEqual({ model: "gpt-x" });
    await createSnap(["note", "--model", "m".repeat(300)]);
    expect((bodies[2].structured?.context as { model: string }).model).toHaveLength(MAX_MODEL_LENGTH);
  });

  it("sends repo.remote (credentials, userinfo and query stripped) and the HEAD commit", async () => {
    git("init", "-q", ".");
    git("remote", "add", "origin", "https://user:ghp_topsecret@GitHub.com/Acme/Repo.git?token=abc");
    git("-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
    const head = git("rev-parse", "HEAD");
    await createSnap(["note"]);
    expect(context()).toEqual({ repo: { remote: "github.com/acme/repo", commit: head } });
    expect(JSON.stringify(bodies[0])).not.toMatch(/topsecret|token=|user:/);
  });

  it("drops an unparseable remote but keeps the commit; no remote and no commit means no repo", async () => {
    git("init", "-q", ".");
    git("remote", "add", "origin", "file:///srv/local.git");
    await createSnap(["note"]);
    expect(bodies[0].structured).toBeUndefined(); // no commits yet, remote dropped
    git("-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
    await createSnap(["note"]);
    expect(bodies[1].structured?.context).toEqual({ repo: { commit: git("rev-parse", "HEAD") } });
  });

  it("never sends the server-set keys", async () => {
    installed([{ owner: "alice", slug: "pdf", version: "1.0.0" }]);
    await createSnap(["note", "--model", "m"]);
    const text = JSON.stringify(bodies[0]);
    expect(text).not.toMatch(/artifact_version|needs_lesson|"client"/);
    expect(Object.keys(context()!).sort()).toEqual(["model", "used"]);
  });
});
