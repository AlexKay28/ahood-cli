# agent-activity: event contract and projection

> **This is a copy. The canonical source is the web repo** (`lib/agent-activity/` in AlexKay28/ahood); `web-copy.json`
> names the commit. "This repository" below means the web repo. `schema.ts`, `project.ts`, `phases.ts`, `fixtures/` and
> the recorded outputs are never edited here: a test fails when they are. Change them there, then run
> `node scripts/sync-web-copy.mjs --from <web checkout>`, which copies the last commit and records the outputs again.
> `tests/tracker/agent-activity-parity.test.ts` compares this copy with the output the web code gives for every
> shared fixture. The web-only files named at the end do not exist here.

`schema_version: 1`. Two files and a fixtures folder:

- `schema.ts`: the normalized event union, the closed-object validator (`validateEvent`, `parseEventsJsonl`).
- `project.ts`: `project(events, options) -> { sessions, graph, totals }`, pure and deterministic.
- `phases.ts`: `phases(events) -> { version, sessions }`, the Flow (see "Flow" below), pure and deterministic; it imports only `schema.ts` and `project.ts`.
- `fixtures/*.jsonl`: plain JSONL replayed by `tests/lib/agent-activity-*.test.ts`.

**Copy-to-CLI note.** This folder is written to be copied verbatim into `ahood-cli` (`src/tracker/`): no Next, no Supabase, no `@/` imports, no Node-only APIs, no dependencies. Only the tests touch `node:fs`. The canonical source is this repository until decision D2 (#2135) says otherwise; the CLI copy must pass the same fixtures and produce the same JSON. The CLI's CI cannot read this repo, so `tests/fixtures/agent-activity-contract.json` records the hashes of the three modules, the fixtures and their results. Any change to them fails the guard row `agent-activity-contract-recorded` or `tests/lib/agent-activity-contract.test.ts`, and the message says how to record the change (`UPDATE_AGENT_ACTIVITY_CONTRACT=1`) and refresh the CLI's copy (ahood-cli#326).

## Metadata only

No event has a free-text field. Every string is an opaque identifier (`[A-Za-z0-9_.:@-]{1,128}`) or a member of a closed set, and every object is closed: the validator rejects any unlisted key (`prompt`, `command`, `path`, `error`, ...). `null` means unknown, never zero. Provenance is a map of field name to `observed|derived|inferred[:source]`.

## Strange events (#2275)

An event that passes the schema is stored, so nothing on the way of an upload may throw on it: the tracker would send the batch for ever. Agents that are their own ancestors: the circle is cut at its first agent by id, which then has no parent. Two connections with one event id: the check run that is first in event order counts. A time the calendar does not have (November 31) is refused by `checkRecords`: JavaScript takes it for another day, Postgres refuses the whole upload. A full session is folded in a straight line, whatever it has many of.

## States

Evaluated at `now` (default: newest event timestamp; pass a real clock in the app). First match wins. A heartbeat may be a `tracker.heartbeat` event or a time in `seen_at`: the web's ingest does not store heartbeats (#2162), it keeps the last contact in `agent_sessions.last_seen_at` and passes that.

| State | Rule |
|---|---|
| `ended` | `session.ended` seen and nothing after it. Any later non-heartbeat event reopens the session. |
| `ended_inferred` | No event and no heartbeat for `ended_inferred_after_s` (default 30 min). |
| `stale` | No event and no heartbeat for `stale_after_s` (default 90 s): the tracker itself may be gone. |
| `waiting_for_user` | An `input.requested` with no `input.resolved` and no later event from the same agent. |
| `failed` | The latest root turn is `turn.failed` and no turn has started since. |
| `quiet` | No non-heartbeat event for `quiet_after_s` (default 60 s), but the tracker is alive. |
| `running` | Otherwise. |

A subagent whose end was not seen is `running` until its session is over, then `ended` with no `ended_at`.

`attention` is `likely_blocked`, then `waiting_for_user`, then `failed`, or null; null once ended.

## Alert: `likely_blocked`

Per (task, `check_key`). The 3rd failure of the same `check_key` in the same task with no `file_change` completed in that task between failures raises it. A file change resets the failure streak. It is cleared only by a pass (`tool.completed`) of the same `check_key` after a file change made since it was raised; a pass of another check, or a pass with no change, does not clear it. The alert is kept on the check node (`active: false`, `cleared_by`) and every failed attempt stays a node. An alert that is neither active nor cleared was active when the session reached its event limit (see "The event limit").

Events with the same timestamp have no known order, because a resend can number them differently (#2263). The result is the same for every order. A file change or a pass at the same moment as a failure ends the streak, so an alert is raised only on three failures in a row that no order breaks; a change and a pass at the same moment clear it. An alert may still outlast one that another order would have raised earlier and cleared. Attempt numbers and a check's latest result still follow `seq`.

## Attempt results

Each check attempt is `passed`, `failed` or `unknown` (added after the R0 spike, #2137):

- `tool.failed` is `failed`, with one exception: an explicit `exit_code: null` with `failure_class: "tool_error"` is `unknown` (#2242). A command refused by a sandbox or permission layer arrives that way, and it never ran. Another class (a timeout) or an absent `exit_code` (older trackers) stays `failed`. `tool_counts.failed` counts events, not results, so it still includes the refused call.
- `failed` is also `tool.completed` with a non-zero `exit_code` (OpenCode reports failing shell commands that way).
- `tool.completed` with `exit_code: null` is `unknown` (Codex shell hooks carry no exit code; see #2151).
- `unknown` is labelled "result not reported". It never counts as a pass, and it neither raises nor clears `likely_blocked`.
- Otherwise `passed`.

A rule change here reaches a stored session's summary, graph and alerts only when new events re-project it; Flow and Insights are computed from the events at read time and change at once. The two can disagree on an old session until it is purged.

Check node labels use `check_label` (closed `CHECK_LABELS` vocabulary, never free text) when sent, else the category.

## Graph

Nodes: `session`, `agent`, `task`, `check` (one per task and `check_key`), `attempt` (one per tool event). Ids are structural and stable: session `S`, task `S:<task_ref>`, agent `S@<agent_id>`, check `S:<task_ref|_>:<check_key>`, attempt `<check id>#<event_id>`. Connections, compactions and late events never change an id. Edges, and only these: `contains`, `delegated_to`, `retry_of` (attempt n to n-1), `verifies` (check to task). No dependency edges. Tasks seen only on tool events appear with state `observed`; tasks dropped from a later plan stay as `superseded`.

**Attempt order.** `graph.nodes` is sorted by node id, so the attempts of one check are in id order, not time order. A consumer orders them by the check node's `evidence` array (event ids, oldest first) and looks each attempt up as `<check id>#<event id>`; `components/agent-activity/check-attempts.ts` is the one place that does it. Never rely on node order or on `attempt` numbers in the event.

## Completion

`done / total`, where total = leaf tasks of the latest plan that are `required` and not `canceled` or `superseded`; a task counts once by `task_ref` whatever its retries or subagents. Parents are not counted. Blocked and failed required tasks stay in the denominator. `tasks_added` = eligible leaves not present in the first plan; the first plan is retained in `plan.original`. 7 done of 12 becomes 7/14 after two required tasks are added. `completion` is null, and `plan_status` is `unavailable` (label: "Observed activity · plan unavailable"), when no `plan.updated` was seen. It never implies effort, ETA or verified success.

## Totals

| Total | Computation |
|---|---|
| `active_ms` | Union of intervals (root turns, agent spans, tool spans from `duration_ms`); concurrent work counts once. |
| `worker_ms` | Sum of root-turn spans and agent spans; concurrent work counts each time. |
| `usage.*` | Summed once per unique `request_id` per session. If several events carry the same request (a parent summary), the one attributed to an agent wins, else the earliest. A child's usage is stored on the child (`own`) and only added to ancestors in `rollup`, at read time. |
| `usage.input` | As reported when `input_includes_cache` is true; `input + cache_read + cache_write` when false. Cache is never added twice. `cache_read`, `cache_write` are reported separately. `reasoning` is a subset of `output` and never added. One event counts for at most 1e10 per counter, $1e10, and 1e10 ms of a tool run: far above anything real, and low enough that every sum is exact and fits its column. |
| `usage.unknown_requests` | Per counter, requests where it was null. A counter is null when no request knew it. |
| `cost` | Per request, `billed_usd` if present, else `estimated_usd`, else unknown. `billed_usd`, `estimated_usd`, `usd` (their sum) and `unknown_requests` are reported separately. When no request has a known cost (`unknown_requests` equals the request count) `billed_usd`, `estimated_usd` and `usd` are `null`, never `0`, and the stored `cost_usd` is null; a partly known total stays a number with `unknown_requests` beside it. Amounts are added as whole numbers of 1e-15 dollar and rounded to a billionth at the end, half up, so the order of adding never shows (#2269). |

Reconciliation fixture: parent 0 to 10 min, child 3 to 7, requests of $0.20 and $0.05 (one repeated in a parent summary): 10 active minutes, 14 worker minutes, $0.25; 1,000 input including 400 cached contributes 1,000.

## Totals per quarter hour and per day (#2249)

`slot-totals.ts` derives, from the same events and by the same request and check rules, what a session did in each UTC quarter hour. The ingest writes it to `agent_sessions.slot_totals` in the statement that writes the summary, so the slots always add up to the summary. `daily-totals.ts` (client-safe) folds the slots into the viewer's calendar days: a quarter hour never straddles a local midnight, whatever the zone. Null is "not covered" (a session stored before the column, or a revision that does not match), never "nothing happened". `trim_agent_session_slots` (0244) removes slots at the cutoff the events are purged at, in calls of its own. Why this shape, its size and its limits: `docs/design/session-daily-totals-2249.md`. Select the column by name only where it is needed: it can be large.

## Ordering and idempotency

Events are sorted by (timestamp, seq, connection_id, event_id) and deduplicated by (`connection_id`, `event_id`) before anything is computed, so delivery order, duplicates and late arrival cannot change the result. `seq` restarts per connection.

## Flow (#2178)

`phases(events)` folds the same sorted, de-duplicated events (`normalizeEvents`) into **phases per agent lane**, one `SessionFlow` per session: the work the Graph does not draw (reads, searches, edits, waits, delegations, compactions, turns), so a session with no plan and no test runs is not empty. `PHASES_VERSION` changes when the meaning of a kind or an id changes. No free text: every string is an opaque id, a timestamp or a member of a closed set.

| Phase | From |
|---|---|
| `explore` | `tool.completed`/`tool.failed` of kind `read`, `search`, `web` |
| `edit` | kind `edit`, `patch`, or category `file_change`; `files_changed` is the sum of what the tracker reported (absent when it reported none) |
| `verify` | category `test`, `lint`, `build`; `check_id` is the Graph's check node (`S:<task_ref\|_>:<check_key>`, absent without a `check_key`), `results` counts passed, failed and unknown with project.ts's own rule (`toolResult`) |
| `wait` | `input.requested` to `input.resolved`; with no resolve it ends at the same agent's next event, the rule the session state uses |
| `delegate` | an instant marker: `agent.started` in the parent's lane (with a `delegates_to` edge to the child's lane `<session>@<agent>`), or an `agent`-kind tool event with no child seen. A child's own `agent` tool event is the same delegation and adds nothing |
| `compact` | `compaction.started` to `compaction.ended`, or to the next event if it never ends |
| `other` | anything else, including tool kinds this table does not know |

The kind table is one place, `phaseKindOf` (`CATEGORY_PHASE` first, then `KIND_PHASE`, else `other`), so a new tool kind is one row. Consecutive events of the same kind in one turn are one phase; a Verify merges only with the same check, so a different check is a different phase. A phase never spans two turns: `turn.started`, `turn.ended`, `turn.failed`, `turn.interrupted` and `session.ended` close it. Each lane carries its `turns` (ordinal, outcome).

**Ids and openness.** Phase ids are structural, `<session>@<agent|root>:t<turn ordinal>:p<k>` (turn 0 is before the first `turn.started`; k counts the lane's phases in that turn). Only the newest phase of a lane is open (`end: null`); a closed phase never changes when later events arrive, which `tests/lib/agent-activity-phases.test.ts` checks on every prefix of every fixture. A run ends at its last event, a wait or compaction at the event that closes it. Delegate markers are instants. `evidence` holds at most 50 event ids per phase (`count` stays exact).

**Loops.** Within a turn, Edit then a failed Verify then Edit then the same Verify counts a retry round: the later Verify phase carries `loop_count` (1, 2, ...) and the earlier ones none. It is fixed when the phase opens.

Edges: `next` (a lane's consecutive phases) and `delegates_to`; nothing else.

**How it reaches the client.** `GET .../sessions/[id]/graph` returns `phases` (the lane's `SessionFlow`, or null) beside `nodes`. The snapshot path already reads every stored event of the session (`listSessionEvents`, bounded by the ingest's per-session cap) to build the evidence records, so Flow is one more linear fold over that array at read time: no new query, no new table and no migration, and nothing to keep in step with `agent_session_graphs`. The cost is one extra O(n) pass (plus the sort `normalizeEvents` does) on a request that already does the same for the evidence; if that ever shows in the route's timing, the next step is to store `phases` next to the graph at ingest and bump `PHASES_VERSION` to re-fold. The demo builds it the same way from its events (`buildSessionViews`).

The adapters only emit `tool.*` for the kinds they map (CLI finding on #2178): until a tracker sends `read`, `search`, `web` and `agent` tool events, Explore stays empty for that harness and Other holds what arrives as `other`.

## The read side (#2144, #2145)

Stored rows are the source: `agent_sessions.summary` is the projection's `SessionSummary` as of the last upload, `agent_session_graphs.graph` its nodes and edges, `agent_overlays` the user's marks (kept apart, never read by `project()`). The routes, all session-only, 404 outside the cohort or with `AGENT_ACTIVITY_UI_ENABLED` off, and limited per instance (`gate.ts`):

| Route | Answers |
|---|---|
| `GET /api/v1/activity/live[?after=]` | The caller's sessions (state evaluated at the server's `now`), freshness per connection, `ids` still in the window, a cursor and `older` (see next row). With `after`, only sessions written since (5 s overlap, see `DELTA_OVERLAP_MS`). |
| `GET /api/v1/activity/sessions?before=<cursor>` | #2166: one page (50) of sessions older than the 50-session window, newest first, and `next`. The cursor is an opaque `(last_event_at, id)` keyset position, minted as `older` by `/live` and as `next` by the previous page; ties on `last_event_at` break by `id`. A missing or foreign cursor is 400 `invalid_cursor`. The Sessions table appends these pages ("Load more") and never re-polls them. |
| `GET /api/v1/activity/trends?tz=<IANA zone>` | #2249: the caller's sessions active in the last 30 days, newest first, at most 999, each with its totals per viewer day (`days`, null when not covered). `partial_through` is the newest day that may lack a session, or null. `tracked` (#2250) is when at least one connection existed and was not revoked, absent when unknown or when `days` is given. `tz` defaults to UTC; an unknown one is 400 `invalid_tz`. `&days=1` to `30` narrows the range to the viewer's last days (the summary strip reads 1, and only when a session active today began earlier); anything else is 400 `invalid_days`. |
| `GET /api/v1/activity/sessions/[id]/graph` | Snapshot: summary, nodes, edges, evidence records, `phases` (Flow), overlays, `revision`. `[id]` is the session's own uuid. |
| `GET .../changes?after=<revision>` | `{ revision, changed, reload }`. Any movement is `reload: true`: the server holds snapshots, not deltas. |
| `PATCH .../labels` | `{ node_id, label?, intentional?, expected_version }`. Stale `expected_version` (the overlay's own `version`, null for none) is a 409 with the current overlay. |
| `PUT /api/v1/activity/projects/[projectId]/name` | `{ name: string \| null }` (#2168): the owner's name for a project, 1 to 60 characters after trimming, no control characters (`project-names.ts`); null or empty clears it. A project the caller has no session or connection in is a 404. Last write wins; the project's sessions are touched (`updated_at` only) so the next delta carries the name. |

`live-state.ts` is the client-safe half: `stateAt()` moves a stored state down by silence (running, quiet, stale, ended_inferred; never up), poll cadence (2.5 s while any session is live, 20 s idle, 60 s cap on backoff) and `describeLiveStatus()`, which tells nothing attached, paused, quiet, tracker silent and updates delayed apart.

## The event limit (#2268)

The server stores a limited number of events per session, and a small reserve that only the events deciding its state can use. The server decides the number, so nothing here names it. The rules are the web's (`session-limit.ts` and its README); what concerns this copy:

- **Sending does not change.** A refused event comes back in `rejected` with `session_event_cap`, is not sent again, and counts as contact like a heartbeat. `sync-state.ts` marks the session, and `ahood track status` says it.
- **Likely blocked.** `project()` takes `full_since` and then has no active alert: the edit and the pass that clear one may have been refused. The alternative was to keep it with a note, but the alert puts a session under "Needs you", which asks for an action on something that may long be fixed. The check node keeps the alert as history, neither active nor cleared.
- **`ahood activity` never passes `full_since`.** It projects the local queue, where nothing was refused.

## Project names (#2168)

The Project column, the session page and Insights show `project_name ?? alias` (`projectLabel` in `components/agent-activity/session-labels.ts`; the alias is `project-<id>`). The name is typed on ahood and stored in `agent_project_names` (0235), keyed by (owner, project); the tracker never sends one and the ingest never reads it. `GET /live` and `GET .../graph` carry `project_name` (nullable) per session, `GET /insights` a `project_names` map. Names are deleted with the activity and with the account, and are **not** purged at 30 days: a name is account configuration, not session data. `project-names.ts` is the client-safe rule, `rename-project.ts` the server reads and the write.

## Insights (#2149)

`insights/` holds three deterministic, versioned detectors (`repeated-failure.ts`, `cost-concentration.ts`, `missing-verification.ts`: no model call, no clock read) over the caller's stored sessions, the card model (`types.ts`), and the feedback rules (`feedback.ts`: a mark is per project, detector, detector version and finding key, and hides a card only while its `evidence_digest` is unchanged). Each detector states its rule, version, minimum data and suppressions in its header, and has a match fixture and an intentional counterexample under `insights/fixtures/`. `load.ts` / `queries.ts` / `params.ts` are the web side: `GET /api/v1/activity/insights?from&to&project&include_hidden` (at most 40 sessions and 50,000 events read per request, the answer says how many were skipped) and `POST .../insights/feedback`, behind the same switch, cohort and per-instance limit as the Live routes (`gate.ts`, buckets `insights` and `feedback`). Marks live in `agent_insight_feedback` (0233), are deleted with the activity and the account or when you clear them, and are **not** purged by age (0241, #2162): a mark holds no session content. An account keeps at most `INSIGHT_FEEDBACK_MAX_ROWS` (2,000): a new mark past that evicts the oldest by `updated_at`, after the write and without a lock, so a mark is never refused; the read pages through all of them within PostgREST's 1,000-row limit. Raising a detector's version starts its feedback afresh, so cards hidden on the old version return (by design). `missing_verification` needs an observed `session.started`; the purge deletes events by age, so it falls back to the stored `started_at` for sessions older than the retention (#2154). A re-projection never moves the stored `started_at` forward (#2241), so it survives the purge of its events until the whole session row is purged.

## Web-only files (not part of the copied contract)

`schema.ts`, `project.ts`, `phases.ts` and `fixtures/` are the contract the CLI copies. Everything else in this folder is the web side of the pipeline (#2142) and is never copied: `index.ts` (client-safe barrel), `server.ts` (server-only barrel), `validation.ts` (batch envelope, per-record reason codes), `mutations.ts` (the ingest, `POST /api/v1/activity/batches`), `queries.ts` (database reads and the purge helper), `cohort.ts` (who sees Live), `retention.ts` (the 30-day window), `live-state.ts` (client-safe Live logic and wire types), `slot-totals.ts` / `daily-totals.ts` / `trends.ts` (totals per day, see above), `read.ts` / `overlays.ts` / `gate.ts` (the Live read API, overlay writes, switch + cohort + per-instance limit), `project-names.ts` / `rename-project.ts` (project names, see above), `paths.ts`, `insights/` (see above). `seq` starts at 1 per connection; the upload response's `cursor` is the highest N with seq 1..N all stored.
