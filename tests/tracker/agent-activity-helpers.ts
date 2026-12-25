import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEventsJsonl, type AgentActivityEvent } from "../../src/tracker/agent-activity/schema.js";

const FIXTURE_DIR = join(__dirname, "..", "..", "src", "tracker", "agent-activity", "fixtures");
const raw = (name: string) => readFileSync(join(FIXTURE_DIR, `${name}.jsonl`), "utf8");

export const FIXTURES = ["f1-no-plan", "f2-failed-check", "reconciliation", "completion", "cost-unknown", "flow-edit-test-loop", "flow-permission-wait", "flow-subagent", "flow-compaction", "flow-no-plan", "refused-check"] as const;

export function loadFixture(name: (typeof FIXTURES)[number]): AgentActivityEvent[] {
  return parseEventsJsonl(raw(name));
}

/** Deterministic PRNG so a failing shuffle is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  const rnd = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Delivery orders that must all project identically. */
export function deliveries(events: readonly AgentActivityEvent[]): Record<string, AgentActivityEvent[]> {
  const half = Math.floor(events.length / 2);
  return {
    in_order: [...events],
    reversed: [...events].reverse(),
    shuffled_1: shuffled(events, 1),
    shuffled_2: shuffled(events, 2),
    duplicated: [...events, ...shuffled(events, 3)],
    // second half is delivered first, as after a reconnect that replays late
    late_batch: [...events.slice(half), ...events.slice(0, half)],
    late_and_duplicated: [...events.slice(half), ...events, ...events.slice(0, half)],
  };
}

/** A hand-built event for state and edge-case tests. */
export function ev(
  event: string,
  sec: number,
  extra: Record<string, unknown> = {},
  o: { id?: string; session?: string; agent?: string | null; task?: string | null; conn?: string } = {},
): AgentActivityEvent {
  const base = Date.parse("2026-12-15T12:00:00Z");
  const id = o.id ?? `e_${event}_${sec}`;
  return {
    schema_version: 1,
    event,
    event_id: id,
    seq: sec,
    timestamp: new Date(base + sec * 1000).toISOString().replace(".000Z", "Z"),
    connection_id: o.conn ?? "c1",
    project_id: "p1",
    harness: "codex",
    session_id: o.session ?? "sx",
    agent_id: o.agent ?? null,
    parent_agent_id: null,
    task_ref: o.task ?? null,
    provenance: {},
    ...extra,
  } as unknown as AgentActivityEvent;
}
