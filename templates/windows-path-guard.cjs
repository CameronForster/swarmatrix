// Native JSON/path handling for Claude hooks on Windows. Executed by Bun.
const fs = require("node:fs");
const path = require("node:path");

function nativePath(value) {
	return value.replace(/^\/([a-z])\//i, "$1:/");
}

function canonical(value) {
	const full = path.resolve(nativePath(value));
	let ancestor = full;
	const suffix = [];
	while (!fs.existsSync(ancestor)) {
		const parent = path.dirname(ancestor);
		if (parent === ancestor) break;
		suffix.unshift(path.basename(ancestor));
		ancestor = parent;
	}
	return path.resolve(fs.realpathSync(ancestor), ...suffix).toLowerCase();
}

function within(root, value) {
	const relative = path.relative(canonical(root), canonical(path.resolve(root, nativePath(value))));
	return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function evaluate(input, env, mode) {
	if (!env.OVERSTORY_AGENT_NAME || !env.OVERSTORY_WORKTREE_PATH) return null;
	const root = env.OVERSTORY_WORKTREE_PATH;
	const toolInput = input.tool_input ?? {};
	if (mode === "file") {
		const target = toolInput.file_path ?? toolInput.notebook_path;
		if (typeof target === "string" && !within(root, target)) {
			return "Path boundary violation: file is outside your assigned worktree.";
		}
		return null;
	}
	const command = toolInput.command;
	if (typeof command !== "string") return null;
	// Match the existing Bash guard's file-modifying operations, including redirects.
	if (
		!/\b(sed\s+(?:-i|--in-place)|cp|mv|rm|mkdir|rmdir|touch|tee|install|rsync|chmod|truncate)\b|>{1,2}/i.test(
			command,
		)
	)
		return null;
	// Preserve quoted paths containing spaces. This remains an advisory shell guard:
	// variable expansion and paths calculated by a child program cannot be inferred.
	const tokens = command.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;|<>]+/g) ?? [];
	for (const token of tokens) {
		const value = token.replace(/^['"]|['"]$/g, "");
		if (!/^(?:[a-z]:[\\/]|\\\\|\/)/i.test(value)) continue;
		if (/^\/dev\/(?:null|stdout|stderr)$/.test(value)) continue;
		if (!within(root, value))
			return "Bash path boundary violation: command targets a path outside your worktree.";
	}
	return null;
}

module.exports = { evaluate, within };

if (require.main === module) {
	try {
		const input = JSON.parse(fs.readFileSync(0, "utf8"));
		const reason = evaluate(input, process.env, process.argv[2]);
		if (reason) console.log(JSON.stringify({ decision: "block", reason }));
	} catch (error) {
		console.log(
			JSON.stringify({
				decision: "block",
				reason: `Cannot validate Windows worktree path: ${error.message}`,
			}),
		);
	}
}
