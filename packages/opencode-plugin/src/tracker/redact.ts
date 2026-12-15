import { validateEvent, type AgentActivityEvent } from "./agent-activity/schema.js";

// The gate in front of every disk write (ahood#2139). An event is queued only
// if it passes BOTH layers:
//
//   1. The schema allowlist (`validateEvent`): a closed set of keys at every
//      depth, identifiers that cannot hold spaces or slashes, closed enums.
//      A `prompt`, `command`, `path`, `output` or `error` field cannot pass.
//   2. A credential scan over every string that did pass. The identifier
//      pattern still admits a bare token (`sk-ant-...` has no space or slash),
//      so a key that wandered into `task_ref` or `turn_id` is caught here.
//
// Anything either layer rejects is dropped and COUNTED, by reason code only:
// the rejected value, the field it was in and the validator's messages are
// never kept, since any of them could be the secret.

export type DropReason = "invalid" | "secret" | "oversize" | "wrong_project";

export type Admission = { ok: true; event: AgentActivityEvent } | { ok: false; reason: Exclude<DropReason, "oversize" | "wrong_project"> };

/** Shapes of credentials people actually leak. Deliberately broad: a false positive drops one event, a miss leaks. */
const CREDENTIAL_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/, // OpenAI / Anthropic style secret keys
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{16,}/, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}/, // Stripe
  /\bahd_[A-Za-z0-9_-]{12,}/, // ahood personal tokens
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i, // scheme://user:password@host
  /\b(?:password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|auth)\s*[=:]\s*\S{4,}/i,
  /\b[A-Fa-f0-9]{40,}\b/, // long hex: a hash or key, not an identifier this contract mints
  /\b[A-Za-z0-9+/_-]{48,}={0,2}/, // long base64-ish blob
];

/** Whether any credential shape appears in `text`. Never returns or logs the match. */
export function looksSecret(text: string): boolean {
  return CREDENTIAL_PATTERNS.some((re) => re.test(text));
}

function anyStringSecret(value: unknown): boolean {
  if (typeof value === "string") return looksSecret(value);
  if (Array.isArray(value)) return value.some(anyStringSecret);
  if (typeof value === "object" && value !== null) {
    // Keys are data too: a secret used as a map key (provenance) is still a secret.
    return Object.entries(value).some(([k, v]) => looksSecret(k) || anyStringSecret(v));
  }
  return false;
}

/** Validate against the allowlist, then scan for credentials. Pure: touches no disk. */
export function admitEvent(raw: unknown): Admission {
  const checked = validateEvent(raw);
  if (!checked.ok) return { ok: false, reason: "invalid" };
  if (anyStringSecret(checked.event)) return { ok: false, reason: "secret" };
  return { ok: true, event: checked.event };
}
