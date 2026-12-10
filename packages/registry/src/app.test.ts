import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fresh database built by the migration, exercised through the public routes
process.env.DB_API_URL = `file:${join(mkdtempSync(join(tmpdir(), "registry-")), "test.db")}`;

let app: typeof import("./app.ts").app;

beforeAll(async () => {
  await import("./db/migrate.ts");
  const { sqlite } = await import("./db/client.ts");
  await sqlite.execute(`
    INSERT INTO skills (id, name, namespace, source_url, description, author, stars, installs) VALUES
      ('a', 'pdf', '@anthropics/skills/pdf', 'https://github.com/anthropics/skills/tree/main/pdf', 'Fill PDF forms', 'anthropics', 90, 5),
      ('b', 'pdf', '@copycat/skills/pdf', 'https://github.com/copycat/skills/tree/main/pdf', 'Fill PDF forms', 'copycat', 1, 0),
      ('c', 'frontend-design', '@anthropics/claude-code/frontend-design', 'https://github.com/anthropics/claude-code/tree/main/frontend-design', 'Distinctive interfaces', 'anthropics', 100, 9)
  `);
  // Marking a skill as a duplicate after insert must remove it from search (skills_au trigger)
  await sqlite.execute(`UPDATE skills SET duplicate = 1 WHERE id = 'b'`);
  ({ app } = await import("./app.ts"));
});

test("full-text search returns matching originals and skips duplicates", async () => {
  const res = await app.request("/api/skills/search?q=pdf");
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.skills.map((s: { namespace: string }) => s.namespace)).toEqual(["@anthropics/skills/pdf"]);
  expect(body.total).toBe(1);
});

test("install increments the count read back by the skill route", async () => {
  const install = await app.request("/api/skills/anthropics/claude-code/frontend-design/install", {
    method: "POST",
  });
  expect(install.status).toBe(200);

  const skill = await (await app.request("/api/skills/anthropics/claude-code/frontend-design")).json();
  expect(skill.installs).toBe(10);

  const stats = await (await app.request("/api/skills/anthropics/claude-code/frontend-design/stats")).json();
  expect(stats.installs.total).toBe(1);
});

test("plugin resolution is never cached, so every install counts a download", async () => {
  const { sqlite } = await import("./db/client.ts");
  await sqlite.execute(`INSERT INTO plugins (id, name, namespace, git_url, author)
    VALUES ('p', 'toolkit', '@acme/market', 'https://github.com/acme/market.git', 'acme')`);
  const res = await app.request("/api/resolve/acme/market/toolkit");
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  // Other reads stay cacheable
  const search = await app.request("/api/skills/search?q=pdf");
  expect(search.headers.get("Cache-Control")).toBe("public, max-age=300");
});

test("copies indexed together keep only the oldest as the original", async () => {
  const { findDuplicates } = await import("./lib/skills/find-duplicates.ts");
  const dupes = await findDuplicates([
    { namespace: "@new/b/x", contentHash: "fresh", firstCommitAt: new Date("2024-01-01") },
    { namespace: "@new/a/x", contentHash: "fresh", firstCommitAt: new Date("2023-01-01") },
    { namespace: "@new/c/x", contentHash: "fresh", firstCommitAt: new Date("2025-01-01") },
  ]);
  expect([...dupes].sort()).toEqual(["@new/b/x", "@new/c/x"]);
});
