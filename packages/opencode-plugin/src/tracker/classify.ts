import { createHmac } from "node:crypto";
import { CHECK_LABELS, type CheckLabel, type ToolCategory, type ToolInfo } from "./agent-activity/schema.js";
import { parseShell, type ShellList } from "./shell-parse.js";
import { findCommand } from "./shell-shape.js";

// Turns what a harness reports about a shell command into the closed, metadata
// -only ToolInfo the event schema allows (ahood#2139). The command text is read
// here and nowhere else: it is classified, hashed and dropped. What leaves this
// file is a category, an exit code, a failure class and a keyed hash -- never a
// substring of the command and never any of its output.
//
// CLASSIFIER RULES (the first matching simple command wins, in reading order; shell-shape.ts finds them, inside
// groups, loops and substitutions too, and never in a quoted argument, a comment or a heredoc body):
//   test       npm|pnpm|yarn|bun test / t, `run test*`; vitest, jest, mocha, pytest, py.test,
//              python -m pytest|unittest, go test, cargo test|nextest, deno test, playwright test,
//              rspec, phpunit, tox, dotnet test, mvn|gradle test, make test, `node --test`, and `node <script>` whose file name is a test (test.js, add.test.mjs).
//   by name    a make target or a script file (node, tsx, ts-node, bash, sh, ./x.sh) counts only when its name says
//              test, lint or build: see categoryOfName and categoryOfScript (ahood-cli#322).
//   lint       eslint, ruff, flake8, pylint, mypy, pyright, prettier, biome, shellcheck, golangci-lint,
//              go vet, cargo clippy|fmt, next lint, `tsc --noEmit` (a type check is static analysis,
//              not a build: nothing is produced), npm/pnpm/yarn/bun `run lint*|typecheck*|type-check*|check-types`,
//              make lint.
//   build      tsc (emitting), next|vite|nuxt|astro build, webpack, rollup, esbuild, tsup, go build,
//              cargo build|check, mvn package|compile|install, gradle build, docker build, make /
//              make all|build, npm/pnpm/yarn/bun `run build*`.
//   file_change  patch, git apply, sed -i, perl -pi; and (classifyToolKind) the edit/write tools of a harness.
//   other      everything else.
// Wrappers are looked through: flock, bash -c "...", and the WRAPPERS table (sudo, time, env, nice, timeout, ...), npx, bunx, pnpm|yarn dlx|exec,
// uv|poetry|pipenv run, python -m, a path to a binary (node_modules/.bin/vitest), leading VAR=value.

type Segment = string[];

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PM = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Value-taking flags of the JS package managers, so `pnpm --filter web test` still finds `test`. */
const PM_VALUE_FLAGS = new Set(["--filter", "-F", "-C", "--prefix", "-w", "--workspace", "--cwd", "--dir"]);

const baseName = (token: string): string => {
  const slash = token.lastIndexOf("/");
  return (slash === -1 ? token : token.slice(slash + 1)).toLowerCase();
};

/** Drops leading flags; a flag in `valued` takes the next word with it. */
function skipFlags(words: Segment, valued: readonly string[] = []): Segment {
  let i = 0;
  while (i < words.length && words[i].startsWith("-") && words[i] !== "--") i += valued.includes(words[i]) ? 2 : 1;
  return words.slice(words[i] === "--" ? i + 1 : i);
}

/** Commands that run the rest of their line: the flags that take a value, and how many own words come before the command. */
const WRAPPERS: Record<string, { valued?: readonly string[]; operands?: number }> = {
  sudo: { valued: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "--user", "--group", "--chdir"] },
  time: { valued: ["-f", "-o", "--format", "--output"] },
  nice: { valued: ["-n", "--adjustment"] },
  ionice: { valued: ["-c", "-n", "--class", "--classdata"] },
  stdbuf: { valued: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  nohup: {},
  command: {},
  exec: { valued: ["-a"] },
  "xvfb-run": { valued: ["-n", "-s", "-e", "-f", "-p", "-w"] },
  env: { valued: ["-u", "-C", "--unset", "--chdir"] },
  timeout: { valued: ["-k", "-s", "--kill-after", "--signal"], operands: 1 }, // the duration
  flock: { valued: ["-w", "-E", "--wait", "--timeout", "--conflict-exit-code"], operands: 1 }, // the lock file
  npx: { valued: ["-p", "--package"] },
  bunx: { valued: ["-p", "--package"] },
};
const RUN_VALUED = ["--with", "--extra", "--group", "--python", "-p", "--directory", "--project", "--env-file"];

/**
 * Strips env assignments and wrappers until the real executable is first. What is left is always the END of the
 * segment, word for word (classify() finds the quoted line of `bash -c` by counting from the end), except that `flock <file> -c "..."` reads as `sh -c "..."`.
 */
function unwrap(seg: Segment): Segment {
  let t = [...seg];
  for (let guard = 0; guard < 12 && t.length > 0; guard++) {
    if (ENV_ASSIGNMENT.test(t[0])) {
      t = t.slice(1);
      continue;
    }
    const exe = baseName(t[0]);
    const rest = t.slice(1);
    if (exe === "command" && /^-[a-z]*v/i.test(rest[0] ?? "")) break; // a lookup: `command -v vitest` runs nothing
    const wrapper = Object.hasOwn(WRAPPERS, exe) ? WRAPPERS[exe] : undefined;
    if (wrapper) {
      const inner = skipFlags(rest, wrapper.valued).slice(wrapper.operands ?? 0);
      t = exe === "flock" && (inner[0] === "-c" || inner[0] === "--command") ? ["sh", "-c", ...inner.slice(1)] : inner;
      if (exe === "flock" && t[0] === "sh") break;
    } else if ((exe === "npm" || exe === "pnpm" || exe === "yarn") && (rest[0] === "exec" || (rest[0] === "dlx" && exe !== "npm"))) {
      t = skipFlags(rest.slice(1));
    } else if ((exe === "uv" || exe === "poetry" || exe === "pipenv") && rest[0] === "run") {
      t = skipFlags(rest.slice(1), RUN_VALUED);
    } else if ((exe === "python" || exe === "python3" || exe.startsWith("python3.")) && rest[0] === "-m" && rest[1]) {
      t = rest.slice(1);
    } else {
      break;
    }
  }
  return t;
}

/** `make -C app test` is `make test` run elsewhere, as `cd app && make test` is: the folder is not part of the check. */
function withoutMakeFolder(t: Segment): Segment {
  if (t.length === 0 || !/^g?make$/.test(baseName(t[0]))) return t;
  const out: Segment = [t[0]];
  for (let i = 1; i < t.length; i++) {
    if (["-C", "-f", "--directory", "--file"].includes(t[i])) i++;
    else {
      out.push(t[i]);
      if (t[i] === "-j" && /^\d+$/.test(t[i + 1] ?? "")) i++;
    }
  }
  return out;
}

/** Whether make is called with a short flag among `letters` (alone or in a cluster) or one of the `long` ones. */
function makeFlag(t: Segment, letters: RegExp, long: readonly string[]): boolean {
  // A cluster that starts with a flag that takes a value (`-Cnative`, `-j4`) is that value, not more flags.
  return t.some((a) => long.includes(a) || (/^-[A-Za-z]+$/.test(a) && !/^-[CfIjlOoW]/.test(a) && letters.test(a)));
}

/** `make -i` returns 0 whatever fails, and `flock -E 0` returns 0 without running anything when the lock is taken. */
function forgivesFailure(words: Segment, bare: Segment): boolean {
  if (/^g?make$/.test(baseName(bare[0] ?? ""))) return makeFlag(bare.slice(1), /i/, ["--ignore-errors"]);
  const own = words.slice(0, words.length - bare.length);
  const from = own.findIndex((w) => baseName(w) === "flock");
  return from !== -1 && own.slice(from + 1).some((w, i, flags) => {
    const attached = /^(?:-[A-Za-z]*E|--conflict-exit-code=)(\d+)$/.exec(w);
    const code = attached ? attached[1] : /^(?:-[A-Za-z]*E|--conflict-exit-code)$/.test(w) ? flags[i + 1] : undefined;
    return code !== undefined && Number(code) % 256 === 0;
  });
}

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash"]);

/** The flags of `bash [flags] (-c "..." | script.sh)`: the options they turn on, and where the first operand is. */
function shellCall(t: Segment): { inline: boolean; noexec: boolean; pipefail: boolean; errexit: boolean; operand: number } | null {
  if (t.length === 0 || !SHELLS.has(baseName(t[0]))) return null;
  const call = { inline: false, noexec: false, pipefail: false, errexit: false, operand: 1 };
  for (; call.operand < t.length && /^[-+]/.test(t[call.operand]); call.operand++) {
    const flag = t[call.operand];
    if (!/^-[A-Za-z]+$/.test(flag)) continue;
    if (flag.includes("c")) call.inline = true;
    if (flag.includes("n")) call.noexec = true;
    if (flag.includes("e")) call.errexit = true;
    if (flag.endsWith("o")) {
      const option = t[++call.operand];
      if (option === "pipefail") call.pipefail = true;
      if (option === "errexit") call.errexit = true;
    }
  }
  return call;
}

/** `npm run test:unit`, `pnpm -r lint`, `yarn build`, `npm t`: the script name, or null when this is not a script run. */
function scriptOf(t: Segment): string | null {
  if (t.length === 0 || !PM.has(baseName(t[0]))) return null;
  const words: string[] = [];
  for (let i = 1; i < t.length; i++) {
    const a = t[i];
    if (a === "--") break;
    if (PM_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    words.push(a);
    if (words.length === 2) break;
  }
  if (words.length === 0) return null;
  if (words[0] === "run" || words[0] === "run-script") return words[1] ?? null;
  if (words[0] === "t") return "test";
  // `npm test` / `yarn lint` / `pnpm build` / `bun test`; bare `npm install` etc. are not scripts we classify.
  if (["test", "lint", "build", "typecheck", "type-check"].some((s) => words[0] === s || words[0].startsWith(`${s}:`))) return words[0];
  return null;
}

function scriptCategory(script: string): ToolCategory {
  const s = script.toLowerCase();
  if (/^test(?![a-z])/.test(s) || s === "tests") return "test";
  if (/^(lint|typecheck|type-check|check-types|check:types)(?![a-z])/.test(s)) return "lint";
  if (/^build(?![a-z])/.test(s)) return "build";
  return "other";
}

/** Words that say a target prepares, serves or describes a check and does not run it (`test-setup`, `build-clean`). */
const NOT_A_RUN: ReadonlySet<string> = new Set(
  "setup clean deps install up down start stop reset env data fixture fixtures seed image server watch list help logs report select deploy create drop delete migrate init prepare config key keys secret secrets token tokens push pull publish release upload email mail sms webhook connect connection ping user users account accounts shell console docs".split(" "),
);
/** What may stand before `test` for the name to still mean "runs the tests"; `deploy-test` and `setup-tests` do not. */
const TEST_KINDS: ReadonlySet<string> = new Set(["run", "all", "unit", "integration", "e2e", "smoke", "functional", "acceptance", "regression"]);

/**
 * The category of a make target, by its NAME only (ahood-cli#322). A Makefile is never read, so a name has to say
 * test, lint or build outright: `test-unit`, `unit-tests`, `typecheck`, `build-web`. `ci`, `check` and `verify` do
 * not say which, and stay `other`: a missed check is better than an invented one.
 */
function categoryOfName(name: string): ToolCategory {
  const parts = name.toLowerCase().split(/[-_.:/]+/).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => NOT_A_RUN.has(p))) return "other";
  const isTest = (p: string) => p === "test" || p === "tests";
  if (isTest(parts[0]) || (isTest(parts[parts.length - 1]) && parts.slice(0, -1).every((p) => TEST_KINDS.has(p)))) return "test";
  if (parts[0] === "lint" || parts[0] === "typecheck" || /^(type-check|check-types)(-|$)/.test(parts.join("-"))) return "lint";
  return parts[0] === "build" ? "build" : "other";
}

/** A script file someone wrote, by its name: stricter than a target, because `build-index.mjs` may build anything. */
function categoryOfScript(path: string | undefined): ToolCategory {
  if (path === undefined) return "other";
  const name = baseName(path).replace(/\.[a-z0-9]+$/, "");
  if (/[._](test|spec)$/.test(name)) return "test";
  const category = categoryOfName(name);
  return category === "test" || /^(lint|build|typecheck|type-check)$/.test(name) ? category : "other";
}

const FLAG = (t: Segment, ...names: string[]) => t.some((a) => names.includes(a) || names.some((n) => a.startsWith(`${n}=`)));

/** The category of a command whose wrappers are already gone. */
function categoryOfSegment(t: Segment): ToolCategory {
  if (t.length === 0) return "other";
  const exe = baseName(t[0]);
  const sub = t[1]?.toLowerCase();
  const script = scriptOf(t);
  if (script) return scriptCategory(script);
  const shell = shellCall(t);
  if (shell) return shell.inline || shell.noexec ? "other" : categoryOfScript(t[shell.operand]);
  if (exe.endsWith(".sh")) return categoryOfScript(exe);
  switch (exe) {
    case "vitest":
    case "jest":
    case "mocha":
    case "pytest":
    case "py.test":
    case "rspec":
    case "phpunit":
    case "tox":
    case "nosetests":
      return "test";
    case "unittest":
      return "test";
    case "go":
      return sub === "test" ? "test" : sub === "vet" ? "lint" : sub === "build" ? "build" : "other";
    case "cargo":
      if (sub === "test" || sub === "nextest") return "test";
      if (sub === "clippy" || sub === "fmt") return "lint";
      return sub === "build" || sub === "check" || sub === "b" ? "build" : "other";
    case "deno":
      return sub === "test" ? "test" : sub === "lint" ? "lint" : "other";
    case "playwright":
      return sub === "test" ? "test" : "other";
    case "dotnet":
      return sub === "test" ? "test" : sub === "build" ? "build" : "other";
    case "mvn":
    case "mvnw":
      if (t.slice(1).includes("test") || t.slice(1).includes("verify")) return "test";
      return t.slice(1).some((a) => ["package", "compile", "install"].includes(a)) ? "build" : "other";
    case "gradle":
    case "gradlew":
      if (t.slice(1).includes("test")) return "test";
      return t.slice(1).includes("build") ? "build" : "other";
    case "make":
    case "gmake": {
      if (makeFlag(t.slice(1), /[nqt]/, ["--dry-run", "--just-print", "--recon", "--question", "--touch"])) return "other";
      const target = t.slice(1).find((a) => !a.startsWith("-") && !a.includes("="));
      if (target === undefined || target === "all" || target === "build") return "build";
      return categoryOfName(target);
    }
    case "eslint":
    case "ruff":
    case "flake8":
    case "pylint":
    case "mypy":
    case "pyright":
    case "prettier":
    case "biome":
    case "shellcheck":
    case "golangci-lint":
    case "oxlint":
    case "stylelint":
      return "lint";
    case "node":
    case "tsx":
    case "ts-node": {
      const args = t.slice(1);
      if (args.includes("--test")) return "test";
      if (args.some((a) => ["-e", "-p", "--eval", "--print"].includes(a))) return "other";
      const script = skipFlags(args, ["--import", "-r", "--require", "--loader", "--tsconfig"])[0];
      if (exe === "node" && script !== undefined && /(^|[._-])tests?([._-]|$)/.test(baseName(script).replace(/\.[a-z0-9]+$/, ""))) return "test";
      return categoryOfScript(script);
    }
    case "tsc":
      return FLAG(t, "--noEmit") ? "lint" : "build";
    case "next":
      return sub === "build" ? "build" : sub === "lint" ? "lint" : "other";
    case "vite":
    case "nuxt":
    case "astro":
      return sub === "build" ? "build" : "other";
    case "webpack":
    case "rollup":
    case "esbuild":
    case "tsup":
    case "swc":
      return "build";
    case "docker":
      return sub === "build" || sub === "buildx" ? "build" : "other";
    case "patch":
      return "file_change";
    case "git":
      return sub === "apply" ? "file_change" : "other";
    case "sed":
      return t.slice(1).some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place") ? "file_change" : "other";
    case "perl":
      return t.slice(1).some((a) => /^-[a-z]*i/.test(a)) && t.slice(1).some((a) => /^-[a-z]*p/.test(a)) ? "file_change" : "other";
    default:
      return "other";
  }
}

type Classified = {
  category: ToolCategory;
  segment: Segment | null;
  /** The check's own status is not what the harness reports (ahood-cli#323). Without a check: only when the command was not read. */
  exitHidden: boolean;
};

const CHECKS: ReadonlySet<ToolCategory> = new Set(["test", "lint", "build"]);

function firstSegment(list: ShellList): Segment | null {
  const command = list.items[0]?.pipelines[0].commands[0];
  if (command?.group) return firstSegment(command.group.list);
  return command && command.words.length > 0 ? command.words.map((w) => w.text) : null;
}

function classify(command: string): Classified {
  const list = parseShell(command);
  const hit = findCommand<{ category: ToolCategory; segment: Segment }>(list, ({ words }) => {
    const texts = words.map((w) => w.text);
    const bare = unwrap(texts);
    const forgives = forgivesFailure(texts, bare);
    const shell = shellCall(bare);
    if (shell?.inline && !shell.noexec && bare[shell.operand] !== undefined) return { shell: words[words.length - bare.length + shell.operand], bash: baseName(bare[0]) === "bash", pipefail: shell.pipefail, errexit: shell.errexit, forgives };
    const segment = withoutMakeFolder(bare);
    const category = categoryOfSegment(segment);
    return category === "other" ? null : { value: { category, segment }, forgives };
  });
  if (hit) return { ...hit.value, exitHidden: CHECKS.has(hit.value.category) && !hit.statusKept };
  // Not read at all (too long, or nested too deeply): nothing is known, a check in it included.
  if (list.broken && list.items.length === 0) return { category: "other", segment: null, exitHidden: true };
  const first = firstSegment(list);
  return { category: "other", segment: first && unwrap(first), exitHidden: false };
}

export function classifyCommand(command: string): ToolCategory {
  return classify(command).category;
}

/**
 * Whether the shape of a command hides the exit code of the check in it: a pipe without pipefail, `|| true`,
 * `; echo $?`, a background job, a check that may not have run (ahood-cli#323). The rules are in shell-shape.ts; they
 * look at the command's shape only, never at output, and anything they do not follow counts as hidden.
 */
export function checkExitHidden(command: string): boolean {
  return classify(command).exitHidden;
}

const FILE_CHANGE_TOOLS = /^(edit|write|multiedit|notebookedit|apply_patch|patch|str_replace(_editor)?|create_file|replace)$/i;

/** A harness tool that is not a shell command: its name alone says whether it changes files. */
export function classifyToolKind(toolName: string): ToolCategory {
  return FILE_CHANGE_TOOLS.test(toolName) ? "file_change" : "other";
}

// --- failure class ----------------------------------------------------------

/**
 * The closed vocabulary a non-zero exit code maps to. null for success and for
 * an exit code the harness did not report (unknown is never "zero").
 */
export function failureClassFromExit(exitCode: number | null | undefined): string | null {
  if (exitCode === null || exitCode === undefined || exitCode === 0) return null;
  switch (exitCode) {
    case 124:
      return "timeout";
    case 126:
      return "not_executable";
    case 127:
      return "command_not_found";
    case 130:
      return "interrupted";
    case 137:
      return "killed";
    case 139:
      return "crashed";
    case 143:
      return "terminated";
  }
  if (exitCode > 128 && exitCode < 160) return "signal";
  return "exit_nonzero";
}

// --- check key --------------------------------------------------------------

/** Tools whose first bare word is part of what the check is (`go test`, `cargo clippy`, `make lint`). */
const SUBCOMMAND_TOOLS = new Set(["go", "cargo", "make", "gmake", "git", "dotnet", "docker", "deno", "next", "vite", "playwright", "mvn", "gradle"]);
const PATH_LIKE = /(^[./~])|\/|\\|\.[a-z0-9]{1,5}$/i;

/**
 * The shape of a check, as a string that is the same from one run to the next.
 *
 * NORMALIZATION RULE (check_key = HMAC-SHA256(device secret, "v1:<category>:<this string>"),
 * hex, first 16 characters, prefixed "ck_"):
 *   1. Only the segment that decided the category is used, so `cd app && npm test` equals `npm test`.
 *   2. Env assignments and wrappers (sudo, npx, uv run, python -m, ...) are dropped, and the
 *      executable is reduced to its lowercase basename.
 *   3. A package-manager script run is `<pm> run <script>`: `npm test` and `npm run test` agree.
 *   4. Otherwise: the executable, plus its first bare word for tools where that word names the
 *      check (go, cargo, make, ...), plus the SET of flag names, sorted. A flag's value is never
 *      kept: `--flag=value` becomes `--flag`, and anything after the first flag, any path-like
 *      token, number or token that is not a plain word is dropped -- these vary run to run (targets, filters,
 *      seeds, tokens passed on the command line) and a key that varied would split one check
 *      into many.
 * The string is hashed and discarded; only the hash is ever stored. Two different checks that
 * differ only in dropped parts (`pytest a.py` and `pytest b.py`) share a key on purpose.
 */
export function normalizedCheck(command: string): string {
  return normalizedSegment(classify(command).segment);
}

function normalizedSegment(segment: Segment | null): string {
  if (!segment || segment.length === 0) return "";
  const script = scriptOf(segment);
  if (script) return `${baseName(segment[0])} run ${script.toLowerCase()}`;
  const exe = baseName(segment[0]);
  const out = [exe];
  const flags = new Set<string>();
  let flagSeen = false;
  let words = 0;
  for (const a of segment.slice(1)) {
    if (a === "--") break;
    if (a.startsWith("-")) {
      flagSeen = true;
      flags.add(a.split("=")[0].toLowerCase());
      continue;
    }
    if (flagSeen || words >= 1 || !SUBCOMMAND_TOOLS.has(exe)) continue;
    if (PATH_LIKE.test(a) || /^\d+$/.test(a) || !/^[a-z][a-z0-9:_-]*$/i.test(a)) continue;
    out.push(a.toLowerCase());
    words++;
  }
  return [...out, ...[...flags].sort()].join(" ");
}

// --- check label ---------------------------------------------------------------

const LABELS: ReadonlySet<string> = new Set(CHECK_LABELS);
const FALLBACK_LABEL: CheckLabel = "shell check";

/** Executables whose wrapper script names the same tool (`./gradlew test`, `mvnw test`). */
const LABEL_ALIASES: Record<string, string> = { gradlew: "gradle", mvnw: "mvn", gmake: "make", "py.test": "pytest" };

/**
 * The human label of a check, from the closed CHECK_LABELS vocabulary (owner decision on ahood#2132): the
 * executable plus its sub-command, never arguments, paths or script names that are not on the list. A command that
 * matches nothing on the list is "shell check". Only the segment that decided the category is looked at (the same
 * one the check key uses), so `cd app && npm test` is "npm test".
 *
 * A package-manager script keeps the form the list has: `npm test`, `npm t` and `npm test:unit` are "npm test", `npm run test` and
 * `npm run test:unit` are "npm run test"; pnpm, yarn and bun only have the short form, so `pnpm run test` is "pnpm test".
 */
export function checkLabel(command: string): CheckLabel {
  return labelOf(classify(command));
}

function labelOf({ category, segment }: Classified): CheckLabel {
  if (!segment || segment.length === 0) return FALLBACK_LABEL;
  const exeRaw = baseName(segment[0]);
  const exe = LABEL_ALIASES[exeRaw] ?? exeRaw;
  const pick = (candidate: string): CheckLabel | null => (LABELS.has(candidate) ? (candidate as CheckLabel) : null);
  const script = scriptOf(segment);
  if (script !== null) {
    const base = script.toLowerCase().split(":")[0];
    const runForm = /^(run|run-script)$/.test(segment.slice(1).find((a) => !a.startsWith("-") && !PM_VALUE_FLAGS.has(a)) ?? "");
    if (base === "test") return (exe === "npm" && runForm ? pick("npm run test") : pick(`${exe} test`)) ?? FALLBACK_LABEL;
    return (exe === "npm" ? pick(`npm run ${base}`) : null) ?? FALLBACK_LABEL;
  }
  const rest = segment.slice(1);
  const sub = rest.find((a) => !a.startsWith("-") && !a.includes("="))?.toLowerCase();
  if (exe === "mvn" || exe === "gradle") {
    const goal = ["test", "verify"].find((g) => rest.includes(g)) ?? (rest.includes("build") ? "build" : undefined);
    return (goal === "verify" ? pick("mvn test") : goal ? pick(`${exe} ${goal}`) : null) ?? FALLBACK_LABEL;
  }
  if (exe === "make") {
    if (sub === undefined || sub === "all") return "make";
    // `make test-unit` is labelled by its kind, `make test`: the rest of the name is the project's own word.
    const kind = category === "other" ? null : /^(test|lint|build)s?(?![a-z])/.exec(sub);
    return (kind && pick(`make ${kind[1]}`)) ?? FALLBACK_LABEL;
  }
  if (exe === "tsc") return pick("tsc") ?? FALLBACK_LABEL;
  return (sub ? pick(`${exe} ${sub}`) : null) ?? pick(exe) ?? FALLBACK_LABEL;
}

export function checkKey(secret: Buffer, command: string): string | null {
  return keyOf(secret, classify(command));
}

function keyOf(secret: Buffer, { category, segment }: Classified): string | null {
  const normalized = normalizedSegment(segment);
  if (normalized === "") return null;
  const digest = createHmac("sha256", secret).update(`v1:${category}:${normalized}`).digest("hex");
  return `ck_${digest.slice(0, 16)}`;
}

// --- the one door: shell observation -> ToolInfo ------------------------------

export type ShellObservation = {
  /** The command line as the harness reported it. Read, classified, hashed, dropped. */
  command: string;
  exitCode?: number | null;
  durationMs?: number | null;
  attempt?: number | null;
  /** Command output is accepted so callers cannot be tempted to keep it elsewhere; it is never read. */
  output?: unknown;
};

/** The only way a shell command becomes event data. `output` and `command` do not appear in the result. */
export function toolInfoFromShell(obs: ShellObservation, secret: Buffer | null): ToolInfo {
  const seen = classify(obs.command);
  // Unknown beats a wrong pass (or a wrong failure): a code that is not the check's own is not reported as the check's.
  const exit = seen.exitHidden ? null : (obs.exitCode ?? null);
  const info: ToolInfo = {
    kind: "shell",
    category: seen.category,
    // No device secret (consent was never recorded on this device) means no key at all, never an unkeyed hash.
    check_key: secret ? keyOf(secret, seen) : null,
    check_label: labelOf(seen),
    exit_code: exit !== null && Number.isInteger(exit) && exit >= 0 ? exit : null,
    failure_class: failureClassFromExit(exit),
  };
  if (obs.durationMs !== undefined) info.duration_ms = obs.durationMs !== null && Number.isFinite(obs.durationMs) ? Math.max(0, Math.round(obs.durationMs)) : null;
  if (obs.attempt !== undefined) info.attempt = obs.attempt;
  return info;
}
