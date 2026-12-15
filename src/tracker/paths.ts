import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The one state home for the local tracker (ahood#2139): everything the
// tracker keeps -- consent, the device secret, queued events -- lives under
// `~/.config/ahood/tracker/` (XDG_CONFIG_HOME respected, like the credentials
// next to it). AHOOD_TRACKER_HOME replaces the whole folder, which is how the
// tests keep out of the real one.
//
// Nothing here creates anything. A directory appears only when something is
// being enabled or written (ensureDir), so a CLI that never turned tracking on
// leaves no trace on disk.

export const TRACKER_HOME_ENV = "AHOOD_TRACKER_HOME";

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

export function trackerHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[TRACKER_HOME_ENV];
  if (override) return override;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ahood", "tracker");
}

export const consentFile = () => join(trackerHome(), "consent.json");
export const secretFile = () => join(trackerHome(), "device.key");
/** Queue folder of one project: segments, cursor and drop counters. */
export const queueDir = (projectId: string) => join(trackerHome(), "queue", projectId);

/**
 * mkdir -p with 0700. The mode option is ignored for a directory that already
 * exists (a restored backup, a manual chmod), so the leaf and the state home
 * are tightened unconditionally, like credentials.ts does for its folder.
 */
export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: DIR_MODE });
  chmodSync(path, DIR_MODE);
  const home = trackerHome();
  if (path.startsWith(home) && existsSync(home)) chmodSync(home, DIR_MODE);
}
