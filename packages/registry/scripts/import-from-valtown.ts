/**
 * One-time import of the state that lived in Val Town storage rather than Turso:
 * - blobs: skills search buckets and indexer/health-check checkpoints -> kv table
 * - account SQLite: github_tokens (token pool) -> github_tokens table
 *
 * Tokens stay encrypted, so the new deployment needs the same TOKEN_ENCRYPTION_KEY.
 * Run `bun run db:migrate` first. Requires VAL_TOWN_API_KEY plus the DB_API_* vars.
 */
import { sqlite } from "../src/db/client.ts";
import { kv } from "../src/lib/kv.ts";

const apiKey = process.env.VAL_TOWN_API_KEY;
if (!apiKey) throw new Error("VAL_TOWN_API_KEY is required");

const headers = { Authorization: `Bearer ${apiKey}` };
const BLOB_KEYS = [
  "skills-search-buckets",
  "skills-indexer:last-run-state",
  "skill-health:last-run-state",
];

for (const key of BLOB_KEYS) {
  const res = await fetch(`https://api.val.town/v1/blob/${encodeURIComponent(key)}`, { headers });
  if (res.status === 404) {
    console.warn(`blob ${key}: not found, skipped`);
    continue;
  }
  if (!res.ok) throw new Error(`blob ${key}: ${res.status} ${await res.text()}`);
  await kv.setJSON(key, await res.json());
  console.log(`blob ${key}: imported`);
}

const res = await fetch("https://api.val.town/v1/sqlite/execute", {
  method: "POST",
  headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify({
    statement: `SELECT github_user_id, github_username, avatar_url, encrypted_token,
                       rate_limit_remaining, rate_limit_reset_at, last_used_at,
                       is_healthy, created_at, updated_at
                FROM github_tokens`,
  }),
});
if (!res.ok) throw new Error(`github_tokens: ${res.status} ${await res.text()}`);
const { rows } = (await res.json()) as { rows: unknown[][] };

await sqlite.batch(
  rows.map((row) => ({
    sql: `INSERT INTO github_tokens (
            github_user_id, github_username, avatar_url, encrypted_token,
            rate_limit_remaining, rate_limit_reset_at, last_used_at,
            is_healthy, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(github_user_id) DO NOTHING`,
    args: row as (string | number | null)[],
  })),
  "write",
);
console.log(`github_tokens: imported ${rows.length} row(s)`);
