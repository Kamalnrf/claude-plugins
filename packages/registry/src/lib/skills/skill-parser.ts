import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Zod schema for SKILL.md YAML frontmatter
 * Based on Claude Code Skills documentation
 */
const SkillFrontmatterSchema = z
  .object({
    // Required, max 64 chars. Installers use it as a directory name, so no path separators or dot segments
    name: z.string().trim().min(1).max(64).refine(isSafeDirName, "name must be usable as a directory name"),
    description: z.string().min(1),
    version: z.string().optional(),
    dependencies: z.string().optional(),
  })
  .passthrough(); // Allow other fields

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

/** True when the value is one plain path segment, safe to join onto an install directory */
export function isSafeDirName(value: string): boolean {
  return value !== "." && value !== ".." && !/[\/\\\0]/.test(value);
}

/** Directory of a SKILL.md path; "" for a SKILL.md at the repository root */
export function skillDirOf(path: string): string {
  return path.replace(/(^|\/)SKILL\.md$/, "");
}

/** Short skill name in a namespace: the skill's directory, or the repository for a root skill */
export function skillSlugOf(directoryPath: string, repoName: string): string {
  return directoryPath.split("/").filter(Boolean).pop() || repoName;
}

/** GitHub tree URL of a skill directory; a root skill points at the branch itself */
export function skillSourceUrl(repoUrl: string, branch: string, directoryPath: string): string {
  return directoryPath ? `${repoUrl}/tree/${branch}/${directoryPath}` : `${repoUrl}/tree/${branch}`;
}

/** Fallback for frontmatter that isn't valid YAML, such as an unquoted description containing ": " */
function parseKeyValueLines(yamlContent: string): Record<string, unknown> {
  const frontmatter: Record<string, unknown> = {};
  for (const line of yamlContent.split("\n")) {
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match) {
      const [, key, value] = match;
      frontmatter[key] = value.replace(/^["']|["']$/g, "").trim();
    }
  }
  return frontmatter;
}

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
    const frontmatterMatch = content.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/);

    if (!frontmatterMatch) {
      console.warn(
        `No YAML frontmatter found in SKILL.md from ${repoFullName}`,
      );
      return null;
    }

    const yamlContent = frontmatterMatch[1];

    // A real YAML parser resolves block scalars like `description: >-`.
    // Many SKILL.md files aren't strict YAML, so fall back to plain `key: value` lines.
    let frontmatter: Record<string, unknown>;
    try {
      // The failsafe schema keeps every scalar a string, so `version: 1.0` stays "1.0"
      const parsed = parseYaml(yamlContent, { schema: "failsafe" });
      frontmatter = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : parseKeyValueLines(yamlContent);
    } catch {
      frontmatter = parseKeyValueLines(yamlContent);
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
  // Build namespace: @owner/repo/skillName
  const namespace = `@${repoOwner}/${repoName}/${skillSlugOf(directoryPath, repoName)}`;

  // Build source URL (GitHub tree URL to skill directory)
  const sourceUrl = skillSourceUrl(repoUrl, defaultBranch, directoryPath);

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