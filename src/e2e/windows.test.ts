/** Native Windows integration; no model calls, credentials, or tmux. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deployHooks } from "../agents/hooks-deployer.ts";
import { resolveUiDistPath } from "../commands/serve.ts";
import { resolveUseHeadless } from "../commands/sling.ts";
import { DEFAULT_CONFIG, loadConfig, resolveProjectRoot } from "../config.ts";
import { runQualityGates } from "../insights/quality-gates.ts";
import { findGitBash, IS_WINDOWS, samePath } from "../utils/platform.ts";
import { createWorktree, removeWorktree } from "../worktree/manager.ts";
import { spawnHeadlessAgent } from "../worktree/process.ts";

describe.skipIf(!IS_WINDOWS)("native Windows workflow", () => {
	let root: string;
	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "overstory Windows integration "));
	});
	afterAll(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	});

	test("Windows selects headless even for older configs and explains unsupported runtimes", () => {
		expect(
			resolveUseHeadless({ id: "claude", buildDirectSpawn: () => [] }, undefined, DEFAULT_CONFIG),
		).toBe(true);
		expect(() => resolveUseHeadless({ id: "codex" }, undefined, DEFAULT_CONFIG)).toThrow(
			"native Windows",
		);
		expect(() =>
			resolveUseHeadless({ id: "claude", buildDirectSpawn: () => [] }, false, DEFAULT_CONFIG),
		).toThrow("--no-headless");
	});

	test("package UI paths are native paths, not percent-encoded file URLs", () => {
		const expected = fileURLToPath(new URL("../../ui/dist", import.meta.url));
		expect(resolveUiDistPath(join(root, "external project"), () => false)).toBe(expected);
	});

	test("config names and worktree roots handle backslashes and spaces", async () => {
		const project = join(root, "project with spaces");
		await mkdir(join(project, ".overstory"), { recursive: true });
		await writeFile(
			join(project, ".overstory", "config.yaml"),
			"project:\n  canonicalBranch: main\n",
		);
		const config = await loadConfig(project);
		expect(config.project.name).toBe("project with spaces");
		expect(await resolveProjectRoot(join(project, ".overstory", "worktrees", "builder"))).toBe(
			project,
		);
	});

	test("worktree manager creates and removes a native Git worktree", async () => {
		const repo = join(root, "Git repository");
		await mkdir(repo);
		const git = (...args: string[]): void => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: repo,
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
		};
		git("init", "-b", "main");
		await writeFile(join(repo, "README.md"), "Windows test\n");
		git("add", "README.md");
		git(
			"-c",
			"user.name=Windows Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-m",
			"initial",
		);
		const result = await createWorktree({
			repoRoot: repo,
			baseDir: join(repo, ".overstory", "worktrees"),
			agentName: "builder",
			baseBranch: "main",
			taskId: "windows",
		});
		expect(samePath(result.path, join(repo, ".overstory", "worktrees", "builder"))).toBe(true);
		await removeWorktree(repo, result.path);
	}, 20_000);

	test("headless subprocess exchanges stdin/stdout without a terminal", async () => {
		const proc = await spawnHeadlessAgent(
			[
				process.execPath,
				"-e",
				'process.stdin.once("data", data => { console.log(data.toString()); process.exit(0); });',
			],
			{ cwd: root, env: process.env as Record<string, string> },
		);
		await proc.stdin.write("Windows input with spaces\n");
		expect(await new Response(proc.stdout).text()).toContain("Windows input with spaces");
	});

	test("generated hooks parse JSON and enforce Windows worktree paths", async () => {
		const worktree = join(root, "hook worktree");
		await mkdir(worktree);
		await deployHooks(worktree, "builder", "builder", [], true);
		const config = await Bun.file(join(worktree, ".claude", "settings.local.json")).json();
		const guard = config.hooks.PreToolUse.find(
			(entry: { matcher: string }) => entry.matcher === "Write",
		).hooks[0].command;
		const bash = findGitBash();
		if (!bash) throw new Error("Git Bash not found");
		for (const [path, blocked] of [
			[join(worktree, "inside.ts"), false],
			[resolve(worktree, "..", "outside.ts"), true],
		] as const) {
			const proc = Bun.spawn([bash, "-c", guard], {
				cwd: worktree,
				env: { ...process.env, OVERSTORY_AGENT_NAME: "builder", OVERSTORY_WORKTREE_PATH: worktree },
				stdin: new Blob([JSON.stringify({ tool_input: { file_path: path } })]),
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
			const output = await new Response(proc.stdout).text();
			expect(await proc.exited).toBe(0);
			expect(output.includes('"block"')).toBe(blocked);
		}
	}, 20_000);

	test("quality gates preserve quoted Windows executable paths", async () => {
		const result = await runQualityGates(
			[{ name: "version", command: `"${process.execPath}" --version`, description: "check Bun" }],
			root,
		);
		expect(result?.status).toBe("success");
	});
});
