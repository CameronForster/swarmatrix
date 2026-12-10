# Jobs Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Several jobs (each a run with its own named coordinator) run at once in one project, and the dashboard is rebuilt around jobs, a "needs you" list, per-job pages, pinned watching and an all-agents view.

**Architecture:** Server first: run model (title, end reason), job membership for agents a coordinator spawns, run-scoped CLI behaviour for coordinators, name-agnostic root hooks, prompt fixes, then a job model and `/api/jobs` + `/api/attention` + `/api/capacity`. The UI then replaces Fleet/Live/Coordinator with Jobs, Job page, Watching and All agents, using polling for overviews and the existing WebSocket agent rooms only for open or pinned agents.

**Tech Stack:** Bun, TypeScript strict, bun:sqlite, Commander; React 19, react-query, react-router, Tailwind/shadcn (ui/); Biome; Canopy (`cn`) for agent prompts.

**Spec:** `docs/superpowers/specs/2026-12-06-jobs-dashboard-design.md` (read it first; this plan does not repeat its reasoning).

## Global Constraints

- Work directly in `C:\AI\overstory-main`. Do not create git worktrees, junctions or symlinks (a past cleanup through a junction deleted real files).
- Bun: `C:/AI/overstory-main/.tools/bun/bun-windows-x64/bun.exe` (call it `$BUN` below). It is not on PATH.
- Run only the test files named in a step (`$BUN test <file>`). Never run the whole suite (it takes ~33 minutes and exhausts memory). On Windows, failures that are only `EBUSY` during temp-dir cleanup are environmental; any other failure is real.
- Use the Edit/Write tools for any text containing backslashes or quotes; never write source files through shell heredocs. Files are LF; do not introduce CRLF.
- Tab indentation, 100-column lines, strict TS (`noUncheckedIndexedAccess`, no `any`, no `!`). Shared server types go in `src/types.ts`; errors extend `OverstoryError` in `src/errors.ts`.
- No new runtime dependencies (server or UI).
- Coordinator name format: `coord-<slug>-<4 chars>`, slug = lowercase `[a-z0-9-]`, max 24 chars, random suffix base36.
- Status thresholds: stuck after **5 minutes** (300 000 ms) without a new event while busy. Recent events per agent: **12**. Pins: at most **6**. Overview polling: **3 seconds**.
- The literal name `coordinator` remains the default for CLI commands and old dashboard routes.
- Change history lives in an external git dir. Commit with:
  `git --git-dir=C:/AI/artifacts/windows-port/audit-fixes.git --work-tree=C:/AI/overstory-main add <files>` then `... commit -m "<msg>"`, message ending with the two lines:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_015tbFyQivNvdYL3UTXV8G1u`.
- Gates before each commit: `$BUN run typecheck` and `$BUN run lint` at the root for server tasks; `cd ui && $BUN run typecheck && $BUN run lint` for UI tasks.

## Review Focus

1. A coordinator spawns a lead after a second job started (so `current-run.txt` names the other job): the lead must belong to the spawning coordinator's job and report to it. Pinned in Task 2.
2. Two coordinators at the project root: starting the second must not change the first's hook files. Pinned in Task 5.
3. A project upgraded from before this change (runs with no title/end reason, a legacy `coordinator`, old URLs `/coordinator` and `/live`) keeps working and shows its history as jobs. Pinned in Tasks 1, 7 and 10.
4. `ov merge --all` run by one job's coordinator with another job's branch pending must leave the other branch pending. Pinned in Task 4.
5. A title that slugifies to nothing ("!!!", emoji, very long) still gives a valid, unique coordinator name. Pinned in Task 6.

---

### Task 1: Run title and end reason

**Files:**
- Modify: `src/types.ts` (Run, InsertRun, RunStore), `src/sessions/store.ts` (runs schema, migrations, rowToRun, createRun, new endRun)
- Test: `src/sessions/store.test.ts`

**Interfaces:**
- Produces: `type RunEndReason = "finished" | "stopped"`; `Run.title: string | null`; `Run.endReason: RunEndReason | null`; `InsertRun.title?: string | null`; `RunStore.endRun(runId: string, reason: RunEndReason): void` (sets status `completed`, `completedAt` now, `end_reason`).

- [ ] **Step 1: Write failing tests** in `store.test.ts`, describe `"run title and end reason"`:
  - `createRun` with `title: "Add login page"` → `getRun(id)?.title === "Add login page"`, `endReason === null`.
  - `endRun(id, "stopped")` → `status === "completed"`, `endReason === "stopped"`, `completedAt` not null.
  - Legacy DB: create a `runs` table with the old DDL (no `title`/`end_reason`), insert a completed row, open with `createRunStore` → row reads `title === null`; `endReason === "finished"` for completed legacy rows and `null` for active ones (mapping done in `rowToRun`: `end_reason ?? (status === "completed" ? "finished" : null)`).
- [ ] **Step 2: Run** `$BUN test src/sessions/store.test.ts` → the new tests fail.
- [ ] **Step 3: Implement.** Add `title TEXT` and `end_reason TEXT` to the runs DDL and two `ALTER TABLE runs ADD COLUMN` migrations following `migrateAddCoordinatorName`; extend `RunRow`, `rowToRun`, `createRun`; add `endRun`. Keep `completeRun` unchanged.
- [ ] **Step 4: Run** the test file → pass. Typecheck and lint.
- [ ] **Step 5: Commit** `feat(runs): title and end reason`.

### Task 2: Agents a coordinator spawns belong to its job

**Files:**
- Create: `src/agents/report-to.ts`, `src/agents/report-to.test.ts`
- Modify: `src/commands/sling.ts` (run resolution at ~763-797, name check at ~832, concurrency at ~815, overlay config), `src/agents/turn-recovery.ts` (`abandonFirstTurn` ~97-103)
- Test: `src/commands/sling.test.ts`, `src/agents/turn-recovery.test.ts`

**Interfaces:**
- Consumes: `isPersistentCapability(capability)` from `src/agents/capabilities.ts`; `RunStore.getRun`.
- Produces (in `src/agents/report-to.ts`):
  - `resolveReportTo(session: Pick<AgentSession, "parentAgent" | "runId">, getRun: (id: string) => Run | null): string` → `parentAgent`, else the run's `coordinatorName`, else `"coordinator"`.
  - `resolveSpawnRun(opts: { parentSession: AgentSession | null; slingerSession: AgentSession | null; currentRunId: string | null }): { runId: string | null; reportTo: string | null }` → parent's run and name if the parent session has a run; else, if the slinger's capability is `coordinator` and it has a run, the slinger's run and name; else `{ runId: currentRunId, reportTo: null }`.
  - `nameTakenByActiveJob(existing: AgentSession | null, targetRunId: string, getRun: (id: string) => Run | null): boolean` → true when `existing.runId` is set, differs from `targetRunId`, and that run's status is `active`.

- [ ] **Step 1: Write failing tests** in `report-to.test.ts`:
  - `resolveSpawnRun` with no parent, slinger `coord-a` (capability coordinator, run `run-a`), `currentRunId: "run-b"` → `{ runId: "run-a", reportTo: "coord-a" }`.
  - With parent `lead-x` (run `run-a`) and slinger `lead-x` → `{ runId: "run-a", reportTo: "lead-x" }`.
  - With slinger a builder (not coordinator) and no parent → `{ runId: "run-b", reportTo: null }`.
  - `resolveReportTo({ parentAgent: null, runId: "run-a" }, getRun→{ coordinatorName: "coord-a" })` → `"coord-a"`; unknown run → `"coordinator"`.
  - `nameTakenByActiveJob`: completed agent in active `run-a`, target `run-b` → true; same agent with `run-a` completed → false; same run → false; `existing` null → false.
- [ ] **Step 2: Write failing tests** in `sling.test.ts` (reuse its existing harness style): with `current-run.txt = run-b`, `OVERSTORY_AGENT_NAME=coord-a` (a coordinator session in active `run-a`), slinging a lead without `--parent` records the lead with `runId === "run-a"` and `parentAgent === null`, and the lead's overlay CLAUDE.md contains `--to coord-a` and not `--to coordinator`. A sling that reuses a name held by a finished agent of another active run fails with a message containing `another job`. Persistent coordinator sessions do not count toward `maxConcurrent` (with `maxConcurrent: 1` and one active coordinator session, a lead sling succeeds).
- [ ] **Step 3: Write failing test** in `turn-recovery.test.ts`: `abandonFirstTurn` for a session with `parentAgent: null` in a run whose `coordinatorName` is `coord-a` mails `coord-a`.
- [ ] **Step 4: Run** the three files → new tests fail.
- [ ] **Step 5: Implement.** In sling: load the slinger session from `OVERSTORY_AGENT_NAME` (already read at ~1048 as `slingerName`; read it before run resolution), call `resolveSpawnRun`, keep the "create new run" fallback when `runId` is null; pass `parentAgent ?? reportTo` as the overlay's `parentAgent` only (the session row keeps `parentAgent`); after the existing active-name check add the `nameTakenByActiveJob` check throwing `AgentError` "Agent name "<name>" belongs to another job that is still running; choose a different name"; filter `activeSessions` with `!isPersistentCapability(s.capability)` for the concurrency limit only. In `abandonFirstTurn`, mail `resolveReportTo(session, getRun)` instead of returning when `parentAgent` is null.
- [ ] **Step 6: Run** the three files → pass. Typecheck, lint.
- [ ] **Step 7: Commit** `feat(sling): agents spawned by a coordinator join its job and report to it`.

### Task 3: Named coordinators: start, stop, beacon, check-complete

**Files:**
- Modify: `src/commands/coordinator.ts` (CoordinatorSessionOptions ~343, run creation ~587-602 and ~726-741, `buildCoordinatorBeacon` ~317, `stopCoordinatorSession` ~955, stop's run completion ~1039-1060, `checkComplete` ~1528)
- Create: `src/sessions/caller.ts`, `src/sessions/caller.test.ts`
- Test: `src/commands/coordinator.test.ts`

**Interfaces:**
- Consumes: `RunStore.endRun`, `RunEndReason` (Task 1).
- Produces:
  - `CoordinatorSessionOptions.title?: string` stored on the created run.
  - `buildCoordinatorBeacon(cliName = "bd", agentName = COORDINATOR_NAME): string` (name used in both places it appears).
  - `stopCoordinatorSession(opts: { json: boolean; agentName?: string; endReason?: RunEndReason }, deps?)`: stops that persistent agent; ends **the session's own `runId`** with `endRun(runId, endReason ?? "finished")`; deletes `current-run.txt` only if it contains that run ID.
  - `checkComplete(opts: { json: boolean; agentName?: string }, deps?)`: uses `agentName ?? process.env.OVERSTORY_AGENT_NAME ?? "coordinator"` for the unread-mail check and that session's `runId` for `allAgentsDone` (fall back to `current-run.txt` when the session has no run).
  - In `src/sessions/caller.ts`:
    - `interface CallerContext { name: string; session: AgentSession | null; isCoordinator: boolean }`
    - `resolveCaller(overstoryDir: string, env?: Record<string, string | undefined>): CallerContext | null` → null when `OVERSTORY_AGENT_NAME` is unset or blank; `isCoordinator` = session capability is `coordinator`.
    - `resolveCallerRunId(overstoryDir: string, env?: Record<string, string | undefined>): Promise<string | null>` → caller session's `runId`, else trimmed `current-run.txt`, else null.

- [ ] **Step 1: Write failing tests** in `caller.test.ts` (temp `.overstory` with a real sessions.db): unset env → null; coordinator session `coord-a` in `run-a` with `current-run.txt = run-b` → `resolveCallerRunId` is `run-a`; no env → `run-b`.
- [ ] **Step 2: Write failing tests** in `coordinator.test.ts`: beacon for `coord-a` contains `[OVERSTORY] coord-a (coordinator)` and `--agent coord-a`; stopping `coord-a` (run `run-a`) while `current-run.txt = run-b` ends `run-a` with `endReason: "stopped"` when asked, leaves `run-b` active and `current-run.txt` untouched; a headless start with `title: "Fix CI"` creates a run with that title (use the file's existing injected deps for spawning).
- [ ] **Step 3: Run** both files → fail.
- [ ] **Step 4: Implement** as described in Interfaces. Thread `agentName` into a `PersistentAgentSpec` copy for stop (`{ ...COORDINATOR_SPEC, agentName }`).
- [ ] **Step 5: Run** → pass. Typecheck, lint.
- [ ] **Step 6: Commit** `feat(coordinator): named coordinators own their run end-to-end`.

### Task 4: Run-scoped CLI for coordinators (status, merge, mail, run, groups)

**Files:**
- Modify: `src/commands/status.ts` (~93-130, ~326-366), `src/commands/merge.ts` (`--all` path ~242/~320), `src/commands/mail.ts` (~338, ~444), `src/commands/run.ts` (`completeCurrentRun` ~161), `src/commands/group.ts` (create ~124, list/status, auto-close mail ~303), `src/types.ts` (`TaskGroup.createdBy?: string | null`, `StatusData.otherJobs`)
- Test: `src/commands/status.test.ts`, `src/commands/merge.test.ts`, `src/commands/mail.test.ts`, `src/commands/group.test.ts`

**Interfaces:**
- Consumes: `resolveCaller`, `resolveCallerRunId` (Task 3).
- Produces:
  - `StatusData.otherJobs?: Array<{ runId: string; title: string | null; coordinator: string | null; leads: Array<{ name: string; taskId: string; state: AgentState }> }>`, filled only when the caller is a coordinator: other **active** runs, with their depth-1 non-terminal agents. Human output prints one line per job: `Other job "<title>" (<coordinator>): <lead> [<taskId>], …`.
  - `ov status` default scope: `resolveCallerRunId` instead of `readCurrentRunId`.
  - `ov merge --all` when the caller is a coordinator: only queue entries whose `agent_name` has a session in the caller's run.
  - `mail_sent` events: `runId` = sender session's `runId`, else `current-run.txt`.
  - `ov run complete`: completes `resolveCallerRunId`'s run; deletes `current-run.txt` only if it names that run.
  - Groups: `createGroup` stores `createdBy = OVERSTORY_AGENT_NAME ?? null`; `ov group list` / `ov group status` without an explicit group, called by a coordinator, show only groups it created; auto-close mail goes to `createdBy ?? "coordinator"`.

- [ ] **Step 1: Write failing tests:**
  - status: two active runs (`run-a` coord-a + `lead-a`, `run-b` coord-b + `lead-b`), env `OVERSTORY_AGENT_NAME=coord-a`, `current-run.txt=run-b` → `gatherStatus` agents include `lead-a` not `lead-b`; `otherJobs` has one entry for `run-b` listing `lead-b`.
  - merge: queue has pending `branch-a` (agent `builder-a`, run-a) and `branch-b` (agent `builder-b`, run-b); `--all --dry-run` as `coord-a` considers only `branch-a`; without env both.
  - mail: `ov mail send` from `builder-a` (run-a) while `current-run.txt=run-b` records the `mail_sent` event with `runId "run-a"`.
  - group: create as `coord-a`, create as `coord-b`; list as `coord-a` returns only its group; auto-close of `coord-b`'s group mails `coord-b`.
- [ ] **Step 2: Run** the four files → new tests fail.
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Run** → pass. Typecheck, lint.
- [ ] **Step 5: Commit** `feat(cli): coordinators see and act on their own job`.

### Task 5: Name-agnostic hooks at the project root

**Files:**
- Modify: `src/commands/coordinator.ts` (~508 `deployConfig` call), `src/agents/hooks-deployer.ts` (`deployHooks` ~677, `{{AGENT_NAME}}` ~707, `buildBashGuardScript` ~195-222, lead close gate message ~370)
- Test: `src/agents/hooks-deployer.test.ts`

**Interfaces:**
- Produces: exported constant `RUNTIME_AGENT_NAME = "$OVERSTORY_AGENT_NAME"` in `hooks-deployer.ts`. Coordinator start passes it as `agentName` to `deployConfig`. Every place the agent name is interpolated into a hook command must expand at run time when given this value (double-quoted `"$OVERSTORY_AGENT_NAME"`, including the branch-name regex in `buildBashGuardScript`, which is single-quoted today).
- The lead close gate's block message says to send `merge_ready` to "your parent agent (the Parent line in your CLAUDE.md)" instead of `--to coordinator`.

- [ ] **Step 1: Write failing tests:**
  - Deploy hooks for capability `coordinator` with `RUNTIME_AGENT_NAME` into temp dir A, and again into temp dir B; every generated file (settings.local.json and `.claude/overstory-hooks/*`) is byte-identical between A and B and none contains `coord-`.
  - The generated branch guard contains `"^overstory/$OVERSTORY_AGENT_NAME/"` (double-quoted) when given `RUNTIME_AGENT_NAME`, and still contains `'^overstory/builder-1/'` for a normal agent.
  - The lead close gate script does not contain `--to coordinator`.
- [ ] **Step 2: Run** `$BUN test src/agents/hooks-deployer.test.ts` → fail.
- [ ] **Step 3: Implement.** If Git Bash is available (`CLAUDE_CODE_GIT_BASH_PATH` or `C:/Program Files/Git/bin/bash.exe`), add one test that runs the generated bash guard with `OVERSTORY_AGENT_NAME=coord-a` and input `git checkout -b other/x` and expects a block decision; skip it when bash is missing.
- [ ] **Step 4: Run** → pass. Typecheck, lint.
- [ ] **Step 5: Commit** `fix(hooks): coordinators at the project root share one name-agnostic hook config`.

### Task 6: Agent prompts for concurrent jobs (Canopy)

**Files:**
- Modify via Canopy: `.canopy/prompts.jsonl` → emitted `agents/coordinator.md`, `agents/lead.md`
- Modify: `Start-Windows.ps1` (run `ov update --agents` in the project before starting the server, non-fatal)
- Create: `src/agents/agent-defs.test.ts`

**Interfaces:**
- CLI: `C:/AI/overstory-main/.tools/ecosystem/node_modules/.bin/cn.exe` (`cn update --help`, `cn emit --help` for syntax). Run from `C:/AI/overstory-main`.

- [ ] **Step 1: Write failing test** `agent-defs.test.ts`, reading the files from `agents/`:
  - `lead.md` contains no `--to coordinator`, and its `merge_ready` / `worker_done` examples use `--to <your-parent>` with a sentence pointing at the overlay's **Parent** line.
  - `coordinator.md` contains `.overstory/agents/$OVERSTORY_AGENT_NAME/checkpoint.json` and no `.overstory/agents/coordinator/checkpoint.json`.
  - `coordinator.md` final report uses `--type result` and subject `Job complete`.
  - `coordinator.md` has a section titled `## other-jobs` stating: other jobs may be running; `ov status` lists them as "Other job" lines; never merge, stop, nudge or mail another job's agents; work only on issues you created in this job or that the operator names.
- [ ] **Step 2: Run** → fail.
- [ ] **Step 3: Reconcile** the stored `lead` prompt with `agents/lead.md` (`cn render lead` vs the file; the file is what runs today), then make the changes with `cn update`, then `cn emit` so `agents/*.md` are regenerated. If `cn emit` would change any other agent file, stop and report it instead of committing.
- [ ] **Step 4: Run** the test → pass. Also `$BUN test src/agents/overlay.test.ts` (unchanged behaviour).
- [ ] **Step 5: Commit** `docs(agents): prompts for concurrent jobs` (include `.canopy/`, `agents/`, `Start-Windows.ps1`, the test).

### Task 7: Coordinator actions take a name; agent actions route by capability

**Files:**
- Modify: `src/commands/serve/coordinator-actions.ts`, `src/commands/serve/agent-actions.ts` (~116 and stop routing), `src/commands/serve/rest.ts` (coordinator handlers)
- Test: `src/commands/serve/agent-routes.test.ts`

**Interfaces:**
- Consumes: Task 3 (`stopCoordinatorSession` with `agentName`/`endReason`, `startCoordinatorSession` with `agentName`/`title`).
- Produces (all `name` default `COORDINATOR_NAME`):
  - `getCoordinatorState(deps, name?)`, `sendToCoordinator(deps, body, opts: { subject; from; name? })`, `askCoordinatorAction(deps, body, opts: { …; name? })`, `checkCoordinatorComplete(deps, name?)`, `startCoordinatorHeadless(deps, opts?: { name?: string; title?: string })`, `stopCoordinator(deps, opts?: { name?: string; endReason?: RunEndReason })`.
  - REST: `/api/coordinator/*` read `name` from the query string, or from the JSON body for POSTs; absent → `coordinator`.
  - `messageAgent` / `stopAgentAction`: any session with capability `coordinator` goes through the coordinator paths with its own name.

- [ ] **Step 1: Write failing route tests:** a headless coordinator session `coord-a` (pid set, no connection): `GET /api/coordinator/state?name=coord-a` → `agentName "coord-a"`, `connected false`; `POST /api/coordinator/send {name:"coord-a", subject, body}` → queued mail to `coord-a`; `POST /api/agents/coord-a/message` → mail to `coord-a` with delivery `queued`. Existing tests for the default name still pass.
- [ ] **Step 2: Run** `$BUN test src/commands/serve/agent-routes.test.ts src/commands/serve/rest.test.ts` → new tests fail.
- [ ] **Step 3: Implement.** Replace `getActiveCoordinatorSession(store)` with `(store, name)`.
- [ ] **Step 4: Run** → pass (rest.test.ts unchanged). Typecheck, lint.
- [ ] **Step 5: Commit** `feat(serve): coordinator actions for any named coordinator`.

### Task 8: Job model (pure)

**Files:**
- Create: `src/jobs/model.ts`, `src/jobs/model.test.ts`
- Modify: `src/types.ts` (types below; move `AgentLiveState` here from `agent-actions.ts` and re-export it there)

**Interfaces:**
- Produces in `src/types.ts`:
  - `type AgentBucket = "busy" | "idle" | "stuck" | "failed" | "done"`
  - `type JobStatus = "failed" | "stopped" | "done" | "needs_you" | "working" | "waiting"`
  - `type AttentionKind = "question" | "error" | "escalation" | "job_finished" | "stuck" | "failed" | "merge_conflict"`
  - `interface AttentionItem { id: string; kind: AttentionKind; jobId: string | null; agent: string; title: string; detail: string | null; at: string }`
  - `interface JobCounts { total: number; busy: number; idle: number; done: number; stuck: number; failed: number }`
  - `interface JobSummary { id: string; title: string; coordinator: string | null; status: JobStatus; endReason: RunEndReason | null; startedAt: string; completedAt: string | null; counts: JobCounts; attention: number; latest: { agent: string; events: StoredEvent[] } | null; merged: number; finishable: boolean }`
  - `interface JobAgent extends AgentSession { bucket: AgentBucket; live: AgentLiveState; recentEvents: StoredEvent[] }`
  - `interface JobDetail extends JobSummary { agents: JobAgent[] }`
- Produces in `src/jobs/model.ts`:
  - `STUCK_AFTER_MS = 300_000`, `RECENT_EVENTS = 12`
  - `bucketAgent(input: { session: AgentSession; live: AgentLiveState; recent: StoredEvent[]; now: number }): AgentBucket`: `completed`→done; `zombie`→failed; `stalled`→stuck; busy = coordinator capability ? (newest recent event exists and is not `result`) : (`live.turnActive || live.pendingFirstTurn`); busy and newest event older than `STUCK_AFTER_MS` (or no events and `lastActivity` older) → stuck; busy → busy; newest `result` event is an error (level `error` or data `isError: true`) and no later event → failed; else idle.
  - `jobStatus(input: { run: Run; coordinator: AgentSession | null; attention: number; buckets: AgentBucket[] }): JobStatus` with the spec's precedence; `failed` when run status `failed` or coordinator state `zombie`; `completed` runs → `endReason === "stopped" ? "stopped" : "done"`; `working` when any bucket is busy or stuck.
  - `makeJobCoordinatorName(title: string, taken: ReadonlySet<string>, random?: () => string): string` → `coord-<slug>-<4>`; slug empty → `job`; retries until not in `taken`.
  - `jobTitleFallback(run: Run, firstOperatorSubject: string | null): string` → `run.title ?? firstOperatorSubject ?? "Job started <YYYY-MM-DD HH:MM>"` (local time of `startedAt`).
  - `deriveAttention(input: { unreadToOperator: MailMessage[]; agents: Array<{ session: AgentSession; bucket: AgentBucket; newestEventId: number | null }>; mergeEntries: Array<{ id: number; agentName: string; branchName: string; status: string; enqueuedAt: string }>; runOfAgent: (name: string) => string | null; endedRuns: ReadonlySet<string> }): AttentionItem[]`. IDs: `mail:<id>`, `stuck:<agent>:<newestEventId ?? lastActivity>`, `failed:<agent>:<lastActivity>`, `merge:<id>:<status>`. Mail types `question`/`error`/`escalation` map to their kind; `result` from a session with capability `coordinator` → `job_finished` unless its run is in `endedRuns`; other types ignored. Merge entries with status `conflict` or `failed` → `merge_conflict`. Newest first.

- [ ] **Step 1: Write failing tests** covering each rule above, including: coordinator with newest event `result` → idle; coordinator with newest `tool_start` 6 minutes old → stuck; worker `turnActive` with event 1 minute old → busy; worker whose last `result` is an error → failed; `status` mail to operator → no item; `result` mail from `coord-a` whose run ended → no item; `makeJobCoordinatorName("Add login page!", ∅, () => "x7k2")` → `coord-add-login-page-x7k2`; `"!!!"` → `coord-job-x7k2`; a 60-char title → slug ≤ 24 chars, no trailing `-`; a taken name retries with the next random value.
- [ ] **Step 2: Run** `$BUN test src/jobs/model.test.ts` → fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → pass. Typecheck, lint.
- [ ] **Step 5: Commit** `feat(jobs): job status, agent buckets and attention model`.

### Task 9: Job actions and API routes

**Files:**
- Create: `src/commands/serve/job-actions.ts`, `src/commands/serve/job-routes.test.ts`
- Modify: `src/commands/serve/rest.ts` (routes, `HandlerContext`, `_jobActionDeps`), `src/events/store.ts` only if a helper is needed for "latest N per agent" (use `getRecentByAgent`, which exists)

**Interfaces:**
- Consumes: Tasks 1, 3, 7, 8; `getAgentLiveState` (agent-actions); merge queue `list()`; mail store unread by recipient.
- Produces:
  - `listJobs(deps: JobActionDeps, opts?: { limit?: number }): Promise<JobSummary[]>` (newest first, default limit 50)
  - `getJob(deps, id: string): Promise<JobDetail>`; unknown id → `AgentError` whose message contains `not found` (already mapped to 404)
  - `startJob(deps, input: { title: string; body: string }): Promise<{ id: string; coordinator: string }>`: validates non-empty body (ValidationError → 400), title defaults to the first line of body (80 chars); name from `makeJobCoordinatorName` with all existing session names taken; `startCoordinatorHeadless(deps, { name, title })`; then `sendToCoordinator(…, { name, subject: title, body, from: "operator" })`; returns the new run id.
  - `endJob(deps, id: string, reason: RunEndReason): Promise<{ ended: true }>`: stops every non-terminal non-coordinator agent of the run via the existing stop path, then `stopCoordinator(deps, { name, endReason: reason })`; if the coordinator is not running, `endRun(id, reason)` directly. Ending an already-completed run → `ConflictError` (409).
  - `listAttention(deps): Promise<AttentionItem[]>`
  - `getCapacity(deps): Promise<{ running: number; limit: number }>` → non-terminal, non-persistent sessions vs `config.agents.maxConcurrent`.
  - `JobSummary.finishable` = an unread-or-read `result` mail from the job's coordinator to `operator` exists and the run is active.
  - Routes: `GET /api/jobs`, `POST /api/jobs`, `GET /api/jobs/:id`, `POST /api/jobs/:id/finish` (`endJob(…, "finished")`), `POST /api/jobs/:id/stop` (`endJob(…, "stopped")`), `GET /api/attention`, `GET /api/capacity`, and `GET /api/agents?recent=<n>` adds `recentEvents` (n ≤ 50) to each row.

- [ ] **Step 1: Write failing route tests** in `job-routes.test.ts` (copy the harness from `agent-routes.test.ts`; inject coordinator start/stop through `_coordinatorActionDeps`):
  - Two runs with titles and agents → `GET /api/jobs` returns both, newest first, with counts and `latest.events` length ≤ 12.
  - A legacy run (no title) whose coordinator `coordinator` received operator mail subject "Build X" → title `"Build X"`.
  - `POST /api/jobs {title:"Fix CI", body:"…"}` → 200, `coordinator` matches `/^coord-fix-ci-[a-z0-9]{4}$/`, mail to that coordinator exists.
  - `POST /api/jobs {body:""}` → 400.
  - Unread `question` mail from `lead-a` to `operator` → `GET /api/attention` has one `question` item with `jobId` = lead-a's run; `GET /api/jobs` shows that job `needs_you`.
  - `POST /api/jobs/:id/stop` → stopper called for each running worker of that run only, run `endReason "stopped"`; second call → 409.
  - `GET /api/capacity` with one coordinator and two active builders → `{ running: 2, limit: 25 }`.
  - Cross-site `POST /api/jobs` with `origin: https://evil.example` → 403.
- [ ] **Step 2: Run** `$BUN test src/commands/serve/job-routes.test.ts` → fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** job-routes, agent-routes and rest tests → pass. Typecheck, lint.
- [ ] **Step 5: Commit** `feat(serve): jobs, attention and capacity API`.

### Task 10: UI data layer and pure helpers

**Files:**
- Modify: `ui/src/lib/api.ts` (wire types mirroring Task 8/9 types, fetchers and posts; `postCoordinator*` gain optional `name`)
- Create: `ui/src/routes/jobs/model.ts`, `ui/src/routes/jobs/model.test.ts`, `ui/src/lib/browser-store.ts`, `ui/src/lib/browser-store.test.ts`

**Interfaces:**
- Produces in `api.ts`: `JobSummaryWire`, `JobDetailWire`, `JobAgentWire`, `AttentionItemWire`, `fetchJobs()`, `fetchJob(id)`, `postJob({title, body})`, `postJobFinish(id)`, `postJobStop(id)`, `fetchAttention()`, `fetchCapacity()`, `type AgentRowWithRecent = AgentRow & { recentEvents: StoredEvent[] }`, `fetchAgentsWithRecent({ runId?: string; recent: number }): Promise<AgentRowWithRecent[]>`.
- Produces in `routes/jobs/model.ts`:
  - `type AgentFilter = "all" | "busy" | "stuck" | "failed" | "done"`
  - `buildAgentTree(agents: JobAgentWire[], coordinator: string | null): Array<{ agent: JobAgentWire; depth: number }>`: coordinator first at depth 0; children by `parentAgent`; agents with null parent (other than the coordinator) under the coordinator; agents whose parent is missing at depth 1; siblings ordered by `startedAt`.
  - `sortJobs(jobs: JobSummaryWire[]): { active: JobSummaryWire[]; finished: JobSummaryWire[] }`: active order `needs_you`, `failed`, `working`, `waiting`, then newest first; finished = `done` | `stopped`, newest first.
  - `matchesAgent(agent: JobAgentWire, filter: AgentFilter, search: string): boolean` (search matches name, capability or taskId, case-insensitive).
  - `jobLatestLine(job: JobSummaryWire): string | null` via `buildTimeline` + `describeLatest` on `job.latest.events`, prefixed `<agent>: `.
- Produces in `lib/browser-store.ts` (storage injected so tests need no DOM):
  - `createPinStore(storage: Pick<Storage, "getItem" | "setItem">, max = 6)` with `list(): string[]`, `toggle(name: string): { pins: string[]; added: boolean; full: boolean }`; key `ov.pins`.
  - `createDismissStore(storage)` with `has(id): boolean`, `dismiss(id): void`, `visible<T extends { id: string }>(items: T[]): T[]`; key `ov.dismissed`, keeps at most 500 IDs (oldest dropped).
  - Hooks `usePins()` and `useDismissed()` wrapping `window.localStorage` and a `storage` event listener.

- [ ] **Step 1: Write failing tests** for every function above, including: tree with `lead-a` (parent null), `builder-1` (parent `lead-a`) under coordinator `coord-a` → depths 0,1,2; seventh pin → `full: true`, unchanged list; corrupted JSON in storage → empty list; dismissed `stuck:x:5` hides it, `stuck:x:9` still visible.
- [ ] **Step 2: Run** `cd ui && $BUN test src/routes/jobs/model.test.ts src/lib/browser-store.test.ts` → fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → pass. UI typecheck and lint.
- [ ] **Step 5: Commit** `feat(ui): jobs data layer and helpers`.

### Task 11: Shell: navigation, needs-you, capacity, routes

**Files:**
- Modify: `ui/src/components/Layout.tsx`, `ui/src/main.tsx`
- Create: `ui/src/components/NeedsYou.tsx`, `ui/src/components/CapacityMeter.tsx`

**Interfaces:**
- Consumes: Task 10 fetchers and stores.
- Nav: **Jobs** (`/`), **Watching** (`/watch`), **All agents** (`/agents`), **Mail** (`/mail`). Remove `RunPicker` from the top bar.
- `NeedsYou`: top-bar button "⚑ N need you" (hidden count 0 → shows "Nothing needs you"), opens a right-side panel (existing `dialog`/sheet styling) listing visible attention items newest first: kind label, title, agent, job, age, **Open** (job page with `?agent=<name>` for agent items, mail thread for mail items) and **Dismiss**. Polls `/api/attention` every 3 s. Sets `document.title` to `(N) Overstory` when N > 0, else `Overstory`.
- `CapacityMeter`: "N of L agents running", amber at `N >= L`. Polls `/api/capacity` every 3 s.
- Routes: `/` Jobs (Task 12), `/jobs/:id` Job page (Task 13), `/watch` (Task 14), `/agents` All agents (Task 14), `/agents/:name` unchanged, `/mail` unchanged; `/coordinator` → redirect to the job page of the running `coordinator` session's run if any, else `/`; `/live` → `/watch`. Until Tasks 12-14 land, point new routes at simple placeholders so each commit builds.

- [ ] **Step 1: Write failing test** for pure `needsYouTitle(count: number): string`, `capacityTone(running, limit): "ok" | "full"` (named exports of `NeedsYou.tsx` / `CapacityMeter.tsx`) and `coordinatorRedirectTarget(state: { running: boolean; runId: string | null } | null): string` (`/jobs/<runId>` when running with a run, else `/`; exported from `main.tsx` or a small `routes/redirects.ts`) in `ui/src/components/shell.test.ts`.
- [ ] **Step 2: Run** → fail. **Step 3: Implement** components and routes. **Step 4: Run** test, UI typecheck, lint → pass.
- [ ] **Step 5: Commit** `feat(ui): jobs navigation, needs-you panel and capacity meter`.

### Task 12: Jobs home and New job

**Files:**
- Create: `ui/src/routes/Jobs.tsx`
- Modify: `ui/src/routes/coordinator/NewRunDialog.tsx` (labels "Title" / "What should this job do?", button "Start job"; `onStart(title, body)` unchanged shape)
- Delete: `ui/src/routes/Home.tsx` and `ui/src/routes/fleet/{SummaryCards,RunPicker}.tsx` if nothing else imports them (keep `AgentTable` only if Task 14 reuses it).

**Behaviour:** header "Jobs", needs-you count, **New job** button (dialog → `postJob` → navigate to `/jobs/<id>`). Active jobs (`sortJobs().active`) as rows: status icon, title, status label, counts ("6 agents: 4 busy, 2 done", stuck/failed shown when non-zero), `jobLatestLine`, age. "Finished (n)" collapsible section for the rest. Empty state: "No jobs yet. Start one with New job." Poll `/api/jobs` every 3 s.

- [ ] **Step 1:** Add a test for a pure `countsLabel(counts: JobCounts): string` (`{total:6,busy:4,done:2,…}` → `"6 agents: 4 busy, 2 done"`; stuck 1 → `"… , 1 stuck"`; total 0 → `"no agents yet"`) in `ui/src/routes/jobs/model.test.ts`. Run → fail.
- [ ] **Step 2: Implement** `countsLabel` in `routes/jobs/model.ts` and the page. Run tests, UI typecheck, lint → pass.
- [ ] **Step 3: Commit** `feat(ui): jobs home`.

### Task 13: Job page

**Files:**
- Create: `ui/src/routes/jobs/JobPage.tsx`, `ui/src/routes/jobs/AgentTree.tsx`, `ui/src/routes/jobs/AgentSidePanel.tsx`
- Modify: `ui/src/routes/coordinator/ConsolePage.tsx` (export `CoordinatorChat({ coordinator }: { coordinator: string })`; replace the `COORDINATOR` constant with the prop in mail queries, query keys, WS room `/ws?agent=<name>`, and all `postCoordinator*` calls via `name`); `StatusPill.tsx` takes `name`

**Behaviour:**
- Header: title, status label, `countsLabel`, age; **Finish job** when `finishable` (single click), **Stop job** (two clicks, same pattern as `AgentControls` stop); both disabled for finished jobs.
- Left (≈40%): `CoordinatorChat` for `job.coordinator` (read-only notice for finished jobs).
- Right: filter chips (`AgentFilter`) with counts, search box, `AgentTree` rows: indentation by depth, status dot by bucket, name, capability, taskId, one line from `describeLatest(buildTimeline(recentEvents))`, age; selected row highlighted. Poll `fetchJob` every 3 s.
- Clicking a row sets `?agent=<name>` and opens `AgentSidePanel`: `AgentControls`, pin toggle (shows "Watching is full (6)" when full), `AgentTimeline` (existing live hook), link "Open full page" → `/agents/<name>`. Esc or ✕ closes.

- [ ] **Step 1:** Test (in `ui/src/routes/coordinator/compare-turns.test.ts` or a new `chat-keys.test.ts`) that a pure `chatQueryKey(name)` returns `["coordinator-thread", name]`, so two jobs' chats never share a cache entry. Run → fail.
- [ ] **Step 2: Implement.** Run tests, UI typecheck, lint → pass.
- [ ] **Step 3: Commit** `feat(ui): job page with coordinator chat, agent tree and side panel`.

### Task 14: Watching, All agents, Mail job filter

**Files:**
- Create: `ui/src/routes/Watching.tsx`, `ui/src/routes/AllAgents.tsx`
- Modify: `ui/src/routes/Live.tsx` → move `AgentPanel` to `ui/src/routes/live/AgentPanel.tsx` (exported) and delete `Live.tsx`; `ui/src/routes/Mail.tsx` + `mail/FilterChips.tsx` (job filter: messages whose sender or recipient is an agent of the chosen job)

**Behaviour:**
- Watching: grid of `AgentPanel` for pinned agents that still exist (unknown pins silently dropped from view, kept in storage), unpin button on each card; empty state "Pin agents from a job page to watch them here."
- All agents: `fetchAgentsWithRecent({ recent: 12 })`, grouped by job (job title header, coordinator first), same row component as `AgentTree` (reuse it), filter chips + search across all; clicking a row opens `AgentSidePanel`. Poll every 3 s.
- Mail: job filter select (All jobs + active jobs + recent finished).

- [ ] **Step 1:** Test a pure `groupAgentsByJob(agents: AgentRowWithRecent[], jobs: JobSummaryWire[]): Array<{ job: JobSummaryWire | null; agents: AgentRowWithRecent[] }>` (agents with an unknown run go to a final `job: null` group "Other") in `ui/src/routes/jobs/model.test.ts`. Run → fail.
- [ ] **Step 2: Implement.** Run tests, UI typecheck, lint → pass.
- [ ] **Step 3: Commit** `feat(ui): watching, all agents and mail job filter`.

### Task 15: Docs, build and live verification

**Files:**
- Modify: `docs/windows.md` (replace "Watching and steering agents" with a "Jobs" section: starting jobs, needs-you, job page, watching, all agents, capacity; note `ov update --agents` runs on start), `README.md` Windows paragraph if it names the Live tab
- Build: `ui/dist` via `$BUN run build:ui`

- [ ] **Step 1:** Root `$BUN run typecheck`, `$BUN run lint`; `cd ui && $BUN run typecheck && $BUN run lint && $BUN test`.
- [ ] **Step 2:** Run every test file touched by Tasks 1-14 (list them, run in one `$BUN test …` call); only EBUSY-cleanup failures are acceptable.
- [ ] **Step 3:** `$BUN run build:ui`.
- [ ] **Step 4: Live verification** in a throwaway repo under the session scratchpad (copy, don't junction, any dependencies). Start `ov serve` on a spare port with `bin/ov.cmd`, open the dashboard in Chrome, start two jobs ("add a subtract function with a test", "add a multiply function with a test") in a small Python repo. Check each item in the spec's Verification section and record results (job IDs, agent names, run membership from `ov status --json --all`, merged branches, hook files unchanged after the second start, restart resume).
- [ ] **Step 5: Commit** docs, `ui/dist` and anything fixed during verification.
