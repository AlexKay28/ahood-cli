import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evolution, friendlyEvolutionError } from "../src/commands/evolution.js";
import { status } from "../src/commands/status.js";
import { ApiError } from "../src/http.js";
import { exitCodeFor } from "../src/exit-code.js";
import { UsageError } from "../src/usage-error.js";
import { captureConsole, setupEnv } from "./helpers/me-env.js";

// ahood-cli#285: `ahood evolution` and the server-built status block, against a
// stubbed registry that answers each route the way the web app's handlers do.
type Call = { method: string; path: string; body: unknown };
type Route = (call: Call) => { status?: number; body: unknown } | undefined;

function stubRegistry(route: Route): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const u = new URL(String(input));
      const call: Call = {
        method: (init.method ?? "GET").toUpperCase(),
        path: u.pathname + u.search,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const res = route(call) ?? { status: 404, body: { error: "Not found" } };
      return new Response(JSON.stringify(res.body), { status: res.status ?? 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  return calls;
}

const POLICY = { enabled: true, promotion_mode: "review", probe_mode: "off" };

describe("ahood evolution", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  beforeEach(() => {
    env = setupEnv();
    io = captureConsole();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.restore();
  });

  it("enable PATCHes {enabled: true}, and sends give_consent only when asked", async () => {
    const calls = stubRegistry(() => ({ body: POLICY }));
    await evolution(["enable", "alice/pdf-tools"]);
    await evolution(["enable", "alice/pdf-tools", "--give-consent", "--json"]);
    expect(calls[0]).toEqual({ method: "PATCH", path: "/api/v1/skills/alice/pdf-tools/enhancement", body: { enabled: true } });
    expect(calls[2].body).toEqual({ enabled: true, give_consent: true });
    expect(io.stdout()).toContain("alice/pdf-tools: evolution on, review mode, probes off");
    expect(JSON.parse(io.out[1])).toMatchObject({ artifact: "alice/pdf-tools", enabled: true });
  });

  it("enable without consent surfaces consent_required with the next step (exit 2)", async () => {
    stubRegistry(() => ({ status: 409, body: { error: "Owner-level consent is required before enabling the self-improvement harness. Pass give_consent: true to grant it." } }));
    const error = await evolution(["enable", "alice/pdf-tools"]).catch((e) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message).toMatch(/consent_required/);
    expect(error.message).toMatch(/--give-consent/);
    expect(exitCodeFor(error)).toBe(2);
  });

  it("disable PATCHes {enabled: false}", async () => {
    const calls = stubRegistry(() => ({ body: { ...POLICY, enabled: false } }));
    await evolution(["disable", "alice/pdf-tools"]);
    expect(calls[0].body).toEqual({ enabled: false });
    expect(io.stdout()).toContain("evolution off");
  });

  it("mode to automatic sets probes first, then promotion with the acknowledgement; --yes skips the prompt", async () => {
    const calls = stubRegistry(() => ({ body: POLICY }));
    await evolution(["mode", "alice/pdf-tools", "--promotion", "automatic", "--probes", "gate", "--yes"]);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ probe_mode: "gate" }, { promotion_mode: "automatic", acknowledged_automatic: true }]);
  });

  it("mode back to review sets promotion first, then probes", async () => {
    const calls = stubRegistry(() => ({ body: POLICY }));
    await evolution(["mode", "alice/pdf-tools", "--promotion", "review", "--probes", "shadow"]);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ promotion_mode: "review" }, { probe_mode: "shadow" }]);
  });

  it("mode automatic without --yes and without a terminal refuses before any request", async () => {
    const calls = stubRegistry(() => ({ body: POLICY }));
    const error = await evolution(["mode", "alice/pdf-tools", "--promotion", "automatic"]).catch((e) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message).toMatch(/--yes/);
    expect(calls).toEqual([]);
  });

  // The server's real PATCH answers: only the changed field, never the whole policy.
  const patchBody = (body: Record<string, unknown>) =>
    "probe_mode" in body
      ? { probe_mode: body.probe_mode, probe_mode_effective: body.probe_mode, probes_available: true }
      : "promotion_mode" in body
        ? { promotion_mode: body.promotion_mode }
        : { enabled: body.enabled };

  it("mode prints the real policy state when PATCH returns only the changed field", async () => {
    const full = { enabled: true, promotion_mode: "automatic", probe_mode: "gate", probes_available: true };
    const calls = stubRegistry(({ method, body }) => ({ body: method === "PATCH" ? patchBody(body as Record<string, unknown>) : full }));
    await evolution(["mode", "alice/pdf-tools", "--probes", "gate"]);
    expect(io.stdout()).toContain("alice/pdf-tools: evolution on, automatic mode, probes gate");
    expect(io.stdout()).not.toContain("evolution off");
    expect(calls.map((c) => c.method)).toEqual(["PATCH", "GET"]);
  });

  it("enable and disable print the state from the re-read policy", async () => {
    let enabled = false;
    stubRegistry(({ method, body }) => {
      if (method === "PATCH") enabled = (body as { enabled: boolean }).enabled;
      return { body: method === "PATCH" ? patchBody(body as Record<string, unknown>) : { enabled, promotion_mode: "review", probe_mode: "off" } };
    });
    await evolution(["enable", "alice/pdf-tools"]);
    expect(io.stdout()).toContain("evolution on, review mode, probes off");
    await evolution(["disable", "alice/pdf-tools"]);
    expect(io.stdout()).toContain("alice/pdf-tools: evolution off");
  });

  it("mode with no flags reads the current policy", async () => {
    const calls = stubRegistry(() => ({ body: POLICY }));
    await evolution(["mode", "alice/pdf-tools"]);
    expect(calls).toEqual([{ method: "GET", path: "/api/v1/skills/alice/pdf-tools/enhancement", body: undefined }]);
  });

  it("rejects a bad enum value locally", async () => {
    const calls = stubRegistry(() => ({ body: POLICY }));
    await expect(evolution(["mode", "alice/pdf-tools", "--probes", "maybe"])).rejects.toBeInstanceOf(UsageError);
    expect(calls).toEqual([]);
  });

  it("maps probes_required and automatic_requires_gate to friendly exit-2 errors", () => {
    const probes = friendlyEvolutionError(
      new ApiError(409, 'Automatic publishing needs evidence probes set to Gate. Set Evidence probes to "Require evidence" first, then choose "Publish without my review".'),
    ) as Error;
    const gate = friendlyEvolutionError(
      new ApiError(409, 'This skill publishes without your review, which needs evidence probes set to Gate. Switch to "I review each update" first if you want to lower them.'),
    ) as Error;
    expect(probes.message).toMatch(/^probes_required:/);
    expect(gate.message).toMatch(/^automatic_requires_gate:/);
    expect(exitCodeFor(probes)).toBe(2);
    expect(exitCodeFor(gate)).toBe(2);
    // A server that starts sending the code is honoured too.
    expect((friendlyEvolutionError(new ApiError(409, "x", { code: "probes_required" })) as Error).message).toMatch(/^probes_required:/);
    // Anything else passes through untouched.
    const other = new ApiError(500, "boom");
    expect(friendlyEvolutionError(other)).toBe(other);
  });

  it("auto-enroll explains instead of granting consent when the account has not consented", async () => {
    const calls = stubRegistry(({ method }) => (method === "GET" ? { body: { consented: false, consented_at: null, auto_enroll: false } } : { body: { consented: true } }));
    const error = await evolution(["auto-enroll", "on"]).catch((e) => e);
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message).toMatch(/consent_required/);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("auto-enroll on/off POSTs auto_enroll once consented (or with --give-consent)", async () => {
    const calls = stubRegistry(({ method, body }) =>
      method === "GET"
        ? { body: { consented: true, consented_at: "2026-12-01", auto_enroll: false } }
        : { body: (body as { auto_enroll: boolean }).auto_enroll ? { consented: true, auto_enroll: true } : { consented: true } },
    );
    await evolution(["auto-enroll", "on"]);
    await evolution(["auto-enroll", "off", "--json"]);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ auto_enroll: true }, { auto_enroll: false }]);
    expect(io.out[0]).toMatch(/Auto-enroll is on/);
    expect(JSON.parse(io.out[1])).toEqual({ consented: true, auto_enroll: false });
  });

  it("rejects unknown verbs and a bad auto-enroll argument (exit 2)", async () => {
    stubRegistry(() => ({ body: POLICY }));
    await expect(evolution(["frobnicate"])).rejects.toBeInstanceOf(UsageError);
    await expect(evolution(["auto-enroll", "maybe"])).rejects.toBeInstanceOf(UsageError);
    await expect(evolution(["enable"])).rejects.toBeInstanceOf(UsageError);
  });
});

describe("ahood evolution (overview) and status", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  beforeEach(() => {
    env = setupEnv();
    io = captureConsole();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.restore();
  });

  const owned = [
    { id: "id-1", slug: "pdf-tools", kind: "skill", profiles: { username: "me" } },
    { id: "id-2", slug: "quiet", kind: "skill", profiles: { username: "me" } },
  ];
  const route = (trend: "ok" | "session-only"): Route => ({ method, path, body }) => {
    if (path.startsWith("/api/v1/skills?mine=true")) return { body: { skills: owned } };
    if (path === "/api/v1/me/status") {
      const installed = (body as { installed: { owner: string; slug: string }[] }).installed;
      return {
        body: {
          plan: { evolution_available: true, consented: true },
          items: installed.map((i) => ({
            owner: i.owner,
            slug: i.slug,
            status: "ok",
            kind: "skill",
            latest_version: i.slug === "pdf-tools" ? "1.4.0" : "1.0.0",
            is_owner: true,
            evolution:
              i.slug === "pdf-tools"
                ? { enabled: true, promotion_mode: "review", probe_mode: "gate", pending_proposals: 2 }
                : { enabled: false, promotion_mode: "review", probe_mode: "off", pending_proposals: 0 },
          })),
        },
      };
    }
    if (path === "/api/v1/enhancements/consent" && method === "GET") return { body: { consented: true, auto_enroll: true } };
    if (path === "/api/v1/enhancements/artifacts/id-1/trend") {
      return trend === "ok"
        ? { body: { totals: { versions: 3, cost_microusd: 450000, cost_per_version_microusd: 150000 }, weeks: [] } }
        : { status: 403, body: { error: "This endpoint is only available to a signed-in browser session." } };
    }
    return undefined;
  };

  it("lists enrolled artifacts with modes, pending, latest, and the 13-week trend", async () => {
    stubRegistry(route("ok"));
    await evolution([]);
    const out = io.stdout();
    expect(out).toMatch(/me\/pdf-tools\s+review\s+gate\s+2\s+1\.4\.0\s+3\s+\$0\.45/);
    expect(out).not.toContain("me/quiet ");
    expect(out).toContain("1 owned artifact(s) are not enrolled");
    expect(out).toContain("Auto-enroll: on");
    expect(out).toContain("`ahood review`");
  });

  it("--json carries the whole overview; a session-only trend degrades to null with a note", async () => {
    stubRegistry(route("session-only"));
    await evolution(["--json"]);
    const overview = JSON.parse(io.out[0]);
    expect(overview.trend_available).toBe(false);
    expect(overview.auto_enroll).toBe(true);
    expect(overview.artifacts).toEqual([
      expect.objectContaining({ artifact: "me/pdf-tools", promotion_mode: "review", probe_mode: "gate", pending_proposals: 2, latest_version: "1.4.0", trend: null }),
    ]);
  });

  it("status builds its evolution block from the server (nothing installed here), and --json adds it", async () => {
    stubRegistry(route("ok"));
    await status([]);
    expect(io.stdout()).toContain("Nothing installed with ahood yet");
    expect(io.stdout()).toContain("Your artifacts (self-evolution):");
    expect(io.stdout()).toContain("me/pdf-tools");
    io.out.length = 0;
    await status(["--json"]);
    expect(JSON.parse(io.out[0]).evolution.artifacts).toHaveLength(1);
  });

  it("a 404 from the trend endpoint is asked once, not once per row", async () => {
    const calls = stubRegistry(({ method, path, body }) => {
      if (path.startsWith("/api/v1/enhancements/artifacts/") && path.endsWith("/trend")) return { status: 404, body: { error: "Not found" } };
      if (path === "/api/v1/me/status") {
        const installed = (body as { installed: { owner: string; slug: string }[] }).installed;
        return { body: { plan: { evolution_available: true, consented: true }, items: installed.map((i) => ({ owner: i.owner, slug: i.slug, status: "ok", kind: "skill", latest_version: "1.0.0", is_owner: true, evolution: { enabled: true, promotion_mode: "review", probe_mode: "off", pending_proposals: 0 } })) } };
      }
      return route("ok")({ method, path, body });
    });
    await evolution(["--json"]);
    expect(calls.filter((c) => c.path.endsWith("/trend"))).toHaveLength(1);
  });

  it("enable/disable/mode/auto-enroll mark the hooks' status cache stale; consent given records it", async () => {
    const cache = join(env.dir, "hook-cache.json");
    process.env.AHOOD_SESSION_START_CACHE_FILE = cache;
    try {
      const fresh = { checked_at: new Date().toISOString(), owned: ["me/x"], consented: false };
      const stale = () => Date.now() - Date.parse(JSON.parse(readFileSync(cache, "utf-8")).checked_at) > 25 * 3600 * 1000;
      stubRegistry(({ method }) => ({ body: method === "POST" ? { consented: true, auto_enroll: true } : POLICY }));
      for (const args of [["disable", "me/x"], ["mode", "me/x", "--probes", "shadow"], ["enable", "me/x"]]) {
        writeFileSync(cache, JSON.stringify(fresh));
        await evolution(args);
        expect(stale()).toBe(true);
        expect(JSON.parse(readFileSync(cache, "utf-8")).consented).toBe(false);
      }
      writeFileSync(cache, JSON.stringify(fresh));
      await evolution(["enable", "me/x", "--give-consent"]);
      expect(JSON.parse(readFileSync(cache, "utf-8"))).toMatchObject({ consented: true, owned: ["me/x"] });
      expect(stale()).toBe(true);
      // No cache file: nothing is created.
      rmSync(cache);
      await evolution(["disable", "me/x"]);
      expect(existsSync(cache)).toBe(false);
    } finally {
      delete process.env.AHOOD_SESSION_START_CACHE_FILE;
    }
  });

  it("status --no-evolution skips the owner reads", async () => {
    const calls = stubRegistry(route("ok"));
    await status(["--json", "--no-evolution"]);
    // Only the one status call that learns consent (nothing installed); no owner reads.
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/me/status"]);
    expect(JSON.parse(io.out[0]).evolution).toBeNull();
    expect(JSON.parse(io.out[0]).plan).toEqual({ evolution_available: true, consented: true });
  });
});
