/** Deterministic regression gate. Uses fixtures, never real AI model calls. */
import { delimiter, dirname } from "node:path";
import { prepareAgentEnv } from "../src/utils/platform.ts";

const env = prepareAgentEnv({
	...process.env,
	PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
});
const suites = [
	...(process.argv.includes("--core")
		? []
		: [
				["node", "--test", "scripts/windows-platform.test.mjs"],
				[process.execPath, "test", "src/e2e/windows.test.ts"],
				[
					process.execPath,
					"test",
					"src/commands/sling.test.ts",
					"--test-name-pattern",
					"queueFirstTurnForServe|jobs: slinging",
				],
				[process.execPath, "test", "src/agents/attach.test.ts"],
			]),
	[
		process.execPath,
		"test",
		"src/runs/control.test.ts",
		"src/runs/capacity.test.ts",
		"src/runs/routes.test.ts",
	],
	[
		process.execPath,
		"test",
		"src/watchdog/health.test.ts",
		"src/commands/serve/instance-lock.test.ts",
		"src/agents/turn-runner-dispatch.test.ts",
	],
	[
		process.execPath,
		"test",
		"src/agents/headless-mail-injector.test.ts",
		"src/agents/turn-queue.test.ts",
		"src/agents/turn-recovery.test.ts",
		"src/agents/persistent-supervisor.test.ts",
	],
	[
		process.execPath,
		"test",
		"src/commands/serve/agent-actions.test.ts",
		"src/commands/serve/coordinator-actions.test.ts",
		"src/commands/serve/agent-routes.test.ts",
		"src/commands/serve/cross-site.test.ts",
		"src/agents/stop-attached.test.ts",
	],
	[
		process.execPath,
		"test",
		"src/agents/guard-rules.test.ts",
		"ui/src/routes/agent/timeline.test.ts",
	],
	[
		process.execPath,
		"test",
		"src/runtimes/claude.test.ts",
		"--test-name-pattern",
		"buildDirectSpawn",
	],
];
for (const argv of suites) {
	const child = Bun.spawn(argv, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	const code = await child.exited;
	if (code !== 0) process.exit(code);
}
