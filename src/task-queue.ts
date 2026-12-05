import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialsDir } from "./credentials.js";
import { apiJson, NetworkError } from "./http.js";

// Offline write queue for `ahood task` (ahood#1998): a task write that fails
// with a NETWORK error (not an HTTP error) is appended to task-queue.jsonl
// next to the credentials, and `ahood task sync` replays it in order. Reads
// are never queued.
export type QueuedWrite = { method: string; path: string; body: unknown; localId?: string };

const CREATE_PATH = "/api/v1/tasks";
const LOCAL_ID = /^local:\d+$/;

export const queueFilePath = () => join(credentialsDir(), "task-queue.jsonl");

export function readQueue(): QueuedWrite[] {
  const path = queueFilePath();
  if (!existsSync(path)) return [];
  const entries: QueuedWrite[] = [];
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as QueuedWrite);
    } catch {
      // A torn line is dropped rather than blocking every later write.
    }
  }
  return entries;
}

function secure(path: string): void {
  chmodSync(path, 0o600);
}

function prepareDir(): void {
  mkdirSync(credentialsDir(), { recursive: true, mode: 0o700 });
}

function writeQueue(entries: QueuedWrite[]): void {
  prepareDir();
  const path = queueFilePath();
  writeFileSync(path, entries.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
  secure(path);
}

function append(entry: QueuedWrite): number {
  prepareDir();
  const path = queueFilePath();
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  secure(path);
  return readQueue().length;
}

const refsLocalId = (path: string) => path.split("/").some((seg) => LOCAL_ID.test(decodeURIComponent(seg)));

function nextLocalId(): string {
  const used = readQueue().map((e) => Number(e.localId?.slice("local:".length) ?? 0));
  return `local:${Math.max(0, ...used) + 1}`;
}

export type WriteOutcome<T> = { queued: false; result: T } | { queued: true; pending: number; localId?: string };

// Sends one write, or queues it when the network is down. A write that names a
// `local:<n>` task can only run after its create syncs, so it queues straight away.
export async function writeOrQueue<T>(method: string, path: string, body: unknown): Promise<WriteOutcome<T>> {
  const init: RequestInit = { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  if (!refsLocalId(path)) {
    try {
      return { queued: false, result: await apiJson<T>(path, init) };
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
    }
  }
  const localId = method === "POST" && path === CREATE_PATH ? nextLocalId() : undefined;
  const pending = append({ method, path, body, ...(localId ? { localId } : {}) });
  return { queued: true, pending, localId };
}

export function reportQueued(outcome: { pending: number }): void {
  console.error(`offline: queued (${outcome.pending} pending) — run \`ahood task sync\``);
}

export type SyncReport = { sent: number; remaining: number; ids: Record<string, string>; failure?: string };

// Replays the queue in order and stops at the first failure, keeping the rest.
// A successful create maps its `local:<n>` to the real id in every later entry.
export async function syncQueue(): Promise<SyncReport> {
  const queue = readQueue();
  const report: SyncReport = { sent: 0, remaining: queue.length, ids: {} };
  while (queue.length > 0) {
    const entry = queue[0];
    try {
      const result = await apiJson<{ id?: string }>(entry.path, {
        method: entry.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry.body),
      });
      queue.shift();
      if (entry.localId && result.id) {
        report.ids[entry.localId] = result.id;
        const from = encodeURIComponent(entry.localId);
        const to = encodeURIComponent(result.id);
        for (const rest of queue) rest.path = rest.path.split("/").map((s) => (s === from ? to : s)).join("/");
      }
      report.sent++;
      writeQueue(queue);
    } catch (error) {
      report.failure = error instanceof Error ? error.message : String(error);
      break;
    }
  }
  report.remaining = queue.length;
  return report;
}
