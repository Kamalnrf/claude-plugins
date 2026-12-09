import { z } from "zod";

/**
 * Zod schema for SKILL.md YAML frontmatter
 * Based on Claude Code Skills documentation
 */
const SkillFrontmatterSchema = z
  .object({
    name: z.string().min(1).max(64), // Required, max 64 chars
    description: z.string().min(1),
    version: z.string().optional(),
    dependencies: z.string().optional(),
  })
  .passthrough(); // Allow other fields

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

/**
 * Parse and validate SKILL.md content
 * Extracts YAML frontmatter and validates required fields
 */
export function parseSkillMd(
  content: string,
  repoFullName: string,
): SkillFrontmatter | null {
  try {
    // Extract YAML frontmatter
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);

    if (!frontmatterMatch) {
      console.warn(
        `No YAML frontmatter found in SKILL.md from ${repoFullName}`,
      );
      return null;
    }

    const yamlContent = frontmatterMatch[1];

    // Simple YAML parser (handles basic key: value pairs)
    const frontmatter: Record<string, any> = {};
    const lines = yamlContent.split("\n");

    for (const line of lines) {
      const match = line.match(/^(\w+):\s*(.+)$/);
      if (match) {
        const [, key, value] = match;
        // Remove quotes if present
        frontmatter[key] = value.replace(/^["']|["']$/g, "").trim();
      }
    }

    // Validate with Zod
    const result = SkillFrontmatterSchema.safeParse(frontmatter);

    if (!result.success) {
      console.error(`Invalid SKILL.md frontmatter from ${repoFullName}:`);
      console.error(
        `Validation errors: ${JSON.stringify(result.error.issues, null, 2)}`,
      );
      return null;
    }

    return result.data;
  } catch (error) {
    console.error(
      `Failed to parse SKILL.md from ${repoFullName}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

/**
 * Transform skill data into database record
 */
export function transformToDbSkill(
  skillData: SkillFrontmatter,
  repoOwner: string,
  repoName: string,
  directoryPath: string,
  repoUrl: string,
  repoStars: number,
  rawFileUrl: string,
  defaultBranch: string = "main",
  firstCommitAt: string | null = null,
  contentHash: string | null = null,
): {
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
} {
  // Extract skill directory name from path
  const skillDirName = directoryPath.split("/").filter(Boolean).pop() ||
    "unknown";

  // Build namespace: @owner/repo/skillName
  const namespace = `@${repoOwner}/${repoName}/${skillDirName}`;

  // Build source URL (GitHub tree URL to skill directory)
  const sourceUrl = `${repoUrl}/tree/${defaultBranch}/${directoryPath}`;

  // Metadata blob
  const metadata = {
    repoOwner,
    repoName,
    directoryPath,
    rawFileUrl,
  };

  return {
    id: crypto.randomUUID(),
    name: skillData.name,
    namespace,
    sourceUrl,
    sourceType: "github",
    description: skillData.description,
    version: skillData.version || null,
    dependencies: skillData.dependencies || null,
    author: repoOwner,
    stars: repoStars,
    installs: 0,
    verified: false,
    metadata: JSON.stringify(metadata),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    firstCommitAt,
    contentHash,
  };
}