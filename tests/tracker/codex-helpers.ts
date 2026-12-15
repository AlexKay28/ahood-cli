import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mapCodexHook, newCodexState, type CodexSessionState } from "../../src/tracker/adapters/codex-map.js";
import { admitEvent } from "../../src/tracker/redact.js";
import type { AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";

// Sanitized RAW Codex hook inputs (tests/fixtures/codex/*.jsonl): what Codex 0.177.3 writes on a hook's stdin, from the
// R0 spike's captures (ahood#2137), reduced to the five hooks capture installs and to allowlisted fields. Paths are
// /work/repo, ids are synthetic, and every prompt, message, tool output and patch body is gone. Only the command of a
// shell tool call stays (they are the spike's own harmless `cat add.js` / `node test.js`), because the classifier
// needs one to classify.

export const FIXTURE_DIR = join(__dirname, "..", "fixtures", "codex");
export const SECRET = Buffer.alloc(32, 7);
export const PROJECT = "prj_cxtest";
export const T0 = Date.parse("2026-12-15T12:00:00Z");

export type RawHook = Record<string, unknown>;

export function loadRaw(name: string): RawHook[] {
  return readFileSync(join(FIXTURE_DIR, `${name}.jsonl`), "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as RawHook);
}

/** Feeds the hooks one second apart, the way separate hook processes would, through one persisted-style state. */
export function mapAll(raws: RawHook[], opts: { secret?: Buffer | null; autoReview?: boolean; state?: CodexSessionState } = {}): AgentActivityEvent[] {
  const state = opts.state ?? newCodexState(new Date(T0));
  return raws.flatMap((raw, i) =>
    mapCodexHook(JSON.parse(JSON.stringify(raw)), state, {
      now: new Date(T0 + i * 1000),
      projectId: PROJECT,
      secret: opts.secret === undefined ? SECRET : opts.secret,
      autoReview: opts.autoReview ?? false,
    }),
  );
}

export function mapFixture(name: string, opts: Parameters<typeof mapAll>[1] = {}): AgentActivityEvent[] {
  return mapAll(loadRaw(name), opts);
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
export const of = (events: AgentActivityEvent[], kind: string) => events.filter((e) => e.event === kind);
