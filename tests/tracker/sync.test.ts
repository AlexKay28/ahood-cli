import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ui = vi.hoisted(() => ({ interactive: false, answer: true }));
vi.mock("../../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/confirm.js")>()),
  isInteractive: () => ui.interactive,
  confirm: vi.fn(async () => ui.answer),
}));
// The unit tests drive the uploader by hand; whether a hook starts the worker is its own test below.
const worker = vi.hoisted(() => ({ ensure: vi.fn(() => "running" as const) }));
vi.mock("../../src/tracker/worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tracker/worker.js")>()),
  ensureWorker: worker.ensure,
}));

import { track } from "../../src/commands/track.js";
import { ApiError } from "../../src/http.js";
import { UsageError } from "../../src/usage-error.js";
import { readConnection } from "../../src/tracker/connection.js";
import { consentFor } from "../../src/tracker/consent.js";
import { readCursor, readEvents } from "../../src/tracker/queue.js";
import { connectionFile, queueDir, syncStateFile, trackerHome } from "../../src/tracker/paths.js";
import { recordEvent } from "../../src/tracker/record.js";
import { readInflight, readSyncState, updateSyncState } from "../../src/tracker/sync-state.js";
import { syncStatus } from "../../src/tracker/sync-status.js";
import { ACTIVE_WINDOW_MS, MAX_BATCH_EVENTS, uploadTick } from "../../src/tracker/uploader.js";
import { startFakeServer, type FakeServer } from "./fake-server.js";
import { allFiles, tempTrackerHome } from "./helpers.js";
import { append, clockFor, iso, newRepo, syncedProject, T0, TUNING, tev } from "./sync-helpers.js";

describe("tracker sync: uploader, connect, pause, revoke", () => {
  const saved = { home: process.env.AHOOD_TRACKER_HOME, cwd: process.cwd(), api: process.env.AHOOD_API_URL, xdg: process.env.XDG_CONFIG_HOME, token: process.env.AHOOD_TOKEN };
  let server: FakeServer;
  let repo: string;
  let out: string[];
  let err: string[];
  const json = () => JSON.parse(out[out.length - 1]);

  beforeEach(async () => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "ahood-sync-xdg-"));
    delete process.env.AHOOD_TOKEN;
    server = await startFakeServer();
    process.env.AHOOD_API_URL = server.url;
    repo = newRepo();
    process.chdir(repo);
    ui.interactive = false;
    ui.answer = true;
    worker.ensure.mockClear();
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });
  afterEach(async () => {
    process.chdir(saved.cwd);
    await server.stop();
    for (const [k, v] of [
      ["AHOOD_TRACKER_HOME", saved.home],
      ["AHOOD_API_URL", saved.api],
      ["XDG_CONFIG_HOME", saved.xdg],
      ["AHOOD_TOKEN", saved.token],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe("connect", () => {
    it("shows what will be sent, needs --consent without a terminal, and never takes --yes", async () => {
      await expect(track(["connect"])).rejects.toThrow(/explicit consent/);
      await expect(track(["connect", "--json"])).rejects.toThrow(/--json leaves no terminal/);
      await expect(track(["connect", "--yes"])).rejects.toThrow(/--yes does not start syncing/);
      await expect(track(["connect", "-y", "--consent"])).rejects.toThrow(UsageError);
      // The summary of what would be sent is on stderr even when the answer is no.
      const said = err.join("\n");
      expect(said).toContain("Destination:");
      expect(said).toContain("Device:");
      expect(said).toContain(`Project:     ${repo}`);
      expect(said).toContain("Fields:      schema_version, event, event_id");
      expect(said).toContain("Never sent:");
      // Nothing was created: no consent, no credential, no worker.
      expect(existsSync(trackerHome())).toBe(false);
      expect(server.deviceStarts).toHaveLength(0);
    });

    it("a refusal at the terminal stores nothing", async () => {
      ui.interactive = true;
      ui.answer = false;
      await track(["connect"]);
      expect(err.join("\n")).toContain("Aborted. Nothing was uploaded");
      expect(existsSync(trackerHome())).toBe(false);
      expect(server.deviceStarts).toHaveLength(0);
    });

    it("runs the tracker device flow, stores the token apart from the login, and syncs one event end to end", async () => {
      await track(["connect", "--consent", "--json"]);
      const doc = json();
      expect(doc).toMatchObject({ connected: true, already_connected: false, mode: "sync", destination: { api_url: server.url, account: "alice" } });
      expect(server.deviceStarts).toEqual([{ purpose: "tracker" }]);
      // The prompts of the flow went to stderr, so stdout is one JSON document.
      expect(err.join("\n")).toContain("ABCD-1234");

      const consent = consentFor(repo)!;
      expect(consent).toMatchObject({ enabled: true, mode: "sync", sync: { consent_version: 2 } });
      const conn = readConnection(consent.project_id)!;
      expect(conn.api_url).toBe(server.url);
      expect(conn.account).toBe("alice");
      expect(server.tokens.get(conn.token)).toBe("alice");
      // Separate from the CLI login, owner-only, and in no environment variable.
      expect(statSync(connectionFile(consent.project_id)).mode & 0o777).toBe(0o600);
      expect(existsSync(join(process.env.XDG_CONFIG_HOME!, "ahood", "credentials.json"))).toBe(false);
      expect(Object.values(process.env).some((v) => v === conn.token)).toBe(false);
      for (const f of allFiles(trackerHome())) if (!f.path.includes("/connections/")) expect(f.text).not.toContain(conn.token);
      // Mode is shown by status.
      await track(["status", "--json"]);
      expect(json()).toMatchObject({ mode: "sync", capabilities: ["upload"], sync: { state: "syncing", destination: { account: "alice" }, last_success_at: null } });

      // One session event, then one upload.
      const c = clockFor(consent.project_id);
      append(consent.project_id, tev(consent.project_id, "tool.failed", c.t), c.t);
      const info = await c.tick();
      expect(info.status).toBe("sent");
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0].token).toBe(conn.token);
      const stored = server.allStored();
      expect(stored).toHaveLength(1);
      expect(stored[0].event).toMatchObject({ event: "tool.failed", seq: 1 });
      expect((stored[0].event as { connection_id: string }).connection_id).toMatch(/^conn_[0-9a-f]{16}$/);
      expect(readCursor(consent.project_id)).not.toBeNull();

      await track(["status", "--json"]);
      const sync = json().sync;
      expect(sync).toMatchObject({ state: "syncing", uploaded_events: 1, pending: { events: 0 }, rejected: {}, destination: { account: "alice" } });
      expect(sync.last_success_at).toBe(new Date(c.t).toISOString());
      expect(sync.cursor.server).toEqual({ "claude-code": 1 });
      expect(sync.lag).toEqual({ event_to_queue_ms: 0, queue_to_server_ms: 0 });
      // The server and status agree on the last event.
      expect(sync.uploaded_events).toBe(server.allStored().length);
    }, 20_000);

    it("reports an old server (no activity route) as unavailable before minting anything", async () => {
      server.noRoute = true;
      const error = await track(["connect", "--consent"]).catch((e) => e as Error);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).message).toMatch(/Tracking is unavailable on this server/);
      expect(server.deviceStarts).toHaveLength(0);
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("is idempotent when already syncing", async () => {
      syncedProject(repo, server);
      await track(["connect", "--consent", "--json"]);
      expect(json()).toMatchObject({ connected: true, already_connected: true, mode: "sync" });
      expect(server.deviceStarts).toHaveLength(0);
    });

    it("what was recorded while local-only is never uploaded after connect", async () => {
      await track(["enable", "--local", "--consent", "--no-capture"]);
      const pid = consentFor(repo)!.project_id;
      append(pid, tev(pid, "tool.failed", T0), T0);
      await track(["connect", "--consent", "--json"]);
      expect(await clockFor(pid).tick()).toMatchObject({ status: "idle" });
      expect(server.requests).toHaveLength(0);
      expect(readEvents(pid).events).toHaveLength(1); // still on disk, local
    }, 20_000);
  });


  describe("upload behaviour", () => {
    it("assigns contiguous seq per connection, one connection per harness, and never repeats a batch id", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      for (let i = 0; i < 5; i++) append(projectId, tev(projectId, "turn.started", c.t + i), c.t + i);
      for (let i = 0; i < 3; i++) append(projectId, tev(projectId, "turn.started", c.t + 10 + i, { harness: "codex", session_id: "sess_2" }), c.t + 10 + i);
      for (let i = 0; i < 2; i++) append(projectId, tev(projectId, "turn.started", c.t + 20 + i), c.t + 20 + i);
      expect((await c.tick()).status).toBe("sent");
      // claude-code (5), codex (3), claude-code again (2): three batches, two connections.
      expect(server.requests.map((r) => r.count)).toEqual([5, 3, 2]);
      expect(new Set(server.requests.map((r) => r.batch_id)).size).toBe(3);
      expect(server.connections.size).toBe(2);
      const bySeq = (conn: string) => [...server.connections.get(conn)!.seqs.keys()].sort((a, b) => a - b);
      const [claude, codex] = [server.requests[0].connection_id, server.requests[1].connection_id];
      expect(server.requests[2].connection_id).toBe(claude);
      expect(bySeq(claude)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(bySeq(codex)).toEqual([1, 2, 3]);
      expect(server.cursorOf(claude)).toBe(7);
      expect(server.cursorOf(codex)).toBe(3);
      // The local queue is untouched by the placeholder -> real rewrite; only the wire has the real seq.
      expect(readEvents(projectId).events.every((e) => e.seq === 1)).toBe(true);
    });

    it("sends unknown cost and usage as null, never as 0", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      const usage = { input: null, output: null, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: false };
      append(projectId, tev(projectId, "model.request.completed", c.t, { request_id: "req_1", model: null, usage, cost: { estimated_usd: null, billed_usd: null }, duration_ms: 5 }), c.t);
      await c.tick();
      const sent = server.allStored()[0].event as { cost: unknown; usage: unknown };
      expect(sent.cost).toEqual({ estimated_usd: null, billed_usd: null });
      expect(sent.usage).toEqual(usage);
    });

    it("splits a backlog at the batch caps and keeps seq contiguous across the split", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      const total = MAX_BATCH_EVENTS + 120;
      for (let i = 0; i < total; i++) append(projectId, tev(projectId, "turn.started", c.t + i), c.t + i);
      await c.tick();
      expect(server.requests.map((r) => r.count)).toEqual([MAX_BATCH_EVENTS, 120]);
      expect(server.cursorOf(server.requests[0].connection_id)).toBe(total);
    });

    it("flushes failures, questions and session end at once and routine events every 10 seconds", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "turn.started", c.t), c.t);
      expect((await c.tick()).status).toBe("sent"); // the first flush has nothing to wait for
      expect(server.requests).toHaveLength(1);

      c.advance(1000);
      append(projectId, tev(projectId, "turn.ended", c.t), c.t);
      expect((await c.tick()).status).toBe("waiting"); // routine: held
      c.advance(8000);
      expect((await c.tick()).status).toBe("waiting"); // 9 s after the last flush
      expect(server.requests).toHaveLength(1);
      c.advance(1000);
      expect((await c.tick()).status).toBe("sent"); // 10 s
      expect(server.requests).toHaveLength(2);

      for (const kind of ["tool.failed", "input.requested", "input.resolved", "session.started", "turn.failed", "session.ended"]) {
        c.advance(300);
        append(projectId, tev(projectId, kind, c.t), c.t);
        const before = server.requests.length;
        expect((await c.tick()).status, kind).toBe("sent"); // 300 ms after the previous flush: priority ignores the routine timer
        expect(server.requests.length, kind).toBe(before + 1);
      }
      // A routine event queued behind them still waits.
      c.advance(100);
      append(projectId, tev(projectId, "turn.started", c.t), c.t);
      const n = server.requests.length;
      expect((await c.tick()).status).toBe("waiting");
      expect(server.requests.length).toBe(n);
    });

    it("coalesces priority events that arrive within 250 ms of the last flush into one batch (ahood#2158)", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "turn.started", c.t), c.t);
      expect((await c.tick()).status).toBe("sent");
      c.advance(100);
      append(projectId, tev(projectId, "input.resolved", c.t), c.t);
      const n = server.requests.length;
      expect((await c.tick()).status).toBe("waiting"); // inside the window
      c.advance(50);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      expect((await c.tick()).status).toBe("waiting");
      expect(server.requests.length).toBe(n);
      c.advance(150); // 300 ms after the flush
      expect((await c.tick()).status).toBe("sent");
      expect(server.requests.length).toBe(n + 1); // both events in one request
    });

    it("sends a heartbeat every 30 seconds while a session is active, and none after it ends", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "session.started", c.t), c.t);
      await c.tick();
      const beats = () => server.allStored().filter((s) => s.event.event === "tracker.heartbeat");
      for (let s = 1; s <= 95; s++) {
        c.advance(1000);
        await c.tick();
      }
      // 30, 60 and 90 seconds after the session was first seen.
      expect(beats().map((b) => b.event.timestamp)).toEqual([iso(T0 + 30_000), iso(T0 + 60_000), iso(T0 + 90_000)]);
      expect(beats().every((b) => b.event.session_id === "sess_1" && b.event.harness === "claude-code")).toBe(true);
      // Heartbeats take seq like any event: the connection stays contiguous.
      const conn = server.requests[0].connection_id;
      expect(server.cursorOf(conn)).toBe(server.connections.get(conn)!.seqs.size);

      append(projectId, tev(projectId, "session.ended", c.t), c.t);
      await c.tick();
      const after = beats().length;
      for (let s = 1; s <= 70; s++) {
        c.advance(1000);
        await c.tick();
      }
      expect(beats().length).toBe(after);
      // Heartbeats are made for the batch, not queued: the local queue never holds one.
      expect(readEvents(projectId).events.some((e) => e.event === "tracker.heartbeat")).toBe(false);
    });

    it("survives ten minutes offline and a reconnect with no duplicates and no 409", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      let appended = 0;
      const add = (kind: string) => {
        append(projectId, tev(projectId, kind, c.t, { session_id: `sess_${appended % 3}` }), c.t);
        appended++;
      };
      add("turn.started");
      await c.tick();
      server.offline = true;
      for (let s = 0; s < 600; s += 5) {
        c.advance(5000);
        if (s % 20 === 0) add(s % 40 === 0 ? "tool.failed" : "turn.started");
        await c.tick();
      }
      expect(server.allStored()).toHaveLength(1); // nothing got through
      const status = syncStatus(consentFor(repo)!, c.now())!;
      expect(status.state).toBe("waiting");
      expect(status.pending.events).toBe(appended - 1);
      expect(status.last_error).toMatch(/network/);

      server.offline = false;
      for (let s = 0; s < 400; s += 5) {
        c.advance(5000);
        await c.tick();
      }
      // (Sessions stayed active, so heartbeats rode along; the recorded events are the rest.)
      const recorded = server.allStored().filter((e) => e.event.event !== "tracker.heartbeat");
      expect(recorded).toHaveLength(appended);
      expect(new Set(server.allStored().map((e) => e.event.event_id)).size).toBe(server.allStored().length);
      const conn = server.requests[0].connection_id;
      expect(server.cursorOf(conn)).toBe(server.allStored().length);
      expect(server.conflicts).toBe(0);
      // Every retry of a batch carried the very same events.
      const seen = new Map<string, string>();
      for (const r of server.requests) {
        const body = JSON.stringify(r.events);
        expect(seen.get(r.batch_id) ?? body).toBe(body);
        seen.set(r.batch_id, body);
      }
      expect(syncStatus(consentFor(repo)!, c.now())!.state).toBe("syncing");
    });

    it("a lost response is a replay, not a duplicate and not a conflict", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      server.loseResponses = 1;
      expect((await c.tick()).status).toBe("retry");
      expect(readInflight(projectId)).not.toBeNull();
      c.advance(3000);
      // New events queued meanwhile must not change the batch being retried.
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      expect((await c.tick()).status).toBe("sent");
      expect(server.conflicts).toBe(0);
      expect(server.requests[0].batch_id).toBe(server.requests[1].batch_id);
      expect(server.requests[1].events).toEqual(server.requests[0].events);
      expect(server.allStored()).toHaveLength(2);
      expect(server.cursorOf(server.requests[0].connection_id)).toBe(2);
      expect(readInflight(projectId)).toBeNull();
    });

    it("never resends a conflicting batch id: it abandons the batch and starts a new connection", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      server.failQueue.push({ status: 409, body: { error: "conflict", code: "batch_conflict" } });
      expect((await c.tick()).status).toBe("retry");
      const first = server.requests[0];
      c.advance(3000);
      await c.tick();
      const second = server.requests[1];
      expect(second.batch_id).not.toBe(first.batch_id);
      expect(second.connection_id).not.toBe(first.connection_id);
      expect(server.cursorOf(second.connection_id)).toBe(1);
    });

    it("backs off exponentially up to a bound and honours Retry-After", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      for (let i = 0; i < 11; i++) server.failQueue.push({ status: 500 });
      const gaps: number[] = [];
      for (let i = 0; i < 11; i++) {
        await c.tick();
        gaps.push(Date.parse(readSyncState(projectId).next_attempt_at!) - c.t);
        c.t = Date.parse(readSyncState(projectId).next_attempt_at!);
      }
      expect(gaps).toEqual([2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000, 300000]);

      server.failQueue.push({ status: 429, headers: { "retry-after": "42" } });
      await c.tick();
      expect(Date.parse(readSyncState(projectId).next_attempt_at!) - c.t).toBe(42_000);
      // Nothing is sent before then.
      const n = server.requests.length;
      c.advance(41_000);
      expect((await c.tick()).status).toBe("waiting");
      expect(server.requests.length).toBe(n);
      c.advance(1_000);
      expect((await c.tick()).status).toBe("sent");
    });

    it("treats 503 agent_activity_ingest_disabled as sync paused by the server, and resumes by itself", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      server.ingestDisabled = true;
      await c.tick();
      expect(syncStatus(consentFor(repo)!, c.now())!.state).toBe("server_paused");
      const n = server.requests.length;
      c.advance(299_000);
      expect((await c.tick()).status).toBe("waiting");
      expect(server.requests.length).toBe(n);
      server.ingestDisabled = false;
      c.advance(2_000);
      expect((await c.tick()).status).toBe("sent");
      expect(server.allStored().filter((e) => e.event.event === "tool.failed")).toHaveLength(1);
      expect(syncStatus(consentFor(repo)!, c.now())!.state).toBe("syncing");
    });

    it("a permanently rejected record is counted by reason and does not stop the rest", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      // The server refuses one record (here: it sees another harness on the same connection).
      server.failQueue.push({ status: 200, body: { batch_id: "x", accepted: 0, duplicates: 0, rejected: [{ index: 0, event_id: null, code: "expired" }], cursor: 0, replayed: false } });
      await c.tick();
      const status = syncStatus(consentFor(repo)!, c.now())!;
      expect(status.rejected).toEqual({ expired: 1 });
      expect(status.cursor.server).toEqual({ "claude-code": 0 });
      expect(readCursor(projectId)).not.toBeNull(); // moved on regardless
    });

    it("a record the server permanently refuses is tombstoned: the cursor moves past it, the connection is kept, and nothing is resent (web #2152)", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      for (let i = 0; i < 3; i++) append(projectId, tev(projectId, "turn.started", c.t + i), c.t + i);
      server.forceReject.push({ index: 1, code: "expired" });
      expect((await c.tick()).status).toBe("sent");
      const first = server.requests[0];
      expect(server.connections.get(first.connection_id)!.seqs.size).toBe(2);
      expect(server.connections.get(first.connection_id)!.tombstones.get(2)).toBe("expired");
      let status = syncStatus(consentFor(repo)!, c.now())!;
      // The server's cursor is 3 even though seq 2 was never stored; the refusal is counted by reason.
      expect(status.cursor.server).toEqual({ "claude-code": 3 });
      expect(status.rejected).toEqual({ expired: 1 });
      expect(status.state).toBe("syncing");
      expect(readInflight(projectId)).toBeNull();
      expect(readSyncState(projectId).batches_refused).toBe(0);

      // Later events go out on the SAME connection, continuing at seq 4, and the cursor keeps moving.
      c.advance(15_000);
      for (let i = 0; i < 2; i++) append(projectId, tev(projectId, "turn.started", c.t + 20 + i), c.t + 20 + i);
      expect((await c.tick()).status).toBe("sent");
      expect(server.requests).toHaveLength(2);
      expect(server.requests[1].connection_id).toBe(first.connection_id);
      expect(server.requests[1].events.map((e) => e.seq)).toEqual([4, 5]);
      status = syncStatus(consentFor(repo)!, c.now())!;
      expect(status.cursor.server).toEqual({ "claude-code": 5 });
      expect(status.rejected).toEqual({ expired: 1 });
      // The refused record was never sent again.
      const sent = server.requests.flatMap((r) => r.events.map((e) => e.event_id));
      expect(new Set(sent).size).toBe(sent.length);
    });

    it("counts each permanent reason separately and keeps every reason on one connection", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      for (let i = 0; i < 4; i++) append(projectId, tev(projectId, "turn.started", c.t + i), c.t + i);
      server.forceReject.push({ index: 0, code: "session_event_cap" }, { index: 2, code: "timestamp_in_future" }, { index: 3, code: "scope_mismatch" });
      await c.tick();
      const status = syncStatus(consentFor(repo)!, c.now())!;
      expect(status.rejected).toEqual({ session_event_cap: 1, timestamp_in_future: 1, scope_mismatch: 1 });
      expect(status.cursor.server).toEqual({ "claude-code": 4 });
      expect(Object.keys(status.connections)).toEqual(["claude-code"]);
      expect(readSyncState(projectId).batches_refused).toBe(0);
    });

    describe("a session at the server's event limit (ahood#2268)", () => {
      const status = async () => {
        out = [];
        await track(["status"]);
        const prose = out.join("\n");
        await track(["status", "--json"]);
        return { prose, sync: json().sync };
      };
      /** One batch of three events of `session`, the second one refused for the limit. */
      async function capped(projectId: string, c: ReturnType<typeof clockFor>, session: string) {
        for (let i = 0; i < 3; i++) append(projectId, tev(projectId, "turn.started", c.t + i, { session_id: session }), c.t + i);
        server.forceReject.push({ index: 1, code: "session_event_cap" });
        expect((await c.tick()).status).toBe("sent");
      }

      it("is said in `track status`, and counted once however many batches were refused; nothing is sent again or held back", async () => {
        const { projectId } = syncedProject(repo, server);
        const c = clockFor(projectId);
        expect((await status()).sync.sessions_at_limit).toBe(0);
        expect((await status()).prose).not.toContain("event limit");
        await capped(projectId, c, "sess_1");
        c.advance(15_000);
        await capped(projectId, c, "sess_1");
        c.advance(15_000);
        append(projectId, tev(projectId, "turn.ended", c.t), c.t);
        expect((await c.tick()).status).toBe("sent");
        expect(server.requests).toHaveLength(3);
        const sent = server.requests.flatMap((r) => r.events.filter((e) => e.event !== "tracker.heartbeat").map((e) => e.event_id));
        expect(sent).toHaveLength(7);
        expect(new Set(sent).size).toBe(7);
        expect(server.connections.size).toBe(1);
        const { prose, sync } = await status();
        expect(prose.split("\n").filter((l) => l.includes("limit"))).toEqual([
          "One session reached the event limit of the server. Later events are not counted, so its totals may be too low. Start a new session to be counted in full.",
        ]);
        expect(sync).toMatchObject({ sessions_at_limit: 1, rejected: { session_event_cap: 2 } });
      });

      it("counts two sessions as two, and forgets one that ended", async () => {
        const { projectId } = syncedProject(repo, server);
        const c = clockFor(projectId);
        await capped(projectId, c, "sess_1");
        c.advance(15_000);
        await capped(projectId, c, "sess_2");
        expect((await status()).prose).toContain("2 sessions reached the event limit of the server. Later events are not counted, so their totals may be too low.");
        c.advance(15_000);
        append(projectId, tev(projectId, "session.ended", c.t), c.t);
        await c.tick();
        expect((await status()).sync).toMatchObject({ sessions_at_limit: 1, rejected: { session_event_cap: 2 } });
      });

      it("does not name a session that has been silent since: nothing it does is missed", async () => {
        const { projectId } = syncedProject(repo, server);
        const c = clockFor(projectId);
        await capped(projectId, c, "sess_1");
        const at = (ms: number) => syncStatus(consentFor(repo)!, new Date(T0 + ms))!.sessions_at_limit;
        expect(at(ACTIVE_WINDOW_MS - 1000)).toBe(1);
        expect(at(ACTIVE_WINDOW_MS + 1000)).toBe(0);
        expect(at(24 * 3600_000)).toBe(0);
        expect(readSyncState(projectId).rejected).toEqual({ session_event_cap: 1 });
      });

      it("another refusal, or a record without a usable index, marks no session", async () => {
        const { projectId } = syncedProject(repo, server);
        const c = clockFor(projectId);
        append(projectId, tev(projectId, "turn.started", c.t), c.t);
        for (const rejected of [[{ index: 0, code: "expired" }], [{ code: "session_event_cap" }], [{ index: 7, code: "session_event_cap" }], [{ index: "0", code: "session_event_cap" }]]) {
          const answer = { cursor: 1, accepted: 0, duplicates: 0, rejected };
          append(projectId, tev(projectId, "tool.failed", c.t), c.t);
          await uploadTick(projectId, { now: c.now, tuning: TUNING, fetch: async () => new Response(JSON.stringify(answer), { status: 200 }) });
          c.advance(15_000);
        }
        expect((await status()).sync.sessions_at_limit).toBe(0);
      });
    });

    it("a seq the server already tombstoned is counted as seq_already_committed and is not retried", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      for (let i = 0; i < 2; i++) append(projectId, tev(projectId, "turn.started", c.t + i), c.t + i);
      server.forceReject.push({ index: 1, code: "expired" });
      await c.tick();
      // A server that tombstoned seq 3 before this client used it (a state the client never creates on purpose).
      server.connections.get(server.requests[0].connection_id)!.tombstones.set(3, "invalid_event");
      c.advance(15_000);
      append(projectId, tev(projectId, "turn.started", c.t + 30), c.t + 30);
      expect((await c.tick()).status).toBe("sent");
      const status = syncStatus(consentFor(repo)!, c.now())!;
      expect(status.rejected).toEqual({ expired: 1, seq_already_committed: 1 });
      expect(readInflight(projectId)).toBeNull();
      c.advance(15_000);
      await c.tick();
      // Only a heartbeat may follow: the refused records are not in any later batch.
      const sent = server.requests.flatMap((r) => r.events.filter((e) => e.event !== "tracker.heartbeat").map((e) => e.event_id));
      expect(sent).toHaveLength(3);
      expect(new Set(sent).size).toBe(3);
    });

    it("a batch the server refuses for good (400) is counted and skipped, not retried forever", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      server.failQueue.push({ status: 400, body: { error: "bad", code: "invalid_batch" } });
      await c.tick();
      expect(readSyncState(projectId).batches_refused).toBe(1);
      expect(readInflight(projectId)).toBeNull();
      c.advance(1000);
      expect((await c.tick()).status).toBe("idle");
      expect(server.requests).toHaveLength(1);
      expect(syncStatus(consentFor(repo)!, c.now())!.rejected).toEqual({ batches: 1 });
    });
  });

  describe("pause, revoke, disable", () => {
    it("pause stops upload at once, drops what was waiting, and nothing is backfilled", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "turn.started", c.t), c.t);
      await c.tick();
      c.advance(1000);
      append(projectId, tev(projectId, "turn.started", c.t), c.t); // routine: waiting for the flush
      append(projectId, tev(projectId, "turn.ended", c.t), c.t);
      await track(["pause", "--json"]);
      expect(json()).toMatchObject({ paused: true, mode: "sync", unsent_dropped: 2 });
      await track(["status", "--json"]);
      expect(json().dropped).toMatchObject({ paused: 2, total: 2 });

      // A hook that raced the pause and appended anyway is dropped by the worker's next pass, never sent.
      c.advance(1000);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      const before = server.requests.length;
      expect((await c.tick()).status).toBe("paused");
      c.advance(60_000);
      expect((await c.tick()).status).toBe("paused");
      expect(server.requests.length).toBe(before);

      await track(["resume"]);
      c.advance(1000);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      expect((await c.tick()).status).toBe("sent");
      // Only what was recorded after the resume reached the server: one event from before the pause, one after.
      expect(server.allStored().map((s) => s.event.event).filter((k) => k !== "tracker.heartbeat")).toEqual(["turn.started", "tool.failed"]);
      // Nothing stamped inside the pause window (T0+1 s .. the resume) is there.
      const inside = server.allStored().filter((s) => s.event.event !== "tracker.heartbeat" && Date.parse(s.event.timestamp as string) > T0 + 1000 && Date.parse(s.event.timestamp as string) < T0 + 62_000);
      expect(inside).toHaveLength(0);
    });

    it("pause hands back the seqs of a batch that was built but never sent", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      await c.tick();
      c.advance(300); // past the priority coalescing window
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      server.offline = true;
      await c.tick(); // builds and attempts seq 2, fails
      await track(["pause"]);
      expect(readInflight(projectId)).toBeNull();
      // The attempted batch may or may not be stored; the connection was retired so the next one starts clean at seq 1.
      expect(readSyncState(projectId).connections["claude-code"]).toBeUndefined();
    });

    it("a revoked grant stops uploads and says so", async () => {
      const { projectId, token } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      await c.tick();
      server.revokedTokens.add(token);
      append(projectId, tev(projectId, "tool.failed", c.t + 1), c.t + 1);
      c.advance(1000);
      expect((await c.tick()).status).toBe("halted");
      const n = server.requests.length;
      for (let i = 0; i < 5; i++) {
        c.advance(60_000);
        expect((await c.tick()).status).toBe("halted");
      }
      expect(server.requests.length).toBe(n); // no more requests
      expect(readEvents(projectId).events).toHaveLength(2); // data kept
      await track(["status"]);
      const text = out.join("\n");
      expect(text).toContain("revoked");
      expect(text).toContain("Run `ahood track connect` to sync again.");
      await track(["status", "--json"]);
      expect(json().sync).toMatchObject({ state: "revoked", last_error: "connection_revoked" });
    });

    it("a 401 halts the same way", async () => {
      const { projectId, token } = syncedProject(repo, server);
      server.tokens.delete(token);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      expect((await c.tick()).status).toBe("halted");
      expect(syncStatus(consentFor(repo)!, c.now())!.state).toBe("revoked");
    });

    it("a server without the route: tracking unavailable, data kept, retried an hour later", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      server.noRoute = true;
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      expect((await c.tick()).status).toBe("halted");
      expect(syncStatus(consentFor(repo)!, c.now())).toMatchObject({ state: "unavailable", detail: "tracking unavailable on this server", pending: { events: 1 } });
      c.advance(30 * 60_000);
      expect((await c.tick()).status).toBe("halted");
      server.noRoute = false;
      c.advance(31 * 60_000);
      expect((await c.tick()).status).toBe("sent");
      expect(server.allStored()).toHaveLength(1);
    });

    it("disable deletes the credential and the sync state's token, keeps the data unless asked, and stops syncing", async () => {
      const { projectId } = syncedProject(repo, server);
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      await track(["disable", "--json"]);
      expect(json()).toMatchObject({ disabled: true, credential_deleted: true, data_kept: true });
      expect(existsSync(connectionFile(projectId))).toBe(false);
      expect(consentFor(repo)).toMatchObject({ enabled: false, mode: "local" });
      expect((await c.tick()).status).toBe("refused");
      expect(server.requests).toHaveLength(0);
      expect(readEvents(projectId).events).toHaveLength(1);

      await track(["disable", "--delete-data", "--json"]);
      expect(existsSync(queueDir(projectId))).toBe(false);
    });
  });

  describe("accounts", () => {
    it("never uploads queued data for one account with another account's credential", async () => {
      const { projectId } = syncedProject(repo, server, "alice");
      const c = clockFor(projectId);
      append(projectId, tev(projectId, "tool.failed", c.t), c.t);
      // The binding says alice; the credential on disk says bob.
      const conn = JSON.parse(readFileSync(connectionFile(projectId), "utf-8"));
      writeFileSync(connectionFile(projectId), JSON.stringify({ ...conn, account: "bob" }), { mode: 0o600 });
      expect((await c.tick()).status).toBe("refused");
      expect(server.requests).toHaveLength(0);
      expect(syncStatus(consentFor(repo)!, c.now())!.state).toBe("account_mismatch");
    });

    it("connect as a different account refuses while unsent activity is bound to the first, and --discard-queued drops it", async () => {
      await track(["connect", "--consent", "--json"]);
      const pid = consentFor(repo)!.project_id;
      const c = clockFor(pid);
      append(pid, tev(pid, "tool.failed", c.t), c.t);
      append(pid, tev(pid, "tool.failed", c.t + 1), c.t + 1);
      // Another login on this machine: the CLI is now logged in as bob, and the next device flow mints bob's token.
      server.nextAccount = "bob";
      server.tokens.set("ahd_login_bob", "bob");
      process.env.AHOOD_TOKEN = "ahd_login_bob";
      const before = readConnection(pid)!;
      const error = await track(["connect", "--consent", "--json"]).catch((e) => e as Error);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(/bound to account alice, not bob/);
      expect(readConnection(pid)).toEqual(before); // nothing replaced
      expect(server.requests).toHaveLength(0); // nothing sent to bob
      expect(server.deviceStarts).toHaveLength(1); // refused before a second credential was minted
      expect(readEvents(pid).events).toHaveLength(2);

      await track(["connect", "--consent", "--discard-queued", "--json"]);
      expect(readConnection(pid)!.account).toBe("bob");
      expect(syncStatus(consentFor(repo)!, c.now())!.pending.events).toBe(0);
      await track(["status", "--json"]);
      expect(json().dropped).toMatchObject({ account_changed: 2 });
      expect(await c.tick()).toMatchObject({ status: "idle" });
      expect(server.requests).toHaveLength(0);
      // New activity goes to bob, on a new connection.
      append(pid, tev(pid, "tool.failed", c.t + 5), c.t + 5);
      await c.tick();
      expect(server.requests).toHaveLength(1);
      expect(server.tokens.get(server.requests[0].token!)).toBe("bob");
    }, 30_000);
  });

  describe("workers and hooks", () => {
    it("a never-enabled machine starts no worker and writes no file", () => {
      const result = recordEvent(repo, tev("prj_x", "tool.failed", T0));
      expect(result).toEqual({ status: "skipped", reason: "not_enabled" });
      expect(worker.ensure).not.toHaveBeenCalled();
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("local-only tracking queues but starts no worker", async () => {
      await track(["enable", "--local", "--consent", "--no-capture"]);
      const pid = consentFor(repo)!.project_id;
      expect(recordEvent(repo, tev(pid, "tool.failed", T0))).toMatchObject({ status: "queued" });
      expect(worker.ensure).not.toHaveBeenCalled();
    });

    it("a syncing project starts the worker when an event is queued, and not when paused or dropped", async () => {
      const { projectId } = syncedProject(repo, server);
      expect(recordEvent(repo, tev(projectId, "tool.failed", T0))).toMatchObject({ status: "queued" });
      expect(worker.ensure).toHaveBeenCalledTimes(1);
      expect(recordEvent(repo, { not: "an event" })).toMatchObject({ status: "dropped" });
      expect(worker.ensure).toHaveBeenCalledTimes(1);
      await track(["pause"]);
      expect(recordEvent(repo, tev(projectId, "tool.failed", T0))).toEqual({ status: "skipped", reason: "paused" });
      expect(worker.ensure).toHaveBeenCalledTimes(1);
    });
  });

  it("status of a syncing project lists what the caps dropped and what is still waiting", async () => {
    const { projectId } = syncedProject(repo, server);
    const c = clockFor(projectId, Date.now());
    append(projectId, tev(projectId, "turn.started", c.t), c.t);
    append(projectId, tev(projectId, "turn.started", c.t + 1000), c.t + 1000);
    server.offline = true;
    await c.tick();
    await track(["status"]);
    const text = out.join("\n");
    expect(text).toContain("Upload:   waiting");
    expect(text).toContain("Pending:  2 event(s)");
    expect(text).toContain("Last error: network");
    // TUNING is referenced so a tuning change shows up here.
    expect(TUNING.routineMs).toBe(10_000);
    expect(existsSync(syncStateFile(projectId))).toBe(true);
    updateSyncState(projectId, () => undefined);
  });
});

void uploadTick;
