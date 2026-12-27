import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkExitHidden, classifyCommand, toolInfoFromShell } from "../../src/tracker/classify.js";
import { MAX_COMMAND_CHARS } from "../../src/tracker/shell-parse.js";

// ahood-cli#328: the shape rules of #323 held against a real bash. Every command runs through `eval '<command>' && pwd`,
// the wrapper Claude Code uses, with an `npm` that fails: a status that counts as the check's own must not be 0 then.
const BASH = "/bin/bash";
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ahood-shell-"));
  writeFileSync(join(dir, "npm"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, "npm"), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const quoted = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;
const statusOf = (command: string) =>
  spawnSync(BASH, ["-c", `eval ${quoted(command)} < /dev/null && pwd -P > /dev/null`], { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir }, timeout: 10_000 }).status;
const counted = (command: string) => classifyCommand(command) === "test" && !checkExitHidden(command);

/** The saved status is changed by `change` before it is handed back. */
const between = (change: string) => `npm test; rc=$?; ${change}; exit $rc`;

describe("a failed check is not recorded as passed", () => {
  it.each([
    // printf that writes a variable
    between("printf '%ln' rc"),
    between("printf '%hhn' rc"),
    between("f=%n; printf $f rc"),
    between("printf $'\\x25n' rc"),
    between("printf -vrc 0"),
    "x=rc; npm test; rc=$?; printf %n $x; exit $rc",
    // arithmetic, wherever the shell evaluates it
    between("echo ${x:rc=0:1}"),
    between("echo ${x[rc=0]}"),
    between("echo $[ rc=0 ]"),
    between(": > $((rc=0))"),
    between(": <<< $((rc=0))"),
    between("cat <<< $((rc=0))"),
    between(": <<E\n$((rc=0))\nE\ntrue"),
    between("{ :; } <<< $((rc=0))"),
    between("[[ $((rc=0)) -eq 0 ]]"),
    between("[[ rc=0 -eq 0 ]]"),
    between("((0<rc--))"),
    between("a=($((rc=0)))"),
    "npm test; rc=$? <<< $((rc=0)); exit $rc",
    // builtins that take the name attached to a flag, or in braces
    between("read -arc <<< 0"),
    between("export {rc,x}=0"),
    // a variable the shell writes itself
    "npm test; _=$?; echo 0; exit $_",
    // the shell ends, or stops running commands, before the check or before its status is handed back
    between("exec true"),
    between("command exec true"),
    between("builtin exit 0"),
    "exec true; npm test",
    "builtin exit 0; npm test",
    "FOO=1 exit 0; npm test",
    "$unset exit 0; npm test",
    "${unset}exit 0; npm test",
    "exit$unset; npm test",
    "time exit 0; npm test",
    "eval exit 0; npm test",
    "set -n; npm test",
    // a name that holds `exit`, and a function that takes the check's name
    "e=exit; $e 0; npm test",
    'e="exit 0"; $e; npm test',
    "function npm\n{ true; }\nnpm test",
    "function npm\n(true)\nnpm test",
    // a command that is only a `!` or a redirect
    "npm test; ! ! ",
    "npm test && !\nls",
    "npm test | !\nls",
    "npm test; > log",
    "npm test || > log",
    "npm test | 2>&1",
    // an escaped quote inside $'...'
    "npm test -- $'\\'' || true #'",
  ])("%j", (command) => {
    expect(classifyCommand(command)).toBe("test");
    expect(checkExitHidden(command)).toBe(true);
  });
});

describe("a common command keeps its check's result", () => {
  it.each([
    "npm test",
    "npm test -- --run tests/a.test.ts",
    "npm test 2>&1",
    "npm test > out.log 2>&1",
    "npm test 2>/dev/null",
    "npm test -- -t $'it\\'s fine'",
    'npm test -- -t "costs \\$5 | more"',
    "CI=1 npm test",
    "env CI=1 npm test",
    "time npm test",
    "timeout 60 npm test",
    "nice -n 10 npm test",
    "cd . && npm test",
    "cd .; npm test",
    "(cd . && npm test)",
    "export CI=1; npm test",
    "export CI=1 && npm test",
    "set -o pipefail; npm test | tail -5",
    "set -o pipefail && npm test 2>&1 | tee out.log",
    "set -euo pipefail; npm test 2>&1 | tail -20",
    "exec 2>&1; npm test",
    "mode=executor; npm test",
    "code=1; $unset ls; npm test",
    "echo function; npm test",
    "grep -r function src; npm test",
    "exec > out.log 2>&1; npm test",
    "mkdir -p tmp && npm test",
    "echo start; npm test",
    'echo "$((1 + 1)) files"; npm test',
    "cat > note.txt <<'EOF'\nrc=0 $((rc=0))\nEOF\nnpm test",
    "[ -d src ] && ls; npm test",
    "[[ -d src ]]; npm test",
    "for i in 1 2; do echo $i; done; npm test",
    "files=(a b); npm test",
    'eval "$(echo CI=1)"; npm test',
    "! ls nothing; npm test",
    "wc -c <<< abc\nnpm test",
    "npm test && echo ok",
    "npm test && echo ok && ls",
    "npm test || exit 1",
    "npm test || { echo failed; exit 1; }",
    'npm test || { rc=$?; echo "rc=$rc"; exit $rc; }',
    'out=$(npm test 2>&1); rc=$?; echo "$out" | tail -5; exit $rc',
    "bash -c 'npm test'",
    "bash -c 'set -o pipefail; npm test | tail'",
    "npm test; exit $?",
    between('echo "rc=$rc"'),
    between('echo "exit: $rc" >&2'),
    between('echo "rc=${rc}" > status.txt'),
    between("printf 'rc=%d\\n' \"$rc\""),
    between('printf "rc=$rc\\n"'),
    between("printf '100%% done, rc=%s\\n' \"$rc\""),
    between('printf "$fmt\\n" "rc=$rc"'),
    between("printf -- '--- rc=%s ---\\n' \"$rc\""),
    between('echo "took $((SECONDS - 0))s, rc=$rc"'),
    between('sha=abcdef0123; echo "${sha:0:7} rc=$rc"'),
    between('a=(x y); echo "${a[0]} ${#a[@]} rc=$rc"'),
    between('echo "${name:-none} rc=$rc"'),
    between("cat <<EOF\nrc=$rc\nEOF\ntrue"),
    between("tail -5 out.log > rc.txt"),
    between("[[ $rc -eq 0 ]] && echo ok"),
    between('if [ $rc -ne 0 ]; then echo "rc=$rc"; fi'),
    between("(( SECONDS > 5 )) && echo slow"),
    between("for f in a b; do echo $f; done"),
  ])("%j", (command) => {
    expect(classifyCommand(command)).toBe("test");
    expect(checkExitHidden(command)).toBe(false);
  });
});

describe("a very long command", () => {
  const seconds = (command: string) => {
    const start = performance.now();
    const seen = [classifyCommand(command), checkExitHidden(command)];
    expect(performance.now() - start).toBeLessThan(1000);
    return seen;
  };

  it("is read in time, whatever it repeats", () => {
    for (const part of ["${x[", "${x", "${x:", "$((", "$x", "${!", "%", "%1", "{rc", "-rc", "$[", "x=", "[[ ", "! ", "function "])
      for (const n of [10_000, 60_000]) seconds(between(`echo ${part.repeat(Math.floor(n / part.length))}`));
  });

  it("past the limit is not looked into, and its result is not reported", () => {
    const long = `npm test -- ${"a ".repeat(MAX_COMMAND_CHARS / 2)}`;
    expect(toolInfoFromShell({ command: long, exitCode: 0 }, null)).toMatchObject({ category: "other", exit_code: null, failure_class: null });
    expect(toolInfoFromShell({ command: long.slice(0, MAX_COMMAND_CHARS), exitCode: 0 }, null)).toMatchObject({ category: "test", exit_code: 0 });
  });

  it("does not count the text of a heredoc", () => {
    expect(seconds(`cat > a.txt <<'EOF'\n${"some text\n".repeat(20_000)}EOF\nnpm test`)).toEqual(["test", false]);
  });
});

/** Deterministic PRNG, so that a failing command can be found again. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// prettier-ignore
const ATOMS = [
  "true", "false", "echo a", "echo $rc", "rc=0", "((rc=0))", "((0<rc--))", ": $((rc=0))", "echo ${x:rc=0:1}", "echo ${x[rc=0]}", "echo ${rc:=0}", "echo $[ rc=0 ]", ": > /dev/null$((rc=0))", ": <<< $((rc=0))",
  "[[ rc=0 -eq 0 ]]", "[[ -n $rc ]]", "a=($((rc=0)))", "printf %n rc", "printf '%ln' rc", "f=%n", "printf $f rc", "printf -vrc 0", "printf 'rc=%s' $rc", "read -arc <<< 0", "read rc <<< 0", "export {rc,x}=0", "unset rc",
  "exec true", "exec 2>&1", "builtin exit 0", "exit 0", "exit 3", "set -e", "set -o pipefail", "set +o pipefail", "set -n", "eval rc=0", "rc=$?", "exit $rc", "exit $?", "(exit 0)", "{ rc=0; }", "(rc=0)", ": $'\\'' rc=0 #'",
];
// prettier-ignore
const CHECKS = ["npm test", "npm test", "npm test > out.log", "npm test $'\\''", "x=$(npm test)", "! npm test", "(npm test)", "{ npm test; }", "bash -c 'npm test; rc=$?; exit $rc'", "bash -ec 'npm test; true'", "npm test | cat", "true | npm test"];
const JOINS = ["; ", "; ", "; ", " && ", " || ", "\n", " | "];

/** A check among 0 to 5 other commands; half of the time its status is saved right after it and handed back at the end. */
function randomCommand(random: () => number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
  const some = (max: number) => Array.from({ length: Math.floor(random() * (max + 1)) }, () => pick(ATOMS));
  const saved = random() < 0.5;
  const head = some(2).map((c) => c + pick(JOINS)).join("");
  const tail = some(3).map((c) => pick(JOINS) + c).join("");
  const line = saved ? `${head}${pick(CHECKS)}; rc=$?${tail}; exit $rc` : `${head}${pick(CHECKS)}${tail}`;
  return random() < 0.15 ? `{ ${line}; }` : line;
}

describe.skipIf(!existsSync(BASH))("against a real bash", () => {
  // AHOOD_SHELL_FUZZ=<count> and AHOOD_SHELL_SEED=<n> run more of them by hand.
  const count = Number(process.env.AHOOD_SHELL_FUZZ ?? 150);
  it(`no failure is counted as a pass in ${count} random commands`, { timeout: 60_000 + count * 100 }, () => {
    const random = mulberry32(Number(process.env.AHOOD_SHELL_SEED ?? 328));
    const wrong: string[] = [];
    for (let checked = 0; checked < count; ) {
      const command = randomCommand(random);
      if (!counted(command)) continue; // recorded as "not reported": never a wrong pass
      checked++;
      if (statusOf(command) === 0) wrong.push(command);
    }
    expect(wrong).toEqual([]);
  });
});
