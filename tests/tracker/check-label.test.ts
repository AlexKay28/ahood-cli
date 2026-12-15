import { describe, expect, it } from "vitest";
import { checkLabel, toolInfoFromShell } from "../../src/tracker/classify.js";
import { CHECK_LABELS } from "../../src/tracker/agent-activity/schema.js";

// check_label (ahood#2141, owner decision on #2132): executable plus sub-command from the closed list, else "shell check".
describe("checkLabel", () => {
  it.each([
    ["npm test", "npm test"],
    ["npm t", "npm test"],
    ["npm run test:unit", "npm run test"],
    ["pnpm -r test", "pnpm test"],
    ["yarn test", "yarn test"],
    ["bun test", "bun test"],
    ["npm run lint", "npm run lint"],
    ["npm run typecheck", "npm run typecheck"],
    ["npm run build", "npm run build"],
    ["cd app && npm test -- --reporter dot", "npm test"],
    ["CI=1 npx vitest run tests/a.test.ts", "vitest"],
    ["node_modules/.bin/jest --ci", "jest"],
    ["python -m pytest -q tests/", "pytest"],
    ["go test ./...", "go test"],
    ["go vet ./...", "go vet"],
    ["cargo clippy", "cargo clippy"],
    ["cargo nextest run", "cargo nextest"],
    ["make", "make"],
    ["make test", "make test"],
    ["make all", "make"],
    ["tsc --noEmit", "tsc"],
    ["tsc -p tsconfig.json", "tsc"],
    ["next lint", "next lint"],
    ["next build", "next build"],
    ["docker build .", "docker build"],
    ["mvn -q test", "mvn test"],
    ["./gradlew test", "gradle test"],
    ["eslint .", "eslint"],
    // not on the list, or not a check at all: the one fallback label, never a piece of the command
    ["pnpm run lint", "shell check"],
    ["dotnet build", "shell check"],
    ["ls -la", "shell check"],
    ["touch ../approval-marker.txt", "shell check"],
    ["node test.js", "shell check"],
    ["", "shell check"],
  ])("%s -> %s", (command, label) => {
    expect(checkLabel(command)).toBe(label);
  });

  it("only ever returns a member of the closed vocabulary, and toolInfoFromShell carries it", () => {
    for (const c of ["npm test", "weird --flag /secret/path", "make lint", "pytest tests/secret_dir", "npm run test-acme-secret-thing"]) expect(CHECK_LABELS).toContain(checkLabel(c));
    expect(toolInfoFromShell({ command: "npm test -- --token=abc" }, Buffer.alloc(32, 1))).toMatchObject({ check_label: "npm test" });
  });
});
