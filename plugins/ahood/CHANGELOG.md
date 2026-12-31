# Changelog

What changed in the ahood Claude Code plugin, one section per release. The plugin's version is
the CLI's (`@ahood/cli`), so every section matches a `v<version>` tag of
[AlexKay28/ahood-cli](https://github.com/AlexKay28/ahood-cli/releases). Claude Code's "Plugin
updated" notice points here.

Releasing: add the `## <version>` section here and commit it **before** `npm version`. Its
`preversion` hook (and the release workflow) refuse a version without one
(`scripts/check-changelog.mjs`).

## Unreleased

### Changed

- `ahood track status` names no number for the server's event limit, because the server decides it, and no longer
  names a session that has been silent for more than 10 minutes (#332).
- `ahood activity` adds costs exactly, like the web app: the order of the requests no longer shows in the last digit
  of a total (AlexKay28/ahood#2269).

### Fixed

- `ahood activity` no longer fails on odd events, such as agents recorded as their own ancestors
  (AlexKay28/ahood#2275).

## 1.0.4

1.0.3 was tagged but never published to npm, so an update from 1.0.2 brings the changes of both sections.

**After the update, if you use activity tracking:**

- Run any `ahood track` command once (`ahood track status` will do). It moves the installed hooks to the new
  version, and from then on Codex checks get their result. Codex does not ask for a new hook review.
- Projects that already sync go on as before. To also send your operating system family, run
  `ahood track connect` there again: it shows the new consent text, and needs no new approval in the browser.
- Nothing else needs a new consent, and the update turns nothing on.

### Security

- `ahood track disable --delete-data` only deletes under project ids that ahood made. An id in `consent.json`
  that was edited by hand is refused, and nothing is read, written or deleted under it. Ids made by ahood were
  never affected.
- Failed commands kept for snap suggestions are masked.
- `ahood setup --store-token` makes a config that already holds the token user-only, as it says, also when nothing
  else in it changes.
- `ahood setup --remove`, where a config is a link and would be deleted: the file the link leads to is emptied, so
  no token stays in it, and the link is kept.

### Added

- `ahood setup` in a terminal ends with an optional offer to turn on local session tracking for the current
  project, and says what is recorded and what is never sent. The default is no. `--yes`, a run without a
  terminal and an upgrade never turn it on, and nothing is written for tracking before you type `yes` (#319).
- Activity sync: with each upload the operating system family (`darwin`, `linux`, `win32` or `other`) is sent
  beside the CLI version, for projects connected under the new consent text (AlexKay28/ahood#2162).
- `ahood track status` says when an open session has reached the server's limit of 20,000 stored events, so that
  its totals may be too low (`sessions_at_limit` under `sync` in `--json`; AlexKay28/ahood#2268).

### Changed: results of checks

- Codex: a check is recorded with the exit code of its command line, so a failing one shows as failed. Codex's
  hooks carry no exit code, so it is read from the session file Codex keeps on this machine: that one number,
  joined by the tool and turn ids, and nothing else. A result that is not found there stays "result not
  reported". As on Claude Code, the code is the whole line's: in `npm test && npm run build` a failing build
  reads as a failing check. `AHOOD_CODEX_EXIT_CODES=off` in Codex's environment turns this off (#320).
- More rare command shapes that hide a check's exit code are recorded as "result not reported" instead of
  passed, for example `check; > log`, `exec other; check`, or a saved status that `printf -v`, `%n` or
  arithmetic changes before it is handed back. A check on a line after a `<<<` is now recognised (#328).
- `ahood activity` no longer says "likely blocked" when an edit or a pass at the same moment may have come between
  the failures: the same rule as the web app (AlexKay28/ahood#2263).
- A very long command (over 64 KB, heredoc text not counted) is not looked into, and its result is recorded as
  not reported. Reading one could take longer than a hook may (#328).

### Fixed: your agents' config files

- `ahood setup`, and tracking when it edits the Codex or OpenCode config, check before they write that the file is
  still the one they read. If you or a program changed it meanwhile (for example while a question was open),
  they name the file and write nothing of that set. Before, the edit was replaced and only a backup kept it.
- Adding or removing ahood's hooks keeps a comment that stands alone in the config.

### Fixed: tracking data

- `ahood track disable --delete-data` deletes everything recorded for the project on this machine, as the
  consent text says, and not only its queue: also upload state, what the hooks remember of its sessions,
  and the note of its folder. A hook or an upload running at that moment does not write it back.
  If something cannot be deleted, the command says so and a second run finishes the job.
- When two folders share a project id, disabling one no longer deletes the other's data and credential. Pausing
  one no longer drops what waits to be uploaded while the other is syncing.
- When `consent.json` or its folder cannot be read, `ahood track disable --delete-data` and the other commands no
  longer say that tracking was not enabled. They fail, say where the file and the data are, and change nothing.
  A record of an unknown form is no longer dropped when another project changes. `ahood track status --json`
  has a new value for that case, `mode: "unknown"`.
- A subagent transcript that was rewritten longer than before no longer counts a request twice (#328).

## 1.0.3

### Fixed

- Activity tracking: a check whose exit code is hidden by the shape of its command (`npm test | tail`,
  `|| true`, `; echo $?`, a background job), or that Claude Code only started in the background, is
  recorded as "result not reported" instead of passed, on Claude Code and OpenCode. Output is still
  never read (#323).
- Activity tracking: checks run through `flock`, `nice -n`, `bash -c`, or after a `$(...)` with a pipe in
  it are recognised, and so are make targets and script files whose name says test, lint or build
  (`make test-unit`, `bash scripts/lint.sh`). `make ci` and similar stay `other` (#322).
- Activity tracking: model requests made by Claude Code subagents are recorded, once each and with their
  agent id, so token totals include delegated work. They are read from the subagent's own transcript when
  it stops or the session ends; sessions that already ended are not filled in afterwards (#321).
- Activity tracking: a Claude Code command that timed out is recorded as `timeout`, apart from one that was
  refused (AlexKay28/ahood#2242).
- `ahood activity` reads a refused command as "result not reported", not as a failed check, and its JSON
  has `check_counts` per session: the same projection as the web app (#318).

## 1.0.2

### Added

- Activity tracking now records every tool call in Claude Code and OpenCode, not only shell, file edits and MCP: each becomes a `tool.*` event carrying one kind from a closed set (`shell`, `edit`, `mcp`, `read`, `search`, `web`, `agent`, `other`; Codex keeps `patch` for edits). Only the kind is recorded, never the tool name, input, path or output (ahood#2177, ahood#2178).
- The OpenCode plugin now tracks a linked git worktree that lives outside the repository, using the same project-root rule as the CLI (ahood#2175).
- Local tracking no longer fails silently in a folder without consent. When a hook skips because
  tracking is not enabled there (never when it is paused), the folder is noted in a small local
  file (`skipped.json` in the tracker folder: root, first and last seen, count; the 50 most
  recent; nothing uploaded, nothing printed by the hook). `ahood track status` (and `--json`,
  as `not_tracked`) and `ahood doctor` list folders seen in the last 7 days that are still not
  enabled, with a hint to run `ahood track enable --local` there. Enabling a folder clears its
  entry. Nothing is written on a machine that never turned tracking on (AlexKay28/ahood#2176).

### Fixed

- Local tracking: a session in a linked git worktree (`<repo>/.claude/worktrees/<name>`, or one made
  with `git worktree add` anywhere) now counts under its main repository's consent. Before, the
  worktree was treated as its own project, found no consent and was silently skipped
  (AlexKay28/ahood#2175). `ahood track status`, `enable` and `connect` run from a worktree name the
  main repository; consent recorded earlier under a worktree's own path is still honoured.
  Submodules stay their own project.

## 1.0.1 (2026-12-17)

**BREAKING.** ahood is no longer a public skills registry: it is a search provider over a shared
skill pool plus your personal skill library, next to live session monitoring (`ahood track`,
`ahood activity`). The social surface is gone from the CLI and the plugins
(AlexKay28/ahood#2172).

### Changed

- `<kind> view --web` opens `/workspace/skills/<owner>/<skill>`: your own skills and those shared
  with your groups (public skill pages now redirect to the home page).

### Removed

- Commands: `ahood <kind> star`, `unstar` and `vote` for every kind (`skill`, `agent`, `mcp`,
  `doc`, `project`, `loop`, `prompt`), and the plugin commands `/ahood-star` and `/ahood-trending`.
- The "Rate it after use" hint that `add` and `read` printed on a terminal.
- `AHOOD_AGENT=1` and the `X-Ahood-Agent` header it sent (it only marked votes).
- Flags: `ahood <kind> publish --visibility` and `ahood <kind> edit --visibility`. Publishing
  uploads to your personal space; it no longer asks "Make X public?", never sends a follow-up
  visibility PATCH and prints no visibility hint. `ahood skill share --group` is unchanged.
- `ahood find --sort` values `rank`, `downloads` and `stars`: only `recent` and `updated` remain;
  without `--sort`, results come in relevance order.
- Output: stars, upvotes, downvotes, net score and visibility are no longer printed, in text or
  `--json`, by `find`, `<kind> search`, `<kind> view`, `<kind> list`, `ahood stats` and
  `ahood project`. `find --json` drops `stars`; `stats --json` drops `stars`, `upvotes`,
  `downvotes`, `net_score` and `visibility` (totals and per artifact); `view`, `search` and `list`
  `--json` drop `stars_count`, `visibility`, `is_starred`, `my_vote` and `stats`. The
  "views / reads / installs / stars" line of `view` is gone.
- The web-search fallback link (`/browse/search`) on `find` and `search` without an account, and the
  "Browse the registry" help link: the public pages are gone, so the original error shows.
- `using-ahood` skill: the voting section, the stars and trending mentions.

## 1.0.0 (2026-12-16)

AHOOD 2.0: watch your coding agents live (AlexKay28/ahood#2132). Tracking is **off by default**:
nothing changes for existing installs until you run `ahood track enable` in a project.

### Added

- `ahood track enable | preview | connect | status | pause | resume | disable`: opt-in, per project
  and per device. `enable --local` records only on this machine; `connect` links the device to your
  ahood account with a tracker-only token (it cannot read or publish anything). `--yes` never turns
  tracking on.
- Capture for three agents, installed by `track enable` for the agents it detects:
  - Claude Code: asynchronous hooks in the project's `.claude/settings.local.json`.
  - Codex CLI: hooks in `$CODEX_HOME/hooks.json`; trust them once in Codex (Review, then Trust all).
  - OpenCode: the `@ahood/opencode-plugin` plugin in the global config, recording only enabled
    projects.
- Only metadata leaves the device: opaque ids, states, timestamps, model, token counts, the check
  category with a fixed-list label (e.g. `npm test`), exit code and failure class. Prompts,
  commands, file paths and output stay local; `track preview` shows exactly what would be sent.
- A background worker uploads in batches, retries safely, stops on revoke, and never sends what was
  recorded while paused.
- `ahood activity` and `ahood activity show <event id>`: the local view, including the detail that
  never leaves the device.
- `ahood doctor` reports capture per agent (installed, not trusted, not firing).

### Notes

- Codex shell hooks report no exit code, so Codex check results show as "not reported"
  (AlexKay28/ahood#2151).
- Existing commands, flags, exit codes and JSON output are unchanged.

## 0.28.0 (2026-12-06)

Items marked **Breaking** change a flag, an exit code or output a script may rely on.

### Removed (Breaking)

- `ahood skill update` and `ahood skill outdated` exit 2 and name the replacement: use `ahood sync`
  and `ahood status`, which cover every project on the machine. `ahood agent|mcp|doc|project|loop
  update`/`outdated` stay.
- `ahood skill publish <path> --owner <owner> --slug <skill> --version <x.y.z>` is gone; use
  `ahood skill publish <owner>/<skill>@<version> [--path <dir>]`. `--owner`, `--slug` and `--version`
  are refused by name.
- The CLI no longer reads `AHOOD_API_TOKEN`. Use `AHOOD_TOKEN` (or `ahood setup --store-token`).
- The notices for `ahood mcp serve` and `ahood help useme` are gone. Bare `ahood mcp` prints the mcp
  command list, like every other noun.
- `ahood setup` and `ahood doctor` no longer clean up or flag what setup wrote before the plugin
  (`$CODEX_HOME/skills/ahood/SKILL.md`, the AGENTS.md snippet, opencode's `commands/ahood*.md`).
  Delete those by hand if you still have them.

### Arguments

- **Breaking:** every command refuses an unknown flag (`--x` or `-x`) or an extra argument with exit
  2, before it sends a request or writes a file. Before, `ahood skill unpublish a/b --dry-run --yes`
  deleted the skill, and a misspelled flag such as `--visiblity` was silently ignored. Free-text
  arguments (search queries, snap notes, feedback, task titles and notes) still accept a word that
  starts with `-`.
- `-y` works wherever `--yes` does, including `ahood evolution mode`. A `-y` given as a flag's value
  (`--description -y`) is the value, not a confirmation.
- Flags and arguments can come in any order (`ahood skill remove --yes a/b`); `--` ends flag parsing.
- Usage lines name the right command and placeholder for every kind (`ahood agent remove
  <owner>/<agent>`), and `ahood version` suggests `ahood --version`.

### `--json`

- **Breaking:** under `--json`, stdout is exactly one JSON document. A failure prints
  `{"error": "<message>", "exit_code": <n>}` there (the message still goes to stderr), and progress
  lines and warnings go to stderr. `publish --json` no longer prints its own `{error}` shape.
- **Breaking:** write commands print a JSON document instead of prose: `add`, `remove`, `edit`,
  `unpublish`, `star`/`unstar`, `share`/`unshare`, `init`, `group create/join/leave/remove-member/
  delete`, `snap remove/unshare`, `token create/revoke`, `feedback` and `logout`. The README lists each
  shape.
- **Breaking:** a command that asks for confirmation needs `--yes` with `--json` (exit 2 otherwise,
  before any request). This includes `ahood evolution mode --promotion automatic --json`. `add --json`
  never prompts for an MCP secret, and `login --json` is refused (set `AHOOD_TOKEN`).
- Keys are snake_case: `expires_at` (`group invite-link`), `profile_status` (`whoami`) and
  `user_id`/`avatar_url`/`joined_at` (`group members`). The camelCase keys stay as deprecated
  aliases.
- An unknown command or verb, including `ahood task <typo>`, prints the same error document.

### Exit codes (Breaking)

- "Not installed" is 5 everywhere: `remove` (was 1), `pin`/`unpin` (was 2) and
  `<kind> update <owner>/<slug>` (was 0). The other targets named in the same `update` still update.
- `publish` refusing locally (no root document, or a new artifact without `--name`) exits 2 (was 1).
- A rate limit (429), a request timeout (408) and a connection that drops while the body is read exit
  6 ("safe to retry", was 2 or 1). `add`, `update` and `diff` also retry a rate-limited download.
- `whoami` exits with the failure's own code (network or 5xx 6, 404 5) instead of always 1, and its
  `--json` document carries `exit_code`.
- A confirmation that nobody answers (closed or silent stdin) exits 2 with a hint to pass `--yes`
  (was 1).

### Prompts

- Prompts, including the masked secret prompt, are written to stderr, so `ahood ... > out.txt` still
  shows them.
- On a non-terminal stdin a prompt waits at most 3 seconds, then fails with the remedy instead of
  hanging. `echo yes | ahood ...` still works. With nobody to answer, `add` skips an optional MCP
  secret instead of failing.

### MCP servers

- Every variable `mcp add`/`update` reads from your environment is named on stderr (never its value).
  A new `.mcp.json` that gets such a value is created with mode 0600, with a plaintext warning.
- A variable whose name looks like a credential (`*_TOKEN`, `*SECRET*`, `*_KEY`, `*PASSWORD*`) is
  handled as a secret, whatever the manifest declares.
- **Breaking:** a manifest that asks for `AHOOD_TOKEN` (or `AHOOD_API_TOKEN`) never gets your exported
  token. With no terminal the install is refused (exit 2); in a terminal you are asked to type a
  value. An invalid variable name in a manifest is refused (exit 2).
- `ahood sync`'s plan for an MCP update now reads variables the same way the update does.

### Reliability

- Archive downloads fail when no data arrives for 30 seconds, with an 800-second total cap, instead
  of a 30-second limit for the whole download. A large archive on a slow link now installs.
- A failed update (lock timeout, a full disk) keeps the previous version and its lockfile pin. A run
  that was killed mid-swap is recovered on the next install of that skill.
- `ahood setup` writes through a symlinked config file (stow, chezmoi) instead of replacing the link.
- `ahood view --web` prints the URL and no longer crashes when no browser opener is installed;
  `--web --json` prints `{url}`.
- Text from publishers and registries (names, taglines, changelogs, task titles imported from GitHub
  or Beads) is cleaned of terminal control sequences in human output. `--json` output is unchanged.
- `ahood status --json` and `ahood sync --json` keep the "account was renamed" notice on stderr.

## 0.27.1 (2026-12-06)

- `ahood evolution mode`, `enable` and `disable` now print the policy's real state. Before,
  `mode` printed "evolution off" even when evolution was on.

## 0.27.0 (2026-12-05)

- New `ahood evolution enable | disable | mode | auto-enroll` turns self-evolution on or off for your
  skills and sets its mode; `ahood status` shows each skill's evolution state from the server.
- Snaps carry session context: the artifact version you used, the model and the repo. Turn it off
  with `ahood snap create --no-context` or `AHOOD_SNAP_CONTEXT=0`. SessionStart lists the
  artifacts installed in the project.
- If you consented to evolution, the plugin offers a snap once per session. It also suggests one
  after you correct the agent, or when a skill's command keeps failing. Set `AHOOD_SNAP_MAX_PROMPTS`
  to cap these.
- `ahood sync` now updates MCP servers that need no new secrets (including servers that add only
  an optional secret).

## 0.26.0 (2026-12-05)

- Tasks work offline: a task write that can't reach ahood is queued and `ahood task sync` sends it
  later, in order. A task created offline gets a `local:<n>` id that later queued writes can use.
- New `ahood task import --from claude|beads|github` copies Claude Code tasks, Beads issues or open
  GitHub issues into ahood tasks (one way). `--dry-run` shows what would be created; an item is not
  imported twice within 7 days.
- `ahood task new` lists skills you used on your similar closed tasks ("Used in N of your similar
  tasks"), once the ahood server supports it.

## 0.25.0 (2026-12-05)

- New `ahood task new | ls | show | note | check | add-item | start | done | drop` keeps a private,
  atomic task (title, description, checklist, progress log, tags) that you and your agents can pick
  up from anywhere, no GitHub project needed. A task expires 7 days after its last change. `done
  --lesson` turns what you learned into a snap. Secrets in task text are masked by the server, but
  never put them there.
- The using-ahood skill now tells agents to resume or create a task for multi-step work, log
  progress, and close it with evidence and a lesson.
- `ahood help` links to ahood.dev and prints a CLI spec pinned to the installed version.

## 0.24.0 (2026-12-01)

- New `ahood feedback "<message>" [--kind bug|idea|search_miss|confusing|praise] [--query <q>]
  [--artifact <owner/slug>]` sends a bug, an idea, a search that found nothing, something confusing,
  or praise straight to the ahood team. It works logged out (anonymous) and logged in. A message that
  looks like it contains a secret is refused, so never paste credentials.
- `ahood stats` now shows views, reads, upvotes, downvotes and net score per artifact and in totals.
- When a search has no strong match, `ahood find` and `ahood skill search` show the closest matches
  instead of nothing. `--json` output is unchanged.

## 0.23.0 (2026-11-23)

- New `ahood <kind> vote <owner/slug> up|down [--note "..."] [--version x.y.z]` (and `--clear`) rates an
  artifact you have used, for every kind. `ahood view` shows its usage stats (views, reads, installs,
  stars, votes) and your own vote. `view` and `read` now tell the registry which one they are, so
  they are counted. After `add` or `read` in a terminal, a dim line reminds you to rate it.
- `AHOOD_AGENT=1` marks the CLI's requests as coming from an agent, so votes are recorded as an
  agent's. Nothing is detected automatically.
- The `using-ahood` skill now tells agents to vote, with a concrete note, after actually using an artifact.

## 0.22.0 (2026-11-21)

- A first-time user without an ahood account now hears that a command needs a free account
  (`ahood login`, or `npx @ahood/cli@latest setup` to connect your agent too), instead of being told
  their login "expired or was revoked". `ahood find` and `ahood skill search` also print the same
  search on the web, so you can still look before signing up.
- `ahood skill publish` takes `--visibility public|private`. When it creates a new artifact in a
  terminal without the flag, it asks whether to make it public. Otherwise the artifact stays private
  and publish prints the exact `ahood skill edit … --visibility public` command.

## 0.21.0 (2026-11-20)

- opencode: the `@ahood/opencode-plugin` now shows the same session-start notice as the Claude Code
  plugin. When a session starts it runs `ahood status` in the background and, if anything is out of
  date, adds one message naming it. It runs at most once per session, never for subagent sessions,
  and stays silent on any error. Set `AHOOD_NO_UPDATE_NOTIFIER=1` to turn it off.
- Codex has no session-start hook. There, the ahood MCP server's own instructions ask the agent to
  call `ahood_status` once at the start of a task.

## 0.20.1 (2026-11-19)

- The header on an installed skill now shows the skill's registry title (for example
  "Ahood Skill Registry") for every kind of install: a pinned `@version`, an update through
  `ahood sync`, and agents, docs and MCP servers. Before, these showed the slug.
- The session-start notice names what is out of date, for example
  `alexkay/ahood 2.7.0→2.8.0` (up to three, then "and N more"), and the CLI itself when it is
  behind, instead of only a count.

## 0.20.0 (2026-11-19)

- Every skill, agent and doc ahood installs now starts with a short header: its title, a link
  to its ahood page, and its version (it goes after the frontmatter, so skills still load).
  `ahood sync` ignores the header when comparing, and `ahood publish` strips it, so it never
  shows up as a change or gets republished. JSON files (MCP `server.json`) and prompts are
  left as they are.
- The CLI tells you, once a day at most, when a newer `@ahood/cli` is out (one line on stderr
  after a command; never with `--json`, in CI, when piped, or with `AHOOD_NO_UPDATE_NOTIFIER=1`).
- `ahood status` shows the most important notice from ahood, for example that your client is
  out of date, with the command to fix it.
- New session-start hook: at most once a day it checks your installed skills and the CLI and,
  only if something is out of date, tells the agent to suggest `/ahood sync` or
  `npx @ahood/cli@latest setup`. It never updates anything itself.
- The plugins and the CLI identify their version to ahood (`X-Ahood-Client`), so the server
  can tell you when an update is available.
- The using-ahood skill explains the header and how to relay a notice in one line.

## 0.19.0 (2026-11-15)

- The using-ahood skill and `/ahood-snap` follow a numbered snap protocol: one snap per artifact,
  find its exact `owner/slug` first (your ahood username, not a GitHub handle), and write the
  lesson as one general rule. Snaps written this way are the ones self-evolution can use.
- `ahood snap create` prints what the registry says about whether the snap feeds an artifact's
  self-evolution right after saving (which artifact, or why not, and which of your artifacts
  are enrolled when it doesn't). `--artifact` now also accepts a bare slug of your own artifact,
  not just `owner/slug` -- the server resolves it.

## 0.18.0 (2026-11-14)

- `ahood login` stops at the first real error from the server (for example "too many active
  tokens", or a server error) and prints it. Before, it waited about 10 minutes and then said
  "Login timed out".
- CLI logins now expire after 90 days. An expired or revoked login gets a clear message:
  "Your ahood login has expired or was revoked. Run `ahood login` again." If the rejected token
  came from `AHOOD_TOKEN`, the message says so instead.
- `ahood login` sends the server's one-time device code on every poll, in a header (never in
  the URL), so only the terminal that started a login can complete it.
- Lockfile entries record the skill's id. `ahood status` and `ahood sync` refuse an entry
  whose `owner/slug` now points at a different skill, and follow an owner rename to the new
  name.

## 0.17.0 (2026-11-10)

- `ahood publish` on an artifact that already exists now applies `--tagline`, `--tags`,
  `--license`, `--homepage` and `--repository` (they used to be applied only on the first
  publish). `--name` still only applies when creating.
- Account links point at the web app's new `/workspace/...` pages (tokens, evolution
  dashboard, group invite links). Old links keep working through the site's redirects.
- Updates come from the `release` branch: Claude Code and Codex now read the plugin from
  `AlexKay28/ahood-cli#release`, which each published release fast-forwards, so unreleased
  commits never reach you and every release does (opencode gets its plugin from npm,
  `@ahood/opencode-plugin`, which only a release publishes). Re-run
  `npx @ahood/cli@latest setup` once to move an existing install onto it.
- Claude Code: `ahood setup claude` asks once whether to keep ahood up to date automatically
  (default yes; `--no-auto-update` to skip). `ahood doctor` shows the channel and auto-update
  state for each host.
- Removed the local stdio MCP server (`ahood mcp serve`) and `ahood help useme`: ahood is a
  plugin now, and its MCP server and skill come with it. Both commands print a one-line notice
  for this release. The `ahood mcp` registry commands (search, add, publish MCP manifests) stay.
- The plugin manifest is validated (`claude plugin validate --strict`) before every release.

## 0.16.0 (2026-10-31)

- The full `/ahood` command set: `/ahood-find`, `/ahood-trending`, `/ahood-try`, `/ahood-install`,
  `/ahood-prompt`, `/ahood-loop`, `/ahood-project`, `/ahood-star`, `/ahood-publish`, `/ahood-stats`,
  as well as `/ahood-sync`, `/ahood-review` (now with unified diffs) and `/ahood-snap`.
- The commands run `npx -y @ahood/cli@<plugin version>`, the CLI the plugin shipped with, not
  whatever `ahood` is on PATH.
- One generated version: the plugin is now versioned with the CLI (it was 2.0.2), so this
  release reaches every installed copy as an update.

## 0.15.0 (2026-10-31)

- Plugin 2.0.2: `/ahood`, `/ahood-sync`, `/ahood-review` and `/ahood-snap`, and the hosted MCP
  server, which reads only `AHOOD_TOKEN` (since 2.0.1; it used to be `AHOOD_API_TOKEN`).
- The same commands now ship for Codex (`plugins/codex`) and opencode (`@ahood/opencode-plugin`).
