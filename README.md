# ahood

**The command-line client for [ahood](https://www.ahood.dev) — live monitoring of your coding-agent sessions, a search provider over a shared skill pool, and your own personal skill library, for [Claude Code](https://claude.com/claude-code), Codex and opencode.**

[![npm version](https://img.shields.io/npm/v/@ahood/cli.svg?color=blue)](https://www.npmjs.com/package/@ahood/cli)
[![npm downloads](https://img.shields.io/npm/dm/@ahood/cli.svg)](https://www.npmjs.com/package/@ahood/cli)
[![CI](https://github.com/AlexKay28/ahood-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/AlexKay28/ahood-cli/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/@ahood/cli.svg)](LICENSE)
[![Node.js](https://img.shields.io/node/v/@ahood/cli.svg)](package.json)

`ahood` watches your coding agents live (`ahood track`, `ahood activity`), searches a shared pool of skills, agents and MCP servers (`ahood find`), and keeps your own personal skill library: publish a skill folder to your space with one command, install what you find with another, and pin exact versions in a lockfile so a team (or a fleet of agents) all run the same thing. It's built to be driven by humans and AI agents equally — every command has a `--json` mode, exit codes are stable and documented, and the whole thing works headlessly with a single environment variable.

```
$ ahood skill search pdf
alice/pdf-tools        Merge, split, and compress PDFs from the command line
bob/pdf-form-filler     Fill PDF form fields from a JSON or CSV data source

$ ahood skill add alice/pdf-tools
Installed alice/pdf-tools@1.4.0 to .claude/skills/alice@pdf-tools
```

---

## Contents

- [Quick start](#quick-start)
- [Install](#install)
- [Use ahood in Claude Code](#use-ahood-in-claude-code)
- [Why ahood](#why-ahood)
- [Configuration](#configuration)
  - [Token](#token)
- [Usage examples](#usage-examples)
- [Kinds: skills, agents, and MCP servers](#kinds-skills-agents-and-mcp-servers)
- [Local activity tracking](#local-activity-tracking)
- [Commands](#commands)
- [Exit codes](#exit-codes)
- [JSON output](#json-output)
- [Compatibility](#compatibility)
- [Shell completion](#shell-completion)
- [Using ahood from an AI agent](#using-ahood-from-an-ai-agent)
- [Development](#development)
- [License](#license)

## Quick start

One command, then one slash command:

```
npx @ahood/cli@latest setup
```

then type `/ahood` in your agent. `setup` logs you in if you are not already (a device-code flow in your browser), detects Claude Code, Codex and opencode, and wires each one you pick: the plugin or MCP server, plus the `/ahood` commands. With your consent it also stores your ahood token in that harness's own config, so you need no environment variable at all (see [Token](#token)). In a terminal it ends with an optional offer to turn on [local session tracking](#local-activity-tracking) for the current project; the default is no, and `--yes` never turns it on. Re-run it any time; `ahood doctor` checks the result.

The CLI is also the engine underneath, for direct use:

```
npx @ahood/cli@latest skill search <something>
npx @ahood/cli@latest skill add <owner>/<skill>
```

## Install

Run it on demand with `npx`, no install step required:

```
npx @ahood/cli@latest <command>
```

Or install it globally so the plain `ahood` command works everywhere:

```
npm i -g @ahood/cli
ahood <command>
```

**The `-g` flag matters.** `npm i @ahood/cli` (no `-g`) installs into the current directory's `node_modules/` instead, and `ahood` won't be on your `PATH` -- you'll get `ahood: command not found`. If that happens, either re-run with `-g`, or use `npx @ahood/cli@latest <command>` from that directory instead.

Requires Node.js 18 or later.

## Use ahood in Claude Code

This repo also publishes a [Claude Code plugin](https://code.claude.com/docs/en/plugins) marketplace
(`.claude-plugin/marketplace.json`, `plugins/ahood/`). Add the marketplace and install the plugin
from inside a Claude Code session (or run `ahood setup claude`, which does the same through the
`claude plugin` CLI):

```
/plugin marketplace add AlexKay28/ahood-cli#release
/plugin install ahood@ahood
```

`#release` is the stable channel: the release workflow fast-forwards the `release` branch to each
release tag after both npm packages are published, so a commit on `main` reaches no one until it is
released. `ahood setup claude` moves an install made from `main` or a tag over to it (editing the
marketplace's `ref` in `~/.claude/settings.json`, with a backup), and `ahood doctor` shows the
channel. The branch exists from the first release after it was introduced.

Claude Code updates a third-party marketplace's plugins in the background only when that is turned
on, so `ahood setup claude` asks once, "Keep ahood up to date automatically? [Y/n]" (default yes;
`--yes` means yes, `--no-auto-update` skips it), and sets `"autoUpdate": true` on
`extraKnownMarketplaces.ahood` in `~/.claude/settings.json`, after `claude plugin marketplace add`
(which rewrites that entry without it), with the file backed up first. `ahood setup --remove claude`
takes it out with the marketplace. Codex upgrades a configured git marketplace when it starts, and
opencode re-checks a plugin listed without a version, so neither needs a switch. `ahood doctor`
shows `auto-update: on|off` for each host.

The plugin brings two things:

- **ahood's hosted MCP server** (`https://www.ahood.dev/api/mcp`): `search_skills`, `get_skill`,
  `create_skill`, `create_snap` and the rest, mid-session. **A token is required** for every tool,
  including read-only ones -- there is no anonymous access. `ahood setup claude` offers to store
  it as `env.AHOOD_TOKEN` in `~/.claude/settings.json`; otherwise export `AHOOD_TOKEN` in the
  environment you start Claude Code from. **Renamed:** the plugin used to read `AHOOD_API_TOKEN`;
  from plugin 2.0.1 it reads only `AHOOD_TOKEN` (see [Token](#token)).
- **`/ahood` commands**, which call this CLI (`npm i -g @ahood/cli`; they fall back to
  `npx -y @ahood/cli`), so they also need `ahood login` (or `AHOOD_TOKEN`) once:

| Type | Does |
| --- | --- |
| `/ahood` | Hub: `ahood status --json` as a table (installed vs latest, pins, pending proposals, evolution on/off), a menu of every command below, and one suggested next action |
| `/ahood-find <need> [--kind <kind>]` | `ahood find --json`: the top 5 matches with kind, purpose and downloads, and why each fits; offers try or install |
| `/ahood-try <owner/slug>` | `ahood try`: reads the artifact's root document into the session for this task, installs nothing |
| `/ahood-install <owner/slug>` | Previews it (`ahood skill view`, `ahood try`: version, contents, risks, where it writes), then runs `ahood <kind> add` only after your yes |
| `/ahood-prompt <owner/slug>` | Asks for each declared input, fills the prompt with `ahood prompt get`, shows it, and uses it once |
| `/ahood-loop <owner/slug>` | Loads a loop's rules (`ahood try`) and, after your yes, follows them for this session |
| `/ahood-project` | `ahood project --json`: this repository's project guide from ahood, or an offer to write and publish one |
| `/ahood-publish` | Finds the artifact in this directory by its root file, shows the diff against the published version, and runs `ahood skill publish` only after your yes |
| `/ahood-stats` | `ahood stats --json`: your artifacts' downloads, views and reads, totals, recent activity and evolution counts |
| `/ahood-sync` | `ahood sync --dry-run`, a diff per update, then `ahood sync <owner>/<slug> --yes` only for the updates you approve in chat |
| `/ahood-review` | `ahood review --json`, each proposal with its unified diff and evidence, then `ahood review approve\|reject <id>` only on your decision |
| `/ahood-snap` | Drafts a structured, private snap of the session, shows it, and runs `ahood snap create ...` only if you say yes |

Every command is namespaced too (`/ahood:ahood`, `/ahood:ahood-sync`, ...) for when another plugin
takes the bare name. In Claude Code `/ahood <verb>` (e.g. `/ahood find pdf`) runs the same
steps. Each one pre-approves only its read-only calls (`ahood status --json`, `ahood find`, `ahood try`,
`ahood stats --json`, `ahood sync --dry-run --json`, `ahood skill diff`, `ahood review --json`, ...); anything that changes
state still goes through Claude Code's permission prompt after you have agreed in chat. See
[`plugins/ahood/README.md`](plugins/ahood/README.md) for the full setup. The command files are
generated from `src/setup/templates/ahood-commands.ts` (shared with the Codex and opencode setup);
regenerate them with `npm run sync-plugin`.

### Codex plugin

The same repo is a Codex plugin marketplace too: `.agents/plugins/marketplace.json` lists
`ahood@ahood` from [`plugins/codex/`](plugins/codex), which bundles the hosted MCP server (it
reads `$AHOOD_TOKEN` through `bearer_token_env_var`) and two skills, `ahood:ahood` (the `/ahood`
command set above) and `ahood:using-ahood`. `ahood setup codex` installs it: it writes
`[marketplaces.ahood]` (with `ref = "release"`, the stable channel above, so Codex gets released
plugins only, never `main`) and `[plugins."ahood@ahood"] enabled = true` in its marked block in
`$CODEX_HOME/config.toml`, then runs `codex plugin marketplace upgrade ahood` and
`codex plugin add ahood@ahood`. Codex re-checks a configured git marketplace's ref when it starts,
so each release arrives on its own. Re-running setup moves a block pinned to a tag (`v<version>`,
what setup wrote before) or unpinned over to `release`; `ahood doctor` shows the ref. Setup no longer cleans up what it wrote outside its block before
the plugin (`$CODEX_HOME/skills/ahood/SKILL.md`, the AGENTS.md snippet, opencode's
`commands/ahood*.md`); delete those by hand if you still have them. `ahood setup --remove codex` deletes the block and runs `codex plugin remove` /
`codex plugin marketplace remove`. By hand:

```
codex plugin marketplace add AlexKay28/ahood-cli --ref release
codex plugin add ahood@ahood
```

Its files are generated too (`npm run sync-plugin` for the manifest, `.mcp.json` and the `ahood`
skill; `npm run sync-skill` for `using-ahood`), and the plugin's version is the CLI's: `npm version`
regenerates `plugin.json` on a release bump.

Releasing: first add a `## <version>` section to [`plugins/ahood/CHANGELOG.md`](plugins/ahood/CHANGELOG.md)
and commit it. `npm version`'s `preversion` hook refuses a version without one (before it changes
any file), and so does the release workflow, which also runs `claude plugin validate --strict` on the
marketplace and the plugin before publishing.

### opencode plugin

[`packages/opencode-plugin/`](packages/opencode-plugin) is `@ahood/opencode-plugin`, an opencode v2
server plugin (not yet published to npm). Listed in the `plugins` array of
`~/.config/opencode/opencode.json`, it registers the `/ahood` commands, the hosted `ahood` MCP
server (sending `$AHOOD_TOKEN` from opencode's environment; a `mcp.servers.ahood` entry already in
your config, such as the one `--store-token` writes, stays in charge) and the opt-in snap prompt
(`AHOOD_SNAP_HOOK=1`, once per top-level session, asks before saving). Its `package.json` and
`src/generated.ts` are generated by `npm run sync-plugin` from the same templates as the other
harnesses, its version is the CLI's, and `npm run build` builds it. See
[`packages/opencode-plugin/README.md`](packages/opencode-plugin/README.md).

`ahood setup opencode` lists it in `plugins` and still writes `mcp.servers.ahood` (the token policy
in [Token](#token) is unchanged; the plugin defers to that entry). It also takes out the four
`commands/ahood*.md` files earlier versions of setup wrote, backing up any you edited.
`ahood setup --remove opencode` takes both entries out again. opencode installs the package from
npm on its next start and skips it without an error when npm does not have it, so `ahood doctor`
checks `@ahood/opencode-plugin@<CLI version>` is published and warns if it is not.

## Why ahood

- **One command to publish, one to install.** `ahood skill publish owner/skill@1.0.0 --path ./my-skill` uploads a folder containing a `SKILL.md`; `ahood skill add owner/skill` installs it into `.claude/skills/`. It goes into your personal space; no account setup beyond `ahood login`.
- **Real versioning, not just a snapshot.** Every publish is a semver version with its own changelog (`ahood skill versions`), and installs are pinned by checksum in a lockfile (`.claude/skills.lock.json`) so `ahood sync` only ever moves forward on purpose, and only with your yes.
- **Mistakes are recoverable.** Published the wrong version? `ahood skill unpublish owner/skill@1.2.3` yanks just that one — existing installs keep working, new ones are warned off it — without deleting the skill's whole history.
- **Scriptable by design.** Every read command and every write command supports `--json` (the exceptions are the interactive `login` and `setup`): one JSON document on stdout, `{error, exit_code}` on failure (see [JSON output](#json-output)), and exit codes (below) stable enough to branch on in a script.
- **Headless-first.** Set `AHOOD_TOKEN` and skip `login` entirely — every command checks it first, which is what CI pipelines and AI agents both actually want.

## Configuration

| Variable | Purpose |
| --- | --- |
| `AHOOD_TOKEN` | A personal API token (create one with `ahood token create <name>` after logging in once). When set, every command uses it instead of the stored browser-login credentials — the standard way to authenticate in CI or any non-interactive environment. The same name is what every harness's ahood MCP config reads. |
| `AHOOD_API_URL` | Overrides the registry endpoint (default: `https://www.ahood.dev`). Must be `https://`, except for `localhost`/`127.0.0.1` or a `.test`/`.invalid`/`.example`/`.localhost` host, which may use plain `http://` for local development. |
| `AHOOD_INSTALLED_FILE` | Overrides where the user-level install record lives (default: `~/.ahood/installed.json`). |
| `XDG_CONFIG_HOME` | If set, browser-login credentials are stored under `$XDG_CONFIG_HOME/ahood/credentials.json` instead of the default `~/.config/ahood/credentials.json`. |

### Token

The CLI looks for a token in this order: `$AHOOD_TOKEN`, then the credentials `ahood login` stored (`~/.config/ahood/credentials.json`, mode 0600). `ahood doctor` says which one is in use, by name only.

The agent harnesses read it through their MCP config, and `ahood setup` asks, per harness, whether to store the token there for you:

| Harness | Where setup stores it (with your yes) | Otherwise the config reads |
| --- | --- | --- |
| Claude Code | `env.AHOOD_TOKEN` in `~/.claude/settings.json` (the plugin's `.mcp.json` can only name a variable) | `$AHOOD_TOKEN` |
| Codex | a full `[mcp_servers.ahood]` with `http_headers`, in ahood's marked block in `$CODEX_HOME/config.toml`; it takes the place of the plugin's own server | `$AHOOD_TOKEN` (the plugin's `bearer_token_env_var`) |
| opencode | the `Authorization` header of `mcp.servers.ahood` in `opencode.json` | `{env:AHOOD_TOKEN}` |

`--store-token` answers yes up front and `--no-store-token` no; `--yes` alone never stores a secret. A file setup creates for the token is mode 0600. An existing file other users can read is tightened to 0600 only on a separate yes; without it the token is not stored there. The token is never printed, backups setup makes have it redacted, and `ahood setup --remove <harness>` takes it out together with the rest of ahood's entries.

**`AHOOD_API_TOKEN` is no longer read** (removed after its one-release deprecation, ahood#995): rename it to `AHOOD_TOKEN` where you export it, or run `ahood setup` and let it store the token.

Paths `ahood` reads and writes in your project. The lockfile is meant to be committed, same as `package-lock.json`:

| Path | What's in it |
| --- | --- |
| `.claude/skills/<owner>@<skill>/` | Installed skill files. |
| `.claude/agents/<owner>@<skill>.md` | An installed agent, as a single file (`@` owner/skill separator, since Claude Code's own subagent loader scans `.claude/agents/*.md` flat, non-recursively). |
| `.claude/skills.lock.json` | Exact installed version + checksum per skill or agent, written by `add`/`update`, read by every install to verify integrity. |
| `~/.ahood/installed.json` | Not in your project: one user-level record of every install on this machine (`{owner, slug, version, kind, installedPath, projectDir, installedAt}`, plus `pinned`), written by every `add`/`update`/`remove` and read by `ahood status`, `sync` and `pin`. The project lockfile stays the source of truth; this only indexes it. |
| `.mcp.json` | MCP server entries, for `mcp`-kind artifacts only. Merged into rather than owned — other MCP clients share this file. **May contain secrets in plaintext**, since a server manifest can declare credentials that `add` prompts for or reads from your shell; `add` names every variable it took from your shell (never the value), creates the file `0600` when it wrote one, and warns. A name that looks like a credential is handled as a secret whatever the manifest declares, and `AHOOD_TOKEN` is never copied from your shell. |
| `*.json.tmp-<pid>-<hrtime>` | Never, in normal operation. Writes to the two `.json` files above go through a temp file that is renamed into place, and only a hard kill (SIGKILL, OOM, power loss) mid-write can strand one. A stranded copy of `.mcp.json` carries the same plaintext secrets, so **gitignore this pattern**. The next successful write removes any left by a process that is no longer running. |

## Usage examples

<details>
<summary><strong>Search, inspect, then install</strong></summary>

```
$ ahood skill search pdf --json | jq '.[0]'
{"slug": "pdf-tools", "owner": "alice", "tagline": "Merge, split, and compress PDFs", ...}

$ ahood skill view alice/pdf-tools
alice/pdf-tools
  name:        PDF Tools
  tagline:     Merge, split, and compress PDFs from the command line
  license:     MIT
  version:     1.4.0
  ...

$ ahood skill read alice/pdf-tools
---
name: pdf-tools
description: Merge, split, and compress PDFs from the command line
---

# PDF Tools
...

$ ahood skill add alice/pdf-tools@1.4.0
Installed alice/pdf-tools@1.4.0 to .claude/skills/alice@pdf-tools
```
</details>

<details>
<summary><strong>Scaffold and publish a new skill</strong></summary>

```
$ ahood skill init my-skill
Created ./my-skill/SKILL.md

$ ahood skill publish alice/my-skill@1.0.0 --path my-skill --name "My Skill" --tagline "Does a thing"
Created alice/my-skill -- publishing its first version now.
Uploaded alice/my-skill@1.0.0 -- processing...
Published alice/my-skill@1.0.0 (published)
```
</details>

<details>
<summary><strong>Preview and apply updates safely</strong></summary>

```
$ ahood status          # every install on this machine: installed vs latest
$ ahood sync --dry-run  # the unified diff for each update; nothing is changed
$ ahood sync            # asks y/N for each update before applying it
```
</details>

<details>
<summary><strong>Yank a bad publish without deleting everything</strong></summary>

```
$ ahood skill unpublish alice/pdf-tools@1.5.0 --yes
Yanked alice/pdf-tools@1.5.0. Existing lockfile pins still resolve; new installs will be warned off it.
```
</details>

<details>
<summary><strong>CI / non-interactive use</strong></summary>

```
export AHOOD_TOKEN=ahd_your_token_here
ahood skill publish alice/pdf-tools@1.5.1 --path ./pdf-tools --json
```

No prompt waits forever without a terminal. A confirmation (`remove`, `unpublish`, `token revoke`, ...) reads an answer piped on stdin, so `echo yes | ahood skill remove alice/pdf-tools` still works; if stdin is closed, or stays silent for 3 seconds, the command exits `2` and tells you to pass `--yes`. An MCP server's secret works the same way: export the variable it names. An optional one that is not set is skipped with a notice.
</details>

<details>
<summary><strong>Create a private group and share a skill with it</strong></summary>

```
$ ahood group create "Design Team" --description "Shared skills for the design team"
Created group Design Team (design-team).

$ ahood group invite-link design-team
https://www.ahood.dev/workspace/groups/join?token=abc123...
Expires: 2026-09-14T00:00:00.000Z
This link (and its token) is shown only this once -- save it now, it cannot be retrieved again.

$ ahood skill share alice/pdf-tools --group design-team
Shared alice/pdf-tools with design-team.
```

Sharing is additive: it makes `alice/pdf-tools` visible to everyone in `design-team` too. On the other side, whoever received the link runs `ahood group join <the link>` to join.
</details>

## Kinds: skills, agents, MCP servers, docs, project guides, loops, and prompts

The registry holds seven kinds of artifact, each with its own command group. All seven take the same verbs (`search`, `list`, `view`/`show`, `read`, `versions`, `diff`, `add`, `update`, `outdated`, `remove`, `edit`, `unpublish`, `share`, `unshare`, `init`, `publish`), run by the same code -- except that a prompt is never installed, so `ahood prompt` has `get` in place of `add`/`update`/`outdated`/`remove`:

| Kind | Root file | `add` installs to | Group |
| --- | --- | --- | --- |
| skill | `SKILL.md` | `.claude/skills/<owner>@<skill>/` | `ahood skill <verb>` |
| agent | `AGENT.md` | `.claude/agents/<owner>@<agent>.md` | `ahood agent <verb>` |
| mcp | `server.json` | an entry merged into `.mcp.json` | `ahood mcp <verb>` |
| doc | `DOC.md` | `.claude/docs/<owner>@<doc>.md` | `ahood doc <verb>` |
| project | `PROJECT.md` | `.claude/project.md` (one per repository) | `ahood project <verb>` |
| loop | `LOOP.md` | `.claude/loops/<owner>@<loop>.md` | `ahood loop <verb>` |
| prompt | `PROMPT.md` | not installed; `ahood prompt get` | `ahood prompt <verb>` |

```
$ ahood agent search review
$ ahood agent init code-reviewer        # ./code-reviewer/AGENT.md
$ ahood agent publish alice/code-reviewer@1.0.0 --path code-reviewer --name "Code Reviewer"
$ ahood mcp init github-server          # ./github-server/server.json, a safe placeholder starter
$ ahood mcp add alice/github-server
$ ahood doc read alice/setup-guide      # print a doc without installing it
$ ahood doc add alice/setup-guide       # ./.claude/docs/alice@setup-guide.md, pinned
$ ahood project                         # project guides for this repo's git remote
$ ahood project add alice/acme-api      # ./.claude/project.md, pinned
$ ahood project init acme-api           # ./acme-api/PROJECT.md, `project:` filled from git origin
$ ahood loop read alice/code-review-pass    # print a loop without installing it
$ ahood loop add alice/code-review-pass     # ./.claude/loops/alice@code-review-pass.md, pinned
$ ahood prompt get alice/brutalist-landing-page --product "a CLI"   # fill a prompt's inputs, print it
$ ahood agent add alice/pdf-tools
alice/pdf-tools is a skill, not an agent -- refusing to install it. Use `ahood skill add alice/pdf-tools` instead.
```

- **`ahood agent`, `ahood mcp`, `ahood doc`, `ahood project`, `ahood loop` and `ahood prompt` are strict.** A target of another kind is refused -- exit code `2`, naming the kind it found -- before anything is downloaded, prompted for, written, or sent. That covers `add`, `update`, `remove`, `edit`, `unpublish`, `share`/`unshare`, and `publish` (an existing entry of another kind is refused before anything is packed or uploaded); the read-only verbs refuse too, rather than show the wrong kind. `search` asks the registry for that kind only, `list` keeps only that kind of your own entries, and `update`/`outdated` with no argument consider only installed pins of that kind. `agent publish`/`mcp publish`/`doc publish`/`project publish`/`loop publish`/`prompt publish` imply their kind and reject a contradictory `--kind`.
- **Missing or unexpected kind metadata is refused, never guessed.** If the registry's answer carries no kind (or one this CLI doesn't handle), a kind-scoped command stops with exit `1` and points at the legacy form. `remove` reads the kind from the project's own files (the skill directory, the agent file, the mcp fingerprint in the lockfile, or a doc, project, or loop pin's recorded `kind`) and asks the registry only when those can't tell; if neither can, nothing is removed.
- **`ahood skill` is legacy and cross-kind in this release.** `ahood skill search` and `ahood skill list` include every kind, and `ahood skill add`/`remove`/... act on whatever kind the target is. `ahood skill update` and `ahood skill outdated` were removed (use `ahood sync` / `ahood status`); the kind-scoped `ahood <kind> update`/`outdated` remain. The exceptions are a doc, a project guide, a loop, and a prompt: `ahood skill add` refuses them and points at `ahood doc add` / `ahood project add` / `ahood loop add` / `ahood prompt get`. Add `--kind skill|agent|mcp|doc|project|loop|prompt` to any `ahood skill` verb (except `publish`, whose `--kind` keeps its original meaning) to scope it, or `--kind all` to spell out the cross-kind behavior.
- **Docs and loops install as one pinned file per owner/slug.** `ahood doc add` saves a doc's `DOC.md` to `.claude/docs/<owner>@<doc>.md` and pins it in `.claude/skills.lock.json` with `"kind": "doc"`; `ahood loop add` does the same for a loop's `LOOP.md`, to `.claude/loops/<owner>@<loop>.md` with `"kind": "loop"`. Both refuse to overwrite a file at that path that isn't pinned as that entry. `update`/`outdated`/`remove` manage those pins like any other kind. Kind dispatch is table-driven (`src/kind-info.ts`).
- **A project guide is one pinned file per repository.** `ahood project add` saves the guide's `PROJECT.md` to `.claude/project.md` and pins it with `"kind": "project"`. It never touches `CLAUDE.md` or `AGENTS.md` (point those at `.claude/project.md` yourself), refuses to overwrite an unpinned `.claude/project.md`, and refuses a second guide while another is pinned (`ahood project remove` it first). `ahood project init` fills the optional `project` frontmatter field from `git remote get-url origin`, normalized to `host/owner/repo` exactly as the registry does (credentials stripped; `--project <remote>` or `--no-project` to override). Bare `ahood project` lists the guides you can see for this repository's remote, through the hosted `get_project_guide` MCP tool.
- **A loop is a reusable procedure, not scoped to one repository.** It is pseudocode and rules for running a recurring kind of agentic session (a code review pass, a migration sweep, ...), meant to be installed the same way in many different projects -- unlike a project guide, `LOOP.md` has no `project` remote field, just `DOC.md`'s plain `name`/`description` frontmatter. `ahood loop init` has no `--project`/`--no-project` flags for that reason.
- **A prompt is filled in and pasted once, never installed.** `PROMPT.md` declares a required `name` and `intent` (its description), an optional list of `inputs` (each a `key`, an optional `label`, and an optional `default` -- an input with no `default` is required), and a body of at most 32 KB with `{{key}}` placeholders. `ahood prompt get <owner>/<prompt>[@version] --<key> <value> ...` fills it in one pass (a value containing `{{x}}` is inserted verbatim) and prints only the text, so it pipes; `--copy` puts it on the clipboard instead, `--json` prints the hosted `get_prompt` MCP tool's payload. A missing required input or an undeclared `--<key>` exits `2`, naming the key. `ahood prompt add`/`update`/`outdated`/`remove` (and `--kind prompt` on them) are refused with a pointer to `get`. Publishing checks the placeholders locally first: an undeclared `{{key}}`, or a declared input the body never uses, is refused before upload with an error naming the key.

**Migration plan for a strict `ahood skill`.** A future major version will make `ahood skill <verb>` skills-only by default, matching `agent` and `mcp`. Until then: (1) this release adds the strict groups and `--kind`, and labels `ahood skill` as legacy in `--help`; (2) a following minor release prints a stderr deprecation note when an `ahood skill` command actually touches a non-skill entry (stdout and `--json` unchanged); (3) the major release flips the default, keeping `ahood skill <verb> --kind all` as the explicit cross-kind escape hatch. Scripts that want today's behavior forever can pass `--kind all` now.

**`ahood skill update`/`ahood skill outdated` were removed (ahood#995)** after their deprecation in ahood#990: use the top-level `ahood sync`/`ahood status`, which cover every project on the machine instead of just the current one's lockfile. The kind-scoped `ahood agent|mcp|doc|project|loop update`/`outdated` stay.

**`ahood mcp <verb>` manages MCP server manifests** (`server.json`) in the registry. The local stdio MCP server that bare `ahood mcp` / `ahood mcp serve` used to start was removed in 0.17.0; bare `ahood mcp` now prints the mcp command list, like every other noun. The ahood registry's own MCP server (the hosted `https://www.ahood.dev/api/mcp`) comes with the ahood plugin.

## Keeping installs current: status, sync, pin, review

- **`ahood status`** asks the registry about everything in `~/.ahood/installed.json` (every install on this machine, in any project) and prints installed vs latest, updates available, pins, and -- on artifacts you own -- whether self-evolution is on and how many proposals wait for you. Installs recorded only in a project's `.claude/skills.lock.json` (from CLI versions before this file existed) are imported the first time `status`, `sync` or `pin` runs inside that project.
- **`ahood sync` never updates without consent.** For each install that is behind, it downloads the new version, shows a unified diff against the files on disk, and asks `y/N`. `--yes` accepts all, `--dry-run` only shows the diffs. With no terminal to ask on (piped, CI, an agent) and no `--yes`, it refuses -- exit `2` -- before downloading anything. Each accepted update is the ordinary atomic install run in that install's own project, so its project lockfile moves with it. An MCP server is updated the same way (env values redacted in its diff) unless the new version needs a secret or required variable the installed entry lacks; those are listed with an `ahood mcp update <ref>` hint.
- **`ahood pin <owner>/<slug>[@version]`** holds every install of it at one version (default: the one installed now); `sync` never moves it past that. `ahood unpin` releases it.
- **`ahood review`** lists your pending self-evolution proposals with their evidence and, in a terminal, asks approve/reject/skip for each; `ahood review approve <id> [--version <v>]` and `ahood review reject <id>` decide one from a script. Listing needs the token's `read` scope and deciding its `publish` scope; a token without one gets exit `4` and a hint to `ahood login` again.
- **`ahood snap create`** takes an optional structured header -- `--failed`, `--worked`, `--fix`, `--lesson`, `--artifact <owner/slug>` -- that your artifacts' self-evolution reads. A snap is private to you until you share it.

## Local activity tracking

`ahood track` keeps a metadata-only record of what your coding agents do in one project, on your machine, and `ahood activity` reads it back. It is **off until you turn it on**, per project and per device. Local tracking (`enable --local`) keeps everything on your machine: nothing is uploaded and no background process runs. `ahood track connect` additionally syncs it to your ahood account (see [Syncing](#syncing-ahood-track-connect) below). No harness setting is touched either way.

```
ahood track enable --local     # consent (a terminal asks you to type yes)
ahood track preview            # the exact fields one event carries, from a synthetic sample
ahood track                    # status: mode, project, consent, paused, queue size, dropped counts
ahood activity                 # sessions in this project's queue: state, tools, failed checks, plan progress
ahood activity show <event_id> # one recorded event with its session
ahood track pause              # stop recording; `resume` restarts it
ahood track disable            # withdraw consent for this project, keep the queued events
ahood track disable --delete-data   # ...and delete everything recorded for it on this machine
ahood track connect            # sync this project to your account (shows exactly what is sent, asks for consent)
```

- **Consent.** A project is the git toplevel of the current directory (the directory itself when there is no repository) and gets a random opaque id that is not derived from its path. `enable --local` prints what is recorded and asks you to type `yes`. With `--json` or no terminal it needs an explicit `--consent`; a generic `--yes` / `-y` **never** enables tracking (exit `2`), because consent to being recorded is its own decision, not a confirmation to skip. `ahood setup` in a terminal offers the same step for the current project, with the same text and the default no; it writes nothing for tracking before you type `yes`, and does not ask again in a project where you turned tracking on or off.
- **What is recorded.** Session, turn, tool, model-request and plan *structure*: timestamps, identifiers, the kind of tool (`test`, `lint`, `build`, `file_change`, `other`), exit code and a failure class, durations, token and cost counters, and a keyed hash (`check_key`) that lets the same check be recognised across runs. The event schema is a closed allowlist; an event with any other field is dropped and counted, never written. **Never recorded:** prompts and replies, commands, file paths and contents, command output, error text, environment values. A credential-shaped string in any field also drops the event.
- **Capture, and trusting the Codex hooks.** `enable` also sets up capture in the coding agents it finds, and `disable` removes only what it added (hooks or plugin entries you already had are left alone). For OpenCode that is the `@ahood/opencode-plugin` entry in its global config (capture works once that package version is published; the plugin records only in projects you enabled). For Claude Code it is 12 asynchronous hooks in this project's `.claude/settings.local.json`, which exit at once without your consent. Token usage comes from Claude Code's own transcripts, the main one and each subagent's: only the model, the time and the token counters of a request are taken, once per request, and a subagent's requests carry its agent id. A subagent's usage appears when it stops, or at the end of the session. `--no-capture` records consent only and changes no agent's configuration. For Codex it is five hooks (`SessionStart`, `PostModelRequest`, `PostToolUse`, `PermissionRequest`, `Stop`) in `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`), written with a backup and removed exactly. If you added hooks of your own to `hooks.json` after ahood's, Codex may ask you to re-trust those once `disable` has removed ahood's: its trust record includes each hook group's position, and ahood does not reorder your groups. All five run one fixed script under `~/.config/ahood/tracker/hooks/` that reads your consent first and exits at once, recording nothing, in a project you did not enable; an upgrade only moves what that script points at, so the command Codex trusts never changes. **Codex does not run a hook until you have trusted it, and it skips an untrusted one silently.** The first run in a project therefore asks twice: first "Trust this folder", then "Hooks need review: 5 hooks are new or changed" -- choose Review, then Trust all (or open `/hooks` inside Codex). Until then `ahood track` shows `Codex: installed not trusted` and `ahood doctor` warns; once the hooks are trusted but no Codex event has arrived yet it shows `not firing`, and `installed` after the first one. Codex gives a hook no exit code for a shell command, so for each one the `PostToolUse` hook looks in the session file Codex keeps on this machine (its rollout, inside `$CODEX_HOME` only) for the record with the same tool id, and takes **only the exit code** from it, with provenance `observed:rollout`. It reads at most the last 1 MB and waits at most 0.2 s. When the record is missing, late, of another shape or ambiguous, the result is "result not reported", never a guess: that is the case for a command Codex refused or could not start, a thread without a session file (`--ephemeral`), and a session folder that is a link to somewhere outside `$CODEX_HOME`. `AHOOD_CODEX_EXIT_CODES=off` in the environment Codex starts in turns this off; every Codex shell result is then "result not reported". `PostToolUse` and `PermissionRequest` hooks are asynchronous (Codex does not wait for them); the others are synchronous, about 70-100 ms each. With `approvals_reviewer = "auto_review"` in your Codex config, Codex answers permission prompts itself and none is recorded as "waiting for you". Codex's hosted tools (web search and the like) run on OpenAI's side and fire no hooks, so they are not recorded; there is no session-end hook in the set (it only fires on `/quit`, where Codex kills a running hook), so a Codex session's end is inferred from its silence.
- **Where.** `~/.config/ahood/tracker/` (`$XDG_CONFIG_HOME/ahood/tracker/`; `AHOOD_TRACKER_HOME` replaces the folder): folders `0700`, files `0600`. `consent.json`, a device secret `device.key` (created on first enable, keys the check hashes, never leaves the machine) and `queue/<project id>/` with append-only JSONL segments (each line under 4 KB), a cursor and a dropped-events log. The queue is capped (8 MiB, 14 days); what the caps delete is counted in `ahood track status`.
- **Check classification.** `test` (`npm|pnpm|yarn|bun test`, `vitest`, `jest`, `pytest`, `go test`, `cargo test`, `make test`, ...), `lint` (`eslint`, `ruff`, `mypy`, `tsc --noEmit`, `npm run lint`, ...), `build` (`tsc`, `next build`, `go build`, `cargo build`, `make`, `npm run build`, ...), `file_change`, otherwise `other`. A type check without output (`tsc --noEmit`) counts as lint, not build. Wrappers are looked through (`flock <file>`, `env VAR=...`, `timeout`, `nice`, `npx`, `bash -c "..."`), and so is a `$(...)` before the command. A make target or a script file (`node`, `tsx`, `bash`, `./x.sh`) counts only when its name says so: `make test-unit`, `make unit-tests`, `make typecheck`, `bash scripts/lint.sh`. `make ci`, `make check` or `node scripts/verify.mjs` stay `other`, because the name does not say what runs and your files are never read to find out.
- **Hidden exit codes.** When the shape of a command hides the check's own exit code, the check is recorded as "result not reported" (`exit_code: null`), never as passed: a pipe without `set -o pipefail` (`npm test | tail`), `|| true`, `; echo $?`, a background job, a check inside a loop or a condition, `set -e` or `${PIPESTATUS[0]}` outside a `bash -c "..."`. Only the shape of the command is looked at, never its output. Plain commands, `cd app && npm test`, `set -o pipefail`, `npm test || exit 1` and `npm test; rc=$?; ...; exit $rc` keep the real code. That code is the line's, so in `npm test && npm run deploy` a zero proves the tests passed, but a failure of the second command is recorded as a failure of the check.
- **Syncing (`ahood track connect`).** <a id="syncing-ahood-track-connect"></a>Shows the destination (API host and account), this device, the project and the exact field list that will be sent (the same list as `preview`), with what goes along with each upload: `batch_id` and `connection_id` (random), `adapter_version` (the ahood CLI version), `consent_version` (the version of the text you agreed to) and `platform` (your operating system family: `darwin`, `linux`, `win32` or `other`; never a release, an architecture or a device name). It then asks for consent that is its own decision: a terminal asks you to type `yes`; with `--json` or no terminal it needs `--consent`, and `--yes` / `-y` **never** suffices (exit `2`). It then runs a browser device flow with `purpose: "tracker"`, which mints a token that can only upload activity (`activity:write`, named "Tracker" in your account's tokens). That token is stored **separately from your CLI login**: `~/.config/ahood/tracker/connections/<project id>.json`, mode `0600`, never in `credentials.json` and never in an environment variable, so a hook process cannot read it. A project connected with 1.0.4 or older sends no `platform`: it keeps syncing as it did and is not asked again until you run `ahood track connect` there, which shows the new text and needs no new browser approval. Events recorded before `connect` stay on this machine; only what is recorded afterwards is uploaded. A server without the activity route is detected before anything is minted: `connect` exits `5` with "Tracking is unavailable on this server", and tracking stays local.
- **The worker.** A background process, one per OS user, uploads every syncing project. It is started lazily, by the first event a syncing project records when none is running (a hidden entry of the CLI itself, detached and unref'd, the same shape as the background update check), and exits after 5 idle minutes with nothing pending and no active session, as soon as no project syncs, or on SIGTERM. A hook never uploads anything itself. `worker.pid` is claimed with an exclusive create and records the pid and host, so a second worker exits at once and a pid file left by a crash is reclaimed; a crashed worker loses nothing, because the queue, the cursor and the unacknowledged batch are all on disk. **It runs from a stable copy of its own code**, not from where the CLI happened to be running: `npx` unpacks into `~/.npm/_npx/<hash>`, which npm can garbage-collect under a live worker, so the worker's few compiled modules (it imports no third-party package) are copied to `~/.config/ahood/tracker/runtime/<version>-<hash>/` when a worker has to start. An upgrade does not restart a running worker; the next start uses the new copy.
- **What is uploaded and when.** `POST /api/v1/activity/batches`, in batches within the server's caps (500 events, well under 512 KB). Failures (`tool.failed`, `turn.failed`), questions to you (`input.requested`) and `session.ended` go out at once; everything else every 10 seconds; a `tracker.heartbeat` for each active session every 30 seconds. The server wants a contiguous `seq` per connection starting at 1, and one connection is one project and one harness, so each harness gets its own random connection id and counter, assigned when a batch is built (the queue holds a placeholder). The built batch is saved before its first send and every retry sends those exact bytes, so a lost response is a replay, never a `409`. Failures back off from 2 s, doubling to 5 min (`Retry-After` is honoured); a `401`/`403` (revoked) stops uploading and `track status` says so until you run `track connect` again; a `503` from the switch-off is "sync paused by the server" and is retried later; a batch the server refuses for good (`400`/`413`) is counted and skipped. Per-record refusals are counted by reason in `status`.
- **Pause, resume, disable.** Consent is checked again before every upload. `track pause` stops recording and uploading immediately and **drops what had not been uploaded**: nothing recorded around a pause is ever sent later. `track disable` stops syncing, deletes the upload credential from this machine and stops the worker when no project is syncing; the recorded data is kept unless you add `--delete-data`. That deletes everything the tracker folder holds for this project: its queue, upload state and credential, what the hooks remember of its sessions, and its entries in `consent.json`, `capture.json` and `skipped.json`. With no entry in `consent.json` tracking is off, and a hook or an upload still running at that moment deletes what it wrote. A session that is still open in the project writes the folder's path back to `skipped.json` at its next hook, as a session in any folder without consent does; it is listed for 7 days under `track status`. If something cannot be deleted, tracking is off all the same, the command says what is left, and running it again finishes the job. If another folder in `consent.json` has the same project id (a record copied by hand), only this folder is turned off and nothing is deleted; the last folder with that id takes the data along. `pause` there does not drop what waits to be uploaded while the other folder is syncing: it may be that folder's, and still goes out through it. When `consent.json` exists but cannot be read, or its record of this project cannot be used, `track status --json` has `mode: "unknown"` and every command that depends on it fails and says where the file and the data are; none of them takes that for "not enabled" or writes over it. Kept are the files that belong to the device (`device.key`, the worker's code) and what was already uploaded, which you delete in your ahood account. A session that also ran in another tracked project keeps its state for that one, and session files of version 1.0.3 or older that cannot be told apart go within 14 days. Unsent activity is bound to the account the project was connected as: connecting as a different account refuses until you log back in or pass `--discard-queued`, and a credential for another account is never used for the queue.
- **Status.** `ahood track` shows, for a syncing project: the state (`syncing`, `waiting`, `paused`, `server_paused`, `revoked`, `unavailable`), the destination account, whether the worker is running, the last successful upload and last contact, events pending and how old the oldest is, the lag of the last batch (event to queue, queue to server), the server's cursor per connection, rejected counts by reason (a record the server refuses for good is committed server-side as a tombstone, so it never holds the cursor back and is never resent), how many sessions active in the last 10 minutes have reached the server's event limit (`sessions_at_limit`; later events of such a session are not counted, so its totals may be too low), and the ranges the offline caps dropped. The queue keeps its caps while offline (8 MiB, 14 days); what they delete is reported there. The same data is under `sync` in `--json`.
- **Upgrading.** With tracking never enabled, no command creates the tracker folder or any file in it, and `ahood doctor` says nothing about tracking. Once a consent file exists, `doctor` adds one `local tracking` row.

## Commands

<!-- Generated from src/help.ts's COMMANDS_HELP by scripts/sync-readme.mjs --
     do not hand-edit the table below. Run `npm run sync-readme` after
     changing COMMANDS_HELP to regenerate it. -->

<!-- COMMANDS_TABLE_START -->
### Account and installs

| Command | What it does |
| --- | --- |
| `ahood login` | Device-code browser login, stores a token locally. |
| `ahood logout [--json]` | Removes the stored token. |
| `ahood whoami [--json]` | Reports whether your stored token still authenticates. |
| `ahood token create <name> [--json]\|list [--json]\|revoke <id> [--yes] [--json]` | Manage personal API tokens. |
| `ahood status [--json] [--no-evolution]` | Show every install on this machine against the registry: updates, pins, and evolution on your own artifacts. |
| `ahood sync [<owner>/<slug> \| <slug> ...] [--yes] [--dry-run] [--json]` | Update installs that are behind, showing each one's diff and asking y/N first. |
| `ahood pin <owner>/<slug>[@version] [--json]` | Hold an install at one version so `ahood sync` never moves it past that. |
| `ahood unpin <owner>/<slug> [--json]` | Remove a pin so `ahood sync` offers the latest version again. |
| `ahood review [show <id> \| approve <id> [--version <semver>] \| reject <id>] [--limit <n>] [--json]` | List the self-evolution proposals waiting for your review with their diffs, and approve or reject them. |
| `ahood evolution [enable <owner/slug> [--give-consent] \| disable <owner/slug> \| mode <owner/slug> [--promotion review\|automatic] [--probes off\|shadow\|gate] [--yes\|-y] \| auto-enroll on\|off [--give-consent]] [--json]` | Enrol your artifacts in self-evolution, set their modes, and see where each one stands. |
| `ahood track [status \| enable --local [--consent] [--no-capture] \| preview \| pause \| resume \| disable [--delete-data] \| connect [--consent] [--discard-queued]] [--json]` | Opt in to activity tracking for this project (OpenCode, Claude Code, Codex CLI), local or synced to your account: status, consent, preview, connect, pause and removal. |
| `ahood activity [show <event_id>] [--json]` | Show what local tracking recorded for this project: sessions, checks, failures, plan progress. |
| `ahood find [<query>] [--kind <kind>] [--sort recent\|updated] [--limit <n>] [--json]` | Find skills, agents, MCP servers, docs, project guides, loops and prompts in the registry. |
| `ahood try <owner>/<slug> [--json]` | Print an artifact's root document (SKILL.md, AGENT.md, LOOP.md, ...) without installing it. |
| `ahood stats [--json]` | Show your own artifacts with their views, reads and downloads, the totals, recent activity and self-evolution counts. |
| `ahood feedback "<message>" [--kind bug\|idea\|search_miss\|confusing\|praise] [--query <q>] [--artifact <owner/slug>] [--json]` | Send feedback (a bug, an idea, a search that found nothing, something confusing, praise) to the ahood team. |
| `ahood setup [claude\|codex\|opencode] [--remove <harness>] [--yes] [--dry-run] [--store-token\|--no-store-token] [--no-auto-update]` | Add ahood (MCP server and /ahood commands) to Claude Code, Codex or opencode, or remove it again. |
| `ahood doctor [--offline] [--json]` | Check each harness's ahood setup, the MCP server, your login and the CLI version. |
| `ahood completion <bash\|zsh\|fish>` | Print a shell completion script for the command names. |

### Skill (legacy, cross-kind)

| Command | What it does |
| --- | --- |
| `ahood skill search <query> [--json] [--limit <n>]` | Search published skills. |
| `ahood skill view\|show <owner>/<skill> [--json] [--web]` | Show a single skill's details -- tags, license, homepage, repository, dates, and more -- without installing it (alias: ahood skill show). |
| `ahood skill read <owner>/<skill> [--json]` | Print a skill's full SKILL.md content, without installing it. |
| `ahood skill versions <owner>/<skill> [--json]` | List a skill's published-version history -- version, changelog, size, and publish date. |
| `ahood skill diff <owner>/<skill> <versionA> <versionB> [--json]` | Show what changed between two published versions -- a SKILL.md diff plus an added/removed/changed file summary. |
| `ahood skill list [--json]` | List your own skills. |
| `ahood skill add <owner>/<skill>[@version] [--json]` | Install a skill into .claude/skills/, pinned in the lockfile. |
| `ahood skill remove <owner>/<skill> [--yes] [--json]` | Uninstall and unpin a skill (local only, prompts for confirmation unless --yes is passed). |
| `ahood skill edit <owner>/<skill> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update a skill you own, changing only the flags you pass. |
| `ahood skill unpublish <owner>/<skill>[@version] [--yes] [--json]` | Delete a skill from the registry for every consumer, or yank a single version, not just your local install (prompts for confirmation unless --yes is passed). |
| `ahood skill share <owner>/<skill> --group <group> [--json]` | Share a skill you own with a group. |
| `ahood skill unshare <owner>/<skill> --group <group> [--json]` | Stop sharing a skill you own with a group. |
| `ahood skill init [name] [--json]` | Scaffold a new skill folder with a minimal, valid SKILL.md. |
| `ahood skill publish <owner>/<skill>@<version> [--path <dir>] [--kind skill\|agent\|mcp\|doc\|project\|loop\|prompt] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of a skill, agent, mcp server manifest, doc, project guide, loop, or prompt from a folder containing SKILL.md, AGENT.md, server.json, DOC.md, PROJECT.md, LOOP.md, or PROMPT.md, creating the skill first if it doesn't already exist. |

### Agent

| Command | What it does |
| --- | --- |
| `ahood agent search <query> [--json] [--limit <n>]` | Search published agents. |
| `ahood agent view\|show <owner>/<agent> [--json] [--web]` | Show a single agent's details without installing it (alias: ahood agent show). |
| `ahood agent read <owner>/<agent> [--json]` | Print a published agent's AGENT.md, without installing it. |
| `ahood agent versions <owner>/<agent> [--json]` | List a agent's published-version history. |
| `ahood agent diff <owner>/<agent> <versionA> <versionB> [--json]` | Show what changed between two published versions of an agent. |
| `ahood agent list [--json]` | List your own agents. |
| `ahood agent add <owner>/<agent>[@version] [--json]` | Install an agent into .claude/agents/<owner>@<agent>.md, pinned in the lockfile. |
| `ahood agent update [<owner>/<agent> ...] [--dry-run] [--json]` | Move agent pins forward to the latest version. |
| `ahood agent outdated [<owner>/<agent> ...] [--json]` | Read-only staleness check for installed agents. |
| `ahood agent remove <owner>/<agent> [--yes] [--json]` | Uninstall and unpin an agent (local only, prompts unless --yes is passed). |
| `ahood agent edit <owner>/<agent> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update an agent you own, changing only the flags you pass. |
| `ahood agent unpublish <owner>/<agent>[@version] [--yes] [--json]` | Delete an agent from the registry for every consumer, or yank one version (prompts unless --yes is passed). |
| `ahood agent share <owner>/<agent> --group <group> [--json]` | Share an agent you own with a group. |
| `ahood agent unshare <owner>/<agent> --group <group> [--json]` | Stop sharing an agent you own with a group. |
| `ahood agent init [name] [--json]` | Scaffold a new agent folder with a minimal, valid AGENT.md. |
| `ahood agent publish <owner>/<agent>@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of an agent from a folder containing AGENT.md, creating it first if it doesn't exist yet. |

### MCP (server manifests)

| Command | What it does |
| --- | --- |
| `ahood mcp search <query> [--json] [--limit <n>]` | Search published MCP server manifests. |
| `ahood mcp view\|show <owner>/<server> [--json] [--web]` | Show a single MCP server manifest's details without installing it (alias: ahood mcp show). |
| `ahood mcp read <owner>/<server> [--json]` | Print a published MCP server manifest's server.json, without installing it. |
| `ahood mcp versions <owner>/<server> [--json]` | List a MCP server manifest's published-version history. |
| `ahood mcp diff <owner>/<server> <versionA> <versionB> [--json]` | Show what changed between two published versions of an MCP server manifest. |
| `ahood mcp list [--json]` | List your own MCP server manifests. |
| `ahood mcp add <owner>/<server>[@version] [--json]` | Install an MCP server manifest into an entry in .mcp.json, pinned in the lockfile. |
| `ahood mcp update [<owner>/<server> ...] [--dry-run] [--json]` | Move MCP server manifest pins forward to the latest version. |
| `ahood mcp outdated [<owner>/<server> ...] [--json]` | Read-only staleness check for installed MCP server manifests. |
| `ahood mcp remove <owner>/<server> [--yes] [--json]` | Uninstall and unpin an MCP server manifest (local only, prompts unless --yes is passed). |
| `ahood mcp edit <owner>/<server> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update an MCP server manifest you own, changing only the flags you pass. |
| `ahood mcp unpublish <owner>/<server>[@version] [--yes] [--json]` | Delete an MCP server manifest from the registry for every consumer, or yank one version (prompts unless --yes is passed). |
| `ahood mcp share <owner>/<server> --group <group> [--json]` | Share an MCP server manifest you own with a group. |
| `ahood mcp unshare <owner>/<server> --group <group> [--json]` | Stop sharing an MCP server manifest you own with a group. |
| `ahood mcp init [name] [--json]` | Scaffold a new MCP server manifest folder with a minimal, valid server.json. |
| `ahood mcp publish <owner>/<server>@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of an MCP server manifest from a folder containing server.json, creating it first if it doesn't exist yet. |

### Doc

| Command | What it does |
| --- | --- |
| `ahood doc search <query> [--json] [--limit <n>]` | Search published docs. |
| `ahood doc view\|show <owner>/<doc> [--json] [--web]` | Show a single doc's details without installing it (alias: ahood doc show). |
| `ahood doc read <owner>/<doc> [--json]` | Print a published doc's DOC.md, without installing it. |
| `ahood doc versions <owner>/<doc> [--json]` | List a doc's published-version history. |
| `ahood doc diff <owner>/<doc> <versionA> <versionB> [--json]` | Show what changed between two published versions of a doc. |
| `ahood doc list [--json]` | List your own docs. |
| `ahood doc add <owner>/<doc>[@version] [--json]` | Install a doc into .claude/docs/<owner>@<doc>.md, pinned in the lockfile. |
| `ahood doc update [<owner>/<doc> ...] [--dry-run] [--json]` | Move doc pins forward to the latest version. |
| `ahood doc outdated [<owner>/<doc> ...] [--json]` | Read-only staleness check for installed docs. |
| `ahood doc remove <owner>/<doc> [--yes] [--json]` | Uninstall and unpin a doc (local only, prompts unless --yes is passed). |
| `ahood doc edit <owner>/<doc> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update a doc you own, changing only the flags you pass. |
| `ahood doc unpublish <owner>/<doc>[@version] [--yes] [--json]` | Delete a doc from the registry for every consumer, or yank one version (prompts unless --yes is passed). |
| `ahood doc share <owner>/<doc> --group <group> [--json]` | Share a doc you own with a group. |
| `ahood doc unshare <owner>/<doc> --group <group> [--json]` | Stop sharing a doc you own with a group. |
| `ahood doc init [name] [--json]` | Scaffold a new doc folder with a minimal, valid DOC.md. |
| `ahood doc publish <owner>/<doc>@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of a doc from a folder containing DOC.md, creating it first if it doesn't exist yet. |

### Project

| Command | What it does |
| --- | --- |
| `ahood project [--remote <git-remote>] [--json]` | List the project guides you can see for this repository's git remote. |
| `ahood project search <query> [--json] [--limit <n>]` | Search published project guides. |
| `ahood project view\|show <owner>/<slug> [--json] [--web]` | Show a single project guide's details without installing it (alias: ahood project show). |
| `ahood project read <owner>/<slug> [--json]` | Print a published project guide's PROJECT.md, without installing it. |
| `ahood project versions <owner>/<slug> [--json]` | List a project guide's published-version history. |
| `ahood project diff <owner>/<slug> <versionA> <versionB> [--json]` | Show what changed between two published versions of a project guide. |
| `ahood project list [--json]` | List your own project guides. |
| `ahood project add <owner>/<slug>[@version] [--json]` | Install a project guide into .claude/project.md, pinned in the lockfile. |
| `ahood project update [<owner>/<slug> ...] [--dry-run] [--json]` | Move project guide pins forward to the latest version. |
| `ahood project outdated [<owner>/<slug> ...] [--json]` | Read-only staleness check for installed project guides. |
| `ahood project remove <owner>/<slug> [--yes] [--json]` | Uninstall and unpin a project guide (local only, prompts unless --yes is passed). |
| `ahood project edit <owner>/<slug> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update a project guide you own, changing only the flags you pass. |
| `ahood project unpublish <owner>/<slug>[@version] [--yes] [--json]` | Delete a project guide from the registry for every consumer, or yank one version (prompts unless --yes is passed). |
| `ahood project share <owner>/<slug> --group <group> [--json]` | Share a project guide you own with a group. |
| `ahood project unshare <owner>/<slug> --group <group> [--json]` | Stop sharing a project guide you own with a group. |
| `ahood project init [name] [--project <git-remote> \| --no-project] [--json]` | Scaffold a new project guide folder with a minimal, valid PROJECT.md. |
| `ahood project publish <owner>/<slug>@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of a project guide from a folder containing PROJECT.md, creating it first if it doesn't exist yet. |

### Loop

| Command | What it does |
| --- | --- |
| `ahood loop search <query> [--json] [--limit <n>]` | Search published loops. |
| `ahood loop view\|show <owner>/<loop> [--json] [--web]` | Show a single loop's details without installing it (alias: ahood loop show). |
| `ahood loop read <owner>/<loop> [--json]` | Print a published loop's LOOP.md, without installing it. |
| `ahood loop versions <owner>/<loop> [--json]` | List a loop's published-version history. |
| `ahood loop diff <owner>/<loop> <versionA> <versionB> [--json]` | Show what changed between two published versions of a loop. |
| `ahood loop list [--json]` | List your own loops. |
| `ahood loop add <owner>/<loop>[@version] [--json]` | Install a loop into .claude/loops/<owner>@<loop>.md, pinned in the lockfile. |
| `ahood loop update [<owner>/<loop> ...] [--dry-run] [--json]` | Move loop pins forward to the latest version. |
| `ahood loop outdated [<owner>/<loop> ...] [--json]` | Read-only staleness check for installed loops. |
| `ahood loop remove <owner>/<loop> [--yes] [--json]` | Uninstall and unpin a loop (local only, prompts unless --yes is passed). |
| `ahood loop edit <owner>/<loop> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update a loop you own, changing only the flags you pass. |
| `ahood loop unpublish <owner>/<loop>[@version] [--yes] [--json]` | Delete a loop from the registry for every consumer, or yank one version (prompts unless --yes is passed). |
| `ahood loop share <owner>/<loop> --group <group> [--json]` | Share a loop you own with a group. |
| `ahood loop unshare <owner>/<loop> --group <group> [--json]` | Stop sharing a loop you own with a group. |
| `ahood loop init [name] [--json]` | Scaffold a new loop folder with a minimal, valid LOOP.md. |
| `ahood loop publish <owner>/<loop>@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of a loop from a folder containing LOOP.md, creating it first if it doesn't exist yet. |

### Prompt

| Command | What it does |
| --- | --- |
| `ahood prompt get <owner>/<prompt>[@version] [--<key> <value> ...] [--copy] [--json]` | Fill a prompt's inputs and print the text, ready to paste into an agent once. |
| `ahood prompt search <query> [--json] [--limit <n>]` | Search published prompts. |
| `ahood prompt view\|show <owner>/<prompt> [--json] [--web]` | Show a single prompt's details without installing it (alias: ahood prompt show). |
| `ahood prompt read <owner>/<prompt> [--json]` | Print a published prompt's PROMPT.md, without installing it. |
| `ahood prompt versions <owner>/<prompt> [--json]` | List a prompt's published-version history. |
| `ahood prompt diff <owner>/<prompt> <versionA> <versionB> [--json]` | Show what changed between two published versions of a prompt. |
| `ahood prompt list [--json]` | List your own prompts. |
| `ahood prompt edit <owner>/<prompt> [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--json]` | Update a prompt you own, changing only the flags you pass. |
| `ahood prompt unpublish <owner>/<prompt>[@version] [--yes] [--json]` | Delete a prompt from the registry for every consumer, or yank one version (prompts unless --yes is passed). |
| `ahood prompt share <owner>/<prompt> --group <group> [--json]` | Share a prompt you own with a group. |
| `ahood prompt unshare <owner>/<prompt> --group <group> [--json]` | Stop sharing a prompt you own with a group. |
| `ahood prompt init [name] [--json]` | Scaffold a new prompt folder with a minimal, valid PROMPT.md. |
| `ahood prompt publish <owner>/<prompt>@<version> [--path <dir>] [--name <text>] [--tagline <text>] [--tags <comma,separated>] [--license <id>] [--homepage <url>] [--repository <url>] [--changelog <text>] [--json]` | Publish a new version of a prompt from a folder containing PROMPT.md, creating it first if it doesn't exist yet. |

### Group

| Command | What it does |
| --- | --- |
| `ahood group create <name> [--description <text>] [--json]` | Create a private group, becoming its owner. |
| `ahood group list [--json]` | List groups you own or belong to. |
| `ahood group members <group> [--json]` | List a group's members and their role (owner-only visible to members). |
| `ahood group invite-link <group> [--json]` | Create (or regenerate) a shareable invite link for a group you own. |
| `ahood group join <invite-url-or-token> [--json]` | Join a group using an invite link or its raw token. |
| `ahood group remove-member <group> <username> [--yes] [--json]` | Remove a member from a group you own (prompts for confirmation unless --yes is passed). |
| `ahood group leave <group> [--yes] [--json]` | Leave a group you belong to (prompts for confirmation unless --yes is passed). |
| `ahood group delete <group> [--yes] [--json]` | Permanently delete a group you own (prompts for confirmation unless --yes is passed). |

### Snap

| Command | What it does |
| --- | --- |
| `ahood snap create <content> [--tags tag1,tag2] [--failed <t>] [--worked <t>] [--fix <t>] [--lesson <t>] [--artifact <owner/slug or slug>]... [--used <owner/slug[@version]>]... [--model <id>] [--no-context] [--json]` | Capture a new private snap, from an argument or piped stdin. |
| `ahood snap list [--json] [--limit <n>] [--tags tag1,tag2]` | List your own snaps, most recent first. |
| `ahood snap search <query> [--json] [--limit <n>] [--tags tag1,tag2]` | Search your own snaps by content. |
| `ahood snap show <id> [--json]` | Print a single snap's full content. |
| `ahood snap remove <id> [--yes] [--json]` | Permanently delete a snap (prompts for confirmation unless --yes is passed). |
| `ahood snap share <id> [--json]` | Mint (or return the existing) shareable link for a snap. |
| `ahood snap unshare <id> [--yes] [--json]` | Revoke a snap's share link (the snap itself is untouched; prompts for confirmation unless --yes is passed). |
| `ahood snap tags <id> [tag ...] [--clear] [--json]` | Print a snap's tags, or replace them with the tags given. |

### Task

| Command | What it does |
| --- | --- |
| `ahood task new <title> [--body <text\|->] [--tags a,b] [--check "item"]... [--json]` | Create a private task, optionally with a checklist. |
| `ahood task ls [--status open\|in_progress\|done\|dropped] [--tags a,b] [--q <text>] [--limit <n>] [--json]` | List your tasks, most recently active first. |
| `ahood task show <id> [--json]` | Show a task with its checklist and progress log. |
| `ahood task note <id> <text> [--json]` | Append a progress note (or pipe it on stdin). |
| `ahood task check <id> <item-id\|number>... [--uncheck] [--json]` | Tick (or untick) checklist items. |
| `ahood task add-item <id> "<text>"... [--json]` | Add checklist items to a task. |
| `ahood task start <id> [--json]` | Mark a task in progress. |
| `ahood task done <id> [--evidence <url>] [--lesson <text>] [--fix <text>] [--json]` | Close a task as done, optionally keeping a lesson. |
| `ahood task drop <id> [--delete] [--lesson <text>] [--json]` | Close a task as dropped (or delete it outright). |
| `ahood task sync [--json]` | Replay task writes queued while offline. |
| `ahood task import --from claude\|beads\|github [--list <dir\|id>] [--path <issues.jsonl>] [--repo owner/name] [--label x] [--include-done] [--dry-run] [--json]` | Create tasks from Claude Code Tasks, Beads or GitHub issues (one-way). |
<!-- COMMANDS_TABLE_END -->

Run `ahood --help`, `ahood skill --help`, `ahood agent --help`, `ahood mcp --help`, `ahood group --help`, `ahood snap --help`, or `ahood <command> --help` (also `ahood help <command>` / `ahood help <skill|agent|mcp|group|snap> <verb>`) for the same reference — including per-command flags and examples — directly in your terminal. `ahood --version` prints the installed CLI version.

## Exit codes

Stable across releases, safe to branch on in a script:

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | General error |
| `2` | Usage or validation error (bad arguments, or the server rejected the request as invalid) |
| `4` | Authentication required or rejected (not logged in, or the token was refused) |
| `5` | Not found: the registry has no such artifact, or a command that acts on an install (`remove`, `pin`/`unpin`, `update <owner>/<skill>`) named one that is not installed here |
| `6` | Network/transport error, an upstream server (5xx) error, or a rate limit/timeout (429, 408) -- safe to retry |

"Not installed" is `5` wherever a command is told to act on a named install: `ahood skill remove`, `ahood pin`/`ahood unpin`, and `ahood <kind> update <owner>/<slug>`. `update` still updates the other targets named alongside it; if one of those fails for another reason as well, the run exits `1`. A no-argument `update` never exits `5` -- it only ever considers what is installed.

## JSON output

`--json` is one contract across commands, safe to build a script or an agent on:

- **stdout is exactly one JSON document**, on success and on failure, and nothing else. Progress lines, warnings and hints go to stderr.
- **Keys are snake_case.** Three older outputs used camelCase; the snake_case key is now there too and the camelCase one stays as a deprecated alias: `expires_at` (`expiresAt`) in `group invite-link`, `profile_status` (`profileStatus`) in `whoami`, and `user_id` / `avatar_url` / `joined_at` (`userId` / `avatarUrl` / `joinedAt`) on each member in `group members`.
- **A failure is `{"error": "<message>", "exit_code": <n>}`** on stdout. The same message still goes to stderr, and the process exits with that same code (the [exit codes](#exit-codes) above), so a script can read whichever is convenient:

  ```
  $ ahood skill view alice/nope --json
  {"error":"Not found","exit_code":5}        # stdout; stderr has the message, $? is 5
  ```

  `ahood whoami --json` keeps the fields it always had and adds these two to a failed check, e.g. `{"authenticated":false,"reason":"invalid_token","error":"...","exit_code":4}`. Three batch commands that finish with some items failed print their normal document, not this one, and exit `1`: `ahood sync --json` (each failure is a `results` entry), `ahood <kind> update --dry-run --json` (the failures are named on stderr) and `ahood task sync --json` (`{sent, remaining, ids, failure}`; it stops at the first failed write and keeps the rest queued).
- **JSON mode never prompts.** A command that would ask for confirmation needs `--yes` with `--json` (exit `2` otherwise, before anything is sent), `add --json` reads an MCP server's secrets from the environment only, and `ahood login`, which waits on a browser, refuses `--json`; set `AHOOD_TOKEN` instead. `ahood <kind> update` takes `--json` only with `--dry-run`; `ahood sync --yes --json` is the JSON way to apply updates.

What the write commands print:

| Command | `--json` document |
| --- | --- |
| `<kind> add` | `{owner, skill, version, kind, installed_path}` |
| `<kind> remove --yes` | `{owner, skill, removed, mcp_entry}`; `mcp_entry` is `none`, `removed`, `left` (still in `.mcp.json`, remove it by hand) or `unchecked` (`.mcp.json` could not be read) |
| `<kind> edit` | the updated entry: `{owner, skill, slug, tagline, license, tags, ...}` |
| `<kind> publish` | `{version, status}`, plus `created` when this publish created the entry |
| `<kind> unpublish --yes` | `{owner, skill, unpublished}`, or `{owner, skill, version, yanked}` for a single version |
| `<kind> share` / `unshare` | `{owner, skill, group, shared}` |
| `<kind> init` | `{kind, name, path}` |
| `group create` | the new group: `{id, slug, name, ...}` |
| `group join` | `{joined, slug, name}` |
| `group leave --yes` / `remove-member --yes` | `{left, slug, username}` / `{removed, slug, username}` |
| `group delete --yes` | `{deleted, slug}` |
| `snap create` | `{id, created_at}` |
| `snap remove --yes` / `unshare --yes` | `{id, deleted}` / `{id, shared}` |
| `token create` | the new token's object, raw `token` included (shown only this once) |
| `token revoke --yes` | `{id, revoked}` |
| `feedback` | `{id, kind, sent}` |
| `logout` | `{logged_out}` |
| `track` / `track status` | `{mode, enabled, paused, project, consent, queue, dropped, capabilities, state_home, consent_file_unreadable}` |
| `track enable --local --consent` | `{enabled, already_enabled, mode, project_id, root, paused, fields, consent_version, consented_at, state_home}` |
| `track preview` | `{synthetic, enabled, would_write_to, enabled_fields, never_recorded, fields, upload_fields, sample_event}` |
| `track pause` / `resume` | `{project_id, paused, mode}` |
| `track disable` | `{disabled, was_enabled, project_id, data_deleted, data_kept}`, and `shared_id: true` when another folder has the same project id and nothing was deleted |
| `activity` | `{project_id, tracking, events, corrupt_lines, sessions, totals}`; `activity show <event_id>` is `{event, session}` and exits `5` when the event is not in the queue |

## Compatibility

Surfaces that are stable across releases on purpose, because something outside this codebase depends on their exact shape:

- **`User-Agent` header.** Every request sends `User-Agent: @ahood/cli/<version>` (e.g. `@ahood/cli/0.9.0`), built in `src/http.ts` from this package's own `name` and `version` in `package.json`. This is deliberately a plain, stable, parseable string rather than an opaque one, because it is exactly what a WAF/firewall allowlist rule needs to scope a rate limit or block rule to browser page traffic without also catching the CLI. **Changing this header's shape (its format, delimiter, or what it's derived from) is a breaking change** for anyone who has written a rule against it, even though nothing in this CLI's own test suite would fail — treat it with the same care as the [exit codes](#exit-codes) below. If it ever needs to carry more than name/version (for example OS or Node version, to make a spoofed string easier to tell apart from a real one), that's a deliberate compatibility change too and belongs in this same section, documented to match exactly what the code sends.

## Shell completion

```
# bash
ahood completion bash >> ~/.bashrc

# zsh
ahood completion zsh >> ~/.zshrc

# fish
ahood completion fish > ~/.config/fish/completions/ahood.fish
```

## Using ahood from an AI agent

`ahood` is built to be driven by an AI agent (Claude Code or otherwise) as comfortably as by a human at a terminal:

- **No interactive login required.** Set `AHOOD_TOKEN` once (a personal API token from `ahood token create <name>`) and every command works non-interactively.
- **Structured output everywhere.** `--json` is available on every read command and on `publish`/`update`, so an agent never has to scrape human-formatted text.
- **Predictable failure.** A stable, documented [exit code](#exit-codes) per failure class, and error messages that never leak raw upstream infrastructure details — safe to surface directly to an agent's reasoning loop.
- **A plugin for the agent itself.** `npx @ahood/cli setup` installs the ahood plugin for Claude Code, Codex or opencode: the hosted ahood MCP server, the `using-ahood` skill that teaches an agent when and how to use ahood, and the `/ahood` commands. (`ahood help useme` and the local `ahood mcp serve` server were removed in 0.17.0.)
- **A real "start here."** `ahood skill init <name>`, `ahood agent init <name>`, and `ahood mcp init <name>` scaffold a `SKILL.md`, `AGENT.md`, or `server.json` that passes the registry's publish validation, rather than requiring an agent to know each format up front.

## Development

```
git clone https://github.com/AlexKay28/ahood-cli.git
cd ahood-cli
npm install
npm run build   # compile TypeScript -> dist/
npm test        # run the vitest suite
```

If you add or change a command, update `src/help.ts`'s `COMMANDS_HELP` and then run `npm run sync-readme` to regenerate the table above and `npm run emit-commands` to regenerate `commands.json` (the machine-readable copy the website's /docs list is built from) — CI fails (`node scripts/sync-readme.mjs --check`, and `tests/commands-json.test.ts`) if either is out of sync.

Full reference, including personal API tokens, the public REST API, and the MCP server: **https://www.ahood.dev/docs**

## License

[MIT](LICENSE)
