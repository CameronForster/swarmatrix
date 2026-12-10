import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	findExecutable,
	findGitBash,
	IS_WINDOWS,
	prepareAgentEnv,
	resolveCommand,
	samePath,
} from "../src/utils/platform.ts";
import {
	descendantPids,
	killWindowsProcessTree,
	readWindowsProcesses,
} from "../src/utils/windows-process.ts";

const require = createRequire(import.meta.url);
const { evaluate, within: isWithinWindowsPath } = require("../templates/windows-path-guard.cjs");
const temp = mkdtempSync(join(tmpdir(), "overstory windows checks "));
after(() => rmSync(temp, { recursive: true, force: true }));

test("process descendants are deepest-first and cycle-safe", () => {
	assert.deepEqual(
		descendantPids(
			[
				{ pid: 2, parentPid: 1, command: "" },
				{ pid: 3, parentPid: 2, command: "" },
				{ pid: 1, parentPid: 3, command: "" },
				{ pid: 7, parentPid: 9, command: "" },
			],
			1,
		),
		[3, 2],
	);
});

test("native paths, slash variants and case compare consistently", { skip: !IS_WINDOWS }, () => {
	assert.equal(samePath(temp, temp.replaceAll("\\", "/").toUpperCase()), true);
	assert.equal(isWithinWindowsPath(temp, join(temp, "sub folder", "file.ts")), true);
	assert.equal(isWithinWindowsPath(temp, join(temp, "..", "outside.ts")), false);
	assert.equal(isWithinWindowsPath(temp, `${temp}-sibling/file.ts`), false);
});

test(
	"npm shims resolve to argv without interpreting prompt metacharacters",
	{ skip: !IS_WINDOWS },
	() => {
		const shimDir = join(temp, "npm bin");
		const entryDir = join(shimDir, "node_modules", "test-cli");
		mkdirSync(entryDir, { recursive: true });
		const entry = join(entryDir, "index.js");
		writeFileSync(
			entry,
			"#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n",
		);
		writeFileSync(
			join(shimDir, "fixture.cmd"),
			'@ECHO off\n"%_prog%" "%dp0%\\node_modules\\test-cli\\index.js" %*\n',
		);
		const env = { ...process.env, PATH: `${shimDir};${process.env.PATH}` };
		const prompt = 'spaces & echo INJECTED | > file $(whoami) `test` %PATH% "quoted"';
		const argv = resolveCommand(["fixture", prompt], env);
		assert.equal(argv[1], entry);
		const result = spawnSync(argv[0], argv.slice(1), { env, encoding: "utf8", windowsHide: true });
		assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), [prompt]);
	},
);

test("native npm exe shims and executable lookup support spaces", { skip: !IS_WINDOWS }, () => {
	const shimDir = join(temp, "native bin");
	mkdirSync(shimDir, { recursive: true });
	writeFileSync(join(shimDir, "native.cmd"), '"%dp0%\\node_modules\\package\\agent.exe" %*\n');
	assert.equal(
		resolveCommand([join(shimDir, "native.cmd"), "--version"])[0],
		join(shimDir, "node_modules", "package", "agent.exe"),
	);
	assert.ok(findExecutable("node"));
	assert.ok(findGitBash(), "Git for Windows is required for the Windows workflow");
});

test(
	"Path and PATH variants resolve like Node and collapse to one PATH for agents",
	{ skip: !IS_WINDOWS },
	() => {
		// Spreading process.env on Windows keeps its "Path" key; adding PATH creates a second spelling.
		const fresh = join(temp, "fresh bin");
		mkdirSync(fresh, { recursive: true });
		writeFileSync(join(fresh, "only-fresh.exe"), "");
		const env = {
			Path: join(temp, "stale bin"),
			PATH: fresh,
			CLAUDE_CODE_GIT_BASH_PATH: findGitBash() ?? "",
		};
		assert.equal(findExecutable("only-fresh", env), join(fresh, "only-fresh.exe"));
		const agentEnv = prepareAgentEnv(env);
		assert.deepEqual(
			Object.keys(agentEnv).filter((key) => key.toLowerCase() === "path"),
			["PATH"],
		);
		const entries = agentEnv.PATH.split(";");
		assert.ok(entries.includes(fresh), "the PATH spelling a child process would receive is kept");
		assert.ok(!entries.includes(env.Path), "the shadowed Path spelling is dropped");
		assert.ok(!entries.includes(""), "no empty PATH entries");
	},
);

test(
	"npm command argument resolution preserves prompt text literally",
	{ skip: !IS_WINDOWS },
	() => {
		const shim = join(temp, "literal.cmd");
		writeFileSync(shim, '"%dp0%\\node_modules\\package\\agent.exe" %*\n');
		const prompt = 'space & | > $(whoami) `test` %PATH% "quoted"';
		assert.deepEqual(resolveCommand([shim, "--prompt", prompt]).slice(1), ["--prompt", prompt]);
	},
);

test(
	"JSON path guard allows Windows writes and rejects traversal, siblings and junctions",
	{ skip: !IS_WINDOWS },
	() => {
		const root = join(temp, "worktree");
		const outside = join(temp, "outside");
		mkdirSync(root, { recursive: true });
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(root, "junction"), "junction");
		const env = { OVERSTORY_AGENT_NAME: "builder", OVERSTORY_WORKTREE_PATH: root };
		const check = (file_path) => evaluate({ tool_input: { file_path } }, env, "file");
		assert.equal(check(join(root, "with spaces", "new.ts")), null);
		assert.equal(check("relative.ts"), null);
		assert.match(check(join(root, "..", "outside", "file.ts")), /boundary/);
		assert.match(check(join(root, "junction", "file.ts")), /boundary/);
		assert.match(
			evaluate(
				{ tool_input: { command: `cp "${join(outside, "file name.ts")}" "${root}"` } },
				env,
				"bash",
			),
			/boundary/,
		);
		assert.equal(evaluate({ tool_input: { command: `git status` } }, env, "bash"), null);
	},
);

test(
	"Git worktree registration round-trips native paths containing spaces",
	{ skip: !IS_WINDOWS },
	() => {
		const repo = join(temp, "git project");
		mkdirSync(repo);
		const git = (args) => {
			const result = spawnSync("git", ["-C", repo, ...args], {
				encoding: "utf8",
				windowsHide: true,
			});
			assert.equal(result.status, 0, result.error?.message ?? result.stderr);
			return result.stdout;
		};
		git(["init", "-b", "main"]);
		git([
			"-c",
			"user.name=Windows Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"--allow-empty",
			"-m",
			"test",
		]);
		const worktree = join(temp, "agent worktree");
		git(["worktree", "add", "-b", "worker", worktree]);
		const entries = git(["worktree", "list", "--porcelain"])
			.split("\n")
			.filter((line) => line.startsWith("worktree "))
			.map((line) => line.slice(9));
		assert.ok(entries.some((entry) => samePath(entry, worktree)));
		git(["worktree", "remove", worktree]);
	},
);

test(
	"process tree termination kills a test child and its grandchild",
	{ skip: !IS_WINDOWS, timeout: 20000 },
	async () => {
		const script = join(temp, "parent.cjs");
		writeFileSync(
			script,
			`const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true}); console.log(child.pid); setInterval(()=>{},1000);`,
		);
		const child = spawn(process.execPath, [script], {
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		let grandchild;
		try {
			grandchild = await new Promise((resolve, reject) => {
				child.once("error", reject);
				child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
			});
			assert.ok(Number.isSafeInteger(grandchild) && grandchild > 0);
			await killWindowsProcessTree(child.pid);
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.throws(() => process.kill(grandchild, 0));
		} finally {
			child.kill();
			if (grandchild) {
				try {
					process.kill(grandchild);
				} catch {}
			}
		}
		await assert.rejects(killWindowsProcessTree(process.pid), /Refusing/);
		await assert.rejects(killWindowsProcessTree(-1), /Refusing/);
	},
);

test(
	"Windows process table contains this process",
	{ skip: !IS_WINDOWS, timeout: 20000 },
	async () => {
		const rows = await readWindowsProcesses();
		assert.ok(rows.some((row) => row.pid === process.pid));
	},
);
