import { apiJson } from "../http.js";
import { parseOwnerSkill } from "../spec.js";
import { parseArgs } from "../flags.js";
import { usageLine } from "../help.js";
import { ensureRemoteKind, type KindScope } from "../kinds.js";
import { sanitizeDocumentForTerminal, sanitizeForTerminal } from "../terminal-safe.js";


// Matches GET /api/v1/skills/{owner}/{skill}/versions's response shape
// (app/api/v1/skills/[owner]/[skill]/versions/route.ts) -- the same
// select() list backing the MCP list_skill_versions tool. The route filters
// to status "published" and orders most-recent first server-side, so this
// command doesn't re-sort or re-filter.
//
// yanked_at/yanked_reason (ahood-cli#58) are optional/nullable: an older API
// response predating that select() addition simply omits them, which must
// degrade to "not yanked" rather than a runtime crash -- same convention as
// add.ts's VersionMeta.changelog_md.
type SkillVersion = {
  version: string;
  changelog_md: string | null;
  package_size_bytes: number;
  status: string;
  created_at: string;
  yanked_at?: string | null;
  yanked_reason?: string | null;
};

type VersionsResponse = { versions: SkillVersion[] };

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

export async function listSkillVersions(owner: string, skill: string): Promise<SkillVersion[]> {
  const { versions } = await apiJson<VersionsResponse>(
    `/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}/versions`,
  );
  return versions ?? [];
}

export async function versions(args: string[], scope?: KindScope): Promise<void> {
  const USAGE = usageLine(scope?.noun ?? "skill", "versions");
  // max: 1 -- `versions a/b c/d` used to list a/b and say nothing about c/d
  // (ahood-cli#260).
  const parsed = parseArgs(args, { usage: USAGE, booleans: ["--json"], min: 1, max: 1 });
  const jsonOutput = parsed.has("--json");
  const { owner, skill } = parseOwnerSkill(parsed.positionals[0], USAGE);

  await ensureRemoteKind(scope, owner, skill, "versions", "list the versions of");
  const list = await listSkillVersions(owner, skill);

  if (jsonOutput) {
    console.log(JSON.stringify(list));
    return;
  }

  if (list.length === 0) {
    console.log(`${owner}/${skill} has no published versions.`);
    return;
  }

  console.log(`${owner}/${skill} -- ${list.length} published version${list.length === 1 ? "" : "s"}`);
  const field = (label: string, value: string) => console.log(`  ${label.padEnd(13)}${value}`);
  for (const v of list) {
    console.log("");
    console.log(sanitizeForTerminal(v.version));
    field("published:", sanitizeForTerminal(v.created_at));
    field("size:", formatSize(v.package_size_bytes));
    field("changelog:", v.changelog_md ? sanitizeDocumentForTerminal(v.changelog_md) : "-");
    // Marked right after the version's other details, only when the API
    // actually flags it (issue #58) -- non-yanked versions print exactly as
    // before, no "status:" line at all.
    if (v.yanked_at) {
      field("status:", v.yanked_reason ? `YANKED -- ${sanitizeForTerminal(v.yanked_reason)}` : "YANKED");
    }
  }
}
