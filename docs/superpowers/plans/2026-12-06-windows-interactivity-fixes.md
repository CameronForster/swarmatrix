# Windows Interactivity Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the native-Windows Overstory dashboard a live, steerable view of the swarm: agents run in parallel, their thinking/text/tool output is visible as it happens, every agent can be messaged, stopped or opened in a real terminal, and the coordinator survives a server restart.

**Architecture:** `ov serve` becomes the single owner of agent execution on Windows: it holds a project-level instance lock, runs first turns queued by `ov sling`, tails the coordinator's stream-json log into events.db through the same recorder the turn-runner uses, and resumes (`claude --resume`) persistent agents whose process it lost. The UI gets a pure timeline model (pairing tool calls with results, hiding noise), richer agent pages with controls, and a Live grid.

**Tech Stack:** Bun 1.4 (bun:sqlite, Bun.spawn, bun:test), TypeScript, React 19 + react-query, Windows Terminal / cmd.exe for attach.

**Spec:** the 2026-12-06 audit (conversation) — findings 1–9 and suggested fixes 1–4.

## Global Constraints

- Native Windows is the target; Linux/macOS paths must keep working (guard Windows-only code with `IS_WINDOWS`).
- No new npm dependencies.
- events.db `created_at` column format is unchanged on disk (`YYYY-MM-DDTHH:MM:SS.SSS`, UTC); normalisation happens on read and in query parameters.
- `bun run typecheck`, `bun run lint`, `ui: bun run typecheck && bun run lint`, `ui: bun test` stay clean.
- No test that passed at baseline may fail afterwards; compare with `scratchpad/classify.py` (EBUSY-only cleanup failures are Windows file-lock noise and are not regressions).
- Sling keeps today's synchronous behaviour when no live `ov serve` owns the project or when `--wait` is passed.

## Review Focus

- Server restarted while coordinator mid-turn → coordinator resumes with its prior session; queued operator mail is delivered once, not twice.
- Two `ov serve` processes on one project → second refuses to start with a clear message (stale lock from a crashed server is taken over).
- A stored PID now belongs to an unrelated program → nothing is killed.
- `ov sling` from a lead while serve is running → returns within a second; first turn starts within ~7 s; a first turn that keeps failing stops retrying after 3 attempts and reports an error event.
- Opening a terminal on an agent while its turn is running → refused with a message; while attached, mail is held, then delivered after the terminal closes.

---

### Task 1: UTC timestamps read back as UTC

**Files:** Create `src/utils/sqlite-time.ts`; Modify `src/events/store.ts` (rowToEvent, correlateToolEnd, buildFilterClauses), `src/commands/serve/ws.ts` (rowToStoredEvent), `src/metrics/store.ts` (row mapper); Test `src/utils/sqlite-time.test.ts`, `src/events/store.test.ts`.

**Interfaces — Produces:** `sqliteUtcToIso(value: string): string` (append `Z` when no zone designator); `isoToSqliteUtc(value: string): string` (any parseable time → `YYYY-MM-DDTHH:MM:SS.SSS`, invalid input returned unchanged).

- [ ] Tests: `sqliteUtcToIso("2026-12-04T02:52:38.685") === "2026-12-04T02:52:38.685Z"`; already-zoned values unchanged; `isoToSqliteUtc("2026-12-04T02:52:38.685Z") === "2026-12-04T02:52:38.685"`; store: inserted event `createdAt` ends with `Z`; with `process.env.TZ = "Australia/Brisbane"` a `correlateToolEnd` right after insert yields `durationMs < 5000`; `getByAgent({since})` with a `Z` timestamp equal to a row's time includes that row.
- [ ] Implement; run tests; commit.

### Task 2: Dashboard assets load on nested routes

**Files:** Modify `ui/build.ts` (`publicPath: "/"`).
- [ ] Build; `ui/dist/index.html` references `/chunk-*.js`; `curl /agents/x` then the referenced script path returns `text/javascript`. Commit.

### Task 3: Shared agent-event recorder (thinking, tool names/durations, less noise)

**Files:** Create `src/events/agent-event-recorder.ts`; Modify `src/runtimes/claude.ts` (parseEvents yields `{type:"thinking", text}` for non-empty thinking blocks), `src/agents/turn-runner.ts` (use recorder); Test `src/events/agent-event-recorder.test.ts`, `src/runtimes/claude.test.ts`.

**Interfaces — Produces:** `createAgentEventRecorder(store: EventStore, ctx: { agentName: string; runId: string | null }): { record(event: AgentEvent, sessionId: string | null): void }`. Rules: `tool_use`→`tool_start` (toolName, filtered toolArgs, data); `tool_result`→`tool_end` with toolName and `toolDurationMs` from the matching `callId`, data content capped at 32 000 chars with `"…[truncated N chars]"`; `assistant_message`/`thinking`→`progress`; `result`→`result`; `status` recorded only for subtype `init` (as `session_start`); `error`→`error`.

- [ ] Tests for each rule (pairing, truncation, status filtering, thinking); parser test for thinking block (empty thinking skipped).
- [ ] Implement; turn-runner tests unchanged in outcome vs baseline; commit.

### Task 4: Stream tailer for persistent headless agents

**Files:** Create `src/events/stream-tailer.ts`; Test `src/events/stream-tailer.test.ts`.

**Interfaces — Produces:** `startStreamTailer(opts: { agentName; stdoutLogPath; runId: string | null; eventsDbPath; sessionsDbPath?; runtime: Pick<AgentRuntime,"parseEvents">; fromStart: boolean; pollIntervalMs?: number }): { stop(): Promise<void> }`. Byte cursor persisted in `<stdoutLogPath>.cursor`; with no cursor file `fromStart=false` starts at current EOF. Partial trailing lines are held until complete. `onSessionId` persists `claudeSessionId`.
- [ ] Tests: lines appended after start are recorded via the recorder; restart with cursor does not duplicate; `fromStart=false` skips existing content; split line across two writes recorded once.
- [ ] Implement; commit.

### Task 5: One `ov serve` per project

**Files:** Create `src/commands/serve/instance-lock.ts`; Modify `src/commands/serve.ts` (acquire before binding, release on stop); Test `src/commands/serve/instance-lock.test.ts`.

**Interfaces — Produces:** `acquireServeLock(overstoryDir, info: {port:number; host:string}, deps?): ServeLock` (throws `AgentError` naming the other port when a live serve holds it), `ServeLock.release()`, `readLiveServeLock(overstoryDir, deps?): {pid; port; host; startedAt} | null`. File `.overstory/serve.json`. Liveness = pid running and (Windows) command line contains ` serve`.
- [ ] Tests: acquire/release; second acquire throws while holder alive; dead holder taken over; readLiveServeLock null for stale file. Implement; commit.

### Task 6: Coordinator survives restarts; truthful state; safe kills

**Files:** Create `src/agents/persistent-supervisor.ts`; Modify `src/commands/coordinator.ts` (headless path uses `spawnPersistentHeadless`; stop uses identity check), `src/worktree/process.ts` (expose `exited`), `src/utils/windows-process.ts` (`isAgentProcess`), `src/commands/serve.ts` (start supervisor, stop children on shutdown), `src/commands/serve/coordinator-actions.ts` (state `connected`, send queues), `ui/src/routes/coordinator/StatusPill.tsx`, `ui/src/routes/coordinator/api.ts`; Tests `src/agents/persistent-supervisor.test.ts`, `src/commands/serve/coordinator-actions.test.ts`.

**Interfaces — Produces:** `spawnPersistentHeadless(opts: {agentName; capability; projectRoot; overstoryDir; resumeSessionId?: string|null; profile?: string; env?: Record<string,string>}): Promise<{pid; logDir; stdoutLogPath; stdin}>` (writes `.overstory/agents/<name>/headless.json` `{pid, stdoutLogPath, startedAt}`); `createPersistentSupervisor(ctx): { reconcile(): Promise<void>; onSpawned(name, info): void; shutdown(): Promise<void> }`; `isAgentProcess(pid: number): Promise<boolean>`; `CoordinatorState.connected: boolean`, `headless` now means "no tmux session".
Reconcile rule: non-terminal persistent session, `tmuxSession === ""`, no connection → kill recorded pid only if `isAgentProcess`; resume with claudeSessionId (session row, else first `session_id` in its stdout.log); none found → state `zombie`. Unexpected exit while serve runs → resume, max 3 per 10 min, then `zombie`.
- [ ] Tests with injected spawn/kill/process-check fakes for each rule; StatusPill labels: connected → "running (headless)", headless & !connected → "reconnecting", tmux → "running (tmux)".
- [ ] Implement; commit.

### Task 7: Builders run in parallel

**Files:** Modify `src/commands/sling.ts` (queue first turn when `readLiveServeLock` and not `--wait`), `src/agents/headless-mail-injector.ts` (pending turn first, attach hold, 3-attempt cap), `src/commands/serve.ts` (pass paths; startup recovery of interrupted turns); Create `src/agents/pending-turn.ts`; Tests `src/agents/pending-turn.test.ts`, `src/agents/headless-mail-injector.test.ts`, `src/commands/sling.test.ts`.

**Interfaces — Produces:** `writePendingTurn(overstoryDir, agentName, ndjson)`, `readPendingTurn(...) : string | null`, `clearPendingTurn(...)`, `isAgentAttached(overstoryDir, agentName): boolean` (reads `attached.json`, clears it when its pid is dead). `startTurnRunnerMailLoop(..., opts?: { overstoryDir?: string })` tick order: attached → hold; pending turn → dispatch, clear on exit 0, after 3 failures clear and insert an `error` event; else mail as today. Interrupted-turn recovery (serve start): task-scoped session in `in_turn`, no live `turn.pid`, no pending turn → state `between_turns` + operator mail "Overstory restarted while you were working…".
- [ ] Tests: sling returns without calling runTurn when a live lock exists and writes the pending file; `--wait` keeps sync path; loop dispatches pending turn once and clears it; failing pending turn gives up after 3 tries; attached agent's mail is held.
- [ ] Implement; commit.

### Task 8: Agent controls API + open in terminal

**Files:** Create `src/agents/attach.ts`, `src/commands/serve/agent-actions.ts`; Modify `src/commands/serve/rest.ts` (routes), `src/events/store.ts` + `src/types.ts` (`getRecentByAgent`), `src/commands/serve/rest.ts` (`/api/events?latest=1`); Tests `src/agents/attach.test.ts`, `src/commands/serve/agent-actions.test.ts`.

**Interfaces — Produces:** `POST /api/agents/:name/message {body, subject?}` → mail operator→agent (coordinator routes through `sendToCoordinator`); `POST /api/agents/:name/stop` → `stopCommand` semantics; `POST /api/agents/:name/terminal` → `openAgentTerminal`; `GET /api/agents/:name` adds `{turnActive, attached, pendingFirstTurn}`; `GET /api/events?agent=&latest=1&limit=N` → last N ascending. `openAgentTerminal(session, ctx): Promise<{launched: true; via: "wt"|"cmd"}>` refuses persistent agents, missing claudeSessionId, or active turn; writes `.overstory/agents/<name>/attach.cmd` (env, `cd /d`, `claude --resume <id> --permission-mode bypassPermissions`), launches via `wt.exe -w new new-tab --title "ov <name>" cmd /k <script>` or `cmd.exe /c start`, records attached pid found by scanning processes for `--resume <id>`.
- [ ] Tests with injected launcher/process scan: refusal cases, script contents, attached.json written. REST tests for message/stop/latest.
- [ ] Implement; commit.

### Task 9: Live, readable agent UI

**Files:** Create `ui/src/routes/agent/timeline.ts`, `ui/src/routes/agent/timeline.test.ts`, `ui/src/routes/agent/AgentTimeline.tsx`, `ui/src/routes/agent/AgentControls.tsx`, `ui/src/routes/Live.tsx`; Modify `EventRow.tsx`, `AgentDetail.tsx`, `main.tsx`/`Layout.tsx` (route + nav + global WS for status), `coordinator/Composer.tsx` (Ctrl/Cmd label), `Home.tsx` (empty-state copy), `lib/api.ts`.

**Interfaces — Produces:** `buildTimeline(events: StoredEvent[]): TimelineItem[]` where `TimelineItem = {kind:"text"|"thinking"|"tool"|"result"|"turn"|"mail"|"error"|"other"; id; at; ...}`; tool items carry `{name, summary, output?, durationMs?, pending}`; hook-sourced tool rows dropped when stream-sourced tool rows exist for the agent; `result` dropped when its text equals the previous text item; status noise dropped.
- [ ] Unit tests for each timeline rule with the JSON shapes seen in `ov-smoke` and `C:\test`.
- [ ] Implement components; ui typecheck/lint/test; build; commit.

### Task 10: `ov` from PowerShell + docs

**Files:** Create `bin/ov.cmd`, `bin/overstory.cmd`; Modify `Start-Windows.ps1` (print `ov` hint), `docs/windows.md`, `README.md` (Windows line).
- [ ] `bin\ov.cmd --version` prints the version from cmd and PowerShell. Commit.

### Task 11: Verification

- [ ] typecheck, lint (root + ui), ui tests, targeted bun tests vs baseline (classify.py), `node --test scripts/windows-platform.test.mjs`, `bun test src/e2e/windows.test.ts`.
- [ ] Live run in a throwaway repo on port 7400: start coordinator, one lead + two builders; builder turns overlap; coordinator timeline shows thinking/text; restart serve → coordinator resumes and answers; open-in-terminal launches and holds mail.
