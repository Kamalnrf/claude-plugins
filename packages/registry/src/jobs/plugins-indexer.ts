import { parseMarketplace, transformToDbPlugins } from "../lib/plugins/parser.ts";
import { GitHubClient, GitHubSearchResponse } from "../lib/github.ts";
import { db } from "../db/client.ts";
import { plugins } from "../db/schema.ts";
import { sql } from "drizzle-orm";
import { chunkArray } from "../lib/utils.ts";


export default async function () {
  const startTime = Date.now();

  try {
    console.log("GitHub plugin indexer started");
    const github = new GitHubClient();
    const searchQuery = "filename:marketplace.json path:.claude-plugin";

    const firstPage = await github.searchCode(searchQuery);
    console.log(`Found ${firstPage.total_count} marketplace.json files`);

    let indexed = 0;
    let failed = 0;
    let invalid = 0;
    let pageSearchFailures = 0;

    // Calculate total pages (max 10 pages = 1000 results)
    const maxPages = Math.min(Math.ceil(firstPage.total_count / 100), 10);
    if (firstPage.total_count > 1000) {
      console.warn(
        `Found ${firstPage.total_count} results. GitHub limits to 1000, only first 1000 will be indexed.`,
      );
    }

    const allPlugins: Array<ReturnType<typeof transformToDbPlugins>[number]> =
      [];

    // Process all pages
    for (let page = 1; page <= maxPages; page++) {
      console.log(`\nProcessing page ${page}/${maxPages}...`);

      let searchResults: GitHubSearchResponse;
      try {
        searchResults = page === 1
          ? firstPage
          : await github.searchCode(searchQuery, page);
      } catch (error) {
        console.error(
          `Failed to fetch search results for page ${page}:`,
          error,
        );
        pageSearchFailures++;
        continue;
      }

      console.log(`Processing ${searchResults.items.length} items...`);

      const pageResults = await Promise.allSettled(
        searchResults.items.map(async (item) => {
          const [metadata, content] = await Promise.all([
            await github.fetchRepoMetadata(
              item.repository.full_name,
            ),
            await github.fetchFileContent(
              item.repository.full_name,
              item.path,
            ),
          ]);

          if (!content) {
            console.warn(`No content found for ${item.repository.full_name}`);
            throw new Error(
              `No content found for ${item.repository.full_name}`,
            );
          }

          const marketplace = parseMarketplace(
            content,
            item.repository.full_name,
          );
          if (!marketplace) {
            console.warn(
              `Invalid marketplace.json from ${item.repository.full_name}`,
            );
            return {
              status: "invalid" as const,
              repo: item.repository.full_name,
            };
          }

          const dbPlugins = transformToDbPlugins(
            marketplace,
            item.repository.owner.login,
            item.repository.html_url,
            metadata.stargazers_count,
          );

          return {
            status: "success" as const,
            repo: item.repository.full_name,
            plugins: dbPlugins,
          };
        }),
      );

      for (const result of pageResults) {
        if (result.status === "rejected") {
          console.error(`Failed to process item:`, result.reason);
          failed++;
          continue;
        }

        const value = result.value;
        if (value.status === "invalid") {
          invalid++;
          continue;
        }

        if (value.status === "success") {
          allPlugins.push(...value.plugins);
        }
      }
    }

    for (const chunk of chunkArray(allPlugins, 100)) {
      try {
        await db
          .insert(plugins)
          .values(chunk)
          .onConflictDoUpdate({
            target: [plugins.namespace, plugins.name],
            set: {
              description: sql`excluded.description`,
              keywords: sql`excluded.keywords`,
              category: sql`excluded.category`,
              version: sql`excluded.version`,
              author: sql`excluded.author`,
              metadata: sql`excluded.metadata`,
              gitUrl: sql`excluded.git_url`,
              stars: sql`excluded.stars`,
              skills: sql`COALESCE(excluded.skills, plugins.skills)`,
              updatedAt: sql`CURRENT_TIMESTAMP`,
            },
          })
          .run();

        indexed += chunk.length;
      } catch (dbError) {
        console.error(`Failed to upsert plugin batch:`, dbError);
        failed += chunk.length;
      }
    }

    const endTime = Date.now();
    const duration = endTime - startTime;

    console.log(`Plugins Indexer Completed:`, {
      duration: `${duration}ms`,
      indexed,
      failed,
      invalid,
      pageSearchFailures,
    });

    // Fetches and writes fail independently, but if nothing was indexed the run shouldn't report success.
    // A search that found nothing has no failures and still succeeds.
    if (indexed === 0 && failed > 0) {
      throw new Error(`Nothing indexed: ${failed} marketplace fetches or plugin writes failed`);
    }
  } catch (e) {
    console.error("Indexer CRON job failed:", e);
    // so the scheduled run fails visibly
    throw e;
  }
}