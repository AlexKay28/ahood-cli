import { existsSync, readFileSync } from "node:fs";
import { withLock, writeJsonFileAtomic } from "../../lockfile.js";
import { ensureDir, FILE_MODE, trackerHome } from "../paths.js";
import { join } from "node:path";
import type { Harness } from "../agent-activity/schema.js";

// What `ahood track enable` put into a harness's own config, so `disable` can take out exactly that and nothing
// the user (or `ahood setup`) put there (ahood#2140). One file, `<tracker home>/capture.json`, one record per
// (harness, project). A harness config can be shared by several projects (the opencode plugin list is global),
// so a record says whether THIS install was the one that added the entry.

export type CaptureInstall = {
  harness: Harness;
  project_id: string;
  config_path: string;
  /** This install added the entry. false: it was already there (setup, the user, or another project's install). */
  added_by_tracker: boolean;
  installed_at: string;
};

type CaptureFile = { version: 1; installs: CaptureInstall[] };

const file = () => join(trackerHome(), "capture.json");

/** Never creates anything. A file that does not parse reads as empty: nothing is then removed. */
export function readInstalls(): CaptureInstall[] {
  try {
    if (!existsSync(file())) return [];
    const parsed = JSON.parse(readFileSync(file(), "utf-8")) as Partial<CaptureFile>;
    return Array.isArray(parsed.installs) ? parsed.installs.filter((i) => typeof i?.harness === "string" && typeof i?.project_id === "string") : [];
  } catch {
    return [];
  }
}

function mutate(change: (installs: CaptureInstall[]) => CaptureInstall[]): void {
  ensureDir(trackerHome());
  withLock(file(), () => {
    writeJsonFileAtomic(file(), { version: 1, installs: change(readInstalls()) } satisfies CaptureFile, FILE_MODE);
  });
}

/** Records an install. A record that already says this project's install added the entry is never downgraded by a re-run. */
export function recordInstall(install: CaptureInstall): void {
  mutate((all) => {
    const have = all.find((i) => i.harness === install.harness && i.project_id === install.project_id);
    if (!have) return [...all, install];
    return all.map((i) => (i === have ? { ...i, config_path: install.config_path, added_by_tracker: i.added_by_tracker || install.added_by_tracker } : i));
  });
}

/** Removes and returns this project's record for `harness`, or null. */
export function takeInstall(harness: Harness, projectId: string): CaptureInstall | null {
  const have = readInstalls().find((i) => i.harness === harness && i.project_id === projectId) ?? null;
  if (!have) return null;
  mutate((all) => all.filter((i) => !(i.harness === harness && i.project_id === projectId)));
  return have;
}

export function installsOf(harness: Harness): CaptureInstall[] {
  return readInstalls().filter((i) => i.harness === harness);
}

/** Hands the "I added it" duty to another project's record, when the project that held it is leaving. */
export function transferOwnership(harness: Harness, toProjectId: string): void {
  mutate((all) => all.map((i) => (i.harness === harness && i.project_id === toProjectId ? { ...i, added_by_tracker: true } : i)));
}
