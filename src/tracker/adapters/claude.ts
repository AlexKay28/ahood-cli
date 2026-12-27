import { existsSync } from "node:fs";
import { displayPath, claudeDir } from "../../setup/paths.js";
import { runner } from "../../setup/runner.js";
import { consentFor, idIsShared } from "../consent.js";
import { recordInstall, takeInstall } from "./capture-state.js";
import { CLAUDE_HOOK_EVENTS, mapClaudeHook, newSessionState, type ClaudeSessionState } from "./claude-map.js";
import { hookPointerPath, hookShimPath, installHookRuntime, refreshHookRuntime } from "./claude-runtime.js";
import { hookCommand, inspectSettings, installSettings, removeSettings, settingsPath } from "./claude-settings.js";
import { lastEventAt } from "./last-event.js";
import type { CaptureAdapter, CaptureChange, CaptureInspection } from "./types.js";

// The Claude Code capture adapter (ahood#2141). Pieces, each in its own file:
//   claude-map.ts        hook input -> events (pure)
//   claude-transcript.ts the read-only transcript tail: usage and model
//   claude-hook.ts       what runs inside a hook: consent, state, queue
//   claude-runtime.ts    the stable script and the copy of the code it runs
//   claude-settings.ts   the entries in <project>/.claude/settings.local.json
//
// Per D1 (#2135) capture is installed per consented project in that project's own settings.local.json, never in the
// auto-updating plugin. With consent removed or paused afterwards the hook, which checks consent itself on every
// run, exits at once without reading or creating anything.

const harness = "claude-code" as const;
const label = "Claude Code";

const empty = (over: Partial<CaptureChange> = {}): CaptureChange => ({ harness, changed: false, installed_by_tracker: false, config_path: null, backup: null, note: null, error: null, ...over });
const failure = (error: unknown, path: string | null = null): CaptureChange => ({ ...empty({ config_path: path }), error: error instanceof Error ? error.message : String(error) });

function installCapture(projectRoot: string): CaptureChange {
  const consent = consentFor(projectRoot);
  if (!consent) return empty({ error: "Tracking is not enabled for this project, so there is nothing to capture." });
  const path = settingsPath(projectRoot);
  try {
    const runtime = installHookRuntime();
    if (!runtime) return failure("The tracker hook is not built (dist/tracker/adapters/claude-hook-main.js is missing); run `npm run build`.", path);
    const result = installSettings(projectRoot, hookCommand(runtime.shim));
    recordInstall({ harness, project_id: consent.project_id, config_path: path, added_by_tracker: result.changed, installed_at: new Date().toISOString() });
    return empty({
      changed: result.changed,
      installed_by_tracker: result.changed,
      config_path: path,
      backup: result.backup,
      note: result.changed ? `tracking hooks added to ${displayPath(path)}; Claude Code loads them when a session starts.` : `tracking hooks are already in ${displayPath(path)}.`,
    });
  } catch (error) {
    return failure(error, path);
  }
}

function removeCapture(projectRoot: string): CaptureChange {
  const path = settingsPath(projectRoot);
  try {
    const consent = consentFor(projectRoot);
    if (consent && !idIsShared(projectRoot)) takeInstall(harness, consent.project_id);
    const result = removeSettings(projectRoot);
    if (!result.changed) return empty();
    return empty({ changed: true, config_path: path, backup: result.backup, note: `tracking hooks removed from ${displayPath(path)}${result.removedFile ? " (the file held nothing else and was deleted)" : ""}.` });
  } catch (error) {
    return failure(error, path);
  }
}

function inspectCapture(projectRoot: string): CaptureInspection {
  const path = settingsPath(projectRoot);
  const consent = consentFor(projectRoot);
  const base = { harness, label, config_path: path, last_event_at: consent ? lastEventAt(consent.project_id, harness) : null };
  const found = inspectSettings(projectRoot, hookCommand(hookShimPath()));
  if (found.unreadable) return { ...base, state: "unavailable", detail: `${displayPath(path)} is not valid JSON, so tracking hooks cannot be checked or changed` };
  const complete = found.installed.length === CLAUDE_HOOK_EVENTS.length && found.stale.length === 0;
  if (!complete) {
    const detail = found.installed.length === 0 && found.stale.length === 0 ? `no tracking hooks in ${displayPath(path)}` : `tracking hooks in ${displayPath(path)} are incomplete or out of date (${found.missing.length} missing, ${found.stale.length} stale); \`ahood track enable --consent\` repairs them`;
    return { ...base, state: "not_installed", detail };
  }
  if (!existsSync(hookShimPath()) || !existsSync(hookPointerPath())) return { ...base, state: "unavailable", detail: "the tracking hook script is missing; `ahood track enable --consent` restores it" };
  if (base.last_event_at === null) return { ...base, state: "not_firing", detail: "tracking hooks are configured, but no Claude Code event has been recorded for this project yet (start a session here)" };
  return { ...base, state: "installed", detail: `tracking hooks are configured; last event ${base.last_event_at}` };
}

export const claudeAdapter: CaptureAdapter = {
  id: harness,
  label,
  detect() {
    const binary = runner().which("claude");
    const configDir = claudeDir();
    const found = binary !== null || existsSync(configDir);
    return { detected: found, detail: binary ? `claude on PATH (${binary})` : found ? `config folder ${displayPath(configDir)}` : "not found" };
  },
  describeInstall() {
    return `${label}: adds async tracking hooks to <project>/.claude/settings.local.json (with a backup of the file) that run a small script under the tracker folder. Prompts, replies and command text are never read into an event; it only records this project.`;
  },
  installCapture,
  removeCapture,
  inspectCapture,
  createMapper(options) {
    const states = new Map<string, ClaudeSessionState>();
    const clock = () => new Date(options.now ? options.now() : Date.now());
    return {
      map(raw) {
        const payload = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
        const sid = typeof payload.session_id === "string" ? payload.session_id : "";
        let state = states.get(sid);
        if (!state) states.set(sid, (state = newSessionState(clock())));
        try {
          return mapClaudeHook(payload, state, { now: clock(), projectId: options.projectId, secret: options.secret }) as never;
        } catch {
          return [];
        }
      },
    };
  },
  /** After an upgrade: point the stable script at the new code. Does nothing where no capture was ever installed. */
  refresh() {
    refreshHookRuntime();
  },
};
