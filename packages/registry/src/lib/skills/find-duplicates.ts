import { db } from "../../db/client.ts";
import { skills } from "../../db/schema.ts";
import { and, eq, inArray } from "drizzle-orm";
import { chunkArray } from "../utils.ts";

export async function findDuplicates(
  skillsToCheck: Array<
    { namespace: string; contentHash: string; firstCommitAt: Date }
  >,
): Promise<Set<string>> {
  if (skillsToCheck.length === 0) return new Set();

  const hashes = skillsToCheck.map((s) => s.contentHash);
  const duplicateNamespaces = new Set<string>();

  const priorSkills: Array<{
    contentHash: string | null;
    namespace: string;
    firstCommitAt: string | null;
  }> = [];

  for (const hashChunk of chunkArray(hashes, 500)) {
    const results = await db
      .select({
        contentHash: skills.contentHash,
        namespace: skills.namespace,
        firstCommitAt: skills.firstCommitAt,
      })
      .from(skills)
      // Only a live, visible original hides copies. A hidden copy can't: once its original
      // changes, it would hide the new copy and leave no visible version.
      .where(and(inArray(skills.contentHash, hashChunk), eq(skills.deleted, false), eq(skills.duplicate, false)));

    priorSkills.push(...results);
  }

  // Compare against this batch too, so copies first indexed together are caught. An incoming
  // version replaces its stored row, whose old hash would otherwise still hide other copies.
  const incoming = new Set(skillsToCheck.map((s) => s.namespace));
  const candidates = [
    ...priorSkills.filter((s) => !incoming.has(s.namespace)),
    ...skillsToCheck.map((s) => ({ ...s, firstCommitAt: s.firstCommitAt.toISOString() })),
  ];

  for (const skill of skillsToCheck) {
    const hasPrior = candidates.some((prior) => {
      if (!prior.firstCommitAt) return false;
      return (
        prior.contentHash === skill.contentHash &&
        prior.namespace !== skill.namespace &&
        new Date(prior.firstCommitAt) < skill.firstCommitAt
      );
    });

    if (hasPrior) {
      duplicateNamespaces.add(skill.namespace);
    }
  }

  return duplicateNamespaces;
}
