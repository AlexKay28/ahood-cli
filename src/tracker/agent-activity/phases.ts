// Verbatim copy of lib/agent-activity/phases.ts from AlexKay28/ahood@33c0fc96 (decision D2, ahood#2135); only the "./schema" and "./project" imports gain their NodeNext ".js" extension.
/**
 * Flow (#2178): events -> phases per agent lane. Pure and deterministic, beside `project()`.
 *
 * A phase is a run of like work inside one turn (explored, edited, verified, waited, delegated,
 * compacted, other). Same rules as project.ts: the input is sorted and de-duplicated first
 * (`normalizeEvents`), so delivery order and repeats cannot change the output; no clock is read;
 * there is no free text anywhere, only opaque ids, counts, timestamps and members of closed sets.
 * Dependency-free apart from schema.ts and project.ts, so the CLI copies it verbatim with them.
 *
 * Append-only by construction: only the newest phase of a lane is open (`end: null`). A closed phase
 * never changes when later events arrive, and ids are structural (`<session>@<agent|root>:t<turn>:p<k>`),
 * so a client can draw columns left to right and never move one.
 */
import type { AgentActivityEvent, ToolCategory, ToolInfo } from "./schema.js";
import { CHECK_CATEGORIES, checkNodeId, normalizeEvents, toolResult } from "./project.js";

/** Raise when the meaning of a phase, a kind or an id changes. */
export const PHASES_VERSION = 1;

export const PHASE_KINDS = ["explore", "edit", "verify", "wait", "delegate", "compact", "other"] as const;
export type PhaseKind = (typeof PHASE_KINDS)[number];

/** A phase keeps at most this many event ids; `count` stays exact. */
export const MAX_PHASE_EVIDENCE = 50;

// ---------------------------------------------------------------------------
// The one table: tool event -> phase kind. A category decides first (a shell
// call that ran tests is Verify whatever its kind), then the tool kind. Anything
// else, including kinds the schema does not know yet, is Other.
// ---------------------------------------------------------------------------

const CATEGORY_PHASE: ReadonlyMap<ToolCategory, PhaseKind> = new Map<ToolCategory, PhaseKind>([
  ["file_change", "edit"],
  ["test", "verify"],
  ["lint", "verify"],
  ["build", "verify"],
]);

const KIND_PHASE: ReadonlyMap<string, PhaseKind> = new Map<string, PhaseKind>([
  ["read", "explore"],
  ["search", "explore"],
  ["web", "explore"],
  ["edit", "edit"],
  ["patch", "edit"],
  ["agent", "delegate"],
]);

export function phaseKindOf(tool: Pick<ToolInfo, "kind" | "category">): PhaseKind {
  return CATEGORY_PHASE.get(tool.category) ?? KIND_PHASE.get(tool.kind) ?? "other";
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type VerifyCategory = "test" | "lint" | "build";

export interface FlowPhase {
  /** `<session>@<agent|root>:t<turn ordinal>:p<k>`; k counts phases of this lane and turn from 1. */
  id: string;
  kind: PhaseKind;
  /** Ordinal of the lane's turn (count of `turn.started` so far); 0 before the first. */
  turn: number;
  /** First event of the phase. */
  start: string;
  /** null: the lane's newest phase, still open. Delegate markers are instants (end equals start). */
  end: string | null;
  /** Tool events folded in (Wait and Compact: 1). */
  count: number;
  /** Edit: sum of the `files_changed` the tracker reported; absent when it reported none. */
  files_changed?: number;
  /** Verify: attempts by result. */
  results?: { passed: number; failed: number; unknown: number };
  /** Verify: its check category. */
  category?: VerifyCategory;
  /** Verify: the Graph's check node (`S:<task_ref|_>:<check_key>`); absent when the tool sent no check_key. */
  check_id?: string;
  /** Verify: Edit -> failed Verify -> Edit -> Verify rounds that came before this phase in the turn. Absent: none. */
  loop_count?: number;
  /** Wait: what was asked. */
  input_kind?: "permission" | "question" | "other";
  /** Event ids in time order, at most MAX_PHASE_EVIDENCE. */
  evidence: string[];
}

export interface FlowTurn {
  turn: number;
  turn_id: string | null;
  start: string;
  /** null: still open. */
  end: string | null;
  /** null while open, and for a turn replaced by the next one without an end event. */
  outcome: "ended" | "failed" | "interrupted" | null;
}

export interface FlowLane {
  /** `<session>@<agent|root>` */
  id: string;
  /** null: the main agent. */
  agent_id: string | null;
  parent_agent_id: string | null;
  turns: FlowTurn[];
  /** In time order. */
  phases: FlowPhase[];
}

export interface FlowEdge {
  type: "next" | "delegates_to";
  from: string;
  /** `next`: a phase id. `delegates_to`: the child's lane id. */
  to: string;
}

export interface SessionFlow {
  session_id: string;
  /** The main agent's lane first, then subagents in the order they first appear. */
  lanes: FlowLane[];
  edges: FlowEdge[];
}

export interface FlowResult {
  version: typeof PHASES_VERSION;
  sessions: SessionFlow[];
}

// ---------------------------------------------------------------------------
// Fold
// ---------------------------------------------------------------------------

type AnyEvent = AgentActivityEvent;

interface Open {
  phase: FlowPhase;
  /** Timestamp of the phase's newest event: where a run ends when something else follows. */
  last: string;
  /** Runs merge on (kind, key): the check id for Verify, the input id for Wait, the compaction id for Compact. */
  key: string;
}

interface Loop {
  failed: boolean;
  edited: boolean;
  rounds: number;
}

interface LaneAcc {
  lane: FlowLane;
  turn: number;
  perTurn: Map<number, number>;
  cur: Open | null;
  /** Subagents started here whose own `agent` tool event has not been seen yet. */
  unclaimed: number;
  loops: Map<string, Loop>;
}

/** Spans that end when the world moves on, not at their last event. */
const SPAN_KINDS: ReadonlySet<PhaseKind> = new Set<PhaseKind>(["wait", "compact"]);
/** Events that do not answer an open permission or question. */
const KEEPS_WAIT: ReadonlySet<string> = new Set(["input.requested", "input.resolved", "compaction.started", "compaction.ended"]);

function flowSession(sid: string, events: readonly AnyEvent[]): SessionFlow {
  const lanes = new Map<string | null, LaneAcc>();
  const edges: FlowEdge[] = [];
  const pendingInputs = new Map<string, LaneAcc>();
  const delegated = new Set<string>();

  const laneFor = (agent: string | null, parent: string | null = null): LaneAcc => {
    let acc = lanes.get(agent);
    if (!acc) {
      acc = {
        lane: { id: `${sid}@${agent ?? "root"}`, agent_id: agent, parent_agent_id: parent, turns: [], phases: [] },
        turn: 0,
        perTurn: new Map(),
        cur: null,
        unclaimed: 0,
        loops: new Map(),
      };
      lanes.set(agent, acc);
    } else if (parent !== null && acc.lane.parent_agent_id === null) {
      acc.lane.parent_agent_id = parent;
    }
    return acc;
  };

  const closeCur = (acc: LaneAcc, ts: string): void => {
    if (!acc.cur) return;
    acc.cur.phase.end = SPAN_KINDS.has(acc.cur.phase.kind) ? ts : acc.cur.last;
    acc.cur = null;
  };

  const openPhase = (acc: LaneAcc, kind: PhaseKind, key: string, e: AnyEvent): FlowPhase => {
    closeCur(acc, e.timestamp);
    const k = (acc.perTurn.get(acc.turn) ?? 0) + 1;
    acc.perTurn.set(acc.turn, k);
    const phase: FlowPhase = { id: `${acc.lane.id}:t${acc.turn}:p${k}`, kind, turn: acc.turn, start: e.timestamp, end: null, count: 0, evidence: [] };
    acc.lane.phases.push(phase);
    acc.cur = { phase, last: e.timestamp, key };
    return phase;
  };

  const fold = (cur: Open, e: AnyEvent): void => {
    cur.phase.count += 1;
    cur.last = e.timestamp;
    if (cur.phase.evidence.length < MAX_PHASE_EVIDENCE) cur.phase.evidence.push(e.event_id);
  };

  /** A phase that is one instant: opened and closed at once, so it never blocks the run after it. */
  const marker = (acc: LaneAcc, kind: PhaseKind, e: AnyEvent): FlowPhase => {
    const phase = openPhase(acc, kind, "", e);
    fold(acc.cur!, e);
    phase.end = e.timestamp;
    acc.cur = null;
    return phase;
  };

  const noteVerify = (acc: LaneAcc, loopKey: string, failed: boolean): void => {
    const loop = acc.loops.get(loopKey) ?? { failed: false, edited: false, rounds: 0 };
    loop.failed = failed;
    loop.edited = false;
    acc.loops.set(loopKey, loop);
  };

  const onTool = (acc: LaneAcc, e: Extract<AnyEvent, { event: "tool.completed" | "tool.failed" }>): void => {
    const tool = e.tool;
    const kind = phaseKindOf(tool);
    if (kind === "delegate") {
      // The child lane comes from agent.started; its own `agent` tool event is the same delegation.
      if (acc.unclaimed > 0) acc.unclaimed -= 1;
      else marker(acc, "delegate", e);
      return;
    }
    const verifyCategory = kind === "verify" && (CHECK_CATEGORIES as readonly ToolCategory[]).includes(tool.category) ? (tool.category as VerifyCategory) : null;
    const checkId = verifyCategory && tool.check_key ? checkNodeId(sid, e.task_ref, tool.check_key) : null;
    const key = kind === "verify" ? (checkId ?? `category:${tool.category}`) : "";
    const loopKey = `${acc.turn}|${key}`;
    let cur = acc.cur;
    if (!cur || cur.phase.kind !== kind || cur.key !== key) {
      const loop = acc.loops.get(loopKey);
      const rounds = loop ? loop.rounds + (loop.failed && loop.edited ? 1 : 0) : 0;
      const phase = openPhase(acc, kind, key, e);
      if (kind === "verify") {
        phase.category = verifyCategory ?? "test";
        if (checkId) phase.check_id = checkId;
        phase.results = { passed: 0, failed: 0, unknown: 0 };
        if (rounds > 0) phase.loop_count = rounds;
        // The last known result carries over: this phase may hold only unreported ones (#2242).
        acc.loops.set(loopKey, { failed: loop?.failed ?? false, edited: false, rounds });
      }
      cur = acc.cur!;
    }
    fold(cur, e);
    if (kind === "verify") {
      const result = toolResult(e.event, tool);
      cur.phase.results![result] += 1;
      // An unreported result says nothing about the check, so the last known one stands (#2242).
      if (result !== "unknown") noteVerify(acc, loopKey, result === "failed");
    } else if (kind === "edit") {
      if (typeof tool.files_changed === "number") cur.phase.files_changed = (cur.phase.files_changed ?? 0) + tool.files_changed;
      for (const loop of acc.loops.values()) if (loop.failed) loop.edited = true;
    }
  };

  for (const e of events) {
    if (e.event === "tracker.heartbeat") continue;
    const acc = laneFor(e.agent_id, e.parent_agent_id);
    // Later activity from the same agent answers a request (some harnesses never send input.resolved).
    if (acc.cur?.phase.kind === "wait" && !KEEPS_WAIT.has(e.event)) closeCur(acc, e.timestamp);

    switch (e.event) {
      case "turn.started": {
        closeCur(acc, e.timestamp);
        const open = acc.lane.turns[acc.lane.turns.length - 1];
        if (open && open.end === null) open.end = e.timestamp;
        acc.turn += 1;
        acc.lane.turns.push({ turn: acc.turn, turn_id: e.turn_id, start: e.timestamp, end: null, outcome: null });
        break;
      }
      case "turn.ended":
      case "turn.failed":
      case "turn.interrupted": {
        closeCur(acc, e.timestamp);
        const open = acc.lane.turns[acc.lane.turns.length - 1];
        if (open && open.end === null) {
          open.end = e.timestamp;
          open.outcome = e.event === "turn.ended" ? "ended" : e.event === "turn.failed" ? "failed" : "interrupted";
        }
        break;
      }
      case "session.ended":
        for (const a of lanes.values()) closeCur(a, e.timestamp);
        break;
      case "agent.started": {
        const childId = e.agent_id ?? "unknown";
        const child = laneFor(childId, e.parent_agent_id);
        if (delegated.has(childId) || e.parent_agent_id === childId) break;
        delegated.add(childId);
        const parent = laneFor(e.parent_agent_id);
        const phase = marker(parent, "delegate", e);
        parent.unclaimed += 1;
        edges.push({ type: "delegates_to", from: phase.id, to: child.lane.id });
        break;
      }
      case "agent.ended":
        closeCur(laneFor(e.agent_id ?? "unknown", e.parent_agent_id), e.timestamp);
        break;
      case "input.requested": {
        const phase = openPhase(acc, "wait", e.input_id, e);
        phase.input_kind = e.input_kind;
        fold(acc.cur!, e);
        pendingInputs.set(e.input_id, acc);
        break;
      }
      case "input.resolved": {
        const owner = pendingInputs.get(e.input_id) ?? acc;
        pendingInputs.delete(e.input_id);
        if (owner.cur?.phase.kind === "wait" && owner.cur.key === e.input_id) {
          if (owner.cur.phase.evidence.length < MAX_PHASE_EVIDENCE) owner.cur.phase.evidence.push(e.event_id);
          closeCur(owner, e.timestamp);
        }
        break;
      }
      case "compaction.started": {
        openPhase(acc, "compact", e.compaction_id ?? "", e);
        fold(acc.cur!, e);
        break;
      }
      case "compaction.ended":
        if (acc.cur?.phase.kind === "compact") {
          if (acc.cur.phase.evidence.length < MAX_PHASE_EVIDENCE) acc.cur.phase.evidence.push(e.event_id);
          closeCur(acc, e.timestamp);
        }
        break;
      case "tool.completed":
      case "tool.failed":
        onTool(acc, e);
        break;
      default:
        break;
    }
  }

  const ordered = [...lanes.values()].sort((a, b) => (a.lane.agent_id === null ? -1 : 0) - (b.lane.agent_id === null ? -1 : 0));
  for (const { lane } of ordered) {
    for (let i = 1; i < lane.phases.length; i++) edges.push({ type: "next", from: lane.phases[i - 1].id, to: lane.phases[i].id });
  }
  edges.sort((a, b) => (a.type + a.from + a.to < b.type + b.from + b.to ? -1 : 1));
  return { session_id: sid, lanes: ordered.map((a) => a.lane), edges };
}

/** Fold events into phases per agent lane, one `SessionFlow` per session. */
export function phases(events: readonly AgentActivityEvent[]): FlowResult {
  const bySession = new Map<string, AnyEvent[]>();
  for (const e of normalizeEvents(events)) {
    const list = bySession.get(e.session_id) ?? [];
    list.push(e);
    bySession.set(e.session_id, list);
  }
  return { version: PHASES_VERSION, sessions: [...bySession.keys()].sort().map((sid) => flowSession(sid, bySession.get(sid)!)) };
}
