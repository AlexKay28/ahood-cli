import { apiJson } from "../http.js";
import { confirm } from "../confirm.js";
import { assertJsonHasConsent, printJson } from "../json-output.js";
import { UsageError } from "../usage-error.js";
import { parseArgs, YES_FLAGS } from "../flags.js";
import { sanitizeForTerminal } from "../terminal-safe.js";

type TokenRow = { id: string; name: string; token_prefix: string; scopes: string[]; revoked_at: string | null; created_at: string };

export async function token(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case "create":
      return tokenCreate(rest);
    case "list":
      return tokenList(rest);
    case "revoke":
      return tokenRevoke(rest);
    default:
      throw new UsageError("Usage: ahood token create <name> [--json]|list [--json]|revoke <id> [--yes] [--json]");
  }
}

async function tokenCreate(args: string[]): Promise<void> {
  // `token create --json` used to POST a token literally named "--json"
  // (ahood-cli#260).
  const { positionals, has } = parseArgs(args, { usage: "Usage: ahood token create <name> [--json]", booleans: ["--json"], min: 1, max: 1 });
  const name = positionals[0];
  // Note: this itself requires an existing session-backed token or a
  // browser login -- per docs/adr/backend/0001-backend-services.md's Phase
  // 3 section, tokens can't mint tokens (POST /auth/tokens is session-only,
  // enforced server-side in Task 3). A CLI-only user with no browser access
  // at all cannot bootstrap their very first token through this command;
  // `ahood login`'s device-code flow is the only bootstrap path, which
  // is by design -- see the ADR's "login: device-code flow" as the sole
  // credential-issuing entry point for a CLI-only session.
  const result = await apiJson<{ token: string; name: string }>("/api/v1/auth/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (has("--json")) {
    // The route's response as-is, raw token included: this is the only time
    // it is ever shown, and a script minting a CI token needs it on stdout
    // without scraping it out of a sentence (ahood-cli#251).
    printJson(result);
    return;
  }
  console.log(`Created token "${sanitizeForTerminal(result.name)}": ${result.token}`);
  console.log("Copy this now -- it will not be shown again.");
}

async function tokenList(args: string[]): Promise<void> {
  const jsonOutput = parseArgs(args, { usage: "Usage: ahood token list [--json]", booleans: ["--json"], max: 0 }).has("--json");
  const { tokens } = await apiJson<{ tokens: TokenRow[] }>("/api/v1/auth/tokens");

  if (jsonOutput) {
    console.log(JSON.stringify(tokens));
    return;
  }
  if (tokens.length === 0) {
    console.log("No tokens.");
    return;
  }
  for (const t of tokens) {
    console.log(`${sanitizeForTerminal(t.id)}  ${sanitizeForTerminal(t.name)}  ${sanitizeForTerminal(t.token_prefix)}...  ${t.scopes.map((x) => sanitizeForTerminal(x)).join(",")}${t.revoked_at ? "  (revoked)" : ""}`);
  }
}

const REVOKE_USAGE = "Usage: ahood token revoke <id> [--yes] [--json]";

async function tokenRevoke(args: string[]): Promise<void> {
  const parsed = parseArgs(args, {
    usage: REVOKE_USAGE,
    booleans: [...YES_FLAGS, "--json"],
    min: 1,
    max: 1,
  });
  const yes = parsed.has(...YES_FLAGS);
  const jsonOutput = parsed.has("--json");
  assertJsonHasConsent(jsonOutput, yes, REVOKE_USAGE);
  const id = parsed.positionals[0];

  // --yes bypasses both the lookup and the prompt entirely, preserving the
  // original one-shot behavior (a single DELETE call) for scripts/CI that
  // already call `ahood token revoke <id> --yes` unattended.
  if (!yes) {
    const confirmed = await confirm(`${await revokePrompt(id)} Type "yes" to confirm: `);
    if (!confirmed) {
      console.log("Aborted.");
      return;
    }
  }

  await apiJson(`/api/v1/auth/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (jsonOutput) {
    printJson({ id, revoked: true });
    return;
  }
  console.log(`Revoked ${id}`);
}

// Looks up the token's name/prefix via the same list endpoint tokenList
// uses, so the confirmation prompt shows something a human recognizes
// (e.g. `Revoke token "ci-runner" (ahd_ab...)?`) instead of a bare opaque
// UUID copied from `ahood token list` output -- easy to mistype with
// nothing to catch it. The lookup is best-effort: if it fails for any
// reason (network hiccup, the id not being present in the list, ...) this
// falls back to the bare id rather than blocking the revoke on a lookup
// that isn't itself the destructive operation.
async function revokePrompt(id: string): Promise<string> {
  try {
    const { tokens } = await apiJson<{ tokens: TokenRow[] }>("/api/v1/auth/tokens");
    const match = tokens.find((t) => t.id === id);
    if (match) return `Revoke token "${match.name}" (${match.token_prefix}...)?`;
  } catch {
    // Fall through to the bare-id form below.
  }
  return `Revoke token ${id}?`;
}
