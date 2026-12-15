import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createCapture, CONSENT_TTL_MS } from "../../packages/opencode-plugin/src/capture.js";
import { createPlugin } from "../../packages/opencode-plugin/src/server.js";
import type { OpencodeEvent, PluginContext } from "../../packages/opencode-plugin/src/opencode-api.js";
import { enableProject, readDeviceSecret, setPaused, setSyncMode, disableProject } from "../../src/tracker/consent.js";
import { readDroppedRanges, readEvents } from "../../src/tracker/queue.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import { queueDir, trackerHome } from "../../src/tracker/paths.js";
import { createOpencodeMapper, type RawOpencodeEvent } from "../../src/tracker/adapters/opencode-map.js";
import { loadRaw } from "./opencode-helpers.js";
import { tempTrackerHome } from "./helpers.js";

// The plugin's tracker path (ahood#2140) against a stand-in for OpenCode's shared server: consent filtering by
// directory, inertness when nothing is consented, the worker start in sync mode, and gap markers.

const REPO = "/work/repo";
const asEvents = (raws: RawOpencodeEvent[]) => raws as unknown as OpencodeEvent[];
const T0 = Date.parse("2026-12-15T12:00:00Z");

function clock(start = T0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("opencode plugin capture", () => {
  const saved = process.env.AHOOD_TRACKER_HOME;
  beforeEach(() => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
  });

  const feed = (cap: ReturnType<typeof createCapture>, raws: RawOpencodeEvent[]) => asEvents(raws).forEach((e) => cap.handle(e));

  describe("with tracking off", () => {
    it("is inert: one cached stat of the consent file, no read, nothing created, however many events arrive", () => {
      const counts = { stat: 0, read: 0 };
      const real = { statSync, readFileSync };
      const c = clock();
      const cap = createCapture({
        now: c.now,
        fs: {
          statSync: ((...a: Parameters<typeof statSync>) => (counts.stat++, real.statSync(...a))) as typeof statSync,
          readFileSync: ((...a: Parameters<typeof readFileSync>) => (counts.read++, real.readFileSync(...a))) as typeof readFileSync,
        },
      });
      const raws = loadRaw("T3-failing-test");
      for (let i = 0; i < 20; i++) feed(cap, raws);
      expect(counts).toEqual({ stat: 1, read: 0 });
      expect(existsSync(trackerHome())).toBe(false);
      // Past the cache lifetime the question is asked again: one more stat, still no read.
      c.advance(CONSENT_TTL_MS + 1);
      feed(cap, raws);
      expect(counts).toEqual({ stat: 2, read: 0 });
      expect(existsSync(trackerHome())).toBe(false);
      cap.markGap();
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("the whole plugin is inert too: its event loop runs and leaves no trace", async () => {
      const ctx = fakeStream(asEvents(loadRaw("T3-failing-test")));
      await createPlugin({ env: { AHOOD_NO_UPDATE_NOTIFIER: "1" }, markerDir: join(trackerHome(), "..", "markers") }).setup(ctx.context);
      await ctx.done;
      expect(existsSync(trackerHome())).toBe(false);
    });

    it("an unreadable or foreign consent file is no consent: nothing is written", () => {
      enableProject(REPO);
      const file = join(trackerHome(), "consent.json");
      writeFileSync(file, "not json");
      const cap = createCapture({ now: clock().now });
      feed(cap, loadRaw("T3-failing-test"));
      expect(readdirSync(trackerHome()).sort()).toEqual(["consent.json", "device.key"]);
    });

    it("a disabled project records nothing", () => {
      enableProject(REPO);
      disableProject(REPO, true);
      const cap = createCapture({ now: clock().now });
      feed(cap, loadRaw("T3-failing-test"));
      expect(existsSync(join(trackerHome(), "queue"))).toBe(false);
    });

    it("a paused project records nothing, from the next consent reading on", () => {
      const { consent } = enableProject(REPO);
      const c = clock();
      const cap = createCapture({ now: c.now });
      const raws = loadRaw("T3-failing-test");
      feed(cap, raws.slice(0, 10));
      const before = readEvents(consent.project_id).events.length;
      expect(before).toBeGreaterThan(0);
      setPaused(REPO, true);
      c.advance(CONSENT_TTL_MS + 1);
      feed(cap, raws.slice(10));
      expect(readEvents(consent.project_id).events).toHaveLength(before);
    });
  });

  describe("with tracking on: the shared server sees every project", () => {
    it("writes a consented project's session, mapped exactly as the CLI's mapper maps it, and the CLI reads and projects it", () => {
      const { consent } = enableProject(REPO);
      const cap = createCapture({ now: clock().now });
      feed(cap, loadRaw("T3-failing-test"));
      const queued = readEvents(consent.project_id).events;
      const mapper = createOpencodeMapper({ projectId: consent.project_id, secret: readDeviceSecret() });
      const whole = loadRaw("T3-failing-test").flatMap((r) => mapper.map(r));
      expect(queued).toEqual(whole);
      expect(whole.length).toBeGreaterThan(10);
      const p = project(queued);
      expect(p.sessions).toHaveLength(1);
      expect(p.graph.nodes.filter((n) => n.type === "attempt")).toHaveLength(4);
      // The queue is the CLI's own: segment names, mode 0600.
      const dir = queueDir(consent.project_id);
      const [seg] = readdirSync(dir).filter((f) => f.startsWith("seg-"));
      expect(seg).toMatch(/^seg-\d{8}-\d{4}\.jsonl$/);
      expect(statSync(join(dir, seg)).mode & 0o777).toBe(0o600);
    });

    it("drops a session of another directory before it is mapped or written", () => {
      const { consent } = enableProject(REPO);
      const cap = createCapture({ now: clock().now });
      feed(cap, loadRaw("Q5-other-project"));
      expect(existsSync(queueDir(consent.project_id))).toBe(false);
    });

    it("sends each project only its own sessions, interleaved on one stream", () => {
      const a = enableProject(REPO).consent;
      const b = enableProject("/work/other").consent;
      const cap = createCapture({ now: clock().now });
      const mine = loadRaw("T3-failing-test");
      const theirs = loadRaw("Q5-other-project");
      const mixed: RawOpencodeEvent[] = [];
      for (let i = 0; i < Math.max(mine.length, theirs.length); i++) {
        if (mine[i]) mixed.push(mine[i]);
        if (theirs[i]) mixed.push(theirs[i]);
      }
      feed(cap, mixed);
      const ea = readEvents(a.project_id).events;
      const eb = readEvents(b.project_id).events;
      expect(new Set(ea.map((e) => e.session_id))).toEqual(new Set(["ses_T301"]));
      expect(new Set(eb.map((e) => e.session_id))).toEqual(new Set(["ses_Q501"]));
      expect(ea.every((e) => e.project_id === a.project_id) && eb.every((e) => e.project_id === b.project_id)).toBe(true);
    });

    it("matches a project by path prefix, not by string prefix: /work/repository is not inside /work/repo", () => {
      const { consent } = enableProject(REPO);
      const cap = createCapture({ now: clock().now });
      const inRepo = (dir: string, id: string): OpencodeEvent[] => [{ id: `evt_${id}`, type: "session.created", created: T0, location: { directory: dir }, data: { sessionID: `ses_${id}`, location: { directory: dir }, model: { id: "m" } } }];
      for (const e of [...inRepo("/work/repository", "sibling"), ...inRepo("/work", "parent")]) cap.handle(e);
      expect(existsSync(queueDir(consent.project_id))).toBe(false);
      for (const e of inRepo("/work/repo/packages/a", "sub")) cap.handle(e);
      expect(readEvents(consent.project_id).events.map((e) => e.session_id)).toEqual(["ses_sub"]);
    });

    it("learns a session's directory from the first event that has one, and drops events of a session whose directory it never learns", () => {
      const { consent } = enableProject(REPO);
      const cap = createCapture({ now: clock().now });
      // No location anywhere on these: dropped, not guessed.
      cap.handle({ type: "session.execution.started", data: { sessionID: "ses_blind" } });
      cap.handle({ type: "session.execution.succeeded", data: { sessionID: "ses_blind" } });
      expect(existsSync(queueDir(consent.project_id))).toBe(false);
      // The resume capture: execution.started has no location, the step does.
      feed(cap, loadRaw("T7-resume"));
      expect(readEvents(consent.project_id).events.length).toBeGreaterThan(0);
    });

    it("longest root wins when projects are nested", () => {
      const outer = enableProject("/work").consent;
      const inner = enableProject(REPO).consent;
      const cap = createCapture({ now: clock().now });
      feed(cap, loadRaw("T3-failing-test"));
      expect(readEvents(inner.project_id).events.length).toBeGreaterThan(0);
      expect(existsSync(queueDir(outer.project_id))).toBe(false);
    });

    it("never throws into the host, whatever it is fed", () => {
      enableProject(REPO);
      const cap = createCapture({ now: clock().now });
      for (const junk of [null, 5, {}, { type: "session.created" }, { type: "session.created", data: { sessionID: 5 } }, { type: "session.tool.called", location: { directory: REPO }, data: { sessionID: "s", id: "c", input: { command: 7 } } }]) {
        expect(() => cap.handle(junk as unknown as OpencodeEvent)).not.toThrow();
      }
    });

    it("the credential gate still applies: an event the gate rejects is dropped and counted, not queued", () => {
      const { consent } = enableProject(REPO);
      const cap = createCapture({ now: clock().now });
      // An opaque id shaped like a key reaches `session_id` through a hostile event.
      cap.handle({ id: "evt_k", type: "session.created", created: T0, location: { directory: REPO }, data: { sessionID: "sk-ant-api03-abcdefghijklmnopqrstuvwx", location: { directory: REPO } } });
      expect(readEvents(consent.project_id).events).toEqual([]);
      expect(readFileSync(join(queueDir(consent.project_id), "dropped.jsonl"), "utf-8")).toContain('"reason":"secret"');
    });
  });

  describe("sync mode starts the upload worker", () => {
    it("once, from the plugin, with no token in its environment; local-only projects start nothing", () => {
      enableProject(REPO);
      const spawned: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = [];
      const c = clock();
      const cap = createCapture({ now: c.now, env: { AHOOD_TOKEN: "ahd_secret", AHOOD_API_URL: "http://x", PATH: "/bin" }, spawnWorker: (argv, env) => void spawned.push({ argv, env }) });
      feed(cap, loadRaw("T3-failing-test"));
      expect(spawned).toEqual([]);

      setSyncMode(REPO);
      c.advance(CONSENT_TTL_MS + 1);
      feed(cap, loadRaw("T1-single-turn"));
      expect(spawned).toHaveLength(1);
      expect(spawned[0].argv.slice(-1)).toEqual(["__tracker-worker"]);
      expect(spawned[0].argv[0]).toBe("npx");
      expect(spawned[0].env.AHOOD_TOKEN).toBeUndefined();
      expect(spawned[0].env.AHOOD_API_URL).toBeUndefined();
      // Within the check interval a second event does not start a second one.
      feed(cap, loadRaw("T1-single-turn"));
      expect(spawned).toHaveLength(1);
    });
  });

  describe("gaps", () => {
    it("a stream that throws is re-subscribed, and the gap is recorded for the project that was being written", async () => {
      const { consent } = enableProject(REPO);
      const raws = asEvents(loadRaw("T3-failing-test"));
      const waits: number[] = [];
      const ctx = fakeStream(raws.slice(0, 20), { throwAfterFirst: true, second: raws.slice(20) });
      await createPlugin({ env: { AHOOD_NO_UPDATE_NOTIFIER: "1" }, markerDir: join(trackerHome(), "..", "markers"), sleep: async (ms) => void waits.push(ms) }).setup(ctx.context);
      await ctx.done;
      expect(ctx.subscriptions()).toBe(2);
      expect(waits).toEqual([1000]);
      const ranges = readDroppedRanges(consent.project_id).filter((r) => r.reason === "gap_reconnect");
      expect(ranges.length).toBeGreaterThanOrEqual(1);
      expect(ranges[0].first_at).not.toBeNull();
      expect(readEvents(consent.project_id).events.length).toBeGreaterThan(0);
    });

    it("a second server.connected on one subscription is a reconnect underneath us: a gap, not a replay", async () => {
      const { consent } = enableProject(REPO);
      const raws = asEvents(loadRaw("T3-failing-test"));
      const connected = { type: "server.connected", data: {} } as OpencodeEvent;
      const ctx = fakeStream([connected, ...raws.slice(0, 12), connected, ...raws.slice(12)]);
      await createPlugin({ env: { AHOOD_NO_UPDATE_NOTIFIER: "1" }, markerDir: join(trackerHome(), "..", "markers") }).setup(ctx.context);
      await ctx.done;
      // One marker for the reconnect, one for the stream ending afterwards.
      expect(readDroppedRanges(consent.project_id).filter((r) => r.reason === "gap_reconnect")).toHaveLength(2);
    });

    it("gives up after five failed re-subscribes in a row, backing off", async () => {
      enableProject(REPO);
      const waits: number[] = [];
      const ctx = fakeStream([], { alwaysThrow: true });
      await createPlugin({ env: { AHOOD_NO_UPDATE_NOTIFIER: "1" }, markerDir: join(trackerHome(), "..", "markers"), sleep: async (ms) => void waits.push(ms) }).setup(ctx.context);
      await ctx.done;
      expect(waits).toEqual([1000, 2000, 4000, 8000, 16000]);
      expect(ctx.subscriptions()).toBe(6);
    });
  });
});

// --- a stand-in for opencode's context whose event stream is a fixed list ------------------------------------------

function fakeStream(first: OpencodeEvent[], opts: { throwAfterFirst?: boolean; second?: OpencodeEvent[]; alwaysThrow?: boolean } = {}) {
  let subs = 0;
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  const registration = { dispose: async () => {} };
  const context: PluginContext = {
    command: { transform: async () => registration },
    mcp: { transform: async () => registration },
    event: {
      subscribe: () => {
        const n = ++subs;
        return {
          async *[Symbol.asyncIterator]() {
            try {
              if (opts.alwaysThrow) throw new Error("stream lost");
              const list = n === 1 ? first : (opts.second ?? []);
              for (const e of list) yield e;
              if (n === 1 && opts.throwAfterFirst) throw new Error("stream lost");
            } finally {
              if (!opts.alwaysThrow ? !(n === 1 && opts.throwAfterFirst) : subs === 6) setTimeout(finish, 20);
            }
          },
        };
      },
    },
    session: { prompt: async () => undefined, synthetic: async () => undefined, get: async () => ({}) },
  };
  return { context, done, subscriptions: () => subs };
}

// --- the generated plugin code is free of CLI imports ---------------------------------------------------------------

const PLUGIN_SRC = join(__dirname, "..", "..", "packages", "opencode-plugin", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? sources(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
}

describe("the plugin package stays self-contained", () => {
  const files = sources(PLUGIN_SRC);
  const specifiers = (text: string) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'\s]+)["']/g)].map((m) => m[1]);

  it("imports nothing but node built-ins and files inside packages/opencode-plugin/src", () => {
    expect(files.length).toBeGreaterThan(8);
    for (const file of files) {
      for (const spec of specifiers(readFileSync(file, "utf-8"))) {
        if (spec.startsWith("node:")) continue;
        expect(spec.startsWith("."), `${relative(PLUGIN_SRC, file)} imports ${spec}`).toBe(true);
        const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
        expect(target.startsWith(PLUGIN_SRC), `${relative(PLUGIN_SRC, file)} reaches outside the package: ${spec}`).toBe(true);
        expect(existsSync(target), `${relative(PLUGIN_SRC, file)}: ${spec} does not exist`).toBe(true);
      }
    }
  });

  it("the CLI-only modules are not copied: no lock file, no consent writer, no worker, no setup code", () => {
    const names = files.map((f) => relative(PLUGIN_SRC, f));
    for (const forbidden of ["lockfile", "consent.ts", "worker", "uploader", "setup", "queue.ts"]) {
      expect(names.some((n) => n.endsWith(forbidden) || n.includes(`/${forbidden}`)), forbidden).toBe(false);
    }
  });
});
