/**
 * Plugin search endpoint
 * Search and filter plugins by query, category, etc.
 */
import type { Context } from "hono";
import { and, asc, desc, eq, SQL, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import { getPluginsCount } from "../lib/cache.ts";
import { sqlite } from "../db/client.ts";
import { queryInt, sanitizeFtsQuery } from "../lib/utils.ts";

const ALLOWED_SORT_COLUMNS = new Set([
  "downloads",
  "stars",
]);

function getPluginColumn(field: string) {
  switch (field) {
    case "downloads":
      return plugins.downloads;
    case "stars":
      return plugins.stars;
    default:
      return null;
  }
}

export function getSkillName(path: string): string {
  const prefix = "./skills/";
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * GET /api/search?q=supabase&category=database&limit=20&offset=0
 * Search plugins with optional filters
 */
export async function searchPlugins(c: Context) {
  const query = c.req.query("q") || "";
  const category = c.req.query("category");
  const hasSkills = c.req.query("hasSkills");
  const limit = queryInt(c.req.query("limit") || undefined, 20, 1, 100);
  const offset = queryInt(c.req.query("offset") || undefined, 0, 0, Number.MAX_SAFE_INTEGER);
  const orderByParam = c.req.query("orderBy");
  const orderParam = c.req.query("order") ?? "desc";

  if (orderByParam && !ALLOWED_SORT_COLUMNS.has(orderByParam)) {
    return c.json({ error: "Invalid orderBy parameter" }, 400);
  }

  const isUnfilteredQuery = !query && !category && hasSkills !== "true";
  const ftsQuery = sanitizeFtsQuery(query);

  // Use FTS for text queries
  if (ftsQuery) {
    return searchPluginsWithFTS(
      c,
      {
        query: ftsQuery,
        category,
        hasSkills,
        limit,
        offset,
        orderByParam,
        orderParam,
      },
    );
  }

  // Build where conditions for non-query filters
  const conditions: SQL[] = [];

  if (category) {
    conditions.push(eq(plugins.category, category));
  }

  if (hasSkills === "true") {
    const hasSkillsFilter =
      sql`json_type(${plugins.skills}) = 'array' AND json_array_length(${plugins.skills}) >= 1`;
    conditions.push(hasSkillsFilter);
  }

  const finalWhere = conditions.length === 0
    ? undefined
    : conditions.length === 1
    ? conditions[0]
    : and(...conditions);

  // Get total count
  let total: number;
  if (isUnfilteredQuery) {
    total = await getPluginsCount();
  } else {
    total = await (async () => {
      const countQuery = db.select({ count: sql<number>`count(*)` }).from(
        plugins,
      );
      const [{ count }] = finalWhere
        ? await countQuery.where(finalWhere).all()
        : await countQuery.all();
      return count;
    })();
  }

  // Build data query - use partial select for unfiltered queries
  const baseSelect = isUnfilteredQuery
    ? db.select({
      id: plugins.id,
      name: plugins.name,
      namespace: plugins.namespace,
      gitUrl: plugins.gitUrl,
      description: plugins.description,
      version: plugins.version,
      author: plugins.author,
      keywords: plugins.keywords,
      skills: plugins.skills,
      category: plugins.category,
      stars: plugins.stars,
      verified: plugins.verified,
      downloads: plugins.downloads,
      metadata: plugins.metadata,
      createdAt: plugins.createdAt,
      updatedAt: plugins.updatedAt,
    }).from(plugins)
    : db.select().from(plugins);

  const withWhere = finalWhere ? baseSelect.where(finalWhere) : baseSelect;

  let orderedQuery;
  if (orderByParam && ALLOWED_SORT_COLUMNS.has(orderByParam)) {
    const column = getPluginColumn(orderByParam);
    const sortDirection = orderParam === "asc" ? asc : desc;

    if (!column) {
      throw new Error(`Invalid orderBy param: ${orderByParam}`);
    }
    orderedQuery = withWhere.orderBy(sortDirection(column));
  } else {
    orderedQuery = withWhere.orderBy(
      desc(plugins.downloads),
      desc(plugins.stars),
    );
  }

  const results = await orderedQuery.limit(limit).offset(offset).all();
  const parseSkills = (skills: string) => {
    const parsedSkills = JSON.parse(skills);
    if (Array.isArray(parsedSkills) && parsedSkills.length > 0) {
      return parsedSkills?.map(getSkillName);
    }

    return parsedSkills;
  };

  // Format results
  const formattedPlugins = results.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    namespace: plugin.namespace,
    gitUrl: plugin.gitUrl,
    description: plugin.description,
    version: plugin.version,
    author: plugin.author,
    keywords: plugin.keywords ? JSON.parse(plugin.keywords) : [],
    skills: plugin.skills ? parseSkills(plugin.skills) : [],
    category: plugin.category,
    stars: plugin.stars,
    verified: Boolean(plugin.verified),
    downloads: plugin.downloads,
    metadata: plugin.metadata ? JSON.parse(plugin.metadata) : {},
    createdAt: plugin.createdAt,
    updatedAt: plugin.updatedAt,
  }));

  return c.json({
    plugins: formattedPlugins,
    total,
    limit,
    offset,
  });
}

/**
 * FTS5 full-text search for plugins
 * Falls back to LIKE-based search if FTS fails
 */
async function searchPluginsWithFTS(
  c: Context,
  {
    query: ftsQuery,
    category,
    hasSkills,
    limit,
    offset,
    orderByParam,
    orderParam,
  }: {
    query: string;
    category: string | undefined;
    hasSkills: string | undefined;
    limit: number;
    offset: number;
    orderByParam: string | undefined;
    orderParam: string;
  },
) {
  try {
    // Build additional WHERE clauses for category and hasSkills
    let additionalWhere = "";
    const args: (string | number)[] = [ftsQuery];

    if (category) {
      additionalWhere += " AND plugins.category = ?";
      args.push(category);
    }

    if (hasSkills === "true") {
      additionalWhere +=
        " AND json_type(plugins.skills) = 'array' AND json_array_length(plugins.skills) >= 1";
    }

    const total = await (async () => {
      const countSql = category || hasSkills === "true"
        ? `SELECT COUNT(*) FROM plugins_fts 
           JOIN plugins ON plugins.rowid = plugins_fts.rowid
           WHERE plugins_fts MATCH ?${additionalWhere}`
        : `SELECT COUNT(*) FROM plugins_fts WHERE plugins_fts MATCH ?`;

      const countArgs = category ?? hasSkills === "true" ? args : [ftsQuery];
      const countResult = await sqlite.execute({
        sql: countSql,
        args: countArgs,
      });
      return Number(countResult.rows[0]?.[0] ?? 0);
    })();

    // Build ORDER BY clause
    let orderClause: string;
    if (orderByParam && ALLOWED_SORT_COLUMNS.has(orderByParam)) {
      const direction = orderParam === "asc" ? "ASC" : "DESC";
      const column = orderByParam === "downloads"
        ? "plugins.downloads"
        : "plugins.stars";
      orderClause = `${column} ${direction}`;
    } else {
      // Combined score: BM25 relevance + popularity boost
      orderClause =
        `(bm25(plugins_fts, 0, 10.0, 5.0, 1.0, 1.0) - (ln(plugins.downloads + 1) * 2.0) - (ln(plugins.stars + 1) * 1.0)) ASC`;
    }

    // Execute FTS5 search
    const searchArgs = [...args, limit, offset];
    const results = await sqlite.execute({
      sql: `
        SELECT
          plugins.id,
          plugins.name,
          plugins.namespace,
          plugins.git_url,
          plugins.description,
          plugins.version,
          plugins.author,
          plugins.keywords,
          plugins.skills,
          plugins.category,
          plugins.stars,
          plugins.verified,
          plugins.downloads,
          plugins.metadata,
          plugins.created_at,
          plugins.updated_at
        FROM plugins_fts
        JOIN plugins ON plugins.rowid = plugins_fts.rowid
        WHERE plugins_fts MATCH ?${additionalWhere}
        ORDER BY ${orderClause}
        LIMIT ? OFFSET ?
      `,
      args: searchArgs,
    });

    const parseSkills = (skills: string | null) => {
      if (!skills) return [];
      const parsedSkills = JSON.parse(skills);
      if (Array.isArray(parsedSkills) && parsedSkills.length > 0) {
        return parsedSkills?.map(getSkillName);
      }
      return parsedSkills;
    };

    const formattedPlugins = results.rows.map((row: any) => ({
      id: row[0],
      name: row[1],
      namespace: row[2],
      gitUrl: row[3],
      description: row[4],
      version: row[5],
      author: row[6],
      keywords: row[7] ? JSON.parse(row[7]) : [],
      skills: parseSkills(row[8]),
      category: row[9],
      stars: row[10],
      verified: Boolean(row[11]),
      downloads: row[12],
      metadata: row[13] ? JSON.parse(row[13]) : {},
      createdAt: row[14],
      updatedAt: row[15],
    }));

    return c.json({
      plugins: formattedPlugins,
      total,
      limit,
      offset,
    });
  } catch (error) {
    // Log and fall back to LIKE-based search
    console.warn("FTS5 search failed", error);
    return c.json({
      error: "Search temporarily unavailable. Please try again.",
      details: String(error),
    }, 503);
  }
}