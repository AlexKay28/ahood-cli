// Verbatim copy of lib/agent-activity/project.ts from AlexKay28/ahood@e624a05f (decision D2, ahood#2135); only its relative imports gain their NodeNext ".js" extension.
/**
 * Pure, deterministic projection: events -> sessions, graph, totals.
 *
 * Same input set in any order, with any duplicates, gives the same output
 * (byte-identical when serialized). No clock is read: `now` defaults to the
 * newest event timestamp. Dependency-free; see README.md for the dictionary.
 */
import type {
  AgentActivityEvent,
  Cost,
  Harness,
  PlanSnapshot,
  PlanTask,
  TaskStatus,
  ToolCategory,
  Usage,
} from "./schema.js";

export const PLAN_UNAVAILABLE_LABEL = "Observed activity · plan unavailable";

export const DEFAULT_THRESHOLDS = Object.freeze({
  /** No non-heartbeat event for this long: "quiet". */
  quiet_after_s: 60,
  /** No event and no heartbeat for this long: "stale". */
  stale_after_s: 90,
  /** No event and no heartbeat for this long: "ended_inferred". */
  ended_inferred_after_s: 1800,
});

/** Failures of the same check_key, with no file change in the task between, that raise "likely_blocked". */
export const LIKELY_BLOCKED_FAILURES = 3;

export interface ProjectOptions {
  /** ISO timestamp used to evaluate states. Default: newest event timestamp. */
  now?: string;
  quiet_after_s?: number;
  stale_after_s?: number;
  ended_inferred_after_s?: number;
  /** By session id: when its tracker was last in touch, where that is not among the events (#2162). An earlier time than the events show changes nothing. */
  seen_at?: Readonly<Record<string, string>>;
  /**
   * By session id: from when on events of the session were refused, so what follows is not all there is (#2268). No alert
   * is raised from then on, and none is active: the change and the pass that clear it may be among what is missing.
   */
  full_since?: Readonly<Record<string, string>>;
}

export type SessionState =
  | "running"
  | "waiting_for_user"
  | "failed"
  | "quiet"
  | "stale"
  | "ended"
  | "ended_inferred";

export type NodeType = "session" | "agent" | "task" | "check" | "attempt";
export type EdgeType = "contains" | "delegated_to" | "retry_of" | "verifies";

export interface Alert {
  kind: "likely_blocked";
  reason: string;
  raised_by: string;
  cleared_by: string | null;
  active: boolean;
}

export interface GraphNode {
  node_id: string;
  type: NodeType;
  session_id: string;
  /** Built from structure only (task ref, category, state); never from free text. */
  label: string;
  state: string;
  attempts: number | null;
  evidence: string[];
  alerts: Alert[];
}

export interface GraphEdge {
  from: string;
  to: string;
  type: EdgeType;
}

export interface UsageTotals {
  requests: number;
  /** Normalized: includes cache when `input_includes_cache` was false. */
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  reasoning: number | null;
  /** Requests whose counter was null (unknown), per counter. */
  unknown_requests: Record<"input" | "output" | "cache_read" | "cache_write" | "reasoning", number>;
}

export interface CostTotals {
  /** null when no request carries a cost at all (never a guessed 0); a number once any request is known. */
  billed_usd: number | null;
  estimated_usd: number | null;
  /** billed + estimated of the known portion; null when every request's cost is unknown. */
  usd: number | null;
  /** Requests with neither billed nor estimated cost. */
  unknown_requests: number;
}

export interface UsageAndCost {
  usage: UsageTotals;
  cost: CostTotals;
}

export interface Totals extends UsageAndCost {
  /** Union of intervals; concurrent work counts once. */
  active_ms: number;
  /** Sum of root-turn and agent spans; concurrent work counts each time. */
  worker_ms: number;
}

export interface AgentSummary {
  agent_id: string;
  parent_agent_id: string | null;
  agent_type: string | null;
  state: "running" | "ended" | "failed" | "interrupted";
  started_at: string;
  ended_at: string | null;
  worker_ms: number;
  /** Requests attributed to this agent only. */
  own: UsageAndCost;
  /** Own plus all descendants, computed at read time. */
  rollup: UsageAndCost;
}

export interface Completion {
  plan_version: number;
  done: number;
  total: number;
  /** null when total is 0. */
  percent: number | null;
  counts: Record<"done" | "running" | "waiting" | "blocked" | "pending" | "failed", number>;
  /** Eligible leaves in the latest plan that were not in the first plan. */
  tasks_added: number;
  original_total: number;
}

export interface SessionSummary {
  session_id: string;
  project_id: string;
  harness: Harness;
  state: SessionState;
  /** Highest-priority reason the user should look, or null. */
  attention: "likely_blocked" | "waiting_for_user" | "failed" | null;
  started_at: string;
  ended_at: string | null;
  last_event_at: string;
  last_seen_at: string;
  model: string | null;
  connections: string[];
  compactions: number;
  event_count: number;
  tool_counts: { completed: number; failed: number };
  /**
   * Check attempts (test/lint/build/typecheck runs) by result, counted per
   * attempt, so a retry is another attempt: `failed` is failed attempts, not
   * checks whose latest attempt failed (#2167). Optional on read: summaries
   * stored before this field existed lack it until the session is next
   * projected (an upload); readers show "unknown", never 0.
   */
  check_counts?: { attempts: number; failed: number; unknown: number };
  plan_status: "available" | "unavailable";
  /** null = no plan data: show counts only, never a percentage. */
  completion: Completion | null;
  plan: { original: PlanSnapshot; current: PlanSnapshot } | null;
  alerts: (Alert & { node_id: string })[];
  agents: AgentSummary[];
  totals: Totals;
}

export interface Projection {
  schema_version: 1;
  sessions: SessionSummary[];
  graph: { nodes: GraphNode[]; edges: GraphEdge[] };
  totals: Totals & { sessions: number };
}

type AnyEvent = AgentActivityEvent;

const t = (e: AnyEvent): number => Date.parse(e.timestamp);

export function compareEvents(a: AnyEvent, b: AnyEvent): number {
  return (
    t(a) - t(b) ||
    a.seq - b.seq ||
    (a.connection_id < b.connection_id ? -1 : a.connection_id > b.connection_id ? 1 : 0) ||
    (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0) ||
    0
  );
}

/** Sort by (timestamp, seq, ...) and drop repeats of (connection_id, event_id). */
export function normalizeEvents(events: readonly AnyEvent[]): AnyEvent[] {
  const sorted = [...events].sort((a, b) => compareEvents(a, b) || cmpJson(a, b));
  const seen = new Set<string>();
  const out: AnyEvent[] = [];
  for (const e of sorted) {
    const key = `${e.connection_id}\u0000${e.event_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function cmpJson(a: AnyEvent, b: AnyEvent): number {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Intervals
// ---------------------------------------------------------------------------

export type Interval = [start: number, end: number];

/** The intervals in time order, joined where they touch or overlap: concurrent work becomes one stretch. */
export function joinIntervals(intervals: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const [s, e] of [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

const unionMs = (intervals: readonly Interval[]): number => sumSpans(joinIntervals(intervals.filter(([s, e]) => e > s)));

const sumSpans = (spans: Interval[]): number => spans.reduce((n, [s, e]) => n + Math.max(0, e - s), 0);

// ---------------------------------------------------------------------------
// Usage and cost
// ---------------------------------------------------------------------------

interface RequestEntry {
  request_id: string;
  agent_id: string | null;
  usage: Usage;
  cost: Cost;
}

/**
 * The one delivery of a request that counts, out of all of them in event order: the most specific attribution
 * (a child over a parent summary), then the earliest.
 */
export const winningDelivery = <T extends { agent_id: string | null }>(deliveries: readonly T[]): T => deliveries.find((d) => d.agent_id !== null) ?? deliveries[0];

const USAGE_FIELDS = ["input", "output", "cache_read", "cache_write", "reasoning"] as const;

/** Input as one comparable number: cache is added only when `input` excludes it. */
function normalizedInput(u: Usage): number | null {
  if (u.input === null) return null;
  if (u.input_includes_cache) return u.input;
  return u.input + (u.cache_read ?? 0) + (u.cache_write ?? 0);
}

const round9 = (n: number): number => Math.round(n * 1e9) / 1e9;

export function totalsOf(entries: readonly Pick<RequestEntry, "usage" | "cost">[]): UsageAndCost {
  const sums = { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 };
  const known = { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 };
  let billed = 0;
  let estimated = 0;
  let costUnknown = 0;
  for (const e of entries) {
    const values = {
      input: normalizedInput(e.usage),
      output: e.usage.output,
      cache_read: e.usage.cache_read,
      cache_write: e.usage.cache_write,
      reasoning: e.usage.reasoning,
    };
    for (const f of USAGE_FIELDS) {
      const v = values[f];
      if (v !== null) {
        sums[f] += v;
        known[f] += 1;
      }
    }
    if (e.cost.billed_usd !== null) billed += e.cost.billed_usd;
    else if (e.cost.estimated_usd !== null) estimated += e.cost.estimated_usd;
    else costUnknown += 1;
  }
  const n = entries.length;
  const costKnown = n - costUnknown > 0;
  const field = (f: (typeof USAGE_FIELDS)[number]): number | null => (known[f] > 0 ? sums[f] : null);
  return {
    usage: {
      requests: n,
      input: field("input"),
      output: field("output"),
      cache_read: field("cache_read"),
      cache_write: field("cache_write"),
      reasoning: field("reasoning"),
      unknown_requests: {
        input: n - known.input,
        output: n - known.output,
        cache_read: n - known.cache_read,
        cache_write: n - known.cache_write,
        reasoning: n - known.reasoning,
      },
    },
    cost: {
      billed_usd: costKnown ? round9(billed) : null,
      estimated_usd: costKnown ? round9(estimated) : null,
      usd: costKnown ? round9(billed + estimated) : null,
      unknown_requests: costUnknown,
    },
  };
}

// ---------------------------------------------------------------------------
// Per-session accumulation
// ---------------------------------------------------------------------------

interface AgentAcc {
  agent_id: string;
  parent: string | null;
  agent_type: string | null;
  firstTs: number;
  lastTs: number;
  started: number | null;
  ended: number | null;
  outcome: "completed" | "failed" | "interrupted" | "unknown" | null;
}

/** "unknown" = the harness reported no exit status for this attempt. */
export type AttemptResult = "passed" | "failed" | "unknown";

interface AttemptAcc {
  event_id: string;
  ts: number;
  result: AttemptResult;
}

interface CheckAcc {
  node_id: string;
  task_ref: string | null;
  category: ToolCategory;
  /** From the closed CHECK_LABELS vocabulary; null when none was sent. */
  label: string | null;
  attempts: AttemptAcc[];
  alerts: Alert[];
}

const RESULT_TEXT: Record<AttemptResult, string> = {
  passed: "passed",
  failed: "failed",
  unknown: "result not reported",
};

interface Tracker {
  check: CheckAcc;
  /** Failures in a row that no file change or pass can have come between, whatever the order of equal timestamps. */
  fails: number;
  changedSinceAlert: boolean;
}

/** What one timestamp holds for the alerts. Its events have no known order: `seq` numbers an upload, and a resend can number them differently. */
interface Moment {
  /** Event ids of the attempts, by check node. */
  failed: Map<string, string[]>;
  passed: Map<string, string[]>;
  /** Tasks with a file change. */
  changed: Set<string | null>;
}

/**
 * Moves the "likely blocked" alerts over one moment and empties it (#2263), the same for every order of its events. A
 * file change or a pass in it may have come last, so it ends the run: an alert is raised only on failures in a row that
 * no order breaks. It is cleared as soon as one order of the moment clears it. It is not a claim about every order of
 * the whole session: another order may have raised it earlier and so cleared it by a pass that does not clear this one.
 */
function settleMoment(moment: Moment, trackers: Map<string, Tracker>): void {
  if (moment.failed.size + moment.passed.size + moment.changed.size === 0) return;
  for (const [nodeId, tr] of trackers) {
    const failed = moment.failed.get(nodeId)?.sort() ?? [];
    const passed = moment.passed.get(nodeId)?.sort() ?? [];
    const changed = moment.changed.has(tr.check.task_ref);
    let active = tr.check.alerts.find((a) => a.active);
    if (active && passed.length > 0 && (tr.changedSinceAlert || changed)) {
      active.active = false;
      active.cleared_by = passed[0];
      active = undefined;
    }
    if (active && changed) tr.changedSinceAlert = true;
    tr.fails = changed || passed.length > 0 ? 0 : tr.fails + failed.length;
    if (failed.length === 0 || tr.fails < LIKELY_BLOCKED_FAILURES) continue;
    const reason = `${tr.fails} equal failures, no change between`;
    if (active) active.reason = reason;
    else {
      tr.check.alerts.push({ kind: "likely_blocked", reason, raised_by: failed[failed.length - 1], cleared_by: null, active: true });
      tr.changedSinceAlert = false;
    }
  }
  moment.failed.clear();
  moment.passed.clear();
  moment.changed.clear();
}

const addTo = (byNode: Map<string, string[]>, nodeId: string, eventId: string): void => {
  byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), eventId]);
};

/** The projection's form of a time: ISO UTC, without the milliseconds when there are none. */
export const isoSeconds = (at: number | string): string => new Date(at).toISOString().replace(/\.000Z$/, "Z");
const iso = isoSeconds;
export const CHECK_CATEGORIES: readonly ToolCategory[] = ["test", "lint", "build"];

/** Whether a finished tool event is an attempt of a check: a test, lint or build with a key to group it by. */
export const isCheckRun = <T extends { category: ToolCategory; check_key?: string | null }>(tool: T): tool is T & { check_key: string } =>
  CHECK_CATEGORIES.includes(tool.category) && Boolean(tool.check_key);

/** The check node of a tool event: one per session, task (`_` for none) and check_key. Also what Flow's Verify phases link to. */
export const checkNodeId = (sid: string, taskRef: string | null, checkKey: string): string => `${sid}:${taskRef ?? "_"}:${checkKey}`;

/**
 * The result of one finished tool event. A non-zero exit on a "completed" event is a failure (OpenCode
 * reports failing shell commands as success with an exit code). An explicit null exit code means the
 * harness could not report one (Codex shell hooks): "unknown", never a pass. A "failed" event with an
 * explicit null exit code and the class "tool_error" is unknown too: a command that a sandbox or permission
 * layer refused arrives that way, and it never ran (#2242). Another class (a timeout), or no exit_code at
 * all (older trackers), stays a failure.
 */
export function toolResult(
  event: "tool.completed" | "tool.failed",
  tool: { exit_code?: number | null; failure_class?: string | null },
): AttemptResult {
  const exit = tool.exit_code;
  if (event === "tool.failed") return exit === null && tool.failure_class === "tool_error" ? "unknown" : "failed";
  if (typeof exit === "number" && exit !== 0) return "failed";
  return exit === null ? "unknown" : "passed";
}
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

interface SessionProjection {
  summary: SessionSummary;
  nodes: GraphNode[];
  edges: GraphEdge[];
  intervals: Interval[];
  entries: RequestEntry[];
  worker_ms: number;
}

function projectSession(
  sid: string,
  events: AnyEvent[],
  now: number,
  th: Record<keyof typeof DEFAULT_THRESHOLDS, number>,
  seenAt: string | undefined,
  fullSince: string | undefined,
): SessionProjection {
  const first = events[0];
  let startedAt = t(first);
  let sawStart = false;
  let endedAt: number | null = null;
  let lastEvent = t(first);
  let lastSeen = seenAt === undefined ? t(first) : Math.max(t(first), Date.parse(seenAt));
  let model: string | null = null;
  let compactions = 0;
  let eventCount = 0;
  const connections = new Set<string>();
  const agents = new Map<string, AgentAcc>();
  const toolCounts = { completed: 0, failed: 0 };

  let openTurn: number | null = null;
  let lastTurn: "none" | "running" | "ended" | "failed" | "interrupted" = "none";
  const turnSpans: Interval[] = [];
  const toolSpans: Interval[] = [];
  const pendingInputs = new Map<string, string | null>();

  const requests = new Map<string, RequestEntry[]>();
  const checks = new Map<string, CheckAcc>();
  const trackers = new Map<string, Tracker>();
  const moment: Moment = { failed: new Map(), passed: new Map(), changed: new Set() };
  let momentTs = t(first);
  const fullFrom = fullSince === undefined ? Number.POSITIVE_INFINITY : Date.parse(fullSince);
  const seenAttempts = new Set<string>();
  const observedTasks = new Set<string>();
  const plans: PlanSnapshot[] = [];

  const agent = (id: string, ts: number, parent: string | null): AgentAcc => {
    let a = agents.get(id);
    if (!a) {
      a = { agent_id: id, parent, agent_type: null, firstTs: ts, lastTs: ts, started: null, ended: null, outcome: null };
      agents.set(id, a);
    }
    if (parent !== null && a.parent === null) a.parent = parent;
    if (ts < a.firstTs) a.firstTs = ts;
    if (ts > a.lastTs) a.lastTs = ts;
    return a;
  };

  for (const e of events) {
    const ts = t(e);
    eventCount += 1;
    connections.add(e.connection_id);
    if (ts > lastSeen) lastSeen = ts;
    if (ts !== momentTs) {
      settleMoment(moment, trackers);
      momentTs = ts;
    }
    if (e.event === "tracker.heartbeat") continue;
    lastEvent = ts;
    if (e.agent_id !== null) agent(e.agent_id, ts, e.parent_agent_id);
    // Any later activity from the same agent answers an unresolved request
    // (some harnesses never emit input.resolved).
    if (e.event !== "input.requested" && e.event !== "compaction.started" && e.event !== "compaction.ended") {
      for (const [inputId, owner] of [...pendingInputs]) {
        if (owner === e.agent_id) pendingInputs.delete(inputId);
      }
    }
    if (endedAt !== null && e.event !== "session.ended") endedAt = null;

    switch (e.event) {
      case "session.started":
        if (!sawStart) startedAt = ts;
        sawStart = true;
        if (e.model !== null) model = e.model;
        break;
      case "session.ended":
        endedAt = ts;
        break;
      case "turn.started":
        if (e.agent_id === null) {
          if (openTurn !== null) turnSpans.push([openTurn, ts]);
          openTurn = ts;
          lastTurn = "running";
        }
        break;
      case "turn.ended":
      case "turn.failed":
      case "turn.interrupted":
        if (e.agent_id === null) {
          if (openTurn !== null) turnSpans.push([openTurn, ts]);
          openTurn = null;
          lastTurn = e.event === "turn.ended" ? "ended" : e.event === "turn.failed" ? "failed" : "interrupted";
        }
        break;
      case "model.request.completed": {
        // The session's model is the main agent's; a subagent may use another one (ahood-cli#321).
        if (e.model !== null && e.agent_id === null) model = e.model;
        const list = requests.get(e.request_id) ?? [];
        list.push({ request_id: e.request_id, agent_id: e.agent_id, usage: e.usage, cost: e.cost });
        requests.set(e.request_id, list);
        break;
      }
      case "input.requested":
        pendingInputs.set(e.input_id, e.agent_id);
        break;
      case "input.resolved":
        pendingInputs.delete(e.input_id);
        break;
      case "agent.started": {
        const a = agent(e.agent_id ?? "unknown", ts, e.parent_agent_id);
        a.started = a.started === null ? ts : Math.min(a.started, ts);
        if (e.agent_type !== null) a.agent_type = e.agent_type;
        break;
      }
      case "agent.ended": {
        const a = agent(e.agent_id ?? "unknown", ts, e.parent_agent_id);
        a.ended = ts;
        a.outcome = e.outcome;
        break;
      }
      case "plan.updated":
        plans.push(e.plan);
        break;
      case "compaction.started":
        compactions += 1;
        break;
      case "tool.started":
        if (e.task_ref !== null) observedTasks.add(e.task_ref);
        break;
      case "tool.completed":
      case "tool.failed": {
        if (e.task_ref !== null) observedTasks.add(e.task_ref);
        const failed = e.event === "tool.failed";
        toolCounts[failed ? "failed" : "completed"] += 1;
        const tool = e.tool;
        if (typeof tool.duration_ms === "number" && tool.duration_ms > 0) toolSpans.push([ts - tool.duration_ms, ts]);
        if (!failed && tool.category === "file_change") {
          if (ts < fullFrom) moment.changed.add(e.task_ref);
          break;
        }
        if (!isCheckRun(tool)) break;
        const nodeId = checkNodeId(sid, e.task_ref, tool.check_key);
        let check = checks.get(nodeId);
        if (!check) {
          check = { node_id: nodeId, task_ref: e.task_ref, category: tool.category, label: null, attempts: [], alerts: [] };
          checks.set(nodeId, check);
          trackers.set(nodeId, { check, fails: 0, changedSinceAlert: false });
        }
        if (seenAttempts.has(e.event_id)) break;
        seenAttempts.add(e.event_id);
        const result = toolResult(e.event, tool);
        check.attempts.push({ event_id: e.event_id, ts, result });
        if (check.label === null && tool.check_label) check.label = tool.check_label;
        if (result !== "unknown" && ts < fullFrom) addTo(moment[result], nodeId, e.event_id);
        break;
      }
      default:
        break;
    }
  }

  settleMoment(moment, trackers);
  if (fullSince !== undefined) for (const { alerts } of checks.values()) for (const a of alerts) a.active = false;

  // --- time -------------------------------------------------------------
  if (openTurn !== null) turnSpans.push([openTurn, lastEvent]);
  const agentSpans = new Map<string, Interval>();
  for (const a of agents.values()) {
    agentSpans.set(a.agent_id, [a.started ?? a.firstTs, a.ended ?? a.lastTs]);
  }
  const allSpans: Interval[] = [...turnSpans, ...agentSpans.values(), ...toolSpans];
  const workerMs = sumSpans(turnSpans) + sumSpans([...agentSpans.values()]);

  // --- usage: one entry per unique request ------------------------------
  const entries: RequestEntry[] = [];
  for (const id of [...requests.keys()].sort()) {
    entries.push(winningDelivery(requests.get(id)!));
  }

  // --- plan / completion ------------------------------------------------
  const original = plans[0] ?? null;
  const current = plans.length > 0 ? plans[plans.length - 1] : null;
  const completion = current && original ? completionOf(original, current) : null;

  // --- graph --------------------------------------------------------------
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const edge = (from: string, to: string, type: EdgeType) => edges.push({ from, to, type });
  const sessionNode = sid;
  const taskNode = (ref: string) => `${sid}:${ref}`;
  const agentNode = (id: string) => `${sid}@${id}`;

  // state is needed on the session node, so derive it first
  const idle = now - lastSeen;
  const quietFor = now - lastEvent;
  const activeAlerts: (Alert & { node_id: string })[] = [];
  const checkCounts = { attempts: 0, failed: 0, unknown: 0 };
  for (const c of checks.values()) {
    for (const a of c.attempts) {
      checkCounts.attempts += 1;
      if (a.result === "failed") checkCounts.failed += 1;
      else if (a.result === "unknown") checkCounts.unknown += 1;
    }
  }
  for (const c of [...checks.values()].sort((a, b) => (a.node_id < b.node_id ? -1 : 1))) {
    for (const a of c.alerts) if (a.active) activeAlerts.push({ ...a, node_id: c.node_id });
  }
  let state: SessionState;
  if (endedAt !== null) state = "ended";
  else if (idle >= th.ended_inferred_after_s * 1000) state = "ended_inferred";
  else if (idle >= th.stale_after_s * 1000) state = "stale";
  else if (pendingInputs.size > 0) state = "waiting_for_user";
  else if (lastTurn === "failed") state = "failed";
  else if (quietFor >= th.quiet_after_s * 1000) state = "quiet";
  else state = "running";
  const attention: SessionSummary["attention"] =
    state === "ended" || state === "ended_inferred"
      ? null
      : activeAlerts.length > 0
        ? "likely_blocked"
        : state === "waiting_for_user"
          ? "waiting_for_user"
          : state === "failed"
            ? "failed"
            : null;

  nodes.push({
    node_id: sessionNode,
    type: "session",
    session_id: sid,
    label: "Session",
    state,
    attempts: null,
    evidence: [],
    alerts: [],
  });

  // An agent whose end was not seen does not outlive its session.
  const over = state === "ended" || state === "ended_inferred";
  const agentSummaries: AgentSummary[] = [];
  const agentIds = [...agents.keys()].sort();
  const childrenOf = (id: string | null): string[] => agentIds.filter((x) => (agents.get(x)!.parent ?? null) === id);
  const descendants = (id: string): string[] => childrenOf(id).flatMap((c) => [c, ...descendants(c)]);
  for (const id of agentIds) {
    const a = agents.get(id)!;
    const span = agentSpans.get(id)!;
    const aState: AgentSummary["state"] =
      a.ended === null ? (over ? "ended" : "running") : a.outcome === "failed" ? "failed" : a.outcome === "interrupted" ? "interrupted" : "ended";
    const family = new Set([id, ...descendants(id)]);
    agentSummaries.push({
      agent_id: id,
      parent_agent_id: a.parent,
      agent_type: a.agent_type,
      state: aState,
      started_at: iso(span[0]),
      ended_at: a.ended === null ? null : iso(a.ended),
      worker_ms: Math.max(0, span[1] - span[0]),
      own: totalsOf(entries.filter((x) => x.agent_id === id)),
      rollup: totalsOf(entries.filter((x) => x.agent_id !== null && family.has(x.agent_id))),
    });
    nodes.push({
      node_id: agentNode(id),
      type: "agent",
      session_id: sid,
      label: a.agent_type ? `Agent ${a.agent_type}` : "Agent",
      state: aState,
      attempts: null,
      evidence: [],
      alerts: [],
    });
    const parentKnown = a.parent !== null && agents.has(a.parent);
    edge(parentKnown ? agentNode(a.parent!) : sessionNode, agentNode(id), "delegated_to");
  }

  // tasks: union of every ref ever planned plus refs seen on tool events
  const currentByRef = new Map<string, PlanTask>((current?.tasks ?? []).map((x) => [x.task_ref, x]));
  const taskRefs = new Set<string>(observedTasks);
  for (const p of plans) for (const x of p.tasks) taskRefs.add(x.task_ref);
  for (const ref of [...taskRefs].sort()) {
    const planned = currentByRef.get(ref);
    const wasPlanned = plans.some((p) => p.tasks.some((x) => x.task_ref === ref));
    nodes.push({
      node_id: taskNode(ref),
      type: "task",
      session_id: sid,
      label: `Task ${ref}`,
      state: planned ? planned.status : wasPlanned ? "superseded" : "observed",
      attempts: null,
      evidence: [],
      alerts: [],
    });
    const parentRef = planned?.parent_ref ?? null;
    edge(parentRef !== null && taskRefs.has(parentRef) ? taskNode(parentRef) : sessionNode, taskNode(ref), "contains");
  }

  for (const c of [...checks.values()].sort((a, b) => (a.node_id < b.node_id ? -1 : 1))) {
    const last = c.attempts[c.attempts.length - 1];
    const owner = c.task_ref === null ? sessionNode : taskNode(c.task_ref);
    const where = c.task_ref === null ? "Session" : `Task ${c.task_ref}`;
    nodes.push({
      node_id: c.node_id,
      type: "check",
      session_id: sid,
      label: `${where} · ${c.label ?? cap(c.category)} ${RESULT_TEXT[last.result]}`,
      state: last.result,
      attempts: c.attempts.length,
      evidence: c.attempts.map((x) => x.event_id),
      alerts: c.alerts,
    });
    edge(owner, c.node_id, "contains");
    if (c.task_ref !== null) edge(c.node_id, taskNode(c.task_ref), "verifies");
    let prev: string | null = null;
    c.attempts.forEach((x, i) => {
      const id = `${c.node_id}#${x.event_id}`;
      nodes.push({
        node_id: id,
        type: "attempt",
        session_id: sid,
        label: `Attempt ${i + 1} · ${RESULT_TEXT[x.result]}`,
        state: x.result,
        attempts: null,
        evidence: [x.event_id],
        alerts: [],
      });
      edge(c.node_id, id, "contains");
      if (prev !== null) edge(id, prev, "retry_of");
      prev = id;
    });
  }

  const totals: Totals = {
    active_ms: unionMs(allSpans),
    worker_ms: workerMs,
    ...totalsOf(entries),
  };

  const summary: SessionSummary = {
    session_id: sid,
    project_id: first.project_id,
    harness: first.harness,
    state,
    attention,
    started_at: iso(startedAt),
    ended_at: endedAt === null ? null : iso(endedAt),
    last_event_at: iso(lastEvent),
    last_seen_at: iso(lastSeen),
    model,
    connections: [...connections].sort(),
    compactions,
    event_count: eventCount,
    tool_counts: toolCounts,
    check_counts: checkCounts,
    plan_status: current ? "available" : "unavailable",
    completion,
    plan: current && original ? { original, current } : null,
    alerts: activeAlerts,
    agents: agentSummaries,
    totals,
  };
  return { summary, nodes, edges, intervals: allSpans, entries, worker_ms: workerMs };
}

// ---------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------

/** Current leaf tasks that are required and not canceled or superseded. */
function eligibleLeaves(plan: PlanSnapshot): PlanTask[] {
  const parents = new Set(plan.tasks.map((x) => x.parent_ref).filter((x): x is string => x !== null));
  return plan.tasks.filter(
    (x) => !parents.has(x.task_ref) && x.required && x.status !== "canceled" && x.status !== "superseded",
  );
}

function completionOf(original: PlanSnapshot, current: PlanSnapshot): Completion {
  const leaves = eligibleLeaves(current);
  const counts = { done: 0, running: 0, waiting: 0, blocked: 0, pending: 0, failed: 0 };
  // Each task_ref counts once even if a snapshot repeats it.
  const byRef = new Map<string, TaskStatus>();
  for (const x of leaves) byRef.set(x.task_ref, x.status);
  for (const status of byRef.values()) {
    if (status in counts) counts[status as keyof typeof counts] += 1;
  }
  const total = byRef.size;
  const firstRefs = new Set(original.tasks.map((x) => x.task_ref));
  let added = 0;
  for (const ref of byRef.keys()) if (!firstRefs.has(ref)) added += 1;
  return {
    plan_version: current.version,
    done: counts.done,
    total,
    percent: total > 0 ? Math.round((100 * counts.done) / total) : null,
    counts,
    tasks_added: added,
    original_total: new Set(eligibleLeaves(original).map((x) => x.task_ref)).size,
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const byId = <T extends { node_id: string }>(a: T, b: T): number => (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0);

export function project(events: readonly AgentActivityEvent[], options: ProjectOptions = {}): Projection {
  const sorted = normalizeEvents(events);
  const th = {
    quiet_after_s: options.quiet_after_s ?? DEFAULT_THRESHOLDS.quiet_after_s,
    stale_after_s: options.stale_after_s ?? DEFAULT_THRESHOLDS.stale_after_s,
    ended_inferred_after_s: options.ended_inferred_after_s ?? DEFAULT_THRESHOLDS.ended_inferred_after_s,
  };
  const now = options.now !== undefined ? Date.parse(options.now) : sorted.length ? t(sorted[sorted.length - 1]) : 0;

  const bySession = new Map<string, AnyEvent[]>();
  for (const e of sorted) {
    const list = bySession.get(e.session_id) ?? [];
    list.push(e);
    bySession.set(e.session_id, list);
  }

  const parts = [...bySession.keys()].sort().map((sid) => projectSession(sid, bySession.get(sid)!, now, th, options.seen_at?.[sid], options.full_since?.[sid]));
  const nodes = parts.flatMap((p) => p.nodes).sort(byId);
  const seenEdges = new Set<string>();
  const edges = parts
    .flatMap((p) => p.edges)
    .filter((x) => {
      const k = `${x.type}\u0000${x.from}\u0000${x.to}`;
      if (seenEdges.has(k)) return false;
      seenEdges.add(k);
      return true;
    })
    .sort((a, b) => (a.type + a.from + a.to < b.type + b.from + b.to ? -1 : 1));

  return {
    schema_version: 1,
    sessions: parts.map((p) => p.summary),
    graph: { nodes, edges },
    totals: {
      sessions: parts.length,
      active_ms: unionMs(parts.flatMap((p) => p.intervals)),
      worker_ms: parts.reduce((n, p) => n + p.worker_ms, 0),
      ...totalsOf(parts.flatMap((p) => p.entries)),
    },
  };
}
