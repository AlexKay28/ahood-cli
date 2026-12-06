import { spawn } from "node:child_process";
import { apiJson } from "../http.js";
import { getApiUrl } from "../config.js";
import { parseOwnerSkill } from "../spec.js";
import { UsageError } from "../usage-error.js";
import { unrecognizedArgs } from "../flags.js";
import { assertKind, ensureRemoteKind, type KindScope } from "../kinds.js";
import { usageLine } from "../help.js";
import { sanitizeForTerminal } from "../terminal-safe.js";


// Matches GET /api/v1/skills/{owner}/{skill}'s actual response shape
// (app/api/v1/skills/[owner]/[skill]/route.ts): visibility is always
// present (resolveSkillByOwnerSlug's base column set), the rest is the
// route's explicit selectColumns list plus the owner/is_starred fields it
// adds after the query.
export type SkillStats = {
  views: number;
  reads: number;
  downloads: number;
  stars: number;
  upvotes: number;
  downvotes: number;
};

type SkillDetail = {
  slug: string;
  name: string;
  tagline: string | null;
  license: string | null;
  visibility: string;
  tags: string[];
  homepage: string | null;
  repository: string | null;
  downloads_count: number;
  stars_count: number;
  created_at: string;
  updated_at: string;
  owner: string;
  kind?: string;
  is_starred: boolean | null;
  // ahood#1640: both optional -- an older registry sends neither.
  stats?: SkillStats;
  my_vote?: 1 | -1 | null;
  skill_versions: {
    version: string;
    checksum_sha256: string;
    yanked_at?: string | null;
    yanked_reason?: string | null;
  } | null;
};

// Spawned with argv as an array (not a shell string), so a crafted owner/skill
// can never inject shell syntax -- and both segments are already restricted
// to a safe charset by parseOwnerSkill before this ever runs.
//
// spawn() reports a missing opener (ENOENT on a headless host) asynchronously
// via the child's 'error' event, never by throwing, so a try/catch alone
// leaves it unhandled and crashes the process (ahood-cli#252). The URL is
// printed regardless, since an opener can exist yet do nothing (no display).
function openBrowser(url: string): void {
  console.log(`Open this URL in your browser: ${url}`);
  const [cmd, cmdArgs]: [string, string[]] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, cmdArgs, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL was already printed above.
  }
}

// ahood#1640: tells the registry this GET is an inspection, so it counts as a
// view. Without the header a GET records nothing.
export async function viewSkill(owner: string, skill: string): Promise<SkillDetail> {
  return apiJson<SkillDetail>(`/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}`, {
    headers: { "X-Ahood-Usage": "view" },
  });
}

export function formatStats(stats: SkillStats): string {
  return `views ${stats.views} · reads ${stats.reads} · installs ${stats.downloads} · stars ${stats.stars} · ▲${stats.upvotes} ▼${stats.downvotes}`;
}

export async function view(args: string[], scope?: KindScope): Promise<void> {
  const USAGE = usageLine(scope?.noun ?? "skill", "view");
  const jsonOutput = args.includes("--json");
  const web = args.includes("--web");
  const leftovers = unrecognizedArgs(args, ["--json", "--web"], []);
  const unknownFlag = leftovers.find((a) => a.startsWith("-"));
  if (unknownFlag) throw new UsageError(`Unknown argument: ${unknownFlag}\n${USAGE}`);
  if (leftovers.length > 1) throw new UsageError(`Unexpected extra argument: ${leftovers[1]}\n${USAGE}`);
  const spec = leftovers[0];
  if (!spec) throw new UsageError(USAGE);
  const { owner, skill } = parseOwnerSkill(spec, USAGE);

  const url = `${getApiUrl()}/${owner}/${skill}`;
  if (web) {
    await ensureRemoteKind(scope, owner, skill, "view", "open");
    if (jsonOutput) console.log(JSON.stringify({ url }));
    else openBrowser(url);
    return;
  }

  const detail = await viewSkill(owner, skill);
  assertKind(scope, `${owner}/${skill}`, detail.kind, "view", "show");

  if (jsonOutput) {
    console.log(JSON.stringify(detail));
    return;
  }

  const field = (label: string, value: string) => console.log(`  ${label.padEnd(13)}${value}`);
  console.log(`${sanitizeForTerminal(detail.owner)}/${sanitizeForTerminal(detail.slug)}`);
  // Mirrors the wording/tone of `ahood skill add`'s yanked warning (src/commands/add.ts)
  // and the website's skill detail page banner -- this is the one CLI surface
  // whose entire job is "let me check this out before deciding to install it",
  // so it must not be the one place that stays silent about a yanked version.
  if (detail.skill_versions?.yanked_at) {
    console.warn(
      `WARNING: ${sanitizeForTerminal(detail.owner)}/${sanitizeForTerminal(detail.slug)}@${sanitizeForTerminal(detail.skill_versions.version)} has been yanked${detail.skill_versions.yanked_reason ? `: ${sanitizeForTerminal(detail.skill_versions.yanked_reason)}` : "."}`,
    );
  }
  field("name:", sanitizeForTerminal(detail.name));
  if (detail.tagline) field("tagline:", sanitizeForTerminal(detail.tagline));
  field("tags:", detail.tags.length > 0 ? detail.tags.map((t) => sanitizeForTerminal(t)).join(", ") : "-");
  field("license:", sanitizeForTerminal(detail.license ?? "-"));
  field("visibility:", detail.visibility);
  field("homepage:", sanitizeForTerminal(detail.homepage ?? "-"));
  field("repository:", sanitizeForTerminal(detail.repository ?? "-"));
  field("version:", detail.skill_versions ? sanitizeForTerminal(detail.skill_versions.version) : "no published version");
  field("downloads:", String(detail.downloads_count));
  field("stars:", String(detail.stars_count));
  field("created:", sanitizeForTerminal(detail.created_at));
  field("updated:", sanitizeForTerminal(detail.updated_at));
  if (detail.is_starred !== null) field("starred:", detail.is_starred ? "yes" : "no");
  if (detail.stats) field("usage:", formatStats(detail.stats));
  if (detail.my_vote === 1 || detail.my_vote === -1) field("your vote:", detail.my_vote === 1 ? "up" : "down");
  console.log(url);
}
