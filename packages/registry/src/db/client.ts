import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";

const url = process.env.DB_API_URL;
if (!url) {
  throw new Error("DB_API_URL is required (Turso/libSQL URL, or file:./local.db)");
}

/** Raw libSQL client, used for FTS5 queries that Drizzle can't express */
export const sqlite = createClient({ url, authToken: process.env.DB_API_TOKEN });

export const db = drizzle({ client: sqlite });
