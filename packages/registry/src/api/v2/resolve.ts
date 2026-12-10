/**
 * Unified skill resolution API endpoint
 * POST /api/v2/skills/resolve
 *
 * Handles different input formats and returns installable skills with sourceUrl:
 * - owner → list skills from all repos by that owner
 * - owner/repo → list skills in that repo
 * - owner/repo/skill → resolve specific skill
 */
import type { Context } from "hono";
import { and, count, eq, like } from "drizzle-orm";
import { db } from "../../db/client.ts";
import { skills } from "../../db/schema.ts";
import { GitHubClient } from "../../lib/github.ts";
import { discoverSkillsInRepo } from "../../lib/skills/discover.ts";
import { skillDirOf, skillSlugOf, skillSourceUrl } from "../../lib/skills/skill-parser.ts";
import { getLogger } from "../../lib/logger.ts";

const github = new GitHubClient();

// Types
type Status = "success" | "error";
type TargetKind = "owner" | "repo" | "skill";

interface ResolveRequest {
  target: string;
  limit?: number;
  offset?: number;
}

interface ResolvedSkill {
  namespace: string;
  name: string;
  relDir: string;
  sourceUrl: string;
}

interface ResolveResponse {
  status: Status;
  query: {
    target: string;
    kind: TargetKind;
    normalized: string;
  };
  skills: ResolvedSkill[];
  page: {
    limit: number;
    offset: number;
    hasMore: boolean;
    total: number;
  };
  error?: string;
}

/**
 * Parse and normalize the target input
 * Returns { kind, owner, repo?, skill?, normalized }
 */
function parseTarget(input: string): {
  kind: TargetKind;
  owner: string;
  repo?: string;
  skill?: string;
  normalized: string;
} | null {
  if (!input || typeof input !== "string") return null;

  let cleaned = input.trim();

  // Strip GitHub URL prefixes
  cleaned = cleaned
    .replace(/^https?:\/\/(www\.)?github\.com\//, "")
    .replace(/^github\.com\//, "")
    .replace(/^git@github\.com:/, "")
    .replace(/\.git$/, "");

  // Strip leading @
  cleaned = cleaned.replace(/^@/, "");

  // A root skill's URL is the branch itself, or its SKILL.md
  // (tree/<branch>/SKILL.md is a directory named SKILL.md, so it stays on the directory path)
  const rootMatch = cleaned.match(/^([\w.-]+)\/([\w.-]+)\/(?:tree\/[^/]+|blob\/[^/]+\/SKILL\.md)\/?$/);
  if (rootMatch) {
    const [, owner, repo] = rootMatch;
    return { kind: "skill", owner: owner!, repo: repo!, skill: repo!, normalized: `${owner}/${repo}/${repo}` };
  }

  // Remove any tree/blob path segments (e.g., /tree/main/skills/foo)
  const treeMatch = cleaned.match(
    /^([\w.-]+)\/([\w.-]+)\/(?:tree|blob)\/[^/]+\/(.+)$/,
  );
  if (treeMatch) {
    const [, owner, repo, subpath] = treeMatch;
    // Try to extract skill name from path like "skills/foo" or "skills/foo/SKILL.md"
    const skillMatch = subpath?.match(
      /(?:skills?\/)?([\w.-]+)(?:\/SKILL\.md)?$/,
    );
    if (skillMatch) {
      return {
        kind: "skill",
        owner: owner!,
        repo: repo!,
        skill: skillMatch[1],
        normalized: `${owner}/${repo}/${skillMatch[1]}`,
      };
    }
  }

  const parts = cleaned.split("/").filter(Boolean);

  if (parts.length === 1) {
    return {
      kind: "owner",
      owner: parts[0]!,
      normalized: parts[0]!,
    };
  }

  if (parts.length === 2) {
    return {
      kind: "repo",
      owner: parts[0]!,
      repo: parts[1]!,
      normalized: `${parts[0]}/${parts[1]}`,
    };
  }

  if (parts.length >= 3) {
    // Take first 3 segments as owner/repo/skill
    return {
      kind: "skill",
      owner: parts[0]!,
      repo: parts[1]!,
      skill: parts[2]!,
      normalized: `${parts[0]}/${parts[1]}/${parts[2]}`,
    };
  }

  return null;
}

/**
 * Query skills from DB by owner
 */
async function querySkillsByOwner(
  owner: string,
  limit: number,
  offset: number,
): Promise<{ skills: ResolvedSkill[]; total: number }> {
  const filter = and(
    eq(skills.author, owner),
    eq(skills.deleted, false),
    eq(skills.duplicate, false),
  );
  const [results, [counted]] = await Promise.all([
    db.select().from(skills).where(filter).limit(limit).offset(offset).all(),
    // The page length isn't the total; installers page until hasMore is false
    db.select({ total: count() }).from(skills).where(filter).all(),
  ]);

  return {
    skills: results.map(mapDbSkillToResolved),
    total: counted?.total ?? results.length,
  };
}

/**
 * Query a specific skill from DB
 */
async function querySkillByNamespace(
  namespace: string,
): Promise<ResolvedSkill | null> {
  const result = await db
    .select()
    .from(skills)
    .where(
      and(
        eq(skills.namespace, namespace),
        eq(skills.deleted, false),
      ),
    )
    .get();

  return result ? mapDbSkillToResolved(result) : null;
}

/**
 * Map DB skill row to API response format
 */
function mapDbSkillToResolved(
  skill: typeof skills.$inferSelect,
): ResolvedSkill {
  const metadata = skill.metadata ? JSON.parse(skill.metadata) : {};

  return {
    namespace: skill.namespace,
    // Installers use name as their directory, so it must match what discovery returns for the same
    // skill before it's indexed, or a later install lands in a second directory
    name: skill.namespace.split("/").pop()!,
    relDir: metadata.directoryPath ?? "",
    sourceUrl: skill.sourceUrl,
  };
}

/**
 * Discover skills in a repo (no indexing, just discovery via GitHub trees API)
 * Returns skills with constructed sourceUrls for installation
 */
async function discoverSkillsInRepoWithSourceUrls(
  owner: string,
  repo: string,
): Promise<{ skills: ResolvedSkill[]; defaultBranch: string }> {
  const repoFullName = `${owner}/${repo}`;

  // Discover skills in repo using GitHub trees API
  const discovered = await discoverSkillsInRepo(github, repoFullName);

  if (discovered.skills.length === 0) {
    return { skills: [], defaultBranch: discovered.defaultBranch };
  }

  // Map discovered skills to response format
  // Each skill has: repoFullName, repoHtmlUrl, path (e.g., "skills/foo/SKILL.md")
  const resolvedSkills: ResolvedSkill[] = discovered.skills.map((ref) => {
    // Skill directory from the SKILL.md path; "" for a skill at the repository root
    const skillDir = skillDirOf(ref.path);
    const skillName = skillSlugOf(skillDir, repo);
    const sourceUrl = skillSourceUrl(ref.repoHtmlUrl, discovered.defaultBranch, skillDir);
    // Namespace format: @owner/repo/skillName
    const namespace = `@${owner}/${repo}/${skillName}`;

    return {
      namespace,
      name: skillName,
      relDir: skillDir,
      sourceUrl,
    };
  });

  return { skills: resolvedSkills, defaultBranch: discovered.defaultBranch };
}

/**
 * Main resolve endpoint handler
 */
export async function resolveSkills(c: Context) {
  const log = getLogger(c);

  try {
    const body = (await c.req.json()) as ResolveRequest;
    const { target, limit = 50, offset = 0 } = body;

    // Validate and parse target
    const parsed = parseTarget(target);
    if (!parsed) {
      return c.json(
        {
          status: "error",
          error:
            "Invalid target format. Expected: owner, owner/repo, or owner/repo/skill",
        },
        400,
      );
    }

    const { kind, owner, repo, skill, normalized } = parsed;

    // Clamp limits
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const safeOffset = Math.max(0, offset);

    log.info("Resolving skills", { target, kind, normalized });

    // Handle by target kind
    switch (kind) {
      case "owner": {
        // Owner queries are registry-only (never trigger indexing)
        const result = await querySkillsByOwner(owner, safeLimit, safeOffset);

        return c.json({
          status: "success",
          query: { target, kind, normalized },
          skills: result.skills,
          page: {
            limit: safeLimit,
            offset: safeOffset,
            hasMore: safeOffset + result.skills.length < result.total,
            total: result.total,
          },
        } as ResolveResponse);
      }

      case "repo": {
        try {
          // Discover skills via GitHub trees API (fast, no indexing)
          const { skills: discoveredSkills } =
            await discoverSkillsInRepoWithSourceUrls(
              owner,
              repo!,
            );

          // Apply pagination
          const paginatedSkills = discoveredSkills.slice(
            safeOffset,
            safeOffset + safeLimit,
          );

          return c.json({
            status: "success",
            query: { target, kind, normalized },
            skills: paginatedSkills,
            page: {
              limit: safeLimit,
              offset: safeOffset,
              hasMore:
                safeOffset + paginatedSkills.length < discoveredSkills.length,
              total: discoveredSkills.length,
            },
          } as ResolveResponse);
        } catch (error) {
          const message = error instanceof Error
            ? error.message
            : String(error);
          if (message.includes("404")) {
            return c.json(
              {
                status: "error",
                query: { target, kind, normalized },
                error: `Repository not found: ${owner}/${repo}`,
              } as Partial<ResolveResponse>,
              404,
            );
          }
          throw error;
        }
      }

      case "skill": {
        const namespace = `@${owner}/${repo}/${skill}`;

        // Try to find in DB first
        let resolvedSkill = await querySkillByNamespace(namespace);

        if (!resolvedSkill) {
          // Not in DB, discover from repo to get sourceUrl
          try {
            const { skills: discoveredSkills } =
              await discoverSkillsInRepoWithSourceUrls(
                owner,
                repo!,
              );
            // Find the specific skill by name
            resolvedSkill = discoveredSkills.find((s) => s.name === skill) ??
              null;

            return c.json({
              status: "success",
              query: { target, kind, normalized },
              skills: resolvedSkill ? [resolvedSkill] : [],
              page: {
                limit: 1,
                offset: 0,
                hasMore: false,
                total: resolvedSkill ? 1 : 0,
              },
            } as ResolveResponse);
          } catch (error) {
            const message = error instanceof Error
              ? error.message
              : String(error);
            if (message.includes("404")) {
              return c.json(
                {
                  status: "error",
                  query: { target, kind, normalized },
                  error: `Repository not found: ${owner}/${repo}`,
                } as Partial<ResolveResponse>,
                404,
              );
            }
            throw error;
          }
        }

        return c.json({
          status: "success",
          query: { target, kind, normalized },
          skills: resolvedSkill ? [resolvedSkill] : [],
          page: {
            limit: 1,
            offset: 0,
            hasMore: false,
            total: resolvedSkill ? 1 : 0,
          },
        } as ResolveResponse);
      }
    }
  } catch (error) {
    log.error("Failed to resolve skills", { error: String(error) });
    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      } as Partial<ResolveResponse>,
      500,
    );
  }
}