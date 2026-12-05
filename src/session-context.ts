// The `structured.context` block `ahood snap create` sends (ahood-cli#287,
// server ahood#1987): which artifacts the session used (a ranking hint only),
// the model, and the repository (normalized remote + HEAD). The server sets
// `client` from X-Ahood-Client, and `artifact_version`/`needs_lesson` itself,
// so none of those is ever sent; an unknown key is a 400. Everything here is
// best-effort: a missing git, a corrupt installed.json or an unparseable
// remote just leaves that field out, and an empty context is omitted entirely.
import { execFileSync } from "node:child_process";
import { readInstalled } from "./installed.js";
import { readLockfile } from "./lockfile.js";
import { normalizeProjectRemote } from "./project-remote.js";
import { LOCKFILE_PATH } from "./spec.js";
import { UsageError } from "./usage-error.js";

export const MAX_USED = 50;
export const MAX_MODEL_LENGTH = 100;
export const MODEL_ENV = "AHOOD_MODEL";
/** AHOOD_SNAP_CONTEXT=0 (or `snap create --no-context`) skips the repo, commit and installed refs. */
export const CONTEXT_ENV = "AHOOD_SNAP_CONTEXT";

export type UsedRef = { ref: string; version?: string };
export type SessionContext = {
  model?: string;
  used?: UsedRef[];
  repo?: { remote?: string; commit?: string };
};

const SEGMENT = "[a-z0-9]+(?:-[a-z0-9]+)*";
const NUM = "(?:0|[1-9]\\d*)";
const PRE_ID = "(?:0|[1-9]\\d*|\\d*[a-z-][0-9a-z-]*)";
const SEMVER = `${NUM}\\.${NUM}\\.${NUM}(?:-${PRE_ID}(?:\\.${PRE_ID})*)?(?:\\+[0-9a-z-]+(?:\\.[0-9a-z-]+)*)?`;
const USED_RE = new RegExp(`^(${SEGMENT})/(${SEGMENT})(?:@(${SEMVER}))?$`, "i");
const SEMVER_RE = new RegExp(`^${SEMVER}$`, "i");
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

/** `owner/slug[@version]` -> a `used` entry; owner is required here (a bare slug cannot be ranked). */
export function parseUsedRef(spec: string, flag: string): UsedRef {
  const m = USED_RE.exec(spec.trim());
  if (!m) throw new UsageError(`${flag} must be owner/slug, optionally @semver (got "${spec}").`);
  return m[3] ? { ref: `${m[1]}/${m[2]}`, version: m[3] } : { ref: `${m[1]}/${m[2]}` };
}

/** The remote as the server stores it: `host/path`, no scheme, userinfo, port, query or `.git`; undefined when it is not one. */
export function sanitizeRemote(raw: string): string | undefined {
  const withoutQuery = raw.trim().replace(/[?#].*$/, "");
  const result = normalizeProjectRemote(withoutQuery);
  return result.ok ? result.value : undefined;
}

function git(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
}

function detectRepo(): SessionContext["repo"] | undefined {
  const remoteRaw = git(["remote", "get-url", "origin"]);
  const remote = remoteRaw ? sanitizeRemote(remoteRaw) : undefined;
  const head = git(["rev-parse", "HEAD"]);
  const commit = head && COMMIT_RE.test(head) ? head.toLowerCase() : undefined;
  if (!remote && !commit) return undefined;
  return { ...(remote ? { remote } : {}), ...(commit ? { commit } : {}) };
}

/** What is installed here: the project lockfile, then ~/.ahood/installed.json. Never throws. */
export function installedUsed(): UsedRef[] {
  const out: UsedRef[] = [];
  const push = (owner: unknown, slug: unknown, version: unknown) => {
    if (typeof owner !== "string" || typeof slug !== "string") return;
    const m = USED_RE.exec(`${owner}/${slug}`);
    if (!m) return;
    out.push(typeof version === "string" && SEMVER_RE.test(version) ? { ref: `${m[1]}/${m[2]}`, version } : { ref: `${m[1]}/${m[2]}` });
  };
  try {
    for (const [key, entry] of Object.entries(readLockfile(LOCKFILE_PATH))) {
      const [owner, slug] = key.split("/");
      push(owner, slug, entry?.version);
    }
  } catch {
    // A corrupt lockfile is reported by the commands that own it, not here.
  }
  try {
    for (const item of readInstalled().items) push(item?.owner, item?.slug, item?.version);
  } catch {
    // Same for installed.json.
  }
  return out;
}

function dedupe(refs: UsedRef[]): UsedRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = r.ref.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A model id as the server accepts it: printable, trimmed, at most 100 characters; undefined when empty. */
export function cleanModel(raw: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const model = (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_MODEL_LENGTH).trim();
  return model || undefined;
}

export type ContextInput = {
  /** Values of every `--used` flag. */
  used: string[];
  /** The second and later `--artifact` values (the first is the snap's primary artifact). */
  extraArtifacts: string[];
  /** `--model`. */
  model?: string;
  /** `--no-context`: send no repo/commit and no installed refs (explicit --used/--artifact and the model stay). */
  noContext?: boolean;
};

/**
 * The context for one snap, or undefined when there is nothing to say.
 * Explicit refs (`--used`, extra `--artifact`) win over the installed list;
 * both are deduped and cut at MAX_USED.
 */
export function buildSessionContext(input: ContextInput, env: NodeJS.ProcessEnv = process.env): SessionContext | undefined {
  const explicit = [
    ...input.extraArtifacts.map((s) => parseUsedRef(s, "--artifact (second and later values)")),
    ...input.used.map((s) => parseUsedRef(s, "--used")),
  ];
  const optOut = input.noContext === true || env[CONTEXT_ENV] === "0";
  const used = dedupe(explicit.length > 0 ? explicit : optOut ? [] : installedUsed()).slice(0, MAX_USED);
  const model = cleanModel(input.model ?? env[MODEL_ENV]);
  const repo = optOut ? undefined : detectRepo();
  const context: SessionContext = {
    ...(model ? { model } : {}),
    ...(used.length > 0 ? { used } : {}),
    ...(repo ? { repo } : {}),
  };
  return Object.keys(context).length > 0 ? context : undefined;
}
