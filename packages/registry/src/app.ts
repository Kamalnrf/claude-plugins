import { Hono } from "hono";
import { cors } from "hono/cors";
import { getPluginStats } from "./api/plugins.ts";
import { resolvePlugin } from "./api/resolve.ts";
import { searchPlugins } from "./api/search.ts";
import { getSkill, getSkillStats, installSkill, searchSkills } from "./api/skills.ts";
import { getPluginsSitemap, getSkillsSitemap } from "./api/sitemap.ts";
import { indexRepoSkills } from "./api/index-repo-skills.ts";
import { resolveSkills } from "./api/v2/resolve.ts";
import { zip } from "./api/zip.ts";
import { tokenPool } from "./api/token-pool.ts";
import { getLogger, loggerMiddleware, type LoggerEnv } from "./lib/logger.ts";

export const app = new Hono<LoggerEnv>();

app.use("*", cors());
app.use("*", loggerMiddleware("claude-plugins-registry"));

// Registry data changes at most hourly, so let browsers and CDNs reuse GETs briefly.
// Plugin resolution counts a download on every call, so a cached response would lose it.
app.get("/api/*", async (c, next) => {
  await next();
  if (!c.res.ok) return;
  const countsDownload = c.req.path.startsWith("/api/resolve/");
  c.header("Cache-Control", countsDownload ? "no-store" : "public, max-age=300");
});

app.onError((err, c) => {
  getLogger(c).error("API Error", { error: err.message, stack: err.stack });
  return c.json({ error: "Internal server error", message: err.message }, 500);
});

app.get("/", (c) =>
  c.json({
    name: "Claude Plugins Registry API",
    version: "2.0.0",
    status: "healthy",
    endpoints: {
      plugins: {
        resolve: "GET /api/resolve/:owner/:marketplace/:plugin",
        search: "GET /api/search?q=query&category=cat&limit=20&offset=0",
        stats: "GET /api/plugins/:owner/:marketplace/:plugin/stats",
      },
      skills: {
        get: "GET /api/skills/:owner/:repo/:skillName",
        search: "GET /api/skills/search?q=query&limit=20&offset=0",
        stats: "GET /api/skills/:owner/:repo/:skillName/stats",
        install: "POST /api/skills/:owner/:repo/:skillName/install",
        indexRepo:
          "POST /api/skills/index { repo: 'owner/repo', dryRun?: boolean, maxFiles?: number }",
      },
      v2: {
        resolve: "POST /api/v2/skills/resolve { target: string, limit?: number, offset?: number }",
      },
      sitemap: {
        skills: "GET /api/sitemap/skills",
        plugins: "GET /api/sitemap/plugins",
      },
      zip: "GET /zip?source=<github-url>",
      tokenPool: "GET /token-pool",
    },
  }),
);

// Plugin API
app.get("/api/resolve/:owner/:marketplace/:plugin", resolvePlugin);
app.get("/api/search", searchPlugins);
app.get("/api/plugins/:owner/:marketplace/:plugin/stats", getPluginStats);

// Skills API (search must be registered before the :owner/:repo/:skillName route)
app.get("/api/skills/search", searchSkills);
app.get("/api/skills/:owner/:repo/:skillName", getSkill);
app.post("/api/skills/:owner/:repo/:skillName/install", installSkill);
app.get("/api/skills/:owner/:repo/:skillName/stats", getSkillStats);
app.post("/api/skills/index", indexRepoSkills);

// V2 API
app.post("/api/v2/skills/resolve", resolveSkills);

// Sitemaps
app.get("/api/sitemap/skills", getSkillsSitemap);
app.get("/api/sitemap/plugins", getPluginsSitemap);

// GitHub ZIP API and token pool, formerly separate vals
app.route("/", zip);
app.route("/token-pool", tokenPool);

app.notFound((c) => c.json({ error: "Not found" }, 404));
