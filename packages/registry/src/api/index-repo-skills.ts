/**
 * API endpoint to index skills from a specific GitHub repository
 * POST /api/skills/index
 */
import type { Context } from "hono";
import { GitHubClient } from "../lib/github.ts";
import { indexSkillFiles } from "../lib/skills/index-skill-files.ts";
import { discoverSkillsInRepo, DiscoverSkillsResult } from "../lib/skills/discover.ts";
import { getLogger } from "../lib/logger.ts";

const github = new GitHubClient();

/**
 * Normalize repo input to "owner/repo" format
 * Accepts: "owner/repo", "https://github.com/owner/repo", "github.com/owner/repo"
 */
function normalizeRepoInput(input: unknown): string | null {
  if (!input || typeof input !== "string") return null;

  // Already in owner/repo format
  if (/^[\w.-]+\/[\w.-]+$/.test(input)) {
    return input;
  }

  // URL format
  const urlMatch = input.match(
    /(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)/,
  );
  if (urlMatch) {
    return `${urlMatch[1]}/${urlMatch[2]}`;
  }

  return null;
}

const MAX_FILES_LIMIT = 200;

export async function indexRepoSkills(c: Context) {
  const startTime = Date.now();
  const log = getLogger(c);

  try {
    // Malformed JSON or a non-object body is a client error, not a 500
    const body: Record<string, unknown> | null = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ ok: false, error: "Expected a JSON object body" }, 400);
    }
    const { repo } = body;
    const dryRun = Boolean(body.dryRun);
    // Public route: each file starts its own GitHub fetches, so keep the count positive and bounded
    const maxFiles = Math.min(Math.max(Math.trunc(Number(body.maxFiles ?? 200)) || 200, 1), MAX_FILES_LIMIT);

    // Validate input
    const repoFullName = normalizeRepoInput(repo);
    if (!repoFullName) {
      return c.json(
        {
          ok: false,
          error: "Invalid repo format. Expected 'owner/repo' or GitHub URL.",
        },
        400,
      );
    }

    log.info(`Indexing skills from repo: ${repoFullName}`);

    // Discover all SKILL.md files in the repo
    let discovered: DiscoverSkillsResult;
    try {
      discovered = await discoverSkillsInRepo(github, repoFullName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("404")) {
        return c.json(
          { ok: false, error: `Repository not found: ${repoFullName}` },
          404,
        );
      }
      throw error;
    }

    if (discovered.skills.length === 0) {
      return c.json({
        ok: true,
        repo: repoFullName,
        defaultBranch: discovered.defaultBranch,
        pathsFound: 0,
        result: {
          found: 0,
          indexed: 0,
          unchanged: 0,
          invalid: 0,
          failed: 0,
          skipped: 0,
          duplicatesMarked: 0,
          skills: [],
        },
        durationMs: Date.now() - startTime,
      });
    }

    // Apply maxFiles limit
    const refs = discovered.skills.slice(0, maxFiles);
    if (discovered.skills.length > maxFiles) {
      log.warn(
        `Found ${discovered.skills.length} SKILL.md files, limiting to ${maxFiles}`,
      );
    }

    // Index the skills
    const result = await indexSkillFiles(refs, { github, log, dryRun });

    return c.json({
      ok: true,
      repo: repoFullName,
      defaultBranch: discovered.defaultBranch,
      pathsFound: discovered.skills.length,
      truncated: discovered.truncated,
      limitApplied: discovered.skills.length > maxFiles ? maxFiles : undefined,
      result,
      dryRun,
      durationMs: Date.now() - startTime,
    });
  } catch (error) {
    log.error("Failed to index repo skills", { error: String(error) });
    return c.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : "Unknown error",
      },
      500,
    );
  }
};
