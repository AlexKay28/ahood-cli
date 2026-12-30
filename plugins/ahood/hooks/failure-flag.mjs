#!/usr/bin/env node
// ahood's tool-failure counter, a Claude Code PostToolUseFailure hook (ahood-cli#286).
//
// The SessionStart hook leaves, per session, the owner/slug of each of YOUR artifacts loaded in it plus the
// commands and paths its text names. When a failed tool call names one of those, this hook counts it for
// that artifact. At Stop, snap-prompt.mjs proposes a drift snap once an artifact has enough failures. It
// prints nothing, sends nothing and has no network access. Of the first few failed calls it keeps the command
// or path, with secrets removed (mask.mjs), in a file only the user can read.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dropOldFailures, failureTarget, matchesNeedles, readFailures, readJson, sampleOf, sessionFile, snapHooksOn, writeFailures } from "./snap-signals.mjs";

const MAX_SAMPLES = 3;

/** Counts one PostToolUseFailure event against the owned artifact it names; returns that artifact's ref, or null. */
export function record(input, env) {
  if (!snapHooksOn(env)) return null;
  if (!input || input.hook_event_name !== "PostToolUseFailure" || !input.session_id || input.is_interrupt === true) return null;
  dropOldFailures(env, input.session_id);
  const session = readJson(sessionFile(env, "session", input.session_id));
  const owned = session && Array.isArray(session.owned) ? session.owned : [];
  if (owned.length === 0) return null;
  const target = failureTarget(input.tool_name, input.tool_input);
  const hit = owned.find((a) => a && typeof a.ref === "string" && Array.isArray(a.needles) && matchesNeedles(target, a.needles));
  if (!hit) return null;
  const counts = readFailures(env, input.session_id);
  const entry = counts[hit.ref] ?? { count: 0, samples: [] };
  entry.count += 1;
  if (entry.samples.length < MAX_SAMPLES) entry.samples.push(sampleOf(target.value));
  counts[hit.ref] = entry;
  writeFailures(env, input.session_id, counts);
  return hit.ref;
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
    // A hook failure must never get in the way of the session.
  }
  process.exitCode = 0;
}
