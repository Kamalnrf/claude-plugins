import {
  Bucket,
  GitHubClient,
  GitHubSearchResponse,
} from "../lib/github.ts";
import { kv } from "../lib/kv.ts";
import { type Logger, runJob } from "../lib/logger.ts";
import { indexSkillFiles } from "../lib/skills/index-skill-files.ts";
import type { SkillFileRef } from "../lib/skills/types.ts";

type SkillsIndexerRunState = {
  /**
   * The sweep resumes at the first bucket whose min size is at least this. A size
   * boundary, unlike a list position, stays valid when search-buckets re-splits ranges.
   */
  nextMinSize: number;
  batchSize: number;
  totalBuckets: number;
  sortedBy: "min_asc";
  startedAt: string;
  completedAt?: string;
};
const LAST_RUN_STATE_KEY = "skills-indexer:last-run-state";
export async function getLastRunState(): Promise<SkillsIndexerRunState | null> {
  try {
    return await kv.getJSON<SkillsIndexerRunState>(LAST_RUN_STATE_KEY);
  } catch {
    return null;
  }
}

function computeEndIndexByItemCount(
  buckets: Array<Bucket>,
  start: number,
  maxItems: number,
): number {
  let total = 0;
  let i = start;
  while (i < buckets.length && total + buckets[i].count <= maxItems) {
    total += buckets[i].count;
    i++;
  }
  // If the very first bucket exceeds maxItems, still process at least one bucket
  return i === start ? Math.min(start + 1, buckets.length) : i;
}

export async function setLastRunState(
  state: SkillsIndexerRunState,
): Promise<void> {
  await kv.setJSON(LAST_RUN_STATE_KEY, state);
}

const github = new GitHubClient();

type IndexSkillsArgs = {
  minSize: number;
  maxSize: number;
};

/**
 * Search GitHub for SKILL.md files matching size criteria,
 * then delegate to shared indexSkillFiles pipeline
 */
async function indexSkills({ minSize, maxSize }: IndexSkillsArgs, log: Logger) {
  let pageSearchFailures = 0;

  // Search for SKILL.md files in skills/ directories (exclude archived repos)
  const searchQuery =
    `filename:SKILL.md language:Markdown "---" "name:" "description:" size:${minSize}..${maxSize}`;
  log.info(`Searching: ${searchQuery}`);

  const firstPage = await github.searchCode(searchQuery);
  log.info(`Found ${firstPage.total_count} SKILL.md files`);

  // Calculate total pages (max 10 pages = 1000 results)
  const maxPages = Math.min(Math.ceil(firstPage.total_count / 100), 10);
  if (firstPage.total_count > 1000) {
    log.warn(
      `Found ${firstPage.total_count} results. GitHub limits to 1000, only first 1000 will be indexed.`,
    );
  }

  // Collect all skill file references from search results
  const allRefs: SkillFileRef[] = [];

  for (let page = 1; page <= maxPages; page++) {
    log.info(`\nProcessing page ${page}/${maxPages}...`);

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

    log.info(`Found ${searchResults.items.length} items on page ${page}`);

    // Transform search results to SkillFileRef
    for (const item of searchResults.items) {
      allRefs.push({
        repoFullName: item.repository.full_name,
        repoHtmlUrl: item.repository.html_url,
        path: item.path,
      });
    }
  }

  if (allRefs.length === 0) {
    log.info("No skills found in search");
    return {
      indexed: 0,
      invalid: 0,
      failed: pageSearchFailures,
      incomplete: pageSearchFailures > 0,
    };
  }

  log.info(`Collected ${allRefs.length} skill file references from search`);

  // Delegate to shared indexing pipeline
  const result = await indexSkillFiles(allRefs, { github, log });

  return {
    indexed: result.indexed,
    invalid: result.invalid,
    failed: result.failed + pageSearchFailures,
    // A failed search page skipped files the next sweep won't see sooner, so retry the bucket.
    // Single-file failures don't hold the cursor, or one broken file would stall every sweep.
    incomplete: pageSearchFailures > 0,
  };
}

export default () => runJob("skills-indexer", async (log) => {
  const startTime = Date.now();

  try {
    log.info("GitHub Skills indexer started");
    const skillsSearchBuckets = await kv.getJSON<Bucket[]>(
      "skills-search-buckets",
    );
    if (!skillsSearchBuckets?.length) {
      throw new Error("No skills search buckets stored. Run the search-buckets job first.");
    }
    log.info("skillSearchBuckets =>", { skillsSearchBuckets });
    const sortedBuckets = [...skillsSearchBuckets].sort((a, b) => a.min - b.min);

    const BATCH_SIZE = 4000;
    const prevState = await getLastRunState();
    const firstPending = sortedBuckets.findIndex((b) => b.min >= (prevState?.nextMinSize ?? 0));
    const startIdx = firstPending === -1 ? 0 : firstPending;
    const endIdx = computeEndIndexByItemCount(
      sortedBuckets,
      startIdx,
      BATCH_SIZE,
    );
    const currentBatch = sortedBuckets.slice(startIdx, endIdx);
    log.info(
      `Processing buckets ${startIdx}..${endIdx} of ${sortedBuckets.length} (batch size ${currentBatch.length})`,
    );

    let indexed = 0;
    let invalid = 0;
    let failed = 0;

    const results = await Promise.all(
      currentBatch.map(async ({ min, max }) => {
        try {
          return await indexSkills({ minSize: min, maxSize: max }, log);
        } catch (e) {
          console.error("indexSkills failed:", e);
          return { indexed: 0, invalid: 0, failed: 1, incomplete: true };
        }
      }),
    );

    for (const res of results) {
      indexed += res.indexed;
      invalid += res.invalid;
      failed += res.failed;
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    log.info(
      `Skills indexer completed in ${duration}s: ✓ Indexed ${indexed} skills, ${invalid} invalid, ${failed} failed.`,
    );

    // Advance only past the buckets that finished, so a failed bucket is retried next run.
    // The cursor is saved after the work, so an interrupted run repeats its batch.
    const firstFailed = results.findIndex((r) => r.incomplete);
    const nextBucket = firstFailed === -1
      ? sortedBuckets[endIdx]
      : currentBatch[firstFailed];
    await setLastRunState({
      nextMinSize: nextBucket?.min ?? 0,
      batchSize: BATCH_SIZE,
      totalBuckets: sortedBuckets.length,
      sortedBy: "min_asc",
      startedAt: new Date(startTime).toISOString(),
      completedAt: new Date().toISOString(),
    });
    if (!nextBucket) log.info("All buckets processed. Next run starts a new sweep.");
  } catch (e) {
    log.error("Skills indexer CRON job failed:", { error: String(e) });
    throw e;
  }
});