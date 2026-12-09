import { GitHubClient } from "../lib/github.ts";
import { kv } from "../lib/kv.ts";

const MIN_SIZE = 500;
const MAX_SIZE = 150_000;
const BASE_QUERY =
  `filename:SKILL.md language:Markdown "---" "name:" "description:"`;
const BUCKET_NAME = "skills-search-buckets";

const MAX_PER_BUCKET = 950;
const MIN_SPAN = 200;

// Helper to read previously stored buckets (returns [] if none)
async function getStoredBuckets(): Promise<
  Array<{ min: number; max: number; count: number }>
> {
  try {
    const existing = await kv.getJSON<
      Array<{ min: number; max: number; count: number }>
    >(BUCKET_NAME);
    return Array.isArray(existing) ? existing : [];
  } catch {
    return [];
  }
}

export default async function () {
  const startTime = Date.now();

  try {
    console.log("GitHub Search Buckets for skills started");
    const github = new GitHubClient();

    // 1) Load stored buckets. If empty, create initial buckets for full range.
    let buckets = await getStoredBuckets();
    if (buckets.length === 0) {
      console.log(
        "No stored buckets found. Creating initial buckets from full size range.",
      );
      buckets = await github.findBuckets(BASE_QUERY, {
        min: MIN_SIZE,
        max: MAX_SIZE,
        maxPerBucket: MAX_PER_BUCKET,
        minSpan: MIN_SPAN,
      });
    } else {
      console.log(
        `Loaded ${buckets.length} stored buckets. Refining oversized ones if needed…`,
      );
    }

    // Sort by Size Range
    buckets.sort((a, b) => (b.max - b.min) - (a.max - a.min));
    console.log("Existing Buckets =>", buckets);

    // 2) Iterate stored (or newly created) buckets.
    //    For any bucket with count > MAX_PER_BUCKET, reuse findBuckets over that bucket’s range to downsize.
    const refined: Array<{ min: number; max: number; count: number }> = [];
    for (const b of buckets) {
      const subs = await github.findBuckets(BASE_QUERY, {
        min: b.min,
        max: b.max,
        maxPerBucket: MAX_PER_BUCKET,
        minSpan: MIN_SPAN,
      });
      refined.push(...subs);
    }

    // 3) Persist the updated buckets
    await kv.setJSON(BUCKET_NAME, refined);

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(
      `Search Buckets completed in ${duration}s, and created ${refined.length} buckets`,
    );
  } catch (e) {
    console.error("Skills indexer CRON job failed:", e);
    throw e;
  }
}