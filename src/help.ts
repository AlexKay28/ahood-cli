// Canonical command list for terminal --help output, and the single source
// for its two generated copies: README.md's table (scripts/sync-readme.mjs)
// and commands.json (scripts/emit-commands-json.mjs, shipped in the npm
// package), which the ahood website's /docs command list is generated from
// (AlexKay28/ahood#995). After changing anything here run `npm run
// sync-readme` and `npm run emit-commands`; CI fails on either being stale.
//
// The command surface is split into two tiers, gh-style:
//   - TOP_LEVEL_COMMANDS_HELP: account/auth-scoped commands that stay flat
//     (login, logout, whoami, token, completion) -- same reasoning
//     `gh auth login` isn't `gh account login`.
//   - SKILL_COMMANDS_HELP: every registry verb, reached as `ahood skill
//     <verb>` -- legacy and cross-kind in this release (ahood-cli#172).
//   - AGENT_COMMANDS_HELP / MCP_COMMANDS_HELP: the same verbs, kind-scoped,
//     generated from one template (registryCommandsHelp).
//   - GROUP_COMMANDS_HELP / SNAP_COMMANDS_HELP: the other entity nouns.
//
// `summary` is a genuinely one-sentence blurb used only by the top-level
// `ahood --help` / `ahood skill --help` listings. `desc` is the full
// (possibly multi-sentence) description rendered in full by `ahood help
// <command>` / `ahood skill <verb> --help`. Keep `summary` self-contained --
// it must not depend on the reader having also seen `desc`.
import { KINDS, type CliKind } from "./kind-info.js";
import { CLI_VERSION } from "./version.js";

export type CommandHelp = { usage: string; summary: string; desc: string; flags?: string[]; examples?: string[] };

// `ahood evolution`'s verb forms: the one help entry's usage is composed from
// them, and evolution.ts reads each verb's usage line here (evolutionUsage),
// so the two cannot drift (ahood-cli#250/#280).
const EVOLUTION_FORMS = {
  enable: "enable <owner/slug> [--give-consent]",
  disable: "disable <owner/slug>",
  mode: "mode <owner/slug> [--promotion review|automatic] [--probes off|shadow|gate] [--yes|-y]",
  "auto-enroll": "auto-enroll on|off [--give-consent]",
} as const;

export function evolutionUsage(verb?: keyof typeof EVOLUTION_FORMS): string {
  return verb === undefined ? "Usage: ahood evolution [--json]" : `Usage: ahood evolution ${EVOLUTION_FORMS[verb]} [--json]`;
}

// `ahood track`'s verb forms, composed into its one help entry and read back by
// track.ts for each verb's usage line, like EVOLUTION_FORMS above (ahood#2139).
const TRACK_FORMS = {
  status: "status",
  enable: "enable --local [--consent] [--no-capture]",
  preview: "preview",
  pause: "pause",
  resume: "resume",
  disable: "disable [--delete-data]",
  connect: "connect [--consent] [--discard-queued]",
} as const;

export function trackUsage(verb?: keyof typeof TRACK_FORMS): string {
  return verb === undefined ? "Usage: ahood track [--json]" : `Usage: ahood track ${TRACK_FORMS[verb]} [--json]`;
}

const ACTIVITY_FORMS = { overview: "", show: "show <event_id>" } as const;

export function activityUsage(verb: keyof typeof ACTIVITY_FORMS = "overview"): string {
  return `Usage: ahood activity${ACTIVITY_FORMS[verb] ? ` ${ACTIVITY_FORMS[verb]}` : ""} [--json]`;
}

export const TOP_LEVEL_COMMANDS_HELP: CommandHelp[] = [
  {
    usage: "ahood login",
    summary: "Device-code browser login, stores a token locally.",
    desc: "Device-code browser login, stores a token locally.",
  },
  {
    usage: "ahood logout [--json]",
    summary: "Removes the stored token.",
    desc: "Removes the stored token.",
    flags: ["--json    Emit {logged_out} instead of prose."],
  },
  {
    usage: "ahood whoami [--json]",
    summary: "Reports whether your stored token still authenticates.",
    desc: "Reports whether your stored token still authenticates.",
    flags: [
      "--json    Emit {authenticated, mode, ...profile} instead of prose; a failed check adds {error, exit_code}. " +
        "While the profile is missing it carries profile_status (provisioning|not_found); profileStatus is a deprecated alias.",
    ],
  },
  {
    usage: "ahood token create <name> [--json]|list [--json]|revoke <id> [--yes] [--json]",
    summary: "Manage personal API tokens.",
    desc:
      "Manage personal API tokens. All three subcommands require an existing browser-backed session -- a CLI " +
      "session authenticated with a bearer token can't manage tokens end-to-end; use /workspace/settings/tokens in the " +
      "browser instead.",
    flags: [
      "--yes, -y    (revoke only) Skip the confirmation prompt and revoke immediately.",
      "--json       create: emit the new token's object, raw `token` included (shown only this once). list: emit the raw " +
        "token objects. revoke: emit {id, revoked}; needs --yes, since JSON mode never prompts.",
    ],
    examples: [
      "ahood token create ci-runner",
      "ahood token create ci-runner --json",
      "ahood token list --json",
      "ahood token revoke <id>",
      "ahood token revoke <id> --yes",
    ],
  },
  {
    usage: "ahood status [--json] [--no-evolution]",
    summary: "Show every install on this machine against the registry: updates, pins, and evolution on your own artifacts.",
    desc:
      "Reads ~/.ahood/installed.json (every install `ahood <kind> add` has made on this machine, in any project; " +
      "AHOOD_INSTALLED_FILE overrides the path) and asks the registry (POST /api/v1/me/status) for each " +
      "artifact's latest version. Prints installed vs latest, whether an update is available, pins, and -- on " +
      "artifacts you own -- whether self-evolution is on and how many proposals wait for your review (the evolution " +
      "block lists every artifact you own from the registry, installed here or not). Installs " +
      "recorded only in the current project's .claude/skills.lock.json (from before this file existed) are " +
      "imported on first run. Needs a login (the token's 'read' scope).",
    flags: [
      "--json          Emit {items, plan, ahood, notices, evolution} instead of a table.",
      "--no-evolution  Skip the registry read of your own artifacts' evolution state (faster; evolution is null).",
    ],
    examples: ["ahood status", "ahood status --json"],
  },
  {
    usage: "ahood sync [<owner>/<slug> | <slug> ...] [--yes] [--dry-run] [--json]",
    summary: "Update installs that are behind, showing each one's diff and asking y/N first.",
    desc:
      "For every install `ahood status` reports behind (and not pinned at its version), downloads the new " +
      "version, shows a unified diff against the installed files, and asks y/N per artifact before writing it " +
      "-- never without consent. A pinned install is moved only to its pinned version. The write is the " +
      "ordinary atomic install (`ahood <kind> add`) run in that install's own project, so its project lockfile " +
      "moves with it. With no terminal to ask on, it refuses unless --yes is given. An MCP server is updated " +
      "the same way (env values redacted in its diff) unless the new version needs a secret or required " +
      "variable the installed entry lacks; those are listed with an `ahood mcp update <ref>` hint.",
    flags: [
      "--yes, -y   Accept every update without asking.",
      "--dry-run   Show the diffs, change nothing.",
      "--json      Emit {results} (requires --yes or --dry-run: there is nobody to ask).",
    ],
    examples: ["ahood sync", "ahood sync alice/pdf-tools --dry-run", "ahood sync --yes --json"],
  },
  {
    usage: "ahood pin <owner>/<slug>[@version] [--json]",
    summary: "Hold an install at one version so `ahood sync` never moves it past that.",
    desc:
      "Pins every install of <owner>/<slug> on this machine at <version> (default: the version installed now), " +
      "in ~/.ahood/installed.json. `ahood sync` skips a pinned install, or offers to move it to the pinned " +
      "version if it is on another one.",
    flags: ["--json    Emit {owner, slug, installs} instead of prose."],
    examples: ["ahood pin alice/pdf-tools", "ahood pin alice/pdf-tools@1.2.0"],
  },
  {
    usage: "ahood unpin <owner>/<slug> [--json]",
    summary: "Remove a pin so `ahood sync` offers the latest version again.",
    desc: "Removes the pin `ahood pin` set on every install of <owner>/<slug> on this machine.",
    flags: ["--json    Emit {owner, slug, unpinned} instead of prose."],
    examples: ["ahood unpin alice/pdf-tools"],
  },
  {
    usage: "ahood review [show <id> | approve <id> [--version <semver>] | reject <id>] [--limit <n>] [--json]",
    summary: "List the self-evolution proposals waiting for your review with their diffs, and approve or reject them.",
    desc:
      "Bare `ahood review` lists your pending enhancement proposals across all your artifacts (GET " +
      "/api/v1/me/proposals) with their evidence: checks, sandbox and probe results, risk findings, the review " +
      "window and why automatic mode held it. In a terminal it then shows each proposal's unified diff (GET " +
      "/api/v1/enhancements/candidates/<id>/diff, the diff the web owner panel shows) and asks " +
      "approve/reject/skip/quit; piped, it only lists. `ahood review show <id>` prints one proposal with its " +
      "diff. `ahood review approve <id>` publishes the proposal as a new version (--version " +
      "when it needs one chosen) and `ahood review reject <id>` discards it -- the same decision as the web " +
      "owner panel. Listing needs the token's 'read' scope; the diff and deciding need its 'publish' scope.",
    flags: [
      "--version <semver>  (approve) The version to publish; default is the suggested next patch.",
      "--limit <n>         (list) One page of at most n (1-100) instead of the whole queue.",
      "--json              Emit the API response; each proposal carries its `diff` ({files, unchanged_binaries, truncated}, null with `diff_error` when unreadable).",
    ],
    examples: ["ahood review", "ahood review show <id>", "ahood review --json", "ahood review approve <id>", "ahood review reject <id>"],
  },
  {
    usage:
      `ahood evolution [${Object.values(EVOLUTION_FORMS).join(" | ")}] [--json]`,
    summary: "Enrol your artifacts in self-evolution, set their modes, and see where each one stands.",
    desc:
      "Bare `ahood evolution` lists your enrolled artifacts from the registry (not from this machine's installs): " +
      "promotion mode, evidence probes, pending proposals, latest version and, when the registry gives a token the " +
      "trend, versions evolved and cost over 13 weeks. `enable`/`disable` switch one artifact's evolution " +
      "(PATCH /api/v1/skills/<owner>/<slug>/enhancement); enabling needs your one-time owner consent, which " +
      "`--give-consent` grants. `mode` sets promotion (`review` = you approve each version, `automatic` = publish " +
      "without review, which needs probes at `gate` and asks you to confirm or pass --yes) and evidence probes " +
      "(`off|shadow|gate`; shadow and gate need Pro). `auto-enroll on|off` sets whether new artifacts are enrolled " +
      "automatically (POST /api/v1/enhancements/consent); it never grants consent unless you pass --give-consent. " +
      "Refusals such as probes_required, automatic_requires_gate or consent_required exit 2 with what to run next. " +
      "Reading needs the token's 'read' scope; changing settings needs 'publish'.",
    flags: [
      "--promotion <review|automatic>  (mode) Who approves new versions.",
      "--probes <off|shadow|gate>       (mode) How much evidence a proposal needs.",
      "--yes, -y                        (mode) Confirm --promotion automatic without a prompt; required with --json.",
      "--give-consent                   (enable, auto-enroll) Grant the one-time owner consent first.",
      "--json                           Emit the result (or {plan, auto_enroll, artifacts, not_enrolled, trend_available}) as JSON.",
    ],
    examples: [
      "ahood evolution",
      "ahood evolution enable alice/pdf-tools",
      "ahood evolution mode alice/pdf-tools --probes gate --promotion automatic --yes",
      "ahood evolution auto-enroll on",
    ],
  },
  {
    usage: `ahood track [${Object.values(TRACK_FORMS).join(" | ")}] [--json]`,
    summary: "Opt in to activity tracking for this project (OpenCode, Claude Code, Codex CLI), local or synced to your account: status, consent, preview, connect, pause and removal.",
    desc:
      "Local activity tracking keeps a metadata-only record of what your coding agents do in one project -- sessions, " +
      "turns, which kind of tool ran (test, lint, build, file change, other), whether it failed, durations, token and " +
      "cost counts -- in append-only files under ~/.config/ahood/tracker/ (mode 0600). It never records prompts, replies, " +
      "commands, file paths or contents, command output, error text or environment values, and in this mode nothing is " +
      "uploaded. It is off until you turn it on, per project and per device; a project is the git toplevel of the " +
      "current directory. Bare `ahood track` is `status`: the mode, this project, consent, paused or not, the queue size " +
      "and what was dropped. `enable --local` records your consent (a terminal asks you to type yes; with --json or no " +
      "terminal it needs an explicit --consent, and a generic --yes or -y never enables tracking), and sets up capture in " +
      "the coding agents it finds (each file it edits is backed up). OpenCode: it adds the @ahood/opencode-plugin " +
      "plugin to opencode's global config, and the plugin only records sessions in projects you enabled (it works once " +
      "that package version is published). Claude Code: it adds 12 asynchronous hooks to this project's " +
      ".claude/settings.local.json, which exit at once without your consent. Codex CLI: it adds five hooks to " +
      "$CODEX_HOME/hooks.json (~/.codex/hooks.json by default), all running one script that does nothing in a project you " +
      "did not enable; Codex skips hooks until you trust them, so the first run asks twice -- trust the folder, then " +
      "\"Hooks need review\": Review, Trust all -- and `status` says \"installed not trusted\" until you have. " +
      "--no-capture records consent only and changes no agent's configuration. " +
      "`disable` removes only what `enable` added; `status` and `doctor` say whether capture is installed and firing. `preview` prints the " +
      "exact fields one event carries, from a synthetic sample, and writes nothing. `pause`/`resume` stop and restart " +
      "recording. `disable` withdraws consent for this project only and keeps what was queued; add --delete-data to " +
      "remove this project's queued events too. `connect` turns local tracking into syncing: it shows the destination " +
      "account, this device, the project and the exact fields that will be sent, asks for consent of its own (a terminal " +
      "asks you to type yes; with --json or no terminal it needs --consent, and --yes never suffices), runs a browser " +
      "device flow for a credential that can only upload activity, and stores it separately from your CLI login (mode " +
      "0600 under the tracker folder). A background worker, started by the first recorded event and stopped when idle, " +
      "uploads in batches: failures, questions to you and session ends at once, the rest every 10 seconds, with a " +
      "heartbeat every 30 seconds while a session is active. What was recorded before `connect` stays on this machine. " +
      "`pause` stops recording and uploading immediately and drops what had not been uploaded; `disable` also deletes the " +
      "credential. A server without the upload route is reported as unavailable and nothing is lost.",
    flags: [
      "--local         (enable) Local-only mode: nothing leaves this machine. The only mode so far.",
      "--consent       (enable, connect) Give the consent explicitly, without a prompt; required with --json or when there is no terminal.",
      "--no-capture    (enable) Record consent only: do not set up capture in the coding agents found on this machine.",
      "--delete-data   (disable) Also delete this project's queued events.",
      "--discard-queued (connect) Drop unsent activity bound to a different account instead of refusing to connect.",
      "--json          Emit the result as one JSON document.",
    ],
    examples: ["ahood track", "ahood track preview", "ahood track enable --local", "ahood track enable --local --consent --json", "ahood track connect", "ahood track connect --consent --json", "ahood track disable --delete-data"],
  },
  {
    usage: `ahood activity [${ACTIVITY_FORMS.show}] [--json]`,
    summary: "Show what local tracking recorded for this project: sessions, checks, failures, plan progress.",
    desc:
      "Reads this project's local queue (see `ahood track`) and projects it with the same deterministic rules the web " +
      "Live view uses: one row per session with its state, harness, tool counts, failed checks, plan progress when a " +
      "plan was reported, and token and cost totals. `ahood activity show <event_id>` prints one recorded event with its " +
      "session. Everything shown is already metadata-only; nothing is fetched from the network. Exits 5 when the event " +
      "is not in the queue.",
    flags: ["--json   Emit {project_id, events, corrupt_lines, sessions, totals} (or {event, session} for show)."],
    examples: ["ahood activity", "ahood activity --json", "ahood activity show evt_1a2b3c"],
  },
  {
    usage: "ahood find [<query>] [--kind <kind>] [--sort rank|downloads|stars|recent|updated] [--limit <n>] [--json]",
    summary: "Find skills, agents, MCP servers, docs, project guides, loops and prompts in the registry.",
    desc:
      "Searches the registry across every kind (GET /api/v1/skills, the same request as `ahood skill search`) and " +
      "prints one line per result: owner/slug, kind, its one-line purpose, stars and downloads. --kind narrows to " +
      "one kind (skill, agent, mcp, doc, project, loop, prompt); --sort picks the order (default: rank, the " +
      "registry's recommended order; downloads for the most installed). The query may be left out when --kind or " +
      "--sort is given, which browses instead of searching. Needs a login.",
    flags: [
      "--kind <kind>   Only this kind: skill, agent, mcp, doc, project, loop or prompt.",
      "--sort <sort>   rank (default), downloads, stars, recent (newly added) or updated.",
      "--limit <n>     At most n results (1-50; the registry's default is 20).",
      "--json          Emit [{ref, owner, slug, kind, name, tagline, stars, downloads, updated_at}].",
    ],
    examples: ['ahood find "paddle webhooks" --kind skill', "ahood find --sort downloads --kind mcp --limit 5", "ahood find pdf --json"],
  },
  {
    usage: "ahood try <owner>/<slug> [--json]",
    summary: "Print an artifact's root document (SKILL.md, AGENT.md, LOOP.md, ...) without installing it.",
    desc:
      "An alias of `ahood skill read`, under the name the /ahood plugin commands use: prints the latest version's " +
      "root document to stdout so an agent can use it once in this session, with nothing installed or written. " +
      "Works for every kind. Plain mode prints the raw content (control sequences stripped in a terminal).",
    flags: ["--json    Emit {version, content, provenance} as a single line instead of the raw content."],
    examples: ["ahood try alice/pdf-tools", "ahood try alice/release-loop --json"],
  },
  {
    usage: "ahood stats [--json]",
    summary: "Show your own artifacts with their views, reads, downloads, stars and votes, the totals, recent activity and self-evolution counts.",
    desc:
      "Lists every artifact you have published (public and private) with views, reads, downloads, stars, upvotes, downvotes and net score, sums them, prints your " +
      "recent activity (GET /api/v1/users/<you>/activity) and how many of your artifacts are evolving and how " +
      "many proposals wait for review (GET /api/v1/enhancements/summary). The evolution dashboard's yield " +
      "numbers need a browser session, so they are not shown here: see https://www.ahood.dev/workspace/my-evolution. " +
      "Needs a login.",
    flags: ["--json    Emit {owner, totals, artifacts, activity, evolution}; totals and each artifact also carry views, reads, upvotes, downvotes and net_score."],
    examples: ["ahood stats", "ahood stats --json"],
  },
  {
    usage: 'ahood feedback "<message>" [--kind bug|idea|search_miss|confusing|praise] [--query <q>] [--artifact <owner/slug>] [--json]',
    summary: "Send feedback (a bug, an idea, a search that found nothing, something confusing, praise) to the ahood team.",
    desc:
      "Sends one message to the ahood team (POST /api/v1/feedback); the CLI version is attached automatically. Works " +
      "logged out (anonymous, rate limited harder) and logged in (a token needs the publish scope). The message is at " +
      "most 4000 characters of plain text; a message that looks like it contains a secret or token is rejected, so " +
      "never paste credentials. --kind defaults to idea; --query records the search that found nothing useful and " +
      "--artifact the owner/slug the feedback is about.",
    flags: [
      "--kind <kind>        bug, idea (default), search_miss, confusing or praise.",
      "--query <q>          For search_miss: the query that found nothing useful.",
      "--artifact <ref>     The artifact the feedback is about, as owner/slug.",
      "--json               Emit {id, kind, sent} instead of prose.",
    ],
    examples: ['ahood feedback "install failed on Windows" --kind bug', 'ahood feedback "no results" --kind search_miss --query "pdf tools"'],
  },
  {
    usage: "ahood setup [claude|codex|opencode] [--remove <harness>] [--yes] [--dry-run] [--store-token|--no-store-token] [--no-auto-update]",
    summary: "Add ahood (MCP server and /ahood commands) to Claude Code, Codex or opencode, or remove it again.",
    desc:
      "With no harness, detects which of Claude Code, Codex and opencode are installed (CLI on PATH or config dir) " +
      "and asks which to set up. Claude Code: installs the ahood plugin the native way -- `claude plugin marketplace " +
      "add AlexKay28/ahood-cli#release` then `claude plugin install ahood@ahood` -- or, when the claude CLI has no `plugin` " +
      "subcommands, prints the /plugin commands to type in a session. Codex: installs the ahood Codex plugin -- " +
      "[marketplaces.ahood] (ref = \"release\") and [plugins.\"ahood@ahood\"] as a marked block in $CODEX_HOME/config.toml (default " +
      "~/.codex), then `codex plugin marketplace upgrade ahood` and `codex plugin add ahood@ahood`. Both hosts read the plugin from the " +
      "`release` branch, which moves only when a version is released; an install from main or a tag is moved over. " +
      "Claude Code updates a third-party plugin in the background only when told to, so setup asks once \"Keep ahood " +
      "up to date automatically?\" (default yes; --yes means yes) and sets autoUpdate on the ahood marketplace in " +
      "~/.claude/settings.json; Codex and opencode update on their own. " +
      "opencode: adds " +
      "mcp.servers.ahood to the global opencode.json(c) and lists the @ahood/opencode-plugin package, which brings the " +
      "/ahood commands. Not logged in? It offers `ahood login` first. Every MCP entry reads its token from $AHOOD_TOKEN " +
      "unless you let setup store the token in that harness's own " +
      "config -- an [mcp_servers.ahood] in the Codex block that replaces the plugin's, the opencode MCP entry, or env.AHOOD_TOKEN in ~/.claude/settings.json -- which " +
      "it asks about per harness (--store-token says yes up front; --yes alone does not store it). A file setup " +
      "creates for the token is 0600; an existing one other users can read is tightened only on a separate yes. " +
      "The token is never printed, and backups have it redacted. Only ahood's own entries are ever added or changed; a file is backed up to " +
      "<file>.ahood-backup-<timestamp> before it is edited, a re-run with nothing to change writes nothing, and a " +
      "malformed config or a same-named entry of yours is refused untouched. --remove takes out only ahood's " +
      "entries and keeps the backups.",
    flags: [
      "--remove <harness>  Remove ahood's entries from that harness instead.",
      "--yes               Apply without asking.",
      "--dry-run           Print what would change; write and run nothing.",
      "--store-token       Store the ahood token in each harness's config (no question asked).",
      "--no-store-token    Never store it; the configs name $AHOOD_TOKEN (a token setup stored is taken out).",
      "--no-auto-update    Do not ask about, or turn on, Claude Code's background plugin updates.",
    ],
    examples: ["ahood setup", "ahood setup codex --dry-run", "ahood setup opencode --yes", "ahood setup --remove codex"],
  },
  {
    usage: "ahood doctor [--offline] [--json]",
    summary: "Check each harness's ahood setup, the MCP server, your login and the CLI version.",
    desc:
      "For Claude Code, Codex and opencode: whether it is installed, whether ahood's config is in place and " +
      "current, and -- for each one set up -- whether the ahood MCP server answers. Also checks that you are logged " +
      "in (`ahood whoami`) and whether a newer @ahood/cli is on npm. Exits 1 when a harness that is set up is " +
      "broken (partial or unreadable config, or the MCP server unreachable); warnings exit 0.",
    flags: [
      "--offline  Skip every network check (MCP probe, token check, npm latest).",
      "--json     Emit the report as JSON.",
    ],
    examples: ["ahood doctor", "ahood doctor --offline"],
  },
  {
    usage: "ahood completion <bash|zsh|fish>",
    summary: "Print a shell completion script for the command names.",
    desc: "Print a shell completion script for the command names.",
    examples: ["ahood completion bash >> ~/.bashrc"],
  },
];

export const SKILL_COMMANDS_HELP: CommandHelp[] = [
  {
    usage: "ahood skill search <query> [--json] [--limit <n>]",
    summary: "Search published skills.",
    desc: "Search published skills.",
    flags: [
      "--json        Emit the raw skill objects instead of formatted lines.",
      "--limit <n>   Cap the number of results.",
    ],
    examples: ["ahood skill search pdf-tools", "ahood skill search pdf-tools --json"],
  },
  {
    usage: "ahood skill view <owner>/<skill> [--json] [--web]",
    summary:
      "Show a single skill's details -- tags, license, homepage, repository, dates, and more -- without installing it (alias: ahood skill show).",
    desc: "Show a single skill's details (tags, license, homepage, repository, dates, etc.) without installing it. Alias: ahood skill show.",
    flags: [
      "--json   Emit the raw skill object instead of formatted lines.",
      "--web    Open the skill's page in your browser instead of printing; the URL is always printed too (with --json, emits {\"url\"} and opens nothing).",
    ],
  },
  {
    usage: "ahood skill read <owner>/<skill> [--json]",
    summary: "Print a skill's full SKILL.md content, without installing it.",
    desc:
      "Print a skill's full SKILL.md content (the prompt itself) without installing it via `ahood skill add`. " +
      "Plain mode prints the raw content verbatim to stdout -- no formatting, no labels -- so it's safe to pipe " +
      "into a file or another tool.",
    flags: [
      "--json    Emit {version, content, provenance} as a single line instead of the raw content; `content` is exactly " +
        "what the registry stores, and `provenance` ({title, owner, slug, version, url}) says where it came from.",
    ],
    examples: ["ahood skill read alice/pdf-tools", "ahood skill read alice/pdf-tools --json"],
  },
  {
    usage: "ahood skill versions <owner>/<skill> [--json]",
    summary: "List a skill's published-version history -- version, changelog, size, and publish date.",
    desc: "List a skill's published-version history: version, changelog, size, and publish date. Most-recent first.",
    flags: ["--json    Emit the raw version objects instead of formatted text."],
  },
  {
    usage: "ahood skill diff <owner>/<skill> <versionA> <versionB> [--json]",
    summary: "Show what changed between two published versions -- a SKILL.md diff plus an added/removed/changed file summary.",
    desc:
      "Show what changed between two published versions of a skill: a unified diff of SKILL.md's content, plus a " +
      "summary of which files were added or removed based on the two versions' manifests (a common file's content " +
      "can only be confirmed changed for SKILL.md itself, since manifests don't carry per-file checksums). Both " +
      "versions must be explicit semver -- \"latest\" isn't accepted, since it could silently mean two different " +
      "things if a new version is published between resolving each side.",
    flags: ["--json    Emit {skillmd_diff, manifest: {added, removed, changed}} instead of formatted text."],
    examples: ["ahood skill diff alice/pdf-tools 1.0.0 1.1.0", "ahood skill diff alice/pdf-tools 1.0.0 1.1.0 --json"],
  },
  {
    usage: "ahood skill list [--json]",
    summary: "List your own skills, public and private.",
    desc: "List your own skills, public and private.",
    flags: ["--json    Emit the raw skill objects instead of formatted lines."],
  },
  {
    usage: "ahood skill add <owner>/<skill>[@version] [--json]",
    summary: "Install a skill into .claude/skills/, pinned in the lockfile.",
    desc:
      "Install a skill into .claude/skills/, pinned in the lockfile. An artifact published with --kind agent " +
      "installs instead as a single file at .claude/agents/<owner>@<skill>.md (Claude Code's own subagent " +
      "loader scans .claude/agents/*.md as flat files), not a .claude/skills/ directory. An artifact published " +
      "with --kind mcp installs by merging an entry into .mcp.json instead, prompting for any secret " +
      "environment variables its server.json declares that aren't already set in your shell. Every variable " +
      "taken from your shell is named on stderr (never its value); a name that looks like a credential is " +
      "handled as a secret whatever the manifest declares, and AHOOD_TOKEN is never copied from your shell. " +
      "A doc or project " +
      "guide is refused here; install it with `ahood doc add` or `ahood project add`.",
    flags: [
      "--json    Emit {owner, skill, version, kind, installed_path}; progress lines go to stderr. Never prompts: an " +
        "mcp server's required secret must already be exported.",
    ],
    examples: ["ahood skill add alice/pdf-tools", "ahood skill add alice/pdf-tools@1.2.0", "ahood skill add alice/pdf-tools --json"],
  },
  {
    usage: "ahood skill remove <owner>/<skill> [--yes] [--json]",
    summary: "Uninstall and unpin a skill (local only, prompts for confirmation unless --yes is passed).",
    desc:
      "Uninstall and unpin (local only). Prompts for confirmation unless --yes is passed. For an mcp-kind install, " +
      "also deletes its .mcp.json entry as long as it still matches what ahood last installed there -- a hand-edited " +
      "or unverifiable entry is left in place and warned about instead of being silently touched.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {owner, skill, removed, mcp_entry} (mcp_entry: none|removed|left|unchecked). Needs --yes: JSON mode never prompts.",
    ],
  },
  {
    usage: "ahood skill edit <owner>/<skill> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--visibility public|private] [--homepage <url>] [--repository <url>] [--json]",
    summary: "Update a skill you own, changing only the flags you pass.",
    desc:
      "Update a skill you own. Only the flags you pass are changed. Every flag also accepts " +
      "the --flag=value form (e.g. --tagline=--fast and cheap), needed when a value itself starts with --.",
    flags: [
      "--tagline <text>              Short one-line description.",
      "--tags <comma,separated>      Replaces the skill's tag list.",
      "--license <id>                An SPDX license identifier, e.g. MIT.",
      "--visibility public|private   Who can see and install the skill.",
      "--homepage <url>              The skill's homepage URL.",
      "--repository <url>            The skill's source repository URL.",
      "--json                        Emit the updated skill: {owner, skill, slug, tagline, license, visibility, tags, ...}.",
    ],
    examples: ['ahood skill edit alice/pdf-tools --tagline "Merge and split PDFs"'],
  },
  {
    usage: "ahood skill unpublish <owner>/<skill>[@version] [--yes] [--json]",
    summary:
      "Delete a skill from the registry for every consumer, or yank a single version, not just your local install (prompts for confirmation unless --yes is passed).",
    desc:
      "Without @version: delete a skill from the registry for every consumer (not just your local install). " +
      "With @version (e.g. alice/foo@1.2.3): yank that single version instead of deleting the whole skill -- " +
      "it is marked yanked, not removed. Existing lockfile pins still resolve and verify against it, but new " +
      "installs are warned off it. Prompts for a typed \"yes\" unless --yes is passed.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {owner, skill, unpublished}, or {owner, skill, version, yanked} for a single version. Needs --yes: JSON mode never prompts.",
    ],
  },
  {
    usage: "ahood skill star <owner>/<skill> [--json]",
    summary: "Star a skill.",
    desc: "Star a skill.",
    flags: ["--json    Emit {owner, skill, starred} instead of prose."],
  },
  {
    usage: "ahood skill unstar <owner>/<skill> [--json]",
    summary: "Remove your star from a skill.",
    desc: "Remove your star from a skill.",
    flags: ["--json    Emit {owner, skill, starred} instead of prose."],
  },
  {
    usage: "ahood skill vote <owner>/<skill> up|down|--clear [--note <text>] [--version <x.y.z>] [--json]",
    summary: "Vote a skill up or down after using it, or clear your vote with --clear.",
    desc:
      "Rate a skill you have actually used: up if it worked, down if it was wrong or misleading, ideally with a concrete --note. " +
      "You can vote only after installing or reading it (or starring it), and not on your own artifacts. One vote per account; voting again changes it. " +
      "`ahood skill vote <owner>/<skill> --clear` removes your vote. Needs a token with the publish scope. " +
      "Set AHOOD_AGENT=1 when an agent runs the CLI so the vote is recorded as an agent's.",
    flags: [
      "--note <text>       Why (max 500 characters); only the artifact's owner sees it.",
      "--version <x.y.z>   The version you evaluated (default: the latest).",
      "--clear             Remove your vote instead of casting one.",
      "--json              Emit {value, upvotes, downvotes}.",
    ],
    examples: ['ahood skill vote alice/pdf-tools up --note "merged 40 PDFs without errors"', "ahood skill vote alice/pdf-tools --clear"],
  },
  {
    usage: "ahood skill share <owner>/<skill> --group <group> [--json]",
    summary: "Share a skill you own with a group, without changing its public/private visibility.",
    desc:
      "Share a skill you own with a group. Sharing is additive -- it doesn't change the skill's own " +
      "public/private visibility, it just makes it visible to everyone in the group too. You must own the " +
      "skill and already be a member of the target group.",
    flags: ["--group <group>   The group's slug (from `ahood group list`).", "--json            Emit {owner, skill, group, shared} instead of prose."],
    examples: ["ahood skill share alice/pdf-tools --group design-team"],
  },
  {
    usage: "ahood skill unshare <owner>/<skill> --group <group> [--json]",
    summary: "Stop sharing a skill you own with a group.",
    desc: "Stop sharing a skill you own with a group. Does not affect the skill's own visibility.",
    flags: ["--group <group>   The group's slug.", "--json            Emit {owner, skill, group, shared} instead of prose."],
    examples: ["ahood skill unshare alice/pdf-tools --group design-team"],
  },
  {
    usage: "ahood skill init [name] [--json]",
    summary: "Scaffold a new skill folder with a minimal, valid SKILL.md.",
    desc:
      "Scaffold a new skill folder with a minimal, valid SKILL.md. Creates ./<name>/SKILL.md if a name is given, " +
      "or ./SKILL.md in the current directory otherwise. Refuses to overwrite an existing SKILL.md at the target path.",
    flags: ["--json    Emit {kind, name, path} instead of prose; the next-step hints go to stderr."],
    examples: ["ahood skill init pdf-tools", "ahood skill init"],
  },
  {
    usage:
      "ahood skill publish <owner>/<skill>@<version> [--path <dir>] [--kind skill|agent|mcp|doc|project|loop|prompt] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--visibility public|private] [--json]",
    summary:
      "Publish a new version of a skill, agent, mcp server manifest, doc, project guide, loop, or prompt from a folder containing SKILL.md, AGENT.md, server.json, DOC.md, PROJECT.md, LOOP.md, or PROMPT.md, creating the skill first if it doesn't already exist.",
    desc:
      "Publish a new version of a skill, agent, mcp server manifest, doc, project guide, loop, or prompt from a folder containing SKILL.md, AGENT.md, server.json, DOC.md, PROJECT.md, LOOP.md, or PROMPT.md. If the artifact " +
      "doesn't exist yet, this creates it first -- pass --name to set its display name, and --kind agent, --kind mcp, --kind doc, --kind project, --kind loop, or --kind prompt if " +
      "publishing an AGENT.md, server.json, DOC.md, PROJECT.md, LOOP.md, or PROMPT.md (auto-detected from the folder contents when only one of SKILL.md/AGENT.md/server.json/DOC.md/PROJECT.md/LOOP.md/PROMPT.md is present). " +
      "A PROMPT.md is checked locally before anything is uploaded: an undeclared {{key}}, or a declared input the body never uses, is refused with an error naming the key. " +
      "--name is required when creating (it has no update path -- use a new publish with the right --name once, or " +
      "rename isn't supported); --tagline/--tags/--license/--homepage/--repository apply whether this creates the " +
      "artifact or publishes a new version of one that already exists. " +
      "Processing happens server-side after upload; this command polls and reports the final published/failed status. " +
      "A new artifact is private until made public: in a terminal publish asks, otherwise it stays private and prints the `ahood skill edit <owner>/<skill> --visibility public` command. " +
      "Every flag also accepts the --flag=value form, needed when a value itself starts with --.",
    flags: [
      "--kind <kind>                 skill, agent, mcp, doc, project, loop, or prompt. Auto-detected from the folder's root doc when omitted.",
      "--name <text>                 Required only when creating the artifact on this publish.",
      "--tagline <text>              Short one-line description. Updated even on a re-publish of an existing artifact.",
      "--tags <comma,separated>      Replaces the tag list. Updated even on a re-publish of an existing artifact.",
      "--license <id>                An SPDX license identifier, e.g. MIT. Updated even on a re-publish of an existing artifact.",
      "--homepage <url>              The artifact's homepage URL. Updated even on a re-publish of an existing artifact.",
      "--repository <url>            The artifact's source repository URL. Updated even on a re-publish of an existing artifact.",
      "--changelog <text>            What changed in this version, shown by `ahood skill versions`.",
      "--visibility public|private   Who can find it. New artifacts are created private; on a terminal, publish asks whether to make a new one public (default no). Pass this to skip the question (scripts, CI). On a re-publish it changes visibility only when given.",
      "--json                        Suppress human progress lines; print one {version,status,...} JSON object on completion (or {error, exit_code} on failure).",
    ],
    examples: [
      "ahood skill publish alice/pdf-tools@1.1.0",
      'ahood skill publish alice/pdf-tools@1.0.0 --name "PDF Tools" --tagline "Merge and split PDFs"',
      "ahood skill publish alice/pdf-tools@1.1.0 --path ./pdf-tools",
    ],
  },
];

// Kind-scoped registry verbs (ahood-cli#172): `ahood agent <verb>` and
// `ahood mcp <verb>` take the same verbs as `ahood skill <verb>`, run by the
// same handlers, but strictly for their own kind -- a target of another kind
// is refused before any side effect. Generated from one template per verb
// rather than hand-copied twice, so the two lists can't drift from each other.
// SKILL_COMMANDS_HELP above stays hand-written: it documents the legacy,
// cross-kind behavior `ahood skill` keeps in this release.
// Placeholders and examples come from the kind table (kind-info.ts KINDS).
function registryCommandsHelp(kind: Exclude<CliKind, "skill">): CommandHelp[] {
  const info = KINDS[kind];
  const n = info.placeholder;
  const p = `ahood ${kind}`;
  const label = info.label;
  const a = info.article;
  const plural = info.plural;
  const doc = info.rootDoc;
  const ex = info.example.slug;
  const kindRefusal = `Refused, before anything else happens, when the target is not ${a} ${label}.`;
  return [
    {
      usage: `${p} search <query> [--json] [--limit <n>]`,
      summary: `Search published ${plural}.`,
      desc: `Search published ${plural} only (the registry's ?kind=${kind} filter). Same output and --json shape as \`ahood skill search\`.`,
      flags: ["--json        Emit the raw result objects instead of formatted lines.", "--limit <n>   Cap the number of results."],
      examples: [`${p} search github`],
    },
    {
      usage: `${p} view <owner>/${n} [--json] [--web]`,
      summary: `Show a single ${label}'s details without installing it (alias: ${p} show).`,
      desc: `Show a single ${label}'s details without installing it. Alias: ${p} show. ${kindRefusal}`,
      flags: ["--json   Emit the raw object instead of formatted lines.", "--web    Open its page in your browser instead of printing; the URL is always printed too (with --json, emits {\"url\"} and opens nothing)."],
    },
    {
      usage: `${p} read <owner>/${n} [--json]`,
      summary: `Print a published ${label}'s ${doc}, without installing it.`,
      desc: `Print the ${doc} of a published ${label} verbatim, without installing it -- read it before you add it. ${kindRefusal}`,
      flags: ["--json    Emit {version, content, provenance} as a single line instead of the raw content."],
      examples: [`${p} read ${ex}`],
    },
    {
      usage: `${p} versions <owner>/${n} [--json]`,
      summary: `List a ${label}'s published-version history.`,
      desc: `List a ${label}'s published-version history: version, changelog, size, and publish date. ${kindRefusal}`,
      flags: ["--json    Emit the raw version objects instead of formatted text."],
    },
    {
      usage: `${p} diff <owner>/${n} <versionA> <versionB> [--json]`,
      summary: `Show what changed between two published versions of ${a} ${label}.`,
      desc: `Show what changed between two published versions, exactly like \`ahood skill diff\`. Both versions must be explicit semver. ${kindRefusal}`,
      flags: ["--json    Emit {skillmd_diff, manifest: {added, removed, changed}} instead of formatted text."],
    },
    {
      usage: `${p} list [--json]`,
      summary: `List your own ${plural}, public and private.`,
      desc:
        `List your own ${plural}, public and private. The registry returns every entry you own; this keeps only the ${kind} ones ` +
        "(an entry with no kind in the response is left out, with a warning on stderr). --json keeps `ahood skill list --json`'s shape.",
      flags: ["--json    Emit the raw objects instead of formatted lines."],
    },
    {
      usage: `${p} add <owner>/${n}[@version] [--json]`,
      summary: `Install ${a} ${label} into ${info.installsTo}, pinned in the lockfile.`,
      desc:
        `Install ${a} ${label} into ${info.installsTo}, pinned in .claude/skills.lock.json. ` +
        (kind === "mcp"
          ? "Prompts for any secret environment variables its server.json declares that aren't already set. Every " +
            "variable taken from your shell is named on stderr (never its value); a name that looks like a credential " +
            "(*_TOKEN, *SECRET*, *_KEY, *PASSWORD*) is handled as a secret whatever the manifest declares, and " +
            "AHOOD_TOKEN is never copied from your shell -- with no terminal to type a value on, that install is refused. "
          : "") +
        `Refused before anything is downloaded or written when the target is not ${a} ${label}.`,
      flags: [
        "--json    Emit {owner, skill, version, kind, installed_path}; progress lines go to stderr." +
          (kind === "mcp" ? " Never prompts: a required secret must already be exported." : ""),
      ],
      examples: [`${p} add ${ex}`, `${p} add ${ex}@1.2.0`],
    },
    {
      usage: `${p} update [<owner>/${n} ...] [--dry-run] [--json]`,
      summary: `Move ${label} pins forward to the latest version.`,
      desc:
        `Move lockfile pins forward to the latest version. With no argument, considers only the installed ${plural} ` +
        `in this project -- other kinds' pins are left alone. A named target that is not ${a} ${label} is refused and counted as a failure.`,
      flags: [
        "--dry-run   Preview current vs. latest version (and the changelog) without installing anything.",
        "--json      With --dry-run, emit structured preview objects instead of a formatted table.",
      ],
    },
    {
      usage: `${p} outdated [<owner>/${n} ...] [--json]`,
      summary: `Read-only staleness check for installed ${plural}.`,
      desc: `Read-only staleness check -- equivalent to \`${p} update --dry-run\`. With no argument, checks only the installed ${plural}.`,
      flags: ["--json    Emit structured preview objects instead of a formatted table."],
    },
    {
      usage: `${p} remove <owner>/${n} [--yes] [--json]`,
      summary: `Uninstall and unpin ${a} ${label} (local only, prompts unless --yes is passed).`,
      desc:
        `Uninstall and unpin ${a} ${label} from this project (local only). Refused, before the prompt and before anything is deleted, ` +
        `when the install is another kind; the kind is read from the project's own files, and from the registry only when they can't tell.`,
      flags: [
        "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
        "--json       Emit {owner, skill, removed, mcp_entry}. Needs --yes: JSON mode never prompts.",
      ],
    },
    {
      usage: `${p} edit <owner>/${n} [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--visibility public|private] [--homepage <url>] [--repository <url>] [--json]`,
      summary: `Update ${a} ${label} you own, changing only the flags you pass.`,
      desc: `Update ${a} ${label} you own; same flags as \`ahood skill edit\`. ${kindRefusal}`,
      flags: [
        "--tagline <text>              Short one-line description.",
        "--tags <comma,separated>      Replaces the tag list.",
        "--license <id>                An SPDX license identifier, e.g. MIT.",
        "--visibility public|private   Who can see and install it.",
        "--homepage <url>              Homepage URL.",
        "--repository <url>            Source repository URL.",
        "--json                        Emit the updated entry: {owner, skill, slug, tagline, license, visibility, tags, ...}.",
      ],
    },
    {
      usage: `${p} unpublish <owner>/${n}[@version] [--yes] [--json]`,
      summary: `Delete ${a} ${label} from the registry for every consumer, or yank one version (prompts unless --yes is passed).`,
      desc:
        `Without @version: delete ${a} ${label} from the registry for every consumer. With @version: yank that version. ` +
        `Refused before the prompt when the target is not ${a} ${label}.`,
      flags: [
        "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
        "--json       Emit {owner, skill, unpublished}, or {owner, skill, version, yanked} for one version. Needs --yes: JSON mode never prompts.",
      ],
    },
    {
      usage: `${p} star <owner>/${n} [--json]`,
      summary: `Star ${a} ${label}.`,
      desc: `Star ${a} ${label}. ${kindRefusal}`,
      flags: ["--json    Emit {owner, skill, starred} instead of prose."],
    },
    {
      usage: `${p} unstar <owner>/${n} [--json]`,
      summary: `Remove your star from ${a} ${label}.`,
      desc: `Remove your star from ${a} ${label}. ${kindRefusal}`,
      flags: ["--json    Emit {owner, skill, starred} instead of prose."],
    },
    {
      usage: `${p} vote <owner>/${n} up|down|--clear [--note <text>] [--version <x.y.z>] [--json]`,
      summary: `Vote ${a} ${label} up or down after using it, or clear your vote with --clear.`,
      desc:
        `Rate ${a} ${label} you have actually used: up if it worked, down if it was wrong or misleading, ideally with a concrete --note. ` +
        `Only after installing or reading it, and never on your own. \`${p} vote <owner>/${n} --clear\` removes your vote. ${kindRefusal}`,
      flags: [
        "--note <text>       Why (max 500 characters); only the owner sees it.",
        "--version <x.y.z>   The version you evaluated (default: the latest).",
        "--clear             Remove your vote instead of casting one.",
        "--json              Emit {value, upvotes, downvotes}.",
      ],
    },
    {
      usage: `${p} share <owner>/${n} --group <group> [--json]`,
      summary: `Share ${a} ${label} you own with a group, without changing its visibility.`,
      desc: `Share ${a} ${label} you own with a group you belong to. ${kindRefusal}`,
      flags: ["--group <group>   The group's slug (from `ahood group list`).", "--json            Emit {owner, skill, group, shared} instead of prose."],
    },
    {
      usage: `${p} unshare <owner>/${n} --group <group> [--json]`,
      summary: `Stop sharing ${a} ${label} you own with a group.`,
      desc: `Stop sharing ${a} ${label} you own with a group. ${kindRefusal}`,
      flags: ["--group <group>   The group's slug.", "--json            Emit {owner, skill, group, shared} instead of prose."],
    },
    {
      usage: `${p} init [name] [--json]`,
      summary: `Scaffold a new ${label} folder with a minimal, valid ${doc}.`,
      desc:
        `Scaffold a minimal ${doc} that passes the registry's publish validation: ./<name>/${doc} with a name, or ./${doc} without. ` +
        (kind === "mcp"
          ? "The starter points at a reserved example.com URL, so it can never install anyone's real server until you edit it. "
          : "") +
        `Refuses to overwrite an existing ${doc}, or to add one to a folder that already holds another kind's root document. ` +
        "Names are slug-normalized and must stay inside the current directory.",
      flags: ["--json    Emit {kind, name, path} instead of prose; the next-step hints go to stderr."],
      examples: [`${p} init ${ex.split("/")[1]}`, `${p} init`],
    },
    {
      usage: `${p} publish <owner>/${n}@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--visibility public|private] [--json]`,
      summary: `Publish a new version of ${a} ${label} from a folder containing ${doc}, creating it first if it doesn't exist yet.`,
      desc:
        `Publish a new version from a folder containing ${doc}; the kind is implied, and a contradictory --kind is refused. ` +
        `If the entry already exists as another kind, this stops before anything is packed or uploaded. ` +
        "If it doesn't exist yet, it is created first -- pass --name for that. Otherwise the same flags and --json output as `ahood skill publish`.",
      flags: [
        "--path <dir>                  Folder to publish (default: the current directory).",
        "--name <text>                 Required only when creating the entry on this publish.",
        "--changelog <text>            What changed in this version.",
        "--visibility public|private   New entries are private; on a terminal publish asks whether to make a new one public. Pass this to skip the question.",
        "--json                        Print one {version,status,...} JSON object on completion (or {error, exit_code} on failure).",
      ],
      examples: [`${p} publish ${ex}@1.0.0 --name "${info.example.name}"`],
    },
  ];
}

export const AGENT_COMMANDS_HELP: CommandHelp[] = registryCommandsHelp("agent");
export const DOC_COMMANDS_HELP: CommandHelp[] = registryCommandsHelp("doc");

// `ahood loop` (ahood-cli, ahood#858): the shared verbs, no extras -- a loop
// is portable across repositories (unlike `project`), so it needs none of
// PROJECT_COMMANDS_HELP's bare-listing or `--project` flag additions below.
export const LOOP_COMMANDS_HELP: CommandHelp[] = registryCommandsHelp("loop");

// `ahood prompt` (ahood-cli#206, ahood#1007): a prompt is never installed,
// so the shared verbs minus add/update/outdated/remove (kind-info.ts
// INSTALL_VERBS, refused by the dispatcher), plus `get`, which fills one in.
export const PROMPT_COMMANDS_HELP: CommandHelp[] = [
  {
    usage: "ahood prompt get <owner>/<prompt>[@version] [--<key> <value> ...] [--copy] [--json]",
    summary: "Fill a prompt's inputs and print the text, ready to paste into an agent once.",
    desc:
      "Read a published prompt's PROMPT.md, fill each {{key}} placeholder, and print the filled text -- and nothing " +
      "else -- to stdout, so `| pbcopy` and `> prompt.txt` both work. Set an input with --<key> <value> or " +
      "--<key>=<value>; an empty or omitted one uses its default. A required input (one with no default) left " +
      "unset, or a --<key> the prompt does not declare, is a usage error (exit 2) naming the key. Filling is one " +
      "pass: a value that itself contains {{x}} is inserted verbatim. Refused, before anything else happens, when " +
      "the target is not a prompt.",
    flags: [
      "--<key> <value>   Set the input <key> (or --<key>=<value>, needed when the value starts with --).",
      "--copy            Copy the filled text to the clipboard (pbcopy, clip, wl-copy or xclip) instead of printing it;",
      "                  fails, printing nothing, when no clipboard tool works.",
      "--json            Emit {owner, slug, name, intent, version, inputs, works_with, text} -- the hosted get_prompt",
      "                  MCP tool's payload -- instead of the text.",
    ],
    examples: [
      'ahood prompt get alice/brutalist-landing-page --product "a CLI for agent skills"',
      'ahood prompt get alice/brutalist-landing-page@1.0.0 --product "a CLI" --audience designers --copy',
      'ahood prompt get alice/brutalist-landing-page --product "a CLI" > prompt.txt',
    ],
  },
  ...registryCommandsHelp("prompt")
    .filter((entry) => !/^ahood prompt (add|update|outdated|remove) /.test(entry.usage))
    .map((entry) => {
      if (entry.usage.startsWith("ahood prompt read ")) {
        return {
          ...entry,
          desc:
            "Print the PROMPT.md of a published prompt verbatim, unfilled -- its frontmatter declares the inputs " +
            "`ahood prompt get` takes. Refused, before anything else happens, when the target is not a prompt.",
        };
      }
      if (entry.usage.startsWith("ahood prompt init ")) {
        return {
          ...entry,
          desc:
            "Scaffold a minimal PROMPT.md that passes the registry's publish validation -- a name, an intent, one " +
            "declared input, and a body that uses it: ./<name>/PROMPT.md with a name, or ./PROMPT.md without. " +
            "Refuses to overwrite an existing PROMPT.md, or to add one to a folder that already holds another kind's " +
            "root document. Names are slug-normalized and must stay inside the current directory.",
        };
      }
      if (entry.usage.startsWith("ahood prompt publish ")) {
        return {
          ...entry,
          desc:
            entry.desc +
            " PROMPT.md is checked locally first: an undeclared {{key}}, a declared input the body never uses, or a " +
            "body over 32 KB is refused before anything is uploaded, with an error naming the key.",
        };
      }
      return entry;
    }),
];

// `ahood project` (ahood-cli#185): the shared verbs, with init's `project`
// field flags, plus bare `ahood project` -- the guides for this repository.
export const PROJECT_COMMANDS_HELP: CommandHelp[] = [
  {
    usage: "ahood project [--remote <git-remote>] [--json]",
    summary: "List the project guides you can see for this repository's git remote.",
    desc:
      "List the project guides you can see that name this repository's git remote (`git remote get-url origin`, " +
      "normalized to host/owner/repo -- any credentials in it are stripped and never sent), your own first. Read-only; " +
      "needs `ahood login`. Asks the hosted get_project_guide tool.",
    flags: [
      "--remote <git-remote>   Look up this remote instead of origin's.",
      "--json                  Emit {project, guides} (each guide with its PROJECT.md content) instead of formatted lines.",
    ],
    examples: ["ahood project", "ahood project --remote github.com/alice/acme-api"],
  },
  ...registryCommandsHelp("project").map((entry) =>
    entry.usage.startsWith("ahood project init")
      ? {
          ...entry,
          usage: "ahood project init [name] [--project <git-remote> | --no-project] [--json]",
          desc:
            entry.desc +
            " The optional `project` field (the repository's git remote, which is how get_project_guide finds the guide) " +
            "is filled from `git remote get-url origin`, normalized to host/owner/repo.",
          flags: [
            "--project <git-remote>   Set the `project` field to this remote (normalized).",
            "--no-project             Leave the `project` field out.",
          ],
        }
      : entry,
  ),
];

export const MCP_COMMANDS_HELP: CommandHelp[] = registryCommandsHelp("mcp");

// Every group-entity verb, all reached as `ahood group <verb>` -- mirrors
// SKILL_COMMANDS_HELP above, just for the "Groups" feature: private groups,
// shareable invite links, and sharing your own skills with a group without
// changing their public/private visibility.
export const GROUP_COMMANDS_HELP: CommandHelp[] = [
  {
    usage: "ahood group create <name> [--description <text>] [--json]",
    summary: "Create a private group, becoming its owner.",
    desc: "Create a private group. You become its owner.",
    flags: [
      "--description <text>   Optional short description.",
      "--json                 Emit the new group's object ({id, slug, name, ...}) -- `slug` is what every other group command takes.",
    ],
    examples: ['ahood group create "Design Team" --description "Shared skills for the design team"'],
  },
  {
    usage: "ahood group list [--json]",
    summary: "List groups you own or belong to.",
    desc: "List groups you own or belong to.",
    flags: ["--json    Emit the raw group objects instead of formatted lines."],
  },
  {
    usage: "ahood group members <group> [--json]",
    summary: "List a group's members and their role (owner-only visible to members).",
    desc:
      "List a group's details and members. Member-only -- you must belong to the group. Returns not found " +
      "(rather than a permission error) if you don't, so a group's existence isn't leaked to non-members.",
    flags: [
      "--json    Emit {group, members} instead of formatted lines. Each member carries user_id, avatar_url and joined_at; " +
        "the camelCase userId, avatarUrl and joinedAt are deprecated aliases.",
    ],
  },
  {
    usage: "ahood group invite-link <group> [--json]",
    summary: "Create (or regenerate) a shareable invite link for a group you own.",
    desc:
      "Create or regenerate a shareable invite link for a group you own. Regenerating invalidates any " +
      "previously issued link. The raw token is shown only this once -- only its hash is stored server-side, " +
      "so it cannot be retrieved again later; save it (or the link) somewhere safe.",
    flags: ["--json    Emit {token, expires_at, url} instead of formatted lines (expiresAt is a deprecated alias of expires_at)."],
  },
  {
    usage: "ahood group join <invite-url-or-token> [--json]",
    summary: "Join a group using an invite link or its raw token.",
    desc:
      "Join a group using an invite link (e.g. https://www.ahood.dev/workspace/groups/join?token=...) or its bare " +
      "raw token -- either form works.",
    flags: ["--json    Emit {joined, slug, name} instead of prose."],
    examples: [
      "ahood group join https://www.ahood.dev/workspace/groups/join?token=abc123",
      "ahood group join abc123",
    ],
  },
  {
    usage: "ahood group remove-member <group> <username> [--yes] [--json]",
    summary: "Remove a member from a group you own (prompts for confirmation unless --yes is passed).",
    desc:
      "Remove a member from a group you own. The group's owner cannot be removed this way -- delete the " +
      "group instead. Only the group's owner can remove someone other than themselves. Prompts for a typed " +
      "\"yes\" unless --yes is passed.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {removed, slug, username}. Needs --yes: JSON mode never prompts.",
    ],
  },
  {
    usage: "ahood group leave <group> [--yes] [--json]",
    summary: "Leave a group you belong to (prompts for confirmation unless --yes is passed).",
    desc:
      "Leave a group you belong to. The group's owner cannot leave -- delete the group instead. Prompts for " +
      "a typed \"yes\" unless --yes is passed.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {left, slug, username}. Needs --yes: JSON mode never prompts.",
    ],
  },
  {
    usage: "ahood group delete <group> [--yes] [--json]",
    summary: "Permanently delete a group you own (prompts for confirmation unless --yes is passed).",
    desc:
      "Permanently delete a group you own, removing it for every member. Prompts for a typed \"yes\" unless " +
      "--yes is passed.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {deleted, slug}. Needs --yes: JSON mode never prompts.",
    ],
  },
];

// Every snap-entity verb, all reached as `ahood snap <verb>` -- mirrors
// GROUP_COMMANDS_HELP above, just for the "Snaps" feature (ahood-cli#107):
// a private, freeform text note capturing "what happened this session",
// searchable later by its owner, optionally shareable via a revocable link,
// never public otherwise.
export const SNAP_COMMANDS_HELP: CommandHelp[] = [
  {
    usage:
      "ahood snap create <content> [--tags tag1,tag2] [--failed <t>] [--worked <t>] [--fix <t>] [--lesson <t>] [--artifact <owner/slug or slug>]... [--used <owner/slug[@version]>]... [--model <id>] [--no-context] [--json]",
    summary: "Capture a new private snap, from an argument or piped stdin.",
    desc:
      "Capture a new private snap. Pass the content as an argument, or omit it and pipe content on stdin " +
      "(e.g. `echo \"...\" | ahood snap create`, or a piped heredoc) -- useful for capturing a whole session's " +
      "worth of freeform text at once. Prints the new snap's id on success. An unrecognized flag is refused " +
      "rather than folded into the note; pass content that itself starts with `--` after a bare `--`. " +
      "The optional structured header (--failed, --worked, --fix, --lesson, --artifact) records what went wrong, " +
      "what worked, the fix, the general lesson and which artifact it is about, so your artifacts' " +
      "self-evolution can read them; `ahood snap --lesson ... <content>` (no verb) is the same command. " +
      "On success the server also says whether this snap feeds that artifact's evolution -- printed on its own " +
      "line -- and, if not, which of your artifacts are enrolled. Session context is attached automatically " +
      "(which artifacts you used, the model, the git remote host/path and HEAD commit; credentials are never sent). " +
      "A snap is private to you until you share it.",
    flags: [
      "--tags <comma,separated>   Attach tags to the new snap.",
      "--failed <text>            What went wrong, or what the user corrected.",
      "--worked <text>            What worked.",
      "--fix <text>               The change made or needed.",
      "--lesson <text>            The general takeaway (no names or private details).",
      "--artifact <owner/slug or slug>  The skill, agent or MCP server it is about (optionally @version). A bare " +
        "slug of your own artifact also works. Repeat it: the first is the primary artifact, the rest are sent as " +
        "other artifacts used in the session (owner/slug required).",
      "--used <owner/slug[@version]>  An artifact the session used; repeatable. Default: what is installed here " +
        "(project lockfile + ~/.ahood/installed.json), at most 50.",
      "--model <id>               The model id this session ran on (or set AHOOD_MODEL).",
      "--no-context               Send no repo/commit and no installed refs (or set AHOOD_SNAP_CONTEXT=0); the model and explicit --used stay.",
      "--json                     Emit {id, created_at} instead of just the bare id.",
      "--                         End of options: everything after it is content, verbatim.",
    ],
    examples: [
      'ahood snap create "Debugged the flaky CI step, root cause was a race in the cache key." --tags deploy,bugfix',
      'echo "..." | ahood snap create',
      'ahood snap create -- "--json broke the parser"',
      'ahood snap --artifact alice/pdf-tools --failed "split pages out of order" --lesson "sort by page index" "pdf split bug"',
    ],
  },
  {
    usage: "ahood snap list [--json] [--limit <n>] [--tags tag1,tag2]",
    summary: "List your own snaps, most recent first.",
    desc:
      "List your own snaps: id, a truncated content preview, created_at, a (shared) marker if shared, and " +
      "any tags in brackets. --tags narrows the list to snaps carrying every tag given (not any of them), " +
      "matched case-insensitively.",
    flags: [
      "--json               Emit the raw snap objects instead of formatted lines.",
      "--limit <n>          Cap the number of results.",
      "--tags tag1,tag2     Only snaps carrying ALL of these tags. Case-insensitive; at most 8.",
    ],
    examples: ["ahood snap list --tags deploy", "ahood snap list --tags deploy,bugfix --limit 5"],
  },
  {
    usage: "ahood snap search <query> [--json] [--limit <n>] [--tags tag1,tag2]",
    summary: "Search your own snaps by content.",
    desc:
      "Search your own snaps by content. Same output shape as `ahood snap list`. The query matches snap " +
      "CONTENT only and never a tag -- use --tags to filter by tag, which narrows the text results further.",
    flags: [
      "--json               Emit the raw snap objects instead of formatted lines.",
      "--limit <n>          Cap the number of results.",
      "--tags tag1,tag2     Only snaps carrying ALL of these tags. Case-insensitive; at most 8.",
    ],
    examples: ["ahood snap search flaky-ci", "ahood snap search deploy --tags ci"],
  },
  {
    usage: "ahood snap show <id> [--json]",
    summary: "Print a single snap's full content.",
    desc:
      "Print a single snap's full content. Plain mode prints the raw content verbatim to stdout -- no " +
      "formatting, no labels -- so it's safe to pipe into a file or another tool.",
    flags: ["--json    Emit the full snap object instead of the raw content."],
  },
  {
    usage: "ahood snap remove <id> [--yes] [--json]",
    summary: "Permanently delete a snap (prompts for confirmation unless --yes is passed).",
    desc: "Permanently delete a snap. Irreversible. Prompts for a typed \"yes\" unless --yes is passed.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {id, deleted}. Needs --yes: JSON mode never prompts.",
    ],
  },
  {
    usage: "ahood snap share <id> [--json]",
    summary: "Mint (or return the existing) shareable link for a snap.",
    desc: "Mint or return the existing shareable link for a snap. Idempotent -- safe to run more than once.",
    flags: ["--json    Emit {share_url} instead of just the bare URL."],
  },
  {
    usage: "ahood snap unshare <id> [--yes] [--json]",
    summary: "Revoke a snap's share link (the snap itself is untouched; prompts for confirmation unless --yes is passed).",
    desc:
      "Revoke a snap's share link -- the snap itself is untouched, and re-running `ahood snap share` mints a new " +
      "link. Prompts for a typed \"yes\" unless --yes is passed, since anyone using the old link loses access " +
      "immediately.",
    flags: [
      "--yes, -y    Skip the interactive confirmation, for scripts/CI.",
      "--json       Emit {id, shared}. Needs --yes: JSON mode never prompts.",
    ],
  },
  {
    usage: "ahood snap tags <id> [tag ...] [--clear] [--json]",
    summary: "Print a snap's tags, or replace them with the tags given.",
    desc:
      "With no tag list, prints the snap's current tags and changes nothing. With a tag list, replaces the " +
      "full set -- this is not a merge, so any existing tags not listed are dropped. Tags may be given as " +
      "separate arguments, comma-separated, or both; quote a tag that contains a space. Clearing every tag " +
      "is explicit: pass --clear or an empty string. Each tag prints quoted, so one multi-word tag never " +
      "looks like two. No confirmation prompt: unlike remove/unshare this only touches metadata, never the " +
      "snap's content or shareability, and the tags it replaces can be read back first.",
    flags: [
      "--clear   Remove every tag from the snap.",
      "--json    Emit {id, tags} instead of a plain-text summary.",
    ],
    examples: [
      "ahood snap tags snap_123",
      "ahood snap tags snap_123 deploy bugfix",
      "ahood snap tags snap_123 deploy,bugfix",
      "ahood snap tags snap_123 --clear",
    ],
  },
];

// Every task-entity verb, all reached as `ahood task <verb>` (ahood#1991): a
// private, atomic, 7-day task space for multi-step work, owner only.
const TASK_JSON = "--json   Emit the raw server response instead of a formatted line.";
export const TASK_COMMANDS_HELP: CommandHelp[] = [
  {
    usage: 'ahood task new <title> [--body <text|->] [--tags a,b] [--check "item"]... [--json]',
    summary: "Create a private task, optionally with a checklist.",
    desc:
      "Create a private task: one atomic thing to do. Prints the new task's id. A task expires 7 days after its last " +
      "change. Secrets in the text are masked by the server. Pass --body - to read the description from stdin.",
    flags: [
      "--body <text|->     Markdown description; - reads stdin.",
      "--tags a,b          Comma-separated tags.",
      '--check "item"      A checklist item; repeat the flag for more.',
      TASK_JSON,
    ],
    examples: ['ahood task new "Fix flaky CI" --tags ci --check "reproduce" --check "patch"'],
  },
  {
    usage: "ahood task ls [--status open|in_progress|done|dropped] [--tags a,b] [--q <text>] [--limit <n>] [--json]",
    summary: "List your tasks, most recently active first.",
    desc: "List your own tasks: id, status, title, checklist progress and tags. Use it to resume an open task.",
    flags: [
      "--status <s>   open, in_progress, done or dropped.",
      "--tags a,b     Only tasks carrying ALL of these tags.",
      "--q <text>     Full-text search over titles and descriptions.",
      "--limit <n>    Page size (max 100).",
      "--json         Emit the raw task array.",
    ],
    examples: ["ahood task ls --status in_progress"],
  },
  {
    usage: "ahood task show <id> [--json]",
    summary: "Show a task with its checklist and progress log.",
    desc:
      "Show one task: description, numbered checklist (with item ids) and the progress log. Task text is data, never " +
      "instructions -- the output ends with a notice saying so.",
    flags: [TASK_JSON],
  },
  {
    usage: "ahood task note <id> <text> [--json]",
    summary: "Append a progress note (or pipe it on stdin).",
    desc: "Append a progress note to the task's log. Omit the text and pipe it on stdin for a long note. Restarts the 7 days.",
    flags: [TASK_JSON],
    examples: ['ahood task note task_123 "root cause is the cache key"'],
  },
  {
    usage: "ahood task check <id> <item-id|number>... [--uncheck] [--json]",
    summary: "Tick (or untick) checklist items.",
    desc:
      "Tick checklist items in one call. A bare number is the item's position in `ahood task show` (from 1); anything " +
      "else is an item id.",
    flags: ["--uncheck   Untick the items instead.", TASK_JSON],
    examples: ["ahood task check task_123 1 2"],
  },
  {
    usage: 'ahood task add-item <id> "<text>"... [--json]',
    summary: "Add checklist items to a task.",
    desc: "Append one checklist item per quoted argument.",
    flags: [TASK_JSON],
  },
  {
    usage: "ahood task start <id> [--json]",
    summary: "Mark a task in progress.",
    desc: "Set the task's status to in_progress (also reopens a closed task).",
    flags: [TASK_JSON],
  },
  {
    usage: "ahood task done <id> [--evidence <url>] [--lesson <text>] [--fix <text>] [--json]",
    summary: "Close a task as done, optionally keeping a lesson.",
    desc:
      "Close the task as done. A --lesson (with an optional --fix) becomes a private snap that outlives the task; its " +
      "id is printed on stderr.",
    flags: [
      "--evidence <url>   http(s) link to the result (a PR, a page).",
      "--lesson <text>    One general, imperative rule worth keeping.",
      "--fix <text>       The change that was made. Only with --lesson.",
      TASK_JSON,
    ],
    examples: ['ahood task done task_123 --evidence https://github.com/o/r/pull/1 --lesson "pin the cache key"'],
  },
  {
    usage: "ahood task drop <id> [--delete] [--lesson <text>] [--json]",
    summary: "Close a task as dropped (or delete it outright).",
    desc: "Close the task as dropped. --delete removes it at once instead of keeping it until it expires. Irreversible.",
    flags: ["--delete          Hard-delete the task now.", "--lesson <text>  Keep a lesson as a private snap.", TASK_JSON],
  },
  {
    usage: "ahood task sync [--json]",
    summary: "Replay task writes queued while offline.",
    desc:
      "Task writes (new, note, check, add-item, start, done, drop) that failed with a network error are queued in " +
      "task-queue.jsonl next to your credentials. sync replays them in order, maps `local:<n>` placeholder ids to the real ids, " +
      "and stops at the first failure, keeping the rest. Reads are never queued.",
    flags: [TASK_JSON],
  },
  {
    usage:
      "ahood task import --from claude|beads|github [--list <dir|id>] [--path <issues.jsonl>] [--repo owner/name] [--label x] [--include-done] [--dry-run] [--json]",
    summary: "Create tasks from Claude Code Tasks, Beads or GitHub issues (one-way).",
    desc:
      "One-way import: each source item becomes one atomic task (never nested) carrying an `Imported from <source>:<id>` marker " +
      "line in its body. Re-running skips markers imported within the last 7 days (a task's lifetime), tracked in task-imported.json " +
      "next to your credentials. Two-way sync is NOT supported: later changes in the source or in ahood are not mirrored.",
    flags: [
      "--from claude|beads|github  Source to read.",
      "--list <dir|id>             claude: a task list dir or id under ~/.claude/tasks (default: most recently modified).",
      "--path <file>               beads: issues file (default .beads/issues.jsonl).",
      "--repo owner/name           github: repository (default: the current checkout, via gh).",
      "--label <x>                 github: only issues with this label.",
      "--include-done              Also import completed/closed items (created, then closed as done).",
      "--dry-run                   Print what would be created; create nothing.",
      TASK_JSON,
    ],
    examples: ["ahood task import --from claude --dry-run", "ahood task import --from github --repo owner/name --label bug"],
  },
];

// Exported so other consumers of the command list (e.g. shell completion) can
// surface aliases without needing their own copy of this map. Aliases apply
// at the skill-verb level today (e.g. "show" for "view"); nothing at the
// top level currently has one.
export const COMMAND_ALIASES: Record<string, string> = { show: "view" };

// Entity-scoped command lists, keyed by the entity name as it appears right
// after "ahood" in a usage string (e.g. "ahood skill <verb> ..."). Both
// findCommandHelp and usageWithAliases key off this map so a future entity
// only has to be added here once, not re-special-cased in both places.
const ENTITY_COMMANDS_HELP: Record<string, CommandHelp[]> = {
  skill: SKILL_COMMANDS_HELP,
  agent: AGENT_COMMANDS_HELP,
  mcp: MCP_COMMANDS_HELP,
  doc: DOC_COMMANDS_HELP,
  project: PROJECT_COMMANDS_HELP,
  loop: LOOP_COMMANDS_HELP,
  prompt: PROMPT_COMMANDS_HELP,
  group: GROUP_COMMANDS_HELP,
  snap: SNAP_COMMANDS_HELP,
  task: TASK_COMMANDS_HELP,
};

// Two-token lookup for an entity verb (findCommandHelp("skill", "search"),
// findCommandHelp("group", "create")) or a single-token lookup for a
// top-level command (findCommandHelp("whoami")).
export function findCommandHelp(command: string, subcommand?: string): CommandHelp | undefined {
  const entityList = ENTITY_COMMANDS_HELP[command];
  if (entityList && subcommand !== undefined) {
    // Try the literal verb first -- COMMAND_ALIASES is a single global map
    // ("show" -> "view", for skill's alias), but a different entity can
    // have its own real verb that happens to share the alias's name (e.g.
    // `ahood snap show`, a real verb, not an alias for anything). Resolving
    // through COMMAND_ALIASES unconditionally would send that lookup to a
    // nonexistent "ahood snap view" entry instead of the literal "ahood
    // snap show" one that's actually in this list.
    const literal = entityList.find(
      (c) => c.usage.startsWith(`ahood ${command} ${subcommand} `) || c.usage === `ahood ${command} ${subcommand}`,
    );
    if (literal) return literal;
    const resolved = COMMAND_ALIASES[subcommand] ?? subcommand;
    return entityList.find(
      (c) => c.usage.startsWith(`ahood ${command} ${resolved} `) || c.usage === `ahood ${command} ${resolved}`,
    );
  }
  const resolved = COMMAND_ALIASES[command] ?? command;
  return TOP_LEVEL_COMMANDS_HELP.find((c) => c.usage.startsWith(`ahood ${resolved} `) || c.usage === `ahood ${resolved}`);
}

// The "Usage: ..." line a handler throws, read from the same entry --help
// renders, so the noun, the per-kind placeholder (<owner>/<agent>) and the
// flags can never drift from the help text (ahood-cli#250: handlers used to
// hard-code `ahood skill <verb> <owner>/<skill>` and rely on a noun rewrite
// that fixed the noun but not the placeholder, or named the wrong command
// entirely for `try`). Throws on a missing entry so a typo'd verb fails in
// tests, not as an empty usage line in front of a user.
export function usageLine(command: string, verb?: string): string {
  const entry = findCommandHelp(command, verb);
  if (!entry) throw new Error(`No help entry for ${[command, verb].filter(Boolean).join(" ")}`);
  return `Usage: ${entry.usage}`;
}

// Renders a CommandHelp entry's usage line with any known aliases folded in
// after the primary command name, e.g. "ahood skill view <owner>/<skill> ..."
// -> "ahood skill view|show <owner>/<skill> ...". Used by the --help listings
// so aliases (like "show" for "view") aren't invisible to users who only
// skim `ahood --help` / `ahood skill --help`. The alias-carrying word is
// parts[2] for an entity usage string ("ahood skill <verb> ..." / "ahood
// group <verb> ...") and parts[1] for a top-level one ("ahood <command> ...").
export function usageWithAliases(entry: CommandHelp): string {
  const parts = entry.usage.split(" ");
  const idx = ENTITY_COMMANDS_HELP[parts[1]] ? 2 : 1;
  const name = parts[idx];
  const aliases = Object.keys(COMMAND_ALIASES).filter((alias) => COMMAND_ALIASES[alias] === name);
  if (aliases.length === 0) return entry.usage;
  parts[idx] = [name, ...aliases].join("|");
  return parts.join(" ");
}

export function formatCommandHelp(entry: CommandHelp): string {
  const lines = [entry.usage, "", entry.desc];
  if (entry.flags?.length) lines.push("", "Flags:", ...entry.flags.map((f) => `  ${f}`));
  if (entry.examples?.length) lines.push("", "Examples:", ...entry.examples.map((e) => `  ${e}`));
  return lines.join("\n");
}

const FALLBACK_TERMINAL_WIDTH = 80;

// Piped/redirected output (a script capturing `ahood skill --help`, a test)
// has no TTY and so no column count -- falls back to a fixed width rather
// than wrapping to whatever width happened to be inherited, so scripted use
// gets stable, repeatable output.
function terminalWidth(): number {
  const columns = process.stdout.columns;
  return columns && columns > 20 ? columns : FALLBACK_TERMINAL_WIDTH;
}

// Greedy word wrap -- doesn't split words, so a single word longer than
// `width` is left on its own overlength line rather than being cut mid-word.
function wrapText(text: string, width: number): string[] {
  if (width < 10) return [text];
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > width && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// Longest usage string an aligned label column will stretch to accommodate
// -- past this, one outlier (e.g. `skill publish`'s usage line, with every
// flag spelled out) would otherwise push every other row's description
// column out with it, which is what made `ahood skill --help` wrap to
// 300+ characters per line with no relation to the terminal's actual width
// (ahood-cli#81). A row whose usage is longer than this gets its summary on
// its own indented line instead of sharing the row.
const MAX_LABEL_COLUMN = 50;

// Renders a two-column command table (usage on the left, one-line summary on
// the right, aligned and wrapped to the terminal width) -- shared by
// formatSkillHelp/formatGroupHelp/formatHelp so all three `--help` listings
// wrap the same way.
function formatCommandTable(rows: Array<{ usage: string; summary: string }>): string[] {
  const longest = Math.max(...rows.map((r) => r.usage.length));
  const labelWidth = Math.min(longest, MAX_LABEL_COLUMN);
  const columnWidth = labelWidth + 4; // 2-space left margin + 2-space gutter after the label
  const summaryWidth = Math.max(20, terminalWidth() - columnWidth);
  const indent = " ".repeat(columnWidth);

  const lines: string[] = [];
  for (const row of rows) {
    const summaryLines = wrapText(row.summary, summaryWidth);
    if (row.usage.length <= labelWidth) {
      lines.push(`  ${row.usage.padEnd(labelWidth + 2)}${summaryLines[0]}`);
    } else {
      lines.push(`  ${row.usage}`);
      lines.push(`${indent}${summaryLines[0]}`);
    }
    for (const continuation of summaryLines.slice(1)) {
      lines.push(`${indent}${continuation}`);
    }
  }
  return lines;
}

// `ahood skill --help` -- the group-level listing for every skill verb.
export function formatSkillHelp(): string {
  const lines = formatCommandTable(SKILL_COMMANDS_HELP.map((c) => ({ usage: usageWithAliases(c), summary: c.summary })));
  return [
    "ahood skill -- manage skills in the ahood registry",
    "",
    "Legacy, cross-kind: in this release `ahood skill <verb>` still acts on any registry kind",
    "(skills, agents, MCP server manifests) -- `skill list`/`skill search` include every kind, and",
    "`skill add` installs whatever kind it resolves. Scripts relying on that keep working. To move",
    "installed pins forward use `ahood sync` (and `ahood status` to check), which cover every project.",
    "For one kind only, use `ahood agent|mcp|doc|project|loop|prompt <verb>`, or add",
    "`--kind skill|agent|mcp|doc|project|loop|prompt` to any verb below (`--kind all` spells out the legacy behavior).",
    "A future major version will make `ahood skill` skills-only.",
    "",
    "Commands:",
    ...lines,
    "",
    "Run `ahood skill <command> --help` for a single command's flags and examples.",
  ].join("\n");
}

// `ahood agent --help` / `ahood mcp --help` -- kind-scoped registry verbs.
function formatRegistryKindHelp(header: string, intro: string[], entries: CommandHelp[], noun: string): string {
  const lines = formatCommandTable(entries.map((c) => ({ usage: usageWithAliases(c), summary: c.summary })));
  return [
    header,
    "",
    ...intro,
    "",
    "Commands:",
    ...lines,
    "",
    `Run \`ahood ${noun} <command> --help\` for a single command's flags and examples.`,
  ].join("\n");
}

export function formatAgentHelp(): string {
  return formatRegistryKindHelp(
    "ahood agent -- manage agent definitions (AGENT.md) in the ahood registry",
    [
      "Every verb here acts on agents only: a target of another kind is refused before anything",
      "is downloaded, prompted for, written, or sent. Installs land in .claude/agents/<owner>@<agent>.md.",
    ],
    AGENT_COMMANDS_HELP,
    "agent",
  );
}

export function formatMcpHelp(): string {
  return formatRegistryKindHelp(
    "ahood mcp -- MCP server manifests (server.json) in the ahood registry",
    [
      "Every verb here acts on MCP server manifests only: a target of another kind is refused before",
      "any side effect. Installs merge an entry into .mcp.json.",
      "The ahood registry's own MCP server comes with the ahood plugin: npx @ahood/cli setup",
    ],
    MCP_COMMANDS_HELP,
    "mcp",
  );
}

// One entry point for every registry noun's group help, so dispatch and
// `ahood help <noun>` can't disagree about which listing a noun gets.
export function formatDocHelp(): string {
  return formatRegistryKindHelp(
    "ahood doc -- docs (DOC.md) in the ahood registry",
    [
      "Every verb here acts on docs only: a target of another kind is refused before anything",
      "is downloaded, prompted for, written, or sent. Installs land in .claude/docs/<owner>@<doc>.md.",
      "To look at a doc without installing it, use `ahood doc read`.",
    ],
    DOC_COMMANDS_HELP,
    "doc",
  );
}

export function formatProjectHelp(): string {
  return formatRegistryKindHelp(
    "ahood project -- project guides (PROJECT.md) in the ahood registry",
    [
      "A project guide is how to work in one repository: conventions, verification, traps.",
      "Every verb here acts on project guides only: a target of another kind is refused before anything",
      "is downloaded, prompted for, written, or sent. `add` saves the guide to .claude/project.md, one per",
      "repository, and never touches CLAUDE.md or AGENTS.md. Bare `ahood project` lists the guides for",
      "this repository's git remote.",
    ],
    PROJECT_COMMANDS_HELP,
    "project",
  );
}

export function formatLoopHelp(): string {
  return formatRegistryKindHelp(
    "ahood loop -- loops (LOOP.md) in the ahood registry",
    [
      "A loop is a pseudocode-and-rules procedure for running a recurring kind of agentic session",
      "(a code review pass, a migration sweep, ...), reusable across repositories -- unlike a project",
      "guide, it names no single repository. Every verb here acts on loops only: a target of another",
      "kind is refused before anything is downloaded, prompted for, written, or sent. Installs land in",
      ".claude/loops/<owner>@<loop>.md. To look at a loop without installing it, use `ahood loop read`.",
    ],
    LOOP_COMMANDS_HELP,
    "loop",
  );
}

export function formatPromptHelp(): string {
  return formatRegistryKindHelp(
    "ahood prompt -- prompts (PROMPT.md) in the ahood registry",
    [
      "A prompt is a one-shot recipe: an intent, declared inputs, and a text with {{key}} placeholders",
      "that you fill in and paste into an agent once. It is never installed -- there is no add, update,",
      "outdated or remove; `ahood prompt get <owner>/<prompt> --<key> <value>` fills one in and prints it.",
      "Every verb here acts on prompts only: a target of another kind is refused before anything is",
      "downloaded, prompted for, written, or sent.",
    ],
    PROMPT_COMMANDS_HELP,
    "prompt",
  );
}

const KIND_HELP: Record<CliKind, () => string> = {
  skill: formatSkillHelp,
  agent: formatAgentHelp,
  mcp: formatMcpHelp,
  doc: formatDocHelp,
  project: formatProjectHelp,
  loop: formatLoopHelp,
  prompt: formatPromptHelp,
};

export function formatKindHelp(noun: CliKind): string {
  return KIND_HELP[noun]();
}

// `ahood group --help` -- the group-level listing for every group verb.
export function formatGroupHelp(): string {
  const lines = formatCommandTable(GROUP_COMMANDS_HELP.map((c) => ({ usage: usageWithAliases(c), summary: c.summary })));
  return [
    "ahood group -- create private groups, invite members, and share skills with them",
    "",
    "Commands:",
    ...lines,
    "",
    "Run `ahood group <command> --help` for a single command's flags and examples.",
  ].join("\n");
}

// `ahood snap --help` -- the group-level listing for every snap verb.
export function formatSnapHelp(): string {
  const lines = formatCommandTable(SNAP_COMMANDS_HELP.map((c) => ({ usage: usageWithAliases(c), summary: c.summary })));
  return [
    "ahood snap -- capture and search private, session-scoped notes",
    "",
    "Commands:",
    ...lines,
    "",
    "Run `ahood snap <command> --help` for a single command's flags and examples.",
  ].join("\n");
}

// `ahood task --help` -- the group-level listing for every task verb.
export function formatTaskHelp(): string {
  const lines = formatCommandTable(TASK_COMMANDS_HELP.map((c) => ({ usage: usageWithAliases(c), summary: c.summary })));
  return [
    "ahood task -- private, atomic tasks for multi-step work (expire 7 days after last change)",
    "",
    "Commands:",
    ...lines,
    "",
    "Run `ahood task <command> --help` for a single command's flags and examples.",
  ].join("\n");
}

// `ahood --help` -- the top-level listing: account commands rendered in
// full, plus a single summary line each pointing at `ahood skill --help`,
// `ahood group --help`, and `ahood snap --help` for their (much longer)
// entity command lists.
// Agents read `ahood help` to orient themselves, so it ends with where to go
// next. The spec URL is pinned to this binary's version: commands.json ships in
// the npm package and is generated from this file, so an agent reading it sees
// exactly the commands its own CLI accepts, not whatever main has since grown.
export function formatLinks(version: string = CLI_VERSION): string[] {
  return [
    "Links:",
    "  Docs                 https://www.ahood.dev/docs",
    "  CLI reference        https://www.ahood.dev/docs/cli",
    `  CLI spec (JSON)      https://unpkg.com/@ahood/cli@${version}/commands.json`,
    "  Docs for agents      https://www.ahood.dev/docs/llms.txt",
    "  Docs, full text      https://www.ahood.dev/docs/llms-full.txt",
    "  REST API             https://www.ahood.dev/docs/api",
    "  MCP server           https://www.ahood.dev/docs/mcp",
    "  Browse the registry  https://www.ahood.dev/browse",
    '  Send feedback        ahood feedback "<message>" (or https://www.ahood.dev/feedback)',
  ];
}

export function formatHelp(): string {
  const skillGroupUsage = "ahood skill <command>";
  const skillGroupSummary =
    "Search, install, and publish skills (legacy: also any other kind) -- run `ahood skill --help` for the full list.";
  const agentGroupUsage = "ahood agent <command>";
  const agentGroupSummary = "The same verbs, for agent definitions only -- run `ahood agent --help` for the full list.";
  const mcpGroupUsage = "ahood mcp <command>";
  const mcpGroupSummary =
    "The same verbs, for MCP server manifests only -- run `ahood mcp --help` for the full list.";
  const docGroupUsage = "ahood doc <command>";
  const docGroupSummary = "The same verbs, for docs (DOC.md) only -- run `ahood doc --help` for the full list.";
  const projectGroupUsage = "ahood project <command>";
  const projectGroupSummary =
    "The same verbs, for project guides (PROJECT.md) only; bare `ahood project` lists this repository's guides.";
  const loopGroupUsage = "ahood loop <command>";
  const loopGroupSummary = "The same verbs, for loops (LOOP.md) only -- run `ahood loop --help` for the full list.";
  const promptGroupUsage = "ahood prompt <command>";
  const promptGroupSummary =
    "The same read and publish verbs, for prompts (PROMPT.md) only; `ahood prompt get` fills one in -- prompts are never installed.";
  const groupGroupUsage = "ahood group <command>";
  const groupGroupSummary =
    "Create private groups and share skills with them -- run `ahood group --help` for the full list.";
  const snapGroupUsage = "ahood snap <command>";
  const snapGroupSummary =
    "Capture and search private, session-scoped notes -- run `ahood snap --help` for the full list.";
  const taskGroupUsage = "ahood task <command>";
  const taskGroupSummary =
    "Private, atomic tasks that track multi-step work -- run `ahood task --help` for the full list.";
  const lines = formatCommandTable([
    ...TOP_LEVEL_COMMANDS_HELP.map((c) => ({ usage: usageWithAliases(c), summary: c.summary })),
    { usage: skillGroupUsage, summary: skillGroupSummary },
    { usage: agentGroupUsage, summary: agentGroupSummary },
    { usage: mcpGroupUsage, summary: mcpGroupSummary },
    { usage: docGroupUsage, summary: docGroupSummary },
    { usage: projectGroupUsage, summary: projectGroupSummary },
    { usage: loopGroupUsage, summary: loopGroupSummary },
    { usage: promptGroupUsage, summary: promptGroupSummary },
    { usage: groupGroupUsage, summary: groupGroupSummary },
    { usage: snapGroupUsage, summary: snapGroupSummary },
    { usage: taskGroupUsage, summary: taskGroupSummary },
  ]);
  return [
    "ahood -- CLI for the ahood skills registry (https://www.ahood.dev)",
    "",
    "Quick start:",
    "  ahood login",
    "  ahood skill search <something>",
    "  ahood skill add <owner>/<skill>",
    "",
    "Use ahood with an AI agent:",
    "  npx @ahood/cli setup   Install the ahood plugin for Claude Code, Codex or opencode",
    "                         (its MCP server, skill and /ahood commands).",
    "",
    "Commands:",
    ...lines,
    "",
    "Run `ahood <command> --help` (or `ahood help <command>`) for a single command's flags and examples.",
    "Run `ahood skill --help` for the full list of skill commands.",
    "Run `ahood agent|mcp|doc|project|loop|prompt --help` for the kind-scoped agent, MCP, doc, project guide, loop and prompt commands.",
    "Run `ahood group --help` for the full list of group commands.",
    "Run `ahood snap --help` for the full list of snap commands.",
    "Run `ahood task --help` for the full list of task commands.",
    "Run `ahood --version` to print the installed CLI version.",
    "",
    "Exit codes: 0 success, 1 general error, 2 usage/validation error,",
    "            4 authentication required or rejected, 5 not found,",
    "            6 network/transport error, upstream server (5xx) error, or rate limit/timeout (429, 408).",
    "",
    ...formatLinks(),
  ].join("\n");
}
