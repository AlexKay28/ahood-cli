import { parseArgs } from "../flags.js";
import { activityUsage } from "../help.js";
import { printJson } from "../json-output.js";
import { NotInstalledError } from "../not-installed-error.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { UsageError } from "../usage-error.js";
import { project, PLAN_UNAVAILABLE_LABEL, type SessionSummary } from "../tracker/agent-activity/project.js";
import { assertConsentUsable, consentFor, resolveConsentRoot } from "../tracker/consent.js";
import { readEvents } from "../tracker/queue.js";

// `ahood activity` (ahood#2139): a local overview of what this project's queue
// holds, through the same pure projection the web Live view uses. Read only:
// no network, no writes, and a project that never enabled tracking has nothing
// to show (and gets no folder created by asking).

function load() {
  const root = resolveConsentRoot();
  assertConsentUsable();
  const consent = consentFor(root);
  const read = consent ? readEvents(consent.project_id) : { events: [], corrupt: 0 };
  return { root, consent, ...read };
}

function line(s: SessionSummary): string {
  const plan = s.completion ? `plan ${s.completion.done}/${s.completion.total}` : PLAN_UNAVAILABLE_LABEL;
  const attention = s.attention ? `  ! ${s.attention}` : "";
  return `${s.session_id}  ${s.harness}  ${s.state}  tools ${s.tool_counts.completed} ok / ${s.tool_counts.failed} failed  ${plan}  last ${s.last_event_at}${attention}`;
}

async function overview(args: string[]): Promise<void> {
  const p = parseArgs(args, { usage: activityUsage(), booleans: ["--json"], max: 0 });
  const { consent, events, corrupt } = load();
  const projection = project(events);
  if (p.has("--json")) {
    printJson({
      project_id: consent?.project_id ?? null,
      tracking: consent?.enabled ? (consent.paused ? "paused" : "on") : "off",
      events: events.length,
      corrupt_lines: corrupt,
      sessions: projection.sessions,
      totals: projection.totals,
    });
    return;
  }
  if (!consent) {
    console.log("Tracking is off for this project, so there is no local activity. `ahood track enable --local` turns it on.");
    return;
  }
  if (projection.sessions.length === 0) {
    console.log(`No activity recorded yet for this project${consent.enabled ? "" : " (tracking is off; showing what was kept)"}.`);
    return;
  }
  console.log(`${projection.sessions.length} session(s), ${events.length} event(s)${corrupt ? `, ${corrupt} unreadable line(s) skipped` : ""}:`);
  for (const s of projection.sessions) console.log(`  ${sanitizeForTerminal(line(s), 400)}`);
}

async function show(args: string[]): Promise<void> {
  const p = parseArgs(args, { usage: activityUsage("show"), booleans: ["--json"], min: 1, max: 1 });
  const id = p.positionals[0];
  const { events } = load();
  const event = events.find((e) => e.event_id === id);
  if (!event) throw new NotInstalledError(`No event ${sanitizeForTerminal(id, 80)} in this project's local queue.`);
  // Project this session's events alone: the summary shown is the event's own session, not a blend.
  const session = project(events.filter((e) => e.session_id === event.session_id)).sessions[0] ?? null;
  if (p.has("--json")) {
    printJson({ event, session });
    return;
  }
  console.log(JSON.stringify(event, null, 2));
  if (session) console.log(`\nSession: ${sanitizeForTerminal(line(session), 400)}`);
}

export async function activity(args: string[]): Promise<void> {
  const [first, ...rest] = args;
  if (first === "show") return show(rest);
  // A bare word that is not a verb is a mistake, not a filter: refuse it with the usage.
  if (first !== undefined && !first.startsWith("-")) throw new UsageError(`Unknown activity command: ${first}\n${activityUsage()}`);
  return overview(args);
}
