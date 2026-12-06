import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, apiJson } from "../http.js";
import { confirmYesNo, isInteractive } from "../confirm.js";
import { flagValue, unrecognizedArgs, YES_FLAGS } from "../flags.js";
import { usageLine } from "../help.js";
import { assertJsonHasConsent } from "../json-output.js";
import { parseOwnerSkill } from "../spec.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { UsageError } from "../usage-error.js";
import { listOwnSkills } from "./list.js";

// `ahood evolution` (ahood-cli#285, evolution v2 ahood#1976): enrol owned
// artifacts in self-evolution, set their modes and see where they stand,
// entirely from the CLI. Endpoints (all token-callable unless noted):
//   GET/PATCH /api/v1/skills/{owner}/{skill}/enhancement   per-artifact policy
//   GET/POST  /api/v1/enhancements/consent                 owner consent + auto_enroll
//   GET       /api/v1/skills?mine=true                     the owner's artifacts
//   POST      /api/v1/me/status                            per-artifact evolution state
//   GET       /api/v1/enhancements/artifacts/{id}/trend    13-week trend (session-only today)

// Read from help.ts, like every registry verb's usage (ahood-cli#250/#280).
const USAGE = usageLine("evolution");
const ENABLE_USAGE = "Usage: ahood evolution enable <owner/slug> [--give-consent] [--json]";
const DISABLE_USAGE = "Usage: ahood evolution disable <owner/slug> [--json]";
const MODE_USAGE = "Usage: ahood evolution mode <owner/slug> [--promotion review|automatic] [--probes off|shadow|gate] [--yes] [--json]";
const AUTO_ENROLL_USAGE = "Usage: ahood evolution auto-enroll on|off [--give-consent] [--json]";
const LIST_USAGE = "Usage: ahood evolution [--json]";

const PROMOTIONS = ["review", "automatic"] as const;
const PROBES = ["off", "shadow", "gate"] as const;
const CONSENT_HINT =
  "Evolution needs your one-time consent (it lets ahood generate improvement proposals from your snaps). Re-run with --give-consent to grant it, or switch it on at https://www.ahood.dev/workspace/my-evolution.";

type PolicyBody = {
  enabled: boolean;
  promotion_mode: string;
  probe_mode: string;
  condense_every_versions?: number;
  evolution_cadence?: string;
  probes_available?: boolean;
};
type ConsentBody = { consented: boolean; consented_at?: string | null; auto_enroll?: boolean };

const jsonInit = (method: string, body?: unknown): RequestInit =>
  body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };

const policyPath = (owner: string, skill: string) =>
  `/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}/enhancement`;

/** The status cache the plugin's SessionStart hook writes and the snap hooks read (same path rule as hooks/snap-signals.mjs). */
export function consentCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AHOOD_SESSION_START_CACHE_FILE || join(env.CLAUDE_PLUGIN_DATA || join(tmpdir(), "ahood-session-start"), "status-cache.json");
}

/** After a command that changes evolution state: marks an existing hook cache stale (the next session re-reads the server), and records consent at once when it is now known true. Best effort, never throws. */
export function refreshConsentCache(consented?: true, env: NodeJS.ProcessEnv = process.env): void {
  const path = consentCachePath(env);
  try {
    if (!existsSync(path)) return;
    const cache = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...cache, checked_at: new Date(0).toISOString(), ...(consented ? { consented: true } : {}) }));
  } catch {
    // The hooks fall back to their own 24h refresh.
  }
}

/** The server answers with an `error` string (and, for some failures, a `code`). Turns the ones an owner can act on into a usage error (exit 2) with plain words; anything else is rethrown untouched. */
export function friendlyEvolutionError(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const body = (error.body ?? {}) as { code?: unknown };
  const code = typeof body.code === "string" ? body.code : "";
  const text = error.message;
  if (code === "probes_required" || /Automatic publishing needs evidence probes set to Gate/i.test(text)) {
    return new UsageError(
      "probes_required: publishing without review needs evidence probes set to gate. Run `ahood evolution mode <owner/slug> --probes gate --promotion automatic`.",
    );
  }
  if (code === "automatic_requires_gate" || /needs evidence probes set to Gate/i.test(text)) {
    return new UsageError(
      "automatic_requires_gate: this artifact publishes without your review, which needs evidence probes at gate. Switch it back first: `ahood evolution mode <owner/slug> --promotion review`, then lower the probes.",
    );
  }
  if (error.status === 409 && /consent/i.test(text)) return new UsageError(`consent_required: ${CONSENT_HINT}`);
  if (error.status === 409 && /Turn on/i.test(text)) {
    return new UsageError("not_enabled: evolution is off for this artifact. Run `ahood evolution enable <owner/slug>` first.");
  }
  if (error.status === 409 && code === "observations_off") return new UsageError(`observations_off: ${text}`);
  if (error.status === 403 && /Pro plan|free improvement|free trial|Pro unlocks/i.test(text)) {
    return new UsageError(`plan_required: ${text}`);
  }
  return error;
}

// PATCH answers with only the field it changed ({enabled}, {promotion_mode} or
// {probe_mode, ...}), never the whole policy, so callers re-read it with GET.
async function patchPolicy(owner: string, skill: string, body: Record<string, unknown>): Promise<Partial<PolicyBody>> {
  try {
    return await apiJson<Partial<PolicyBody>>(policyPath(owner, skill), jsonInit("PATCH", body));
  } catch (error) {
    throw friendlyEvolutionError(error);
  }
}

async function readPolicy(owner: string, skill: string): Promise<PolicyBody> {
  try {
    return await apiJson<PolicyBody>(policyPath(owner, skill));
  } catch (error) {
    throw friendlyEvolutionError(error);
  }
}

function oneRef(args: string[], usage: string, bools: string[], values: string[]): string {
  const rest = unrecognizedArgs(args, bools, values);
  // A single-dash token is a flag too (ahood-cli#260): `<owner/slug>` never
  // starts with "-", so `-x` is refused rather than read as the ref.
  const unknown = rest.find((a) => a.startsWith("-"));
  if (unknown) throw new UsageError(`Unknown flag: ${unknown}\n${usage}`);
  if (rest.length !== 1) throw new UsageError(usage);
  return rest[0];
}

function describePolicy(ref: string, p: PolicyBody): string {
  if (p.enabled === false) return `${ref}: evolution off`;
  return `${ref}: evolution on, ${p.promotion_mode} mode, probes ${p.probe_mode}`;
}

function emit(json: boolean, result: unknown, human: string): void {
  console.log(json ? JSON.stringify(result) : human);
}

async function enable(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const ref = oneRef(args, ENABLE_USAGE, ["--json", "--give-consent"], []);
  const { owner, skill } = parseOwnerSkill(ref, ENABLE_USAGE);
  const body: Record<string, unknown> = { enabled: true };
  if (args.includes("--give-consent")) body.give_consent = true;
  await patchPolicy(owner, skill, body);
  const policy = await readPolicy(owner, skill);
  refreshConsentCache(args.includes("--give-consent") ? true : undefined);
  emit(json, { artifact: `${owner}/${skill}`, ...policy }, describePolicy(`${owner}/${skill}`, policy));
}

async function disable(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const ref = oneRef(args, DISABLE_USAGE, ["--json"], []);
  const { owner, skill } = parseOwnerSkill(ref, DISABLE_USAGE);
  await patchPolicy(owner, skill, { enabled: false });
  const policy = await readPolicy(owner, skill);
  refreshConsentCache();
  emit(json, { artifact: `${owner}/${skill}`, ...policy }, describePolicy(`${owner}/${skill}`, policy));
}

function enumFlag<T extends string>(args: string[], flag: string, allowed: readonly T[]): T | undefined {
  const value = flagValue(args, flag);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UsageError(`${flag} must be one of ${allowed.join(", ")} (got "${value}").\n${MODE_USAGE}`);
  }
  return value as T;
}

async function mode(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const ref = oneRef(args, MODE_USAGE, ["--json", ...YES_FLAGS], ["--promotion", "--probes"]);
  const yes = YES_FLAGS.some((f) => args.includes(f));
  const { owner, skill } = parseOwnerSkill(ref, MODE_USAGE);
  const promotion = enumFlag(args, "--promotion", PROMOTIONS);
  const probes = enumFlag(args, "--probes", PROBES);
  if (promotion === undefined && probes === undefined) {
    // Nothing to change: show where the artifact stands.
    const policy = await readPolicy(owner, skill);
    emit(json, { artifact: ref, ...policy }, describePolicy(ref, policy));
    return;
  }
  if (promotion === "automatic" && !yes) {
    // --json never prompts (ahood-cli#251): its consent is --yes or nothing,
    // refused here before any request.
    assertJsonHasConsent(json, yes, MODE_USAGE);
    // Automatic publishes new versions with nobody reviewing them: say so and ask.
    if (!isInteractive()) {
      throw new UsageError(`--promotion automatic publishes new versions without your review; pass --yes to confirm.\n${MODE_USAGE}`);
    }
    if (!(await confirmYesNo(`${ref}: new versions will publish without your review. Continue? [y/N] `))) {
      console.log("Aborted.");
      return;
    }
  }
  // The server holds two rules: automatic needs probes at gate, and probes
  // cannot drop from gate while automatic. So going to automatic sets the
  // probes first; going to review sets promotion first.
  const steps: Record<string, unknown>[] = [];
  const probeStep = probes !== undefined ? { probe_mode: probes } : null;
  const promotionStep =
    promotion !== undefined
      ? { promotion_mode: promotion, ...(promotion === "automatic" ? { acknowledged_automatic: true } : {}) }
      : null;
  if (promotion === "automatic") steps.push(...[probeStep, promotionStep].filter((s) => s !== null));
  else steps.push(...[promotionStep, probeStep].filter((s) => s !== null));
  for (const step of steps) await patchPolicy(owner, skill, step);
  const policy = await readPolicy(owner, skill);
  refreshConsentCache();
  emit(json, { artifact: ref, ...policy }, describePolicy(ref, policy));
}

async function autoEnroll(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const rest = unrecognizedArgs(args, ["--json", "--give-consent"], []);
  const unknown = rest.find((a) => a.startsWith("-"));
  if (unknown) throw new UsageError(`Unknown flag: ${unknown}\n${AUTO_ENROLL_USAGE}`);
  if (rest.length !== 1 || (rest[0] !== "on" && rest[0] !== "off")) throw new UsageError(AUTO_ENROLL_USAGE);
  const wanted = rest[0] === "on";
  // The consent endpoint's POST grants consent as a side effect, so never
  // reach it for a user who has not consented unless they asked for that.
  const current = await apiJson<ConsentBody>("/api/v1/enhancements/consent");
  if (!current.consented && !args.includes("--give-consent")) throw new UsageError(`consent_required: ${CONSENT_HINT}`);
  let result: ConsentBody;
  try {
    result = await apiJson<ConsentBody>("/api/v1/enhancements/consent", jsonInit("POST", { auto_enroll: wanted }));
  } catch (error) {
    throw friendlyEvolutionError(error);
  }
  const state = result.auto_enroll === true;
  refreshConsentCache(true);
  emit(
    json,
    { consented: true, auto_enroll: state },
    state ? "Auto-enroll is on: your artifacts are enrolled in evolution automatically." : "Auto-enroll is off: enrol artifacts one by one with `ahood evolution enable <owner/slug>`.",
  );
}

// ---------------------------------------------------------------------------
// The owner overview, shared with `ahood status`.

export type TrendTotals = { versions: number; cost_microusd: number };
export type EvolutionRow = {
  artifact: string;
  id: string;
  kind: string | null;
  enabled: boolean;
  promotion_mode: string;
  probe_mode: string;
  pending_proposals: number;
  latest_version: string | null;
  /** Last 13 weeks, from the trend endpoint; null when the server would not give it (see TREND note below). */
  trend: TrendTotals | null;
};
export type EvolutionOverview = {
  plan: { evolution_available: boolean; consented: boolean } | null;
  auto_enroll: boolean | null;
  artifacts: EvolutionRow[];
  /** Owned artifacts that are not enrolled (not listed in `artifacts`). */
  not_enrolled: number;
  /** False when the trend endpoint refused this token (it is session-only today). */
  trend_available: boolean;
};

type OwnedStatusItem = {
  owner: string;
  slug: string;
  status: string;
  kind?: string;
  latest_version?: string | null;
  evolution?: { enabled: boolean; promotion_mode: string; probe_mode: string; pending_proposals: number };
};
const STATUS_BATCH = 500;
const TREND_CAP = 25;

/** Every owned artifact with its evolution state, read from the server (not installed.json). Enrolled ones only; trend per enrolled artifact, best effort. Throws on a failed owned-list or status read. */
export async function fetchEvolutionOverview(): Promise<EvolutionOverview> {
  const owned = await listOwnSkills();
  const refs = owned
    .filter((s) => s.profiles?.username)
    .map((s) => ({ owner: s.profiles!.username, slug: s.slug, id: s.id ?? "" }));
  const byKey = new Map<string, OwnedStatusItem>();
  let plan: EvolutionOverview["plan"] = null;
  for (let i = 0; i < refs.length; i += STATUS_BATCH) {
    const res = await apiJson<{ items: OwnedStatusItem[]; plan?: EvolutionOverview["plan"] }>("/api/v1/me/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ installed: refs.slice(i, i + STATUS_BATCH).map((r) => ({ owner: r.owner, slug: r.slug })) }),
    });
    plan = res.plan ?? plan;
    for (const item of res.items) byKey.set(`${item.owner}/${item.slug}`.toLowerCase(), item);
  }

  const artifacts: EvolutionRow[] = [];
  for (const r of refs) {
    const item = byKey.get(`${r.owner}/${r.slug}`.toLowerCase());
    if (!item || item.status !== "ok" || !item.evolution?.enabled) continue;
    artifacts.push({
      artifact: `${r.owner}/${r.slug}`,
      id: r.id,
      kind: item.kind ?? null,
      enabled: true,
      promotion_mode: item.evolution.promotion_mode,
      probe_mode: item.evolution.probe_mode,
      pending_proposals: item.evolution.pending_proposals,
      latest_version: item.latest_version ?? null,
      trend: null,
    });
  }

  let trendAvailable = artifacts.length > 0;
  for (const row of artifacts.slice(0, TREND_CAP)) {
    if (!trendAvailable || !row.id) continue;
    try {
      const t = await apiJson<{ totals?: TrendTotals }>(`/api/v1/enhancements/artifacts/${encodeURIComponent(row.id)}/trend`);
      if (t.totals) row.trend = { versions: t.totals.versions, cost_microusd: t.totals.cost_microusd };
    } catch (error) {
      // 403 (session-only today) or 404 (no such endpoint): stop asking for the rest; anything else just leaves this row blank.
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) trendAvailable = false;
    }
  }

  const autoEnrollState = await apiJson<ConsentBody>("/api/v1/enhancements/consent").then(
    (c) => c.auto_enroll === true,
    () => null,
  );
  return {
    plan,
    auto_enroll: autoEnrollState,
    artifacts,
    not_enrolled: refs.length - artifacts.length,
    trend_available: trendAvailable,
  };
}

const clean = (text: unknown) => sanitizeForTerminal(text, 200);
const usd = (microusd: number) => `$${(microusd / 1_000_000).toFixed(microusd >= 10_000_000 ? 0 : 2)}`;

/** The lines `ahood evolution` and `ahood status` print under their headings. */
export function formatEvolutionRows(overview: EvolutionOverview): string[] {
  const header = ["ARTIFACT", "PROMOTION", "PROBES", "PENDING", "LATEST", "EVOLVED 13W", "COST 13W"];
  const table = overview.artifacts.map((r) => [
    clean(r.artifact),
    r.promotion_mode,
    r.probe_mode,
    String(r.pending_proposals),
    r.latest_version ?? "-",
    r.trend ? String(r.trend.versions) : "-",
    r.trend ? usd(r.trend.cost_microusd) : "-",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((t) => t[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(header), ...table.map(line)];
}

export function formatEvolutionNotes(overview: EvolutionOverview): string[] {
  const notes: string[] = [];
  const { plan } = overview;
  if (plan && !plan.evolution_available) notes.push("Self-evolution needs a Pro plan (or your free trial improvement).");
  else if (plan && !plan.consented) notes.push("Owner consent is not given yet: `ahood evolution enable <owner/slug> --give-consent`.");
  if (overview.auto_enroll !== null) notes.push(`Auto-enroll: ${overview.auto_enroll ? "on" : "off"} (\`ahood evolution auto-enroll on|off\`).`);
  if (overview.not_enrolled > 0) notes.push(`${overview.not_enrolled} owned artifact(s) are not enrolled (\`ahood evolution enable <owner/slug>\`).`);
  if (overview.artifacts.length > 0 && !overview.trend_available) {
    notes.push("Trend columns are blank: the registry's trend endpoint does not accept API tokens yet; see https://www.ahood.dev/workspace/my-evolution.");
  }
  const pending = overview.artifacts.reduce((n, r) => n + r.pending_proposals, 0);
  if (pending > 0) notes.push(`Run \`ahood review\` to approve or reject ${pending} pending proposal(s).`);
  return notes;
}

async function overviewCommand(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const extra = unrecognizedArgs(args, ["--json"], [])[0];
  if (extra !== undefined) throw new UsageError(`${extra.startsWith("--") ? "Unknown flag" : "Unknown evolution command"}: ${extra}\n${USAGE}`);
  const overview = await fetchEvolutionOverview();
  if (json) {
    console.log(JSON.stringify(overview));
    return;
  }
  if (overview.artifacts.length === 0) console.log("No artifact of yours is enrolled in self-evolution yet.");
  else for (const l of formatEvolutionRows(overview)) console.log(l);
  const notes = formatEvolutionNotes(overview);
  if (notes.length > 0) {
    console.log("");
    for (const n of notes) console.log(n);
  }
}

export async function evolution(args: string[]): Promise<void> {
  const [verb, ...rest] = args;
  if (verb === "enable") return enable(rest);
  if (verb === "disable") return disable(rest);
  if (verb === "mode") return mode(rest);
  if (verb === "auto-enroll") return autoEnroll(rest);
  if (verb !== undefined && !verb.startsWith("--")) throw new UsageError(`Unknown evolution command: ${verb}\n${LIST_USAGE}\n${USAGE}`);
  return overviewCommand(args);
}
