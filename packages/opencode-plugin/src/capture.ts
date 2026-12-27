// Activity capture inside the opencode server (ahood#2140): the plugin's tracker path. Hand-written; everything it
// leans on that the CLI also uses -- the event mapper and its allowlist, the classifier, the admission gate, the
// queue writer, the consent reader -- is a verbatim copy under ./tracker/ (rendered from the CLI's own sources by
// `npm run sync-plugin`, checked for drift by tests/opencode-plugin.test.ts), because this package cannot import CLI
// code. So the plugin and the CLI cannot disagree about what is recorded or where it goes.
//
// The opencode server is SHARED: one per user, and the plugin sees the sessions of every project on the machine.
// This file is what keeps that from becoming recording everything:
//
//   1. Consent first, and cheap. Before an event is looked at, the plugin asks whether ANY project has tracking
//      enabled and not paused. That is one stat of ~/.config/ahood/tracker/consent.json, cached for CONSENT_TTL_MS,
//      and a re-read only when the file's mtime or size changed. With no consent file (everyone who never ran
//      `ahood track enable`) the whole cost of an event is a clock read and an integer compare: no file is opened,
//      no directory is created, nothing is mapped.
//   2. Location. OpenCode names the directory a session lives in on `session.created` and on most later events,
//      not on all (usage, execution.started, tool progress carry none), so the directory is remembered per session
//      from the first event that has one. An event of a session whose directory is unknown, or is not inside the
//      root of a consented, unpaused project, is dropped here, before it is mapped or written.
//   3. Type allowlist. The mapper reads only the event types it lists (see opencode-map.ts), never a free-text field.
//
// It never throws into the host: every path is wrapped, and a failure drops the event.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { OpencodeEvent } from "./opencode-api.js";
import { createOpencodeMapper, isCapturedOpencodeType, opencodeEventDirectory, opencodeEventSession, type EventMapper } from "./tracker/adapters/opencode-map.js";
import { nearestGitRoot, parseConsent, projectForgotten, readDeviceSecret, resolveProjectRoot, type ProjectConsent } from "./tracker/consent-read.js";
import { consentFile, ensureDir, FILE_MODE, queueDir, runtimeDir, trackerHome, workerPidFile, workerSpawnMarker } from "./tracker/paths.js";
import { appendEventWith, deleteQueue, recordDrop } from "./tracker/queue-append.js";
import { TRACKER_WORKER_ARGV } from "./generated.js";

/** How long a consent reading is trusted. Enabling or pausing takes effect within this many milliseconds. */
export const CONSENT_TTL_MS = 2000;
const WORKER_CHECK_MS = 5000;
const WORKER_SPAWN_GUARD_MS = 10_000;
const MAX_SESSION_DIRS = 1000;

type Fs = { statSync: typeof statSync; readFileSync: typeof readFileSync };

export type CaptureOptions = {
  now?: () => number;
  /** Test seam: counts what the consent check touches. */
  fs?: Fs;
  /** Test seam: starts the upload worker. Default spawns the CLI's worker detached. */
  spawnWorker?: (argv: string[], env: NodeJS.ProcessEnv) => void;
  env?: NodeJS.ProcessEnv;
};

export interface Capture {
  /** Handles one opencode event. Synchronous, cheap when tracking is off, never throws. */
  handle(event: OpencodeEvent): void;
  /** The live event stream was lost and re-established: record a gap marker for every project written to. */
  markGap(): void;
}

type Snapshot = { checkedAt: number; mtimeMs: number; size: number; projects: ProjectConsent[] };

const inside = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);

export function createCapture(options: CaptureOptions = {}): Capture {
  const now = options.now ?? Date.now;
  const fs: Fs = options.fs ?? { statSync, readFileSync };
  const env = options.env ?? process.env;
  let snapshot: Snapshot | null = null;
  const mappers = new Map<string, EventMapper>();
  const lastWrite = new Map<string, number>();
  // sessionID -> the directories (as reported, and symlink-resolved) the session lives in.
  const sessionDirs = new Map<string, string[]>();
  let secret: Buffer | null | undefined;
  let lastWorkerCheck = 0;

  /** The enabled, unpaused projects, from a cached stat of the consent file. Empty when there is no consent file. */
  function consented(): ProjectConsent[] {
    const t = now();
    if (snapshot && t - snapshot.checkedAt < CONSENT_TTL_MS) return snapshot.projects;
    try {
      const st = fs.statSync(consentFile());
      if (snapshot && snapshot.mtimeMs === st.mtimeMs && snapshot.size === st.size) {
        snapshot = { ...snapshot, checkedAt: t };
        return snapshot.projects;
      }
      const read = parseConsent(fs.readFileSync(consentFile(), "utf-8"));
      snapshot = { checkedAt: t, mtimeMs: st.mtimeMs, size: st.size, projects: read.projects.filter((p) => p.enabled && !p.paused) };
    } catch {
      // No file, or one we cannot read: no consent. Cached like any other answer so an absent file costs one stat per TTL.
      snapshot = { checkedAt: t, mtimeMs: -1, size: -1, projects: [] };
    }
    return snapshot.projects;
  }

  function rememberDirectory(session: string, dir: string): string[] {
    const known = sessionDirs.get(session);
    if (known?.[0] === dir) return known;
    let real = dir;
    try {
      real = realpathSync(dir);
    } catch {
      // a directory that is gone still names the project it was in
    }
    // The project roots the directory resolves to, by the CLI's own rule (resolveConsentRoot): a linked worktree
    // outside its repository belongs to the repository (ahood#2175), and an older record may name the worktree itself.
    // Resolved once per session directory, so an event costs no file read.
    const dirs = [...new Set([dir, real, resolveProjectRoot(dir), nearestGitRoot(dir)])];
    if (sessionDirs.size >= MAX_SESSION_DIRS) sessionDirs.delete(sessionDirs.keys().next().value as string);
    sessionDirs.set(session, dirs);
    return dirs;
  }

  function projectFor(dirs: string[], projects: ProjectConsent[]): ProjectConsent | null {
    let best: ProjectConsent | null = null;
    for (const p of projects) {
      if (dirs.some((d) => inside(d, p.root)) && (!best || p.root.length > best.root.length)) best = p;
    }
    return best;
  }

  function mapperFor(project: ProjectConsent): EventMapper {
    let m = mappers.get(project.project_id);
    if (!m) {
      secret ??= readDeviceSecret();
      m = createOpencodeMapper({ projectId: project.project_id, secret: secret ?? null, now });
      mappers.set(project.project_id, m);
    }
    return m;
  }

  function ensureWorker(): void {
    const t = now();
    if (t - lastWorkerCheck < WORKER_CHECK_MS) return;
    lastWorkerCheck = t;
    try {
      const record = JSON.parse(readFileSync(workerPidFile(), "utf-8")) as { pid?: unknown };
      if (typeof record.pid === "number") {
        try {
          process.kill(record.pid, 0);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EPERM") return;
        }
      }
    } catch {
      // no pid file: no worker
    }
    try {
      try {
        if (t - statSync(workerSpawnMarker()).mtimeMs < WORKER_SPAWN_GUARD_MS) return;
      } catch {
        // no marker
      }
      ensureDir(trackerHome());
      writeFileSync(workerSpawnMarker(), `${process.pid}\n`, { mode: FILE_MODE });
      const childEnv = { ...env };
      // A long-lived process must not inherit the login token or an API override (the stored connection names its own host).
      delete childEnv.AHOOD_TOKEN;
      delete childEnv.AHOOD_API_URL;
      (options.spawnWorker ?? defaultSpawn)(workerArgv(), childEnv);
    } catch {
      // The queue has the event; the next one tries again.
    }
  }

  return {
    handle(event) {
      try {
        const projects = consented();
        if (projects.length === 0) return;
        if (!isCapturedOpencodeType(event.type)) return;
        const session = opencodeEventSession(event);
        if (session === null) return;
        const reported = opencodeEventDirectory(event);
        const dirs = reported !== null ? rememberDirectory(session, reported) : sessionDirs.get(session);
        if (!dirs) return;
        const project = projectFor(dirs, projects);
        if (!project) return;
        const at = now();
        let wrote = false;
        for (const mapped of mapperFor(project).map(event)) {
          const result = appendEventWith(project.project_id, mapped, new Date(at), (_path, fn) => fn());
          wrote ||= result.status === "queued";
        }
        // The consent reading may be up to CONSENT_TTL_MS old: take the event back if the project was deleted since.
        if (projectForgotten(project.project_id)) {
          deleteQueue(project.project_id);
          return;
        }
        if (wrote) {
          lastWrite.set(project.project_id, at);
          if (project.mode === "sync") ensureWorker();
        }
      } catch {
        // Never into the host.
      }
    },
    markGap() {
      try {
        const projects = new Map(consented().map((p) => [p.project_id, p]));
        const at = now();
        for (const [projectId, last] of lastWrite) {
          if (!projects.has(projectId)) continue;
          recordDrop(queueDir(projectId), { reason: "gap_reconnect", count: 1, first_at: new Date(last).toISOString(), last_at: new Date(at).toISOString() }, new Date(at));
          if (projectForgotten(projectId)) deleteQueue(projectId);
        }
      } catch {
        // accounting only
      }
    },
  };
}

/** The newest complete copy of the CLI's worker under the tracker home (what the CLI itself starts), else `npx`. */
function workerArgv(): string[] {
  try {
    const dirs = readdirSync(runtimeDir())
      .filter((d) => {
        try {
          return statSync(join(runtimeDir(), d, ".complete")).isFile();
        } catch {
          return false;
        }
      })
      .sort((a, b) => statSync(join(runtimeDir(), b)).mtimeMs - statSync(join(runtimeDir(), a)).mtimeMs);
    if (dirs.length > 0) return ["node", join(runtimeDir(), dirs[0], "dist", "tracker", "worker-main.js")];
  } catch {
    // no runtime copy yet
  }
  return [...TRACKER_WORKER_ARGV];
}

function defaultSpawn(argv: string[], env: NodeJS.ProcessEnv): void {
  // Not process.execPath: inside opencode that is the opencode binary, not node.
  const child = spawn(argv[0], argv.slice(1), { stdio: "ignore", detached: true, env });
  child.on("error", () => {});
  child.unref();
}
