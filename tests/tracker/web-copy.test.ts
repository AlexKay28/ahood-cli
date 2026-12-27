import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- a plain .mjs script, no type declarations
import { checkWebCopy, toCopy, toWeb } from "../../scripts/sync-web-copy.mjs";

// ahood-cli#326: the modules and fixtures copied from the web repo are never edited here. The check reads only this repo.
const ROOT = join(import.meta.dirname, "..", "..");
const COPY = "src/tracker/agent-activity";
const EXPECTED = "tests/fixtures/tracker/agent-activity-expected";
const problems = (root: string): string[] => checkWebCopy(root).problems;

it("the copied event contract is what web-copy.json recorded, from a named web commit", () => {
  expect(problems(ROOT), "change it in the web repo, then run: node scripts/sync-web-copy.mjs --from <web checkout>").toEqual([]);
  expect(checkWebCopy(ROOT).commit).toMatch(/^[0-9a-f]{40}$/);
});

describe("an edit made here is found", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ahood-web-copy-test-"));
    for (const dir of [COPY, EXPECTED]) cpSync(join(ROOT, dir), join(root, dir), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([`${COPY}/schema.ts`, `${COPY}/project.ts`, `${COPY}/phases.ts`, `${COPY}/fixtures/completion.jsonl`, `${EXPECTED}/completion.json`])("one added line in %s", (file) => {
    appendFileSync(join(root, file), "\n");
    expect(problems(root)).toEqual([`${file} was edited here`]);
  });

  it("a removed, a renamed and an added file", () => {
    rmSync(join(root, COPY, "phases.ts"));
    renameSync(join(root, COPY, "fixtures", "completion.jsonl"), join(root, COPY, "fixtures", "other.jsonl"));
    expect(problems(root)).toEqual([`${COPY}/phases.ts is missing`, `${COPY}/fixtures/completion.jsonl is missing`, `${COPY}/fixtures/other.jsonl is not in ${COPY}/web-copy.json`]);
  });

  it("a header that is gone, or says anything else than the script writes", () => {
    const file = join(root, COPY, "project.ts");
    const text = readFileSync(file, "utf-8");
    for (const [from, to] of [[/^.*\n/, ""], [/@[0-9a-f]{8}/, "@00000000"], [/\.\n/, ", mostly.\n"]] as const) {
      writeFileSync(file, text.replace(from, to));
      expect(problems(root)).toEqual([`${COPY}/project.ts: its first line no longer says where it was copied from`]);
    }
  });

  it("an import written the web's way, which hashes the same but does not build", () => {
    const file = join(root, COPY, "phases.ts");
    writeFileSync(file, readFileSync(file, "utf-8").replace('"./schema.js"', '"./schema"'));
    expect(problems(root)).toEqual([`${COPY}/phases.ts was edited here`]);
  });

  it("a file or folder nobody copied", () => {
    writeFileSync(join(root, COPY, "helpers.ts"), "");
    mkdirSync(join(root, COPY, "more"));
    writeFileSync(join(root, EXPECTED, "x.json"), "{}");
    expect(problems(root)).toEqual([`${COPY}/helpers.ts is not in ${COPY}/web-copy.json`, `${COPY}/more is not in ${COPY}/web-copy.json`, `${EXPECTED}/x.json is not in ${COPY}/web-copy.json`]);
  });

  it("the command fails, names the file and says what to do", () => {
    cpSync(join(ROOT, "scripts", "sync-web-copy.mjs"), join(root, "scripts", "sync-web-copy.mjs"));
    const check = () => spawnSync(process.execPath, [join(root, "scripts", "sync-web-copy.mjs"), "--check"], { encoding: "utf-8" });
    expect(check().status).toBe(0);
    appendFileSync(join(root, COPY, "project.ts"), "// local\n");
    expect(check()).toMatchObject({ status: 1, stderr: expect.stringMatching(/project\.ts was edited here[\s\S]*--from <web checkout>/) });
  });
});

it("a copy and its web file turn into each other", () => {
  const web = 'import { a } from "./schema";\nexport * from "./project";\nimport x from "node:fs";\n';
  const copy = toCopy("phases.ts", web, "0123456789abcdef");
  expect(copy).toContain('from "./schema.js";\nexport * from "./project.js";\nimport x from "node:fs";');
  expect(toWeb(copy)).toBe(web);
});
