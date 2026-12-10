/**
 * Drizzle ORM Schema for Claude Plugins API
 */
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Plugins table - stores all registered plugins
 */
export const plugins = sqliteTable("plugins", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  namespace: text("namespace").notNull(),
  gitUrl: text("git_url").notNull(),

  // Search fields
  description: text("description"),
  keywords: text("keywords"), // JSON stringified array
  category: text("category"),
  skills: text("skills"), // JSON stringified array

  // Display metadata
  version: text("version").notNull().default("1.0.0"),
  author: text("author").notNull(), // Simple string, no complex object

  // All other marketplace data as single JSON blob
  metadata: text("metadata"), // JSON: { homepage, license, commands, agents, mcpServers, etc. }

  // GitHub signals
  stars: integer("stars").notNull().default(0),

  // Plugin status
  verified: integer("verified", { mode: "boolean" }).notNull().default(false),
  downloads: integer("downloads").notNull().default(0),

  // Timestamps
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

/**
 * Plugin stats table - tracks download statistics
 */
export const pluginStats = sqliteTable("plugin_stats", {
  pluginId: text("plugin_id")
    .primaryKey()
    .references(() => plugins.id),
  downloadsTotal: integer("downloads_total").notNull().default(0),
  downloadsWeek: integer("downloads_week").notNull().default(0),
  downloadsMonth: integer("downloads_month").notNull().default(0),
  lastDownloadedAt: text("last_downloaded_at"),
});

/**
 * Search Buckets tabs - stores all search buckets
 */
export const searchBuckets = sqliteTable("search_buckets", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  buckets: text("buckets").notNull(), // JSON stringified array

  // Timestamps
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});

/**
 * Skills table - stores all registered Claude Code Skills
 */
export const skills = sqliteTable("skills", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  namespace: text("namespace").notNull(), // @owner/repo/skillName
  sourceUrl: text("source_url").notNull(), // GitHub tree URL
  sourceType: text("source_type").notNull().default("github"), // "github" | "r2"

  // From SKILL.md YAML frontmatter
  description: text("description").notNull(), // Max 200 chars
  version: text("version"),
  dependencies: text("dependencies"),

  // Metadata
  author: text("author").notNull(),
  stars: integer("stars").notNull().default(0),
  installs: integer("installs").notNull().default(0),
  verified: integer("verified", { mode: "boolean" }).notNull().default(false),
  deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  duplicate: integer("duplicate", { mode: "boolean" }).notNull().default(false),

  // JSON blob for extra data
  metadata: text("metadata"), // {repoOwner, repoName, directoryPath, rawFileUrl, license, ...}

  // Timestamps
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  firstCommitAt: text("first_commit_at"), // When SKILL.md was first committed (for deduplication)
  contentHash: text("content_hash"), // SHA-256 hash of SKILL.md content (for duplicate detection)
  lastCheckedAt: text("last_checked_at"), // Last time health check ran on this skill
});

/**
 * Skill stats table - tracks install statistics
 */
export const skillStats = sqliteTable("skill_stats", {
  skillId: text("skill_id")
    .primaryKey()
    .references(() => skills.id),
  installsTotal: integer("installs_total").notNull().default(0),
  installsWeek: integer("installs_week").notNull().default(0),
  installsMonth: integer("installs_month").notNull().default(0),
  lastInstalledAt: text("last_installed_at"),
});

export const skillsFts = sqliteTable("skills_fts", {
  skillId: text("skill_id"),
  name: text("name"),
  description: text("description"),
  namespace: text("namespace"),
  author: text("author"),
});

export const pluginsFts = sqliteTable("plugins_fts", {
  pluginId: text("plugin_id"),
  name: text("name"),
  description: text("description"),
  keywords: text("keywords"),
  namespace: text("namespace"),
  skills: text("skills"),
});

// Type exports for TypeScript
export type Plugin = typeof plugins.$inferSelect;
export type NewPlugin = typeof plugins.$inferInsert;

export type PluginStats = typeof pluginStats.$inferSelect;
export type NewPluginStats = typeof pluginStats.$inferInsert;

export type Skill = typeof skills.$inferSelect;
export type NewSkill = typeof skills.$inferInsert;

export type SkillStats = typeof skillStats.$inferSelect;
export type NewSkillStats = typeof skillStats.$inferInsert;

export type SkillsFts = typeof skillsFts.$inferSelect;
export type PluginsFts = typeof pluginsFts.$inferSelect;