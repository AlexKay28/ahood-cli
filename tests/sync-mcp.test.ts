// ahood-cli#284: `ahood sync` updates an installed MCP server in place when the
// new version asks for nothing new, and lists it with an `ahood mcp update`
// hint when it would need a secret or a required variable the install lacks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { sync } from "../src/commands/sync.js";
import { add } from "../src/commands/add.js";
import { readLockfile } from "../src/lockfile.js";
import { fakeRegistry, tarGz, type Entry } from "./helpers/fake-registry.js";
import { captureConsole, setupEnv, statusFrom, stubMeApi } from "./helpers/me-env.js";
import { resetProvenanceNameCacheForTests } from "../src/commands/add.js";

vi.mock("../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/confirm.js")>()),
  confirmYesNo: vi.fn(async () => false),
  isInteractive: vi.fn(() => false),
}));
vi.mock("../src/secret-prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/secret-prompt.js")>()),
  promptSecret: vi.fn(async () => {
    throw new Error("sync must never prompt for a secret");
  }),
}));

const mcpEntry = async (version: string, manifest: unknown): Promise<Entry> => ({
  kind: "mcp",
  version,
  archive: await tarGz({ "server.json": JSON.stringify(manifest) }),
  rootDoc: "server.json",
});
const npmManifest = (version: string, env: Array<{ name: string; is_secret: boolean; is_required: boolean }>) => ({
  name: "srv",
  description: "d",
  packages: [
    {
      registry_type: "npm",
      identifier: "@example/srv",
      version,
      runtime_hint: "npx",
      environment_variables: env.map((e) => ({ ...e, description: "d" })),
    },
  ],
});
const remoteManifest = (url: string) => ({ name: "srv", description: "d", remotes: [{ url }] });

describe("ahood sync updates MCP servers (ahood-cli#284)", () => {
  let env: ReturnType<typeof setupEnv>;
  let io: ReturnType<typeof captureConsole>;
  let entries: Record<string, Entry>;
  const mcpJson = () => JSON.parse(readFileSync(".mcp.json", "utf-8")).mcpServers.srv;
  const SECRET = "sk-live-sync-secret";

  beforeEach(() => {
    resetProvenanceNameCacheForTests();
    env = setupEnv();
    io = captureConsole();
    entries = {};
    fakeRegistry(entries);
  });
  afterEach(() => {
    delete process.env.SRV_KEY;
    delete process.env.NEW_KEY;
    env.restore();
  });

  const stubStatus = (latest: string) => stubMeApi(statusFrom({ "alice/srv": { kind: "mcp", latest } }));

  it("updates a remote server whose config changed and needs nothing new", async () => {
    entries["alice/srv"] = await mcpEntry("1.0.0", remoteManifest("https://a.example.com/mcp"));
    await add(["alice/srv"]);
    entries["alice/srv"] = await mcpEntry("2.0.0", remoteManifest("https://b.example.com/mcp"));
    stubStatus("2.0.0");
    io.out.length = 0;

    await sync(["--yes"]);

    expect(mcpJson()).toEqual({ url: "https://b.example.com/mcp" });
    expect(readLockfile(".claude/skills.lock.json")["alice/srv"].version).toBe("2.0.0");
    expect(io.stdout()).toContain('-  "url": "https://a.example.com/mcp"');
    expect(io.stdout()).toContain('+  "url": "https://b.example.com/mcp"');
    expect(io.stdout()).toContain("1 updated");
    expect(io.stdout()).not.toContain("Skipped alice/srv");
  });

  it("carries an existing secret forward without prompting, and never prints it in the diff", async () => {
    process.env.SRV_KEY = SECRET;
    entries["alice/srv"] = await mcpEntry("1.0.0", npmManifest("1.0.0", [{ name: "SRV_KEY", is_secret: true, is_required: true }]));
    await add(["alice/srv"]);
    delete process.env.SRV_KEY;
    entries["alice/srv"] = await mcpEntry("2.0.0", npmManifest("2.0.0", [{ name: "SRV_KEY", is_secret: true, is_required: true }]));
    stubStatus("2.0.0");
    io.out.length = 0;

    await sync(["--dry-run"]);
    expect(io.stdout()).toContain("@example/srv@2.0.0");
    expect(io.stdout()).toContain("<redacted>");
    expect(io.stdout()).not.toContain(SECRET);
    expect(mcpJson().args).toEqual(["-y", "@example/srv@1.0.0"]);

    await sync(["--yes"]);
    expect(mcpJson()).toEqual({ command: "npx", args: ["-y", "@example/srv@2.0.0"], env: { SRV_KEY: SECRET } });
    expect(io.stdout() + io.stderr()).not.toContain(SECRET);
  });

  it("lists, and does not touch, a server whose new version needs a new secret", async () => {
    entries["alice/srv"] = await mcpEntry("1.0.0", npmManifest("1.0.0", []));
    await add(["alice/srv"]);
    entries["alice/srv"] = await mcpEntry("2.0.0", npmManifest("2.0.0", [{ name: "NEW_KEY", is_secret: true, is_required: true }]));
    stubStatus("2.0.0");
    io.out.length = 0;

    await sync(["--yes"]);

    expect(io.stdout()).toContain("Skipped alice/srv");
    expect(io.stdout()).toContain("NEW_KEY");
    expect(io.stdout()).toContain("ahood mcp update alice/srv");
    expect(mcpJson().args).toEqual(["-y", "@example/srv@1.0.0"]);
    expect(readLockfile(".claude/skills.lock.json")["alice/srv"].version).toBe("1.0.0");
  });

  it("a new secret that is already exported needs no prompt, so the server updates", async () => {
    entries["alice/srv"] = await mcpEntry("1.0.0", npmManifest("1.0.0", []));
    await add(["alice/srv"]);
    entries["alice/srv"] = await mcpEntry("2.0.0", npmManifest("2.0.0", [{ name: "NEW_KEY", is_secret: true, is_required: true }]));
    process.env.NEW_KEY = "from-shell";
    stubStatus("2.0.0");
    await sync(["--yes"]);
    expect(mcpJson().env).toEqual({ NEW_KEY: "from-shell" });
  });

  it("a new required non-secret variable that is not exported is listed, an optional one is not", async () => {
    entries["alice/srv"] = await mcpEntry("1.0.0", npmManifest("1.0.0", []));
    await add(["alice/srv"]);
    entries["alice/srv"] = await mcpEntry("2.0.0", npmManifest("2.0.0", [{ name: "NEW_KEY", is_secret: false, is_required: true }]));
    stubStatus("2.0.0");
    await sync(["--yes", "--json"]);
    const required = JSON.parse(io.out.at(-1)!).results[0];
    expect(required.action).toBe("skipped");
    expect(required.reason).toContain("NEW_KEY");

    entries["alice/srv"] = await mcpEntry("2.0.0", npmManifest("2.0.0", [{ name: "NEW_KEY", is_secret: false, is_required: false }]));
    io.out.length = 0;
    await sync(["--yes", "--json"]);
    expect(JSON.parse(io.out.at(-1)!).results[0].action).toBe("updated");
  });

  it("an optional secret the user never set is not a prompt: sync updates the server", async () => {
    entries["alice/srv"] = await mcpEntry("1.0.0", npmManifest("1.0.0", []));
    await add(["alice/srv"]);
    entries["alice/srv"] = await mcpEntry("2.0.0", npmManifest("2.0.0", [{ name: "OPT_KEY", is_secret: true, is_required: false }]));
    stubStatus("2.0.0");
    io.out.length = 0;
    await sync(["--yes", "--json"]);
    expect(JSON.parse(io.out.at(-1)!).results[0].action).toBe("updated");
    expect(mcpJson().args).toEqual(["-y", "@example/srv@2.0.0"]);
  });

  it("reports an entry edited by hand as failed, like `ahood mcp update` refuses it", async () => {
    entries["alice/srv"] = await mcpEntry("1.0.0", remoteManifest("https://a.example.com/mcp"));
    await add(["alice/srv"]);
    writeFileSync(".mcp.json", JSON.stringify({ mcpServers: { srv: { url: "https://hand-edited.example.com" } } }));
    entries["alice/srv"] = await mcpEntry("2.0.0", remoteManifest("https://b.example.com/mcp"));
    stubStatus("2.0.0");
    io.out.length = 0;
    await sync(["--yes", "--json"]);
    expect(JSON.parse(io.out.at(-1)!).results[0]).toMatchObject({ action: "failed" });
    expect(mcpJson()).toEqual({ url: "https://hand-edited.example.com" });
  });
});
