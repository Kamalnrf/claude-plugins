import { parseSkillMd, skillDirOf, skillSlugOf, transformToDbSkill } from "./skill-parser.ts";
import type {
  IndexSkillFilesResult,
  ProcessedSkill,
  SkillFileRef,
} from "./types.ts";
import { GitHubClient } from "../github.ts";
import { db } from "../../db/client.ts";
import { skills } from "../../db/schema.ts";
import { inArray, sql } from "drizzle-orm";
import { findDuplicates } from "./find-duplicates.ts";
import { chunkArray, computeHash } from "../utils.ts";

export type Logger = {
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
};

export type IndexSkillFilesOptions = {
  github: GitHubClient;
  log: Logger;
  dryRun?: boolean;
};

export async function indexSkillFiles(
  refs: SkillFileRef[],
  { github, log, dryRun = false }: IndexSkillFilesOptions,
): Promise<IndexSkillFilesResult> {
  const result: IndexSkillFilesResult = {
    found: refs.length,
    indexed: 0,
    invalid: 0,
    failed: 0,
    skipped: 0,
    unchanged: 0,
    duplicatesMarked: 0,
    skills: [],
  };

  if (refs.length === 0) {
    log.info("No skill files to process");
    return result;
  }

  log.info(`Processing ${refs.length} skill files...`);

  const allProcessedSkills: ProcessedSkill[] = [];

  const processResults = await Promise.allSettled(
    refs.map(async (ref): Promise<{
      status: "success" | "invalid" | "skipped";
      reason?: string;
      ref: SkillFileRef;
      data?: ProcessedSkill;
    }> => {
      const content = await github.fetchFileContent(ref.repoFullName, ref.path);
      const contentHash = computeHash(content);
      const skillData = parseSkillMd(content, ref.repoFullName);

      if (!contentHash || !skillData) {
        return { status: "invalid", reason: "Invalid SKILL.md frontmatter", ref };
      }

      const repoMetadata = await github.fetchRepoMetadata(ref.repoFullName);
      if (repoMetadata.fork) {
        return { status: "skipped", reason: "fork", ref };
      }

      const directoryPath = skillDirOf(ref.path);
      // Encode each segment, so a directory like "c#-helper" isn't cut off at the "#"
      const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
      const rawFileUrl = `https://raw.githubusercontent.com/${ref.repoFullName}/${encodePath(repoMetadata.default_branch)}/${encodePath(ref.path)}`;
      const [repoOwner, repoName] = ref.repoFullName.split("/");

      const dbSkill = transformToDbSkill(
        skillData,
        repoOwner,
        repoName,
        directoryPath,
        ref.repoHtmlUrl,
        repoMetadata.stargazers_count,
        rawFileUrl,
        repoMetadata.default_branch,
        null,
        contentHash,
      );

      return {
        status: "success",
        ref,
        data: {
          namespace: dbSkill.namespace,
          contentHash,
          firstCommitAt: null,
          dbSkill,
          repoOwner,
          repoName,
          repoFullName: ref.repoFullName,
          path: ref.path,
        },
      };
    }),
  );

  for (const processResult of processResults) {
    if (processResult.status === "rejected") {
      log.error("Failed to process skill file", { error: String(processResult.reason) });
      result.failed++;
      continue;
    }

    const value = processResult.value;

    if (value.status === "invalid") {
      log.warn(`Invalid SKILL.md from ${value.ref.repoFullName} ${value.ref.path}`);
      result.invalid++;
      result.skills.push({
        namespace: `@${value.ref.repoFullName}/${skillSlugOf(skillDirOf(value.ref.path), value.ref.repoFullName.split("/")[1]!)}`,
        repoFullName: value.ref.repoFullName,
        path: value.ref.path,
        status: "invalid",
        reason: value.reason,
      });
      continue;
    }

    if (value.status === "skipped") {
      log.info(`Skipped skill (${value.reason}): ${value.ref.repoFullName} ${value.ref.path}`);
      result.skipped++;
      result.skills.push({
        namespace: `@${value.ref.repoFullName}/${skillSlugOf(skillDirOf(value.ref.path), value.ref.repoFullName.split("/")[1]!)}`,
        repoFullName: value.ref.repoFullName,
        path: value.ref.path,
        status: "skipped",
        reason: value.reason,
      });
      continue;
    }

    if (value.data) {
      allProcessedSkills.push(value.data);
    }
  }

  if (allProcessedSkills.length === 0) {
    log.info("No valid skills to index");
    return result;
  }

  log.info(`Collected ${allProcessedSkills.length} valid skills for batch processing`);

  const namespaces = allProcessedSkills.map((s) => s.namespace);
  const existingSkillsMap = new Map<
    string,
    {
      id: string;
      firstCommitAt: string | null;
      contentHash: string | null;
      deleted: boolean | null;
      duplicate: boolean | null;
      stars: number;
      sourceUrl: string;
    }
  >();

  for (const namespaceChunk of chunkArray(namespaces, 500)) {
    const existingSkills = await db
      .select({
        id: skills.id,
        namespace: skills.namespace,
        firstCommitAt: skills.firstCommitAt,
        contentHash: skills.contentHash,
        deleted: skills.deleted,
        duplicate: skills.duplicate,
        stars: skills.stars,
        sourceUrl: skills.sourceUrl,
      })
      .from(skills)
      .where(inArray(skills.namespace, namespaceChunk));

    for (const skill of existingSkills) {
      existingSkillsMap.set(skill.namespace, {
        id: skill.id,
        firstCommitAt: skill.firstCommitAt,
        contentHash: skill.contentHash,
        deleted: skill.deleted,
        duplicate: skill.duplicate,
        stars: skill.stars,
        sourceUrl: skill.sourceUrl,
      });
    }
  }

  log.info(`Found ${existingSkillsMap.size} existing skills in DB`);

  for (const skill of allProcessedSkills) {
    const existing = existingSkillsMap.get(skill.namespace);
    if (existing?.firstCommitAt) {
      skill.firstCommitAt = existing.firstCommitAt;
    }
  }

  const skillsNeedingFirstCommit = allProcessedSkills.filter((s) => !s.firstCommitAt);

  if (skillsNeedingFirstCommit.length > 0) {
    log.info(`Fetching firstCommitAt for ${skillsNeedingFirstCommit.length} skills`);

    const skillsByNamespace = new Map<string, ProcessedSkill>();
    for (const skill of allProcessedSkills) {
      skillsByNamespace.set(skill.namespace, skill);
    }

    for (const chunk of chunkArray(skillsNeedingFirstCommit, 50)) {
      const commitResults = await Promise.allSettled(
        chunk.map(async (skill) => {
          const firstCommitAt = await github.fetchFirstCommitDate(skill.repoFullName, skill.path);
          return { namespace: skill.namespace, firstCommitAt };
        }),
      );

      for (const commitResult of commitResults) {
        if (commitResult.status === "fulfilled" && commitResult.value.firstCommitAt) {
          const skill = skillsByNamespace.get(commitResult.value.namespace);
          if (skill) {
            skill.firstCommitAt = commitResult.value.firstCommitAt;
          }
        }
      }
    }
  }

  const skillsWithDates = allProcessedSkills
    .filter((s) => s.firstCommitAt)
    .map((s) => ({
      namespace: s.namespace,
      contentHash: s.contentHash,
      firstCommitAt: new Date(s.firstCommitAt!),
    }));

  const duplicateNamespaces = await findDuplicates(skillsWithDates);
  result.duplicatesMarked = duplicateNamespaces.size;
  log.info(`Found ${duplicateNamespaces.size} duplicates`);

  // Unchanged content still needs a write when the skill was marked deleted (its file is back),
  // when its duplicate status changed, when it just got a first-commit date, or when its repo's
  // stars or default branch changed (the branch is in its URLs), which nothing else refreshes
  const needsWrite = (skill: ProcessedSkill) => {
    const existing = existingSkillsMap.get(skill.namespace);
    return !existing ||
      existing.contentHash !== skill.contentHash ||
      existing.stars !== skill.dbSkill.stars ||
      existing.sourceUrl !== skill.dbSkill.sourceUrl ||
      Boolean(existing.deleted) ||
      Boolean(existing.duplicate) !== duplicateNamespaces.has(skill.namespace) ||
      (!existing.firstCommitAt && Boolean(skill.firstCommitAt));
  };

  const skillRecords = allProcessedSkills
    .filter(needsWrite)
    .map((skill) => {
      const existing = existingSkillsMap.get(skill.namespace);
      const isDuplicate = duplicateNamespaces.has(skill.namespace);

      return {
        ...skill.dbSkill,
        id: existing?.id ?? skill.dbSkill.id,
        firstCommitAt: skill.firstCommitAt,
        deleted: false,
        duplicate: isDuplicate,
      };
    });

  const unchangedCount = allProcessedSkills.length - skillRecords.length;
  result.unchanged = unchangedCount;
  log.info(`Skipped ${unchangedCount} unchanged skills`);

  for (const skill of allProcessedSkills) {
    const isUnchanged = !needsWrite(skill);
    const relDir = skillDirOf(skill.path);
    const skillName = skillSlugOf(relDir, skill.repoName);

    result.skills.push({
      namespace: skill.namespace,
      repoFullName: skill.repoFullName,
      path: skill.path,
      status: isUnchanged ? "unchanged" : "indexed",
      skillName,
      name: skill.dbSkill.name,
      description: skill.dbSkill.description,
      relDir: relDir || ".",
      sourceUrl: skill.dbSkill.sourceUrl,
    });
  }

  if (dryRun) {
    log.info(`Dry run: would upsert ${skillRecords.length} skills`);
    result.indexed = skillRecords.length;
    return result;
  }

  const markFailed = (records: typeof skillRecords, reason: string) => {
    result.failed += records.length;
    for (const record of records) {
      const skillResult = result.skills.find((s) => s.namespace === record.namespace);
      if (skillResult) {
        skillResult.status = "failed";
        skillResult.reason = reason;
      }
    }
  };

  // Write originals first, and hold back a copy whose original failed to store this run:
  // stored as a duplicate, it would stay hidden behind an original that doesn't exist.
  // Another original with the same content (stored already, or in the same write) still counts.
  const ordered = [...skillRecords].sort((a, b) => Number(a.duplicate) - Number(b.duplicate));
  const unstoredHashes = new Set<string>();
  const storedHashes = new Set(
    allProcessedSkills
      .filter((s) => !needsWrite(s) && !duplicateNamespaces.has(s.namespace))
      .map((s) => s.contentHash),
  );
  for (const batch of chunkArray(ordered, 100)) {
    const batchOriginals = new Set(batch.filter((r) => !r.duplicate).map((r) => r.contentHash));
    const held = batch.filter((r) =>
      r.duplicate && unstoredHashes.has(r.contentHash!) &&
      !storedHashes.has(r.contentHash!) && !batchOriginals.has(r.contentHash)
    );
    markFailed(held, "Original not stored");
    const chunk = batch.filter((r) => !held.includes(r));
    if (chunk.length === 0) continue;
    try {
      await db
        .insert(skills)
        .values(chunk)
        .onConflictDoUpdate({
          target: [skills.namespace],
          set: {
            name: sql`excluded.name`,
            description: sql`excluded.description`,
            version: sql`excluded.version`,
            dependencies: sql`excluded.dependencies`,
            sourceUrl: sql`excluded.source_url`,
            stars: sql`excluded.stars`,
            metadata: sql`excluded.metadata`,
            updatedAt: sql`CURRENT_TIMESTAMP`,
            firstCommitAt: sql`COALESCE(excluded.first_commit_at, skills.first_commit_at)`,
            contentHash: sql`excluded.content_hash`,
            duplicate: sql`excluded.duplicate`,
            deleted: sql`excluded.deleted`,
          },
        })
        .run();

      result.indexed += chunk.length;
      for (const record of chunk) if (!record.duplicate) storedHashes.add(record.contentHash!);
    } catch (dbError) {
      log.error(`Failed to upsert skill batch`, { error: String(dbError) });
      markFailed(chunk, "Database error");
      for (const record of chunk) if (!record.duplicate) unstoredHashes.add(record.contentHash!);
    }
  }

  log.info(`Upserted ${result.indexed} skills`);

  return result;
}