/**
 * Token Pool API - For consumer vals to get tokens and report usage.
 *
 * Usage:
 *   import { getToken, syncTokenHealth } from "./pool.ts";
 *
 *   const t = await getToken();
 *   if (t) {
 *     const res = await fetch("https://api.github.com/...", {
 *       headers: { Authorization: `Bearer ${t.token}` }
 *     });
 *     await syncTokenHealth(t.id, res); // updates rate limits or removes revoked tokens
 *   }
 */

import { sqlite } from "../../db/client.ts";
import { decrypt } from "./crypto.ts";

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

export interface RateLimitInfo {
  remaining: number;
  resetAt: number;
}

/**
 * Get a healthy token using LRU strategy.
 * Returns decrypted token ready for use.
 */
export async function getToken(): Promise<TokenWithSecret | null> {
  const now = Math.floor(Date.now() / 1000);

  // Reset tokens whose rate limit window has passed (or never had one set)
  await sqlite.execute({
    sql: `UPDATE github_tokens 
          SET is_healthy = 1, rate_limit_remaining = 5000 
          WHERE is_healthy = 0 
            AND (rate_limit_reset_at IS NULL OR rate_limit_reset_at < ?)`,
    args: [now],
  });

  // Get least recently used healthy token
  const result = await sqlite.execute({
    sql: `SELECT id, github_user_id, github_username, encrypted_token,
                 rate_limit_remaining, rate_limit_reset_at, last_used_at, 
                 is_healthy, created_at
          FROM github_tokens 
          WHERE is_healthy = 1 AND rate_limit_remaining > 0
          ORDER BY last_used_at ASC NULLS FIRST
          LIMIT 1`,
    args: [],
  });

  if (result.rows.length === 0) {
    return null;
  }

  const row = result.rows[0];
  const record: TokenRecord = {
    id: row[0] as number,
    github_user_id: row[1] as string,
    github_username: row[2] as string | null,
    rate_limit_remaining: row[4] as number,
    rate_limit_reset_at: row[5] as number | null,
    last_used_at: row[6] as number | null,
    is_healthy: row[7] as number,
    created_at: row[8] as number,
  };

  // Mark as used
  await sqlite.execute({
    sql: `UPDATE github_tokens SET last_used_at = ? WHERE id = ?`,
    args: [now, record.id],
  });

  // Decrypt token
  const encryptedToken = row[3] as string;
  const token = await decrypt(encryptedToken);

  if (!token) {
    // Token decryption failed, mark as unhealthy
    await sqlite.execute({
      sql: `UPDATE github_tokens SET is_healthy = 0 WHERE id = ?`,
      args: [record.id],
    });
    return null;
  }

  return { ...record, token };
}

/**
 * Removes token on 401 (revoked), otherwise updates rate limits.
 * Call this after every GitHub API request.
 */
export async function syncTokenHealth(
  tokenId: number,
  response: Response,
): Promise<void> {
  // Auth revoked or invalid - remove contributor from pool
  if (response.status === 401) {
    await removeTokenById(tokenId);
    return;
  }

  // The pool tracks the core quota, which repository, contents and ZIP requests use.
  // Code search has its own small per-minute quota; exhausting it must not take the
  // token away from everything else, and searchCode waits out its reset itself.
  const resource = response.headers.get("x-ratelimit-resource");
  if (resource && resource !== "core") return;

  // Update rate limits
  await reportUsage(tokenId, parseRateLimitHeaders(response.headers));
}

/**
 * Report usage after making GitHub API calls.
 * Updates rate limit info from response headers.
 */
async function reportUsage(
  tokenId: number,
  rateLimit: RateLimitInfo,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const isHealthy = rateLimit.remaining > 0 ? 1 : 0;

  await sqlite.execute({
    sql: `UPDATE github_tokens 
          SET rate_limit_remaining = ?, 
              rate_limit_reset_at = ?, 
              is_healthy = ?,
              updated_at = ?
          WHERE id = ?`,
    args: [rateLimit.remaining, rateLimit.resetAt, isHealthy, now, tokenId],
  });
}

/**
 * Helper to extract rate limit info from GitHub response headers
 */
function parseRateLimitHeaders(headers: Headers): RateLimitInfo {
  return {
    remaining: parseInt(headers.get("x-ratelimit-remaining") || "5000", 10),
    resetAt: parseInt(headers.get("x-ratelimit-reset") || "0", 10),
  };
}

/**
 * Remove a token by ID (used when token is revoked/invalid)
 */
async function removeTokenById(tokenId: number): Promise<void> {
  await sqlite.execute({
    sql: `DELETE FROM github_tokens WHERE id = ?`,
    args: [tokenId],
  });
}