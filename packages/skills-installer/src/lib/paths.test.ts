import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { getSkillPath } from "./paths";

// resolve() adds the drive letter on Windows, as getSkillPath does
const config = { name: "Test", localDir: resolve("/project/.agents/skills"), globalDir: resolve("/home/me/.agents/skills") };

describe("getSkillPath", () => {
	test("installs a skill into its own directory under the scope's skills directory", () => {
		expect(getSkillPath(config, "global", "pdf")).toBe(join(config.globalDir, "pdf"));
		expect(getSkillPath(config, "local", "my skill.v2")).toBe(join(config.localDir, "my skill.v2"));
	});

	test("rejects registry names that would escape the skills directory", () => {
		for (const name of ["../../victim", "..", ".", "", "a/b", "a\\b", "/etc"]) {
			expect(() => getSkillPath(config, "global", name)).toThrow("Invalid skill name");
		}
	});
});
