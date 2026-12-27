import { applyChanges, backupStamp } from "../../setup/file-changes.js";
import { displayPath } from "../../setup/paths.js";
import { opencodeHarness, planPluginCaptureInstall, planPluginCaptureRemove, pluginCaptureState } from "../../setup/harnesses/opencode.js";
import { OPENCODE_PLUGIN_PACKAGE } from "../../setup/templates/opencode-plugin.js";
import { consentFor, idIsShared } from "../consent.js";
import { installsOf, recordInstall, takeInstall, transferOwnership } from "./capture-state.js";
import { lastEventAt } from "./last-event.js";
import { createOpencodeMapper, type RawOpencodeEvent } from "./opencode-map.js";
import type { CaptureAdapter, CaptureChange, CaptureInspection } from "./types.js";

// OpenCode capture (ahood#2140). OpenCode runs ONE server per user that every project's sessions go through, and
// @ahood/opencode-plugin already lives in it, so capture is that plugin plus an in-process consent filter
// (packages/opencode-plugin/src/capture.ts): installing capture means getting the plugin into the `plugins` list of
// opencode's global config, through the same editor and backing-up writer `ahood setup opencode` uses. It does not
// need `ahood setup` to have run, and it does not write the MCP entry setup writes.

const harness = "opencode" as const;
const label = "OpenCode";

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

function installCapture(projectRoot: string): CaptureChange {
  const projectId = projectIdOf(projectRoot);
  if (!projectId) return empty({ error: "Tracking is not enabled for this project, so there is nothing to capture." });
  try {
    const plan = planPluginCaptureInstall();
    const applied = plan.change ? applyChanges([plan.change], { dryRun: false, stamp: backupStamp() })[0] : null;
    recordInstall({ harness, project_id: projectId, config_path: plan.path, added_by_tracker: plan.change !== null, installed_at: new Date().toISOString() });
    return empty({
      changed: plan.change !== null,
      installed_by_tracker: plan.change !== null,
      config_path: plan.path,
      backup: applied?.backup ?? null,
      note: plan.change
        ? `${OPENCODE_PLUGIN_PACKAGE} added to ${displayPath(plan.path)}; OpenCode loads it when it next starts.`
        : `${OPENCODE_PLUGIN_PACKAGE} is already in ${displayPath(plan.path)}.`,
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
      return empty({ config_path: record.config_path, note: `${OPENCODE_PLUGIN_PACKAGE} was already configured before tracking; it was left in place.` });
    }
    // The plugin list is global to the user. Another tracked project still depends on the entry: hand it the duty.
    const others = installsOf(harness);
    if (others.length > 0) {
      transferOwnership(harness, others[0].project_id);
      return empty({ config_path: record.config_path, note: `${OPENCODE_PLUGIN_PACKAGE} was kept: ${others.length} other tracked project(s) still use it.` });
    }
    const plan = planPluginCaptureRemove();
    if (plan.setupManaged) {
      return empty({ config_path: plan.path, note: `${OPENCODE_PLUGIN_PACKAGE} was kept: \`ahood setup\` also manages it (remove it with \`ahood setup --remove\`).` });
    }
    if (!plan.change) return empty({ config_path: plan.path, note: `${OPENCODE_PLUGIN_PACKAGE} was already gone from ${displayPath(plan.path)}.` });
    const applied = applyChanges([plan.change], { dryRun: false, stamp: backupStamp() })[0];
    return empty({ changed: true, config_path: plan.path, backup: applied.backup ?? null, note: `${OPENCODE_PLUGIN_PACKAGE} removed from ${displayPath(plan.path)}.` });
  } catch (error) {
    return failure(error);
  }
}

function inspectCapture(projectRoot: string): CaptureInspection {
  const projectId = projectIdOf(projectRoot);
  const state = pluginCaptureState();
  const base = { harness, label, config_path: state.path, last_event_at: projectId ? lastEventAt(projectId, harness) : null };
  if (state.error) return { ...base, state: "unavailable", detail: state.error };
  if (!state.listed) {
    return { ...base, state: "not_installed", detail: opencodeHarness.detect().installed ? `${OPENCODE_PLUGIN_PACKAGE} is not in ${displayPath(state.path)}` : "OpenCode was not found on this machine" };
  }
  if (base.last_event_at === null) {
    return { ...base, state: "not_firing", detail: `${OPENCODE_PLUGIN_PACKAGE} is configured, but no OpenCode event has been recorded for this project yet (start a session here; OpenCode loads plugins at start-up)` };
  }
  return { ...base, state: "installed", detail: `${OPENCODE_PLUGIN_PACKAGE} is configured; last event ${base.last_event_at}` };
}

export const opencodeAdapter: CaptureAdapter = {
  id: harness,
  label,
  detect() {
    const d = opencodeHarness.detect();
    return { detected: d.installed, detail: d.binary ? `opencode on PATH (${d.binary})` : d.configDirExists ? `config folder ${displayPath(d.configDir)}` : "not found" };
  },
  describeInstall() {
    return `${label}: adds the ${OPENCODE_PLUGIN_PACKAGE} plugin to opencode's global config (${displayPath(pluginCaptureState().path)}), with a backup of the file. It only records sessions in projects you enabled tracking for.`;
  },
  installCapture,
  removeCapture,
  inspectCapture,
  createMapper(options) {
    const mapper = createOpencodeMapper(options);
    return { map: (raw) => mapper.map(raw as RawOpencodeEvent) };
  },
};
