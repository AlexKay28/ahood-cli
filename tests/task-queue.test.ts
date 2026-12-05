import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newTask, noteTask, syncTasks } from "../src/commands/task.js";
import { readQueue, queueFilePath } from "../src/task-queue.js";

describe("task offline queue + suggestions", () => {
  const saved = { ...process.env };
  let out: string[];
  let err: string[];
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ahood-q-"));
    process.env.XDG_CONFIG_HOME = dir;
    process.env.AHOOD_API_URL = "http://ahood.test";
    process.env.AHOOD_TOKEN = "tok";
    out = [];
    err = [];
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env = { ...saved };
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const offline = () => vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));

  it("prints suggestions under the id, and --json passes the body through", async () => {
    const body = { id: "t1", expires_at: "x", suggestions: [{ skill: { owner: "o", slug: "s", name: "Skill S" }, used_in: 3 }] };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 201 })));
    await newTask(["a title"]);
    expect(out).toEqual(["t1"]);
    expect(err.join("\n")).toContain("Used in 3 of your similar tasks: o/s (Skill S)");
    out.length = 0;
    await newTask(["a title", "--json"]);
    expect(JSON.parse(out[0])).toEqual(body);
  });

  it("tolerates a server without suggestions", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "t1", expires_at: "x" }), { status: 201 })));
    await newTask(["a title"]);
    expect(err.join("\n")).not.toContain("Used in");
  });

  it("queues on a network error, exits 0, file is 0600", async () => {
    offline();
    await newTask(["offline task"]);
    expect(out).toEqual(["local:1"]);
    expect(err[0]).toBe("offline: queued (1 pending) — run `ahood task sync`");
    expect(readQueue()).toHaveLength(1);
    expect(statSync(queueFilePath()).mode & 0o777).toBe(0o600);
  });

  it("does not queue an HTTP error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "nope" }), { status: 400 })));
    await expect(newTask(["bad"])).rejects.toThrow();
    expect(existsSync(queueFilePath())).toBe(false);
  });

  it("sync replays in order, maps local ids, and stops at the first failure", async () => {
    offline();
    await newTask(["one"]);
    await noteTask(["local:1", "progress"]);
    expect(readQueue().map((e) => e.path)).toEqual(["/api/v1/tasks", "/api/v1/tasks/local%3A1"]);

    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${String(url).replace("http://ahood.test", "")}`);
      if (calls.length === 1) return new Response(JSON.stringify({ id: "task_9", expires_at: "x" }), { status: 201 });
      return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    }));
    await syncTasks([]);
    expect(calls).toEqual(["POST /api/v1/tasks", "PATCH /api/v1/tasks/task_9"]);
    expect(process.exitCode).toBe(1);
    const left = readQueue();
    expect(left).toHaveLength(1);
    expect(left[0].path).toBe("/api/v1/tasks/task_9");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "task_9", status: "open", expires_at: "x" }), { status: 200 })));
    process.exitCode = undefined;
    await syncTasks([]);
    expect(readQueue()).toHaveLength(0);
    expect(process.exitCode).toBeUndefined();
  });
});
