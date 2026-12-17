import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as cp from "node:child_process";
import { view } from "../src/commands/view.js";

vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), spawn: vi.fn() }));

const API_URL = "http://ahood.test";

describe("view", () => {
  const originalApiUrl = process.env.AHOOD_API_URL;

  beforeEach(() => {
    process.env.AHOOD_API_URL = API_URL;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalApiUrl === undefined) delete process.env.AHOOD_API_URL;
    else process.env.AHOOD_API_URL = originalApiUrl;
  });

  describe("--web (ahood-cli#252)", () => {
    it("prints the URL and does not crash when the opener is missing (async ENOENT)", async () => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      vi.mocked(cp.spawn).mockImplementation((() => {
        queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" })));
        return child;
      }) as never);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await expect(view(["alice/pdf", "--web"])).resolves.toBeUndefined();
        await new Promise((r) => setTimeout(r, 5));
        expect(log).toHaveBeenCalledWith(`Open this URL in your browser: ${API_URL}/workspace/skills/alice/pdf`);
        expect(child.unref).toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it("--web --json emits {url} and never spawns", async () => {
      vi.mocked(cp.spawn).mockClear();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await view(["alice/pdf", "--web", "--json"]);
        expect(log).toHaveBeenCalledWith(JSON.stringify({ url: `${API_URL}/workspace/skills/alice/pdf` }));
        expect(cp.spawn).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });
  });

  it("rejects with a usage error when no spec is given", async () => {
    await expect(view([])).rejects.toThrow(/Usage: ahood skill view/);
  });

  it("rejects an unknown flag or an extra positional with a usage error before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(view(["alice/pdf", "--jsn"])).rejects.toThrow(/Unknown argument: --jsn[\s\S]*Usage: ahood skill view/);
    await expect(view(["alice/pdf", "bob/other"])).rejects.toThrow(/Unexpected extra argument: bob\/other/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed spec via the shared validator", async () => {
    await expect(view(["alice/.."])).rejects.toThrow(/Invalid skill/);
  });

  // ahood-cli#38: a validly-charset-formatted but pathologically long segment
  // used to sail past parseOwnerSkill and reach the network, where a truly
  // huge (e.g. 10,000-char) path can hit a raw infra/CDN-layer 502 instead of
  // a clean client-side error. Assert no fetch happens at all.
  it("rejects an oversized owner/skill spec client-side with no network call (ahood-cli#38)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(view([`alexkay/${"a".repeat(10_000)}`])).rejects.toThrow(/too long/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ahood#2172: popularity and visibility fields an older registry still sends are not printed.
  const withoutDropped = ({ visibility: _v, stars_count: _s, ...rest }: Record<string, unknown>) => rest;

  it("--json prints the skill object without popularity or visibility fields", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: "a demo",
      visibility: "public",
      downloads_count: 3,
      stars_count: 1,
      skill_versions: { version: "1.0.0", checksum_sha256: "abc" },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo", "--json"]);

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(withoutDropped(detail)));
  });

  it("prints tags, license, homepage, repository, and dates in the default (non-JSON) output", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: "a demo",
      license: "MIT",
      visibility: "public",
      tags: ["cli", "productivity"],
      homepage: "https://example.com",
      repository: "https://github.com/alice/demo",
      downloads_count: 3,
      stars_count: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      owner: "alice",
      is_starred: true,
      skill_versions: { version: "1.0.0", checksum_sha256: "abc" },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo"]);

    const output = logSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(output).toContain("alice/demo");
    expect(output).toContain("cli, productivity");
    expect(output).toContain("MIT");
    expect(output).toContain("https://example.com");
    expect(output).toContain("https://github.com/alice/demo");
    expect(output).toContain("2026-01-01T00:00:00Z");
    expect(output).toContain("2026-01-02T00:00:00Z");
    expect(output).not.toMatch(/stars|starred|visibility|public|yes/);
  });

  it("falls back to '-' for absent optional fields instead of printing null/undefined", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: null,
      license: null,
      visibility: "private",
      tags: [],
      homepage: null,
      repository: null,
      downloads_count: 0,
      stars_count: 0,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      owner: "alice",
      is_starred: null,
      skill_versions: null,
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo"]);

    const output = logSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(output).toContain("no published version");
    expect(output).not.toMatch(/\bnull\b|\bundefined\b/);
  });

  // ahood-cli#66: `view`/`show` is the one command whose entire job is
  // letting a user check a skill out before deciding to install it, so it
  // must not be the one CLI surface that stays silent about a yanked
  // version -- ahood add and the website skill page already warn.
  it("warns when the shown version has been yanked, with the reason appended (#66)", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: "a demo",
      license: "MIT",
      visibility: "public",
      tags: [],
      homepage: null,
      repository: null,
      downloads_count: 3,
      stars_count: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      owner: "alice",
      is_starred: null,
      skill_versions: {
        version: "1.0.0",
        checksum_sha256: "abc",
        yanked_at: "2026-01-03T00:00:00Z",
        yanked_reason: "contains a critical bug",
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo"]);

    expect(warnSpy).toHaveBeenCalledWith(
      "WARNING: alice/demo@1.0.0 has been yanked: contains a critical bug",
    );
  });

  it("warns without a reason suffix when yanked_reason is absent (#66)", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: "a demo",
      license: "MIT",
      visibility: "public",
      tags: [],
      homepage: null,
      repository: null,
      downloads_count: 3,
      stars_count: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      owner: "alice",
      is_starred: null,
      skill_versions: {
        version: "1.0.0",
        checksum_sha256: "abc",
        yanked_at: "2026-01-03T00:00:00Z",
        yanked_reason: null,
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo"]);

    expect(warnSpy).toHaveBeenCalledWith("WARNING: alice/demo@1.0.0 has been yanked.");
  });

  it("--json passes yanked_at/yanked_reason through unchanged when present (#66)", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: "a demo",
      visibility: "public",
      downloads_count: 3,
      stars_count: 1,
      skill_versions: {
        version: "1.0.0",
        checksum_sha256: "abc",
        yanked_at: "2026-01-03T00:00:00Z",
        yanked_reason: "contains a critical bug",
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo", "--json"]);

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(withoutDropped(detail)));
  });

  it("does not warn, and prints byte-identical output, for a non-yanked version (#66 no-regression)", async () => {
    const detail = {
      slug: "demo",
      name: "Demo",
      tagline: "a demo",
      license: "MIT",
      visibility: "public",
      tags: ["cli", "productivity"],
      homepage: "https://example.com",
      repository: "https://github.com/alice/demo",
      downloads_count: 3,
      stars_count: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      owner: "alice",
      is_starred: true,
      skill_versions: { version: "1.0.0", checksum_sha256: "abc" },
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await view(["alice/demo"]);

    expect(warnSpy).not.toHaveBeenCalled();
    const output = logSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(output).toBe(
      [
        "alice/demo",
        "  name:        Demo",
        "  tagline:     a demo",
        "  tags:        cli, productivity",
        "  license:     MIT",
        "  homepage:    https://example.com",
        "  repository:  https://github.com/alice/demo",
        "  version:     1.0.0",
        "  downloads:   3",
        "  created:     2026-01-01T00:00:00Z",
        "  updated:     2026-01-02T00:00:00Z",
        "http://ahood.test/workspace/skills/alice/demo",
      ].join("\n"),
    );
  });
});
