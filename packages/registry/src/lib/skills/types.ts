/**
 * Shared types for skills indexing
 */

/**
 * Input reference to a SKILL.md file to be indexed
 */
export type SkillFileRef = {
  repoFullName: string; // "owner/repo"
  repoHtmlUrl: string; // "https://github.com/owner/repo"
  path: string; // "skills/foo/SKILL.md"
};

/**
 * Status of a single skill after processing
 */
export type SkillProcessingStatus =
  | "indexed"
  | "unchanged"
  | "invalid"
  | "skipped"
  | "failed";

/**
 * Result for a single processed skill
 */
export type ProcessedSkillResult = {
  namespace: string;
  repoFullName: string;
  path: string;
  status: SkillProcessingStatus;
  reason?: string;
  skillName?: string;
  name?: string;
  description?: string;
  relDir?: string;
  sourceUrl?: string;
};

/**
 * Result of indexing a batch of skill files
 */
export type IndexSkillFilesResult = {
  found: number;
  indexed: number;
  invalid: number;
  failed: number;
  skipped: number;
  unchanged: number;
  duplicatesMarked: number;
  skills: ProcessedSkillResult[];
};

/**
 * Internal type for a skill being processed through the pipeline
 */
export type ProcessedSkill = {
  namespace: string;
  contentHash: string;
  firstCommitAt: string | null;
  dbSkill: {
    id: string;
    name: string;
    namespace: string;
    sourceUrl: string;
    sourceType: string;
    description: string;
    version: string | null;
    dependencies: string | null;
    author: string;
    stars: number;
    installs: number;
    verified: boolean;
    metadata: string;
    createdAt: string;
    updatedAt: string;
    firstCommitAt: string | null;
    contentHash: string | null;
  };
  repoOwner: string;
  repoName: string;
  repoFullName: string;
  path: string;
};
