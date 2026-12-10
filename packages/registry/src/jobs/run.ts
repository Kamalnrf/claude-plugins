/**
 * Runs one scheduled job, replacing Val Town interval vals.
 * Usage: bun run job <plugins-indexer|skills-indexer|search-buckets|skill-health>
 */
import pluginsIndexer from "./plugins-indexer.ts";
import skillsIndexer from "./skills-indexer.ts";
import searchBuckets from "./search-buckets.ts";
import skillHealth from "./skill-health.ts";

const jobs: Record<string, () => Promise<void>> = {
  "plugins-indexer": pluginsIndexer,
  "skills-indexer": skillsIndexer,
  "search-buckets": searchBuckets,
  "skill-health": skillHealth,
};

const name = process.argv[2] ?? "";
const job = jobs[name];
if (!job) {
  console.error(`Unknown job "${name}". Expected one of: ${Object.keys(jobs).join(", ")}`);
  process.exit(1);
}

try {
  await job();
  process.exit(0);
} catch (error) {
  console.error(`${name} failed:`, error);
  process.exit(1);
}
