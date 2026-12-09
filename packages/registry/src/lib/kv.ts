/**
 * JSON key-value store in the registry database. Replaces Val Town blob storage
 * for indexer checkpoints, search buckets, and response caches.
 */
import { sqlite } from "../db/client.ts";

export const kv = {
  async getJSON<T>(key: string): Promise<T | null> {
    const result = await sqlite.execute({
      sql: `SELECT value FROM kv WHERE key = ?`,
      args: [key],
    });
    const value = result.rows[0]?.value;
    return typeof value === "string" ? (JSON.parse(value) as T) : null;
  },

  async setJSON(key: string, value: unknown): Promise<void> {
    await sqlite.execute({
      sql: `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      args: [key, JSON.stringify(value)],
    });
  },

  async delete(key: string): Promise<void> {
    await sqlite.execute({ sql: `DELETE FROM kv WHERE key = ?`, args: [key] });
  },
};
