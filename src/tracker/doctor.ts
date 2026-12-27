import type { Check } from "../setup/doctor-command.js";
import { consentFileExists, readConsent, secretFileLoose } from "./consent.js";
import { queueStats } from "./queue.js";
import { displayPath } from "../setup/paths.js";
import { trackerHome } from "./paths.js";
import { ADAPTERS } from "./adapters/index.js";
import { describeNotTracked, notTrackedRoots } from "./skipped.js";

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
  const checks: Check[] = [];
  if (read.invalid.length > 0) checks.push({ name, status: "warn", detail: `${read.invalid.length} record(s) in ${displayPath(trackerHome())}/consent.json cannot be used (an id that is not a project id ahood made, or a form this version does not know), so nothing is recorded there -- correct or remove them` });
  if (secretFileLoose()) checks.push({ name, status: "warn", detail: `${detail}; the device secret is readable by others -- chmod 600 it` });
  else checks.push({ name, status: "ok", detail });
  const skipped = notTrackedRoots();
  if (skipped.length > 0) {
    const shown = skipped.slice(0, 3).map((r) => describeNotTracked(r)).join("; ");
    const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : "";
    checks.push({ name: "untracked sessions", status: "warn", detail: `sessions in ${skipped.length} folder(s) were not tracked (no consent): ${shown}${more}. Run \`ahood track enable --local\` there, or ignore` });
  }
  return [...checks, ...captureChecks(enabled.map((p) => p.root))];
}

/**
 * One row per capture adapter (ahood#2140), across the projects that have tracking enabled: ok when capture is in
 * place and has fired for at least one of them, warn when it is configured but has not fired, or is missing or
 * unreadable for a project that expects it. A harness that is not on this machine is skipped, not warned about.
 */
export function captureChecks(roots: string[]): Check[] {
  if (roots.length === 0) return [];
  const rows: Check[] = [];
  for (const adapter of ADAPTERS) {
    const found = adapter.detect().detected;
    const reports = roots.map((root) => ({ root, report: adapter.inspectCapture(root) }));
    const name = `capture (${adapter.label})`;
    if (!found && reports.every((r) => r.report.state === "not_installed")) {
      rows.push({ name, status: "skip", detail: `${adapter.label} not found on this machine` });
      continue;
    }
    const bad = reports.filter((r) => r.report.state === "unavailable");
    const missing = reports.filter((r) => r.report.state === "not_installed");
    const idle = reports.filter((r) => r.report.state === "not_firing");
    const untrusted = reports.filter((r) => r.report.state === "installed_not_trusted");
    const firing = reports.filter((r) => r.report.state === "installed");
    if (bad.length > 0) rows.push({ name, status: "warn", detail: bad[0].report.detail });
    else if (untrusted.length > 0) rows.push({ name, status: "warn", detail: `installed but not trusted: ${untrusted[0].report.detail}` });
    else if (missing.length > 0) rows.push({ name, status: "warn", detail: `not installed for ${missing.length} of ${roots.length} tracked project(s); re-run \`ahood track enable --local --consent\` there` });
    else if (firing.length === 0 && idle.length > 0) rows.push({ name, status: "warn", detail: `installed but not firing: ${idle[0].report.detail}` });
    else rows.push({ name, status: "ok", detail: `installed and firing for ${firing.length} of ${roots.length} tracked project(s)` });
  }
  return rows;
}
