import type { AgentActivityEvent, Harness } from "../agent-activity/schema.js";

// The capture-adapter contract (ahood#2140): one object per coding agent that can feed the local tracker. The
// registry (index.ts) is the only list of them; `ahood track enable|disable|status` and `ahood doctor` go through
// it and never name a harness. A new harness is one module that satisfies this interface plus one line in index.ts.

/**
 * What `status`, `doctor` and the consent text say about a harness's capture:
 *   installed      capture is configured and events from this harness have been recorded for this project;
 *   installed_not_trusted
 *                  capture is configured but the harness has not been told to trust it, so it silently skips it
 *                  (Codex: a hook that is new or changed does nothing until the user reviews it);
 *   not_firing     capture is configured (and trusted, where that is a thing) but no event from it has reached this
 *                  project's queue yet (a session has not run since, the harness did not load the plugin or hooks, or it is paused);
 *   not_installed  capture is not configured for this project (or the harness is not on this machine);
 *   unavailable    the harness's config cannot be read or edited safely (the detail says why).
 */
export type CaptureState = "installed" | "installed_not_trusted" | "not_firing" | "not_installed" | "unavailable";

export type Detected = { detected: boolean; detail: string };

/** What an install or removal did, for `--json` and for the words printed. */
export type CaptureChange = {
  harness: Harness;
  /** A file was edited (or would be): false for "already in place" and for "nothing of ours to remove". */
  changed: boolean;
  /** This install is the one that added capture to the harness's config, so only this install may take it out. */
  installed_by_tracker: boolean;
  config_path: string | null;
  backup: string | null;
  note: string | null;
  /** Set when the harness's config could not be edited; nothing was changed. */
  error: string | null;
};

export type CaptureInspection = {
  harness: Harness;
  label: string;
  state: CaptureState;
  detail: string;
  config_path: string | null;
  /** Timestamp of the newest event from this harness in this project's queue, or null. */
  last_event_at: string | null;
};

export type AdapterMapperOptions = {
  projectId: string;
  /** The device secret that keys check hashes; null leaves check_key out. */
  secret: Buffer | null;
  connectionId?: string;
  now?: () => number;
};

export interface EventMapper {
  /** Zero or more schema v1 events for one raw harness event. Never throws; unknown or content-bearing input maps to []. */
  map(raw: unknown): AgentActivityEvent[];
}

export interface CaptureAdapter {
  /** The `harness` value its events carry. */
  id: Harness;
  /** What a person calls it ("OpenCode"). */
  label: string;
  /** Is the harness on this machine? Cheap: no process is started to ask. */
  detect(): Detected;
  /** One line for the consent text: exactly what installCapture would change. */
  describeInstall(): string;
  /** Makes capture work for the consented project at `projectRoot`. Idempotent; edits only through the shared, backing-up writer. */
  installCapture(projectRoot: string): CaptureChange;
  /** Undoes only what installCapture added for this project, and only when no other tracked project still needs it. */
  removeCapture(projectRoot: string): CaptureChange;
  /** Read-only: is capture in place, and has it fired. */
  inspectCapture(projectRoot: string): CaptureInspection;
  /**
   * Optional: bring whatever the harness's capture runs from up to date after a CLI upgrade, without touching any
   * harness config. Called at the start of every `ahood track` command; must be cheap and a no-op where nothing was installed.
   */
  refresh?(): void;
  /** The event mapper (pure). The harness's own runtime hosts it; the CLI uses it for tests and replay. */
  createMapper(options: AdapterMapperOptions): EventMapper;
}
