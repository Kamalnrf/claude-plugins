# Registry

The API behind [claude-plugins.dev](https://claude-plugins.dev), `claude-plugins`, and `skills-installer`. It indexes Claude Code plugins and agent skills from GitHub, serves search and resolution, streams skills as ZIP files, and runs the GitHub token pool. It replaces the `claude-plugins-registry`, `github-zip-api`, `token-pool`, and `axiom-logger` vals on Val Town.

It is a [Hono](https://hono.dev) app with a [Turso](https://turso.tech) (libSQL) database. It runs on Bun locally and as a Cloudflare Worker in production, deployed with the rest of the site by [`alchemy.run.ts`](../../alchemy.run.ts). Scheduled jobs run from GitHub Actions ([registry-jobs.yml](../../.github/workflows/registry-jobs.yml)).

## Run locally

```bash
cp .env.example .env    # DB_API_URL=file:./local.db works for development
bun run db:migrate
bun run dev             # http://localhost:3000
bun run job skill-health
```

## Environment

| Variable | Used for |
|----------|----------|
| `DB_API_URL`, `DB_API_TOKEN` | Turso database (the same one the val used) |
| `TOKEN_ENCRYPTION_KEY` | Decrypting pooled GitHub tokens. Must match the val's key, or imported tokens can't be read |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Token pool OAuth app |
| `AXIOM_TOKEN`, `AXIOM_DATASET` | Optional. Without them, logs only go to stdout |
| `PORT` | HTTP port for `bun run dev`, default 3000 |

## Routes

| Route | Description |
|-------|-------------|
| `GET /api/search`, `GET /api/resolve/:owner/:marketplace/:plugin`, `GET /api/plugins/.../stats` | Plugins |
| `GET /api/skills/search`, `GET /api/skills/:owner/:repo/:skill`, `POST .../install`, `GET .../stats` | Skills |
| `POST /api/skills/index`, `POST /api/v2/skills/resolve` | Index a repo, resolve install targets |
| `GET /api/sitemap/skills`, `GET /api/sitemap/plugins` | Sitemap data |
| `GET /zip?source=<github-url>` | Repository or subdirectory as a ZIP |
| `GET /token-pool`, `/token-pool/auth`, `/token-pool/callback`, `/token-pool/status` | GitHub token pool |

## Jobs

| Job | Schedule | What it does |
|-----|----------|--------------|
| `plugins-indexer` | hourly | Indexes `.claude-plugin/marketplace.json` files |
| `skills-indexer` | hourly | Indexes `SKILL.md` files, one batch of search buckets per run |
| `skill-health` | hourly | Marks deleted skills, promotes duplicates, backfills first-commit dates |
| `search-buckets` | daily | Splits the GitHub code search into size buckets under 1,000 results |

## Moving off Val Town

Keep `api.claude-plugins.dev` on Val Town until step 4, so live traffic never reaches a database without the new tables.

1. Run `bun run db:migrate` against Turso. It adds the `kv` and `github_tokens` tables and fixes root-level skills; existing data is otherwise untouched.
2. Run `VAL_TOWN_API_KEY=... bun run import:valtown` to copy the search buckets, job checkpoints, and pooled tokens.
3. Set the variables above and run `bun alchemy deploy --stage prod` from the repo root. Check that the Registry Worker's `/api/skills/search?q=pdf` and `/zip?source=<a skill's sourceUrl>` both succeed.
4. Point `api.claude-plugins.dev` at the Registry Worker.
5. Change the GitHub OAuth app's callback URL to `https://api.claude-plugins.dev/token-pool/callback`.
6. Add the job secrets to GitHub, then turn off the Val Town interval vals so the indexers don't run twice.
