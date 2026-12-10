/**
 * Plugin stats endpoint
 */
import type { Context } from "hono";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client.ts";
import { plugins, pluginStats } from "../db/schema.ts";

/**
 * GET /api/plugins/:owner/:marketplace/:plugin/stats
 * Get plugin download statistics
 */
export async function getPluginStats(c: Context) {
  const { owner, marketplace, plugin: pluginName } = c.req.param();
  const namespace = `${owner}/${marketplace}`;

  const result = await db
    .select({
      plugin: plugins,
      stats: pluginStats,
    })
    .from(plugins)
    .leftJoin(pluginStats, eq(plugins.id, pluginStats.pluginId))
    .where(and(eq(plugins.namespace, namespace), eq(plugins.name, pluginName)))
    .get();

  if (!result || !result.plugin) {
    return c.json({
      error: `Plugin ${owner}/${marketplace}/${pluginName} not found`,
    }, 404);
  }

  return c.json({
    downloads: {
      total: result.stats?.downloadsTotal || 0,
      week: result.stats?.downloadsWeek || 0,
      month: result.stats?.downloadsMonth || 0,
    },
    lastDownloaded: result.stats?.lastDownloadedAt || null,
  });
}