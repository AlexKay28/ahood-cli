// A shell command line as a tree: lists, pipelines, commands and words (ahood-cli#322, #323). Pure text work on the
// command the harness reported: nothing is run, no output is read, and nothing here is kept.
//
// The parser knows as much shell as shell-shape.ts needs: quotes, comments, heredocs, redirects, `$(...)` and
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

export const MAX_DEPTH = 20;
/** The longest command that is read, heredoc bodies not counted. Linux passes no single argument over 128 KB. */
export const MAX_COMMAND_CHARS = 64 * 1024;
class TooMuch extends Error {}

const BLANK = /(?:[ \t\r]|\\\r?\n)+/y;
const REDIRECT = /(?:\d+|\{\w+\})?(?:<<<|<<-?|<>|<&|>>|>&|>\||&>>|&>|<(?!\()|>(?!\())/y;
const KEYWORD = /(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select)(?=[\s;(]|$)/y;
const CLOSER = /(?:fi|done|esac)(?=[\s;|&)<>]|$)/y;
const PARAMETER = /\w+|[?#@*!$-]/y;
const TEST_END = /[\s\S]*?\s\]\](?=[\s;&|)]|$)/y;

class Parser {
  private i = 0;
  private broken = false;
  private inHeredocs = 0;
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
    if (++this.depth > MAX_DEPTH) throw new TooMuch();
    const items: Item[] = [];
    let item: Item = { pipelines: [], ops: [], background: false };
    let pipe: Pipeline = { negated: false, commands: [] };
    let wantCommand = true; // false once the current pipeline has a command that no `|` follows
    let bang = false; // a `!` whose command has not come yet
    let nesting = 0;
    let cases = 0;
    let closed = end === "";

    const endPipe = () => {
      if (pipe.commands.length > 0) item.pipelines.push(pipe);
      if (bang) this.broken = true; // a `!` without a command has a status of its own
      bang = false;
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
      bang = false;
      wantCommand = false;
    };

    while (true) {
      if (this.i - this.inHeredocs > MAX_COMMAND_CHARS) throw new TooMuch();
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
        const goesOn = wantCommand && !bang && (pipe.commands.length > 0 || (item.ops.length > 0 && item.ops.length === item.pipelines.length));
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
        bang = true;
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
      // `function npm`, whose body may be on the next line. Function definitions are not followed.
      if (words.length === 1 && word.text === "function") this.broken = true;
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
      this.inHeredocs += this.i - from;
      if (!quoted) beside.push(this.src.slice(from, this.i));
    }
  }
}

/** The tree of a command. One that is nested too deeply or too long is `broken` and has no items. */
export function parseShell(command: string, depth = 0): ShellList {
  try {
    return new Parser(command, depth).parse();
  } catch (error) {
    if (error instanceof TooMuch || error instanceof RangeError) return { items: [], broken: true };
    throw error;
  }
}
