import { randomBytes } from "node:crypto";
import { chmodSync, statSync, writeFileSync } from "node:fs";
import { withLock, writeJsonFileAtomic } from "../lockfile.js";
import { join } from "node:path";
import { consentFile, ensureDir, FILE_MODE, isProjectId, secretFile, trackerHome } from "./paths.js";
import { clearSkippedRoot } from "./skipped.js";
import { consentRootWith, readConsent, readDeviceSecret, recordId, type EnabledFields, type ProjectConsent } from "./consent-read.js";

// The record types and the read side live in consent-read.ts (the opencode plugin ships a copy of it).
export {
  readConsent,
  readDeviceSecret,
  type ConsentRead,
  type EnabledFields,
  type ProjectConsent,
  type TrackerMode,
} from "./consent-read.js";

// Consent for the local tracker (ahood#2139), per project per device.
//
// A project is the git toplevel of the working directory (the main repository's
// for a linked worktree; the directory itself when there is no repository). Its id is random and opaque -- never derived
// from the path, so it says nothing about where the code lives and can be shown
// to a server later without leaking that. The path itself stays in this local
// file, which is what lets `ahood track status` tell you which project it means.
//
// Reading consent never writes. Only `enable`, `pause`/`resume` and `disable`
// do, and the first of them is the only one that creates the tracker folder.

export const CONSENT_VERSION = 1;

/** Version of the words the user agrees to for `ahood track connect` (SYNC_CONSENT_TEXT). Sent with every upload. */
export const SYNC_CONSENT_VERSION = 2;

type ConsentFile = { version: 1; projects: unknown[] };

export const DEFAULT_FIELDS: EnabledFields = { metadata: true, sanitized_names: false };

/** The words the user agrees to. Printed by `enable` and quoted in the docs: change them only together with CONSENT_VERSION. */
export const CONSENT_TEXT = [
  "Local activity tracking records what your coding agents do in this project: when sessions and turns start and end,",
  "which kind of tool ran (test, lint, build, file change, other), whether it failed, how long it took, token and cost",
  "counts, and the agent and plan structure.",
  "It never records prompts, replies, commands, file paths or contents, command output, error text or environment values.",
  "In this mode everything stays on this machine under the ahood config folder; nothing is uploaded.",
  "You can pause it, or turn it off and delete what it kept, at any time.",
];

/** What `ahood track connect` asks agreement to; printed with the destination, device, project and field list. Change only together with SYNC_CONSENT_VERSION. */
export const SYNC_CONSENT_TEXT = [
  "Syncing sends the metadata-only activity events listed above from this project to your ahood account, so your sessions show up in the Live view.",
  "With each upload it also sends the version of the ahood CLI and your operating system family (macOS, Linux, Windows or other), never a device name.",
  "It never sends prompts, replies, commands, file paths or contents, command output, error text or environment values.",
  "Pausing stops recording and uploading at once and drops what was waiting; nothing recorded around a pause is sent later.",
  "`ahood track disable` stops syncing and deletes the upload credential from this machine; you can also revoke it in your ahood account.",
];

// --- project root ---------------------------------------------------------

// The rule lives in consent-read.ts (the opencode plugin ships a copy of it and must resolve roots the same way).
export { resolveProjectRoot } from "./consent-read.js";

/**
 * The root whose consent applies to `cwd`: the project root, unless consent was recorded before worktrees were folded
 * into their repository, under the worktree's own path -- that older record is still honoured. Every reader of consent
 * goes through this; `enable` alone uses resolveProjectRoot, so new consent always names the repository.
 */
export function resolveConsentRoot(cwd: string = process.cwd()): string {
  return consentRootWith(cwd, consentFor);
}

// --- the consent file -------------------------------------------------------

export function consentFor(root: string): ProjectConsent | null {
  return readConsent().projects.find((p) => p.root === root) ?? null;
}

/** Whether a consent file exists at all, or may, where its folder cannot be read -- what `ahood doctor` keys on. */
export function consentFileExists(): boolean {
  return readConsent().present;
}

function mutate(change: (projects: ProjectConsent[]) => ProjectConsent[]): void {
  ensureDir(trackerHome());
  const path = consentFile();
  withLock(path, () => {
    const current = readConsent();
    if (current.unreadable) {
      throw new Error(`The tracker consent file ${path} is unreadable. Fix or remove it, then try again; nothing was changed.`);
    }
    const file: ConsentFile = { version: 1, projects: [...change(current.projects), ...current.invalid] };
    writeJsonFileAtomic(path, file, FILE_MODE);
  });
}

const now = () => new Date().toISOString();
const withoutSync = (p: ProjectConsent): ProjectConsent => {
  const { sync: _dropped, ...rest } = p;
  return rest;
};
const newProjectId = () => `prj_${randomBytes(12).toString("hex")}`;

export type EnableResult = { consent: ProjectConsent; created: boolean };

/** Records consent for `root` (idempotent; a disabled project is re-enabled under its old id). Creates the device secret on first use. */
export function enableProject(root: string): EnableResult {
  ensureDeviceSecret();
  let result!: EnableResult;
  mutate((projects) => {
    const existing = projects.find((p) => p.root === root);
    const t = now();
    if (existing && existing.enabled) {
      result = { consent: existing, created: false };
      return projects;
    }
    const consent: ProjectConsent = {
      project_id: existing && !existing.deleting ? existing.project_id : newProjectId(),
      root,
      mode: "local",
      enabled: true,
      paused: false,
      fields: { ...DEFAULT_FIELDS },
      consent_version: CONSENT_VERSION,
      consented_at: t,
      updated_at: t,
      paused_at: null,
      disabled_at: null,
    };
    result = { consent, created: true };
    return [...projects.filter((p) => p.root !== root), consent];
  });
  clearSkippedRoot(root);
  return result;
}

/** Pauses or resumes an enabled project. Returns null when this project has no enabled consent. */
export function setPaused(root: string, paused: boolean): ProjectConsent | null {
  let out: ProjectConsent | null = null;
  const current = consentFor(root);
  if (!current || !current.enabled) return null;
  mutate((projects) =>
    projects.map((p) => {
      if (p.root !== root || !p.enabled) return p;
      const t = now();
      out = p.paused === paused ? p : { ...p, paused, paused_at: paused ? t : null, updated_at: t };
      return out;
    }),
  );
  return out;
}

/**
 * Records the agreement to upload for `root` and switches it to mode "sync". Needs an enabled project;
 * returns null otherwise. A project that is paused stays paused.
 */
export function setSyncMode(root: string): ProjectConsent | null {
  const current = consentFor(root);
  if (!current || !current.enabled) return null;
  let out: ProjectConsent | null = null;
  mutate((projects) =>
    projects.map((p) => {
      if (p.root !== root || !p.enabled) return p;
      const t = now();
      out = { ...p, mode: "sync", sync: { consent_version: SYNC_CONSENT_VERSION, consented_at: t }, updated_at: t };
      return out;
    }),
  );
  return out;
}

/** Back to local-only: what `track disable` does to a record it keeps, and what a re-enable starts from. */
export function setLocalMode(root: string): void {
  if (!consentFor(root)) return;
  mutate((projects) =>
    projects.map((p) => {
      if (p.root !== root) return p;
      const { sync: _dropped, ...rest } = p;
      return { ...rest, mode: "local" as const, updated_at: now() };
    }),
  );
}

/**
 * Withdraws consent for `root`. With `keepRecord` the record stays as disabled
 * (same id, so queued data stays reachable and a later enable reuses it);
 * without it the record is removed. Only this project's record is touched.
 * Returns the record as it was, or null when there was none.
 */
export function disableProject(root: string, keepRecord: boolean): ProjectConsent | null {
  const before = consentFor(root);
  if (!before) return null;
  mutate((projects) =>
    keepRecord
      ? projects.map((p) => (p.root === root ? { ...withoutSync(p), mode: "local" as const, enabled: false, paused: false, paused_at: null, disabled_at: now(), updated_at: now() } : p))
      : projects.filter((p) => p.root !== root),
  );
  return before;
}

/** Whether another folder's record has the same project id (a record copied by hand): what is kept under it is not only `root`'s. */
export function idIsShared(root: string): boolean {
  const { projects, invalid } = readConsent();
  const id = projects.find((p) => p.root === root)?.project_id;
  return id !== undefined && (projects.some((p) => p.root !== root && p.project_id === id) || invalid.some((r) => recordId(r) === id));
}

/** Whether another folder with the same project id is uploading, so that what waits in the queue still goes out through it. */
export function sharedIdUploads(root: string): boolean {
  const { projects } = readConsent();
  const id = projects.find((p) => p.root === root)?.project_id;
  return projects.some((p) => p.root !== root && p.project_id === id && p.enabled && !p.paused && p.mode === "sync" && p.sync);
}

/** Turns tracking off for `root` and marks its record: from here on nobody keeps anything for it (projectForgotten). */
export function markDeleting(root: string): void {
  mutate((projects) =>
    projects.map((p) => (p.root === root ? { ...withoutSync(p), mode: "local" as const, enabled: false, paused: false, paused_at: null, disabled_at: p.disabled_at ?? now(), updated_at: now(), deleting: true as const } : p)),
  );
}

/**
 * Why it cannot be said whether tracking is on for the project of `cwd`, or null: the consent file cannot be read, or its
 * record of this project cannot be used. Never to be taken for "not enabled". A file that does not exist is no problem.
 */
export function consentProblem(cwd: string = process.cwd()): string | null {
  const { projects, invalid, unreadable } = readConsent();
  const data = `What was recorded is in ${join(trackerHome(), "queue")}.`;
  if (unreadable) {
    return `${consentFile()} cannot be read as a consent file, so it is not known whether tracking is on for this project. Nothing is recorded meanwhile, and nothing was changed or deleted. ${data} Repair the file, or the permissions of its folder, and try again, or move it away and enable tracking anew: that starts under a new id, and the old data stays there until you delete it.`;
  }
  const rootOf = (record: unknown) => (record as { root?: unknown } | null)?.root;
  const root = consentRootWith(cwd, (r) => [...projects, ...invalid].find((p) => rootOf(p) === r));
  const bad = invalid.find((p) => rootOf(p) === root);
  if (bad === undefined) return null;
  const why = isProjectId(recordId(bad)) ? "has a form this version of ahood does not know" : `has the id ${JSON.stringify(recordId(bad))?.slice(0, 100)}, which is not a project id ahood made`;
  return `The record of this project in ${consentFile()} ${why}. Correct it or remove the record, then try again; nothing was changed or deleted. ${data}`;
}

/** Refuses to act where consentProblem has something to say. */
export function assertConsentUsable(cwd?: string): void {
  const problem = consentProblem(cwd);
  if (problem) throw new Error(problem);
}

// --- the device secret ------------------------------------------------------

/** Created on first enable, 0600, never printed and never leaves the machine. Keys the check hashes. */
export function ensureDeviceSecret(): Buffer {
  const existing = readDeviceSecret();
  if (existing) return existing;
  ensureDir(trackerHome());
  const path = secretFile();
  const secret = randomBytes(32);
  try {
    writeFileSync(path, `${secret.toString("hex")}\n`, { mode: FILE_MODE, flag: "wx" });
    chmodSync(path, FILE_MODE);
    return secret;
  } catch (error) {
    // Another process won the race to create it: use theirs.
    const theirs = readDeviceSecret();
    if (theirs) return theirs;
    throw error;
  }
}

/** File modes looser than 0600 on the secret, for `doctor`. */
export function secretFileLoose(): boolean {
  try {
    return (statSync(secretFile()).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}
