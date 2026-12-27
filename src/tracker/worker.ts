import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentHostIdentity, isPidDead } from "../lockfile.js";
import { CLI_VERSION } from "../version.js";
import { ensureDir, FILE_MODE, runtimeDir, trackerHome, workerPidFile, workerSpawnMarker } from "./paths.js";
import { dropForgotten } from "./project-data.js";
import { syncProjects, tuning, uploadTick, type Tuning, type UploadOptions } from "./uploader.js";

// The tracker worker (ahood#2143): ONE background process per OS user that uploads every syncing project's
// queue. Hooks stay fast and dependency-free because they only append to the queue; this process owns the
// network.
//
// Lifecycle
//   start   Lazily. `recordEvent` (record.ts) calls `ensureWorker` after it queues an event for a project in
//           sync mode; when no live worker is recorded it spawns one detached and unref'd, the same shape as
//           update-notifier.ts's `__update-check-refresh`. A CLI that never enabled sync never reaches this file's
//           spawn, so it starts nothing and writes nothing.
//   single  worker.pid is claimed with an exclusive create (`wx`), so two racing starters cannot both win; the
//           loser exits at once. The file records pid + host identity + start time. A pid file whose process is
//           dead (isPidDead), or whose host is not this one (a home directory shared over a network), is stale
//           and is reclaimed.
//   crash   Nothing is lost on a crash: the queue, the cursor and the built-but-unacknowledged batch are all on
//           disk (sync-state.ts). The next appended event starts a new worker, which reclaims the stale pid file
//           and resends the same batch.
//   stop    After `idleMs` (default 5 min) with nothing pending and no session sending heartbeats; at once when
//           no project is syncing any more (disable); on SIGTERM/SIGINT/SIGHUP.
//
// Where it runs from
//   Not from wherever the CLI happened to run. `npx` unpacks the package into ~/.npm/_npx/<hash>, which npm may
//   delete while a worker is still alive (or before the next one starts). So the worker is started from a copy
//   of exactly the compiled modules it imports, written under the tracker home:
//     <tracker home>/runtime/<version>-<sha8>/dist/**  and  package.json
//   The copy is keyed by version AND content hash, so a rebuilt checkout never runs a stale copy, and it is
//   made only when a worker has to be started. The worker's import graph must stay free of third-party
//   packages (a test enforces it), because no node_modules is copied. A CLI upgrade does not restart a running
//   worker: the old one idles out and the next start uses the new copy.

export { WORKER_COMMAND } from "./paths.js";

const PID_STALE_SPAWN_MS = 10_000;

export type WorkerRecord = { pid: number; host: string; started_at: string; version: string };

export function readWorkerRecord(): WorkerRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(workerPidFile(), "utf-8")) as Partial<WorkerRecord>;
    return typeof parsed.pid === "number" && typeof parsed.host === "string" ? (parsed as WorkerRecord) : null;
  } catch {
    return null;
  }
}

/** The recorded worker, if it is alive on this host. A pid file naming a dead process or another host is not a worker. */
export function liveWorker(): WorkerRecord | null {
  const record = readWorkerRecord();
  if (!record) return null;
  if (record.host !== currentHostIdentity()) return null;
  return isPidDead(record.pid) ? null : record;
}

/** Takes the pid file. false when a live worker already holds it. A stale file is removed and the claim retried once. */
export function claimWorker(): boolean {
  ensureDir(trackerHome());
  const path = workerPidFile();
  const record: WorkerRecord = { pid: process.pid, host: currentHostIdentity(), started_at: new Date().toISOString(), version: CLI_VERSION };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: FILE_MODE, flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (liveWorker()) return false;
      // Stale: remove only if it is still the stale one we looked at (another starter may have replaced it).
      try {
        rmSync(path);
      } catch {
        // someone else removed it first
      }
    }
  }
  return false;
}

function releaseWorker(): void {
  const record = readWorkerRecord();
  if (record && record.pid === process.pid) rmSync(workerPidFile(), { force: true });
}

// --- the stable copy of the code ------------------------------------------------------------

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'\s]+)["']/g;

/** Every file the entry imports, transitively. `bare` lists third-party specifiers (there must be none). */
export function importClosure(entry: string): { files: string[]; bare: string[] } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const text = readFileSync(file, "utf-8");
    for (const m of text.matchAll(RELATIVE_IMPORT)) {
      const spec = m[1];
      if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
      else if (!spec.startsWith("node:")) bare.add(spec);
    }
  };
  visit(entry);
  return { files: [...files].sort(), bare: [...bare].sort() };
}

/** The compiled worker entry that sits next to this module (dist/), or the repo's dist/ when running from sources (tests). */
export function workerSource(): string | null {
  for (const candidate of ["./worker-main.js", "../../dist/tracker/worker-main.js"]) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Copies the worker's code to <tracker home>/runtime/<version>-<sha8>/ (once) and returns the entry inside it.
 * Falls back to the original path when the closure needs a third-party package, since a copy could not run.
 */
export function stableWorkerEntry(source: string | null = workerSource()): string | null {
  if (!source) return null;
  const distRoot = dirname(dirname(source));
  const { files, bare } = importClosure(source);
  if (bare.length > 0) return source;
  const hash = createHash("sha256");
  for (const f of files) hash.update(relative(distRoot, f)).update("\0").update(readFileSync(f)).update("\0");
  const dir = join(runtimeDir(), `${CLI_VERSION}-${hash.digest("hex").slice(0, 8)}`);
  const entry = join(dir, "dist", relative(distRoot, source));
  if (existsSync(join(dir, ".complete"))) return entry;
  ensureDir(runtimeDir());
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  for (const f of files) {
    const to = join(tmp, "dist", relative(distRoot, f));
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, readFileSync(f), { mode: 0o600 });
  }
  writeFileSync(join(tmp, "package.json"), `${JSON.stringify({ name: "ahood-tracker-runtime", version: CLI_VERSION, type: "module" })}\n`, { mode: 0o600 });
  writeFileSync(join(tmp, ".complete"), "", { mode: 0o600 });
  try {
    renameSync(tmp, dir);
  } catch {
    // Another starter finished the same copy first; theirs is identical.
    rmSync(tmp, { recursive: true, force: true });
  }
  return entry;
}

// --- starting and stopping ----------------------------------------------------------------

export type SpawnWorker = (entry: string, env: NodeJS.ProcessEnv) => void;

const defaultSpawn: SpawnWorker = (entry, env) => {
  const child = spawn(process.execPath, [entry], { stdio: "ignore", detached: true, env });
  child.on("error", () => {});
  child.unref();
};

/** What a hook's environment must not hand to a long-lived process: the login token and the API override (the stored connection names its own host). */
function workerEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.AHOOD_TOKEN;
  delete env.AHOOD_API_URL;
  return env;
}

export type EnsureResult = "running" | "starting" | "started" | "unavailable";

/**
 * Makes sure a worker is running. Cheap when one is (read the pid file, probe the pid). Never throws: a hook
 * that cannot start the worker still queued its event, and the next event tries again.
 */
export function ensureWorker(spawnWorker: SpawnWorker = defaultSpawn, env: NodeJS.ProcessEnv = process.env): EnsureResult {
  try {
    if (liveWorker()) return "running";
    const marker = workerSpawnMarker();
    try {
      if (Date.now() - statSync(marker).mtimeMs < PID_STALE_SPAWN_MS) return "starting";
    } catch {
      // no marker
    }
    const entry = stableWorkerEntry();
    if (!entry) return "unavailable";
    ensureDir(trackerHome());
    writeFileSync(marker, `${process.pid}\n`, { mode: FILE_MODE });
    chmodSync(marker, FILE_MODE);
    spawnWorker(entry, workerEnv(env));
    return "started";
  } catch {
    return "unavailable";
  }
}

/** Asks the worker to stop. true when a live one was signalled. */
export function stopWorker(): boolean {
  const record = liveWorker();
  if (!record) return false;
  try {
    process.kill(record.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

// --- the loop ---------------------------------------------------------------------------------

export type WorkerExit = "idle" | "no_projects" | "already_running" | "stopped";

export type WorkerOptions = {
  tuning?: Tuning;
  now?: () => Date;
  fetch?: UploadOptions["fetch"];
  /** Ends the loop (tests); SIGTERM/SIGINT/SIGHUP do the same in a real worker. */
  signal?: AbortSignal;
  /** Test hook: called after every pass over the projects. */
  onPass?: () => void;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) return resolveSleep();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolveSleep();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

export async function runWorker(options: WorkerOptions = {}): Promise<WorkerExit> {
  const t = options.tuning ?? tuning();
  const now = options.now ?? (() => new Date());
  if (!claimWorker()) return "already_running";
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  for (const s of STOP_SIGNALS) process.on(s, onSignal);
  options.signal?.addEventListener("abort", onSignal, { once: true });
  let lastBusyAt = now().getTime();
  try {
    for (;;) {
      if (stop.signal.aborted) return "stopped";
      const projects = syncProjects();
      if (projects.length === 0) return "no_projects";
      let busy = false;
      for (const project of projects) {
        try {
          const info = await uploadTick(project.project_id, { now, fetch: options.fetch, tuning: t });
          if (info.pending || info.activeSessions > 0 || info.status === "sent") busy = true;
        } catch {
          // A local failure on one project (a full disk, a file another process held) must not stop the others;
          // it is retried on the next pass, and the worker counts it as busy so it does not idle out mid-problem.
          busy = true;
        } finally {
          dropForgotten(project.project_id); // deleted while an upload was on its way
        }
      }
      options.onPass?.();
      if (busy) lastBusyAt = now().getTime();
      else if (now().getTime() - lastBusyAt >= t.idleMs) return "idle";
      await sleep(t.pollMs, stop.signal);
    }
  } finally {
    for (const s of STOP_SIGNALS) process.off(s, onSignal);
    releaseWorker();
  }
}

/**
 * The process entry: `worker-main.js` and the hidden `ahood __tracker-worker` both come here. Its own signal handler
 * stays until the process is gone: `disable` first removes the project and then signals, so a worker that saw "no
 * projects" in between is already leaving, and without a handler it would die by the signal (ahood-cli#327).
 */
export async function runWorkerMain(): Promise<void> {
  let finished = false;
  for (const s of STOP_SIGNALS) process.on(s, () => finished && process.exit(0));
  await runWorker();
  finished = true;
}
