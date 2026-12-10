import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { getSkillPath } from "./paths";

const config = { name: "Test", localDir: "/project/.agents/skills", globalDir: "/home/me/.agents/skills" };

describe("getSkillPath", () => {
	test("installs a skill into its own directory under the scope's skills directory", () => {
		expect(getSkillPath(config, "global", "pdf")).toBe(join("/home/me/.agents/skills", "pdf"));
		expect(getSkillPath(config, "local", "my skill.v2")).toBe(join("/project/.agents/skills", "my skill.v2"));
	});

	test("rejects registry names that would escape the skills directory", () => {
		for (const name of ["../../victim", "..", ".", "", "a/b", "a\\b", "/etc"]) {
			expect(() => getSkillPath(config, "global", name)).toThrow("Invalid skill name");
		}
	});
});
