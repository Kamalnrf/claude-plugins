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
      // A deleted original no longer hides its copies
      .where(and(inArray(skills.contentHash, hashChunk), eq(skills.deleted, false)));

    priorSkills.push(...results);
  }

  // Copies first indexed in the same batch aren't stored yet, so compare them with each other too
  priorSkills.push(
    ...skillsToCheck.map((s) => ({ ...s, firstCommitAt: s.firstCommitAt.toISOString() })),
  );

  for (const skill of skillsToCheck) {
    const hasPrior = priorSkills.some((prior) => {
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
