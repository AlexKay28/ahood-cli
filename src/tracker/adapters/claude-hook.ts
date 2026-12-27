import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { withLock, writeFileAtomic } from "../../lockfile.js";
import { readConsent, readDeviceSecret } from "../consent-read.js";
import { resolveConsentRoot } from "../consent.js";
import { noteSkippedRoot } from "../skipped.js";
import { ensureDir, FILE_MODE, hookStateDir } from "../paths.js";
import type { ClaudeSessionState } from "./claude-map.js";

// What runs when Claude Code fires a tracking hook (ahood#2141). It is started once per hook by the stable shim
// (claude-runtime.ts), with the hook's JSON on stdin, and it is built to disappear:
//   - exit code 0 and no output, always, whatever the input, the disk or the queue does;
//   - with no consent for the project, or tracking paused, it returns before anything is created;
//   - it only maps the input and appends to the local queue. Nothing is uploaded from here (a worker does that) and
//     SessionEnd, whose budget is shared with every other hook, does no more than any other event.

const STATE_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

export type HookOutcome = "recorded" | "skipped" | "ignored";

function loadState(path: string, fresh: () => ClaudeSessionState): ClaudeSessionState {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as ClaudeSessionState;
    if (parsed && parsed.v === 1 && typeof parsed.attempts === "object" && Array.isArray(parsed.seen)) {
      // An unreleased build kept a hash of transcript bytes here: it goes with the next write.
      for (const cursor of Object.values(parsed.agentFiles ?? {})) delete (cursor as { mark?: unknown }).mark;
      return parsed;
    }
  } catch {
    // first event of the session, or a state file that did not survive: start clean
  }
  return fresh();
}

function pruneState(dir: string, now: Date): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      if (now.getTime() - statSync(join(dir, name)).mtimeMs > STATE_MAX_AGE_MS) unlinkSync(join(dir, name));
    }
  } catch {
    // best effort
  }
}

/** One hook input in, at most a few queued events out. Pure of process concerns, so tests call it directly. */
export async function handleClaudeHook(input: string, now: Date = new Date()): Promise<HookOutcome> {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(input);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "ignored";
    payload = parsed as Record<string, unknown>;
  } catch {
    return "ignored";
  }
  const cwd = typeof payload.cwd === "string" ? payload.cwd : null;
  const sessionId = typeof payload.session_id === "string" && payload.session_id !== "" ? payload.session_id : null;
  if (!cwd || !sessionId) return "ignored";

  const root = resolveConsentRoot(cwd);
  const consent = readConsent().projects.find((p) => p.root === root) ?? null;
  if (!consent?.enabled) noteSkippedRoot(root, now);
  if (!consent || !consent.enabled || consent.paused) return "skipped";

  // Everything below is only needed once consent is known, so it is loaded only then: a hook in a project that never
  // opted in costs little more than starting node.
  const [{ idOf, mapClaudeHook, newSessionState }, { appendEventWith }, { dropForgotten }] = await Promise.all([import("./claude-map.js"), import("../queue-append.js"), import("../project-data.js")]);
  const safeId = idOf(sessionId);
  if (!safeId) return "ignored";
  const secret = readDeviceSecret();
  const dir = hookStateDir("claude-code");
  ensureDir(dir);
  const stateFile = join(dir, `${safeId}.json`);
  let queued = 0;
  withLock(stateFile, () => {
    const state = loadState(stateFile, () => newSessionState(now));
    const events = mapClaudeHook(payload, state, { now, projectId: consent.project_id, secret });
    state.touched = now.getTime();
    state.projects = [...new Set([...(state.projects ?? []), consent.project_id])];
    writeFileAtomic(stateFile, JSON.stringify(state), FILE_MODE);
    for (const event of events) if (appendEventWith(consent.project_id, event, now, withLock).status === "queued") queued++;
  });
  dropForgotten(consent.project_id);
  if (payload.hook_event_name === "SessionStart") pruneState(dir, now);
  // Sync mode only: the worker is what uploads, and it is started lazily by the first event that needs it.
  if (queued > 0 && consent.mode === "sync") (await import("../worker.js")).ensureWorker();
  return "recorded";
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

/** The process entry. Never throws, prints nothing, and does not outlive a stuck stdin. */
export async function runClaudeHookMain(): Promise<void> {
  setTimeout(() => process.exit(0), 1200).unref();
  try {
    await handleClaudeHook(await readStdin());
  } catch {
    // a tracker must never be the reason a turn goes wrong
  }
  process.exit(0);
}
