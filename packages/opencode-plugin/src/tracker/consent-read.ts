import { existsSync, readFileSync } from "node:fs";
import { consentFile, secretFile } from "./paths.js";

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
};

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


/** Parses the consent file's text. Anything that is not a consent file reads as "no consent" (fail closed) and says so. */
export function parseConsent(text: string): ConsentRead {
  try {
    const parsed = JSON.parse(text) as { projects?: unknown };
    if (!parsed || !Array.isArray(parsed.projects)) return { projects: [], present: true, unreadable: true };
    return { projects: parsed.projects.filter(isProject), present: true, unreadable: false };
  } catch {
    return { projects: [], present: true, unreadable: true };
  }
}

/** Never creates anything. A file that does not parse reads as "no consent" (fail closed) and says so. */
export function readConsent(): ConsentRead {
  const path = consentFile();
  if (!existsSync(path)) return NONE;
  try {
    return parseConsent(readFileSync(path, "utf-8"));
  } catch {
    return { projects: [], present: true, unreadable: true };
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

