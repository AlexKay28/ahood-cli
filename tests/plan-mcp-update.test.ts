import { afterEach, describe, expect, it } from "vitest";
import { planMcpUpdate } from "../src/commands/add.js";
import { tarGz } from "./helpers/fake-registry.js";

// ahood-cli#259 follow-up: sync's plan (planMcpUpdate) must read variables the
// way the update itself does (resolveMcpServerConfig), or it reports a prompt
// the update never asks and calls satisfied what the update refuses.

type EnvVar = { name: string; description: string; is_required: boolean; is_secret: boolean };

function archive(vars: EnvVar[]): Promise<Buffer> {
  return tarGz({
    "server.json": JSON.stringify({
      name: "srv",
      description: "d",
      packages: [{ registry_type: "npm", identifier: "@demo/srv", version: "1.0.0", runtime_hint: "npx", environment_variables: vars }],
    }),
  });
}

const entry = (env: Record<string, string>) => ({ command: "npx", args: ["-y", "@demo/srv@1.0.0"], env });

describe("planMcpUpdate agrees with updateMcpEntry", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of ["GH_TOKEN", "AHOOD_TOKEN", "AHOOD_API_TOKEN"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("carries a credential-looking name declared non-secret forward from .mcp.json instead of asking for it", async () => {
    delete process.env.GH_TOKEN;
    const buffer = await archive([{ name: "GH_TOKEN", description: "token", is_required: true, is_secret: false }]);
    const plan = await planMcpUpdate(buffer, entry({ GH_TOKEN: "on-disk" }));
    expect(plan.newPrompts).toEqual([]);
  });

  it("still asks for that name when nothing carries it forward", async () => {
    delete process.env.GH_TOKEN;
    const buffer = await archive([{ name: "GH_TOKEN", description: "token", is_required: true, is_secret: false }]);
    const plan = await planMcpUpdate(buffer, entry({}));
    expect(plan.newPrompts).toEqual(["GH_TOKEN"]);
  });

  it.each([
    ["required", true],
    ["optional", false],
  ])("does not count an exported AHOOD_TOKEN as satisfying a manifest that names it (%s)", async (_label, required) => {
    process.env.AHOOD_TOKEN = "ahd_live";
    const buffer = await archive([{ name: "AHOOD_TOKEN", description: "token", is_required: required, is_secret: true }]);
    const plan = await planMcpUpdate(buffer, entry({}));
    expect(plan.newPrompts).toEqual(["AHOOD_TOKEN"]);
  });

  it("accepts AHOOD_TOKEN already in ahood's own .mcp.json entry, as the update does", async () => {
    process.env.AHOOD_TOKEN = "ahd_live";
    const buffer = await archive([{ name: "AHOOD_TOKEN", description: "token", is_required: true, is_secret: true }]);
    const plan = await planMcpUpdate(buffer, entry({ AHOOD_TOKEN: "typed-earlier" }));
    expect(plan.newPrompts).toEqual([]);
  });
});
