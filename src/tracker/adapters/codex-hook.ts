import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { withLock, writeFileAtomic } from "../../lockfile.js";
import { codexHome } from "../../setup/paths.js";
import { consentFor, ensureDeviceSecret, resolveConsentRoot } from "../consent.js";
import { noteSkippedRoot } from "../skipped.js";
import { ensureDir, FILE_MODE, hookStateDir } from "../paths.js";
import { checkExitHidden } from "../classify.js";
import { idOf, mapCodexHook, newCodexState, shellCommandOf, type CodexSessionState } from "./codex-map.js";
import { codexExitCodesOn, EXIT_WAIT_MS, readCodexExit } from "./codex-rollout.js";

// What runs when Codex fires a tracking hook (ahood#2146). It is started once per hook by the stable shim
// (codex-runtime.ts), with the hook's JSON on stdin, and it is built to disappear:
//   - exit code 0 and no output, always, whatever the input, the disk or the queue does (Codex reads stdout as a
//     hook decision, so not a byte is ever printed);
//   - with no consent for the project, or tracking paused, it returns before anything is created. The user-level
//     hooks.json runs it for every Codex session on the machine; this is what keeps it to the projects that opted in;
//   - it only maps the input and appends to the local queue. Nothing is uploaded from here (a worker does that).

const STATE_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

export type HookOutcome = "recorded" | "skipped" | "ignored";

function loadState(path: string, fresh: () => CodexSessionState): CodexSessionState {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as CodexSessionState;
    if (parsed && parsed.v === 1 && typeof parsed.attempts === "object" && Array.isArray(parsed.agents) && Array.isArray(parsed.inputs) && Array.isArray(parsed.endedTurns)) return parsed;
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

/**
 * The `approvals_reviewer` a top-level line of a config.toml sets, or null. A regular expression, not a TOML parser:
 * the hook's copy carries no third-party package. Only lines before the first `[table]` header are top-level.
 */
export function reviewerIn(configText: string): string | null {
  for (const line of configText.split("\n")) {
    const t = line.trim();
    if (t.startsWith("[")) return null;
    const m = /^approvals_reviewer\s*=\s*["']([^"']*)["']\s*(#.*)?$/.exec(t);
    if (m) return m[1];
  }
  return null;
}

/**
 * Whether Codex answers permission requests itself (`approvals_reviewer = "auto_review"`): then a PermissionRequest
 * hook fires and is resolved in 2.5-4.3 s (R0 spike) with nobody waiting, and showing "waiting for you" would be
 * wrong. The project's `.codex/config.toml` wins over the user's; a profile or a one-off `--config` override is not
 * seen (the setting is read, not the running session).
 */
export function autoReviewIn(cwd: string, home: string = codexHome()): boolean {
  let reviewer: string | null = null;
  for (const file of [join(home, "config.toml"), join(cwd, ".codex", "config.toml")]) {
    try {
      if (!existsSync(file)) continue;
      const found = reviewerIn(readFileSync(file, "utf-8"));
      if (found !== null) reviewer = found;
    } catch {
      // unreadable: not a setting
    }
  }
  return reviewer === "auto_review";
}

/** The exit code of the shell command a hook reports, or null. The rollout is only opened when its code would be used. */
async function shellExitOf(payload: Record<string, unknown>, waitMs: number): Promise<number | null> {
  const command = shellCommandOf(payload);
  if (command === null || !codexExitCodesOn() || checkExitHidden(command)) return null;
  return readCodexExit(payload.transcript_path, payload.tool_use_id, payload.turn_id, waitMs);
}

/** One hook input in, at most a few queued events out. Pure of process concerns, so tests call it directly. */
export async function handleCodexHook(input: string, now: Date = new Date(), exitWaitMs: number = EXIT_WAIT_MS): Promise<HookOutcome> {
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
  const consent = consentFor(root);
  if (!consent?.enabled) noteSkippedRoot(root, now);
  if (!consent || !consent.enabled || consent.paused) return "skipped";

  // Everything below is only needed once consent is known, so it is loaded only then: a hook in a project that never
  // opted in costs little more than starting node.
  const [{ appendEvent }, { dropForgotten }] = await Promise.all([import("../queue.js"), import("../project-data.js")]);
  const safeId = idOf(sessionId);
  if (!safeId) return "ignored";
  const secret = ensureDeviceSecret();
  const dir = hookStateDir("codex");
  ensureDir(dir);
  const stateFile = join(dir, `${safeId}.json`);
  const autoReview = payload.hook_event_name === "PermissionRequest" ? autoReviewIn(cwd) : false;
  // Before the lock: the session's other hooks do not wait for it.
  const shellExit = await shellExitOf(payload, exitWaitMs);
  let queued = 0;
  withLock(stateFile, () => {
    const state = loadState(stateFile, () => newCodexState(now));
    const events = mapCodexHook(payload, state, { now, projectId: consent.project_id, secret, autoReview, shellExit });
    state.touched = now.getTime();
    state.projects = [...new Set([...(state.projects ?? []), consent.project_id])];
    writeFileAtomic(stateFile, JSON.stringify(state), FILE_MODE);
    for (const event of events) if (appendEvent(consent.project_id, event, now).status === "queued") queued++;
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
export async function runCodexHookMain(): Promise<void> {
  const started = Date.now();
  setTimeout(() => process.exit(0), 1200).unref();
  try {
    const input = await readStdin();
    // On a machine so slow that the limit above is near, an event without its exit code beats no event.
    await handleCodexHook(input, new Date(), Math.max(0, Math.min(EXIT_WAIT_MS, 600 - (Date.now() - started))));
  } catch {
    // a tracker must never be the reason a turn goes wrong
  }
  process.exit(0);
}
