import { spawn, spawnSync } from "node:child_process";

export interface WindowsProcess {
	pid: number;
	parentPid: number;
	command: string;
}

/** Use CIM, available in Windows PowerShell; WMIC is no longer installed on recent Windows. */
export async function readWindowsProcesses(): Promise<WindowsProcess[]> {
	const script =
		"[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
	return new Promise((resolve, reject) => {
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			windowsHide: true,
		});
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
		});
		child.stderr.resume();
		const timer = setTimeout(() => child.kill(), 15_000);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) {
				reject(new Error(`Windows process query failed (${code})`));
				return;
			}
			try {
				const parsed: unknown = JSON.parse(output.replace(/^\uFEFF/, "") || "[]");
				const rows = Array.isArray(parsed) ? parsed : [parsed];
				resolve(
					rows.flatMap((row: Record<string, unknown>) =>
						typeof row.ProcessId === "number" && typeof row.ParentProcessId === "number"
							? [
									{
										pid: row.ProcessId,
										parentPid: row.ParentProcessId,
										command: typeof row.CommandLine === "string" ? row.CommandLine : "",
									},
								]
							: [],
					),
				);
			} catch (error) {
				reject(error);
			}
		});
	});
}

/** Command line and creation time of one process via CIM, or null when it is gone or unreadable. */
export async function readWindowsProcessInfo(
	pid: number,
): Promise<{ commandLine: string; startedAt: Date | null } | null> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $t = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { '' }; [Console]::Out.Write((@{ c = [string]$p.CommandLine; t = $t } | ConvertTo-Json -Compress)) }`;
	return new Promise((resolve) => {
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			windowsHide: true,
		});
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
		});
		child.stderr.resume();
		const timer = setTimeout(() => child.kill(), 15_000);
		child.on("error", () => {
			clearTimeout(timer);
			resolve(null);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			const text = output.replace(/^﻿/, "").trim();
			if (code !== 0 || text.length === 0) {
				resolve(null);
				return;
			}
			try {
				const parsed = JSON.parse(text) as { c?: unknown; t?: unknown };
				const started = typeof parsed.t === "string" && parsed.t ? new Date(parsed.t) : null;
				resolve({
					commandLine: typeof parsed.c === "string" ? parsed.c : "",
					startedAt: started && !Number.isNaN(started.getTime()) ? started : null,
				});
			} catch {
				resolve(null);
			}
		});
	});
}

export function descendantPids(rows: WindowsProcess[], rootPid: number): number[] {
	const visited = new Set<number>([rootPid]);
	const result: number[] = [];
	const visit = (parent: number): void => {
		for (const row of rows) {
			if (row.parentPid !== parent || visited.has(row.pid)) continue;
			visited.add(row.pid);
			visit(row.pid);
			result.push(row.pid);
		}
	};
	visit(rootPid);
	return result;
}

/** Windows has no Unix process groups. Terminate exactly the requested PID and its tree. */
export async function killWindowsProcessTree(pid: number): Promise<void> {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
		throw new Error(`Refusing to terminate invalid or current PID: ${pid}`);
	}
	await new Promise<void>((resolve, reject) => {
		const child = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
			windowsHide: true,
			stdio: "ignore",
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolve();
				return;
			}
			try {
				process.kill(pid, 0);
			} catch {
				resolve();
				return;
			}
			reject(new Error(`Could not terminate process tree ${pid} (taskkill exit ${code})`));
		});
	});
}

/** The turn runner's synchronous kill contract still needs to reap descendants. */
export function killWindowsProcessTreeSync(pid: number): void {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
		throw new Error(`Refusing to terminate invalid or current PID: ${pid}`);
	}
	const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
		windowsHide: true,
		stdio: "ignore",
		timeout: 15_000,
	});
	if (!result.error && result.status === 0) return;
	try {
		process.kill(pid, 0);
	} catch {
		return;
	}
	throw (
		result.error ??
		new Error(`Could not terminate process tree ${pid} (taskkill exit ${result.status})`)
	);
}
