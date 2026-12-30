// Generated from src/mask.ts by `npm run sync-plugin`; edit that file, not this one.
// Removes secrets from free text that is about to be kept or shown: `[removed]` takes the place of each one.
//
// One module, no imports: the CLI uses it, and `npm run sync-plugin` writes the compiled file into the Claude Code
// plugin (plugins/ahood/hooks/mask.mjs), whose hooks are standalone. It only ever removes; when in doubt it removes.
// It cannot know every secret (an ordinary word used as a password, customer data), so what it returns is still private.
//
// All rules look at the original text and mark ranges; the ranges are merged and replaced at the end, so no rule can
// hide a secret from another. Always mask BEFORE cutting text to a length: half a key matches no rule.
export const REMOVED = "[removed]";
/** What is looked at: a longer text is cut here first, at a space, so that no half of a key is left at the end. */
export const MAX_TEXT = 256 * 1024;
/** Characters that show nothing or change the reading direction; one inside a name or a key would hide it. */
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
// --- names --------------------------------------------------------------------------------
const SENSITIVE = /key|token|secret|pass|pwd|cred|auth|cookie|dsn|signature|(?:^|[^a-z])(?:sig|pat|otp|pin)(?:[^a-z]|$)|пароль|пароля|токен|секрет|ключ/;
const HARMLESS = /monkey|keyboard|keywords?|keymap|keyframes?|hotkeys?|keystrokes?|keypoints?|authors?(?!i)|authored|pass(?:es|ed|age|ages|ive|enger|through)|pass_?rate|compass|bypass|tokeni[sz]\w*|key[_-]?(?:dim|size|len|length|padding|value_heads)|token[_-]?(?:count|limit|len|length|ids?)\b/g;
/** Whether what is assigned to `name` is to be removed. */
function isSensitiveName(name) {
    return SENSITIVE.test(name.toLowerCase().replace(HARMLESS, ""));
}
// --- values -------------------------------------------------------------------------------
const QUOTES = "\"'`";
const isSpace = (c) => c === undefined || /\s/.test(c);
/**
 * Asked for growing positions, the quote that is open there, looking from the start of the line, or null. An apostrophe
 * inside a word opens nothing.
 */
function quoteTracker(text) {
    let open = null;
    let i = 0;
    return (at) => {
        for (; i < at; i++) {
            const c = text[i];
            if (c === "\n")
                open = null;
            else if (c === "\\")
                i++;
            else if (open !== null) {
                if (c === open)
                    open = null;
            }
            else if (QUOTES.includes(c) && !(c === "'" && /[\p{L}\p{N}]/u.test(text[i - 1] ?? "") && /\p{L}/u.test(text[i + 1] ?? "")))
                open = c;
        }
        return open;
    };
}
const CLOSERS = { "(": ")", "{": "}", "[": "]" };
/** Where the bracket at `at` closes (exclusive), or the end of the text. */
function bracketEnd(text, at) {
    const open = text[at];
    const close = CLOSERS[open];
    let depth = 0;
    for (let i = at; i < text.length; i++) {
        if (text[i] === open)
            depth++;
        else if (text[i] === close && --depth === 0)
            return i + 1;
    }
    return text.length;
}
/** The end of the value that starts at `at`: a quoted string, a bracket, or a shell word with quotes and escapes in it. */
function valueEnd(text, at, open) {
    let i = at;
    // A quote escaped inside a quoted string: \"value\".
    if (text[i] === "\\" && QUOTES.includes(text[i + 1] ?? "-")) {
        const end = text.indexOf(text.slice(i, i + 2), i + 2);
        return end === -1 ? text.length : end + 2;
    }
    while (i < text.length) {
        const c = text[i];
        if (open !== null && c === open)
            return i;
        if (QUOTES.includes(c)) {
            let end = i + 1;
            while (end < text.length && text[end] !== c)
                end += text[end] === "\\" && c !== "'" ? 2 : 1;
            i = Math.min(end + 1, text.length);
        }
        else if (c === "\\" && i + 1 < text.length)
            i += 2;
        else if (c === "$" && text[i + 1] === "(")
            i = bracketEnd(text, i + 1);
        else if (i === at && (c === "{" || c === "["))
            i = bracketEnd(text, i);
        else if (isSpace(c) || ";|&<>()".includes(c))
            return i;
        else
            i++;
    }
    return text.length;
}
const REFERENCE = /^\\?["']?\$(?:\{\w+\}|\w+)\\?["']?,?$/; // $HOME, "${TOKEN}": the name of a value, not the value
const NOTHING = /^["']?(?:|true|false|null|none|undefined|yes|no|on|off|string|number|boolean)["']?[,;.)}]*$/i;
const isPlain = (value) => /^["']?[\p{L}\p{N}_.,:/@%+=~ -]{0,60}["']?$/u.test(value) && !hasRandomPart(value);
// --- random strings -----------------------------------------------------------------------
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Whether a run of letters and digits changes between the two (and between small and capital) far more often than words do. */
function isDense(run) {
    if (!/\d/.test(run) || !/[A-Za-z]/.test(run))
        return false;
    let switches = 0;
    const kind = (c) => (c >= "0" && c <= "9" ? 0 : c >= "a" ? 1 : 2);
    for (let i = 1; i < run.length; i++) {
        const [a, b] = [kind(run[i - 1]), kind(run[i])];
        if (a !== b && !(a === 2 && b === 1))
            switches++;
    }
    return switches >= 2 && run.length / (switches + 1) < (/[A-Z]/.test(run) ? 4.5 : 6.5);
}
/** A key-like string of 20 characters or more. Paths, dates, versions, UUIDs and long names are not. */
function isRandom(token) {
    if (token.length < 20 || UUID.test(token))
        return false;
    const runs = token.match(/[A-Za-z0-9]+/g) ?? [];
    const total = runs.reduce((n, r) => n + r.length, 0);
    const dense = runs.filter((r) => r.length > 2 && !/^[0-9a-f]{7,}$/.test(r) && isDense(r)).reduce((n, r) => n + r.length, 0);
    return total > 0 && dense >= total * 0.6;
}
const RANDOM_TOKEN = /[A-Za-z0-9_+/=.~-]{20,}/g;
const hasRandomPart = (text) => (text.match(RANDOM_TOKEN) ?? []).some(isRandom);
// --- fixed shapes -------------------------------------------------------------------------
/** Each match is removed whole, or its first group when there is one. */
const SHAPES = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    /\bAGE-SECRET-KEY-1[A-Z0-9]+/g,
    /\b(?:sk|rk|pk|sess|gsk|xai|pplx|nvapi|glpat|gldt|glrt|glcbt|tskey|xapp|key)-[A-Za-z0-9_-]{8,}/g,
    /\bxox[a-z]-[A-Za-z0-9-]{8,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
    /\bgh[a-z]_[A-Za-z0-9]{12,}/g,
    /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ABIA|ACCA)[0-9A-Z]{12,}/g,
    /\bAIza[0-9A-Za-z_-]{20,}/g,
    /\bya29\.[0-9A-Za-z_-]{10,}/g,
    /\b(?:sk|rk|pk|whsec|pdl|sb|sbp|ahd|dckr|dop|doo|dor|lin|glsa|phc|phx|sntrys|vck|vcp|shp[a-z]{2})_(?:[a-z0-9]{1,12}_){0,3}(?=[A-Za-z0-9_-]{0,80}[0-9A-Z])[A-Za-z0-9_-]{10,}/g,
    /\b(?:hf|npm|r8|ntn|figd|pul|tfp|fly|rnd|dp\.[a-z]{2})[_.](?=[A-Za-z0-9-]{0,80}[0-9A-Z])[A-Za-z0-9-]{12,}/g,
    /\bpypi-[A-Za-z0-9_-]{12,}/g,
    /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*){0,4}/g,
    /\b\d{8,10}:[A-Za-z0-9_-]{30,}/g, // Telegram bot
    /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/([^\s"'`]+)/g,
    /\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/([^\s"'`]+)/g,
    /\bbearer\s+([^\s"'`,;]{6,})/gi,
    /\bbasic\s+((?=[A-Za-z0-9+/]{0,80}[0-9A-Z=])[A-Za-z0-9+/]{8,}={0,2})/gi,
    // user:password@host with no scheme before it. `image:tag@sha256:...` is not one.
    /(?<![\w/:@.+-])[\w.+-]+:([^\s:@/"'`]+)@(?!sha\d)[\w-]+[\w.:-]*/g,
    // Passwords that a program takes in a short flag.
    /\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mariadb|mariadb-dump)\b[^|;&\n]{0,400}?\s-p([^\s"'][^\s]*|"[^"]*"|'[^']*')/g,
    /\bsshpass\s+(?:-\w+\s+)*?-p\s*("[^"]*"|'[^']*'|\S+)/g,
    /\b(?:docker|podman|nerdctl|helm|oras|az|cf|oc)\b[^|;&\n]{0,60}?\slogin\b[^|;&\n]{0,200}?\s-p\s*("[^"]*"|'[^']*'|\S+)/g,
    /\bredis-cli\b[^|;&\n]{0,400}?\s-a\s*("[^"]*"|'[^']*'|\S+)/g,
    /\b(?:ldapsearch|ldapadd|ldapmodify|ldapwhoami|sqlcmd|bcp)\b[^|;&\n]{0,400}?\s-[wP]\s*("[^"]*"|'[^']*'|\S+)/g,
    /\bzip\b[^|;&\n]{0,400}?\s-P\s*("[^"]*"|'[^']*'|\S+)/g,
    /\b7za?\b[^|;&\n]{0,400}?\s-p("[^"]*"|'[^']*'|\S+)/g,
    /\bhtpasswd\s+-\w{0,9}b\w{0,9}\s+([^|;&\n]+)/g,
    /\bsecret\s+set\b[^|;&\n]{0,400}?\s(?:-b|--body)[\s=]*("[^"]*"|'[^']*'|\S+)/g,
    // Text piped into something that reads a password.
    /\b(?:echo|printf)\s+([^|;&\n]{0,1000})\|[^|;\n]{0,400}?(?:--password-stdin|--with-token|\bsudo\s[^|;\n]{0,200}-\w{0,9}S|\b(?:ch)?passwd\b|\bsecret\b|\blogin\b)/g,
    /<<<\s*("[^"]*"|'[^']*'|\S+)/g,
];
/** `password hunter2`, `token is abc123`, `пароль - qwerty1`: a word with a digit or a sign in it, right after the name. */
const IN_PROSE = /(?<![\p{L}\p{N}_-])(pass(?:word|wd|phrase|code)?|pwd|пароль|token|secret|токен|секрет|api[ _-]?key|ключ)(?:\s+(?:is|was|to|are|это))?(?:\s+[-—–]\s+|\s*[=:]\s*|\s+)(["'`«]?[^\s"'`«»]{4,})/giu;
// Every rule reads the text once: a pattern that can start anywhere is bounded, or cannot start inside itself.
const URL_RE = /\b[a-z][a-z0-9+.-]{0,24}:\/\/[^\s"'`<>]*/gi;
const HEX = /(?<![A-Za-z0-9])(?:0x)?[0-9a-f]{20,}(?![A-Za-z0-9])/gi;
const NAME = /[\p{L}\p{N}_.-]+/gu;
const HEADER = /^(?:proxy-)?authorization$|^(?:set-)?cookie2?$/i;
function urlRanges(text, add) {
    for (const m of text.matchAll(URL_RE)) {
        const url = m[0];
        const host = url.indexOf("://") + 3;
        // The user part ends at the last @ before the path, or, when it has a password, at the last @ before a space:
        // a password may hold a slash. `http://localhost:3000/@vite` is a port and a path.
        const plain = /^[^/?#]*@/.exec(url.slice(host));
        const web = /^(?:https?|wss?):/i.test(url);
        const slashed = (web ? /^[^/@:]*:(?!\d{1,5}(?:\/|$))[^@]*@/ : /^[^/@:]*:[^@]*@/).exec(url.slice(host));
        const user = plain?.[0] ?? slashed?.[0];
        if (user !== undefined && user !== "git@")
            add(m.index + host, m.index + host + user.length - 1);
        const query = url.indexOf("?", host);
        const fragment = url.indexOf("#", host);
        if (query !== -1 && query + 1 < url.length)
            add(m.index + query + 1, m.index + url.length);
        else if (fragment !== -1 && url.includes("=", fragment))
            add(m.index + fragment + 1, m.index + url.length);
    }
}
/** Values given to a sensitive name: NAME=x, "name": "x", --name x, Header: x, <name>x</name>, `set name x`. */
function nameRanges(text, add) {
    const openQuoteAt = quoteTracker(text);
    let done = 0; // everything before this is removed already
    const remove = (from, to) => {
        add(from, to);
        done = to;
    };
    for (const m of text.matchAll(NAME)) {
        if (m.index < done)
            continue;
        const name = m[0];
        const end = m.index + name.length;
        // curl -u user:password
        const login = /^(?:-u|-U|--user|--proxy-user)$/.test(name);
        if (login || /^-u[^-]/.test(name)) {
            const from = login ? end + (/^(?:\s+|=)/.exec(text.slice(end, end + 20))?.[0].length ?? 0) : m.index + 2;
            const to = valueEnd(text, from, openQuoteAt(from));
            const value = text.slice(from, to);
            if (value.includes(":") && !/^\d+:\d+$/.test(value))
                remove(from, to);
            continue;
        }
        const sensitive = isSensitiveName(name);
        const upper = !sensitive && /^[A-Z_][A-Z0-9_]*$/.test(name);
        if (!sensitive && !upper)
            continue;
        const after = text.slice(end, end + 40);
        const sep = /^(?:\\?["'`])?\]?[ \t]*(={1,3}>?|:=|:(?!:)|!=)[ \t]*(?:\n[ \t]*)?/.exec(after);
        let from;
        if (sep) {
            from = end + sep[0].length;
            // src/auth.ts:45 is a place in a file.
            const extension = /\.([a-z]{1,5})$/i.exec(name)?.[1];
            if (sep[1] === ":" && extension !== undefined && !isSensitiveName(extension))
                continue;
        }
        else if (upper)
            continue;
        else if (text[m.index - 1] === "<" && after[0] === ">") {
            const close = text.indexOf("<", end);
            remove(end + 1, close === -1 ? text.length : close);
            continue;
        }
        else {
            const gap = /^(?:\\?["'])?\s+/.exec(after);
            const flag = /^--?[a-z]/i.test(name) && !/^--?(?:no|with)-|-stdin$/.test(name);
            const set = /(?:\bset|\bsetenv|\bsetx)\s+(?:-\S+\s+)*$/i.test(text.slice(Math.max(0, m.index - 60), m.index)) || /:$/.test(text.slice(m.index - 1, m.index));
            if (!gap || !(flag || set))
                continue;
            from = end + gap[0].length;
            if (/^(?:--|-[A-Za-z](?:\s|$))/.test(text.slice(from, from + 3)))
                continue; // the next flag: this one takes no value
        }
        const open = openQuoteAt(from);
        let to = valueEnd(text, from, open);
        if (sep?.[1] === ":" && HEADER.test(name)) {
            // A header's value is the rest of the line, or of the quoted string it is in.
            const line = text.indexOf("\n", from);
            const quote = open === null ? -1 : text.indexOf(open, from);
            to = Math.max(to, Math.min(line === -1 ? text.length : line, quote === -1 ? text.length : quote));
        }
        const value = text.slice(from, to);
        if (value === "" || NOTHING.test(value) || REFERENCE.test(value))
            continue;
        if (upper && (sep?.[0] !== "=" || isPlain(value)))
            continue;
        if (sensitive && /tokens$/i.test(name) && /^\d[\d_.,k]*$/i.test(value))
            continue; // max_tokens=4096
        if (/^keys?$/i.test(name) && sep?.[1] === ":" && /^[a-z]{1,15}[.,;]?$/.test(value))
            continue; // "The key: use batches"
        remove(from, to);
    }
}
function bounded(text) {
    if (text.length <= MAX_TEXT)
        return text;
    let end = MAX_TEXT;
    while (end > 0 && !isSpace(text[end - 1]))
        end--;
    return end === 0 ? REMOVED : text.slice(0, end);
}
/** `text` with every secret this module can recognise replaced. Applying it twice changes nothing more. */
export function maskSecrets(text) {
    const clean = bounded(text).replace(INVISIBLE, "");
    const ranges = [];
    const add = (from, to, replacement = REMOVED) => {
        if (to > from)
            ranges.push({ from, to, with: replacement });
    };
    for (const shape of SHAPES) {
        for (const m of clean.matchAll(shape)) {
            if (m[1] === undefined)
                add(m.index, m.index + m[0].length);
            else {
                const at = m.index + m[0].lastIndexOf(m[1]);
                if (!REFERENCE.test(m[1]))
                    add(at, at + m[1].length);
            }
        }
    }
    for (const m of clean.matchAll(IN_PROSE)) {
        if (/^\W?(?:\d+[.,;:)]*|[\p{L}]+[.,;:!?)]*|[a-z]+(?:-[a-z]+)+[.,;:!?)]*|--?[a-z][\w-]*|\$\w+)$/iu.test(m[2]) && !/^(?:pass|pwd|пароль)/i.test(m[1]))
            continue;
        if (/^\W?[\p{L}'’-]+[.,;:!?)]*$/u.test(m[2]) || /^--?[a-z]|^\$|^\W+$/i.test(m[2]))
            continue;
        // grep -r password src/
        if (/^[\w.-]*\/[\w./-]*$/.test(m[2]) && /\b(?:grep|rg|ag|ack)\b[^|;&\n]*$/.test(clean.slice(Math.max(0, m.index - 80), m.index)))
            continue;
        add(m.index + m[0].length - m[2].length, m.index + m[0].length);
    }
    urlRanges(clean, add);
    nameRanges(clean, add);
    for (const m of clean.matchAll(RANDOM_TOKEN))
        if (isRandom(m[0]))
            add(m.index, m.index + m[0].length);
    // A commit id or a checksum stays recognisable by its first characters; a key written in hex does not stay usable.
    for (const m of clean.matchAll(HEX)) {
        if (/^0x/i.test(m[0]) || !/[a-f]/i.test(m[0]) || !/\d/.test(m[0])) {
            if (/[a-f]/i.test(m[0]))
                add(m.index, m.index + m[0].length);
        }
        else
            add(m.index, m.index + m[0].length, m[0].slice(0, 8));
    }
    ranges.sort((a, b) => a.from - b.from || b.to - a.to);
    let out = "";
    let at = 0;
    for (let i = 0; i < ranges.length;) {
        const first = ranges[i];
        let { to } = first;
        let replacement = first.with;
        for (i++; i < ranges.length && ranges[i].from < to; i++) {
            if (ranges[i].with === REMOVED)
                replacement = REMOVED;
            to = Math.max(to, ranges[i].to);
        }
        out += clean.slice(at, first.from) + replacement;
        at = to;
    }
    return out + clean.slice(at);
}
