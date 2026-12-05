#!/usr/bin/env node
// ahood's snap prompt, a Claude Code Stop hook (ahood#981, consent-aware since ahood-cli#286).
//
// ON when the account has consented to self-evolution (the SessionStart hook caches that from
// `ahood status`; unknown means off), or when AHOOD_SNAP_HOOK=1 forces it. AHOOD_SNAP_HOOK=0 opts out.
// Off, it prints nothing and exits 0, so the session ends exactly as if the hook were not there.
//
// On, the first time a turn ends in a session it answers {"decision":"block","reason":...}: Claude Code
// then keeps the turn going with `reason` as the instruction, which is to draft a structured snap, show
// it, and ask the user before saving. The reason depends on what the session produced: a correction the
// user made (correction-flag.mjs), repeated failures of commands an owned skill names (failure-flag.mjs),
// or the generic offer. The hook itself never saves or sends anything -- it has no network access and
// never runs the ahood CLI. Only an owner who sets AHOOD_SNAP_AUTO=private tells the agent to save the
// snap without asking, and then privately.
//
// Stop fires every turn, so the generic offer is made once per session (a marker file named after the
// session id under $CLAUDE_PLUGIN_DATA, or the OS temp dir) and does not use the signal budget. A
// correction or drift prompt has its own budget, AHOOD_SNAP_MAX_PROMPTS (default 2), and fires only for a
// signal newer than the last one prompted for (signals-<session>.json), so one signal never prompts twice.
// Never while stop_hook_active is true, i.e. while Claude is already continuing because of a Stop hook --
// the guard Claude Code 2.1.282 itself names when it overrides a looping Stop hook.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ENABLE_ENV, autoPrivate, driftMin, maxPrompts, readJson, safeId, sessionFile, snapHooksOn, stateDir, writeJson } from "./snap-signals.mjs";

export { ENABLE_ENV };

export const SNAP_PROMPT = [
  "ahood snap hook (opt-in): before ending, offer the user a private ahood snap of this session.",
  "If nothing here is worth keeping (no deliverable handed over, no correction from the user), end your turn without asking.",
  "Otherwise draft it: a one-line summary plus failed / worked / fix / lesson (no names or private details) /",
  "artifact (owner/slug, if one ahood skill, agent or MCP server was involved; add --model <your model id> if you know it). Leave out secrets.",
  "Show the draft and ask whether to save it. Save only on the user's explicit yes, with",
  '`ahood snap create "<summary>" --failed "..." --worked "..." --fix "..." --lesson "..." --artifact <owner/slug>`',
  "or the ahood MCP tool create_snap. Do not save it in this turn: wait for the answer.",
].join(" ");

const ASK = "Show the draft and ask for a one-key answer (y/n). Save only on the user's explicit yes, with";
const WAIT = "Do not save it in this turn: wait for the answer. If nothing is worth keeping after all, end your turn without asking.";
const AUTO_ASK = "AHOOD_SNAP_AUTO=private is set, so the user already chose to keep these without asking: save it now as a private snap, with";
const AUTO_WAIT = "Never share it. Say in one line that you saved a private snap. Leave out secrets.";

/** The generic offer, or its auto-private form. */
function genericPrompt(auto) {
  if (!auto) return SNAP_PROMPT;
  return SNAP_PROMPT.replace("Show the draft and ask whether to save it. Save only on the user's explicit yes, with", AUTO_ASK).replace(
    "Do not save it in this turn: wait for the answer.",
    AUTO_WAIT,
  );
}

function artifactLine(owned) {
  if (owned.length === 1) return `This most likely concerns your own artifact ${owned[0]}: pass it as --artifact.`;
  if (owned.length > 1) return `Your own artifacts loaded in this session: ${owned.join(", ")}. Pass --artifact for the one this concerns, if any.`;
  return "";
}

/** The correction snap instruction (failed / fix / lesson draft). */
export function correctionPrompt(owned, auto) {
  return [
    "ahood snap hook: the user corrected you in this session. Offer a private correction snap.",
    "Draft it as three short lines (no names or private details, no secrets):",
    "failed: what you did that was wrong; fix: what the user wanted instead; lesson: the rule to follow next time.",
    artifactLine(owned),
    auto ? AUTO_ASK : ASK,
    '`ahood snap create "<summary>" --failed "..." --fix "..." --lesson "..." --tags correction --artifact <owner/slug>`',
    "or the ahood MCP tool create_snap.",
    auto ? AUTO_WAIT : WAIT,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The drift snap instruction: an owned skill's commands or paths kept failing. */
export function driftPrompt(ref, entry, auto) {
  const samples = entry.samples.map((s) => `\`${s}\``).join(", ");
  return [
    `ahood snap hook: ${entry.count} command(s) or file(s) named in your own artifact ${ref} failed in this session (${samples}), so it may have drifted from reality.`,
    "Offer a private drift snap. Draft it as three short lines (no names or private details, no secrets):",
    "failed: what the artifact told you to do and how it failed; fix: what worked instead; lesson: what the artifact should say.",
    auto ? AUTO_ASK : ASK,
    `\`ahood snap create "<summary>" --failed "..." --fix "..." --lesson "..." --tags drift --artifact ${ref}\``,
    "or the ahood MCP tool create_snap.",
    auto ? AUTO_WAIT : WAIT,
  ].join(" ");
}

/** True when the snap hooks are on for this environment (consent known, or AHOOD_SNAP_HOOK=1). */
export function isEnabled(env) {
  return snapHooksOn(env);
}

function markerPath(env, sessionId) {
  return join(stateDir(env), `prompted-${safeId(sessionId)}`);
}

/** The newest unprompted signal as {reason, record(state)}, or null: a correction beyond the count already prompted, else a drifting artifact whose failure count grew. */
function pendingSignal(sessionId, env, state) {
  const auto = autoPrivate(env);
  const session = readJson(sessionFile(env, "session", sessionId));
  const owned = session && Array.isArray(session.owned) ? session.owned.map((a) => a && a.ref).filter((r) => typeof r === "string") : [];
  const correction = readJson(sessionFile(env, "correction", sessionId));
  if (correction && Number.isInteger(correction.count) && correction.count > state.correction) {
    return { reason: correctionPrompt(owned, auto), record: (s) => ({ ...s, correction: correction.count }) };
  }
  const failures = readJson(sessionFile(env, "failures", sessionId));
  if (failures && typeof failures === "object") {
    const worst = Object.entries(failures)
      .filter(([ref, e]) => e && e.count >= driftMin(env) && e.count > (state.drift[ref] || 0) && Array.isArray(e.samples))
      .sort((a, b) => b[1].count - a[1].count)[0];
    if (worst) return { reason: driftPrompt(worst[0], worst[1], auto), record: (s) => ({ ...s, drift: { ...s.drift, [worst[0]]: worst[1].count } }) };
  }
  return null;
}

function readState(env, sessionId) {
  const raw = readJson(sessionFile(env, "signals", sessionId));
  const drift = raw && raw.drift && typeof raw.drift === "object" ? raw.drift : {};
  return {
    prompts: raw && Number.isInteger(raw.prompts) ? raw.prompts : 0,
    correction: raw && Number.isInteger(raw.correction) ? raw.correction : 0,
    drift,
  };
}

/** The hook's decision for one Stop event: the JSON to print, or null to print nothing. */
export function decide(input, env) {
  if (!snapHooksOn(env)) return null;
  if (!input || input.hook_event_name !== "Stop" || input.stop_hook_active === true) return null;
  if (!input.session_id) return null;
  if (maxPrompts(env) <= 0) return null;
  const marker = markerPath(env, input.session_id);
  const state = readState(env, input.session_id);
  const signal = state.prompts < maxPrompts(env) ? pendingSignal(input.session_id, env, state) : null;
  if (!signal && existsSync(marker)) return null; // the generic offer was made (any prompt counts as it)
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "1");
    if (signal && !writeJson(sessionFile(env, "signals", input.session_id), { ...signal.record(state), prompts: state.prompts + 1 })) return null;
  } catch {
    // No marker means no per-session limit, so ask nothing at all.
    return null;
  }
  return { decision: "block", reason: signal ? signal.reason : genericPrompt(autoPrivate(env)) };
}

function main() {
  // Off: return before reading stdin, so the disabled hook does no work.
  if (!snapHooksOn(process.env)) return;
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
    // A hook failure must never get in the way of ending the session.
  }
  process.exitCode = 0;
}
