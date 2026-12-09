/**
 * Unified Skill Health Check
 *
 * Runs:
 * 1. HEAD request to check if skill still exists
 * 2. If deleted → mark deleted, promote oldest duplicate
 * 3. If missing firstCommitAt → backfill it
 * 4. Update lastCheckedAt
 */
import { db } from "../db/client.ts";
import { skills } from "../db/schema.ts";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { kv } from "../lib/kv.ts";
import { chunkArray } from "../lib/utils.ts";
import { GitHubClient } from "../lib/github.ts";
import { type Logger, runJob } from "../lib/logger.ts";

type RunState = {
  lastProcessedId: string | null;
  processedCount: number;
  deletedCount: number;
  promotedCount: number;
  backfilledCount: number;
  startedAt: string;
  completedAt?: string;
};

const LAST_RUN_STATE_KEY = "skill-health:last-run-state";
const BATCH_SIZE = 10000;
const CHECK_INTERVAL_HOURS = 24; // Only re-check skills older than this

async function getLastRunState(): Promise<RunState | null> {
  try {
    return await kv.getJSON<RunState>(LAST_RUN_STATE_KEY);
  } catch {
    return null;
  }
}

async function setLastRunState(state: RunState): Promise<void> {
  await kv.setJSON(LAST_RUN_STATE_KEY, state);
}

/**
 * Check if a skill's raw file URL still exists
 */
async function checkSkillExists(rawFileUrl: string): Promise<boolean> {
  try {
    const response = await fetch(rawFileUrl, { method: "HEAD" });
    return response.status !== 404;
  } catch {
    // Network error - assume still exists, will retry next run
    return true;
  }
}

/**
 * Mark a skill as deleted
 */
async function markSkillDeleted(skillId: string): Promise<void> {
  await db
    .update(skills)
    .set({
      deleted: true,
      updatedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
    })
    .where(eq(skills.id, skillId));
}

/**
 * When an original is deleted, find and promote the oldest duplicate with same contentHash
 * Returns true if a duplicate was promoted
 */
async function promoteOldestDuplicate(
  contentHash: string,
  deletedNamespace: string,
  log: Logger,
): Promise<boolean> {
  // Find duplicates with same content hash, ordered by firstCommitAt
  const duplicates = await db
    .select()
    .from(skills)
    .where(
      and(
        eq(skills.contentHash, contentHash),
        eq(skills.duplicate, true),
        eq(skills.deleted, false),
      ),
    )
    .orderBy(asc(skills.firstCommitAt))
    .limit(1);

  if (duplicates.length === 0) {
    log.info(`No duplicates to promote for ${deletedNamespace}`);
    return false;
  }

  const promoted = duplicates[0];

  // Promote this duplicate to original
  await db
    .update(skills)
    .set({
      duplicate: false,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(skills.id, promoted.id));

  log.info(
    `Promoted ${promoted.namespace} as new original (was duplicate of ${deletedNamespace})`,
  );
  return true;
}

/**
 * Batch update lastCheckedAt for multiple skills
 * Reduces N individual UPDATEs to 1 batch UPDATE, saving significant row reads
 */
async function batchUpdateLastChecked(skillIds: string[]): Promise<void> {
  if (skillIds.length === 0) return;

  await db
    .update(skills)
    .set({ lastCheckedAt: new Date().toISOString() })
    .where(inArray(skills.id, skillIds));
}

/**
 * Backfill firstCommitAt for a skill
 */
async function backfillFirstCommit(
  skill: typeof skills.$inferSelect,
  github: GitHubClient,
  log: Logger,
): Promise<boolean> {
  const metadata = JSON.parse(skill.metadata || "{}");

  if (!metadata.repoOwner || !metadata.repoName || !metadata.directoryPath) {
    return false;
  }

  const firstCommitAt = await github.fetchFirstCommitDate(
    `${metadata.repoOwner}/${metadata.repoName}`,
    `${metadata.directoryPath}/SKILL.md`,
  );

  if (firstCommitAt) {
    await db
      .update(skills)
      .set({ firstCommitAt })
      .where(eq(skills.id, skill.id));

    log.info(
      `Backfilled firstCommitAt for ${skill.namespace}: ${firstCommitAt}`,
    );
    return true;
  }

  return false;
}

export default () => runJob("skill-health", async (log) => {
  const startTime = Date.now();
  const startedAt = new Date().toISOString();

  let processedCount = 0;
  let deletedCount = 0;
  let promotedCount = 0;
  let backfilledCount = 0;

  try {
    log.info("Skill health check started");

    const github = new GitHubClient();

    // Calculate cutoff time - only check skills not checked recently
    const cutoffTime = new Date(
      Date.now() - CHECK_INTERVAL_HOURS * 60 * 60 * 1000,
    ).toISOString();

    // Get originals (non-duplicate, non-deleted) that need checking
    // Either never checked, or checked more than CHECK_INTERVAL_HOURS ago
    const batch = await db
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.deleted, false),
          eq(skills.duplicate, false),
          or(
            isNull(skills.lastCheckedAt),
            lt(skills.lastCheckedAt, cutoffTime),
          ),
        ),
      )
      .orderBy(asc(skills.lastCheckedAt)) // Oldest checked first
      .limit(BATCH_SIZE);

    if (batch.length === 0) {
      log.info("No skills need checking - all recently verified");
      return;
    }

    log.info(`Processing ${batch.length} originals for health check`);

    for (const chunk of chunkArray(batch, 50)) {
      // Collect IDs to batch update lastCheckedAt
      const idsToMarkChecked: string[] = [];

      await Promise.allSettled(
        chunk.map(async (skill) => {
          try {
            const metadata = JSON.parse(skill.metadata || "{}");

            // 1. Check if skill still exists
            if (metadata.rawFileUrl) {
              const exists = await checkSkillExists(metadata.rawFileUrl);

              if (!exists) {
                log.info(`Skill deleted: ${skill.namespace}`);
                await markSkillDeleted(skill.id);
                deletedCount++;

                // Promote oldest duplicate if exists
                if (skill.contentHash) {
                  const promoted = await promoteOldestDuplicate(
                    skill.contentHash,
                    skill.namespace,
                    log,
                  );
                  if (promoted) promotedCount++;
                }

                processedCount++;
                return;
              }
            }

            // 2. Backfill firstCommitAt if missing
            if (!skill.firstCommitAt) {
              const backfilled = await backfillFirstCommit(skill, github, log);
              if (backfilled) backfilledCount++;
            }

            // 3. Collect for batch update (instead of individual UPDATE per skill)
            idsToMarkChecked.push(skill.id);
            processedCount++;
          } catch (error) {
            log.error(`Failed to process ${skill.namespace}:`, { error });
          }
        }),
      );

      // Batch update lastCheckedAt for all processed skills in this chunk
      await batchUpdateLastChecked(idsToMarkChecked);
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);

    const runState: RunState = {
      lastProcessedId: batch[batch.length - 1]?.id || null,
      processedCount,
      deletedCount,
      promotedCount,
      backfilledCount,
      startedAt,
      completedAt: new Date().toISOString(),
    };

    await setLastRunState(runState);

    log.info(`Skill health check completed in ${duration}s`, {
      processed: processedCount,
      deleted: deletedCount,
      promoted: promotedCount,
      backfilled: backfilledCount,
    });

    console.log(
      `Skill health: ${processedCount} checked, ${deletedCount} deleted, ${promotedCount} promoted, ${backfilledCount} backfilled in ${duration}s`,
    );
  } catch (error) {
    log.error("Skill health check failed:", { error });
    throw error;
  }
});