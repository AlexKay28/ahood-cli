import type { Check } from "../setup/doctor-command.js";
import { consentFileExists, readConsent, secretFileLoose } from "./consent.js";
import { queueStats } from "./queue.js";
import { displayPath } from "../setup/paths.js";
import { trackerHome } from "./paths.js";

/**
 * `ahood doctor`'s tracking row (ahood#2139). Empty unless a consent file
 * exists: on a machine that never turned tracking on, doctor says nothing
 * about it and this reads nothing but the one path.
 */
export function trackingChecks(): Check[] {
  const name = "local tracking";
  if (!consentFileExists()) return [];
  const read = readConsent();
  if (read.unreadable) {
    return [{ name, status: "warn", detail: `${displayPath(trackerHome())}/consent.json is unreadable, so nothing is recorded -- fix or remove it` }];
  }
  const enabled = read.projects.filter((p) => p.enabled);
  const paused = enabled.filter((p) => p.paused).length;
  const bytes = read.projects.reduce((n, p) => n + queueStats(p.project_id).bytes, 0);
  const syncing = enabled.filter((p) => p.mode === "sync").length;
  const detail = `${enabled.length} project(s) enabled (${syncing ? `${syncing} syncing, ${enabled.length - syncing} local-only` : "local-only"})${paused ? `, ${paused} paused` : ""}, ${bytes} bytes queued in ${displayPath(trackerHome())}`;
  if (secretFileLoose()) return [{ name, status: "warn", detail: `${detail}; the device secret is readable by others -- chmod 600 it` }];
  return [{ name, status: "ok", detail }];
}
