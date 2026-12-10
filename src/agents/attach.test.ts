/**
 * Tests for "open in terminal". Real temp dirs; the console launch and process
 * lookup are injected because opening real windows on a developer machine is
 * not acceptable in a test run. One test runs the generated quoting through a
 * real cmd.exe (no window) on Windows.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError } from "../errors.ts";
import type { AgentRuntime } from "../runtimes/types.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { AgentSession, ResolvedModel } from "../types.ts";
import { buildAttachScript, buildStartCommand, openAgentTerminal } from "./attach.ts";
import { readAttached } from "./turn-queue.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ov-attach-"));
});

afterEach(async () => {
	await cleanupTempDir(dir);
});

function session(overrides: Partial<AgentSession> = {}): AgentSession {
	return {
		id: "s-1",
		agentName: "builder-1",
		capability: "builder",
		worktreePath: "C:\\proj\\.overstory\\worktrees\\builder-1",
		branchName: "b",
		taskId: "task-1",
		tmuxSession: "",
		state: "between_turns",
		pid: null,
		parentAgent: "lead-1",
		depth: 2,
		runId: "run-1",
		startedAt: "",
		lastActivity: "",
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
		claudeSessionId: "0f1e2d3c-sess-abc",
		...overrides,
	};
}

interface Calls {
	launches: string[];
	envs: Array<Record<string, string>>;
}

function ctx(calls: Calls, extra: Record<string, unknown> = {}) {
	return {
		overstoryDir: dir,
		projectRoot: "C:\\proj",
		runtime: {
			buildEnv: () => ({ ANTHROPIC_MODEL: "opus", ANTHROPIC_AUTH_TOKEN: "secret-token" }),
		} as unknown as AgentRuntime,
		resolvedModel: { model: "opus" } as ResolvedModel,
		isWindows: true,
		launch: async (scriptPath: string, _title: string, env: Record<string, string>) => {
			calls.launches.push(scriptPath);
			calls.envs.push(env);
		},
		findInteractivePid: async () => 4321,
		isAlive: () => false,
		claudeCommand: () => ["C:\\npm\\claude.exe"],
		settleMs: 0,
		sleep: async () => {},
		...extra,
	};
}

const fresh = (): Calls => ({ launches: [], envs: [] });

describe("openAgentTerminal", () => {
	test("launches claude --resume in the worktree with the agent env, and holds the agent", async () => {
		const calls = fresh();
		const result = await openAgentTerminal(session(), ctx(calls));
		expect(calls.launches).toEqual([result.scriptPath]);
		const script = readFileSync(result.scriptPath, "utf8");
		expect(script).toContain('cd /d "C:\\proj\\.overstory\\worktrees\\builder-1"');
		expect(script).toContain('"C:\\npm\\claude.exe" --resume 0f1e2d3c-sess-abc');
		expect(calls.envs[0]).toEqual(
			expect.objectContaining({
				OVERSTORY_AGENT_NAME: "builder-1",
				OVERSTORY_TASK_ID: "task-1",
				ANTHROPIC_MODEL: "opus",
			}),
		);
		expect(readAttached(dir, "builder-1")?.sessionId).toBe("0f1e2d3c-sess-abc");
	});

	test("never writes provider credentials into the launcher file", async () => {
		const calls = fresh();
		const result = await openAgentTerminal(session(), ctx(calls));
		const script = readFileSync(result.scriptPath, "utf8");
		expect(script).not.toContain("secret-token");
		expect(script).not.toContain("set ");
		expect(calls.envs[0]?.ANTHROPIC_AUTH_TOKEN).toBe("secret-token");
	});

	test("keeps the whole resolved command (runtime + script shims)", async () => {
		const calls = fresh();
		const result = await openAgentTerminal(
			session(),
			ctx(calls, {
				claudeCommand: () => ["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\cli.js"],
			}),
		);
		expect(readFileSync(result.scriptPath, "utf8")).toContain(
			'"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\cli.js" --resume',
		);
	});

	test("refuses the coordinator, agents without a session, and agents mid-turn", async () => {
		const calls = fresh();
		await expect(
			openAgentTerminal(session({ capability: "coordinator" }), ctx(calls)),
		).rejects.toThrow(/dashboard chat/);
		await expect(openAgentTerminal(session({ claudeSessionId: null }), ctx(calls))).rejects.toThrow(
			/not finished starting/,
		);

		mkdirSync(join(dir, "agents", "builder-1"), { recursive: true });
		writeFileSync(join(dir, "agents", "builder-1", "turn.pid"), "777\n");
		await expect(
			openAgentTerminal(session(), ctx(calls, { isAlive: (pid: number) => pid === 777 })),
		).rejects.toBeInstanceOf(AgentError);
		expect(calls.launches).toEqual([]);
		expect(readAttached(dir, "builder-1")).toBeNull();
	});

	test("refuses names that would be unsafe in a command line, without claiming the agent", async () => {
		const calls = fresh();
		await expect(
			openAgentTerminal(session({ agentName: "a&calc" }), ctx(calls)),
		).rejects.toBeInstanceOf(AgentError);
		await expect(
			openAgentTerminal(session({ claudeSessionId: "x & calc" }), ctx(calls)),
		).rejects.toBeInstanceOf(AgentError);
		expect(calls.launches).toEqual([]);
		expect(readAttached(dir, "a&calc")).toBeNull();
	});

	test("backs off if a turn starts while it claims the agent", async () => {
		const calls = fresh();
		let checks = 0;
		const isAlive = (pid: number) => pid === 777 && checks++ > 0;
		mkdirSync(join(dir, "agents", "builder-1"), { recursive: true });
		writeFileSync(join(dir, "agents", "builder-1", "turn.pid"), "777\n");
		await expect(openAgentTerminal(session(), ctx(calls, { isAlive }))).rejects.toThrow(
			/just started a turn/,
		);
		expect(readAttached(dir, "builder-1")).toBeNull();
		expect(calls.launches).toEqual([]);
	});

	test("is Windows-only", async () => {
		await expect(openAgentTerminal(session(), ctx(fresh(), { isWindows: false }))).rejects.toThrow(
			/tmux attach/,
		);
	});
});

describe("launcher quoting", () => {
	test("paths with &, ( and spaces stay inside quotes; percent signs are escaped", () => {
		const script = buildAttachScript({
			agentName: "builder-1",
			sessionId: "abc-123",
			worktreePath: "C:\\R&D (x)\\100% done\\wt",
			claudeCommand: ["C:\\npm\\claude.exe"],
		});
		expect(script).toContain('cd /d "C:\\R&D (x)\\100%% done\\wt" ||');
		expect(() =>
			buildAttachScript({
				agentName: "builder-1",
				sessionId: "abc-123",
				worktreePath: 'C:\\a"b',
				claudeCommand: ["claude.exe"],
			}),
		).toThrow();
	});

	test("the start command doubles the quotes around the script path", () => {
		expect(buildStartCommand("C:\\R&D\\attach.cmd", "ov builder-1")).toBe(
			'start "ov builder-1" cmd.exe /k ""C:\\R&D\\attach.cmd""',
		);
		expect(() => buildStartCommand("C:\\x\\attach.cmd", "ov a&b")).toThrow();
	});

	test.if(process.platform === "win32")(
		"cmd.exe really runs a script in a folder named with & (no window)",
		() => {
			const folder = join(dir, "R&D (q)");
			mkdirSync(folder, { recursive: true });
			const scriptPath = join(folder, "probe.cmd");
			writeFileSync(scriptPath, "@echo off\r\necho probe-ran\r\n");
			// Same quoting as buildStartCommand, minus `start` so no window opens.
			const run = spawnSync("cmd.exe", ["/d", "/c", `""${scriptPath}""`], {
				windowsVerbatimArguments: true,
				encoding: "utf8",
			});
			expect(run.stdout).toContain("probe-ran");
			expect(run.stderr ?? "").not.toContain("is not recognized");
		},
	);
});
