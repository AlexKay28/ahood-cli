import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFileAtomic } from "../lockfile.js";
import { consentFile, ensureDir, FILE_MODE, trackerHome } from "./paths.js";
import { readConsent } from "./consent-read.js";
import { sanitizeForTerminal } from "../terminal-safe.js";

// Folders where a hook fired and tracking was not enabled (ahood#2176), so a session going untracked is not silent.
// Local only, nothing uploaded. Written by the hooks on the skip path (never for a pause, which is deliberate),
// read by `ahood track status` and `ahood doctor`, cleared when the folder is enabled.

export const SKIPPED_CAP = 50;
/** Roots last seen longer ago than this are not reported. */
export const SKIPPED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type SkippedRoot = { root: string; first_seen: string; last_seen: string; count: number };

export const skippedFile = () => join(trackerHome(), "skipped.json");

function isSkippedRoot(v: unknown): v is SkippedRoot {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.root === "string" && typeof r.first_seen === "string" && typeof r.last_seen === "string" && typeof r.count === "number";
}

/** Every recorded root; an absent or unreadable file is an empty list. */
export function readSkipped(): SkippedRoot[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(skippedFile(), "utf-8"));
    const roots = (parsed as { roots?: unknown } | null)?.roots;
    return Array.isArray(roots) ? roots.filter(isSkippedRoot) : [];
  } catch {
    return [];
  }
}

function write(roots: SkippedRoot[]): void {
  ensureDir(trackerHome());
  writeJsonFileAtomic(skippedFile(), { version: 1, roots }, FILE_MODE);
}

/**
 * Notes that a hook skipped `root` for missing consent. Never throws and writes once, without a lock (a lost count
 * under a race is harmless; a slow or failed hook is not). Does nothing on a machine with no consent file, i.e. one
 * that never opted in anywhere: the tracker folder stays uncreated there. Oldest roots beyond SKIPPED_CAP are dropped.
 */
export function noteSkippedRoot(root: string, now: Date = new Date()): void {
  try {
    if (!existsSync(consentFile())) return;
    const all = readSkipped();
    const t = now.toISOString();
    const existing = all.find((r) => r.root === root);
    const entry: SkippedRoot = existing ? { ...existing, last_seen: t, count: existing.count + 1 } : { root, first_seen: t, last_seen: t, count: 1 };
    const kept = [...all.filter((r) => r.root !== root), entry].sort((a, b) => a.last_seen.localeCompare(b.last_seen));
    write(kept.slice(-SKIPPED_CAP));
  } catch {
    // The hook must never fail or slow down because of this note.
  }
}

/** Forgets `root` (it was enabled). Never throws; touches nothing when there is no entry. */
export function clearSkippedRoot(root: string): void {
  try {
    const all = readSkipped();
    if (all.some((r) => r.root === root)) write(all.filter((r) => r.root !== root));
  } catch {
    // Best effort: an entry that stays is filtered out by notTrackedRoots once the folder is enabled.
  }
}

/** Roots seen in the last 7 days that are still not enabled, most recent first. */
export function notTrackedRoots(now: Date = new Date()): SkippedRoot[] {
  const all = readSkipped();
  if (all.length === 0) return [];
  const enabled = new Set(readConsent().projects.filter((p) => p.enabled).map((p) => p.root));
  const cutoff = now.getTime() - SKIPPED_WINDOW_MS;
  return all.filter((r) => !enabled.has(r.root) && Date.parse(r.last_seen) >= cutoff).sort((a, b) => b.last_seen.localeCompare(a.last_seen));
}

function ago(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** "<root> (last 2h ago, 14 hooks)" -- shared by `track status` and `doctor`. */
export function describeNotTracked(r: SkippedRoot, now: Date = new Date()): string {
  return `${sanitizeForTerminal(r.root, 300)} (last ${ago(r.last_seen, now)}, ${r.count} hook${r.count === 1 ? "" : "s"})`;
}
