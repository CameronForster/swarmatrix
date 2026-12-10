import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findGitBash } from "../utils/platform.ts";

interface HookEntry {
	matcher: string;
	hooks: Array<{ type: string; command: string }>;
}

const quote = (value: string): string => `'${value.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;

/** Keep existing Bash policy rules, but execute them explicitly with Git for Windows. */
export async function prepareWindowsHooks(
	hooks: Record<string, HookEntry[]>,
	worktreePath: string,
): Promise<void> {
	const bash = findGitBash();
	if (!bash)
		throw new Error(
			"Windows hooks require Git for Windows. Set CLAUDE_CODE_GIT_BASH_PATH to bin\\bash.exe.",
		);
	const hookDir = join(worktreePath, ".claude", "overstory-hooks");
	await mkdir(hookDir, { recursive: true });
	await writeFile(join(hookDir, ".gitignore"), "*\n");
	const nativeGuard = join(hookDir, "windows-path-guard.cjs");
	await writeFile(
		nativeGuard,
		await readFile(new URL("../../templates/windows-path-guard.cjs", import.meta.url)),
	);
	let index = 0;
	for (const entries of Object.values(hooks)) {
		for (const entry of entries) {
			for (const hook of entry.hooks) {
				if (hook.command.includes("Path boundary violation:")) {
					hook.command = `${quote(process.execPath)} ${quote(nativeGuard)} file`;
					continue;
				}
				if (hook.command.includes("Bash path boundary violation:")) {
					hook.command = `${quote(process.execPath)} ${quote(nativeGuard)} bash`;
					continue;
				}
				const scriptPath = join(hookDir, `guard-${index++}.sh`);
				const prefix = [
					"#!/usr/bin/env bash",
					'if [ -n "$OVERSTORY_WORKTREE_PATH" ]; then export OVERSTORY_WORKTREE_PATH="$(cygpath -u "$OVERSTORY_WORKTREE_PATH")"; fi',
					'if [ -n "$OVERSTORY_PROJECT_ROOT" ]; then export OVERSTORY_PROJECT_ROOT="$(cygpath -u "$OVERSTORY_PROJECT_ROOT")"; fi',
				].join("\n");
				await writeFile(scriptPath, `${prefix}\n${hook.command}\n`);
				hook.command = `${quote(bash)} ${quote(scriptPath)}`;
			}
		}
	}
	// Existing shell policies cover Bash. Keep managed agents on that shell until
	// equivalent PowerShell command policy checks are implemented.
	const block = join(hookDir, "block-powershell.sh");
	await writeFile(
		block,
		`#!/usr/bin/env bash\n[ -z "$OVERSTORY_AGENT_NAME" ] && exit 0\nprintf '%s\\n' '{"decision":"block","reason":"Use Bash (Git for Windows) so Overstory shell guards apply."}'\n`,
	);
	const preToolUse = hooks.PreToolUse ?? [];
	preToolUse.unshift({
		matcher: "PowerShell|powershell|pwsh",
		hooks: [{ type: "command", command: `${quote(bash)} ${quote(block)}` }],
	});
	hooks.PreToolUse = preToolUse;
}
