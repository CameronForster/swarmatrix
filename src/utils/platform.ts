/** Native Windows support. Keep argv arrays intact; never interpolate prompts into cmd.exe. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const IS_WINDOWS = process.platform === "win32";

export function samePath(a: string, b: string): boolean {
	const normalize = (path: string): string => {
		const normalized = resolve(path);
		return IS_WINDOWS ? normalized.toLowerCase() : normalized;
	};
	return normalize(a) === normalize(b);
}

/**
 * Read PATH the way a child process will see it. Windows env names are case-insensitive, and
 * `{ ...process.env, PATH }` keeps the inherited `Path` too. Node's child_process passes only
 * the lexicographically first spelling, so this mirrors that choice.
 */
function readPath(env: NodeJS.ProcessEnv): string {
	const key = Object.keys(env)
		.filter((name) => name.toLowerCase() === "path")
		.sort()[0];
	return key ? (env[key] ?? "") : "";
}

/** Locate an executable without Unix `which` or a shell. */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
	const directories =
		name.includes("/") || name.includes("\\")
			? [""]
			: readPath(env).split(delimiter).filter(Boolean);
	const extensions = IS_WINDOWS && !extname(name) ? [".exe", ".com", ".cmd", ".bat", ""] : [""];
	for (const directory of directories) {
		for (const extension of extensions) {
			const candidate = directory
				? join(directory.replace(/^"|"$/g, ""), name + extension)
				: resolve(name + extension);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

/** Resolve standard npm .cmd launchers to their real entry point, avoiding shell quoting. */
export function resolveCommand(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const [command, ...args] = argv;
	if (!command || !IS_WINDOWS) return [...argv];
	if (command === "ov" || command === "overstory") {
		return [process.execPath, fileURLToPath(new URL("../index.ts", import.meta.url)), ...args];
	}
	const executable = findExecutable(command, env);
	if (!executable) return [...argv];
	if (!/\.(cmd|bat)$/i.test(executable)) return [executable, ...args];
	const source = readFileSync(executable, "utf8");
	const targets = [...source.matchAll(/"%dp0%[\\/]([^"\r\n]+\.(?:exe|[cm]?js|ts))"/gi)];
	const target = targets.at(-1)?.[1];
	if (!target) {
		throw new Error(
			`Cannot launch ${executable} directly. Install a native executable or a standard npm CLI shim.`,
		);
	}
	const entry = resolve(dirname(executable), target);
	if (/\.exe$/i.test(entry)) return [entry, ...args];
	const shebang = readFileSync(entry, "utf8").split("\n", 1)[0] ?? "";
	const runtime =
		/\bbun\b/.test(shebang) || entry.endsWith(".ts")
			? process.execPath
			: findExecutable("node", env);
	if (!runtime) throw new Error(`Node.js is required to run ${entry}`);
	return [runtime, entry, ...args];
}

/** Git Bash is a Windows executable; this never selects WSL's bash.exe. */
export function findGitBash(env: NodeJS.ProcessEnv = process.env): string | null {
	const git = findExecutable("git", env);
	const candidates = [
		env.CLAUDE_CODE_GIT_BASH_PATH,
		git ? resolve(dirname(git), "../bin/bash.exe") : undefined,
		git ? resolve(dirname(git), "bash.exe") : undefined,
		join(env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
		env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : undefined,
	];
	return candidates.find((path): path is string => !!path && existsSync(path)) ?? null;
}

export function prepareAgentEnv(env: Record<string, string>): Record<string, string> {
	if (!IS_WINDOWS) return env;
	const bash = findGitBash(env);
	if (!bash)
		throw new Error(
			"Windows agents require Git for Windows. Set CLAUDE_CODE_GIT_BASH_PATH to its bin\\bash.exe.",
		);
	const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
	const path = [
		dirname(process.execPath),
		join(packageRoot, "bin"),
		join(packageRoot, "node_modules", ".bin"),
		...readPath(env).split(delimiter),
	].filter(Boolean);
	// Drop every spelling of PATH so the child receives exactly one, unambiguous value.
	const rest = Object.fromEntries(
		Object.entries(env).filter(([key]) => key.toLowerCase() !== "path"),
	);
	return { ...rest, PATH: path.join(delimiter), CLAUDE_CODE_GIT_BASH_PATH: bash };
}

/**
 * Home directory for locating ~/.claude. Windows shells usually leave HOME unset
 * (Git Bash sets it), so fall back to the user profile there. Unix keeps reading HOME.
 */
export function homeDirectory(): string {
	return process.env.HOME ?? (IS_WINDOWS ? homedir() : "");
}

/**
 * Claude Code's ~/.claude/projects/<key> directory name for a project root. On Windows
 * Claude Code replaces every non-alphanumeric character: C:\a b -> C--a-b.
 */
export function claudeProjectKey(projectRoot: string): string {
	return IS_WINDOWS ? projectRoot.replace(/[^a-zA-Z0-9]/g, "-") : projectRoot.replace(/\//g, "-");
}

/** Convert Git Bash's /c/... paths before comparing them with native Windows paths. */
export function windowsPath(path: string): string {
	return path.replace(/^\/([a-z])\//i, "$1:/");
}
