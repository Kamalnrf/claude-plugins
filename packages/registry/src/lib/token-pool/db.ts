/**
 * SQLite database operations for token storage.
 */

import { sqlite } from "../../db/client.ts";
import { encrypt, decrypt } from "./crypto.ts";

export interface TokenRecord {
  id: number;
  github_user_id: string;
  github_username: string | null;
  rate_limit_remaining: number;
  rate_limit_reset_at: number | null;
  last_used_at: number | null;
  is_healthy: number;
  created_at: number;
}

export interface TokenWithSecret extends TokenRecord {
  token: string;
}

export interface PoolStats {
  total: number;
  healthy: number;
  exhausted: number;
  totalRemainingCalls: number;
}

export interface Contributor {
  username: string;
  avatar_url: string | null;
  created_at: number;
}

/**
 * Initialize database schema
 */
export async function initSchema(): Promise<void> {
  await sqlite.execute(`
    CREATE TABLE IF NOT EXISTS github_tokens (
      id INTEGER PRIMARY KEY,
      github_user_id TEXT UNIQUE NOT NULL,
      github_username TEXT,
      avatar_url TEXT,
      encrypted_token TEXT NOT NULL,
      rate_limit_remaining INTEGER DEFAULT 5000,
      rate_limit_reset_at INTEGER,
      last_used_at INTEGER,
      is_healthy INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  // Add avatar_url column if it doesn't exist (for existing tables)
  try {
    await sqlite.execute(`ALTER TABLE github_tokens ADD COLUMN avatar_url TEXT`);
  } catch {
    // Column already exists, ignore
  }

  await sqlite.execute(`
    CREATE INDEX IF NOT EXISTS idx_tokens_healthy_lru 
    ON github_tokens(is_healthy, last_used_at)
  `);
}

/**
 * Insert or update a token for a GitHub user
 */
export async function upsertToken(
  githubUserId: string,
  githubUsername: string,
  avatarUrl: string,
  accessToken: string
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const encryptedToken = await encrypt(accessToken);

  await sqlite.execute({
    sql: `INSERT INTO github_tokens (
            github_user_id, github_username, avatar_url, encrypted_token, 
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(github_user_id) DO UPDATE SET
            github_username = excluded.github_username,
            avatar_url = excluded.avatar_url,
            encrypted_token = excluded.encrypted_token,
            is_healthy = 1,
            rate_limit_remaining = 5000,
            updated_at = excluded.updated_at`,
    args: [githubUserId, githubUsername, avatarUrl, encryptedToken, now, now],
  });
}

/**
 * Remove a token by GitHub user ID
 */
export async function removeToken(githubUserId: string): Promise<boolean> {
  const result = await sqlite.execute({
    sql: `DELETE FROM github_tokens WHERE github_user_id = ?`,
    args: [githubUserId],
  });
  return (result.rowsAffected ?? 0) > 0;
}

/**
 * Get pool statistics
 */
export async function getPoolStats(): Promise<PoolStats> {
  const result = await sqlite.execute(`
    SELECT 
      COUNT(*) as total,
      SUM(CASE WHEN is_healthy = 1 THEN 1 ELSE 0 END) as healthy,
      SUM(CASE WHEN is_healthy = 0 THEN 1 ELSE 0 END) as exhausted,
      SUM(rate_limit_remaining) as total_remaining
    FROM github_tokens
  `);

  const row = result.rows[0];
  return {
    total: (row[0] as number) || 0,
    healthy: (row[1] as number) || 0,
    exhausted: (row[2] as number) || 0,
    totalRemainingCalls: (row[3] as number) || 0,
  };
}

/**
 * Get all contributors (for display, no tokens)
 */
export async function getContributors(): Promise<Contributor[]> {
  const result = await sqlite.execute(`
    SELECT github_username, avatar_url, created_at 
    FROM github_tokens 
    ORDER BY created_at DESC
  `);

  return result.rows.map((row) => ({
    username: row[0] as string,
    avatar_url: row[1] as string | null,
    created_at: row[2] as number,
  }));
}
