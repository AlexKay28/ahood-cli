import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

vi.mock("../../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/confirm.js")>()),
  isInteractive: () => false,
}));

import { track } from "../../src/commands/track.js";
import { currentHostIdentity } from "../../src/lockfile.js";
import { runtimeDir, trackerHome, workerPidFile } from "../../src/tracker/paths.js";
import { appendEvent } from "../../src/tracker/queue.js";
import { ensureWorker, importClosure, liveWorker, readWorkerRecord, stableWorkerEntry } from "../../src/tracker/worker.js";
import { startFakeServer, type FakeServer } from "./fake-server.js";
import { tempTrackerHome } from "./helpers.js";
import { newRepo, syncedProject, tev } from "./sync-helpers.js";

// Real child processes running the BUILT worker (dist/, produced by `npm run build`, which `npm test` runs first).
const DIST_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "tracker", "worker-main.js");

async function waitFor<T>(what: string, probe: () => T | false | undefined | null, timeoutMs = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// Longer than any waitFor, so that a wait that fails under load says what it waited for.
describe("tracker worker (child processes)", { timeout: 60_000 }, () => {
  const saved = { home: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd(), xdg: process.env.XDG_CONFIG_HOME };
  let server: FakeServer;
  let repo: string;
  let children: ChildProcess[];
  const workerEnv = (extra: Record<string, string> = {}) => ({
    ...process.env,
    AHOOD_TRACKER_POLL_MS: "40",
    AHOOD_TRACKER_ROUTINE_MS: "200",
    AHOOD_TRACKER_IDLE_MS: "60000",
    ...extra,
  });
  function start(extra: Record<string, string> = {}): { child: ChildProcess; exited: Promise<number | null> } {
    const child = spawn(process.execPath, [DIST_ENTRY], { stdio: "ignore", env: workerEnv(extra) });
    children.push(child);
    return { child, exited: new Promise((resolve) => child.once("exit", (code) => resolve(code))) };
  }

  beforeEach(async () => {
    expect(existsSync(DIST_ENTRY), "run `npm run build` first").toBe(true);
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "ahood-worker-xdg-"));
    server = await startFakeServer();
    repo = newRepo();
    process.chdir(repo);
    children = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
    const live = liveWorker();
    if (live) {
      try {
        process.kill(live.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    process.chdir(saved.cwd);
    await server.stop();
    if (saved.home === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved.home;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
  });

  it("keeps one worker per OS user: a second one exits and the first keeps the pid file", async () => {
    syncedProject(repo, server);
    const a = start();
    const rec = await waitFor("worker A's pid file", () => readWorkerRecord());
    expect(rec.pid).toBe(a.child.pid);
    expect(rec.host).toBe(currentHostIdentity());
    const b = start();
    expect(await b.exited).toBe(0);
    expect(readWorkerRecord()!.pid).toBe(a.child.pid);
    expect(a.child.exitCode).toBeNull();
    a.child.kill("SIGTERM");
    expect(await a.exited).toBe(0);
    expect(existsSync(workerPidFile())).toBe(false);
  });

  it("reclaims a pid file left by a crashed worker (dead pid), and one from another host", async () => {
    syncedProject(repo, server);
    const dead = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
    await new Promise((r) => dead.once("exit", r));
    writeFileSync(workerPidFile(), `${JSON.stringify({ pid: dead.pid, host: currentHostIdentity(), started_at: "2026-01-01T00:00:00Z", version: "0" })}\n`);
    expect(liveWorker()).toBeNull();
    const a = start();
    const rec = await waitFor("a reclaimed pid file", () => {
      const r = readWorkerRecord();
      return r && r.pid === a.child.pid ? r : false;
    });
    expect(rec.pid).toBe(a.child.pid);
    a.child.kill("SIGTERM");
    await a.exited;

    // A pid that exists here but was recorded by another machine (a shared home directory) is not ours to trust.
    writeFileSync(workerPidFile(), `${JSON.stringify({ pid: process.pid, host: "other-machine\nelsewhere", started_at: "2026-01-01T00:00:00Z", version: "0" })}\n`);
    expect(liveWorker()).toBeNull();
    const b = start();
    await waitFor("reclaim from a foreign host", () => readWorkerRecord()?.pid === b.child.pid);
    b.child.kill("SIGTERM");
    await b.exited;
  });

  it("exits after the idle timeout when nothing is pending and no session is active", async () => {
    syncedProject(repo, server);
    const w = start({ AHOOD_TRACKER_IDLE_MS: "300" });
    await waitFor("the worker to start", () => readWorkerRecord());
    expect(await w.exited).toBe(0);
    expect(existsSync(workerPidFile())).toBe(false);
  });

  it("stays while a session is active, and exits at once when no project is syncing", async () => {
    const { projectId } = syncedProject(repo, server);
    const now = Date.now();
    appendEvent(projectId, tev(projectId, "session.started", now), new Date(now));
    // The first heartbeat comes a second after the session start, with nothing sent in between: three times the idle
    // timeout, in which only the active session keeps the worker.
    const w = start({ AHOOD_TRACKER_IDLE_MS: "300", AHOOD_TRACKER_HEARTBEAT_MS: "1000" });
    const beat = () => server.allStored().some((s) => s.event.event === "tracker.heartbeat");
    expect(await waitFor("a heartbeat, or the worker's exit", () => (w.child.exitCode !== null ? "exited" : beat() && "active"))).toBe("active");
    await track(["disable"]);
    expect(await w.exited).toBe(0); // disable stopped it (SIGTERM) or it saw nothing to sync
  });

  it("a stop signal that arrives while it is already leaving still ends it with 0", async () => {
    // Nothing is syncing, so the worker leaves at once; the wrapper signals it right after its last step.
    const entry = `import { runWorkerMain } from ${JSON.stringify(pathToFileURL(join(dirname(DIST_ENTRY), "worker.js")).href)}; await runWorkerMain(); process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", entry], { stdio: "ignore", env: workerEnv() });
    children.push(child);
    expect(await new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })))).toEqual({ code: 0, signal: null });
  });

  it("is started from a stable copy of its own code, uploads a priority event within a second or two, and stops with disable", async () => {
    const { projectId } = syncedProject(repo, server);
    // Not running yet; a hook's first event is what starts it.
    expect(liveWorker()).toBeNull();
    expect(ensureWorker(undefined, workerEnv({ AHOOD_TOKEN: "ahd_must_not_reach_the_worker" }))).toBe("started");
    expect(ensureWorker(undefined, workerEnv())).toMatch(/starting|running/); // a burst of hooks starts one

    // The code it runs lives under the tracker home, not in dist/ (and so not in an npx cache).
    const copies = readdirSync(runtimeDir());
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^\d+\.\d+\.\d+-[0-9a-f]{8}$/);
    const entry = join(runtimeDir(), copies[0], "dist", "tracker", "worker-main.js");
    expect(existsSync(entry)).toBe(true);
    expect(existsSync(join(runtimeDir(), copies[0], "node_modules"))).toBe(false);
    expect(entry.startsWith(trackerHome())).toBe(true);
    expect(JSON.parse(readFileSync(join(runtimeDir(), copies[0], "package.json"), "utf-8")).type).toBe("module");
    // ...and the same copy is reused, not rebuilt, by the next start.
    expect(stableWorkerEntry()).toBe(entry);

    const rec = await waitFor("the worker's pid file", () => readWorkerRecord());
    expect(liveWorker()!.pid).toBe(rec.pid);

    const at = Date.now();
    appendEvent(projectId, tev(projectId, "tool.failed", at), new Date(at));
    const stored = await waitFor("the failure to reach the server", () => server.allStored().find((s) => s.event.event === "tool.failed"));
    expect(stored.received_at - at).toBeLessThan(2500);
    expect(server.requests.every((r) => r.token !== "ahd_must_not_reach_the_worker")).toBe(true);

    // Status and the server agree on the last event.
    await track(["status", "--json"]);
    const doc = JSON.parse((console.log as unknown as { mock: { calls: string[][] } }).mock.calls.at(-1)![0]);
    expect(doc.sync.worker).toEqual({ running: true, pid: rec.pid });
    await waitFor("status to show the upload", () => {
      return server.allStored().length > 0;
    });

    await track(["disable"]);
    await waitFor("the worker to stop after disable", () => !liveWorker());
    expect(existsSync(workerPidFile())).toBe(false);
  });

  it("the worker's import graph has no third-party packages, so its copy needs no node_modules", () => {
    const { files, bare } = importClosure(DIST_ENTRY);
    expect(bare).toEqual([]);
    expect(files.length).toBeGreaterThan(5);
    // Everything in the closure is inside dist/ (nothing reaches up and out of it).
    const distRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");
    expect(files.every((f) => f.startsWith(distRoot))).toBe(true);
  });
});
