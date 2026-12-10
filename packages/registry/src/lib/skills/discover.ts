import { GitHubClient, ListRepoFilesResult } from "../github.ts";
import type { SkillFileRef } from "./types.ts";

export type DiscoverSkillsResult = {
  repoFullName: string;
  repoHtmlUrl: string;
  defaultBranch: string;
  skills: SkillFileRef[];
  truncated: boolean;
};

export function filterSkillFiles(
  repoFiles: ListRepoFilesResult,
): SkillFileRef[] {
  return repoFiles.files
    // Exactly SKILL.md, at the root or in a directory; not OLD_SKILL.md
    .filter((f) => f.type === "blob" && /(^|\/)SKILL\.md$/.test(f.path))
    .map((f) => ({
      repoFullName: repoFiles.repoFullName,
      repoHtmlUrl: repoFiles.repoHtmlUrl,
      path: f.path,
    }));
}

export async function discoverSkillsInRepo(
  github: GitHubClient,
  repoFullName: string,
): Promise<DiscoverSkillsResult> {
  const repoFiles = await github.listRepoFiles(repoFullName);
  const skills = filterSkillFiles(repoFiles);

  return {
    repoFullName: repoFiles.repoFullName,
    repoHtmlUrl: repoFiles.repoHtmlUrl,
    defaultBranch: repoFiles.defaultBranch,
    skills,
    truncated: repoFiles.truncated,
  };
}
