// Verbatim copy of lib/agent-activity/project.ts from AlexKay28/ahood@f6f0594e (decision D2, ahood#2135); only its relative imports gain their NodeNext ".js" extension.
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

/** What counts of one request: the winning delivery. */
export interface RequestEntry {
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

/**
 * The most one event counts for: tokens of one counter, dollars, or milliseconds of a tool run. Nothing real comes near
 * it. It keeps every sum of a session a whole number that a float and a bigint column hold, whatever an upload claims.
 */
const MAX_PER_EVENT = 1e10;

/** Dollars as two whole numbers, so that adding is exact and gives the same in every order (#2269); a sum of floats does not. */
export interface ExactUsd {
  dollars: number;
  /** In units of 1e-15 dollar, less than one dollar. */
  rest: number;
}

const REST_PER_DOLLAR = 1e15;
const REST_PER_BILLIONTH = 1e6;
const BILLIONTHS = 1e9;

const exactUsd = (usd: number): ExactUsd => {
  const known = Math.min(usd, MAX_PER_EVENT);
  const dollars = Math.floor(known);
  return carry({ dollars, rest: Math.round((known - dollars) * REST_PER_DOLLAR) });
};
const addUsd = (a: ExactUsd, b: ExactUsd): ExactUsd => carry({ dollars: a.dollars + b.dollars, rest: a.rest + b.rest });
const carry = ({ dollars, rest }: ExactUsd): ExactUsd => (rest < REST_PER_DOLLAR ? { dollars, rest } : { dollars: dollars + 1, rest: rest - REST_PER_DOLLAR });
/** Rounded to a billionth of a dollar, half up. */
const usdOf = ({ dollars, rest }: ExactUsd): number => (dollars * BILLIONTHS + Math.round(rest / REST_PER_BILLIONTH)) / BILLIONTHS;

/** What requests add up to: whole numbers only, so the order of adding never shows. */
export interface RequestSums {
  requests: number;
  tokens: Record<(typeof USAGE_FIELDS)[number], number>;
  /** Requests whose counter was null (unknown), per counter. */
  unknown_tokens: Record<(typeof USAGE_FIELDS)[number], number>;
  billed: ExactUsd;
  estimated: ExactUsd;
  /** Requests with neither billed nor estimated cost. */
  unknown_cost: number;
}

export const noRequests = (): RequestSums => ({
  requests: 0,
  tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
  unknown_tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
  billed: { dollars: 0, rest: 0 },
  estimated: { dollars: 0, rest: 0 },
  unknown_cost: 0,
});

/** Adds one request to `sums`. */
export function addRequest(sums: RequestSums, { usage, cost }: Pick<RequestEntry, "usage" | "cost">): void {
  sums.requests += 1;
  for (const f of USAGE_FIELDS) {
    const tokens = f === "input" ? normalizedInput(usage) : usage[f];
    if (tokens === null) sums.unknown_tokens[f] += 1;
    else sums.tokens[f] += Math.min(tokens, MAX_PER_EVENT);
  }
  if (cost.billed_usd !== null) sums.billed = addUsd(sums.billed, exactUsd(cost.billed_usd));
  else if (cost.estimated_usd !== null) sums.estimated = addUsd(sums.estimated, exactUsd(cost.estimated_usd));
  else sums.unknown_cost += 1;
}

/** Adds the requests of `more` to `sums`. */
export function addSums(sums: RequestSums, more: RequestSums): RequestSums {
  sums.requests += more.requests;
  for (const f of USAGE_FIELDS) {
    sums.tokens[f] += more.tokens[f];
    sums.unknown_tokens[f] += more.unknown_tokens[f];
  }
  sums.billed = addUsd(sums.billed, more.billed);
  sums.estimated = addUsd(sums.estimated, more.estimated);
  sums.unknown_cost += more.unknown_cost;
  return sums;
}

const sumAll = (parts: Iterable<RequestSums>): RequestSums => [...parts].reduce(addSums, noRequests());

/** The totals of these sums, as a summary shows them. */
export function totalsOfSums(sums: RequestSums): UsageAndCost {
  const { requests, tokens, unknown_tokens, billed, estimated, unknown_cost } = sums;
  const known = (f: (typeof USAGE_FIELDS)[number]): number | null => (requests > unknown_tokens[f] ? tokens[f] : null);
  const costKnown = requests > unknown_cost;
  return {
    usage: {
      requests,
      input: known("input"),
      output: known("output"),
      cache_read: known("cache_read"),
      cache_write: known("cache_write"),
      reasoning: known("reasoning"),
      unknown_requests: { ...unknown_tokens },
    },
    cost: {
      billed_usd: costKnown ? usdOf(billed) : null,
      estimated_usd: costKnown ? usdOf(estimated) : null,
      usd: costKnown ? usdOf(addUsd(billed, estimated)) : null,
      unknown_requests: unknown_cost,
    },
  };
}

// ---------------------------------------------------------------------------
// The fold of one session: start, one step per event, finish
// ---------------------------------------------------------------------------

export interface AgentAcc {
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

export interface CheckAcc {
  node_id: string;
  task_ref: string | null;
  category: ToolCategory;
  /** From the closed CHECK_LABELS vocabulary; null when none was sent. */
  label: string | null;
  /** In event order. */
  attempts: [event_id: string, result: AttemptResult][];
  alerts: Alert[];
  /** Failures in a row that no file change or pass can have come between, whatever the order of equal timestamps. */
  fails: number;
  changed_since_alert: boolean;
  /** The last moment these two were brought up to date. */
  settled_at: number;
}

const RESULT_TEXT: Record<AttemptResult, string> = {
  passed: "passed",
  failed: "failed",
  unknown: "result not reported",
};

/** What one timestamp holds for the alerts. Its events have no known order: `seq` numbers an upload, and a resend can number them differently. */
interface Moment {
  at: number;
  /** Event ids of the attempts, by check node. */
  failed: Map<string, string[]>;
  passed: Map<string, string[]>;
  /** Tasks with a file change. */
  changed: Set<string | null>;
}

export const momentAt = (at: number): Moment => ({ at, failed: new Map(), passed: new Map(), changed: new Set() });

/**
 * Moves the "likely blocked" alerts of `checks` over one moment (#2263), the same for every order of its events. A
 * file change or a pass in it may have come last, so it ends the run: an alert is raised only on failures in a row that
 * no order breaks. It is cleared as soon as one order of the moment clears it. It is not a claim about every order of
 * the whole session: another order may have raised it earlier and so cleared it by a pass that does not clear this one.
 */
function settleMoment(moment: Moment, checks: ReadonlyMap<string, CheckAcc>, changes: ReadonlyMap<string | null, number>): void {
  for (const nodeId of new Set([...moment.failed.keys(), ...moment.passed.keys()])) {
    const check = checks.get(nodeId)!;
    const failed = [...(moment.failed.get(nodeId) ?? [])].sort();
    const passed = [...(moment.passed.get(nodeId) ?? [])].sort();
    // Only the checks of the moment are visited (#2275), so a change since the last visit is taken in here.
    const newest = check.alerts.at(-1);
    const active = newest?.active ? newest : undefined;
    if ((changes.get(check.task_ref) ?? -Infinity) > check.settled_at) {
      check.fails = 0;
      if (active) check.changed_since_alert = true;
    }
    settleCheck(check, active, failed, passed, moment.changed.has(check.task_ref));
    check.settled_at = moment.at;
  }
}

function settleCheck(check: CheckAcc, alert: Alert | undefined, failed: string[], passed: string[], changed: boolean): void {
  let active = alert;
  if (active && passed.length > 0 && (check.changed_since_alert || changed)) {
    active.active = false;
    active.cleared_by = passed[0];
    active = undefined;
  }
  if (active && changed) check.changed_since_alert = true;
  check.fails = changed || passed.length > 0 ? 0 : check.fails + failed.length;
  if (failed.length === 0 || check.fails < LIKELY_BLOCKED_FAILURES) return;
  const reason = `${check.fails} equal failures, no change between`;
  if (active) active.reason = reason;
  else {
    check.alerts.push({ kind: "likely_blocked", reason, raised_by: failed[failed.length - 1], cleared_by: null, active: true });
    check.changed_since_alert = false;
  }
}

const addTo = (byNode: Map<string, string[]>, nodeId: string, eventId: string): void => {
  const ids = byNode.get(nodeId);
  if (ids) ids.push(eventId);
  else byNode.set(nodeId, [eventId]);
};

/** The requests for input without an answer, by their id and by the agent that waits: most events ask for the latter. */
export interface Waits {
  agent_of: Map<string, string | null>;
  ids_of: Map<string | null, Set<string>>;
}
export const noWaits = (): Waits => ({ agent_of: new Map(), ids_of: new Map() });
export function endWait(waits: Waits, id: string): void {
  const agent = waits.agent_of.get(id);
  if (agent === undefined) return;
  waits.agent_of.delete(id);
  waits.ids_of.get(agent)?.delete(id);
}
export function addWait(waits: Waits, id: string, agent: string | null): void {
  endWait(waits, id);
  waits.agent_of.set(id, agent);
  const ids = waits.ids_of.get(agent);
  if (ids) ids.add(id);
  else waits.ids_of.set(agent, new Set([id]));
}
export function endWaitsOf(waits: Waits, agent: string | null): void {
  for (const id of waits.ids_of.get(agent) ?? []) waits.agent_of.delete(id);
  waits.ids_of.delete(agent);
}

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

/**
 * What the events of one session say so far. `startSession` begins it, `foldEvent` moves it by one event, and
 * `finishSession` reads it without changing it, so a fold can go on afterwards. Times are milliseconds.
 */
export interface SessionFold {
  session_id: string;
  project_id: string;
  harness: Harness;
  /** From when on events were refused (`ProjectOptions.full_since`). */
  full_since: string | null;
  started_at: number;
  saw_start: boolean;
  ended_at: number | null;
  last_event: number;
  /** The newest event, heartbeats included. */
  last_seen: number;
  model: string | null;
  compactions: number;
  event_count: number;
  tool_counts: { completed: number; failed: number };
  connections: Set<string>;
  agents: Map<string, AgentAcc>;
  /** The main agent's running turn. */
  open_turn: number | null;
  last_turn: "none" | "running" | "ended" | "failed" | "interrupted";
  /** The time of the main agent's finished turns. */
  turns_ms: number;
  /** Its finished turns and all tool runs, in time order, joined where they touch or overlap. */
  busy: Interval[];
  waiting: Waits;
  /** The winning delivery of each model request. */
  requests: Map<string, RequestEntry>;
  /** By agent: requests that are known only as sums, because this fold continues an earlier one. */
  earlier_requests: Map<string | null, RequestSums>;
  /** By check node. */
  checks: Map<string, CheckAcc>;
  /** The event ids of all attempts. */
  attempts: Set<string>;
  /** The newest timestamp so far: its alerts are settled when a later event comes, or in a copy by `finishSession`. */
  moment: Moment;
  /** When files last changed, by task: up to the moment before that one. */
  changes: Map<string | null, number>;
  observed_tasks: Set<string>;
  /** Every task of every plan. */
  planned_tasks: Set<string>;
  first_plan: PlanSnapshot | null;
  last_plan: PlanSnapshot | null;
}

/** A session before its first event, which is not folded yet. */
export function startSession(first: AnyEvent, fullSince: string | null = null): SessionFold {
  const at = t(first);
  return {
    session_id: first.session_id,
    project_id: first.project_id,
    harness: first.harness,
    full_since: fullSince,
    started_at: at,
    saw_start: false,
    ended_at: null,
    last_event: at,
    last_seen: at,
    model: null,
    compactions: 0,
    event_count: 0,
    tool_counts: { completed: 0, failed: 0 },
    connections: new Set(),
    agents: new Map(),
    open_turn: null,
    last_turn: "none",
    turns_ms: 0,
    busy: [],
    waiting: noWaits(),
    requests: new Map(),
    earlier_requests: new Map(),
    checks: new Map(),
    attempts: new Set(),
    moment: momentAt(at),
    changes: new Map(),
    observed_tasks: new Set(),
    planned_tasks: new Set(),
    first_plan: null,
    last_plan: null,
  };
}

/** The agent of an event, added when it is new. */
function touchAgent(agents: Map<string, AgentAcc>, id: string, ts: number, parent: string | null): AgentAcc {
  let a = agents.get(id);
  if (!a) {
    a = { agent_id: id, parent, agent_type: null, firstTs: ts, lastTs: ts, started: null, ended: null, outcome: null };
    agents.set(id, a);
  }
  if (parent !== null && a.parent === null) a.parent = parent;
  if (ts < a.firstTs) a.firstTs = ts;
  if (ts > a.lastTs) a.lastTs = ts;
  return a;
}

/** Adds an interval that ends no earlier than any in `busy`, so it can only join the last ones. */
function addBusy(busy: Interval[], start: number, end: number): void {
  if (end <= start) return;
  let from = start;
  while (busy.length > 0 && busy[busy.length - 1][1] >= from) from = Math.min(from, busy.pop()![0]);
  busy.push([from, end]);
}

function closeTurn(fold: SessionFold, ts: number): void {
  if (fold.open_turn === null) return;
  fold.turns_ms += ts - fold.open_turn;
  addBusy(fold.busy, fold.open_turn, ts);
  fold.open_turn = null;
}

function foldTool(fold: SessionFold, e: Extract<AnyEvent, { event: "tool.completed" | "tool.failed" }>, ts: number): void {
  const { tool, task_ref } = e;
  if (task_ref !== null) fold.observed_tasks.add(task_ref);
  const failed = e.event === "tool.failed";
  fold.tool_counts[failed ? "failed" : "completed"] += 1;
  if (typeof tool.duration_ms === "number" && tool.duration_ms > 0) addBusy(fold.busy, ts - Math.min(tool.duration_ms, MAX_PER_EVENT), ts);
  const refusing = fold.full_since !== null && ts >= Date.parse(fold.full_since);
  if (!failed && tool.category === "file_change") {
    if (!refusing) fold.moment.changed.add(task_ref);
    return;
  }
  if (!isCheckRun(tool)) return;
  // Two connections can use one event id. The first run counts, and the other leaves no check without a run (#2275).
  if (fold.attempts.has(e.event_id)) return;
  fold.attempts.add(e.event_id);
  const nodeId = checkNodeId(fold.session_id, task_ref, tool.check_key);
  let check = fold.checks.get(nodeId);
  if (!check) {
    check = { node_id: nodeId, task_ref, category: tool.category, label: null, attempts: [], alerts: [], fails: 0, changed_since_alert: false, settled_at: ts };
    fold.checks.set(nodeId, check);
  }
  const result = toolResult(e.event, tool);
  check.attempts.push([e.event_id, result]);
  if (check.label === null && tool.check_label) check.label = tool.check_label;
  if (result !== "unknown" && !refusing) addTo(fold.moment[result], nodeId, e.event_id);
}

/** Moves the fold by one event of its session. The events come in the order of `normalizeEvents`, each once. */
export function foldEvent(fold: SessionFold, e: AnyEvent): void {
  const ts = t(e);
  fold.event_count += 1;
  fold.connections.add(e.connection_id);
  if (ts > fold.last_seen) fold.last_seen = ts;
  if (ts !== fold.moment.at) {
    settleMoment(fold.moment, fold.checks, fold.changes);
    for (const task of fold.moment.changed) fold.changes.set(task, fold.moment.at);
    fold.moment = momentAt(ts);
  }
  if (e.event === "tracker.heartbeat") return;
  fold.last_event = ts;
  if (e.agent_id !== null) touchAgent(fold.agents, e.agent_id, ts, e.parent_agent_id);
  // Any later activity from the same agent answers an unresolved request
  // (some harnesses never emit input.resolved).
  if (e.event !== "input.requested" && e.event !== "compaction.started" && e.event !== "compaction.ended") {
    endWaitsOf(fold.waiting, e.agent_id);
  }
  fold.ended_at = e.event === "session.ended" ? ts : null;

  switch (e.event) {
    case "session.started":
      if (!fold.saw_start) fold.started_at = ts;
      fold.saw_start = true;
      if (e.model !== null) fold.model = e.model;
      break;
    case "turn.started":
      if (e.agent_id === null) {
        closeTurn(fold, ts);
        fold.open_turn = ts;
        fold.last_turn = "running";
      }
      break;
    case "turn.ended":
    case "turn.failed":
    case "turn.interrupted":
      if (e.agent_id === null) {
        closeTurn(fold, ts);
        fold.last_turn = e.event === "turn.ended" ? "ended" : e.event === "turn.failed" ? "failed" : "interrupted";
      }
      break;
    case "model.request.completed": {
      // The session's model is the main agent's; a subagent may use another one (ahood-cli#321).
      if (e.model !== null && e.agent_id === null) fold.model = e.model;
      const held = fold.requests.get(e.request_id);
      const delivery: RequestEntry = { agent_id: e.agent_id, usage: e.usage, cost: e.cost };
      fold.requests.set(e.request_id, held ? winningDelivery([held, delivery]) : delivery);
      break;
    }
    case "input.requested":
      addWait(fold.waiting, e.input_id, e.agent_id);
      break;
    case "input.resolved":
      endWait(fold.waiting, e.input_id);
      break;
    case "agent.started": {
      const a = touchAgent(fold.agents, e.agent_id ?? "unknown", ts, e.parent_agent_id);
      a.started = a.started === null ? ts : Math.min(a.started, ts);
      if (e.agent_type !== null) a.agent_type = e.agent_type;
      break;
    }
    case "agent.ended": {
      const a = touchAgent(fold.agents, e.agent_id ?? "unknown", ts, e.parent_agent_id);
      a.ended = ts;
      a.outcome = e.outcome;
      break;
    }
    case "plan.updated":
      fold.first_plan ??= e.plan;
      fold.last_plan = e.plan;
      for (const x of e.plan.tasks) fold.planned_tasks.add(x.task_ref);
      break;
    case "compaction.started":
      fold.compactions += 1;
      break;
    case "tool.started":
      if (e.task_ref !== null) fold.observed_tasks.add(e.task_ref);
      break;
    case "tool.completed":
    case "tool.failed":
      foldTool(fold, e, ts);
      break;
    default:
      break;
  }
}

/** The fold over all events of one session, in the order of `normalizeEvents`. */
export function foldSession(events: readonly AnyEvent[], fullSince: string | null = null): SessionFold {
  const fold = startSession(events[0], fullSince);
  for (const e of events) foldEvent(fold, e);
  return fold;
}

/** The checks with the newest moment settled, as a copy. */
export function settledChecks(fold: SessionFold): Map<string, CheckAcc> {
  const checks = new Map([...fold.checks].map(([id, c]) => [id, { ...c, alerts: c.alerts.map((a) => ({ ...a })) }]));
  settleMoment(fold.moment, checks, fold.changes);
  return checks;
}

/** The session's requests added up by agent; null is the main one. */
export function requestSums(fold: SessionFold): Map<string | null, RequestSums> {
  const byAgent = new Map<string | null, RequestSums>();
  for (const [id, sums] of fold.earlier_requests) byAgent.set(id, addSums(noRequests(), sums));
  for (const entry of fold.requests.values()) {
    let sums = byAgent.get(entry.agent_id);
    if (!sums) byAgent.set(entry.agent_id, (sums = noRequests()));
    addRequest(sums, entry);
  }
  return byAgent;
}

/**
 * The parent of each agent. Uploads can make an agent its own ancestor (#2275): such a circle is cut at its first agent
 * by id, which then has no parent.
 */
function parentsOf(agents: ReadonlyMap<string, AgentAcc>): Map<string, string | null> {
  const parents = new Map([...agents].map(([id, a]): [string, string | null] => [id, a.parent]));
  const checked = new Set<string>();
  for (const id of parents.keys()) {
    const line = new Set<string>();
    let at: string | null = id;
    while (at !== null && parents.has(at) && !checked.has(at) && !line.has(at)) {
      line.add(at);
      at = parents.get(at)!;
    }
    if (at !== null && line.has(at)) {
      const circle = [...line].slice([...line].indexOf(at));
      parents.set(circle.reduce((first, x) => (x < first ? x : first)), null);
    }
    for (const x of line) checked.add(x);
  }
  return parents;
}

/** Each agent's requests with those of all its descendants. An agent is added to its parent once its own children are in. */
function rollupsOf(parents: ReadonlyMap<string, string | null>, byAgent: ReadonlyMap<string | null, RequestSums>): Map<string, RequestSums> {
  const rollups = new Map([...parents.keys()].map((id) => [id, addSums(noRequests(), byAgent.get(id) ?? noRequests())]));
  const children = new Map<string, number>();
  for (const parent of parents.values()) if (parent !== null) children.set(parent, (children.get(parent) ?? 0) + 1);
  const ready = [...parents.keys()].filter((id) => !children.has(id));
  for (const id of ready) {
    const parent = parents.get(id)!;
    const sums = parent === null ? undefined : rollups.get(parent);
    if (parent === null || !sums) continue;
    addSums(sums, rollups.get(id)!);
    children.set(parent, children.get(parent)! - 1);
    if (children.get(parent) === 0) ready.push(parent);
  }
  return rollups;
}

interface SessionProjection {
  summary: SessionSummary;
  nodes: GraphNode[];
  edges: GraphEdge[];
  intervals: Interval[];
  requests: RequestSums;
  worker_ms: number;
}

/** What the fold says at `now`. The fold stays as it is. */
function finishSession(fold: SessionFold, now: number, th: Record<keyof typeof DEFAULT_THRESHOLDS, number>, seenAt: string | undefined): SessionProjection {
  const { session_id: sid, agents, ended_at: endedAt, last_event: lastEvent } = fold;
  const lastSeen = seenAt === undefined ? fold.last_seen : Math.max(fold.last_seen, Date.parse(seenAt));
  const checks = [...settledChecks(fold).values()].sort((a, b) => (a.node_id < b.node_id ? -1 : 1));
  if (fold.full_since !== null) for (const { alerts } of checks) for (const a of alerts) a.active = false;

  // --- time -------------------------------------------------------------
  const openTurn: Interval[] = fold.open_turn === null ? [] : [[fold.open_turn, lastEvent]];
  const spanOf = (a: AgentAcc): Interval => [a.started ?? a.firstTs, a.ended ?? a.lastTs];
  const agentSpans = [...agents.values()].map(spanOf);
  const intervals: Interval[] = [...fold.busy, ...openTurn, ...agentSpans];
  const workerMs = fold.turns_ms + sumSpans(openTurn) + sumSpans(agentSpans);

  // --- usage: one entry per unique request ------------------------------
  const byAgent = requestSums(fold);
  const requests = sumAll(byAgent.values());
  const parents = parentsOf(agents);
  const rollups = rollupsOf(parents, byAgent);

  // --- plan / completion ------------------------------------------------
  const { first_plan: original, last_plan: current } = fold;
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
  for (const c of checks) {
    for (const [, result] of c.attempts) {
      checkCounts.attempts += 1;
      if (result !== "passed") checkCounts[result] += 1;
    }
    for (const a of c.alerts) if (a.active) activeAlerts.push({ ...a, node_id: c.node_id });
  }
  let state: SessionState;
  if (endedAt !== null) state = "ended";
  else if (idle >= th.ended_inferred_after_s * 1000) state = "ended_inferred";
  else if (idle >= th.stale_after_s * 1000) state = "stale";
  else if (fold.waiting.agent_of.size > 0) state = "waiting_for_user";
  else if (fold.last_turn === "failed") state = "failed";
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
  for (const id of agentIds) {
    const a = agents.get(id)!;
    const span = spanOf(a);
    const aState: AgentSummary["state"] =
      a.ended === null ? (over ? "ended" : "running") : a.outcome === "failed" ? "failed" : a.outcome === "interrupted" ? "interrupted" : "ended";
    const parent = parents.get(id)!;
    agentSummaries.push({
      agent_id: id,
      parent_agent_id: parent,
      agent_type: a.agent_type,
      state: aState,
      started_at: iso(span[0]),
      ended_at: a.ended === null ? null : iso(a.ended),
      worker_ms: Math.max(0, span[1] - span[0]),
      own: totalsOfSums(byAgent.get(id) ?? noRequests()),
      rollup: totalsOfSums(rollups.get(id)!),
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
    edge(parent !== null && agents.has(parent) ? agentNode(parent) : sessionNode, agentNode(id), "delegated_to");
  }

  // tasks: union of every ref ever planned plus refs seen on tool events
  const currentByRef = new Map<string, PlanTask>((current?.tasks ?? []).map((x) => [x.task_ref, x]));
  const taskRefs = new Set<string>([...fold.observed_tasks, ...fold.planned_tasks]);
  for (const ref of [...taskRefs].sort()) {
    const planned = currentByRef.get(ref);
    nodes.push({
      node_id: taskNode(ref),
      type: "task",
      session_id: sid,
      label: `Task ${ref}`,
      state: planned ? planned.status : fold.planned_tasks.has(ref) ? "superseded" : "observed",
      attempts: null,
      evidence: [],
      alerts: [],
    });
    const parentRef = planned?.parent_ref ?? null;
    edge(parentRef !== null && taskRefs.has(parentRef) ? taskNode(parentRef) : sessionNode, taskNode(ref), "contains");
  }

  for (const c of checks) {
    const [, last] = c.attempts[c.attempts.length - 1];
    const owner = c.task_ref === null ? sessionNode : taskNode(c.task_ref);
    const where = c.task_ref === null ? "Session" : `Task ${c.task_ref}`;
    nodes.push({
      node_id: c.node_id,
      type: "check",
      session_id: sid,
      label: `${where} · ${c.label ?? cap(c.category)} ${RESULT_TEXT[last]}`,
      state: last,
      attempts: c.attempts.length,
      evidence: c.attempts.map(([eventId]) => eventId),
      alerts: c.alerts,
    });
    edge(owner, c.node_id, "contains");
    if (c.task_ref !== null) edge(c.node_id, taskNode(c.task_ref), "verifies");
    let prev: string | null = null;
    c.attempts.forEach(([eventId, result], i) => {
      const id = `${c.node_id}#${eventId}`;
      nodes.push({
        node_id: id,
        type: "attempt",
        session_id: sid,
        label: `Attempt ${i + 1} · ${RESULT_TEXT[result]}`,
        state: result,
        attempts: null,
        evidence: [eventId],
        alerts: [],
      });
      edge(c.node_id, id, "contains");
      if (prev !== null) edge(id, prev, "retry_of");
      prev = id;
    });
  }

  const totals: Totals = {
    active_ms: unionMs(intervals),
    worker_ms: workerMs,
    ...totalsOfSums(requests),
  };

  const summary: SessionSummary = {
    session_id: sid,
    project_id: fold.project_id,
    harness: fold.harness,
    state,
    attention,
    started_at: iso(fold.started_at),
    ended_at: endedAt === null ? null : iso(endedAt),
    last_event_at: iso(lastEvent),
    last_seen_at: iso(lastSeen),
    model: fold.model,
    connections: [...fold.connections].sort(),
    compactions: fold.compactions,
    event_count: fold.event_count,
    tool_counts: { ...fold.tool_counts },
    check_counts: checkCounts,
    plan_status: current ? "available" : "unavailable",
    completion,
    plan: current && original ? { original, current } : null,
    alerts: activeAlerts,
    agents: agentSummaries,
    totals,
  };
  return { summary, nodes, edges, intervals, requests, worker_ms: workerMs };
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
  const bySession = new Map<string, AnyEvent[]>();
  for (const e of normalizeEvents(events)) {
    const list = bySession.get(e.session_id) ?? [];
    list.push(e);
    bySession.set(e.session_id, list);
  }
  return projectFolds([...bySession].map(([sid, own]) => foldSession(own, ownValue(options.full_since, sid))), options);
}

/** The value under an id from outside, which can be named like a part of every object ("constructor"). */
export const ownValue = <T>(byId: Readonly<Record<string, T>> | undefined, id: string): T | undefined => (byId && Object.hasOwn(byId, id) ? byId[id] : undefined);

/** The projection of sessions that are folded already. `full_since` was given to the folds. */
export function projectFolds(folds: readonly SessionFold[], options: Omit<ProjectOptions, "full_since"> = {}): Projection {
  const th = {
    quiet_after_s: options.quiet_after_s ?? DEFAULT_THRESHOLDS.quiet_after_s,
    stale_after_s: options.stale_after_s ?? DEFAULT_THRESHOLDS.stale_after_s,
    ended_inferred_after_s: options.ended_inferred_after_s ?? DEFAULT_THRESHOLDS.ended_inferred_after_s,
  };
  const now = options.now !== undefined ? Date.parse(options.now) : folds.length > 0 ? folds.map((f) => f.last_seen).reduce((a, b) => Math.max(a, b)) : 0;
  const parts = [...folds].sort((a, b) => (a.session_id < b.session_id ? -1 : 1)).map((f) => finishSession(f, now, th, ownValue(options.seen_at, f.session_id)));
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
      ...totalsOfSums(sumAll(parts.map((p) => p.requests))),
    },
  };
}
