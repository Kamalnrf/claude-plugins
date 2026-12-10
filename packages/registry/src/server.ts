import { app } from "./app.ts";

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  fetch: app.fetch,
  // Repo-wide skill discovery and subdirectory zips can take a while
  idleTimeout: 120,
});

console.log(`Registry listening on ${server.url}`);
