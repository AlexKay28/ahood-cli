// The shape of a shell command line, and what its exit code can say about ONE command in it (ahood-cli#322, #323).
// Pure text work on the command the harness reported: nothing is run, no output is read, and nothing here is kept.
//
// The parser knows as much shell as that question needs: quotes, comments, heredocs, redirects, `$(...)` and
// backticks, subshells, braces, compound commands, pipelines and and-or lists. It does not expand anything. Where it
// meets something it does not follow (a function definition, an unbalanced quote) it marks the parse `broken`, and a
// broken parse never vouches for an exit code.
//
// Imports nothing: @ahood/opencode-plugin ships a verbatim copy of this file (see OPENCODE_PLUGIN_VENDORED).

export type Word = {
  /** The word with its quotes removed; a command substitution stands as `$()`. */
  text: string;
  /** Holds an expansion the shell would replace (`$x`, `$?`, `$(...)`), i.e. not one inside single quotes. */
  dynamic: boolean;
  /** The commands inside this word's `$(...)`, backticks and `<(...)`. */
  subs: ShellList[];
};
export type Command = {
  /** The words of a simple command, redirects left out. Empty for a group and for a line of redirects only. */
  words: Word[];
  group: { kind: "subshell" | "brace"; list: ShellList } | null;
  /** Text the shell expands for this command outside its words: redirect targets, heredoc bodies, `[[ ... ]]`, `(( ... ))`. */
  beside: string[];
  /** Part of an if/for/while/case: it may run never, once or many times. */
  compound: boolean;
};
export type Pipeline = { negated: boolean; commands: Command[] };
/** An and-or list: `ops[n]` stands between `pipelines[n]` and `pipelines[n + 1]`. */
export type Item = { pipelines: Pipeline[]; ops: ("&&" | "||")[]; background: boolean };
export type ShellList = { items: Item[]; broken: boolean };

const MAX_DEPTH = 20;
class TooDeep extends Error {}

const BLANK = /(?:[ \t\r]|\\\r?\n)+/y;
const REDIRECT = /(?:\d+|\{\w+\})?(?:<<<|<<-?|<>|<&|>>|>&|>\||&>>|&>|<(?!\()|>(?!\())/y;
const KEYWORD = /(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select)(?=[\s;(]|$)/y;
const CLOSER = /(?:fi|done|esac)(?=[\s;|&)<>]|$)/y;
const PARAMETER = /\w+|[?#@*!$-]/y;
const TEST_END = /[\s\S]*?\s\]\](?=[\s;&|)]|$)/y;

class Parser {
  private i = 0;
  private broken = false;
  private heredocs: { end: string; tabs: boolean; quoted: boolean; beside: string[] }[] = [];
  constructor(
    private readonly src: string,
    private depth: number,
  ) {}

  private match(re: RegExp): string | null {
    re.lastIndex = this.i;
    const m = re.exec(this.src);
    if (!m) return null;
    this.i += m[0].length;
    return m[0];
  }

  parse(): ShellList {
    const list = this.list("");
    return { items: list.items, broken: list.broken || this.broken };
  }

  /** Commands up to `end` (consumed), or to the end of the text. */
  private list(end: "" | ")" | "}"): ShellList {
    if (++this.depth > MAX_DEPTH) throw new TooDeep();
    const items: Item[] = [];
    let item: Item = { pipelines: [], ops: [], background: false };
    let pipe: Pipeline = { negated: false, commands: [] };
    let wantCommand = true; // false once the current pipeline has a command that no `|` follows
    let nesting = 0;
    let cases = 0;
    let closed = end === "";

    const endPipe = () => {
      if (pipe.commands.length > 0) item.pipelines.push(pipe);
      pipe = { negated: false, commands: [] };
      wantCommand = true;
    };
    const endItem = (background = false) => {
      endPipe();
      if (item.ops.length >= item.pipelines.length) item.ops.length = Math.max(0, item.pipelines.length - 1);
      item.background = background;
      if (item.pipelines.length > 0) items.push(item);
      item = { pipelines: [], ops: [], background: false };
    };
    const add = (command: Command) => {
      if (!wantCommand) this.broken = true;
      pipe.commands.push(command);
      wantCommand = false;
    };

    while (true) {
      this.match(BLANK);
      if (this.i >= this.src.length) break;
      const c = this.src[this.i];
      const next = this.src[this.i + 1];
      let closer: string | null;
      if (c === "#") {
        while (this.i < this.src.length && this.src[this.i] !== "\n") this.i++;
      } else if (c === "\n") {
        this.i++;
        this.skipHeredocs();
        // A line that ends in `|`, `&&` or `||` goes on.
        const goesOn = wantCommand && (pipe.commands.length > 0 || (item.ops.length > 0 && item.ops.length === item.pipelines.length));
        if (!goesOn) endItem();
      } else if (c === ";") {
        this.i++;
        endItem();
      } else if (c === "&" && next === "&") {
        this.i += 2;
        endPipe();
        item.ops.push("&&");
      } else if (c === "|" && next === "|") {
        this.i += 2;
        endPipe();
        item.ops.push("||");
      } else if (c === "|") {
        this.i += next === "&" ? 2 : 1;
        wantCommand = true;
      } else if (c === "&" && next !== ">") {
        this.i++;
        endItem(true);
      } else if (c === ")") {
        this.i++;
        if (cases > 0) {
          // The pattern of a case branch is not a command.
          pipe = { negated: false, commands: [] };
          endItem();
        } else if (end === ")") {
          closed = true;
          break;
        } else this.broken = true;
      } else if (wantCommand && c === "(") {
        const from = this.i++;
        const list = this.list(")");
        // `((rc=0))` is read as a subshell in a subshell, which loses what follows a `<` or `>` in it.
        const beside = next === "(" ? [`$${this.src.slice(from, this.i)}`] : [];
        add({ words: [], group: { kind: "subshell", list }, compound: nesting > 0, beside });
        this.tail(beside);
      } else if (wantCommand && c === "{" && /\s/.test(next ?? "")) {
        this.i++;
        const list = this.list("}");
        const beside: string[] = [];
        add({ words: [], group: { kind: "brace", list }, compound: nesting > 0, beside });
        this.tail(beside);
      } else if (wantCommand && c === "}") {
        this.i++;
        if (end === "}") {
          closed = true;
          break;
        }
        this.broken = true;
      } else if (wantCommand && c === "!" && /\s/.test(next ?? "")) {
        this.i++;
        pipe.negated = !pipe.negated;
      } else if (wantCommand && (closer = this.match(CLOSER)) !== null) {
        if (closer === "esac") cases = Math.max(0, cases - 1);
        nesting = Math.max(0, nesting - 1);
        const beside: string[] = [];
        add({ words: [], group: null, compound: true, beside });
        this.tail(beside);
      } else {
        const start = this.i;
        const keyword = wantCommand ? this.match(KEYWORD) : null;
        if (keyword !== null) {
          if (keyword === "case") cases++;
          if (["if", "for", "while", "until", "case", "select"].includes(keyword)) nesting++;
          // `for x in ...` and `case x in` have a header of plain words; the others are followed by a command.
          if (["for", "select", "case"].includes(keyword)) {
            this.i = start;
            const beside: string[] = [];
            add({ words: this.words(beside), group: null, compound: true, beside });
          }
          continue;
        }
        const beside: string[] = [];
        const words = this.words(beside);
        // Without words it is redirects only (`check; > log`), a command that succeeds.
        if (this.i > start) add({ words, group: null, compound: nesting > 0, beside });
        else {
          this.i++;
          this.broken = true;
        }
      }
    }
    endItem();
    if (!closed || nesting > 0) this.broken = true;
    this.depth--;
    return { items, broken: this.broken };
  }

  /** What may follow a group or a closing keyword: redirects only. */
  private tail(beside: string[]): void {
    if (this.words(beside).length > 0) this.broken = true;
  }

  private words(beside: string[]): Word[] {
    const words: Word[] = [];
    while (true) {
      this.match(BLANK);
      const c = this.src[this.i];
      if (c === undefined || c === "\n" || c === ";" || c === "|" || c === ")" || (c === "&" && this.src[this.i + 1] !== ">")) return words;
      if (c === "#") return words;
      if (c === "(") {
        if (words.length === 0) return words;
        this.broken = true; // `name ()`: a function definition, or something this parser does not know
        this.i++;
        continue;
      }
      const redirect = this.match(REDIRECT);
      if (redirect !== null) {
        this.match(BLANK);
        const from = this.i;
        const target = this.word();
        if (!target) continue;
        // In a heredoc whose end is written with quotes nothing is expanded.
        if (/(?:^|[^<])<<-?$/.test(redirect)) this.heredocs.push({ end: target.text, tabs: redirect.endsWith("-"), quoted: /['"\\]/.test(this.src.slice(from, this.i)), beside });
        else beside.push(target.text);
        continue;
      }
      const word = this.word();
      if (word === null) {
        this.broken = true;
        this.i++;
        continue;
      }
      words.push(word);
      if (words.length === 1 && word.text === "[[") {
        const test = this.match(TEST_END);
        if (test === null) {
          this.broken = true;
          this.i = this.src.length;
        } else beside.push(`$((${test}))`); // `-eq` and the like evaluate their operands as arithmetic
      }
    }
  }

  private word(): Word | null {
    const start = this.i;
    const word: Word = { text: "", dynamic: false, subs: [] };
    while (this.i < this.src.length) {
      const c = this.src[this.i];
      if (c === "'") this.single(word);
      else if (c === '"') this.double(word);
      else if (c === "\\") {
        if (this.match(BLANK) === null) {
          word.text += this.src[this.i + 1] ?? "";
          this.i += 2;
        }
      } else if (c === "$" && this.src[this.i + 1] === "'") this.ansi(word);
      else if (c === "$") this.dollar(word);
      else if (c === "`") this.backtick(word);
      else if ((c === "<" || c === ">") && this.src[this.i + 1] === "(" && this.i === start) {
        this.i += 2;
        word.subs.push(this.list(")"));
        word.text += `${c}()`;
      } else if (c === "(" && this.i > start) {
        // `a=(1 2)` is an array; `f()` and an extended glob are not followed.
        if (!/=$/.test(word.text)) this.broken = true;
        const from = this.i;
        this.balanced("(", ")");
        word.text += this.src.slice(from, this.i);
      } else if (/[\s;&|()<>]/.test(c)) break;
      else {
        word.text += c;
        this.i++;
      }
    }
    return this.i === start ? null : word;
  }

  private single(word: Word): void {
    const close = this.src.indexOf("'", this.i + 1);
    if (close === -1) this.broken = true;
    const to = close === -1 ? this.src.length : close;
    word.text += this.src.slice(this.i + 1, to);
    this.i = to + 1;
  }

  /** `$'...'`, where a backslash escapes the next character, the quote too. The escapes are not decoded. */
  private ansi(word: Word): void {
    const from = this.i + 2;
    let to = from;
    while (to < this.src.length && this.src[to] !== "'") to += this.src[to] === "\\" ? 2 : 1;
    if (to >= this.src.length) this.broken = true;
    const inner = this.src.slice(from, to);
    if (/\\[^nrt'"]/.test(inner)) word.dynamic = true; // it may stand for any character
    word.text += `$${inner}`;
    this.i = to + 1;
  }

  private double(word: Word): void {
    this.i++;
    while (this.i < this.src.length) {
      const c = this.src[this.i];
      if (c === '"') {
        this.i++;
        return;
      }
      if (c === "\\") {
        const e = this.src[this.i + 1] ?? "";
        word.text += e === "\n" ? "" : '$`"\\'.includes(e) ? e : c + e;
        this.i += 2;
      } else if (c === "$") this.dollar(word);
      else if (c === "`") this.backtick(word);
      else {
        word.text += c;
        this.i++;
      }
    }
    this.broken = true;
  }

  private dollar(word: Word): void {
    const next = this.src[this.i + 1];
    if (next === "(" && this.src[this.i + 2] === "(") {
      word.dynamic = true;
      const from = this.i++;
      this.balanced("(", ")");
      word.text += this.src.slice(from, this.i);
    } else if (next === "(") {
      word.dynamic = true;
      this.i += 2;
      word.subs.push(this.list(")"));
      word.text += "$()";
    } else if (next === "{" || next === "[") {
      word.dynamic = true;
      const from = this.i++;
      if (next === "{") this.balanced("{", "}");
      else this.balanced("[", "]"); // `$[1 + 1]`, the old form of `$((1 + 1))`
      word.text += this.src.slice(from, this.i);
    } else {
      this.i++;
      const name = this.match(PARAMETER);
      if (name !== null) word.dynamic = true;
      word.text += `$${name ?? ""}`;
    }
  }

  private backtick(word: Word): void {
    let to = this.i + 1;
    while (to < this.src.length && this.src[to] !== "`") to += this.src[to] === "\\" ? 2 : 1;
    if (to >= this.src.length) this.broken = true;
    const inner = this.src.slice(this.i + 1, to).replace(/\\([$`\\])/g, "$1");
    word.dynamic = true;
    word.subs.push(new Parser(inner, this.depth).parse());
    word.text += "$()";
    this.i = to + 1;
  }

  /** Skips from an opening bracket to the one that closes it, quotes respected. */
  private balanced(open: "(" | "{" | "[", close: ")" | "}" | "]"): void {
    let level = 0;
    const scratch: Word = { text: "", dynamic: false, subs: [] };
    while (this.i < this.src.length) {
      const c = this.src[this.i];
      if (c === "'" && open === "(") {
        this.single(scratch);
        continue;
      }
      if (c === "\\") {
        this.i += 2;
        continue;
      }
      this.i++;
      if (c === open) level++;
      else if (c === close && --level === 0) return;
    }
    this.broken = true;
  }

  private skipHeredocs(): void {
    for (const { end, tabs, quoted, beside } of this.heredocs.splice(0)) {
      const from = this.i;
      let found = false;
      while (this.i < this.src.length && !found) {
        const nl = this.src.indexOf("\n", this.i);
        const to = nl === -1 ? this.src.length : nl;
        const line = this.src.slice(this.i, to);
        found = (tabs ? line.replace(/^\t+/, "") : line) === end;
        this.i = nl === -1 ? to : to + 1;
      }
      if (!found) this.broken = true;
      if (!quoted) beside.push(this.src.slice(from, this.i));
    }
  }
}

export function parseShell(command: string, depth = 0): ShellList {
  try {
    return new Parser(command, depth).parse();
  } catch (error) {
    if (error instanceof TooDeep || error instanceof RangeError) return { items: [], broken: true };
    throw error;
  }
}

// --- what the exit code says --------------------------------------------------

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
  const words = textOf(c);
  let i = 0;
  while (i < words.length && /^(?:[A-Za-z_]\w*\+?=.*|\$.*|command|builtin|time|-p)$/s.test(words[i])) i++;
  return words.slice(i);
}

/**
 * Commands after which the rest of the line may not run, although the shell ends with 0: `exit`, `return`, `trap`,
 * `exec cmd` and `set -n`. `exit 1` cannot make a failure look like a pass, and `exec > log` only redirects.
 */
function mayEndWithZero(c: Command): boolean {
  const [name, ...args] = builtinCall(c);
  if (name === "exit" || name === "return") return !isNonZero(args[0]);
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
