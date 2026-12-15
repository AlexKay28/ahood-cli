import { describe, expect, it } from "vitest";
import { checkLabel, classifyCommand, toolInfoFromShell } from "../../src/tracker/classify.js";
import { CHECK_LABELS } from "../../src/tracker/agent-activity/schema.js";

// ahood#2140: the closed-vocabulary check label (owner decision on ahood#2132) and the node test-script rule.

describe("checkLabel", () => {
  it("names the executable and sub-command from the list, never arguments, paths or script names", () => {
    const cases: Array<[string, string]> = [
      ["npm test", "npm test"],
      ["npm t", "npm test"],
      ["npm run test:unit -- --watch", "npm run test"],
      ["pnpm --filter web test", "pnpm test"],
      ["pnpm run test", "pnpm test"],
      ["yarn test --coverage", "yarn test"],
      ["bun test", "bun test"],
      ["npm run lint", "npm run lint"],
      ["npm run typecheck", "npm run typecheck"],
      ["npm run build", "npm run build"],
      ["cd app && API_TOKEN=x npx vitest run tests/a.test.ts", "vitest"],
      ["node_modules/.bin/jest --ci", "jest"],
      ["python -m pytest tests/test_auth.py -k login", "pytest"],
      ["uv run pytest", "pytest"],
      ["go test ./... -run TestX", "go test"],
      ["cargo test foo", "cargo test"],
      ["cargo nextest run", "cargo nextest"],
      ["make test", "make test"],
      ["make", "make"],
      ["gmake lint", "make lint"],
      ["mvn -q test", "mvn test"],
      ["./gradlew test", "gradle test"],
      ["tsc --noEmit -p .", "tsc"],
      ["eslint src --fix", "eslint"],
      ["next build", "next build"],
      ["docker build -t x .", "docker build"],
      ["playwright test", "playwright test"],
    ];
    for (const [command, label] of cases) expect(checkLabel(command), command).toBe(label);
  });

  it('anything not on the list is "shell check", and so is an empty command', () => {
    for (const command of ["ls -la", "rm -rf build", "echo status", "node scripts/deploy.js", "pnpm run lint", "yarn build", "make deploy", "curl https://example.com", ""]) {
      expect(checkLabel(command), command).toBe("shell check");
    }
  });

  it("every label it returns is a member of the schema's vocabulary, and a ToolInfo carries it", () => {
    const secret = Buffer.alloc(32, 1);
    for (const command of ["npm test", "eslint .", "weird --thing", "make", "go vet ./..."]) expect(CHECK_LABELS).toContain(checkLabel(command));
    expect(toolInfoFromShell({ command: "npm run lint" }, secret).check_label).toBe("npm run lint");
    expect(toolInfoFromShell({ command: "weird --thing" }, secret).check_label).toBe("shell check");
  });

  it("no device secret means no check key, never an unkeyed one", () => {
    expect(toolInfoFromShell({ command: "npm test" }, null).check_key).toBeNull();
  });

  it("is derived from the deciding segment, like the key", () => {
    expect(checkLabel("cd app && npm test && echo done")).toBe("npm test");
    expect(checkLabel("echo hi; eslint .")).toBe("eslint");
  });
});

describe("node test scripts", () => {
  it("are tests when the script file or --test says so, and only then", () => {
    for (const command of ["node test.js", "node --test", "node tests/run-tests.mjs", "node add.test.js", "node --enable-source-maps spec/api_test.js"]) {
      expect(classifyCommand(command), command).toBe("test");
    }
    for (const command of ["node scripts/deploy.js", "node contest.js", "node server.js", "node -e x"]) {
      expect(classifyCommand(command), command).toBe("other");
    }
  });
});
