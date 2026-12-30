// Shared, network-free helpers for the plugin's snap hooks (ahood-cli#286): where per-session
// state lives, whether the hooks are on, and the two cheap local heuristics (a user correction,
// a tool failure against an owned skill). Imports node:fs, node:os and node:path only; nothing
// here reaches the network or runs the ahood CLI (mask.mjs imports nothing). Hooks only ever write small files under
// stateDir(); proposing a snap stays a Stop-hook decision the user confirms.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { maskSecrets } from "./mask.mjs";

export const ENABLE_ENV = "AHOOD_SNAP_HOOK";
export const AUTO_ENV = "AHOOD_SNAP_AUTO";
export const MAX_PROMPTS_ENV = "AHOOD_SNAP_MAX_PROMPTS";
export const DRIFT_MIN_ENV = "AHOOD_SNAP_DRIFT_MIN";
export const CACHE_FILE_ENV = "AHOOD_SESSION_START_CACHE_FILE";

/** Where per-session state files live (the Stop hook's marker dir since #981). */
export function stateDir(env) {
  return env.CLAUDE_PLUGIN_DATA || join(tmpdir(), `ahood-snap-hook-${process.getuid?.() ?? "user"}`);
}

/** Where 1.0.4 and older kept the state without CLAUDE_PLUGIN_DATA: one folder for every user of the machine. */
const sharedStateDir = () => join(tmpdir(), "ahood-snap-hook");

/** Whether `dir` is a real folder of this user that nobody else can write to or, with `closed`, look into. */
function isOwnDir(dir, closed) {
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) return false;
    return process.getuid === undefined || (stat.uid === process.getuid() && (stat.mode & (closed ? 0o077 : 0o002)) === 0);
  } catch {
    return false;
  }
}

export function safeId(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_");
}

/** state/<kind>-<session>.json */
export function sessionFile(env, kind, sessionId) {
  return join(stateDir(env), `${kind}-${safeId(sessionId)}.json`);
}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Best effort: false when nothing could be written. The file is readable by the user only, whatever was there before.
 * The folder under the temp folder has a name anyone can guess, so it must be the user's own and closed to others.
 */
export function writeJson(path, value) {
  const dir = dirname(path);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (dir === stateDir({}) && !isOwnDir(dir, true)) return false;
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Failed commands, kept per session for the drift snap

const MAX_SAMPLE = 120;
/** Marks a failures file whose samples were masked before they were written. */
const MASKED = "masked";

/** One failed command or path as it is kept: masked first and cut then, so no half of a secret is left at the end. */
export const sampleOf = (text) => maskSecrets(text).slice(0, MAX_SAMPLE);

/** A sample of an older version: masked now. One that was cut loses its last word, which may be half of a secret. */
const oldSample = (text) => sampleOf(text.length >= MAX_SAMPLE ? text.replace(/\S*$/, "") : text);

/** `{ <ref>: { count, samples } }` of the session. Samples are masked again on reading; an older file is rewritten. */
export function readFailures(env, sessionId) {
  const file = sessionFile(env, "failures", sessionId);
  const raw = readJson(file);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const mask = raw[MASKED] === true ? sampleOf : oldSample;
  const failures = {};
  for (const [ref, entry] of Object.entries(raw)) {
    if (!entry || !Number.isInteger(entry.count) || !Array.isArray(entry.samples)) continue;
    failures[ref] = { count: entry.count, samples: entry.samples.filter((s) => typeof s === "string").map(mask) };
  }
  if (raw[MASKED] !== true && !writeFailures(env, sessionId, failures)) rmSync(file, { force: true });
  return failures;
}

export function writeFailures(env, sessionId, failures) {
  return writeJson(sessionFile(env, "failures", sessionId), { [MASKED]: true, ...failures });
}

const KEEP_FAILURES_MS = 7 * 24 * 3600 * 1000;

/** Deletes the failures of other sessions that an older version wrote, or that are a week old. Best effort. */
export function dropOldFailures(env, sessionId) {
  const current = sessionFile(env, "failures", sessionId);
  for (const dir of [stateDir(env), sharedStateDir()]) {
    if (!isOwnDir(dir, false)) continue;
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (!/^failures-.*\.json$/.test(name) || path === current) continue;
        const fresh = Date.now() - lstatSync(path).mtimeMs < KEEP_FAILURES_MS;
        if (fresh && readJson(path)?.[MASKED] === true) continue;
        rmSync(path, { force: true });
      }
    } catch {
      // the next hook tries again
    }
  }
}

/** The SessionStart hook's status cache (same path rule as session-start.mjs). */
export function consentCachePath(env) {
  return env[CACHE_FILE_ENV] || join(env.CLAUDE_PLUGIN_DATA || join(tmpdir(), "ahood-session-start"), "status-cache.json");
}

/** true / false from the last successful `ahood status` the SessionStart hook saw; null when never known. */
export function knownConsent(env) {
  const cache = existsSync(consentCachePath(env)) ? readJson(consentCachePath(env)) : null;
  return cache && typeof cache.consented === "boolean" ? cache.consented : null;
}

/** AHOOD_SNAP_HOOK=0 is off, =1 is on, anything else follows the account's evolution consent (unknown means off). */
export function snapHooksOn(env) {
  if (env[ENABLE_ENV] === "0") return false;
  if (env[ENABLE_ENV] === "1") return true;
  return knownConsent(env) === true;
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Correction/drift prompts allowed per session: default 2, 0 turns the Stop prompt off (the generic offer is made once and does not count). */
export const maxPrompts = (env) => positiveInt(env[MAX_PROMPTS_ENV], 2);
/** Failures against one owned skill before a drift snap is proposed: default 2. */
export const driftMin = (env) => Math.max(1, positiveInt(env[DRIFT_MIN_ENV], 2));
/** Only the exact value `private` lets the agent save without asking (and then privately). */
export const autoPrivate = (env) => env[AUTO_ENV] === "private";

// ---------------------------------------------------------------------------
// Correction heuristic

// Message starts that look like "no" but are not a correction.
const NOT_A_CORRECTION = /^(no|nope|nah)[,.!:;]?\s+(problem|worries|worry|need|thanks|thank you|rush|hurry|idea|it'?s (fine|ok|okay)|that'?s (fine|ok|okay|alright|all good)|all good|go ahead|proceed|continue|sweat)\b/;

// Sentence-initial phrases. Each is anchored: the same words inside a longer
// sentence ("there is no, ..." / "we said ...") do not count.
// Approval words cancel a leading "no" ("No, that works great, ship it") and "not what I expected, it's even better".
const POSITIVE = /\b(good|great|works?|fine|perfect|ship|thanks|thank you|lgtm|nice|awesome|better|love|happy)\b/;
// What follows a leading "no," when it is a correction: a negation, a pointer at the work, or an instruction.
const NO_CONTINUATION = /^(no|nope|nah)[,.!:;]\s*(that'?s|that is|this is|it'?s|it is|that|this|it|you|i (said|meant|asked|wanted|told)|don'?t|do not|never|stop|wrong|incorrect|not|actually|wait|use|keep|do|try|change|make|put|add|fix|revert|undo|go|take|read|open|run|stick|leave|edit|call|rename|move|remove|delete)\b/;

// A third element true means POSITIVE words in the same sentence cancel the match.
const CORRECTION_PATTERNS = [
  ["no", NO_CONTINUATION, true],
  ["wrong", /^(that'?s|that is|this is|it'?s|it is) (wrong|incorrect|not right|not correct)\b/],
  ["not-what-i-expected", /^(that'?s|that is|this is|it'?s|it is) not what i expected\b/, true],
  ["wrong", /^(wrong|incorrect)\b[,.!:;]?/],
  ["not-what-i-asked", /^(that'?s|that is|this is|it'?s) not what i (asked|wanted|meant|said)\b/],
  ["i-said", /^i (already |just |clearly )?(said|meant)\s+(?:["'“]|that\b|to\b|use\b|you\b|not\b|only\b|the\b|i\b|we\b|it\b)|^i (already |just |clearly )?(told you|asked you|asked for)\b/],
  ["stop-doing", /^(stop|quit) (doing|using|adding|changing|touching|editing|making|writing|creating|deleting|removing|rewriting)\b/],
  ["dont", /^(?:(?:no|stop|wait|actually)[,!.]?\s+)?(don'?t|do not|never) (do|use|add|change|touch|edit|make|write|create|delete|remove|run|modify|rewrite|commit|push|install|call|import|put)\b/],
  ["you-did-not", /^you (didn'?t|did not|forgot|missed|ignored|misunderstood|shouldn'?t have|should not have|broke)\b/],
  ["actually", /^(actually|wait)[,!.]?\s+(no\b|that'?s (wrong|not|incorrect)|that is (wrong|not|incorrect)|don'?t|do not|i (meant|said|didn'?t|don'?t)|not\b)/],
  ["why-did-you", /^why did you (change|delete|remove|add|touch|edit|rewrite|ignore|skip|use)\b/],
  ["still-broken", /^(that|it) (still )?(didn'?t|did not|doesn'?t|does not) work\b|^still (broken|wrong|failing|not working)\b/],
];

const IMPERATIVE = /^(use|keep|do|try|change|make|put|add|fix|revert|undo|go|take|read|open|run|stick|leave|edit|call|rename|move|remove|delete)\b/;

/** The message with fenced code, inline code, quoted lines and comment lines removed: only what the user wrote about the work. */
export function proseOf(prompt) {
  return String(prompt ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n")
    .filter((line) => !/^\s*(>|\/\/|#|\/\*|\*|\$)/.test(line))
    .join("\n")
    .trim();
}

/** A label when the prompt reads as the user correcting the agent, else null. Pasted blobs (over 80 words) and slash commands never count. */
export function detectCorrection(prompt) {
  const prose = proseOf(prompt);
  if (!prose || prose.startsWith("/")) return null;
  if (prose.split(/\s+/).length > 80) return null;
  const sentences = prose.toLowerCase().replace(/[‘’]/g, "'").split(/\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences.slice(0, 4)) {
    if (NOT_A_CORRECTION.test(sentence)) continue;
    if (/^(don'?t|do not) (worry|hesitate|bother|mind|forget|be)\b/.test(sentence)) continue;
    for (const [label, pattern, positiveCancels] of CORRECTION_PATTERNS) {
      if (pattern.test(sentence) && !(positiveCancels && POSITIVE.test(sentence))) return label;
    }
  }
  // "no. use the other file": a bare leading "no" sentence followed by an imperative.
  if (sentences.length > 1 && /^(no|nope|nah)[.,!:;]?$/.test(sentences[0]) && IMPERATIVE.test(sentences[1])) return "no";
  return null;
}

const wordSet = (text) => [...new Set(text.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter((w) => w.length > 1))];
const fnv = (word) => {
  let h = 2166136261;
  for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619) >>> 0;
  return h;
};

/** Hashes of the prompt's distinct words (not the words), kept to spot a repeated instruction without storing the text. */
export function promptFingerprint(prompt) {
  // A slash command (/loop re-submits one on purpose) is never a repeated instruction.
  if (proseOf(prompt).startsWith("/")) return null;
  const words = wordSet(proseOf(prompt));
  return words.length >= 5 ? words.map(fnv) : null;
}

/** True when `current` shares at least 80% of its distinct words with `previous` (both fingerprints). */
export function isRepeat(current, previous) {
  if (!current || !previous) return false;
  const prior = new Set(previous);
  const shared = current.filter((h) => prior.has(h)).length;
  return shared / Math.max(current.length, previous.length) >= 0.8;
}

// ---------------------------------------------------------------------------
// Failure heuristic

/** Code-like snippets of a skill's text (inline code, fenced lines) a failing command or path could be matched against. */
export function extractNeedles(text, max = 150) {
  const found = new Set();
  const add = (raw) => {
    const s = raw.replace(/^\$\s+/, "").replace(/\s+/g, " ").trim();
    if (s.length >= 5 && s.length <= 200) found.add(s);
  };
  for (const block of String(text ?? "").matchAll(/```[^\n]*\n([\s\S]*?)```/g)) for (const line of block[1].split("\n")) add(line);
  for (const span of String(text ?? "").matchAll(/`([^`\n]+)`/g)) add(span[1]);
  return [...found].slice(0, max);
}

/** The command or path a failed tool call touched, or null for a tool that names neither. */
export function failureTarget(toolName, toolInput) {
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};
  if (toolName === "Bash" && typeof input.command === "string") return { kind: "command", value: input.command.replace(/\s+/g, " ").trim() };
  const path = input.file_path ?? input.path ?? input.notebook_path;
  return typeof path === "string" && path ? { kind: "path", value: path } : null;
}

const tokensOf = (text) => text.split(/\s+/).filter(Boolean);

/** True when `part` appears in `whole` as a run of whole tokens. */
function hasTokenRun(whole, part) {
  if (part.length === 0 || part.length > whole.length) return false;
  for (let i = 0; i + part.length <= whole.length; i++) if (part.every((t, j) => whole[i + j] === t)) return true;
  return false;
}

/** Whether the failed call names something the skill's own text names: whole command tokens, or an exact path (or a path ending at a "/" boundary). */
export function matchesNeedles(target, needles) {
  if (!target || target.value.length < 5) return false;
  const targetTokens = tokensOf(target.value);
  for (const raw of needles) {
    const needle = target.kind === "path" ? raw.replace(/^\.\//, "") : raw;
    if (needle.length < 5) continue;
    if (target.kind === "command") {
      const needleTokens = tokensOf(needle);
      if (hasTokenRun(targetTokens, needleTokens) || hasTokenRun(needleTokens, targetTokens)) return true;
    }
    if (target.kind === "path" && /[./]/.test(needle) && !/\s/.test(needle) && (target.value === needle || target.value.endsWith(`/${needle}`))) return true;
  }
  return false;
}
