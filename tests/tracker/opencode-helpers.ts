import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createOpencodeMapper, type RawOpencodeEvent } from "../../src/tracker/adapters/opencode-map.js";
import { admitEvent } from "../../src/tracker/redact.js";
import type { AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";

// Sanitized RAW OpenCode event sequences (tests/fixtures/opencode/*.jsonl): the events `context.event.subscribe()`
// yields, from the R0 spike's captures with every path, user name, id and text replaced (tests/tracker/opencode-map
// proves no content field survives). The ids are synthetic (ses_T301, call_T301 ...).

export const FIXTURE_DIR = join(__dirname, "..", "fixtures", "opencode");
export const SECRET = Buffer.alloc(32, 7);
export const PROJECT = "prj_octest";

export function loadRaw(name: string): RawOpencodeEvent[] {
  return readFileSync(join(FIXTURE_DIR, `${name}.jsonl`), "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as RawOpencodeEvent);
}

export function mapAll(raws: RawOpencodeEvent[], secret: Buffer | null = SECRET): AgentActivityEvent[] {
  const mapper = createOpencodeMapper({ projectId: PROJECT, secret });
  return raws.flatMap((r) => mapper.map(r));
}

export function mapFixture(name: string, secret: Buffer | null = SECRET): AgentActivityEvent[] {
  return mapAll(loadRaw(name), secret);
}

/** Every mapped event must pass the same gate the queue applies. */
export function admitted(events: AgentActivityEvent[]): AgentActivityEvent[] {
  for (const e of events) {
    const a = admitEvent(e);
    if (!a.ok) throw new Error(`event ${e.event_id} (${e.event}) rejected: ${a.reason}`);
  }
  return events;
}

export const kinds = (events: AgentActivityEvent[]) => events.map((e) => e.event);
