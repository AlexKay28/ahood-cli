import { existsSync } from "node:fs";
import { applyChanges, backupStamp } from "../../setup/file-changes.js";
import { codexHome, displayPath } from "../../setup/paths.js";
import { codexHarness } from "../../setup/harnesses/codex.js";
import { codexHookCommand, hooksFilePath, inspectHooks, planHooksInstall, planHooksRemove, readHookTrust, TRUST_HINT } from "../../setup/harnesses/codex-hooks.js";
import { consentFor, idIsShared } from "../consent.js";
import { installsOf, recordInstall, takeInstall, transferOwnership } from "./capture-state.js";
import { CODEX_HOOK_EVENTS, mapCodexHook, newCodexState } from "./codex-map.js";
import { codexShimPath, installCodexRuntime, refreshCodexRuntime, removeCodexRuntime } from "./codex-runtime.js";
import { lastEventAt } from "./last-event.js";
import type { CaptureAdapter, CaptureChange, CaptureInspection } from "./types.js";

// Codex capture (ahood#2146). Codex runs the command in its hooks.json for each hook event, so capture is five
// entries in the user-level $CODEX_HOME/hooks.json that all run one fixed shim under the tracker home (see
// setup/harnesses/codex-hooks.ts for why user-level and why fixed), installed through the shared planner and
// backing-up writer. The shim hands each hook to the current copy of tracker/adapters/codex-hook.ts, which reads
// the tracker's consent for the session's project and does nothing when there is none.
//
// Codex ALSO needs the user to trust the hooks: a hook that is new or changed is skipped until it has been reviewed,
// silently and per event (R0 spike C6). So installing is only half of it, and `inspectCapture` reports the other
// half: `installed_not_trusted` until Codex's own config.toml says the hooks were reviewed.

const harness = "codex" as const;
const label = "Codex";

const empty = (over: Partial<CaptureChange> = {}): CaptureChange => ({
  harness,
  changed: false,
  installed_by_tracker: false,
  config_path: null,
  backup: null,
  note: null,
  error: null,
  ...over,
});

const failure = (error: unknown): CaptureChange => ({ ...empty(), error: error instanceof Error ? error.message : String(error) });

function projectIdOf(root: string): string | null {
  return consentFor(root)?.project_id ?? null;
}

/** The two steps a first Codex run in a project needs, in the words `enable`, `status`, `doctor` and the README use. */
export const CODEX_FIRST_RUN =
  "Codex will not run the new hooks until you trust them. The first run asks twice: first to trust the folder, then \"Hooks need review\" -- choose Review, then Trust all (or run `/hooks` inside Codex). Until then nothing is recorded, and Codex says nothing about it.";

function installCapture(projectRoot: string): CaptureChange {
  const projectId = projectIdOf(projectRoot);
  if (!projectId) return empty({ error: "Tracking is not enabled for this project, so there is nothing to capture." });
  try {
    const runtime = installCodexRuntime();
    if (!runtime) return empty({ error: "The hook's compiled code was not found next to this CLI (a source checkout needs `npm run build`), so no hooks were installed." });
    const plan = planHooksInstall(codexHookCommand(runtime.shim));
    const applied = plan.change ? applyChanges([plan.change], { dryRun: false, stamp: backupStamp() })[0] : null;
    recordInstall({ harness, project_id: projectId, config_path: plan.path, added_by_tracker: plan.change !== null, installed_at: new Date().toISOString() });
    const untrusted = readHookTrust(inspectHooks(codexHookCommand(runtime.shim)));
    const needsTrust = !untrusted.known || untrusted.untrusted.length > 0;
    const where = displayPath(plan.path);
    return empty({
      changed: plan.change !== null,
      installed_by_tracker: plan.change !== null,
      config_path: plan.path,
      backup: applied?.backup ?? null,
      note:
        (plan.change ? `${CODEX_HOOK_EVENTS.length} Codex hooks (${CODEX_HOOK_EVENTS.join(", ")}) added to ${where}.` : `The Codex hooks are already in ${where}.`) +
        (needsTrust ? ` ${CODEX_FIRST_RUN}` : " Codex already trusts them."),
    });
  } catch (error) {
    return failure(error);
  }
}

function removeCapture(projectRoot: string): CaptureChange {
  const projectId = projectIdOf(projectRoot);
  // Nothing recorded for this project means nothing of ours to remove; that is not worth a line, so no note.
  // A record another folder shares is still that folder's.
  if (!projectId || idIsShared(projectRoot)) return empty();
  try {
    const record = takeInstall(harness, projectId);
    if (!record) return empty();
    if (!record.added_by_tracker) {
      return empty({ config_path: record.config_path, note: "The Codex hooks were already in place before tracking; they were left in place." });
    }
    // hooks.json is global to the user. Another tracked project still depends on the entries: hand it the duty.
    const others = installsOf(harness);
    if (others.length > 0) {
      transferOwnership(harness, others[0].project_id);
      return empty({ config_path: record.config_path, note: `The Codex hooks were kept: ${others.length} other tracked project(s) still use them.` });
    }
    const plan = planHooksRemove();
    removeCodexRuntime();
    if (!plan.change) return empty({ config_path: plan.path, note: `The Codex hooks were already gone from ${displayPath(plan.path)}.` });
    const applied = applyChanges([plan.change], { dryRun: false, stamp: backupStamp() })[0];
    return empty({
      changed: true,
      config_path: plan.path,
      backup: applied.backup ?? null,
      note: `The Codex hooks were removed from ${displayPath(plan.path)}. Codex keeps its own record that you trusted them in ${displayPath(codexHome())}/config.toml; it is harmless and was left alone. If you added hooks to hooks.json after ahood's, Codex may ask you to re-trust those: its trust record includes each hook group's position, and removing ours moves yours up. ahood never reorders your groups.`,
    });
  } catch (error) {
    return failure(error);
  }
}

function inspectCapture(projectRoot: string): CaptureInspection {
  const projectId = projectIdOf(projectRoot);
  const base = { harness, label, config_path: hooksFilePath(), last_event_at: projectId ? lastEventAt(projectId, harness) : null };
  const hooks = inspectHooks(codexHookCommand(codexShimPath()));
  if (hooks.error) return { ...base, state: "unavailable", detail: hooks.error };
  const present = hooks.slots.filter((s) => s.location !== null);
  if (present.length === 0) {
    return { ...base, state: "not_installed", detail: codexHarness.detect().installed ? `the Codex hooks are not in ${displayPath(hooks.path)}` : "Codex was not found on this machine" };
  }
  const missing = hooks.slots.filter((s) => s.location === null).map((s) => s.event);
  const stale = hooks.slots.filter((s) => s.location !== null && !s.exact).map((s) => s.event);
  if (missing.length > 0 || stale.length > 0) {
    const what = missing.length > 0 ? `missing ${missing.join(", ")}` : `out of date: ${stale.join(", ")}`;
    return { ...base, state: "not_installed", detail: `the Codex hooks in ${displayPath(hooks.path)} are incomplete (${what}); re-run \`ahood track enable --local --consent\`` };
  }
  if (!existsSync(codexShimPath())) {
    return { ...base, state: "not_installed", detail: "the hook script the Codex hooks run is gone; re-run `ahood track enable --local --consent`" };
  }
  const trust = readHookTrust(hooks);
  if (trust.known && trust.untrusted.length > 0) {
    return {
      ...base,
      state: "installed_not_trusted",
      detail: `${trust.untrusted.length} of ${CODEX_HOOK_EVENTS.length} hooks are not trusted yet (${trust.untrusted.join(", ")}), and Codex silently skips a hook it was not told to trust: ${TRUST_HINT}`,
    };
  }
  const trustNote = trust.known ? "" : ` (could not check whether Codex trusts them: ${trust.why})`;
  if (base.last_event_at === null) {
    return {
      ...base,
      state: "not_firing",
      detail:
        `the Codex hooks are in ${displayPath(hooks.path)}${trust.known ? " and trusted" : ""}${trustNote}, but no Codex event has been recorded for this project yet. ` +
        `Start a Codex session here. If one already ran, Codex may be skipping a hook whose definition changed: open \`/hooks\` in Codex and review them`,
    };
  }
  return { ...base, state: "installed", detail: `the Codex hooks are in ${displayPath(hooks.path)}${trust.known ? " and trusted" : ""}${trustNote}; last event ${base.last_event_at}` };
}

export const codexAdapter: CaptureAdapter = {
  id: harness,
  label,
  detect() {
    const d = codexHarness.detect();
    return { detected: d.installed, detail: d.binary ? `codex on PATH (${d.binary})` : d.configDirExists ? `config folder ${displayPath(d.configDir)}` : "not found" };
  },
  describeInstall() {
    return (
      `${label}: adds ${CODEX_HOOK_EVENTS.length} hooks (${CODEX_HOOK_EVENTS.join(", ")}) to ${displayPath(hooksFilePath())}, with a backup of the file, all running one script that does nothing in a project you did not enable tracking for. ` +
      "For a command's exit code, and nothing else, it looks into the session file Codex keeps on this machine (AHOOD_CODEX_EXIT_CODES=off turns that off). " +
      "Codex asks you to trust them on its first run: first the folder, then \"Hooks need review\" (Review, then Trust all)."
    );
  },
  installCapture,
  removeCapture,
  inspectCapture,
  /** After an upgrade: point the stable script at the new code. hooks.json is never touched (a changed hook asks for a new review). */
  refresh() {
    refreshCodexRuntime();
  },
  createMapper(options) {
    const state = newCodexState(new Date((options.now ?? Date.now)()));
    const clock = options.now ?? Date.now;
    return {
      map: (raw) => mapCodexHook(raw, state, { now: new Date(clock()), projectId: options.projectId, secret: options.secret, connectionId: options.connectionId }),
    };
  },
};
