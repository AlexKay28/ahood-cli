#!/usr/bin/env node
// ahood's correction detector, a Claude Code UserPromptSubmit hook (ahood-cli#286).
//
// When the user's message reads as a correction ("no, ...", "that's wrong", "I said ...", "stop doing ...",
// or the same instruction repeated), it records a flag file for this session. The Stop hook
// (snap-prompt.mjs) then proposes a correction snap, which the user confirms. This hook prints nothing,
// sends nothing and has no network access; it is a local keyword check and returns at once when the snap
// hooks are off (AHOOD_SNAP_HOOK=0, or no known evolution consent).
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { detectCorrection, isRepeat, promptFingerprint, readJson, sessionFile, snapHooksOn, writeJson } from "./snap-signals.mjs";

const KEEP_PROMPTS = 5;

/** Updates the session's flag files for one UserPromptSubmit event; returns the flag written, or null. */
export function record(input, env) {
  if (!snapHooksOn(env)) return null;
  if (!input || input.hook_event_name !== "UserPromptSubmit" || !input.session_id || typeof input.prompt !== "string") return null;
  const seenFile = sessionFile(env, "prompts", input.session_id);
  const seen = readJson(seenFile);
  const prior = seen && Array.isArray(seen.prints) ? seen.prints : [];
  const fingerprint = promptFingerprint(input.prompt);
  const label = detectCorrection(input.prompt) ?? (fingerprint && prior.some((p) => isRepeat(fingerprint, p)) ? "repeat" : null);
  if (fingerprint) writeJson(seenFile, { prints: [...prior, fingerprint].slice(-KEEP_PROMPTS) });
  if (!label) return null;
  const flagFile = sessionFile(env, "correction", input.session_id);
  const flag = readJson(flagFile);
  const next = { count: (flag && Number.isInteger(flag.count) ? flag.count : 0) + 1, last: label };
  writeJson(flagFile, next);
  return next;
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf-8"));
  } catch {
    return;
  }
  record(input, process.env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    // A hook failure must never get in the way of the user's prompt.
  }
  process.exitCode = 0;
}
