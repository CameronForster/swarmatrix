# Native Windows port

This fork adds a native Windows path for **Claude Code headless agents and the web dashboard**. It uses Windows Bun, Git, SQLite, and child processes. WSL, Linux, and tmux are not required. Git Bash from Git for Windows is required for the existing agent shell policies.

The port has been verified end to end on Windows 11 with Bun 1.4.5, Git for Windows 2.45 and Claude Code 2.1. A dashboard-started coordinator dispatched a lead, the lead dispatched a builder, each worked in its own Git worktree, and the builder's branch was merged into `main`. See [Verification](#verification) for the checks and the remaining test-suite differences.

## Setup

Prerequisites:

- Windows with Git for Windows, including Git Bash.
- Claude Code installed and signed in. Run `claude` once to complete authentication before launching a swarm.
- Internet access for the setup script to install dependencies.
- Node.js 24 or later to run the platform test script. JavaScript-based npm CLIs may also need Node.js.

The simplest start is `Start-Swarmatrix.bat`: double-click it and enter a project folder, drag a project folder onto it, or run `Start-Swarmatrix.bat "C:\dev\my-project" [port]`. It runs setup on first use and opens the dashboard when the server answers. A copy can live elsewhere (for example `C:\AI`); it then looks for Swarmatrix in `C:\AI\overstory-main`.

From PowerShell in this source directory:

```powershell
.\Setup-Windows.ps1
.\Start-Windows.ps1 -ProjectPath "C:\dev\my-project"
```

If PowerShell blocks local scripts, invoke them in a process with an explicit execution policy:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\Setup-Windows.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\Start-Windows.ps1 -ProjectPath "C:\dev\my-project"
```

Setup uses Bun from PATH when available. Otherwise it downloads the official Windows x64 release into `.tools/`. It installs this project's dependencies, installs Seeds and Canopy locally under `.tools/ecosystem/`, and builds the dashboard. It does not change your machine's persistent PATH or global npm packages. Other CPU architectures need a compatible Bun installation on PATH first.

The project must be a Git repository, because each agent works in its own worktree and branch. A local repository is enough; nothing is pushed. If the folder does not exist or is not a repository, the launcher offers to create a local one with an empty first commit. If Git has no `user.name`/`user.email`, it sets `Swarmatrix <swarmatrix@localhost>` for that repository only, because agent commits fail without an identity. The launcher refuses a project folder that contains, or sits inside, the Swarmatrix install. It then initializes Swarmatrix in the project when needed and starts the server at **http://127.0.0.1:7321**. Use `-Port 7400` to choose another port. If the port is already in use, usually by a Swarmatrix window that is still open, `Start-Swarmatrix.bat` stops and says so instead of opening that older server's dashboard. Start and talk to the coordinator from the dashboard. Keep the server running for mail delivery and follow-up turns; stop agents through the dashboard before shutting it down.

For a nonstandard Git installation, set the Bash path for the current PowerShell session:

```powershell
$env:CLAUDE_CODE_GIT_BASH_PATH = 'D:\Apps\Git\bin\bash.exe'
```

Existing target projects should use `runtime.default: claude` in `.overstory/config.yaml` or `.overstory/config.local.yaml`. Windows workers choose headless execution even when upgrading an older configuration.

To run `ov` commands yourself (`ov status`, `ov feed --follow`, `ov mail list`, `ov nudge <agent>`), use `bin\ov.cmd` from PowerShell or cmd inside the project folder, for example `& 'C:\AI\overstory-main\bin\ov.cmd' feed --follow`. For the current window only, `$env:PATH = 'C:\AI\overstory-main\bin;' + $env:PATH` lets you type `ov`.

## Watching and steering agents

Upstream Overstory's live view is a grid of tmux panes. On Windows the dashboard provides the equivalent:

- **Live tab** — one panel per agent in the run, each streaming what that agent is doing: its messages, a "thought" marker when it reasons, every tool call with its command, and the call's output and duration when you expand it. Each panel has a message box.
- **Agent page** (`/agents/<name>`, click any agent) — the same timeline at full size, opening on the agent's latest activity, plus **Send** (mail from you that the agent reads on its next turn, which starts within seconds when it is idle), **Open in terminal** and **Stop** (click twice).
- **Open in terminal** opens a console window running the agent's own conversation (`claude --resume <session>` in its worktree, with its environment and guard hooks). The environment is passed to the window, not written to the launcher file. It also works on finished workers, for example to ask one what it did. You can read everything it did and talk to it directly. While the window is open, the server holds the agent's mail and queued turns; close the window or type `/exit` and the agent's next turn continues the same conversation, including anything you said. It refuses while the agent is mid-turn (try again when its timeline shows "Turn finished"). The coordinator is driven from the Coordinator tab instead.
- **Coordinator tab** — chat with the coordinator. While it works, the bubble under your message shows its activity live.

### Parallel workers

When an updated `ov serve` is running, `ov sling` prepares a headless agent and queues its first turn. It returns once the assignment is saved; the server starts it automatically when the project, run and parent limits permit. Queued tasks appear as **Waiting for a slot · starts automatically**. Do not re-sling them. Messages sent while they wait remain available for delivery.

Leads may occupy at most half the project and run worker slots, rounded down. The remaining slots stay available to builders, scouts, reviewers and mergers. For example, a four-worker run can admit one lead and three builders, or two leads and two specialists. A one-worker limit requires direct builders/scouts; a lead is rejected with guidance because it could not fit its own child. Slots are held until the task finishes, fails or is stopped, including time between model turns.

The oldest eligible queued worker starts first. A lead waiting on its quota does not block an eligible builder behind it. Completion, failure or stopping frees a slot without another launch request. Queue admission is stored in `.overstory/capacity.db`, survives server restarts, and observes run pauses, stops and deadlines. Queued time does not count as a worker stall; the startup grace period begins when it is admitted. Queueing does not extend the run's overall time limit.

Without a server, or with `ov sling --wait`, sling still runs the first turn itself and refuses when capacity is full. Restart the server after updating: an older server retains immediate admission behavior until restarted, and is never entrusted with the new capacity queue. The web dashboard's agent table and agent controls show capacity waits; terminal attachment cannot bypass the queue.

### Research requests

The coordinator delegates substantial research with independent questions to two scouts by default, respecting the configured agent budget. It launches both before waiting, receives their reports through `worker_done` mail, checks their sources, and combines the findings. Simple factual questions and status requests stay with the coordinator. Research scouts can investigate external sources and return dated links and limitations; a research-only batch does not need builders or code merges.

Existing projects need refreshed `coordinator.md` and `scout.md` definitions under `.overstory/agent-defs/` (use `ov update --agents` to refresh all managed agent definitions). A running coordinator also needs to read the updated instructions, or start a fresh session: merely changing the files does not replace the instructions already in its conversation. The dashboard should show the named scouts and their activity; a queued agent alone does not prove that its process is running.

### Restarts and recovery

Only one `ov serve` may run per project; a second one exits with the address of the first. It is safe to close the server window and start it again:

- The coordinator's conversation is resumed (`claude --resume`) automatically. While that happens the status badge reads "reconnecting…", and messages you send wait in its inbox. If its last turn was cut off it is told to carry on. After three failed resumes in ten minutes it is marked stopped, and `/start` begins a fresh one.
- Workers whose turn was cut off are mailed a note to continue; their next turn resumes their conversation. A worker that had already reported done just before the stop is marked finished instead. While the server runs it re-checks every 30 seconds, for example after a killed `ov sling --wait`.
- A worker whose first turn fails three times is marked stopped and its parent is told, so it does not hold a slot or look "starting" forever.
- A stored process ID is only terminated after checking that it is still one of Swarmatrix's headless Claude processes (`claude -p … --output-format stream-json`) created no later than that agent started. Windows reuses process IDs, and your own Claude Code or Claude desktop app is never matched.
- The dashboard API refuses state-changing requests from other web sites (for example a page in another tab posting to `http://127.0.0.1:7321`). The dashboard itself, `ov` and curl are unaffected.

## Current scope

- Windows paths, spaces, case-insensitive path comparisons, package file URLs, and Git worktree registration.
- Direct launch of native executables and standard npm `.cmd` shims without sending agent prompts through `cmd.exe`.
- Windows process enumeration using CIM and process-tree cleanup using `taskkill /T`.
- Windows-aware JSON path guards, including junction resolution. Existing Bash capability, tracker, and dangerous-command guards execute through Git for Windows. Managed agents use Bash; their PowerShell tool is blocked because equivalent PowerShell command guards have not been implemented.
- A local setup script, dashboard launcher, platform tests, and a Windows CI job.

tmux sessions, `--no-headless`, and runtimes that only implement tmux spawning remain unavailable on native Windows; the dashboard features above replace tmux attach. The Codex adapter is one of those runtimes. Optional tmux-based monitor/supervisor commands are also outside this port's current scope. Existing Linux/macOS paths are retained.

`ov coordinator start` from a short-lived Windows CLI directs the user to the dashboard. The dashboard's running server must own the coordinator's live stdin connection. Starting a detached process alone would leave it unable to receive later messages. If the server stops, the next server resumes the coordinator (see Restarts and recovery).

Quality gates on Windows execute configured command strings through `cmd.exe`; quote executable paths containing spaces. Agent prompts and ordinary CLI argument arrays do not use that shell path.

## Verification

### Dashboard controls added 9 Dec 2026

- **Pause run / Resume run** holds new worker turns, queued first turns, mail delivery and automatic recovery. Current turns may finish. Pause state survives server restarts; paused time does not consume the run time limit.
- **Stop all agents** records the stop before terminating the coordinator and workers. Failed stops remain visible and retry every second. Reports, worktrees and messages are retained. An attached terminal is stopped only after matching its conversation and process creation time. Finished workers retain their Done status.
- **Run type and limits**: the new-run dialog offers Research, Build and Review, a maximum of 1–25 concurrent workers, and 1–1,440 active minutes. Defaults are four workers and 60 minutes; choosing Research or Review suggests two workers and permits only scout/reviewer workers. The server enforces admission and time limits. Existing runs retain their original settings; stop and start a new run to choose new limits.
- **Agent status** distinguishes Queued, Working, Waiting, Blocked, Done, Failed and Stopped. Live and Fleet totals use these states instead of counting every unfinished worker as working.
- **Results** collects saved task reports, answers/handoffs, source links, file-edit evidence and recorded check output, with Markdown export. Recorded token/cost figures are partial estimates where available. Tool history is limited to the first 5,000 events; reports and mail are collected separately. Files touched are tool evidence, not a final Git diff, and unavailable evidence is labelled explicitly.
- **Research fetching** uses Claude Code's documented `Agent(web-fetch)` deny rule to restore direct WebFetch while retaining Swarmatrix's delegation guard. See the [Claude Code tools reference](https://code.claude.com/docs/en/tools-reference#turn-off-the-web-fetch-subagent). Existing user permission rules are preserved. New turns use the compatibility flag; freshly deployed hooks include the setting. JavaScript-only pages may still require another source.
- **Repeatable setup** pins Bun 1.4.5 and the Seeds/Canopy dependencies and uses frozen lockfiles. `bun run test:windows` runs the Windows platform, subprocess and core regression checks without paid model calls. `bun run test:windows:core` runs the run-control, recovery, dispatch, HTTP, guard, timeline and runtime-argument checks without the native subprocess integration suites.

Restart the Swarmatrix server and refresh the dashboard to load these changes. The new server controls require the matching server update; refreshing a browser against an older running server is insufficient.

Verification on 9 Dec: backend and UI TypeScript checks, lint and the dashboard build pass. The core regression results are saved under `C:\AI\artifacts\run-improvements\verified-core.log`. Native subprocess integration checks could not complete in this restricted session (`uv_spawn EPERM` for Git, Bash and subprocess fixtures); run the full Windows gate in an ordinary PowerShell session before treating this as a fully verified Windows release. Browser automation was unavailable, so visual inspection remains pending. No paid live research run was performed for this update.

After setup, use Bun on PATH (or `.tools\bun\bun-windows-x64\bun.exe`):

```powershell
bun run typecheck
bun run lint
node --test scripts/windows-platform.test.mjs
bun test src/e2e/windows.test.ts
```

The Windows integration suite uses temporary Git repositories, subprocess echo fixtures, and generated hooks; it makes no AI model calls. Existing Linux CI continues to run the full upstream suite. The new Windows job builds the UI, typechecks, and runs the Windows suites. No CI run has been performed from this source snapshot.

Results on 4 Dec 2026 (Windows 11, Bun 1.4.5): typecheck and lint pass; `windows-platform.test.mjs` 10/10; `src/e2e/windows.test.ts` 7/7; a live coordinator → lead → builder → merge run in a throwaway repository succeeded in about four minutes. On 5 Dec a second run with one lead and two builders merged both branches into `main` in about six and a half minutes, and the merged tests passed. The builders ran one after the other: at that point headless `ov sling` returned only after the new agent's first turn ended (upstream design). Since 6 Dec, sling queues the first turn for `ov serve` and returns immediately, so builders run in parallel (see Parallel workers).

The full upstream `bun test` suite takes about 33 minutes on Windows and is not expected to pass there. Before the fixes listed below, 3,930 tests passed and 398 failed. The failures fall into these groups, none of which reflects a Windows defect:

- About 220 `EBUSY` errors when tests delete temporary directories while SQLite databases are still open; Windows locks open files.
- Tests that need tmux, or that stub `pgrep`/`Bun.spawn` for tmux code that Windows does not use.
- Tests that start the coordinator from the CLI, which Windows deliberately routes through the dashboard.
- Tests that inspect hook command strings, which Windows moves into Git Bash scripts under `.claude/overstory-hooks/`.
- Tests that hard-code `/tmp` or `/repo` paths, or expect LF file contents while Git for Windows defaults to `core.autocrlf=true`.

Fixed while verifying: auto-resolve (merge tier 2) never matched CRLF conflict markers; `ov costs --self` could not find Claude Code transcripts (Windows project-folder naming and an unset `HOME`); PATH lookup read a stale `Path` when an environment also contained `PATH`; and resolver tests matched only a bare `claude` command, so on Windows they launched the real CLI. On 5 Dec: `ov serve` printed "Is port … in use?" but kept running when its port was taken, because its mail and event loops started before the port was bound. Those loops also kept delivering agent mail alongside the server that owned the port. It now stops them and exits with code 1. This was not Windows-specific.

### Changes on 6 Dec 2026 (interactivity audit)

- Times: events.db stores UTC without a zone marker; readers now treat it as UTC. Before, the dashboard showed UTC times as local (2:52 AM for 12:52 PM in Brisbane) and tool durations were off by the local offset (about 36,000,000 ms).
- Reloading `/agents/<name>` showed a blank page (relative asset paths); the UI now builds with absolute paths.
- The coordinator's stream-json output was never read into events.db, so its page showed only "Bash / Bash OK". `ov serve` now tails it live.
- Worker timelines showed raw JSON, duplicated the final summary and listed dozens of empty `session_start` rows; tool rows showed no command or output.
- Restarting the server stranded the coordinator: "running (tmux)", messages never delivered, `/start` refused.
- Parallel workers, per-agent controls, Live tab, Open in terminal, `bin\ov.cmd`, one-server-per-project lock.
- New worktrees get an empty `.mulch/expertise/` (git does not carry empty folders), so agents' `ml record` works.

Verified on 6 Dec in a throwaway repository: a coordinator, one lead and two builders, with both builders and the lead mid-turn at the same moment. The server was hard-killed while all four were working; on restart it resumed the coordinator's conversation, told the interrupted workers to carry on, and the run merged both branches with `python test_calc.py` passing (about 7.5 minutes including the crash). `ov sling` with the server running returned in 1.2 s. Open in terminal launched `claude --resume` in a new console, held the agent's mail while it was open and released it when the window closed. Stopping the coordinator from the dashboard was not undone by the supervisor.
