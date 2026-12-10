/**
 * Sitemap endpoint for SEO
 * Returns minimal data needed for sitemap generation with pagination
 */
import { queryInt } from "../lib/utils.ts";
import type { Context } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/client.ts";
import { plugins, skills } from "../db/schema.ts";
import {
  getActiveSkillsCount,
  getCached,
  getPluginsCount,
  getSitemapPluginsCacheKey,
  getSitemapSkillsCacheKey,
  SITEMAP_CACHE_TTL_MS,
} from "../lib/cache.ts";

const BASE_URL = "https://claude-plugins.dev";
const MAX_SITEMAP_LIMIT = 50000;
const DEFAULT_LIMIT = 50000;

type SitemapUrl = {
  loc: string;
  lastmod: string | undefined;
};

type SitemapResponse = {
  urls: SitemapUrl[];
  total: number;
  limit: number;
  offset: number;
};

/**
 * GET /api/sitemap/skills
 * Returns paginated skills for sitemap generation (cached for 1 day)
 * Query params:
 *   - limit: max 50000 (default 50000)
 *   - offset: default 0
 */
export async function getSkillsSitemap(c: Context) {
  const limit = queryInt(c.req.query("limit") || undefined, DEFAULT_LIMIT, 1, MAX_SITEMAP_LIMIT);
  const offset = queryInt(c.req.query("offset") || undefined, 0, 0, Number.MAX_SAFE_INTEGER);

  const result = await getCached<SitemapResponse>(
    getSitemapSkillsCacheKey(limit, offset),
    async () => {
      const total = await getActiveSkillsCount();

      const results = await db
        .select({
          namespace: skills.namespace,
          updatedAt: skills.updatedAt,
        })
        .from(skills)
        .where(
          and(
            eq(skills.deleted, false),
            eq(skills.duplicate, false),
          ),
        )
        .orderBy(desc(skills.updatedAt))
        .limit(limit)
        .offset(offset)
        .all();

      const urls = results.map((skill) => {
        const date = skill.updatedAt ? new Date(skill.updatedAt) : new Date();
        const isValidDate = !isNaN(date.getTime());

        const daysSinceUpdate = isValidDate
          ? (Date.now() - date.getTime()) / (1000 * 60 * 60 * 24)
          : Infinity;

        return {
          loc: `${BASE_URL}/skills/${skill.namespace}`,
          lastmod: date.toISOString()?.split("T")[0],
          priority: 0.8,
          changefreq: daysSinceUpdate < 7 ? "daily" : "weekly",
        };
      });

      return { urls, total, limit, offset };
    },
    SITEMAP_CACHE_TTL_MS,
  );

  return c.json(result);
}

/**
 * GET /api/sitemap/plugins
 * Returns paginated plugins for sitemap generation (cached for 1 day)
 * Query params:
 *   - limit: max 50000 (default 50000)
 *   - offset: default 0
 */
export async function getPluginsSitemap(c: Context) {
  const limit = queryInt(c.req.query("limit") || undefined, DEFAULT_LIMIT, 1, MAX_SITEMAP_LIMIT);
  const offset = queryInt(c.req.query("offset") || undefined, 0, 0, Number.MAX_SAFE_INTEGER);

  const result = await getCached<SitemapResponse>(
    getSitemapPluginsCacheKey(limit, offset),
    async () => {
      const total = await getPluginsCount();

      const results = await db
        .select({
          namespace: plugins.namespace,
          name: plugins.name,
          updatedAt: plugins.updatedAt,
        })
        .from(plugins)
        .orderBy(desc(plugins.updatedAt))
        .limit(limit)
        .offset(offset)
        .all();

      const urls = results.map((plugin) => ({
        loc: `${BASE_URL}/plugins/${plugin.namespace}/${plugin.name}`,
        lastmod: plugin.updatedAt?.split("T")[0],
      }));

      return { urls, total, limit, offset };
    },
    SITEMAP_CACHE_TTL_MS,
  );

  return c.json(result);
}