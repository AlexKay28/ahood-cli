import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { listSkills } from "../src/commands/list.js";

const API_URL = "http://ahood.test";

function stubApi(status: number, body: unknown) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }),
  );
  return calls;
}

describe("listSkills", () => {
  const originalApiUrl = process.env.AHOOD_API_URL;
  const originalToken = process.env.AHOOD_TOKEN;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.AHOOD_API_URL = API_URL;
    process.env.AHOOD_TOKEN = "tok_test";
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalApiUrl === undefined) delete process.env.AHOOD_API_URL;
    else process.env.AHOOD_API_URL = originalApiUrl;
    if (originalToken === undefined) delete process.env.AHOOD_TOKEN;
    else process.env.AHOOD_TOKEN = originalToken;
  });

  it("calls GET /api/v1/skills?mine=true", async () => {
    const calls = stubApi(200, { skills: [] });

    await listSkills();

    expect(calls).toEqual([`${API_URL}/api/v1/skills?mine=true`]);
  });

  it("prints a friendly message when the caller has no skills", async () => {
    stubApi(200, { skills: [] });

    await listSkills();

    expect(logSpy).toHaveBeenCalledWith("You haven't published any skills yet.");
  });

  it("prints one line per skill including owner and downloads", async () => {
    stubApi(200, {
      skills: [
        { slug: "demo", name: "Demo", tagline: "a demo", visibility: "public", downloads_count: 5, stars_count: 2, profiles: { username: "alice" } },
        { slug: "secret", name: "Secret", tagline: null, visibility: "private", downloads_count: 0, stars_count: 0, profiles: { username: "alice" } },
      ],
    });

    await listSkills();

    expect(logSpy).toHaveBeenCalledWith("alice/demo - Demo: a demo (5 downloads)");
    expect(logSpy).toHaveBeenCalledWith("alice/secret - Secret (0 downloads)");
  });

  it("--json prints the skills array, including owner, without popularity or visibility fields", async () => {
    const skills = [
      { slug: "demo", name: "Demo", tagline: "a demo", visibility: "public", downloads_count: 5, stars_count: 2, profiles: { username: "alice" } },
    ];
    stubApi(200, { skills });

    await listSkills(["--json"]);

    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify([{ slug: "demo", name: "Demo", tagline: "a demo", downloads_count: 5, profiles: { username: "alice" } }]),
    );
  });

  it("surfaces the server's error message on a non-2xx response", async () => {
    // 403, not 401: since ahood-cli#1320 contract §4, a 401's message is a
    // fixed string keyed on where the token came from, not the server's own
    // `error` -- see tests/http.test.ts's "401 handling" describe block for
    // that. This test is about the generic pass-through every OTHER status
    // still gets.
    stubApi(403, { error: "Unauthorized" });

    await expect(listSkills()).rejects.toThrow(/Unauthorized/);
  });

  it("falls back to '(unknown)' instead of crashing when a row's profiles join is null (#106)", async () => {
    stubApi(200, {
      skills: [
        { slug: "orphaned", name: "Orphaned", tagline: null, visibility: "public", downloads_count: 0, stars_count: 0, profiles: null },
      ],
    });

    await listSkills();

    expect(logSpy).toHaveBeenCalledWith("(unknown)/orphaned - Orphaned (0 downloads)");
  });
});
