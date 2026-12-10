/**
 * Simple blob-based cache
 */
import { kv } from "./kv.ts";
import { sqlite } from "../db/client.ts";

type CachedValue<T> = {
  value: T;
  updatedAt: number;
};

// 10 Mins
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * Get a cached value, or compute and cache it if expired/missing
 */
export async function getCached<T>(
  key: string,
  compute: () => Promise<T>,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<T> {
  const now = Date.now();

  try {
    const cached = await kv.getJSON<CachedValue<T>>(key);
    if (cached && now - cached.updatedAt < ttlMs) {
      return cached.value;
    }
  } catch {
    // Cache miss or parse error
  }

  const value = await compute();
  try {
    await kv.setJSON(key, { value, updatedAt: now } as CachedValue<T>);
  } catch {
    // A failed cache write shouldn't fail a request that already has its answer
  }
  return value;
}

/**
 * Delete response-cache rows older than the longest TTL. Every distinct sitemap page caches
 * its own row, so without this the table grows forever. Job checkpoints don't use the
 * "cache:" prefix and are never touched.
 */
export async function evictExpiredCache(): Promise<number> {
  const result = await sqlite.execute({
    sql: `DELETE FROM kv WHERE key LIKE 'cache:%' AND updated_at < datetime('now', ?)`,
    args: [`-${Math.ceil((2 * SITEMAP_CACHE_TTL_MS) / 1000)} seconds`],
  });
  return result.rowsAffected;
}

/**
 * Invalidate a cached value
 */
export async function invalidateCache(key: string): Promise<void> {
  try {
    await kv.delete(key);
  } catch {
    // Ignore if not found
  }
}

// Cache keys
export const CACHE_KEYS = {
  ACTIVE_SKILLS_COUNT: "cache:skills:count:active",
  ACTIVE_PLUGINS_COUNT: "cache:plugins:count:all",
  SITEMAP_SKILLS: "cache:sitemap:skills",
  SITEMAP_PLUGINS: "cache:sitemap:plugins",
} as const;

// 1 day TTL for sitemap data
const SITEMAP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function getSitemapSkillsCacheKey(
  limit: number,
  offset: number,
): string {
  return `${CACHE_KEYS.SITEMAP_SKILLS}:${offset}:${limit}`;
}

export function getSitemapPluginsCacheKey(
  limit: number,
  offset: number,
): string {
  return `${CACHE_KEYS.SITEMAP_PLUGINS}:${offset}:${limit}`;
}

export { SITEMAP_CACHE_TTL_MS };

/**
 * Get cached count of active skills
 * Uses FTS table which only contains active skills
 */
export async function getActiveSkillsCount(): Promise<number> {
  // This is since a sizable about new skills get indexed only once every hour
  const ONE_HOUR_MS = 60 * 60 * 1000;

  return getCached(
    CACHE_KEYS.ACTIVE_SKILLS_COUNT,
    async () => {
      const result = await sqlite.execute({
        sql: `SELECT COUNT(*) as count FROM skills_fts`,
        args: [],
      });
      return Number(result.rows[0]?.[0] ?? 0);
    },
    ONE_HOUR_MS,
  );
}

/**
 * Get cached count of all plugins
 */
export async function getPluginsCount(): Promise<number> {
  // This is since new plugins get indexed only once every hour
  const ONE_HOUR_MS = 60 * 60 * 1000;

  return getCached(
    CACHE_KEYS.ACTIVE_PLUGINS_COUNT,
    async () => {
      const result = await sqlite.execute({
        sql: `SELECT COUNT(*) as count FROM plugins`,
        args: [],
      });
      return Number(result.rows[0]?.[0] ?? 0);
    },
    ONE_HOUR_MS,
  );
}