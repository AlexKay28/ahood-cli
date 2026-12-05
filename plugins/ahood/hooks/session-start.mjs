#!/usr/bin/env node
// Generated from src/setup/templates/claude-plugin.ts's claudePluginSessionStartHook() by `npm run sync-plugin`; edit that function, not this file.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { extractNeedles, sessionFile, writeJson } from "./snap-signals.mjs";

export const CACHE_FILE_ENV = "AHOOD_SESSION_START_CACHE_FILE";
export const INTERVAL_MS = 24 * 60 * 60 * 1000;
export const BUDGET_MS = 3000;
export const FAILURE_BACKOFF_MS = 60 * 60 * 1000;
const ARGV = ["npx","-y","@ahood/cli@0.27.0","status","--json"];
const SEVERITY_RANK = { required: 2, action: 1, info: 0 };

function cachePath(env) {
  return env[CACHE_FILE_ENV] || join(env.CLAUDE_PLUGIN_DATA || join(tmpdir(), "ahood-session-start"), "status-cache.json");
}

export function readCache(path) {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return typeof parsed?.checked_at === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** True when a status run is due: never run, older than 24h, or an old-format cache with no consent field (ahood-cli#292). A run that failed less than FAILURE_BACKOFF_MS ago is not retried. */
export function isStale(cache, now = Date.now()) {
  if (!cache) return true;
  const failedAt = Date.parse(cache.failed_at);
  if (!Number.isNaN(failedAt) && now - failedAt < FAILURE_BACKOFF_MS) return false;
  if (!("consented" in cache)) return true;
  const checkedAt = Date.parse(cache.checked_at);
  return Number.isNaN(checkedAt) || now - checkedAt >= INTERVAL_MS;
}

/** Marks a SUCCESSFUL status run (ahood-cli#284: marking before it hid notices for 24h whenever a cold npx blew the budget). `owned` is the keys the server said are the user's own, for the artifact list; `consented` is whether the account consented to self-evolution, which the snap hooks read (ahood-cli#286). */
function writeCache(path, owned, consented) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ checked_at: new Date().toISOString(), owned, consented: typeof consented === "boolean" ? consented : null }));
  } catch {
    // Best-effort: no cache written just means the next session tries again.
  }
}

/** Records a FAILED status run (no token, offline, timeout) so the next sessions within FAILURE_BACKOFF_MS do not retry it; keeps what the last good run knew. */
function writeFailure(path, cache) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...(cache || {}), checked_at: cache?.checked_at ?? new Date(0).toISOString(), failed_at: new Date().toISOString() }));
  } catch {
    // Best-effort.
  }
}

/** Runs the pinned CLI's `status --json`, at most BUDGET_MS; null on any failure (no token, no network, a non-zero exit, a malformed response). */
export function runStatus(env) {
  try {
    const out = execFileSync(ARGV[0], ARGV.slice(1), { timeout: BUDGET_MS, encoding: "utf-8", env: { ...env, AHOOD_STATUS_NO_EVOLUTION: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/** Up to MAX_NAMED_UPDATES `owner/slug installed→latest` items, "and N more" past that. */
const MAX_NAMED_UPDATES = 3;
export function describeUpdates(updates) {
  const named = updates
    .slice(0, MAX_NAMED_UPDATES)
    .map((u) => `${u.owner}/${u.slug} ${u.installed_version}→${u.latest_version}`);
  const rest = updates.length - named.length;
  return rest > 0 ? `${named.join(", ")}, and ${rest} more` : named.join(", ");
}

/** The additionalContext text, or null when there is nothing worth telling the agent. */
export function buildContext(status) {
  if (!status) return null;
  const updates = Array.isArray(status.items) ? status.items.filter((i) => i && i.update_available) : [];
  const notices = Array.isArray(status.notices) ? status.notices : [];
  const client = status.ahood && status.ahood.client && status.ahood.client.update_available ? status.ahood.client : null;
  if (updates.length === 0 && notices.length === 0 && !client) return null; // nothing to say this session

  const facts = [];
  if (updates.length > 0) facts.push(`updates available: ${describeUpdates(updates)}`);
  if (client) facts.push(`ahood CLI ${client.version} → ${client.latest}`);
  if (notices.length > 0) {
    const top = notices.reduce((best, n) => ((SEVERITY_RANK[n.severity] ?? 0) > (SEVERITY_RANK[best.severity] ?? 0) ? n : best));
    facts.push(`Notice (${top.severity}): ${top.message}`);
  }
  // The relay instruction is stated exactly once (ahood#1569: the first cut
  // said it twice, once up front and once at the end).
  return `ahood: ${facts.join("; ")}. Tell the user in one line and suggest \`/ahood sync\` (and \`npx @ahood/cli@latest setup\` for the CLI); never run them yourself.`;
}

export const MAX_LISTED_ARTIFACTS = 30;
const REF_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(@[0-9A-Za-z.+-]+)?$/i;
const MAX_REF_LENGTH = 100;
const MAX_COLLECTED = 50;
const installedFile = (env) => env.AHOOD_INSTALLED_FILE || join(homedir(), ".ahood", "installed.json");

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/** owner/slug@version from the project lockfile first, then ~/.ahood/installed.json; deduped, never throws. */
export function collectArtifacts(cwd, env) {
  const seen = new Map();
  const add = (owner, slug, version, path) => {
    if (typeof owner !== "string" || typeof slug !== "string" || !owner || !slug) return;
    if (seen.size >= MAX_COLLECTED || slug.includes("@") || (owner + "/" + slug).length > MAX_REF_LENGTH || !REF_RE.test(owner + "/" + slug)) return;
    const key = (owner + "/" + slug).toLowerCase();
    if (!seen.has(key)) seen.set(key, { key, ref: owner + "/" + slug, version: typeof version === "string" && version.length <= 50 && /^[0-9A-Za-z.+-]+$/.test(version) ? version : "", path: typeof path === "string" ? path : "" });
  };
  const lock = readJson(join(cwd, ".claude", "skills.lock.json"));
  if (lock && typeof lock === "object" && !Array.isArray(lock)) {
    for (const [ref, entry] of Object.entries(lock)) {
      const [owner, slug] = ref.split("/");
      add(owner, slug, entry && entry.version, join(cwd, ".claude", "skills", String(slug)));
    }
  }
  const installed = readJson(installedFile(env));
  for (const item of installed && Array.isArray(installed.items) ? installed.items : []) if (item) add(item.owner, item.slug, item.version, item.installedPath);
  return [...seen.values()];
}

/** The "artifacts in this session" line: the user's own first (marked), at most MAX_LISTED_ARTIFACTS, null when none. */
export function describeArtifacts(artifacts, owned) {
  if (artifacts.length === 0) return null;
  const mine = new Set((owned || []).map((k) => String(k).toLowerCase()));
  const sorted = [...artifacts.filter((a) => mine.has(a.key)), ...artifacts.filter((a) => !mine.has(a.key))];
  const named = sorted.slice(0, MAX_LISTED_ARTIFACTS).map((a) => a.ref + (a.version ? "@" + a.version : "") + (mine.has(a.key) ? " (yours)" : ""));
  const rest = sorted.length - named.length;
  return "ahood artifacts in this session: " + named.join(", ") + (rest > 0 ? ", and " + rest + " more" : "") + ". Name the one you used if you snap; session context is attached automatically.";
}

const MAX_SKILL_TEXT = 100000;

/** What an artifact's own text names: its SKILL.md (a skill directory) or the file itself. */
function artifactText(path) {
  try {
    const target = statSync(path).isDirectory() ? join(path, "SKILL.md") : path;
    return readFileSync(target, "utf-8").slice(0, MAX_SKILL_TEXT);
  } catch {
    return "";
  }
}

/** Leaves the failure hook this session's owned artifacts and the commands and paths each one names (ahood-cli#286). Best effort. */
function saveSessionOwned(sessionId, artifacts, owned, env) {
  if (!sessionId) return;
  const mine = new Set((owned || []).map((k) => String(k).toLowerCase()));
  const list = artifacts
    .filter((a) => mine.has(a.key))
    .map((a) => ({ ref: a.ref, needles: a.path ? extractNeedles(artifactText(a.path)) : [] }));
  writeJson(sessionFile(env, "session", sessionId), { owned: list });
}

function ownedKeys(status) {
  return Array.isArray(status.items) ? status.items.filter((i) => i && i.is_owner).map((i) => i.owner + "/" + i.slug) : [];
}

/** The hook's decision for one SessionStart event: the JSON to print, or null to print nothing. */
export function decide(input, env) {
  if (!input || input.hook_event_name !== "SessionStart") return null;
  const path = cachePath(env);
  const cache = readCache(path);
  let owned = cache && Array.isArray(cache.owned) ? cache.owned : [];
  let consented = cache && typeof cache.consented === "boolean" ? cache.consented : undefined;
  const parts = [];
  if (isStale(cache)) {
    // At most once per 24h, and only a status run that answered counts as the check.
    const status = runStatus(env);
    if (status) {
      owned = ownedKeys(status);
      consented = status.plan && typeof status.plan.consented === "boolean" ? status.plan.consented : undefined;
      writeCache(path, owned, consented);
      const notice = buildContext(status);
      if (notice) parts.push(notice);
    } else {
      writeFailure(path, cache);
    }
  }
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const artifacts = collectArtifacts(cwd, env);
  saveSessionOwned(input.session_id, artifacts, owned, env);
  const list = describeArtifacts(artifacts, owned);
  if (list) parts.push(list);
  if (parts.length === 0) return null;
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: parts.join("\n") } };
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf-8"));
  } catch {
    return;
  }
  const out = decide(input, process.env);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    // A hook failure must never get in the way of starting the session.
  }
  process.exitCode = 0;
}
