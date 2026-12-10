import { describe, expect, test } from "bun:test";
import { isAgentProcess, processCommandLine, processInfo } from "./process-identity.ts";

const HEADLESS =
	'"C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" -p --output-format stream-json --input-format stream-json --verbose --permission-mode bypassPermissions';

function deps(commandLine: string, startedAt: Date | null = null) {
	return { isAlive: () => true, info: async () => ({ commandLine, startedAt }) };
}

describe("isAgentProcess", () => {
	test("accepts the headless Claude Code processes Overstory spawns", async () => {
		expect(await isAgentProcess(123, {}, deps(HEADLESS))).toBe(true);
		expect(
			await isAgentProcess(
				123,
				{},
				deps("/usr/local/bin/claude -p --output-format stream-json --resume abc"),
			),
		).toBe(true);
		expect(
			await isAgentProcess(
				123,
				{},
				deps(
					"node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -p --output-format stream-json",
				),
			),
		).toBe(true);
	});

	test("never matches the operator's own Claude programs", async () => {
		for (const cmd of [
			// interactive Claude Code (this is what "Open in terminal" runs too)
			'"C:\\npm\\claude-code\\bin\\claude.exe" --resume abc --permission-mode bypassPermissions',
			'"C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"',
			// Claude desktop app and its helpers
			'"C:\\Users\\me\\AppData\\Local\\AnthropicClaude\\app-1.0.0\\claude.exe" --type=renderer',
			// an MCP server with a .claude path in its arguments
			"node C:\\Users\\me\\.claude\\mcp\\server.js --stdio",
			"C:\\Program Files\\Mozilla Firefox\\firefox.exe",
		]) {
			expect(await isAgentProcess(123, {}, deps(cmd))).toBe(false);
		}
	});

	test("rejects a process created well after the agent started (PID reused)", async () => {
		const recorded = new Date("2026-12-04T02:52:23.000Z");
		expect(
			await isAgentProcess(
				123,
				{ startedBefore: recorded },
				deps(HEADLESS, new Date("2026-12-06T09:00:00.000Z")),
			),
		).toBe(false);
		expect(
			await isAgentProcess(
				123,
				{ startedBefore: recorded },
				deps(HEADLESS, new Date("2026-12-04T02:52:22.500Z")),
			),
		).toBe(true);
	});

	test("rejects dead or unreadable PIDs without guessing", async () => {
		let looked = false;
		expect(
			await isAgentProcess(
				123,
				{},
				{
					isAlive: () => false,
					info: async () => {
						looked = true;
						return { commandLine: HEADLESS, startedAt: null };
					},
				},
			),
		).toBe(false);
		expect(looked).toBe(false);
		expect(await isAgentProcess(123, {}, { isAlive: () => true, info: async () => null })).toBe(
			false,
		);
	});
});

describe("processInfo", () => {
	test("reads this test process's own command line and start time", async () => {
		const info = await processInfo(process.pid);
		expect(info).not.toBeNull();
		expect((await processCommandLine(process.pid))?.toLowerCase()).toContain("bun");
		if (process.platform === "win32") {
			expect(info?.startedAt).toBeInstanceOf(Date);
			expect(Date.now() - (info?.startedAt?.getTime() ?? 0)).toBeLessThan(10 * 60_000);
		}
	});
});
