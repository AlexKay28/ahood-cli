import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  appendEvent,
  deleteQueue,
  enforceCaps,
  MAX_LINE_BYTES,
  QUEUE_MAX_AGE_MS,
  queueStats,
  readCursor,
  readDropped,
  readEvents,
  segmentsOf,
  SEGMENT_MAX_BYTES,
  writeCursor,
} from "../../src/tracker/queue.js";
import { queueDir } from "../../src/tracker/paths.js";
import { makeEvent, tempTrackerHome } from "./helpers.js";

const P = "prj_00000000000000000000beef";

describe("tracker queue", () => {
  const saved = process.env.AHOOD_TRACKER_HOME;
  beforeEach(() => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
  });

  it("appends one JSONL line per event, files 0600 and folders 0700", () => {
    expect(appendEvent(P, makeEvent(P, { event_id: "evt_a" })).status).toBe("queued");
    expect(appendEvent(P, makeEvent(P, { event_id: "evt_b", seq: 2 })).status).toBe("queued");
    const dir = queueDir(P);
    const [seg] = segmentsOf(dir);
    expect(readFileSync(join(dir, seg), "utf-8").trimEnd().split("\n")).toHaveLength(2);
    expect(statSync(join(dir, seg)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(process.env.AHOOD_TRACKER_HOME!).mode & 0o777).toBe(0o700);
    expect(readEvents(P).events.map((e) => e.event_id)).toEqual(["evt_a", "evt_b"]);
  });

  it("drops an oversize event (line >= 4 KB), counts it and writes nothing", () => {
    const big = makeEvent(P, { event: "plan.updated", turn_id: undefined, plan: { version: 1, tasks: Array.from({ length: 200 }, (_, i) => ({ task_ref: `task_${i}_abcdefghijklmnop`, status: "pending", required: true, parent_ref: null })) } });
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(MAX_LINE_BYTES);
    expect(appendEvent(P, big)).toEqual({ status: "dropped", reason: "oversize" });
    expect(segmentsOf(queueDir(P))).toEqual([]);
    expect(readDropped(P)).toMatchObject({ oversize: 1, total: 1 });
  });

  it("an event just under the limit is kept", () => {
    const tasks = (n: number) => Array.from({ length: n }, (_, i) => ({ task_ref: `t${i}`, status: "pending", required: true, parent_ref: null }));
    let n = 1;
    while (Buffer.byteLength(JSON.stringify(makeEvent(P, { event: "plan.updated", turn_id: undefined, plan: { version: 1, tasks: tasks(n + 1) } })) + "\n") < MAX_LINE_BYTES) n++;
    const ok = makeEvent(P, { event: "plan.updated", turn_id: undefined, plan: { version: 1, tasks: tasks(n) } });
    expect(Buffer.byteLength(JSON.stringify(ok) + "\n")).toBeLessThan(MAX_LINE_BYTES);
    expect(appendEvent(P, ok).status).toBe("queued");
  });

  it("reads past a torn final line, a garbage line and an invalid event, counting them", () => {
    appendEvent(P, makeEvent(P, { event_id: "evt_1" }));
    const seg = join(queueDir(P), segmentsOf(queueDir(P))[0]);
    appendFileSync(seg, "{not json}\n");
    appendFileSync(seg, `${JSON.stringify({ ...makeEvent(P, { event_id: "evt_bad" }), prompt: "x" })}\n`);
    appendFileSync(seg, `${JSON.stringify(makeEvent(P, { event_id: "evt_2" }))}\n`);
    appendFileSync(seg, '{"schema_version":1,"event":"turn.sta'); // crash mid-write: no newline
    const r = readEvents(P);
    expect(r.events.map((e) => e.event_id)).toEqual(["evt_1", "evt_2"]);
    expect(r.corrupt).toBe(3);
    // The next append lands on its own line, after the torn bytes: it is never merged into them.
    appendEvent(P, makeEvent(P, { event_id: "evt_3" }));
    expect(readEvents(P).events.map((e) => e.event_id)).toEqual(["evt_1", "evt_2", "evt_3"]);
  });

  it("rotates to a new segment when the current one is full", () => {
    appendEvent(P, makeEvent(P, { event_id: "evt_first" }));
    const dir = queueDir(P);
    const first = segmentsOf(dir)[0];
    writeFileSync(join(dir, first), "x".repeat(SEGMENT_MAX_BYTES), { flag: "a" });
    appendEvent(P, makeEvent(P, { event_id: "evt_second" }));
    expect(segmentsOf(dir)).toHaveLength(2);
  });

  it("size cap deletes the oldest segments, never the newest, and accounts for what went", () => {
    const dir = queueDir(P);
    appendEvent(P, makeEvent(P, { event_id: "evt_0", timestamp: "2026-12-01T00:00:00Z" }));
    const names = ["seg-20261201-0001.jsonl", "seg-20261202-0001.jsonl", "seg-20261203-0001.jsonl"];
    for (const [i, n] of names.entries()) {
      writeFileSync(join(dir, n), `${JSON.stringify(makeEvent(P, { event_id: `evt_old${i}`, timestamp: `2026-12-0${i + 1}T00:00:00Z` }))}\n${"\n".repeat(0)}`);
      appendFileSync(join(dir, n), " ".repeat(3 * 1024 * 1024));
    }
    enforceCaps(P, new Date("2026-12-04T00:00:00Z"));
    const left = segmentsOf(dir);
    expect(left.length).toBeLessThan(4);
    expect(left[left.length - 1]).toMatch(/^seg-/);
    const dropped = readDropped(P);
    expect(dropped.cap_size).toBeGreaterThan(0);
    expect(existsSync(join(dir, names[0]))).toBe(false);
  });

  it("age cap deletes segments older than the limit", () => {
    const dir = queueDir(P);
    appendEvent(P, makeEvent(P, { event_id: "evt_new" }));
    const old = join(dir, "seg-20200101-0001.jsonl");
    writeFileSync(old, `${JSON.stringify(makeEvent(P, { event_id: "evt_old", timestamp: "2020-01-01T00:00:00Z" }))}\n`);
    const longAgo = new Date(Date.now() - QUEUE_MAX_AGE_MS - 86_400_000);
    utimesSync(old, longAgo, longAgo);
    enforceCaps(P);
    expect(existsSync(old)).toBe(false);
    expect(readDropped(P)).toMatchObject({ cap_age: 1 });
    expect(readEvents(P).events.map((e) => e.event_id)).toEqual(["evt_new"]);
  });

  it("keeps a cursor and deleteQueue removes only this project's folder", () => {
    appendEvent(P, makeEvent(P));
    appendEvent("prj_0000000000000000000cafe0", makeEvent("prj_0000000000000000000cafe0"));
    writeCursor(P, { segment: segmentsOf(queueDir(P))[0], offset: 12 });
    expect(readCursor(P)).toMatchObject({ offset: 12 });
    expect(queueStats(P).segments).toBe(1);
    expect(deleteQueue(P)).toBe(true);
    expect(existsSync(queueDir(P))).toBe(false);
    expect(readEvents("prj_0000000000000000000cafe0").events).toHaveLength(1);
    expect(deleteQueue(P)).toBe(false);
  });

  it("several processes appending at once lose nothing and never interleave a line", async () => {
    const home = process.env.AHOOD_TRACKER_HOME!;
    const queueUrl = pathToFileURL(resolve(__dirname, "..", "..", "dist", "tracker", "queue.js")).href;
    const workers = 6;
    const each = 40;
    const script = `
      const { appendEvent } = await import(${JSON.stringify(queueUrl)});
      const w = process.argv[1];
      for (let i = 0; i < ${each}; i++) {
        const r = appendEvent(${JSON.stringify(P)}, {
          schema_version: 1, event: "turn.started", event_id: "evt_w" + w + "_" + i, seq: i, timestamp: "2026-12-15T12:00:00Z",
          connection_id: "c" + w, project_id: ${JSON.stringify(P)}, harness: "codex", session_id: "s" + w, agent_id: null,
          parent_agent_id: null, task_ref: null, provenance: {}, turn_id: "t" + i,
        });
        if (r.status !== "queued") { console.error(JSON.stringify(r)); process.exit(3); }
      }`;
    await Promise.all(
      Array.from({ length: workers }, (_, w) =>
        new Promise<void>((done, fail) => {
          execFile(process.execPath, ["--input-type=module", "-e", script, String(w)], { env: { ...process.env, AHOOD_TRACKER_HOME: home } }, (error, _o, stderr) =>
            error ? fail(new Error(`worker ${w}: ${stderr}`)) : done(),
          );
        }),
      ),
    );
    const r = readEvents(P);
    expect(r.corrupt).toBe(0);
    expect(r.events).toHaveLength(workers * each);
    expect(new Set(r.events.map((e) => e.event_id)).size).toBe(workers * each);
    const dir = queueDir(P);
    const lines = segmentsOf(dir).flatMap((s) => readFileSync(join(dir, s), "utf-8").split("\n")).filter((l) => l !== "");
    // Blank lines are allowed (a racing appender may end a line that was merely still being written); torn or merged ones are not.
    expect(lines).toHaveLength(workers * each);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
    expect(readdirSync(dir).some((f) => f === "dropped.jsonl")).toBe(false);
  });
});
