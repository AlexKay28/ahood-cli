import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { whoami } from "../src/commands/whoami.js";

const API_URL = "http://ahood.test";

function stubApi(status: number, body: unknown = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
  );
}

// Routes /api/v1/auth/tokens and /api/v1/profile to independent
// status/body pairs, keyed by the request URL's pathname -- whoami now
// calls both endpoints in sequence, and the two need to be able to
// succeed/fail independently to exercise the profile-enrichment fallback.
function stubApiRoutes(routes: Record<string, { status: number; body?: unknown }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      const route = routes[pathname];
      if (!route) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      return new Response(JSON.stringify(route.body ?? {}), {
        status: route.status,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

describe("whoami", () => {
  const originalApiUrl = process.env.AHOOD_API_URL;
  const originalToken = process.env.AHOOD_TOKEN;
  const originalHome = process.env.HOME;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  let dir: string;

  beforeEach(() => {
    // resolveToken() falls back to ~/.config/ahood/credentials.json when
    // AHOOD_TOKEN is unset -- point HOME at an empty temp dir so that
    // fallback can never pick up a real (or another test's) file, whatever
    // order/worker this file happens to run in.
    dir = mkdtempSync(join(tmpdir(), "ahood-whoami-test-"));
    process.env.HOME = dir;
    delete process.env.XDG_CONFIG_HOME;
    process.env.AHOOD_API_URL = API_URL;
    delete process.env.AHOOD_TOKEN;
    process.exitCode = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    if (originalApiUrl === undefined) delete process.env.AHOOD_API_URL;
    else process.env.AHOOD_API_URL = originalApiUrl;
    if (originalToken === undefined) delete process.env.AHOOD_TOKEN;
    else process.env.AHOOD_TOKEN = originalToken;
    process.exitCode = 0;
  });

  it("rejects an unknown flag or stray argument with a usage error before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(whoami(["--jsn"])).rejects.toThrow(/Unknown argument: --jsn[\s\S]*Usage: ahood whoami/);
    await expect(whoami(["extra"])).rejects.toThrow(/Unknown argument: extra/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exits with the auth-required code when no token is configured at all", async () => {
    delete process.env.AHOOD_TOKEN;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Not logged in/));
    expect(process.exitCode).toBe(4);
  });

  // ahood#340: a 404 from GET /api/v1/profile is ambiguous unless it's read
  // all the way down to the `provisioning` flag. A 404 WITHOUT that flag is
  // NOT the usual just-signed-up delay, so it's treated as a real, hard
  // failure (its own exit code) instead of silently falling back to a
  // generic success message -- unlike the 500/network cases further down,
  // which are genuinely transient and still swallow into plain success.
  it("treats a session-backed token (200) whose profile 404s without `provisioning` as a hard not-found", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    // /api/v1/profile is left unstubbed, which stubApiRoutes answers with a
    // plain `{ error: "not found" }` 404 -- no `provisioning` flag.
    stubApiRoutes({ "/api/v1/auth/tokens": { status: 200, body: { tokens: [] } } });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/no profile was found/));
    expect(process.exitCode).toBe(5);
  });

  it("treats a personal API token (403) whose profile 404s without `provisioning` as a hard not-found", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({ "/api/v1/auth/tokens": { status: 403, body: { error: "session required" } } });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/no profile was found/));
    expect(process.exitCode).toBe(5);
  });

  it("reports the provisioning state -- not a failure -- when the profile 404s with provisioning: true", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({
      "/api/v1/auth/tokens": { status: 200, body: { tokens: [] } },
      "/api/v1/profile": { status: 404, body: { error: "Your account is still being set up.", provisioning: true } },
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami([]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/still being set up/));
    // CLI-appropriate wording, not a reprint of the web copy's "Refresh this
    // page" hint (ahood#340) -- that string is never sent to the CLI in the
    // first place, but nothing in this command should invent an equivalent.
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringMatching(/[Rr]efresh/));
    expect(process.exitCode).toBe(0);
  });

  it("exits with the auth-required code and an 'invalid or revoked' message on 401", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApi(401, { error: "unauthorized" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/invalid or has been revoked/));
    expect(process.exitCode).toBe(4);
  });

  it("distinguishes a network/server failure from an invalid token", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApi(500, { error: "database is down" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Could not verify your token/));
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringMatching(/invalid or has been revoked/));
    // 6, the same code every other command gives a 5xx (ahood-cli#256) --
    // this asserted a flat 1, which hid the outage from retry-on-6 scripts.
    expect(process.exitCode).toBe(6);
  });

  // ahood-cli#256: whoami is the canonical CI preflight, so its exit code for
  // "could not verify" has to carry the same meaning as everywhere else.
  it("exits 6 when the registry is unreachable", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:9") });
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Could not verify your token: Request to .* failed/));
    expect(process.exitCode).toBe(6);
  });

  it("exits 5 when the auth probe itself 404s", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApi(404, { error: "not found" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Could not verify your token/));
    expect(process.exitCode).toBe(5);
  });

  it("--json keeps {authenticated: null, error} and adds exit_code, without leaking the response body", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApi(500, { error: "database is down", internal: "do-not-print" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami(["--json"]);
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ authenticated: null, error: "database is down", exit_code: 6 }));
    expect(process.exitCode).toBe(6);
  });

  // ahood-cli#251: profile_status is the key, profileStatus a deprecated alias;
  // a failed check also carries the --json error convention's {error, exit_code}
  // and still says why on stderr.
  it("--json emits profile_status: not_found (and exit 5) when the profile 404 isn't flagged as provisioning", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({ "/api/v1/auth/tokens": { status: 200, body: { tokens: [] } } });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await whoami(["--json"]);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const doc = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(doc).toMatchObject({ authenticated: true, mode: "session", profile_status: "not_found", profileStatus: "not_found", exit_code: 5 });
    expect(doc.error).toMatch(/no profile was found/);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/no profile was found/));
    expect(process.exitCode).toBe(5);
  });

  it("--json adds {error, exit_code} to the not-logged-in, invalid-token and unverifiable documents", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const last = () => JSON.parse(logSpy.mock.calls.at(-1)![0] as string);

    delete process.env.AHOOD_TOKEN;
    await whoami(["--json"]);
    expect(last()).toMatchObject({ authenticated: false, exit_code: 4 });
    expect(last().error).toMatch(/Not logged in/);

    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({ "/api/v1/auth/tokens": { status: 401, body: { error: "Unauthorized" } } });
    await whoami(["--json"]);
    expect(last()).toMatchObject({ authenticated: false, reason: "invalid_token", exit_code: 4 });

    stubApiRoutes({ "/api/v1/auth/tokens": { status: 400, body: { error: "boom" } } });
    await whoami(["--json"]);
    // `error` stays the bare underlying message it always was here; the exit
    // code is the failure's own class, as on every other command (a 400 is 2;
    // ahood-cli#256).
    expect(last()).toEqual({ authenticated: null, error: "boom", exit_code: 2 });
    process.exitCode = 0;
  });

  it("--json emits profile_status: provisioning (and exit 0) when the profile 404s with provisioning: true", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({
      "/api/v1/auth/tokens": { status: 200, body: { tokens: [] } },
      "/api/v1/profile": { status: 404, body: { error: "Your account is still being set up.", provisioning: true } },
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami(["--json"]);
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({ authenticated: true, mode: "session", profile_status: "provisioning", profileStatus: "provisioning" }),
    );
    expect(process.exitCode).toBe(0);
  });

  const profileBody = {
    username: "alexkay",
    display_name: "Alex Kay",
    bio: "Building ahood.",
    avatar_url: "https://ahood.test/avatars/alexkay.png",
    github_username: "AlexKay28",
  };

  it("includes the username in the human-readable output for a personal token (403) on profile success", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({
      "/api/v1/auth/tokens": { status: 403, body: { error: "session required" } },
      "/api/v1/profile": { status: 200, body: profileBody },
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami([]);
    expect(logSpy).toHaveBeenCalledWith("Authenticated as alexkay (personal API token).");
    expect(process.exitCode).toBe(0);
  });

  it("includes the username in the human-readable output for a session token (200) on profile success", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({
      "/api/v1/auth/tokens": { status: 200, body: { tokens: [] } },
      "/api/v1/profile": { status: 200, body: profileBody },
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami([]);
    expect(logSpy).toHaveBeenCalledWith("Authenticated as alexkay.");
    expect(process.exitCode).toBe(0);
  });

  it("--json includes the profile fields alongside authenticated/mode on profile success", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({
      "/api/v1/auth/tokens": { status: 403, body: { error: "session required" } },
      "/api/v1/profile": { status: 200, body: profileBody },
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami(["--json"]);
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({ authenticated: true, mode: "token", ...profileBody }),
    );
  });

  it("falls back gracefully without crashing when the profile fetch fails (network error)", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === "/api/v1/auth/tokens") {
          return new Response(JSON.stringify({ error: "session required" }), { status: 403 });
        }
        throw new TypeError("fetch failed");
      }),
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami([]);
    expect(logSpy).toHaveBeenCalledWith("Authenticated with a personal API token.");
    expect(process.exitCode).toBe(0);
  });

  it("falls back gracefully without crashing when the profile fetch 500s", async () => {
    process.env.AHOOD_TOKEN = "tok_test";
    stubApiRoutes({
      "/api/v1/auth/tokens": { status: 403, body: { error: "session required" } },
      "/api/v1/profile": { status: 500, body: { error: "database is down" } },
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await whoami(["--json"]);
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ authenticated: true, mode: "token" }));
    expect(process.exitCode).toBe(0);
  });
});
