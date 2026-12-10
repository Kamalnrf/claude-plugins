/**
 * Skills API endpoints
 */
import type { Context } from "hono";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { sqlite } from "../db/client.ts";
import { db } from "../db/client.ts";
import { skills, skillStats } from "../db/schema.ts";
import { getLogger } from "../lib/logger.ts";
import { getActiveSkillsCount } from "../lib/cache.ts";
import { queryInt, sanitizeFtsQuery } from "../lib/utils.ts";
import { GitHubClient } from "../lib/github.ts";
import { discoverSkillsInRepo } from "../lib/skills/discover.ts";
import { indexSkillFiles } from "../lib/skills/index-skill-files.ts";
import { skillDirOf, skillSlugOf } from "../lib/skills/skill-parser.ts";

const github = new GitHubClient();

const ALLOWED_SORT_COLUMNS = new Set([
  "downloads",
  "stars",
]);

function getSkillNamespace(owner: string, repo: string, skillName: string) {
  return `@${owner.replace(/^@/, "")}/${repo}/${skillName}`;
}

function getSkillColumn(field: string) {
  switch (field) {
    case "downloads":
      return skills.installs;
    case "stars":
      return skills.stars;
    default:
      return null;
  }
}

function formatSqlSkillRow(row: unknown) {
  const values = row as unknown[];

  return {
    id: values[0],
    name: values[1],
    namespace: values[2],
    sourceUrl: values[3],
    description: values[4],
    version: values[5],
    dependencies: values[6],
    author: values[7],
    stars: values[8],
    installs: values[9],
    metadata: typeof values[10] === "string" && values[10]
      ? JSON.parse(values[10])
      : {},
    createdAt: values[11],
    updatedAt: values[12],
  };
}

/**
 * GET /api/skills/:owner/:repo/:skillName
 * Get skill info (read-only, no install increment)
 */
export async function getSkill(c: Context) {
  const { owner, repo, skillName } = c.req.param();

  if (!owner || !repo || !skillName) {
    return c.json({ error: "Missing owner, repo, or skill name" }, 400);
  }

  const namespace = getSkillNamespace(owner, repo, skillName);

  const skill = await db
    .select()
    .from(skills)
    .where(eq(skills.namespace, namespace))
    .get();

  if (!skill) {
    return c.json({
      error: `Skill ${namespace} not found`,
    }, 404);
  }

  const metadata = skill.metadata ? JSON.parse(skill.metadata) : {};

  return c.json({
    id: skill.id,
    name: skill.name,
    namespace: skill.namespace,
    sourceUrl: skill.sourceUrl,
    sourceType: skill.sourceType,
    description: skill.description,
    version: skill.version,
    dependencies: skill.dependencies,
    author: skill.author,
    stars: skill.stars,
    installs: skill.installs,
    verified: Boolean(skill.verified),
    metadata,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  });
}

/**
 * POST /api/skills/:owner/:repo/:skillName/install
 * Track skill installation - auto-indexes unknown skills
 */
export async function installSkill(c: Context) {
  const logger = getLogger(c);
  const { owner, repo, skillName } = c.req.param();
  logger.info("resolved values", { owner, repo, skillName });

  if (!owner || !repo || !skillName) {
    return c.json({ error: "Missing owner, repo, or skill name" }, 400);
  }
  const repoOwner = owner.replace(/^@/, "");
  const namespace = getSkillNamespace(owner, repo, skillName);

  let skill = await db
    .select()
    .from(skills)
    .where(eq(skills.namespace, namespace))
    .get();

  // If not found, try to discover and index from GitHub
  if (!skill) {
    logger.info("Skill not found, attempting to index from GitHub", {
      namespace,
    });

    try {
      const repoFullName = `${repoOwner}/${repo}`;
      const discovered = await discoverSkillsInRepo(github, repoFullName);

      // Find the specific skill in discovered results
      const targetSkillRef = discovered.skills.find(
        (s) => skillSlugOf(skillDirOf(s.path), repo) === skillName,
      );

      if (targetSkillRef) {
        // Index just this skill
        const indexResult = await indexSkillFiles([targetSkillRef], {
          github,
          log: logger,
          dryRun: false,
        });
        logger.info("Index result", {
          indexed: indexResult.indexed,
          failed: indexResult.failed,
        });

        // Re-query after indexing
        skill = await db
          .select()
          .from(skills)
          .where(eq(skills.namespace, namespace))
          .get();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Failed to auto-index skill", { error: message, namespace });
      // Continue to 404 if indexing fails
    }
  }

  if (!skill) {
    return c.json({
      error: `Skill ${namespace} not found`,
    }, 404);
  }

  try {
    await incrementInstalls(skill.id);
    return c.json({ success: true });
  } catch (error) {
    logger.error("Failed to increment installs:", { error });
    return c.json({ error: "Failed to track installation" }, 500);
  }
}

/**
 * GET /api/skills/search?q=query&limit=20&offset=0
 * Search skills - uses FTS5 for text queries, Drizzle for empty queries
 */
export function searchSkills(c: Context) {
  const query = c.req.query("q") || "";
  // Cap limit at 200 to prevent excessive row reads
  const limit = queryInt(c.req.query("limit") || undefined, 20, 1, 200);
  const offset = queryInt(c.req.query("offset") || undefined, 0, 0, Number.MAX_SAFE_INTEGER);
  const orderByParam = c.req.query("orderBy");
  const orderParam = c.req.query("order") ?? "desc";

  if (orderByParam && !ALLOWED_SORT_COLUMNS.has(orderByParam)) {
    return c.json({ error: "Invalid orderBy parameter" }, 400);
  }

  // Empty query = list active skills (no FTS needed, use Drizzle)
  if (!query.trim()) {
    return listActiveSkills(c, { limit, offset, orderByParam, orderParam });
  }

  // Text search = use FTS5 with raw SQL (Drizzle doesn't support FTS well)
  return searchSkillsWithFTS(c, {
    query,
    limit,
    offset,
    orderByParam,
    orderParam,
  });
}

/**
 * List active skills without search query
 * Uses Drizzle ORM - optimized with partial index on (deleted=0, duplicate=0)
 */
async function listActiveSkills(
  c: Context,
  { limit, offset, orderByParam, orderParam }: {
    limit: number;
    offset: number;
    orderByParam: string | undefined;
    orderParam: string;
  },
) {
  const baseCondition = and(
    eq(skills.deleted, false),
    eq(skills.duplicate, false),
  );

  // Partial select - only columns needed for API response
  const selectedColumns = {
    id: skills.id,
    name: skills.name,
    namespace: skills.namespace,
    sourceUrl: skills.sourceUrl,
    description: skills.description,
    version: skills.version,
    dependencies: skills.dependencies,
    author: skills.author,
    stars: skills.stars,
    installs: skills.installs,
    metadata: skills.metadata,
    createdAt: skills.createdAt,
    updatedAt: skills.updatedAt,
  };

  // Determine sort order
  let orderByClause;
  if (orderByParam && ALLOWED_SORT_COLUMNS.has(orderByParam)) {
    const column = getSkillColumn(orderByParam);
    const sortDirection = orderParam === "asc" ? asc : desc;
    orderByClause = column
      ? [sortDirection(column)]
      : [desc(skills.installs), desc(skills.stars)];
  } else {
    orderByClause = [desc(skills.installs), desc(skills.stars)];
  }

  const total = await getActiveSkillsCount();

  const results = await db
    .select(selectedColumns)
    .from(skills)
    .where(baseCondition)
    .orderBy(...orderByClause)
    .limit(limit)
    .offset(offset)
    .all();

  const formattedSkills = results.map((skill) => ({
    id: skill.id,
    name: skill.name,
    namespace: skill.namespace,
    sourceUrl: skill.sourceUrl,
    description: skill.description,
    version: skill.version,
    dependencies: skill.dependencies,
    author: skill.author,
    stars: skill.stars,
    installs: skill.installs,
    metadata: skill.metadata ? JSON.parse(skill.metadata) : {},
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  }));

  return c.json({
    skills: formattedSkills,
    total,
    limit,
    offset,
  });
}

/**
 * FTS5 full-text search with BM25 ranking
 * Uses raw SQL because Drizzle doesn't support FTS5 MATCH syntax
 */
async function searchSkillsWithFTS(
  c: Context,
  {
    query,
    limit,
    offset,
    orderByParam,
    orderParam,
  }: {
    query: string;
    limit: number;
    offset: number;
    orderByParam: string | undefined;
    orderParam: string;
  },
) {
  // Sanitize and prepare FTS5 query
  const ftsQuery = sanitizeFtsQuery(query);

  if (!ftsQuery) {
    // If sanitization removed everything, fall back to listing
    return listActiveSkills(c, { limit, offset, orderByParam, orderParam });
  }

  try {
    // Count total matches - FTS table only contains active skills
    const countResult = await sqlite.execute({
      sql: `SELECT COUNT(*) as count FROM skills_fts WHERE skills_fts MATCH ?`,
      args: [ftsQuery],
    });
    const total = Number(countResult.rows[0]?.[0] ?? 0);

    // Build ORDER BY clause
    let orderClause: string;
    if (orderByParam && ALLOWED_SORT_COLUMNS.has(orderByParam)) {
      const direction = orderParam === "asc" ? "ASC" : "DESC";
      const column = orderByParam === "downloads"
        ? "skills.installs"
        : "skills.stars";
      orderClause = `${column} ${direction}`;
    } else {
      // Combined score: BM25 relevance + popularity boost
      orderClause =
        `(bm25(skills_fts, 0, 10.0, 5.0, 1.0, 1.0) - (ln(skills.installs + 1) * 2.0) - (ln(skills.stars + 1) * 1.0)) ASC`;
    }

    // Execute FTS5 search with raw SQL
    const results = await sqlite.execute({
      sql: `
        SELECT
          skills.id,
          skills.name,
          skills.namespace,
          skills.source_url,
          skills.description,
          skills.version,
          skills.dependencies,
          skills.author,
          skills.stars,
          skills.installs,
          skills.metadata,
          skills.created_at,
          skills.updated_at
        FROM skills_fts
        JOIN skills ON skills.rowid = skills_fts.rowid
        WHERE skills_fts MATCH ?
        ORDER BY ${orderClause}
        LIMIT ? OFFSET ?
      `,
      args: [ftsQuery, limit, offset],
    });

    const formattedSkills = results.rows.map(formatSqlSkillRow);

    return c.json({
      skills: formattedSkills,
      total,
      limit,
      offset,
    });
  } catch (error) {
    console.warn("FTS5 search failed, falling back to LIKE search:", error);
    return searchSkillsWithLike(c, {
      query,
      limit,
      offset,
      orderByParam,
      orderParam,
    });
  }
}

function getLikeSearchTerms(query: string) {
  return query
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
}

/**
 * Fallback search for when the FTS table is unavailable or out of sync.
 */
async function searchSkillsWithLike(
  c: Context,
  {
    query,
    limit,
    offset,
    orderByParam,
    orderParam,
  }: {
    query: string;
    limit: number;
    offset: number;
    orderByParam: string | undefined;
    orderParam: string;
  },
) {
  const exactQuery = query.trim();
  const terms = getLikeSearchTerms(query);

  if (!exactQuery && terms.length === 0) {
    return listActiveSkills(c, { limit, offset, orderByParam, orderParam });
  }

  const searchableColumns = [
    "skills.name",
    "skills.description",
    "skills.namespace",
    "skills.author",
  ];
  const exactClause = searchableColumns.map((column) => `${column} LIKE ?`)
    .join(" OR ");
  const exactArgs = searchableColumns.map(() => `%${exactQuery}%`);

  const termClauses = terms.map(() =>
    `(${searchableColumns.map((column) => `${column} LIKE ?`).join(" OR ")})`
  );
  const termArgs = terms.flatMap((term) =>
    searchableColumns.map(() => `%${term}%`)
  );
  const searchClause = termClauses.length > 0
    ? `((${exactClause}) OR (${termClauses.join(" AND ")}))`
    : `(${exactClause})`;
  const args = [...exactArgs, ...termArgs];

  let orderClause: string;
  if (orderByParam && ALLOWED_SORT_COLUMNS.has(orderByParam)) {
    const direction = orderParam === "asc" ? "ASC" : "DESC";
    const column = orderByParam === "downloads"
      ? "skills.installs"
      : "skills.stars";
    orderClause = `${column} ${direction}`;
  } else {
    orderClause = "skills.installs DESC, skills.stars DESC";
  }

  const countResult = await sqlite.execute({
    sql: `
      SELECT COUNT(*)
      FROM skills
      WHERE skills.deleted = 0
        AND skills.duplicate = 0
        AND ${searchClause}
    `,
    args,
  });
  const total = Number(countResult.rows[0]?.[0] ?? 0);

  const results = await sqlite.execute({
    sql: `
      SELECT
        skills.id,
        skills.name,
        skills.namespace,
        skills.source_url,
        skills.description,
        skills.version,
        skills.dependencies,
        skills.author,
        skills.stars,
        skills.installs,
        skills.metadata,
        skills.created_at,
        skills.updated_at
      FROM skills
      WHERE skills.deleted = 0
        AND skills.duplicate = 0
        AND ${searchClause}
      ORDER BY ${orderClause}
      LIMIT ? OFFSET ?
    `,
    args: [...args, limit, offset],
  });

  const formattedSkills = results.rows.map(formatSqlSkillRow);

  return c.json({
    skills: formattedSkills,
    total,
    limit,
    offset,
  });
}

/**
 * GET /api/skills/:owner/:repo/:skillName/stats
 * Get skill statistics
 */
export async function getSkillStats(c: Context) {
  const { owner, repo, skillName } = c.req.param();
  const namespace = getSkillNamespace(owner, repo, skillName);

  const result = await db
    .select({
      skill: skills,
      stats: skillStats,
    })
    .from(skills)
    .leftJoin(skillStats, eq(skills.id, skillStats.skillId))
    .where(eq(skills.namespace, namespace))
    .get();

  if (!result || !result.skill) {
    return c.json({
      error: `Skill ${namespace} not found`,
    }, 404);
  }

  return c.json({
    installs: {
      total: result.stats?.installsTotal || 0,
      week: result.stats?.installsWeek || 0,
      month: result.stats?.installsMonth || 0,
    },
    lastInstalled: result.stats?.lastInstalledAt || null,
  });
}

/**
 * Increment install statistics for a skill
 * Uses upsert to avoid extra SELECT query
 */
async function incrementInstalls(skillId: string) {
  const now = new Date().toISOString();

  await db
    .update(skills)
    .set({ installs: sql`${skills.installs} + 1` })
    .where(eq(skills.id, skillId));

  await db
    .insert(skillStats)
    .values({
      skillId,
      installsTotal: 1,
      installsWeek: 1,
      installsMonth: 1,
      lastInstalledAt: now,
    })
    .onConflictDoUpdate({
      target: skillStats.skillId,
      set: {
        installsTotal: sql`${skillStats.installsTotal} + 1`,
        installsWeek: sql`${skillStats.installsWeek} + 1`,
        installsMonth: sql`${skillStats.installsMonth} + 1`,
        lastInstalledAt: now,
      },
    });
}
