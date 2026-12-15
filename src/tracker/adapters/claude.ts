import { existsSync } from "node:fs";
import { claudeDir } from "../../setup/paths.js";
import { runner } from "../../setup/runner.js";
import { CLAUDE_HOOK_EVENTS } from "./claude-map.js";
import { hookPointerPath, hookShimPath, installHookRuntime, refreshHookRuntime } from "./claude-runtime.js";
import { hookCommand, inspectSettings, installSettings, removeSettings, settingsPath, type SettingsInspection } from "./claude-settings.js";

// The Claude Code capture adapter (ahood#2141). Pieces, each in its own file:
//   claude-map.ts        hook input -> events (pure)
//   claude-transcript.ts the read-only transcript tail: usage and model
//   claude-hook.ts       what runs inside a hook: consent, state, queue
//   claude-runtime.ts    the stable script and the copy of the code it runs
//   claude-settings.ts   the entries in <project>/.claude/settings.local.json
//
// Tracking off means nothing is installed: installCapture is only called for a project that consented, and
// removeCapture undoes it. With consent removed or paused afterwards the hook, which checks consent itself on every
// run, exits at once without reading or creating anything.

export const CLAUDE_ADAPTER_ID = "claude-code";

export type CaptureDetection = { id: typeof CLAUDE_ADAPTER_ID; installed: boolean; binary: string | null; configDir: string };
export type CaptureInstall = { id: typeof CLAUDE_ADAPTER_ID; changed: boolean; settingsPath: string; backup: string | null; hookScript: string; events: readonly string[] };
export type CaptureRemoval = { id: typeof CLAUDE_ADAPTER_ID; changed: boolean; settingsPath: string; backup: string | null };
export type CaptureInspection = {
  id: typeof CLAUDE_ADAPTER_ID;
  installed: boolean;
  settingsPath: string;
  events: SettingsInspection;
  /** The stable script and the pointer to the copy it runs are both on disk. */
  runtime: boolean;
};

export const claudeAdapter = {
  id: CLAUDE_ADAPTER_ID,

  detect(): CaptureDetection {
    const binary = runner().which("claude");
    const configDir = claudeDir();
    return { id: CLAUDE_ADAPTER_ID, installed: binary !== null || existsSync(configDir), binary, configDir };
  },

  /** Writes the hook script and the entries. Idempotent: a second call changes nothing and writes no backup. */
  installCapture(projectRoot: string): CaptureInstall {
    const runtime = installHookRuntime();
    if (!runtime) throw new Error("The tracker hook is not built (dist/tracker/adapters/claude-hook-main.js is missing); run `npm run build`.");
    const result = installSettings(projectRoot, hookCommand(runtime.shim));
    return { id: CLAUDE_ADAPTER_ID, changed: result.changed, settingsPath: result.path, backup: result.backup, hookScript: runtime.shim, events: CLAUDE_HOOK_EVENTS };
  },

  /** Removes exactly the entries installCapture added. The hook script stays: other projects may use it. */
  removeCapture(projectRoot: string): CaptureRemoval {
    const result = removeSettings(projectRoot);
    return { id: CLAUDE_ADAPTER_ID, changed: result.changed, settingsPath: result.path, backup: result.backup };
  },

  inspectCapture(projectRoot: string): CaptureInspection {
    const events = inspectSettings(projectRoot, hookCommand(hookShimPath()));
    const runtime = existsSync(hookShimPath()) && existsSync(hookPointerPath());
    return { id: CLAUDE_ADAPTER_ID, installed: events.installed.length === CLAUDE_HOOK_EVENTS.length && events.stale.length === 0 && runtime, settingsPath: settingsPath(projectRoot), events, runtime };
  },

  /** After an upgrade: point the stable script at the new code. Does nothing where no capture was ever installed. */
  refreshRuntime: refreshHookRuntime,
};
