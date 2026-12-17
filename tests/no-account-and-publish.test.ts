// ahood#1612 (UX audit): the no-account search fallback link. ahood#2172: and
// publish into your personal space, with no visibility prompt, flag or PATCH.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { find } = await import("../src/commands/find.js");
const { search } = await import("../src/commands/search.js");
const { publish } = await import("../src/commands/publish.js");
const { ApiError } = await import("../src/http.js");
const { exitCodeFor } = await import("../src/exit-code.js");

const API_URL = "http://ahood.test";
const originalEnv = { api: process.env.AHOOD_API_URL, home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME, token: process.env.AHOOD_TOKEN };
let home: string;

function isolate() {
  home = mkdtempSync(join(tmpdir(), "ahood-1612-"));
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.AHOOD_TOKEN;
  process.env.AHOOD_API_URL = API_URL;
}
function restore() {
  rmSync(home, { recursive: true, force: true });
  for (const [k, v] of [["AHOOD_API_URL", originalEnv.api], ["HOME", originalEnv.home], ["XDG_CONFIG_HOME", originalEnv.xdg], ["AHOOD_TOKEN", originalEnv.token]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

describe("search without an account (ahood#1612)", () => {
  beforeEach(() => {
    isolate();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    restore();
  });

  it("find prints the account message plus the web search URL, exit 4", async () => {
    const err = await find(["postgres tips"]).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toMatch(/needs a free ahood account/);
    expect(err.message).toContain(`${API_URL}/browse/search?q=postgres%20tips`);
    expect(exitCodeFor(err)).toBe(4);
  });

  it("skill search gets the same link", async () => {
    const err = await search(["postgres"]).catch((e) => e);
    expect(err.message).toContain(`${API_URL}/browse/search?q=postgres`);
  });

  it("--json keeps the plain error: no web URL, still exit 4", async () => {
    const err = await find(["postgres", "--json"]).catch((e) => e);
    expect(err.message).toMatch(/needs a free ahood account/);
    expect(err.message).not.toContain("/browse/search");
    expect(exitCodeFor(err)).toBe(4);
  });

  it("a rejected AHOOD_TOKEN gets no web link (that user has an account)", async () => {
    process.env.AHOOD_TOKEN = "ahd_x";
    const err = await find(["postgres"]).catch((e) => e);
    expect(err.message).toBe("AHOOD_TOKEN was rejected (expired or revoked).");
  });
});

describe("publish into the personal space (ahood#2172)", () => {
  let dir: string;
  let patches: unknown[];
  let createBody: Record<string, unknown> | undefined;
  let out: string[];
  let fetchedUrls: string[];

  function stub(opts: { exists: boolean }) {
    let initCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.endsWith("/versions/init")) {
          initCalls++;
          if (!opts.exists && initCalls === 1) return new Response("{}", { status: 404 });
          return new Response(JSON.stringify({ upload_url: "http://upload.test/put", storage_path: "x", version_id: "v1" }), { status: 200 });
        }
        if (url.endsWith("/api/v1/skills")) {
          createBody = JSON.parse(init.body as string);
          return new Response(JSON.stringify({ id: "s1", slug: "demo", owner: "alice" }), { status: 200 });
        }
        if (url === "http://upload.test/put") return new Response(null, { status: 200 });
        if (url.endsWith("/versions/complete")) return new Response(JSON.stringify({ version_id: "v1", version: "1.0.0", status: "processing" }), { status: 202 });
        if (init.method === "PATCH") {
          patches.push(JSON.parse(init.body as string));
          return new Response(JSON.stringify({ slug: "demo", tagline: null }), { status: 200 });
        }
        if (/\/versions\/[^/]+$/.test(url)) return new Response(JSON.stringify({ version: "1.0.0", status: "published" }), { status: 200 });
        return new Response(JSON.stringify({ error: `unexpected: ${url}` }), { status: 404 });
      }),
    );
  }

  beforeEach(() => {
    isolate();
    dir = mkdtempSync(join(tmpdir(), "ahood-2172-pub-"));
    writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\n# demo");
    patches = [];
    createBody = undefined;
    fetchedUrls = [];
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    restore();
  });

  const ARGS = ["alice/demo@1.0.0", "--path", "", "--name", "Demo"];
  const args = (...extra: string[]) => ARGS.map((a) => (a === "" ? dir : a)).concat(extra);

  it("a new artifact is created and uploaded with no visibility in the body, no PATCH and no hint", async () => {
    stub({ exists: false });
    await publish(args());
    expect(createBody).not.toHaveProperty("visibility");
    expect(patches).toEqual([]);
    expect(out.join("\n")).not.toMatch(/public|private|visibility/i);
  });

  it("a new version of an existing artifact sends no PATCH", async () => {
    stub({ exists: true });
    await publish(args());
    expect(patches).toEqual([]);
  });

  it("--visibility is no longer a flag: refused before any request", async () => {
    stub({ exists: false });
    await expect(publish(args("--visibility", "public"))).rejects.toThrow(/--visibility/);
    expect(fetchedUrls).toEqual([]);
  });

  it("--json keeps stdout to one JSON object", async () => {
    stub({ exists: false });
    await publish(args("--json"));
    expect(out).toHaveLength(1);
    expect(() => JSON.parse(out[0])).not.toThrow();
  });
});
