import { describe, expect, test } from "bun:test";
import { parseSkillMd, skillDirOf, transformToDbSkill } from "./skill-parser.ts";

const skillMd = (frontmatter: string) => `---\n${frontmatter}\n---\n\n# Body\n`;

describe("parseSkillMd", () => {
  test("resolves folded YAML descriptions instead of storing the marker", () => {
    const parsed = parseSkillMd(
      skillMd("name: pdf\ndescription: >-\n  Extract text\n  from PDFs.\nversion: 1.0"),
      "o/r",
    );
    expect(parsed?.description).toBe("Extract text from PDFs.");
    expect(parsed?.version).toBe("1.0");
  });

  test("still reads frontmatter that isn't strict YAML", () => {
    // "Use when: ..." is a second mapping on one line, which a YAML parser rejects
    const parsed = parseSkillMd(
      skillMd("name: review\ndescription: Use when: the user asks for a review"),
      "o/r",
    );
    expect(parsed?.description).toBe("Use when: the user asks for a review");
  });

  test("keeps non-ASCII text and CRLF line endings", () => {
    const parsed = parseSkillMd("---\r\nname: café\r\ndescription: 中文 skill\r\n---\r\n", "o/r");
    expect(parsed).toMatchObject({ name: "café", description: "中文 skill" });
  });

  test("rejects names installers can't use as a directory", () => {
    for (const name of ["../../victim", "a/b", "..", "."]) {
      expect(parseSkillMd(skillMd(`name: "${name}"\ndescription: x`), "o/r")).toBeNull();
    }
  });
});

describe("transformToDbSkill", () => {
  const frontmatter = { name: "x", description: "d" };

  test("a SKILL.md at the repository root points at the branch and is named after the repo", () => {
    const dir = skillDirOf("SKILL.md");
    const skill = transformToDbSkill(frontmatter, "o", "repo", dir, "https://github.com/o/repo", 0, "raw", "dev");
    expect(skill.namespace).toBe("@o/repo/repo");
    expect(skill.sourceUrl).toBe("https://github.com/o/repo/tree/dev");
  });

  test("a nested SKILL.md keeps its directory", () => {
    const dir = skillDirOf("skills/pdf/SKILL.md");
    const skill = transformToDbSkill(frontmatter, "o", "repo", dir, "https://github.com/o/repo", 0, "raw", "main");
    expect(skill.namespace).toBe("@o/repo/pdf");
    expect(skill.sourceUrl).toBe("https://github.com/o/repo/tree/main/skills/pdf");
  });
});

test("discovery lists only files named exactly SKILL.md", async () => {
  const { filterSkillFiles } = await import("./discover.ts");
  const paths = ["SKILL.md", "skills/pdf/SKILL.md", "skills/pdf/OLD_SKILL.md", "MY-SKILL.md", "docs/SKILL.md.bak"];
  const refs = filterSkillFiles({
    repoFullName: "a/r",
    repoHtmlUrl: "https://github.com/a/r",
    files: paths.map((path) => ({ path, type: "blob" })),
  } as any);
  expect(refs.map((r) => r.path)).toEqual(["SKILL.md", "skills/pdf/SKILL.md"]);
});
