import { dirname, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import type { ClientConfig, InstallScope } from "../types.js";

export const getInstallDir = (
	config: ClientConfig,
	scope: InstallScope,
): string => {
	if (scope === "global" && !config.globalDir) {
		// Fallback to local for clients that don't support global
		return config.localDir;
	}
	return scope === "global" ? config.globalDir! : config.localDir;
};

/**
 * Directory a skill installs into. The name comes from the registry, so reject anything
 * that isn't a single path segment: a name like "../../x" would install, and on a failed
 * validation delete, outside the skills directory.
 */
export const getSkillPath = (
	config: ClientConfig,
	scope: InstallScope,
	skillName: string,
): string => {
	const installDir = resolve(getInstallDir(config, scope));
	const skillPath = resolve(installDir, skillName);
	if (
		!skillName ||
		/[\\/\0]/.test(skillName) ||
		dirname(skillPath) !== installDir
	) {
		throw new Error(`Invalid skill name: ${JSON.stringify(skillName)}`);
	}
	return skillPath;
};

export const ensureDirectoryExists = async (path: string): Promise<void> => {
	await mkdir(path, { recursive: true });
};
