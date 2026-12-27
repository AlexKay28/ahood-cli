// What the exit code of a shell command line can say about ONE command in it (ahood-cli#322, #323, #328): the shape
// rules over the tree that shell-parse.ts reads. Pure text work: nothing is run, no output is read, nothing is kept.
//
// @ahood/opencode-plugin ships a verbatim copy of this file (see OPENCODE_PLUGIN_VENDORED).

import { MAX_DEPTH, parseShell, type Command, type Item, type Pipeline, type ShellList, type Word } from "./shell-parse.js";

/**
 * The shell options in force where a command runs, and whether an earlier command may have ended the shell already.
 * `ownBash`: the command is inside a `bash -c "..."`, so how its shell was started is known. The outer line is not:
 * Claude Code runs `eval '<command>' && pwd`, and on the left of `&&` bash ignores `set -e` in all of it; and the user's
 * shell may be zsh, where `${PIPESTATUS[0]}` is empty and `exit ${PIPESTATUS[0]}` returns the last command's code.
 */
type Options = { pipefail: boolean; errexit: boolean; mayExitEarly: boolean; ownBash: boolean };

const textOf = (c: Command): string[] => c.words.map((w) => w.text);
const only = (item: Item | undefined): Command | null =>
  item !== undefined && !item.background && item.pipelines.length === 1 && !item.pipelines[0].negated && item.pipelines[0].commands.length === 1 && !item.pipelines[0].commands[0].compound ? item.pipelines[0].commands[0] : null;
const isNonZero = (text: string | undefined): boolean => text !== undefined && /^\d{1,9}$/.test(text) && Number(text) % 256 !== 0;

/** Every command of a list, groups included; substitutions run in shells of their own and are left out. */
function* commandsOf(items: Item[]): Generator<Command> {
  for (const item of items)
    for (const p of item.pipelines)
      for (const c of p.commands) {
        yield c;
        if (c.group) yield* commandsOf(c.group.list.items);
      }
}

/** The words of a command without what may stand before a builtin: `X=1 exit`, `$unset exit`, `builtin exit`, `command -p exec x`. */
function builtinCall(c: Command): string[] {
  // `$x` may be empty: `${x}exit` and `exit$x` are then `exit`.
  const words = textOf(c).map((w) => w.replace(/\$(?:\w+|\{[^}$]*\}|\(\))/g, ""));
  let i = 0;
  while (i < words.length && /^(?:|[A-Za-z_]\w*\+?=.*|command|builtin|time|-p)$/s.test(words[i])) i++;
  return words.slice(i);
}

/**
 * Commands after which the rest of the line may not run, although the shell ends with 0: `exit`, `return`, `trap`,
 * `exec cmd`, `set -n`, an `eval` that names one
 * of them, and `e=exit`. `exit 1` cannot make a failure look like a pass, and `exec > log` only redirects.
 */
function mayEndWithZero(c: Command): boolean {
  const [name, ...args] = builtinCall(c);
  if (name === undefined) return c.words.some((w) => /^\w+=(?:exit|return|exec)(?!\w)/.test(w.text)); // for a later `$e 0`
  if (name === "exit" || name === "return") return !isNonZero(args[0]);
  if (name === "eval") return args.some((a) => /\b(?:exit|return|exec|trap)\b/.test(a));
  return name === "trap" || (name === "exec" && args.length > 0) || (name === "set" && args.some((a) => /^-[A-Za-z]*n|^noexec$/.test(a)));
}

function applySet(c: Command, options: Options, certain: boolean): void {
  const args = textOf(c);
  if (args[0] !== "set") return;
  for (let i = 1; i < args.length; i++) {
    const m = /^([-+])([A-Za-z]+)$/.exec(args[i]);
    if (!m) return;
    const on = m[1] === "-";
    const change = (key: "pipefail" | "errexit") => {
      if (!on || certain) options[key] = on;
    };
    if (m[2].includes("e")) change("errexit");
    if (m[2].endsWith("o")) {
      const name = args[++i];
      if (name === "pipefail" || name === "errexit") change(name);
    }
  }
}

/** Commands that can change any variable of the shell they run in. */
const RUNS_ANYTHING: ReadonlySet<string> = new Set(["eval", "source", "."]);

/** Builtins that also take a variable's name attached to a flag (`printf -vrc 0`) or in braces (`export {rc,x}=0`). */
const NAMES_VARIABLES: ReadonlySet<string> = new Set(["printf", "read", "wait", "mapfile", "readarray", "export", "declare", "typeset", "local", "readonly", "unset"]);
/** Variables the shell itself writes: a status saved in one does not stay there. */
const SHELL_WRITES = /^(?:_|RANDOM|SRANDOM|SECONDS|LINENO|BASH\w*|EPOCH\w*|PIPESTATUS|REPLY|OPT\w+)$/;

/** Where an expansion that evaluates arithmetic starts: `$((`, `$[`, and `${x[...` or `${x:offset` (not `${x:-...}`). */
const ARITHMETIC = /\$(?:\(\(|\[|\{[#!]?(?:\w+|[@*#?!$-])(?:\[|:(?![-=?+])))/g;

/** The parts of a text that the shell evaluates as arithmetic, where `rc=0` assigns. */
function arithmeticIn(text: string): string {
  let out = "";
  ARITHMETIC.lastIndex = 0;
  for (let m = ARITHMETIC.exec(text); m !== null; m = ARITHMETIC.exec(text)) {
    const open = text[m.index + 1];
    const close = open === "(" ? ")" : open === "[" ? "]" : "}";
    let to = m.index + 1;
    for (let level = 0; to < text.length; to++) {
      if (text[to] === open) level++;
      else if (text[to] === close && --level === 0) break;
    }
    const part = text.slice(m.index, to);
    // With a quote in it, the bracket found may not be the one that closes it: take the rest.
    if (to >= text.length || /['"`\\]/.test(part)) return out + text.slice(m.index);
    out += `${part}\n`;
    ARITHMETIC.lastIndex = to;
  }
  return out;
}

/** Whether `printf` may write a variable through `%n`: any argument may name it, so only the format is asked. */
function printfWrites(format: Word | undefined, args: Word[], name: string): boolean {
  if (format === undefined || args.length === 0) return false;
  if (/%[^A-Za-z%\\]*[hlLjzt]*n/.test(format.text.replace(/%%/g, ""))) return true;
  // `$f` may hold a `%n`; `printf "$fmt" "rc=$rc"` names no variable.
  return format.dynamic && args.some((a) => a.text === name || a.text.startsWith(`${name}[`));
}

/**
 * Whether a command may change the variable: it names it without a `$` (`rc=0`, `rc+=1`, `((rc=0))`, `read rc`), and a
 * mere mention counts too. Except in what `echo` and `printf` print (`echo "rc $rc"`): there only an expansion that
 * assigns counts, or a word with a substitution in it, which is not looked into.
 */
function changerOf(name: string): (c: Command) => boolean {
  const named = new RegExp(`(^|[^$\\w{])${name}(?!\\w)`);
  const attached = new RegExp(`^-\\w*${name}(?!\\w)|(^|[^$])\\{${name}(?!\\w)`);
  const assigned = new RegExp(`\\$\\{${name}:{0,2}=`); // `::=` is zsh
  const evaluated = (text: string) => assigned.test(text) || named.test(arithmeticIn(text));
  return (c) => {
    if (c.beside.some(evaluated) || c.words.some((w) => evaluated(w.text))) return true;
    const command = builtinCall(c)[0];
    if (NAMES_VARIABLES.has(command) && c.words.some((w) => attached.test(w.text))) return true;
    if (command === "echo" || command === "printf") {
      if (c.words.some((w) => w.subs.length > 0 && named.test(w.text))) return true;
      if (command === "echo") return false;
      const args = c.words.slice(c.words.findIndex((w) => w.text === "printf") + 1);
      if (args[0]?.text === "--") args.shift();
      if (!args[0]?.text.startsWith("-v")) return printfWrites(args[0], args.slice(1), name);
    }
    return c.words.some((w) => named.test(w.text));
  };
}

/** `rc=$?; ...; exit $rc`: items[from] saves the status `source` names and the list hands it back untouched. */
function handsBack(items: Item[], from: number, source: string): boolean {
  const first = only(items[from]);
  if (!first) return false;
  const isExit = (c: Command, value: string) => c.words.length === 2 && c.words[0].text === "exit" && c.words[1].dynamic && c.words[1].text === value;
  if (isExit(first, source)) return true;
  if (source === "$?" && first.words.length === 1 && first.words[0].text === "exit") return true;
  const m = first.words.length === 1 && first.words[0].dynamic ? /^([A-Za-z_]\w*)=(.*)$/.exec(first.words[0].text) : null;
  if (!m || m[2] !== source || SHELL_WRITES.test(m[1])) return false;
  const changes = changerOf(m[1]);
  if (changes({ ...first, words: [] })) return false; // `rc=$? <<< $((rc=0))`
  for (const item of items.slice(from + 1)) {
    const c = only(item);
    if (c && (isExit(c, `$${m[1]}`) || isExit(c, `\${${m[1]}}`))) return true;
    for (const inner of commandsOf([item])) if (mayEndWithZero(inner) || RUNS_ANYTHING.has(inner.words[0]?.text) || changes(inner)) return false;
  }
  return false;
}

/** The right side of `check || ...`, when it cannot turn the failure into a success. */
function neverSucceeds(p: Pipeline): boolean {
  if (p.negated || p.commands.length !== 1) return false;
  const c = p.commands[0];
  if (c.compound) return false;
  if (!c.group) {
    const [name, code] = textOf(c);
    return name === "false" || ((name === "exit" || name === "return") && (code === undefined || isNonZero(code) || (code === "$?" && c.words[1].dynamic)));
  }
  const { items } = c.group.list;
  if (handsBack(items, 0, "$?")) return true;
  const last = only(items.at(-1));
  if (!last || !["exit", "return", "false"].includes(last.words[0]?.text)) return false;
  if (last.words[0].text !== "false" && !isNonZero(last.words[1]?.text)) return false;
  return ![...commandsOf(items.slice(0, -1))].some(mayEndWithZero);
}

/** Whether the exit code of the whole list is 0 only if command `c` of pipeline `k` of item `i` ran and returned 0. */
function speaksFor(items: Item[], i: number, k: number, c: number, options: Options, errexitWorks: boolean): boolean {
  const item = items[i];
  const pipe = item.pipelines[k];
  if (item.background || options.mayExitEarly || pipe.commands[c].compound) return false;
  const ran = k === 0 || item.ops[k - 1] === "&&";
  const direct = !pipe.negated && (c === pipe.commands.length - 1 || options.pipefail);
  const kept = ran && direct && item.pipelines.every((p, j) => j <= k || item.ops[j - 1] === "&&" || neverSucceeds(p));
  if (i === items.length - 1) return kept;
  // Not for a brace group: `{ check && x; }; y` goes on after a failed check, because errexit was ignored where it failed.
  // A subshell is a command of its own, and its failure does end the shell.
  if (options.errexit && errexitWorks && direct && item.pipelines.length === 1 && pipe.commands[c].group?.kind !== "brace") return true;
  if (kept && handsBack(items, i + 1, "$?")) return true;
  const failedPipeStatusIsSeen = item.ops.every((op) => op === "&&") && k === item.pipelines.length - 1;
  return options.ownBash && failedPipeStatusIsSeen && handsBack(items, i + 1, `\${PIPESTATUS[${c}]}`);
}

/**
 * What a caller sees in a simple command: a match, or a shell line inside it (`bash -c "..."`) to look into. `forgives`:
 * the command is told to return 0 although the check failed or never ran (`make -i`, `flock -E 0`).
 */
export type Look<T> = ({ value: T } | { shell: Word; bash: boolean; pipefail: boolean; errexit: boolean }) & { forgives?: boolean } | null;
/** `statusKept`: the exit code of the whole command line is this command's own (never true on a guess). */
export type Hit<T> = { value: T; statusKept: boolean };

/** The first simple command `look` recognises, in reading order: a command, then the substitutions inside its words. */
export function findCommand<T>(list: ShellList, look: (c: Command) => Look<T>): Hit<T> | null {
  const hit = search(list, look, { pipefail: false, errexit: false, mayExitEarly: false, ownBash: false }, false, 0);
  return hit && { value: hit.value, statusKept: hit.statusKept && !list.broken };
}

function search<T>(list: ShellList, look: (c: Command) => Look<T>, options: Options, errexitWorks: boolean, depth: number): Hit<T> | null {
  if (depth > MAX_DEPTH) return null;
  for (let i = 0; i < list.items.length; i++) {
    const item = list.items[i];
    // `a && set -o pipefail && check` holds for the check, but not for what follows this item.
    const here = { ...options };
    for (let k = 0; k < item.pipelines.length; k++) {
      const pipe = item.pipelines[k];
      for (let c = 0; c < pipe.commands.length; c++) {
        const command = pipe.commands[c];
        const alone = pipe.commands.length === 1 && !item.background;
        const works = errexitWorks && k === item.pipelines.length - 1 && !pipe.negated;
        const inner = command.group?.kind === "brace" && alone ? here : { ...here };
        const hit = command.group ? search(command.group.list, look, inner, works, depth + 1) : searchSimple(command, look, here, depth);
        if (hit) return { value: hit.value, statusKept: hit.statusKept && speaksFor(list.items, i, k, c, here, errexitWorks) };
        if (!alone) continue;
        const certain = !command.compound && item.ops.slice(0, k).every((op) => op === "&&");
        applySet(command, here, certain);
        applySet(command, options, certain && k === 0);
        if (mayEndWithZero(command)) here.mayExitEarly = options.mayExitEarly = true;
        if (command.group?.kind === "brace" && k === 0 && !command.compound) Object.assign(options, inner);
        else if (inner.mayExitEarly && command.group?.kind === "brace") options.mayExitEarly = true;
      }
    }
  }
  return null;
}

function searchSimple<T>(command: Command, look: (c: Command) => Look<T>, options: Options, depth: number): Hit<T> | null {
  const seen = look(command);
  if (seen !== null && "value" in seen) return { value: seen.value, statusKept: seen.forgives !== true };
  if (seen !== null) {
    const list = parseShell(seen.shell.text, depth + 1);
    const hit = search(list, look, { pipefail: seen.pipefail, errexit: seen.errexit, mayExitEarly: false, ownBash: seen.bash }, true, depth + 1);
    // An expansion in the string was made by the OUTER shell (`bash -c "check; exit $?"`): what runs is not what is read here.
    if (hit) return { value: hit.value, statusKept: hit.statusKept && !list.broken && !seen.shell.dynamic && seen.forgives !== true };
  }
  // `out=$(check)` has the status of its substitution. In any other place that status is lost.
  const assigns = command.words.length > 0 && command.words.every((w) => /^[A-Za-z_]\w*=/.test(w.text));
  const subs = command.words.flatMap((w) => w.subs);
  for (const sub of subs) {
    const hit = search(sub, look, { ...options, errexit: false, mayExitEarly: false }, false, depth + 1);
    if (hit) return { value: hit.value, statusKept: hit.statusKept && !sub.broken && assigns && subs.length === 1 && command.words.some((w) => /^[A-Za-z_]\w*=\$\(\)$/.test(w.text)) };
  }
  return null;
}
