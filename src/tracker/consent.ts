import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { withLock, writeJsonFileAtomic } from "../lockfile.js";
import { consentFile, ensureDir, FILE_MODE, secretFile, trackerHome } from "./paths.js";

// Consent for the local tracker (ahood#2139), per project per device.
//
// A project is the git toplevel of the working directory (the directory itself
// when there is no repository). Its id is random and opaque -- never derived
// from the path, so it says nothing about where the code lives and can be shown
// to a server later without leaking that. The path itself stays in this local
// file, which is what lets `ahood track status` tell you which project it means.
//
// Reading consent never writes. Only `enable`, `pause`/`resume` and `disable`
// do, and the first of them is the only one that creates the tracker folder.

export const CONSENT_VERSION = 1;

export type TrackerMode = "local" | "sync";

/** Version of the words the user agrees to for `ahood track connect` (SYNC_CONSENT_TEXT). Sent with every upload. */
export const SYNC_CONSENT_VERSION = 1;

/** What may be recorded. Metadata is always on and is the whole of the default; names are an opt-in that nothing in this release can turn on. */
export type EnabledFields = { metadata: true; sanitized_names: boolean };

export type ProjectConsent = {
  project_id: string;
  /** Absolute project root. Local state only: never part of an event. */
  root: string;
  mode: TrackerMode;
  /** false after `disable` that kept the queued data: the id stays so the data stays reachable. */
  enabled: boolean;
  paused: boolean;
  fields: EnabledFields;
  consent_version: number;
  consented_at: string;
  updated_at: string;
  paused_at: string | null;
  disabled_at: string | null;
  /** Present once the user agreed to upload (mode "sync"): which words, and when. */
  sync?: { consent_version: number; consented_at: string };
};

type ConsentFile = { version: 1; projects: ProjectConsent[] };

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
  "It never sends prompts, replies, commands, file paths or contents, command output, error text or environment values.",
  "Pausing stops recording and uploading at once and drops what was waiting; nothing recorded around a pause is sent later.",
  "`ahood track disable` stops syncing and deletes the upload credential from this machine; you can also revoke it in your ahood account.",
];

// --- project root ---------------------------------------------------------

/**
 * The project a directory belongs to: the nearest ancestor holding `.git` (a
 * directory, or the file a worktree has), else the directory itself. Walks up
 * instead of asking git, so deciding what project this is starts no process.
 */
export function resolveProjectRoot(cwd: string = process.cwd()): string {
  let start = cwd;
  try {
    start = realpathSync(cwd);
  } catch {
    // A cwd that vanished still names a project of its own.
  }
  const { root: fsRoot } = parse(start);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === fsRoot) return start;
  }
}

// --- the consent file -------------------------------------------------------

export type ConsentRead = { projects: ProjectConsent[]; present: boolean; unreadable: boolean };

const NONE: ConsentRead = { projects: [], present: false, unreadable: false };

function isProject(v: unknown): v is ProjectConsent {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.project_id === "string" &&
    typeof p.root === "string" &&
    (p.mode === "local" || p.mode === "sync") &&
    typeof p.enabled === "boolean" &&
    typeof p.paused === "boolean" &&
    typeof p.fields === "object" &&
    p.fields !== null &&
    typeof p.consent_version === "number"
  );
}

/** Never creates anything. A file that does not parse reads as "no consent" (fail closed) and says so. */
export function readConsent(): ConsentRead {
  const path = consentFile();
  if (!existsSync(path)) return NONE;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<ConsentFile>;
    if (!parsed || !Array.isArray(parsed.projects)) return { projects: [], present: true, unreadable: true };
    return { projects: parsed.projects.filter(isProject), present: true, unreadable: false };
  } catch {
    return { projects: [], present: true, unreadable: true };
  }
}

export function consentFor(root: string): ProjectConsent | null {
  return readConsent().projects.find((p) => p.root === root) ?? null;
}

/** Whether a consent file exists at all -- what `ahood doctor` keys on. */
export function consentFileExists(): boolean {
  return existsSync(consentFile());
}

function mutate(change: (projects: ProjectConsent[]) => ProjectConsent[]): void {
  ensureDir(trackerHome());
  const path = consentFile();
  withLock(path, () => {
    const current = readConsent();
    if (current.unreadable) {
      throw new Error(`The tracker consent file ${path} is unreadable. Fix or remove it, then try again; nothing was changed.`);
    }
    const file: ConsentFile = { version: 1, projects: change(current.projects) };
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
      project_id: existing?.project_id ?? newProjectId(),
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

export function readDeviceSecret(): Buffer | null {
  const path = secretFile();
  if (!existsSync(path)) return null;
  try {
    const hex = readFileSync(path, "utf-8").trim();
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
  } catch {
    return null;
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
