import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Secrets that are optional: bind them only when they are set at deploy time. */
const optionalSecrets = (...names: string[]) =>
  Object.fromEntries(
    names.filter((name) => process.env[name]).map((name) => [name, Config.Redacted(name)]),
  );

// Serve repeat requests from the edge cache, following each response's Cache-Control.
// Scoped to each deploy, so a fix reaches cached pages as soon as it ships.
const cache = { enabled: true };

export const Registry = Cloudflare.Worker("Registry", {
  main: "./packages/registry/src/worker.ts",
  compatibility: { flags: ["nodejs_compat"], date: "2026-11-01" },
  cache,
  env: {
    DB_API_URL: Config.String("DB_API_URL"),
    DB_API_TOKEN: Config.Redacted("DB_API_TOKEN"),
    TOKEN_ENCRYPTION_KEY: Config.Redacted("TOKEN_ENCRYPTION_KEY"),
    ...optionalSecrets("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "AXIOM_TOKEN", "AXIOM_DATASET"),
  },
  build: {
    input: {
      // The default libsql client loads native SQLite; Workers need its HTTP client
      resolve: { alias: { "@libsql/client": require.resolve("@libsql/client/web") } },
    },
  },
});

export default Alchemy.Stack(
  "claude-plugins",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Until the registry's database secrets are set, the site keeps using the registry at api.claude-plugins.dev
    const registry = process.env.DB_API_URL ? yield* Registry : undefined;

    const web = yield* Cloudflare.Website.Astro("Web", {
      rootDir: "packages/web",
      memo: {
        include: ["src/**", "public/**", "package.json", "astro.config.mjs", "tsconfig.json"],
        // A custom include drops the lockfile from the hash, so dependency updates wouldn't redeploy
        lockfile: true,
      },
      // Pages don't use Astro sessions, so skip provisioning a KV namespace for them
      sessionKVBindingName: false,
      cache,
      env: {
        ...(registry && { REGISTRY: registry }),
        ...optionalSecrets("CF_WEB_ANALYTICS_TOKEN"),
      },
    });

    return { web: web.url, registry: registry?.url };
  }),
);
