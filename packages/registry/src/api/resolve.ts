/**
 * Plugin resolution endpoint
 * Resolves @namespace/name to git URL
 */
import type { Context } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { plugins, pluginStats } from "../db/schema.ts";
import { getLogger } from "../lib/logger.ts";

/**
 * GET /api/resolve/:owner/:marketplace/:plugin
 * Resolves plugin identifier to git URL and metadata
 *
 * Examples:
 *   /api/resolve/davila7/claude-code-templates/supabase-toolkit
 *   /api/resolve/anthropics/claude-code-plugins/agent-sdk-dev
 */
export async function resolvePlugin(c: Context) {
  const logger = getLogger(c);
  const { owner, marketplace, plugin: pluginName } = c.req.param();
  logger.info("Resolved Fields", { owner, marketplace, pluginName });

  if (!owner || !marketplace || !pluginName) {
    return c.json({ error: "Missing owner, marketplace, or plugin name" }, 400);
  }

  const ownerName = owner.startsWith("@") ? owner : `@${owner}`;

  const namespace = `${ownerName}/${marketplace}`;
  logger.info("Namespace:", { namespace });

  // Query database
  const plugin = await db
    .select()
    .from(plugins)
    .where(and(eq(plugins.namespace, namespace), eq(plugins.name, pluginName)))
    .get();

  if (!plugin) {
    return c.json({
      error: `Plugin ${owner}/${marketplace}/${pluginName} not found`,
    }, 404);
  }

  // Increment download count
  try {
    await incrementDownloads(plugin.id);
  } catch (error) {
    logger.error("Failed to increment downloads:", { error });
    // Don't fail the request if stats update fails
  }

  // Parse JSON fields
  const keywords = plugin.keywords ? JSON.parse(plugin.keywords) : [];
  const metadata = plugin.metadata ? JSON.parse(plugin.metadata) : {};

  return c.json({
    name: plugin.name,
    namespace: plugin.namespace,
    gitUrl: plugin.gitUrl,
    description: plugin.description,
    version: plugin.version,
    author: plugin.author,
    keywords,
    category: plugin.category,
    stars: plugin.stars,
    verified: Boolean(plugin.verified),
    downloads: plugin.downloads,
    metadata,
  });
}

/**
 * Increment download statistics for a plugin
 * Uses upsert to avoid extra SELECT query (saves 1 row read per download)
 */
async function incrementDownloads(pluginId: string) {
  const now = new Date().toISOString();

  // Update total downloads in plugins table
  await db
    .update(plugins)
    .set({ downloads: sql`${plugins.downloads} + 1` })
    .where(eq(plugins.id, pluginId));

  // Upsert stats
  await db
    .insert(pluginStats)
    .values({
      pluginId,
      downloadsTotal: 1,
      downloadsWeek: 1,
      downloadsMonth: 1,
      lastDownloadedAt: now,
    })
    .onConflictDoUpdate({
      target: pluginStats.pluginId,
      set: {
        downloadsTotal: sql`${pluginStats.downloadsTotal} + 1`,
        downloadsWeek: sql`${pluginStats.downloadsWeek} + 1`,
        downloadsMonth: sql`${pluginStats.downloadsMonth} + 1`,
        lastDownloadedAt: now,
      },
    });
}
