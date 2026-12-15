import { confirm, isInteractive } from "../confirm.js";
import { parseArgs } from "../flags.js";
import { trackUsage } from "../help.js";
import { printJson } from "../json-output.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { UsageError } from "../usage-error.js";
import {
  CONSENT_TEXT,
  CONSENT_VERSION,
  consentFor,
  disableProject,
  enableProject,
  readConsent,
  resolveProjectRoot,
  setPaused,
  type ProjectConsent,
} from "../tracker/consent.js";
import { trackerHome } from "../tracker/paths.js";
import { deleteQueue, queueStats, readDropped, readEvents } from "../tracker/queue.js";
import { fieldPaths, NEVER_RECORDED, sampleToolEvent } from "../tracker/record.js";

// `ahood track` (ahood#2139): consent and control for LOCAL-ONLY activity
// tracking. One command that dispatches its own verbs, like `evolution`.
// Nothing here uploads, spawns a process or touches a harness's settings; and
// nothing here creates a file unless the verb is enable (or acts on state that
// enable made). `ahood track connect` is a later step and says so.

const verbs = ["status", "enable", "preview", "pause", "resume", "disable"] as const;
type Verb = (typeof verbs)[number];

function isVerb(word: string): word is Verb {
  return (verbs as readonly string[]).includes(word);
}

/** Status of this project, as the --json document and the source of the prose. */
export type TrackStatus = {
  mode: "off" | "local";
  enabled: boolean;
  paused: boolean;
  project: { id: string | null; root: string };
  consent: { version: number; consented_at: string; fields: ProjectConsent["fields"] } | null;
  queue: { segments: number; bytes: number; events: number; corrupt_lines: number };
  dropped: Record<string, number> & { total: number };
  capabilities: string[];
  state_home: string;
  consent_file_unreadable: boolean;
};

export function trackStatus(root: string = resolveProjectRoot()): TrackStatus {
  const read = readConsent();
  const consent = read.projects.find((p) => p.root === root) ?? null;
  const id = consent?.project_id ?? null;
  const stats = id ? queueStats(id) : { segments: 0, bytes: 0 };
  const queued = id && stats.segments > 0 ? readEvents(id) : { events: [], corrupt: 0 };
  const dropped = id ? readDropped(id) : { total: 0 };
  const enabled = Boolean(consent?.enabled);
  return {
    mode: enabled ? "local" : "off",
    enabled,
    paused: Boolean(consent?.enabled && consent.paused),
    project: { id, root },
    consent: consent ? { version: consent.consent_version, consented_at: consent.consented_at, fields: consent.fields } : null,
    queue: { segments: stats.segments, bytes: stats.bytes, events: queued.events.length, corrupt_lines: queued.corrupt },
    dropped: dropped as TrackStatus["dropped"],
    capabilities: [],
    state_home: trackerHome(),
    consent_file_unreadable: read.unreadable,
  };
}

function printStatus(s: TrackStatus): void {
  const state = !s.enabled ? "off" : s.paused ? "local (paused)" : "local";
  console.log(`Tracking: ${state}`);
  console.log(`Project:  ${sanitizeForTerminal(s.project.root, 300)}${s.project.id ? ` (${s.project.id})` : ""}`);
  if (s.consent) {
    const fields = Object.entries(s.consent.fields)
      .filter(([, on]) => on)
      .map(([name]) => name)
      .join(", ");
    console.log(`Consent:  v${s.consent.version}, ${s.consent.consented_at}; fields: ${fields}`);
  } else {
    console.log("Consent:  none for this project -- `ahood track enable --local` turns local tracking on");
  }
  if (s.consent_file_unreadable) console.log("Warning:  the tracker consent file is unreadable, so nothing is recorded until it is fixed or removed.");
  console.log(`Queue:    ${s.queue.events} event(s) in ${s.queue.segments} segment(s), ${s.queue.bytes} bytes${s.queue.corrupt_lines ? `, ${s.queue.corrupt_lines} unreadable line(s)` : ""}`);
  const reasons = Object.entries(s.dropped).filter(([k, n]) => k !== "total" && n > 0);
  console.log(`Dropped:  ${s.dropped.total}${reasons.length ? ` (${reasons.map(([k, n]) => `${k} ${n}`).join(", ")})` : ""}`);
  console.log("Upload:   none (local-only; capabilities: none)");
}

function out(json: boolean, doc: Record<string, unknown>, prose: () => void): void {
  if (json) printJson(doc);
  else prose();
}

async function enable(args: string[]): Promise<void> {
  // A generic confirmation flag is exactly what a script or an agent passes to
  // everything. Consent to being recorded must be a separate, deliberate act.
  if (args.some((a) => a === "--yes" || a === "-y")) {
    throw new UsageError(`--yes does not enable tracking: consent to being recorded is its own flag. Pass --consent (or answer the prompt in a terminal).\n${trackUsage("enable")}`);
  }
  const p = parseArgs(args, { usage: trackUsage("enable"), booleans: ["--json", "--local", "--consent"], max: 0 });
  const json = p.has("--json");
  if (!p.has("--local")) {
    throw new UsageError(`Choose a mode: --local keeps everything on this machine (the only mode so far).\n${trackUsage("enable")}`);
  }
  const root = resolveProjectRoot();
  const existing = consentFor(root);
  if (existing?.enabled) {
    out(json, { enabled: true, already_enabled: true, mode: "local", project_id: existing.project_id, paused: existing.paused, state_home: trackerHome() }, () =>
      console.log(`Local tracking is already on for this project (${existing.project_id})${existing.paused ? ", paused -- `ahood track resume` restarts it" : ""}.`),
    );
    return;
  }
  if (!p.has("--consent")) {
    if (json || !isInteractive()) {
      throw new UsageError(
        `Tracking records what agents do in a project, so it needs your explicit consent. ${json ? "--json leaves" : "There is"} no terminal to ask on: re-run with --consent (a generic --yes or -y never enables tracking).\n${trackUsage("enable")}`,
      );
    }
    for (const line of CONSENT_TEXT) console.error(line);
    console.error(`Project: ${sanitizeForTerminal(root, 300)}`);
    if (!(await confirm("Type yes to enable local tracking for this project: "))) {
      console.error("Aborted. Tracking stays off.");
      return;
    }
  } else {
    // Stderr, so a --json caller still gets the words it agreed to in its logs.
    for (const line of CONSENT_TEXT) console.error(line);
  }
  const { consent } = enableProject(root);
  out(
    json,
    {
      enabled: true,
      already_enabled: false,
      mode: "local",
      project_id: consent.project_id,
      root,
      paused: false,
      fields: consent.fields,
      consent_version: CONSENT_VERSION,
      consented_at: consent.consented_at,
      state_home: trackerHome(),
    },
    () => console.log(`Local tracking is on for ${sanitizeForTerminal(root, 300)} (${consent.project_id}). \`ahood track preview\` shows exactly what is recorded; \`ahood track disable\` turns it off.`),
  );
}

function preview(args: string[]): void {
  const p = parseArgs(args, { usage: trackUsage("preview"), booleans: ["--json"], max: 0 });
  const root = resolveProjectRoot();
  const consent = consentFor(root);
  const event = sampleToolEvent(consent?.project_id);
  const fields = fieldPaths(event);
  out(
    p.has("--json"),
    {
      synthetic: true,
      enabled: Boolean(consent?.enabled),
      would_write_to: trackerHome(),
      enabled_fields: consent?.fields ?? { metadata: true, sanitized_names: false },
      never_recorded: NEVER_RECORDED,
      fields,
      sample_event: event,
    },
    () => {
      console.log("A synthetic event, built the way a real one is. Real events carry exactly these fields and no others.");
      console.log(JSON.stringify(event, null, 2));
      console.log(`\nFields: ${fields.join(", ")}`);
      console.log(`Never recorded: ${NEVER_RECORDED.join(", ")}.`);
      console.log(consent?.enabled ? `Written to: ${trackerHome()}` : "Tracking is off for this project, so nothing is written.");
    },
  );
}

function pauseResume(verb: "pause" | "resume", args: string[]): void {
  const p = parseArgs(args, { usage: trackUsage(verb), booleans: ["--json"], max: 0 });
  const paused = verb === "pause";
  const consent = setPaused(resolveProjectRoot(), paused);
  if (!consent) {
    throw new UsageError(`Tracking is not enabled for this project, so there is nothing to ${verb}. Run \`ahood track enable --local\` first.`);
  }
  out(p.has("--json"), { project_id: consent.project_id, paused: consent.paused, mode: "local" }, () =>
    console.log(paused ? "Tracking paused: nothing is recorded until `ahood track resume`." : "Tracking resumed."),
  );
}

function disable(args: string[]): void {
  const p = parseArgs(args, { usage: trackUsage("disable"), booleans: ["--json", "--delete-data"], max: 0 });
  const root = resolveProjectRoot();
  const wipe = p.has("--delete-data");
  const before = consentFor(root);
  if (!before) {
    out(p.has("--json"), { disabled: false, was_enabled: false, data_deleted: false }, () => console.log("Tracking was not enabled for this project; nothing to remove."));
    return;
  }
  const hasData = queueStats(before.project_id).segments > 0;
  // The record stays (as disabled, same id) only while it still owns queued data the user chose to keep.
  disableProject(root, hasData && !wipe);
  const deleted = wipe ? deleteQueue(before.project_id) : false;
  out(
    p.has("--json"),
    { disabled: true, was_enabled: before.enabled, project_id: before.project_id, data_deleted: deleted, data_kept: hasData && !wipe },
    () =>
      console.log(
        `Tracking disabled for ${sanitizeForTerminal(root, 300)}.` +
          (deleted ? " Its queued events were deleted." : hasData ? " Its queued events were kept; add --delete-data to remove them." : ""),
      ),
  );
}

export async function track(args: string[]): Promise<void> {
  const [first, ...rest] = args;
  // Bare `ahood track` (or only its own flags) is the status read.
  if (first === undefined || first.startsWith("-")) {
    const p = parseArgs(args, { usage: trackUsage("status"), booleans: ["--json"], max: 0 });
    return statusVerb(p.has("--json"));
  }
  if (first === "connect") {
    throw new UsageError("`ahood track connect` is coming soon: uploading activity is not available yet. Local tracking works today: `ahood track enable --local`.");
  }
  if (!isVerb(first)) throw new UsageError(`Unknown track command: ${first}\n${trackUsage()}`);
  switch (first) {
    case "status": {
      const p = parseArgs(rest, { usage: trackUsage("status"), booleans: ["--json"], max: 0 });
      return statusVerb(p.has("--json"));
    }
    case "enable":
      return enable(rest);
    case "preview":
      return preview(rest);
    case "pause":
    case "resume":
      return pauseResume(first, rest);
    case "disable":
      return disable(rest);
  }
}

function statusVerb(json: boolean): void {
  const s = trackStatus();
  if (json) printJson(s);
  else printStatus(s);
}
