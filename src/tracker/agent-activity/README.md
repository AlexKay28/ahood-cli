# agent-activity: event contract and projection

`schema_version: 1`. Two files and a fixtures folder:

- `schema.ts`: the normalized event union, the closed-object validator (`validateEvent`, `parseEventsJsonl`).
- `project.ts`: `project(events, options) -> { sessions, graph, totals }`, pure and deterministic.
- `fixtures/*.jsonl`: plain JSONL replayed by `tests/lib/agent-activity-*.test.ts`.

**Copy-to-CLI note.** This folder is written to be copied verbatim into `ahood-cli` (`src/tracker/`): no Next, no Supabase, no `@/` imports, no Node-only APIs, no dependencies. Only the tests touch `node:fs`. The canonical source is this repository until decision D2 (#2135) says otherwise; the CLI copy must pass the same fixtures and produce the same JSON.

## Metadata only

No event has a free-text field. Every string is an opaque identifier (`[A-Za-z0-9_.:@-]{1,128}`) or a member of a closed set, and every object is closed: the validator rejects any unlisted key (`prompt`, `command`, `path`, `error`, ...). `null` means unknown, never zero. Provenance is a map of field name to `observed|derived|inferred[:source]`.

## States

Evaluated at `now` (default: newest event timestamp; pass a real clock in the app). First match wins.

| State | Rule |
|---|---|
| `ended` | `session.ended` seen and nothing after it. Any later non-heartbeat event reopens the session. |
| `ended_inferred` | No event and no heartbeat for `ended_inferred_after_s` (default 30 min). |
| `stale` | No event and no heartbeat for `stale_after_s` (default 90 s): the tracker itself may be gone. |
| `waiting_for_user` | An `input.requested` with no `input.resolved` and no later event from the same agent. |
| `failed` | The latest root turn is `turn.failed` and no turn has started since. |
| `quiet` | No non-heartbeat event for `quiet_after_s` (default 60 s), but the tracker is alive. |
| `running` | Otherwise. |

`attention` is `likely_blocked`, then `waiting_for_user`, then `failed`, or null; null once ended.

## Alert: `likely_blocked`

Per (task, `check_key`). The 3rd failure of the same `check_key` in the same task with no `file_change` completed in that task between failures raises it. A file change resets the failure streak. It is cleared only by a pass (`tool.completed`) of the same `check_key` after a file change made since it was raised; a pass of another check, or a pass with no change, does not clear it. The alert is kept on the check node (`active: false`, `cleared_by`) and every failed attempt stays a node.

## Attempt results

Each check attempt is `passed`, `failed` or `unknown` (added after the R0 spike, #2137):

- `tool.failed` is `failed`. So is `tool.completed` with a non-zero `exit_code` (OpenCode reports failing shell commands that way).
- `tool.completed` with `exit_code: null` is `unknown`, labelled "result not reported" (Codex shell hooks carry no exit code; see #2151). It never counts as a pass, and it neither raises nor clears `likely_blocked`.
- Otherwise `passed`.

Check node labels use `check_label` (closed `CHECK_LABELS` vocabulary, never free text) when sent, else the category.

## Graph

Nodes: `session`, `agent`, `task`, `check` (one per task and `check_key`), `attempt` (one per tool event). Ids are structural and stable: session `S`, task `S:<task_ref>`, agent `S@<agent_id>`, check `S:<task_ref|_>:<check_key>`, attempt `<check id>#<event_id>`. Connections, compactions and late events never change an id. Edges, and only these: `contains`, `delegated_to`, `retry_of` (attempt n to n-1), `verifies` (check to task). No dependency edges. Tasks seen only on tool events appear with state `observed`; tasks dropped from a later plan stay as `superseded`.

**Attempt order.** `graph.nodes` is sorted by node id, so the attempts of one check are in id order, not time order. A consumer orders them by the check node's `evidence` array (event ids, oldest first) and looks each attempt up as `<check id>#<event id>`; `components/agent-activity/view-model.ts` `attemptNodes()` is the one place that does it. Never rely on node order or on `attempt` numbers in the event.

## Completion

`done / total`, where total = leaf tasks of the latest plan that are `required` and not `canceled` or `superseded`; a task counts once by `task_ref` whatever its retries or subagents. Parents are not counted. Blocked and failed required tasks stay in the denominator. `tasks_added` = eligible leaves not present in the first plan; the first plan is retained in `plan.original`. 7 done of 12 becomes 7/14 after two required tasks are added. `completion` is null, and `plan_status` is `unavailable` (label: "Observed activity · plan unavailable"), when no `plan.updated` was seen. It never implies effort, ETA or verified success.

## Totals

| Total | Computation |
|---|---|
| `active_ms` | Union of intervals (root turns, agent spans, tool spans from `duration_ms`); concurrent work counts once. |
| `worker_ms` | Sum of root-turn spans and agent spans; concurrent work counts each time. |
| `usage.*` | Summed once per unique `request_id` per session. If several events carry the same request (a parent summary), the one attributed to an agent wins, else the earliest. A child's usage is stored on the child (`own`) and only added to ancestors in `rollup`, at read time. |
| `usage.input` | As reported when `input_includes_cache` is true; `input + cache_read + cache_write` when false. Cache is never added twice. `cache_read`, `cache_write` are reported separately. `reasoning` is a subset of `output` and never added. |
| `usage.unknown_requests` | Per counter, requests where it was null. A counter is null when no request knew it. |
| `cost` | Per request, `billed_usd` if present, else `estimated_usd`, else unknown. `billed_usd`, `estimated_usd`, `usd` (their sum) and `unknown_requests` are reported separately. When no request has a known cost (`unknown_requests` equals the request count) `billed_usd`, `estimated_usd` and `usd` are `null`, never `0`, and the stored `cost_usd` is null; a partly known total stays a number with `unknown_requests` beside it. |

Reconciliation fixture: parent 0 to 10 min, child 3 to 7, requests of $0.20 and $0.05 (one repeated in a parent summary): 10 active minutes, 14 worker minutes, $0.25; 1,000 input including 400 cached contributes 1,000.

## Ordering and idempotency

Events are sorted by (timestamp, seq, connection_id, event_id) and deduplicated by (`connection_id`, `event_id`) before anything is computed, so delivery order, duplicates and late arrival cannot change the result. `seq` restarts per connection.

## The read side (#2144, #2145)

Stored rows are the source: `agent_sessions.summary` is the projection's `SessionSummary` as of the last upload, `agent_session_graphs.graph` its nodes and edges, `agent_overlays` the user's marks (kept apart, never read by `project()`). The routes, all session-only, 404 outside the cohort or with `AGENT_ACTIVITY_UI_ENABLED` off, and limited per instance (`gate.ts`):

| Route | Answers |
|---|---|
| `GET /api/v1/activity/live[?after=]` | The caller's sessions (state evaluated at the server's `now`), freshness per connection, `ids` still in the window and a cursor. With `after`, only sessions written since (5 s overlap, see `DELTA_OVERLAP_MS`). |
| `GET /api/v1/activity/sessions/[id]/graph` | Snapshot: summary, nodes, edges, evidence records, overlays, `revision`. `[id]` is the session's own uuid. |
| `GET .../changes?after=<revision>` | `{ revision, changed, reload }`. Any movement is `reload: true`: the server holds snapshots, not deltas. |
| `PATCH .../labels` | `{ node_id, label?, intentional?, expected_version }`. Stale `expected_version` (the overlay's own `version`, null for none) is a 409 with the current overlay. |

`live-state.ts` is the client-safe half: `stateAt()` moves a stored state down by silence (running, quiet, stale, ended_inferred; never up), poll cadence (2.5 s while any session is live, 20 s idle, 60 s cap on backoff) and `describeLiveStatus()`, which tells nothing attached, paused, quiet, tracker silent and updates delayed apart.

## Insights (#2149)

`insights/` holds three deterministic, versioned detectors (`repeated-failure.ts`, `cost-concentration.ts`, `missing-verification.ts`: no model call, no clock read) over the caller's stored sessions, the card model (`types.ts`), and the feedback rules (`feedback.ts`: a mark is per project, detector, detector version and finding key, and hides a card only while its `evidence_digest` is unchanged). Each detector states its rule, version, minimum data and suppressions in its header, and has a match fixture and an intentional counterexample under `insights/fixtures/`. `load.ts` / `queries.ts` / `params.ts` are the web side: `GET /api/v1/activity/insights?from&to&project&include_hidden` (at most 40 sessions and 50,000 events read per request, the answer says how many were skipped) and `POST .../insights/feedback`, behind the same switch, cohort and per-instance limit as the Live routes (`gate.ts`, buckets `insights` and `feedback`). Marks live in `agent_insight_feedback` (0233), are deleted with the activity and the account, and are purged by `purgeAgentActivityBefore`. Raising a detector's version starts its feedback afresh.

## Web-only files (not part of the copied contract)

`schema.ts`, `project.ts` and `fixtures/` are the contract the CLI copies. Everything else in this folder is the web side of the pipeline (#2142) and is never copied: `index.ts` (client-safe barrel), `server.ts` (server-only barrel), `validation.ts` (batch envelope, per-record reason codes), `mutations.ts` (the ingest, `POST /api/v1/activity/batches`), `queries.ts` (database reads and the purge helper), `cohort.ts` (who sees Live), `retention.ts` (the 30-day window), `live-state.ts` (client-safe Live logic and wire types), `read.ts` / `overlays.ts` / `gate.ts` (the Live read API, overlay writes, switch + cohort + per-instance limit), `paths.ts`, `insights/` (see above). `seq` starts at 1 per connection; the upload response's `cursor` is the highest N with seq 1..N all stored.
