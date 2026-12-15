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

## Graph

Nodes: `session`, `agent`, `task`, `check` (one per task and `check_key`), `attempt` (one per tool event). Ids are structural and stable: session `S`, task `S:<task_ref>`, agent `S@<agent_id>`, check `S:<task_ref|_>:<check_key>`, attempt `<check id>#<event_id>`. Connections, compactions and late events never change an id. Edges, and only these: `contains`, `delegated_to`, `retry_of` (attempt n to n-1), `verifies` (check to task). No dependency edges. Tasks seen only on tool events appear with state `observed`; tasks dropped from a later plan stay as `superseded`.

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
| `cost` | Per request, `billed_usd` if present, else `estimated_usd`, else unknown. `billed_usd`, `estimated_usd`, `usd` (their sum) and `unknown_requests` are reported separately. |

Reconciliation fixture: parent 0 to 10 min, child 3 to 7, requests of $0.20 and $0.05 (one repeated in a parent summary): 10 active minutes, 14 worker minutes, $0.25; 1,000 input including 400 cached contributes 1,000.

## Ordering and idempotency

Events are sorted by (timestamp, seq, connection_id, event_id) and deduplicated by (`connection_id`, `event_id`) before anything is computed, so delivery order, duplicates and late arrival cannot change the result. `seq` restarts per connection.
