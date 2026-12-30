import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { confirm, isInteractive, PromptUnansweredError } from "../confirm.js";
import { parseArgs } from "../flags.js";
import { trackUsage } from "../help.js";
import { printJson } from "../json-output.js";
import { homeDir } from "../setup/paths.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { UsageError } from "../usage-error.js";
import {
  assertConsentUsable,
  consentProblem,
  CONSENT_TEXT,
  CONSENT_VERSION,
  consentFor,
  disableProject,
  enableProject,
  idIsShared,
  markDeleting,
  readConsent,
  resolveConsentRoot,
  resolveProjectRoot,
  setPaused,
  sharedIdUploads,
  SYNC_CONSENT_TEXT,
  SYNC_CONSENT_VERSION,
  type ProjectConsent,
} from "../tracker/consent.js";
import { deleteConnection } from "../tracker/connection.js";
import { connectionFile, trackerHome } from "../tracker/paths.js";
import { forgetProject } from "../tracker/project-data.js";
import { clearSkippedRoot, describeNotTracked, notTrackedRoots, type SkippedRoot } from "../tracker/skipped.js";
import { discardPending, pendingCount, queueStats, readDropped, readEvents } from "../tracker/queue.js";
import { abandonInflight } from "../tracker/sync-state.js";
import { syncStatus, type SyncStatus } from "../tracker/sync-status.js";
import { stopWorker } from "../tracker/worker.js";
import { syncProjects } from "../tracker/uploader.js";
import { describeUploadFields, uploadFields } from "../tracker/upload-context.js";
import { connect } from "./track-connect.js";
import { fieldPaths, NEVER_RECORDED, sampleToolEvent } from "../tracker/record.js";
import { ADAPTERS, detectedAdapters, inspectCaptures, installCaptures, refreshCaptures, removeCaptures, type CaptureChange, type CaptureInspection } from "../tracker/adapters/index.js";

// `ahood track` (ahood#2139): consent and control for LOCAL-ONLY activity
// tracking. One command that dispatches its own verbs, like `evolution`.
// Nothing here touches a harness's settings, and nothing here creates a file
// unless the verb is enable or connect (or acts on state those made). Only
// `connect` (track-connect.ts) turns uploading on, and only a project in sync
// mode ever starts the worker (tracker/worker.ts).

const verbs = ["status", "enable", "preview", "pause", "resume", "disable", "connect"] as const;
type Verb = (typeof verbs)[number];

function isVerb(word: string): word is Verb {
  return (verbs as readonly string[]).includes(word);
}

/** Status of this project, as the --json document and the source of the prose. */
export type TrackStatus = {
  /** "unknown" when the consent file, or its record of this project, cannot be read: neither on nor off can be said. */
  mode: "off" | "local" | "sync" | "unknown";
  enabled: boolean;
  paused: boolean;
  project: { id: string | null; root: string };
  consent: { version: number; consented_at: string; fields: ProjectConsent["fields"] } | null;
  queue: { segments: number; bytes: number; events: number; corrupt_lines: number };
  dropped: Record<string, number> & { total: number };
  capabilities: string[];
  /** Per harness: is capture set up for this project, and has it fired (ahood#2140). */
  capture: CaptureInspection[];
  /** Upload progress; null unless this project is in sync mode. */
  sync: SyncStatus | null;
  state_home: string;
  consent_file_unreadable: boolean;
  /** Folders where a hook skipped for missing consent in the last 7 days and tracking is still off (ahood#2176). */
  not_tracked: SkippedRoot[];
};

export function trackStatus(root: string = resolveConsentRoot()): TrackStatus {
  const read = readConsent();
  const consent = read.projects.find((p) => p.root === root) ?? null;
  const id = consent?.project_id ?? null;
  const stats = id ? queueStats(id) : { segments: 0, bytes: 0 };
  const queued = id && stats.segments > 0 ? readEvents(id) : { events: [], corrupt: 0 };
  const dropped = id ? readDropped(id) : { total: 0 };
  const enabled = Boolean(consent?.enabled);
  return {
    mode: consentProblem(root) ? "unknown" : enabled ? (consent?.mode ?? "local") : "off",
    enabled,
    paused: Boolean(consent?.enabled && consent.paused),
    project: { id, root },
    consent: consent ? { version: consent.consent_version, consented_at: consent.consented_at, fields: consent.fields } : null,
    queue: { segments: stats.segments, bytes: stats.bytes, events: queued.events.length, corrupt_lines: queued.corrupt },
    dropped: dropped as TrackStatus["dropped"],
    capabilities: enabled && consent?.mode === "sync" ? ["upload"] : [],
    capture: enabled ? inspectCaptures(root) : [],
    sync: consent ? syncStatus(consent) : null,
    state_home: trackerHome(),
    consent_file_unreadable: read.unreadable || read.invalid.length > 0,
    not_tracked: notTrackedRoots(),
  };
}

function printStatus(s: TrackStatus): void {
  const state = !s.enabled ? s.mode : `${s.mode}${s.paused ? " (paused)" : ""}`;
  console.log(`Tracking: ${state}`);
  console.log(`Project:  ${sanitizeForTerminal(s.project.root, 300)}${s.project.id ? ` (${s.project.id})` : ""}`);
  const problem = consentProblem();
  if (problem) {
    // Whatever else could be printed here (no consent, an empty queue) would be a guess.
    console.log(`Consent:  unknown. ${problem}`);
    return;
  }
  if (s.consent) {
    const fields = Object.entries(s.consent.fields)
      .filter(([, on]) => on)
      .map(([name]) => name)
      .join(", ");
    console.log(`Consent:  v${s.consent.version}, ${s.consent.consented_at}; fields: ${fields}`);
  } else {
    console.log("Consent:  none for this project -- `ahood track enable --local` turns local tracking on");
  }
  if (s.consent_file_unreadable) console.log("Warning:  the tracker consent file has a record of another folder that cannot be used; `ahood doctor` says more.");
  console.log(`Queue:    ${s.queue.events} event(s) in ${s.queue.segments} segment(s), ${s.queue.bytes} bytes${s.queue.corrupt_lines ? `, ${s.queue.corrupt_lines} unreadable line(s)` : ""}`);
  const reasons = Object.entries(s.dropped).filter(([k, n]) => k !== "total" && n > 0);
  console.log(`Dropped:  ${s.dropped.total}${reasons.length ? ` (${reasons.map(([k, n]) => `${k} ${n}`).join(", ")})` : ""}`);
  printNotTracked(s.not_tracked);
  for (const c of s.capture) console.log(`Capture:  ${c.label}: ${c.state.replaceAll("_", " ")} -- ${sanitizeForTerminal(c.detail, 240)}`);
  if (!s.sync) {
    console.log("Upload:   none (local-only; `ahood track connect` sends activity to your account)");
    return;
  }
  const y = s.sync;
  const at = (iso: string | null) => (iso ? iso : "never");
  console.log(`Upload:   ${y.state}${y.detail ? ` (${sanitizeForTerminal(y.detail, 120)})` : ""} -> ${y.destination ? `${y.destination.account ?? "account"} at ${y.destination.api_url}` : "no credential"}`);
  console.log(`Worker:   ${y.worker.running ? `running (pid ${y.worker.pid})` : "not running (starts with the next recorded event)"}`);
  console.log(`Synced:   ${y.uploaded_events} event(s); last success ${at(y.last_success_at)}; last contact ${at(y.last_contact_at)}`);
  console.log(`Pending:  ${y.pending.events} event(s)${y.pending.oldest_age_ms !== null ? `, oldest ${Math.round(y.pending.oldest_age_ms / 1000)}s old` : ""}`);
  if (y.lag.event_to_queue_ms !== null) console.log(`Lag:      event -> queue ${y.lag.event_to_queue_ms} ms, queue -> server ${y.lag.queue_to_server_ms} ms (last batch)`);
  const cursors = Object.entries(y.cursor.server).map(([h, n]) => `${h} ${n ?? "-"}`);
  console.log(`Cursor:   server ${cursors.length ? cursors.join(", ") : "none yet"}`);
  const rej = Object.entries(y.rejected).filter(([, n]) => n > 0);
  console.log(`Rejected: ${rej.length ? rej.map(([k, n]) => `${k} ${n}`).join(", ") : "none"}`);
  if (y.sessions_at_limit > 0) {
    const [who, whose] = y.sessions_at_limit === 1 ? ["One session", "its"] : [`${y.sessions_at_limit} sessions`, "their"];
    console.log(`${who} reached the limit of 20,000 stored events. Later events are not counted, so ${whose} totals may be too low. Start a new session to be counted in full.`);
  }
  for (const r of y.dropped_ranges) console.log(`Dropped:  ${r.count} event(s) (${r.reason}) between ${r.first_at ?? "?"} and ${r.last_at ?? "?"}`);
  if (y.last_error) console.log(`Last error: ${sanitizeForTerminal(y.last_error, 200)}`);
  if (y.state === "revoked") console.log("The server refused the upload credential. Run `ahood track connect` to sync again.");
  if (y.state === "unavailable") console.log("Tracking is unavailable on this server; activity is kept locally and uploaded if the server gains it.");
}

function printNotTracked(roots: SkippedRoot[]): void {
  if (roots.length === 0) return;
  console.log("Not tracked (no consent): sessions in these folders were skipped");
  for (const r of roots) console.log(`  ${describeNotTracked(r)}`);
  console.log("  Run `ahood track enable --local` in a folder to track it, or ignore.");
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
  const p = parseArgs(args, { usage: trackUsage("enable"), booleans: ["--json", "--local", "--consent", "--no-capture"], max: 0 });
  const json = p.has("--json");
  const capture = !p.has("--no-capture");
  if (!p.has("--local")) {
    throw new UsageError(`Choose a mode: --local keeps everything on this machine (the only mode so far).\n${trackUsage("enable")}`);
  }
  const root = resolveProjectRoot();
  const existing = consentFor(root);
  if (existing?.enabled) {
    // Capture is set up on `enable`. Re-running it with --consent repairs capture (idempotent); without, it only reports.
    const changes = capture && p.has("--consent") ? installCaptures(root) : [];
    out(json, { enabled: true, already_enabled: true, mode: existing.mode, project_id: existing.project_id, paused: existing.paused, state_home: trackerHome(), capture: changes, capture_state: inspectCaptures(root) }, () => {
      console.log(`Local tracking is already on for this project (${existing.project_id})${existing.paused ? ", paused -- `ahood track resume` restarts it" : ""}.`);
      printCapture(changes, inspectCaptures(root));
    });
    return;
  }
  if (existing?.deleting) forgetProject(root, existing.project_id); // a deletion that failed comes first
  if (!p.has("--consent")) {
    if (json || !isInteractive()) {
      throw new UsageError(
        `Tracking records what agents do in a project, so it needs your explicit consent. ${json ? "--json leaves" : "There is"} no terminal to ask on: re-run with --consent (a generic --yes or -y never enables tracking).\n${trackUsage("enable")}`,
      );
    }
    printConsentText(capture);
    console.error(`Project: ${sanitizeForTerminal(root, 300)}`);
    if (!(await confirm("Type yes to enable local tracking for this project: "))) {
      console.error("Aborted. Tracking stays off.");
      return;
    }
  } else {
    // Stderr, so a --json caller still gets the words it agreed to in its logs.
    printConsentText(capture);
  }
  const { consent } = enableProject(root);
  const changes = capture ? installCaptures(root) : [];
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
      capture: changes,
      capture_skipped: !capture,
    },
    () => printEnabled(consent, changes),
  );
}

/** What is agreed to, on stderr: the consent text, and what changes in the agents found on this machine. */
function printConsentText(capture: boolean): void {
  for (const line of [...CONSENT_TEXT, ...captureConsentLines(capture)]) console.error(line);
}

function printEnabled(consent: ProjectConsent, changes: CaptureChange[]): void {
  console.log(`Local tracking is on for ${sanitizeForTerminal(consent.root, 300)} (${consent.project_id}). \`ahood track preview\` shows exactly what is recorded; \`ahood track disable\` turns it off.`);
  printCapture(changes, []);
}

/**
 * The last, optional step of an interactive `ahood setup` (ahood-cli#319): `enable --local` for the current project,
 * asked with the same words and off unless the user types yes. Nothing is written before that. A project the user has
 * decided about before, on or off, is not asked about again.
 */
export async function offerTracking(): Promise<void> {
  const root = resolveConsentRoot();
  if (consentProblem() || consentFor(root)) return;
  if (root === realpathSync(homeDir()) || dirname(root) === root) {
    console.log("\nSession tracking is off. It is optional and set per project: run `ahood track enable --local` in a project to turn it on.");
    return;
  }
  console.error("\nOptional: session tracking for this project. It is off, and stays off unless you type yes.");
  printConsentText(true);
  console.error("Sending anything to ahood is a separate step, `ahood track connect`, which asks again and shows every field first:");
  for (const line of SYNC_CONSENT_TEXT.slice(0, 3)) console.error(`  ${line}`);
  console.error(`Project: ${sanitizeForTerminal(root, 300)}`);
  let agreed = false;
  try {
    agreed = await confirm("Type yes to enable local tracking for this project (anything else is no): ");
  } catch (error) {
    if (!(error instanceof PromptUnansweredError)) throw error;
  }
  if (!agreed) {
    console.error("Tracking stays off. `ahood track enable --local` turns it on later.");
    return;
  }
  const { consent } = enableProject(root);
  printEnabled(consent, installCaptures(root));
}

/** What the consent text says about capture, naming the agents found on this machine and exactly what will change for each. */
function captureConsentLines(capture: boolean): string[] {
  if (!capture) return ["Capture: skipped (--no-capture): no agent's own config is touched, so nothing is recorded until capture is set up."];
  const found = detectedAdapters();
  if (found.length === 0) {
    return [`Capture: no supported coding agent (${ADAPTERS.map((a) => a.label).join(", ")}) was found on this machine, so nothing is installed and nothing will be recorded yet.`];
  }
  return ["Capture is set up for the coding agents found on this machine:", ...found.map((a) => `  - ${a.describeInstall()}`), "`ahood track disable` removes only what was added here; `ahood track enable --local --no-capture` skips this."];
}

function printCapture(changes: CaptureChange[], inspected: CaptureInspection[]): void {
  for (const c of changes) {
    if (c.error) console.log(`Capture:  ${c.harness}: not set up -- ${sanitizeForTerminal(c.error, 300)}`);
    else if (c.note) console.log(`Capture:  ${c.harness}: ${sanitizeForTerminal(c.note, 300)}${c.backup ? ` (backup: ${sanitizeForTerminal(c.backup, 200)})` : ""}`);
  }
  if (changes.length === 0) for (const c of inspected) console.log(`Capture:  ${c.label}: ${c.state.replaceAll("_", " ")} -- ${sanitizeForTerminal(c.detail, 240)}`);
}

function preview(args: string[]): void {
  const p = parseArgs(args, { usage: trackUsage("preview"), booleans: ["--json"], max: 0 });
  const root = resolveConsentRoot();
  const consent = consentFor(root);
  const event = sampleToolEvent(consent?.project_id);
  const fields = fieldPaths(event);
  const syncing = consent?.enabled && consent.mode === "sync" ? consent.sync : undefined;
  const context = uploadFields(syncing?.consent_version ?? SYNC_CONSENT_VERSION);
  out(
    p.has("--json"),
    {
      synthetic: true,
      enabled: Boolean(consent?.enabled),
      would_write_to: trackerHome(),
      enabled_fields: consent?.fields ?? { metadata: true, sanitized_names: false },
      never_recorded: NEVER_RECORDED,
      fields,
      upload_fields: context,
      sample_event: event,
    },
    () => {
      console.log("A synthetic event, built the way a real one is. Real events carry exactly these fields and no others.");
      console.log(JSON.stringify(event, null, 2));
      console.log(`\nFields: ${fields.join(", ")}`);
      console.log(`With each upload${syncing ? "" : ", once you run `ahood track connect`"}: ${describeUploadFields(context)}`);
      console.log(`Never recorded: ${NEVER_RECORDED.join(", ")}.`);
      console.log(consentProblem() ?? (consent?.enabled ? `Written to: ${trackerHome()}` : "Tracking is off for this project, so nothing is written."));
    },
  );
}

function pauseResume(verb: "pause" | "resume", args: string[]): void {
  const p = parseArgs(args, { usage: trackUsage(verb), booleans: ["--json"], max: 0 });
  const paused = verb === "pause";
  const consent = setPaused(resolveConsentRoot(), paused);
  if (!consent) {
    throw new UsageError(`Tracking is not enabled for this project, so there is nothing to ${verb}. Run \`ahood track enable --local\` first.`);
  }
  // Pause means nothing recorded around it is ever sent: what was queued and unsent is dropped now, and a worker
  // that still holds a built batch lets it go (it also re-checks consent before every send).
  // Not where another folder uploads under the same id: what waits may be that folder's.
  let dropped = 0;
  const shared = paused && sharedIdUploads(consent.root);
  const kept = shared ? pendingCount(consent.project_id) : 0;
  if (paused && !shared && consent.mode === "sync") {
    dropped = discardPending(consent.project_id, "paused");
    abandonInflight(consent.project_id);
  }
  out(p.has("--json"), { project_id: consent.project_id, paused: consent.paused, mode: consent.mode, unsent_dropped: dropped, ...(shared && { unsent_kept: kept, shared_id: true }) }, () =>
    console.log(
      shared
        ? `Tracking paused for this folder. Another folder in consent.json has the same project id (${consent.project_id}). Nothing new is recorded here.${kept ? ` ${kept} earlier event${kept === 1 ? "" : "s"} may still be uploaded through the other folder.` : ""}`
        : paused
        ? `Tracking paused: nothing is recorded or uploaded until \`ahood track resume\`.${dropped ? ` ${dropped} recorded event(s) that had not been uploaded were dropped.` : ""}`
        : "Tracking resumed.",
    ),
  );
}

function disable(args: string[]): void {
  const p = parseArgs(args, { usage: trackUsage("disable"), booleans: ["--json", "--delete-data"], max: 0 });
  const root = resolveConsentRoot();
  const wipe = p.has("--delete-data");
  const before = consentFor(root);
  if (!before) {
    out(p.has("--json"), { disabled: false, was_enabled: false, data_deleted: false }, () => console.log("Tracking was not enabled for this project; nothing to remove."));
    return;
  }
  // Capture first: it looks the project up by its consent record, which the next step may remove.
  const captureRemoved = removeCaptures(root);
  if (idIsShared(root)) {
    // Its data, upload credential and capture records are as much the other folder's: only this record goes.
    disableProject(root, false);
    if (wipe) clearSkippedRoot(root);
    const stopped = syncProjects().length === 0 ? stopWorker() : false;
    out(
      p.has("--json"),
      { disabled: true, was_enabled: before.enabled, project_id: before.project_id, data_deleted: false, data_kept: true, credential_deleted: false, worker_stopped: stopped, capture: captureRemoved, shared_id: true },
      () => {
        console.log(`Tracking disabled for ${sanitizeForTerminal(root, 300)}. Another folder in consent.json has the same project id (${before.project_id}), so nothing recorded under it was deleted; \`ahood track disable --delete-data\` in that folder deletes it.`);
        printCapture(captureRemoved, []);
      },
    );
    return;
  }
  const hasData = queueStats(before.project_id).segments > 0;
  // Syncing ends first and completely: the upload credential is deleted from this machine and a worker that has
  // nothing left to sync is told to stop. The recorded data is a separate choice (--delete-data).
  const wasSync = before.mode === "sync";
  // Without a record nothing could reach what is left, so when nothing is queued the rest goes too.
  const keep = hasData && !wipe && !before.deleting;
  if (keep) disableProject(root, true);
  else markDeleting(root);
  const tokenDeleted = keep ? deleteConnection(before.project_id) : existsSync(connectionFile(before.project_id)); // forgetProject deletes it
  if (wasSync && keep) abandonInflight(before.project_id);
  const workerStopped = syncProjects().length === 0 ? stopWorker() : false;
  if (wipe) clearSkippedRoot(root);
  const removed = keep ? false : forgetProject(root, before.project_id);
  const deleted = (wipe || before.deleting === true) && (removed || tokenDeleted);
  out(
    p.has("--json"),
    { disabled: true, was_enabled: before.enabled, project_id: before.project_id, data_deleted: deleted, data_kept: keep, credential_deleted: tokenDeleted, worker_stopped: workerStopped, capture: captureRemoved },
    () => {
      console.log(
        `Tracking disabled for ${sanitizeForTerminal(root, 300)}.` +
          (tokenDeleted ? " The upload credential was deleted from this machine." : "") +
          (deleted ? " Everything recorded for it on this machine was deleted." : keep ? " Its queued events were kept; add --delete-data to remove them." : ""),
      );
      printCapture(captureRemoved, []);
    },
  );
}

export async function track(args: string[]): Promise<void> {
  // After an upgrade, adapters repoint what their capture runs from (ahood#2141, #2146); a no-op where nothing was installed.
  refreshCaptures();
  const [first, ...rest] = args;
  // Bare `ahood track` (or only its own flags) is the status read.
  if (first === undefined || first.startsWith("-")) {
    const p = parseArgs(args, { usage: trackUsage("status"), booleans: ["--json"], max: 0 });
    return statusVerb(p.has("--json"));
  }
  if (!isVerb(first)) throw new UsageError(`Unknown track command: ${first}\n${trackUsage()}`);
  if (first !== "status" && first !== "preview") assertConsentUsable();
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
    case "connect":
      return connect(rest);
  }
}

function statusVerb(json: boolean): void {
  const s = trackStatus();
  if (json) printJson(s);
  else printStatus(s);
}
