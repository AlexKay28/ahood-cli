#!/usr/bin/env node
// Keeps src/tracker/agent-activity's copy of the web repo's event contract honest (ahood-cli#326).
//
// web-copy.json beside the copy says which web commit it came from and holds the SHA-256 of every web file AS IT IS IN
// THAT COMMIT, and of every recorded output. A copy differs from its web file only by the header line and by the
// NodeNext ".js" endings of its imports; both are taken off again before hashing. So the check needs nothing but this
// repo, and anyone with the web repo can verify a hash: git show <commit>:lib/agent-activity/project.ts | sha256sum
//
// Usage:
//   node scripts/sync-web-copy.mjs --check                         # exit 1 when a copied file was edited here
//   node scripts/sync-web-copy.mjs --from <web checkout> [<ref>]   # copy <ref> (default HEAD), record outputs, rewrite web-copy.json

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = "AlexKay28/ahood";
const WEB_DIR = "lib/agent-activity";
const MODULES = ["schema.ts", "project.ts", "phases.ts"];
const COPY_DIR = "src/tracker/agent-activity";
const EXPECTED_DIR = "tests/fixtures/tracker/agent-activity-expected";
const MANIFEST = `${COPY_DIR}/web-copy.json`;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const HEADER = /^\/\/ Verbatim copy of .*\n/;
const WEB_IMPORT = /(\bfrom ")(\.\/[\w-]+)(";)/g;
const COPY_IMPORT = /(\bfrom ")(\.\/[\w-]+)\.js(";)/g;

/** A web module as it stands in this repo. */
export function toCopy(name, webText, commit) {
  const text = webText.replace(WEB_IMPORT, "$1$2.js$3");
  const change = text === webText ? "no changes" : 'only its relative imports gain their NodeNext ".js" extension';
  return `// Verbatim copy of ${WEB_DIR}/${name} from ${REPO}@${commit.slice(0, 8)} (decision D2, ahood#2135); ${change}.\n${text}`;
}

/** The web module in a copy: toCopy undone. */
export const toWeb = (copyText) => copyText.replace(HEADER, "").replace(COPY_IMPORT, "$1$2$3");

/** What is wrong with the copy under `root`, one line per file; empty when it is what web-copy.json recorded. */
export function checkWebCopy(root) {
  const manifest = JSON.parse(readFileSync(path.join(root, MANIFEST), "utf8"));
  const problems = [];
  /** `problemOf` says what is wrong with a file that is there and recorded; `own` is what else belongs in the folder. */
  const compare = (dir, recorded, problemOf, own = []) => {
    const present = readdirSync(path.join(root, dir)).sort().filter((name) => !own.includes(name));
    for (const name of new Set([...Object.keys(recorded), ...present])) {
      const file = `${dir}/${name}`;
      if (!Object.hasOwn(recorded, name)) problems.push(`${file} is not in ${MANIFEST}`);
      else if (!present.includes(name)) problems.push(`${file} is missing`);
      else {
        const problem = problemOf(name, readFileSync(path.join(root, file), "utf8"), recorded[name]);
        if (problem) problems.push(`${file}${problem}`);
      }
    }
  };
  const edited = " was edited here";
  const verbatim = (_name, text, hash) => (sha256(text) === hash ? null : edited);
  const module = (name, text, hash) => {
    const web = toWeb(text);
    if (sha256(web) !== hash) return edited;
    const copy = toCopy(name, web, manifest.commit);
    if (text === copy) return null;
    const body = (t) => t.replace(HEADER, "");
    return body(text) === body(copy) ? ": its first line no longer says where it was copied from" : edited;
  };
  compare(COPY_DIR, manifest.modules, module, ["README.md", "fixtures", path.basename(MANIFEST)]);
  compare(`${COPY_DIR}/fixtures`, manifest.fixtures, verbatim);
  compare(EXPECTED_DIR, manifest.expected, verbatim);
  return { commit: manifest.commit, problems };
}

/** The output of the web's own code for each fixture, as this repo records it. */
async function recordOutputs(root, modules, fixtures) {
  const { default: ts } = await import(pathToFileURL(path.join(root, "node_modules/typescript/lib/typescript.js")).href);
  const dir = mkdtempSync(path.join(tmpdir(), "ahood-web-copy-"));
  try {
    writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    for (const [name, text] of Object.entries(modules)) {
      const js = ts.transpileModule(text.replace(WEB_IMPORT, "$1$2.js$3"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
      writeFileSync(path.join(dir, name.replace(/\.ts$/, ".js")), js.outputText);
    }
    const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
    const [{ parseEventsJsonl }, { project }, { phases }] = [await load("schema.js"), await load("project.js"), await load("phases.js")];
    return Object.fromEntries(
      Object.entries(fixtures).map(([name, text]) => {
        const events = parseEventsJsonl(text);
        return [name.replace(/\.jsonl$/, ".json"), `${JSON.stringify({ project: project(events), phases: phases(events) }, null, 1)}\n`];
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Copies the contract from commit `ref` of a web checkout. What is uncommitted there is not read. */
export async function updateWebCopy(root, web, ref = "HEAD") {
  const git = (...args) => execFileSync("git", ["-C", web, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`).trim();
  const show = (file) => git("show", `${commit}:${WEB_DIR}/${file}`);
  const names = git("ls-tree", "--name-only", `${commit}:${WEB_DIR}/fixtures`).trim().split("\n").sort();
  const modules = Object.fromEntries(MODULES.map((name) => [name, show(name)]));
  const fixtures = Object.fromEntries(names.map((name) => [name, show(`fixtures/${name}`)]));
  const expected = await recordOutputs(root, modules, fixtures); // before anything is written

  const replaceAll = (dir, files) => {
    rmSync(path.join(root, dir), { recursive: true, force: true });
    mkdirSync(path.join(root, dir), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, dir, name), text);
  };
  for (const [name, text] of Object.entries(modules)) writeFileSync(path.join(root, COPY_DIR, name), toCopy(name, text, commit));
  replaceAll(`${COPY_DIR}/fixtures`, fixtures);
  replaceAll(EXPECTED_DIR, expected);
  const hashes = (files) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]));
  const manifest = { repo: REPO, commit, modules: hashes(modules), fixtures: hashes(fixtures), expected: hashes(expected) };
  writeFileSync(path.join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  // An import this script does not rewrite would pass unnoticed until the build: say so now.
  const { problems } = checkWebCopy(root);
  if (problems.length > 0) throw new Error(`the copy does not match its source:\n${problems.join("\n")}`);
  return commit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const [mode, web, ref] = process.argv.slice(2);
  if (mode === "--check") {
    const { commit, problems } = checkWebCopy(root);
    if (problems.length > 0) {
      console.error(
        `The copy of ${REPO}'s ${WEB_DIR} (${commit.slice(0, 8)}) was changed in this repo:\n` +
          problems.map((p) => `  ${p}\n`).join("") +
          "Change it in the web repo, then run `node scripts/sync-web-copy.mjs --from <web checkout>`.",
      );
      process.exit(1);
    }
    console.log(`The copied event contract matches ${REPO}@${commit.slice(0, 8)}.`);
  } else if (mode === "--from" && web) {
    const commit = await updateWebCopy(root, path.resolve(web), ref);
    console.log(`Copied ${WEB_DIR} from ${REPO}@${commit.slice(0, 8)}. Next: npm run build, npm run sync-plugin, npm test, and bring README.md and the ported tests up to date by hand.`);
  } else {
    console.error("Usage: node scripts/sync-web-copy.mjs --check | --from <web checkout> [<ref>]");
    process.exit(2);
  }
}
