import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { phases } from "../../src/tracker/agent-activity/phases.js";
import { project } from "../../src/tracker/agent-activity/project.js";
import { parseEventsJsonl } from "../../src/tracker/agent-activity/schema.js";

// ahood-cli#318: the shared fixtures must give the same JSON in both repos. The expected files were recorded by running
// the WEB repo's own schema.ts, project.ts and phases.ts (AlexKay28/ahood@33c0fc96), not this copy. When the web
// contract changes, copy its files and fixtures and record the output again from there; never edit an expected file.
const FIXTURES = join(__dirname, "..", "..", "src", "tracker", "agent-activity", "fixtures");
const EXPECTED = join(__dirname, "..", "fixtures", "tracker", "agent-activity-expected");
const names = readdirSync(FIXTURES).map((f) => f.replace(/\.jsonl$/, ""));

describe("the projection and Flow equal the web repo's", () => {
  it("every shared fixture has a recorded output, and nothing else does", () => {
    expect(readdirSync(EXPECTED).map((f) => f.replace(/\.json$/, "")).sort()).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(["flow-edit-test-loop", "flow-permission-wait", "flow-subagent", "flow-compaction", "flow-no-plan", "refused-check"]));
  });

  it.each(names)("%s", (name) => {
    const events = parseEventsJsonl(readFileSync(join(FIXTURES, `${name}.jsonl`), "utf-8"));
    const recorded = JSON.parse(readFileSync(join(EXPECTED, `${name}.json`), "utf-8"));
    // As text: the order of keys and nodes is part of the contract.
    expect(JSON.stringify({ project: project(events), phases: phases(events) })).toBe(JSON.stringify(recorded));
  });
});
