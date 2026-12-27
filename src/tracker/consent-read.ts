import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { consentFile, isMissing, isProjectId, secretFile } from "./paths.js";

// The READ half of local-tracking consent (ahood#2139): what a consent record is and how to read one, with no
// writer and no lock. consent.ts (the CLI's side, which writes) re-exports it; @ahood/opencode-plugin ships a
// verbatim copy so its in-process filter reads exactly the file the CLI wrote, with the same fail-closed rules.

export type TrackerMode = "local" | "sync";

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
  /** Its data is being deleted. The record goes last, so that a deletion that failed can be finished. */
  deleting?: true;
};

/** `invalid`: every other record: one whose project_id is none, or of a form this version does not know. Nothing is recorded for it and it stays in the file as it is. */
export type ConsentRead = { projects: ProjectConsent[]; invalid: unknown[]; present: boolean; unreadable: boolean };

const NONE: ConsentRead = { projects: [], invalid: [], present: false, unreadable: false };
const UNREADABLE: ConsentRead = { projects: [], invalid: [], present: true, unreadable: true };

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


/** Parses the consent file's text. Anything that is not a consent file reads as "no consent" (fail closed) and says so. */
export function parseConsent(text: string): ConsentRead {
  try {
    const parsed = JSON.parse(text) as { projects?: unknown };
    if (!parsed || !Array.isArray(parsed.projects)) return UNREADABLE;
    const read: ConsentRead = { projects: [], invalid: [], present: true, unreadable: false };
    for (const record of parsed.projects) {
      if (isProject(record) && isProjectId(record.project_id)) read.projects.push(record);
      else read.invalid.push(record);
    }
    return read;
  } catch {
    return UNREADABLE;
  }
}

/** Never creates anything. A file that does not parse, or may not be read, reads as "no consent" (fail closed) and says so. */
export function readConsent(): ConsentRead {
  try {
    return parseConsent(readFileSync(consentFile(), "utf-8"));
  } catch (error) {
    return isMissing(error) ? NONE : UNREADABLE;
  }
}

/** The project id a record of any form gives, for `invalid` ones too. */
export const recordId = (record: unknown): unknown => (record as { project_id?: unknown } | null)?.project_id;

/**
 * Whether a project's record is gone from the consent file, or marked as being deleted, so nothing may be kept for it
 * (project-data.ts). Gone means a file that parses and does not hold the id anywhere: one that is missing or
 * unreadable, or has a record this version does not understand, must not cost anyone their data.
 */
export function projectForgotten(projectId: string): boolean {
  try {
    const text = readFileSync(consentFile(), "utf-8");
    const read = parseConsent(text);
    if (read.unreadable) return false;
    const records = read.projects.filter((p) => p.project_id === projectId);
    return !text.includes(projectId) || (records.length > 0 && records.every((p) => p.deleting === true) && !read.invalid.some((r) => recordId(r) === projectId));
  } catch {
    return false;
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


// --- project root (ahood#2175) ----------------------------------------------
// Here, not in consent.ts, so the opencode plugin's copy resolves a session's directory to its project exactly as the CLI does.

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The nearest ancestor of `cwd` holding `.git` (a directory, or the file a worktree or submodule has), else `cwd` itself. */
export function nearestGitRoot(cwd: string): string {
  const start = realpathOr(cwd);
  const { root: fsRoot } = parse(start);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === fsRoot) return start;
  }
}

/**
 * For a linked worktree (its `.git` is a file reading `gitdir: <main>/.git/worktrees/<name>`), the main repository's
 * toplevel: that gitdir's `commondir` names the main `.git`. Null for anything else -- a plain repository, a submodule
 * (its gitdir has no `commondir`), or a pointer that is broken or unreadable. Pure file reads, never throws.
 */
function mainRepositoryOfWorktree(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git");
    if (!statSync(dotGit).isFile()) return null;
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf-8"));
    if (!pointer) return null;
    const gitDir = resolve(dir, pointer[1]);
    const commonDir = realpathSync(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf-8").trim()));
    if (basename(commonDir) !== ".git" || !statSync(commonDir).isDirectory()) return null;
    const top = dirname(commonDir);
    return statSync(top).isDirectory() ? top : null;
  } catch {
    return null;
  }
}

/**
 * The project a directory belongs to: the nearest ancestor holding `.git`, else the directory itself. A linked git
 * worktree belongs to its main repository, so every worktree session counts under the repository's consent (ahood#2175).
 * Walks up and reads files instead of asking git, so deciding what project this is starts no process.
 */
export function resolveProjectRoot(cwd: string = process.cwd()): string {
  const nearest = nearestGitRoot(cwd);
  return mainRepositoryOfWorktree(nearest) ?? nearest;
}

/**
 * The root whose consent applies to `cwd` given a way to look consent up by root: the project root, unless consent was
 * recorded under the worktree's own path (before worktrees were folded into their repository) -- that is still honoured.
 */
export function consentRootWith(cwd: string, consentFor: (root: string) => unknown): string {
  const root = resolveProjectRoot(cwd);
  if (consentFor(root)) return root;
  const legacy = nearestGitRoot(cwd);
  return legacy !== root && consentFor(legacy) ? legacy : root;
}
