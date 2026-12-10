# Jobs dashboard: many agents, many jobs

Status: draft for approval (2026-12-06)

## Why

The operator wants to hand Overstory several pieces of work at once ("jobs") and run a large number of agents across them. Today's dashboard assumes one job and a handful of agents:

- One coordinator per project, hard-coded as `coordinator` (`ui/src/routes/coordinator/ConsolePage.tsx:22`, `src/commands/serve/coordinator-actions.ts`).
- One run at a time, chosen from a dropdown in the top bar (`ui/src/components/Layout.tsx`).
- The Live tab opens a full streaming panel per agent. It works for 4-8 agents and becomes an unusable wall at 50.
- The Fleet tab is a flat table with no hierarchy and no sense of what each agent is doing.

Nobody can watch 50 agents. The dashboard has to watch them and tell the operator what needs them, while still letting them dive into any one job or agent.

## Goals

1. Several jobs run at the same time in one project, each with its own coordinator, leads and builders, all served by the one `ov serve`.
2. Home is the list of jobs: what was asked, state, agent counts, what is happening now.
3. A "needs you" list, visible from every page, collects what requires the operator: questions and errors addressed to them, stuck or failed agents, merge conflicts, finished jobs.
4. A page per job: chat with its coordinator, its agents as a tree with one line each, and any agent's timeline and controls in a side panel without leaving the page.
5. Live watching is opt-in: the operator pins the agents they want to watch; everything else is a single line.
6. An all-agents view across jobs with filters and search.
7. Responsive with 10 jobs and 100+ agents (25 running at once is the default limit).

## Non-goals

- Several projects in one dashboard. One `ov serve` per project stays; a project switcher is a later step.
- Changing how agents work, decompose or merge, beyond what concurrent jobs require (below).
- Desktop notifications, sounds, mobile layout.
- Raising `agents.maxConcurrent` (25) by default. The operator can raise it in config.

## Anti-goals (failure even if it "works")

- A job's coordinator acts on another job's agents or branches (merging, stopping, nudging them).
- The overview pulls every agent's full event stream, so the page slows as the swarm grows.
- Existing projects lose their history or their current coordinator after upgrading.
- The "needs you" list fills with noise (routine status mail, agents that are simply idle) so it gets ignored.

## Approaches considered

**A. One coordinator per job, all in one project (chosen).** Each job is a run with its own named persistent coordinator. The server already supports this in most places: `coordinatorCommand` accepts an agent name (`src/commands/coordinator.ts:413`, used by `ov discover`), the persistent supervisor and mail loops iterate all persistent sessions by name, and `ov sling` puts a new agent in its parent's run (`src/commands/sling.ts:763`). Gaps are the dashboard, which hard-codes `coordinator`, and a handful of commands that read the single `current-run.txt`. Each job keeps its own conversation, so chats don't mix and one busy coordinator doesn't hold up the others.

**B. One coordinator, jobs as its lead subtrees.** No server change for concurrency; the UI groups agents by lead. Rejected: one conversation mixes every job, the single coordinator becomes the bottleneck at scale, and stopping one job means asking the coordinator to.

**C. One server and repository clone per job.** Strong isolation, no shared-state fixes. Rejected: jobs couldn't share a dashboard or merge into the same branch without extra machinery, and it is the multi-project problem, which is a non-goal.

**Fit with upstream direction.** `docs/direction-multi-swarm-and-containers.md` (working notes, unimplemented) also makes the run the unit ("Run-id is the namespacing primitive", L303-305), adds names to coordinators (L140-142, L185-186), and puts a run ID on the coordinator API (L188-189). This design follows that. It does not adopt that doc's per-run directories (`.overstory/runs/<run-id>/`, L97-102) or `docs/design/containerize-swarms.md`'s per-swarm databases and clones: unique agent names and run-scoped commands (below) are enough for jobs in one repository, and both docs put containers after namespacing.

## Design

### Concepts

- **Job** = a run (`runs` row in sessions.db) plus its coordinator. The job ID is the run ID.
- **Job coordinator** = a persistent headless coordinator session named `coord-<slug>-<4 chars>`, where slug comes from the job title (lowercase letters, digits and hyphens, at most 24 characters) and the suffix is random base36. The name must satisfy the existing agent-name rules.
- The legacy coordinator named `coordinator` (started from the CLI or by older dashboards) is a job like any other.

### Server

**Run title.** Add a nullable `title TEXT` column to `runs` (migration in `src/sessions/store.ts`, same pattern as existing column migrations), `title` on `Run` and `InsertRun` in `src/types.ts`. Runs without a title show the subject of the first operator mail to their coordinator, else "Job started <date>".

**Starting a job.** Generalize `startCoordinatorHeadless(deps)` to take `{ name, title }`. It creates the run with the title, starts the coordinator through the existing headless path with that agent name, then sends the first message. "Already running" checks apply per name, not project-wide.

**Which job an agent belongs to.** Coordinators sling leads (and sometimes scouts or builders) without `--parent` (`agents/coordinator.md:148-164`, `:228`, `:305`). `ov sling` then falls back to `current-run.txt` for the run (`src/commands/sling.ts:765-778`), and the overlay renders the parent as `parentAgent ?? "coordinator"` (`src/agents/overlay.ts:385`, also `:264`, `:288`). With two jobs, job A's leads would join whichever job started last and report to the wrong coordinator. Fix, without changing `parentAgent` (setting it would apply `maxAgentsPerLead`, default 5, to coordinators and change hierarchy validation):

- In `ov sling`, when `--parent` is absent and the caller (`OVERSTORY_AGENT_NAME`) is a persistent coordinator session with a run, the new agent takes the caller's run.
- Add one helper, "who does this agent report to": `parentAgent`, else the run's `coordinatorName` (already stored on `runs`), else `coordinator`. Use it for the overlay's `{{PARENT_AGENT}}`, the lead close-gate message, `abandonFirstTurn`'s parent mail, and any other place that falls back to the literal `coordinator`.
- The UI tree hangs agents with no parent under their run's coordinator.

**Run scoping for concurrent jobs.** `current-run.txt` stays as "most recently started job" for backward compatibility, but nothing that acts on behalf of a coordinator may rely on it. Resolve the caller's run from its session (via `OVERSTORY_AGENT_NAME`) first, then fall back to `current-run.txt`:

- `ov status` (`src/commands/status.ts:343`): a coordinator sees its own job's agents in full, plus one line per other active job (title, coordinator, its leads' names and task IDs), so it can avoid obviously overlapping work without managing it. File scopes are not stored on sessions, so they are not shown; overlapping edits surface as merge conflicts, which reach the needs-you list.
- Task tracker and groups: coordinators are told to check `sd ready` / `bd ready` and `ov group list` (`agents/coordinator.md:217`, `:333`, `:372`), which are project-wide. `ov group create` records its creator; `ov group list` and `ov group status` called by a coordinator default to its own groups. The coordinator prompt says to work only on issues it created in this job, or ones the operator's instructions name. `check-complete`'s `taskTrackerEmpty` trigger stays project-wide (it is off by default) and is documented as such.
- `ov merge --all` (`src/commands/merge.ts:169`): when called by a coordinator, only merge queue entries whose `agent_name` belongs to the caller's run.
- `ov coordinator check-complete` (`src/commands/coordinator.ts:1550`, including its unread-mail check for the literal `coordinator`), `ov run complete`, and the run auto-complete in coordinator stop (`src/commands/coordinator.ts:1042`): use the coordinator session's name and `runId`.
- The coordinator's startup beacon (`src/commands/coordinator.ts:320-324`) names `coordinator` literally; use the session's name.
- `mail_sent` events (`src/commands/mail.ts:338`, `:444`): take `runId` from the sender's session.
- `agents/coordinator.md`: checkpoint path becomes `.overstory/agents/$OVERSTORY_AGENT_NAME/checkpoint.json`; add a short section saying other jobs may be running, that `ov status` shows them only as file scopes, and never to merge, stop or mail another job's agents. Existing projects get this through `ov update --agents`; `Start-Windows.ps1` already refreshes managed files, and the builder confirms that.

**Messages addressed to a literal `coordinator`.** With more than one coordinator these reach the wrong one (or nobody):

- `agents/lead.md:312`, `:411`, `:419` tell leads to send `merge_ready` and `worker_done` with `--to coordinator`. Change to the parent named in the lead's overlay (`{{PARENT_AGENT}}`, already rendered in `templates/overlay.md.tmpl:19`).
- `src/agents/hooks-deployer.ts:370`, the lead close gate's message, says `--to coordinator`. Bake in the lead's parent at deploy time (fall back to `coordinator` when unknown).
- `src/commands/group.ts:303` mails group auto-close to `coordinator`. Record the group's creator (`OVERSTORY_AGENT_NAME` at `ov group create`) and notify it, falling back to `coordinator`.
- `agents/monitor.md`, `agents/supervisor.md` and `agents/orchestrator.md` also say `coordinator`; out of scope (monitor is tmux-only on Windows, supervisor is deprecated, orchestrator is multi-repo).

**The project-root hook config.** Starting a coordinator writes `.claude/settings.local.json` and the Git Bash hook scripts at the project root with that coordinator's name baked in (`src/commands/coordinator.ts:508` → `deployHooks`, `{{AGENT_NAME}}` at `src/agents/hooks-deployer.ts:707`). A second job's coordinator would overwrite the first's, so the first's hook events and guards carry the wrong name. For a persistent capability deployed at the project root, write the name as the runtime `$OVERSTORY_AGENT_NAME` (every hook already exits early when it is unset), so all coordinators share one name-agnostic config.

**Agent names across jobs.** Sessions are unique by name and worktrees live at `.overstory/worktrees/<name>`. `ov sling` already refuses a name held by a running agent (`src/commands/sling.ts:832`). Add: refuse a name whose existing row belongs to a different run that is still active, even if that agent has finished, so one running job cannot overwrite another's agent. The error tells the caller to pick another name. Names from finished jobs can be reused as today; the earlier job then loses that row (known limitation, unchanged from today).

**Job lifecycle.** By default a coordinator never ends its own run (all `coordinator.exitTriggers` are off, `src/config.ts:97`), and both `ov stop` and coordinator stop mark things `completed`, so "finished" and "stopped" look the same today. Add a nullable `end_reason TEXT` column to `runs` (`finished` | `stopped`), set by the actions below; existing completed runs read as `finished`.

- The coordinator prompt's final report (`agents/coordinator.md:356-358`) becomes `--type result` with subject "Job complete". That mail is the "job finished, please review" needs-you item. The coordinator stays running and idle, so the operator can ask follow-ups in the chat; an idle headless coordinator costs no model usage.
- **Finish job** (shown once the coordinator has sent "Job complete"): stops the coordinator and any remaining agents, marks the run `completed` with `end_reason = finished`.
- **Stop job** (always available, two clicks): the same, with `end_reason = stopped`.
- If the coordinator's exit triggers end the run on their own, the run is `finished`.

Job status, first match wins:

1. `failed`: run status `failed`, or the coordinator is `zombie` (the supervisor gave up after three restarts).
2. `stopped` / `done`: run `completed`, by `end_reason`.
3. `needs_you`: the job has an open attention item.
4. `working`: any agent in the job, including the coordinator, is mid-turn.
5. `waiting`: otherwise (the coordinator is alive and nothing is mid-turn).

**Sharing the agent limit.** `agents.maxConcurrent` (25) counts every non-terminal session, so with ten jobs, ten slots would go to mostly idle coordinators. Persistent coordinators stop counting toward it. The top bar shows "N of 25 agents running" and turns amber at the limit, so a job whose coordinator is being refused new agents is explained at a glance; the coordinator already receives the refusal from `ov sling` and retries later. No per-job fairness.

**API.** New routes in `src/commands/serve/rest.ts`, same envelope and CSRF guard:

- `GET /api/jobs` → list, newest first: `{ id, title, coordinator, status, endReason, startedAt, completedAt, counts: { total, busy, idle, done, stuck, failed }, attention, latest: { agent, events } | null, merged }`. `status` as defined under Job lifecycle. `latest` is the most recently active agent and its last 12 events; the UI turns them into one line with `describeLatest`, so there is no second summarizer on the server.
- `POST /api/jobs` `{ title, body }` → `{ id, coordinator }`.
- `POST /api/jobs/:id/finish` → Finish job (above).
- `GET /api/jobs/:id` → the job plus its agents (capability, parent, depth, task, state, live state from `getAgentLiveState`, last activity) and, for each agent, its most recent 12 events.
- `POST /api/jobs/:id/stop` → Stop job: stops the coordinator and every non-terminal agent in the run (existing stop paths).
- `GET /api/attention` → `[{ id, kind, jobId, agent, title, detail, at }]`, kinds below.
- `GET /api/agents?run=<id>|all&recent=12` → existing list, optionally with each agent's recent events (all-agents view and pinned view).
- Existing `/api/coordinator/*` routes take an optional `name` (query or body), defaulting to `coordinator`, so the CLI and old UI keep working.
- `messageAgent` and `stopAgentAction` (`src/commands/serve/agent-actions.ts:116`) route by the literal name `coordinator`; route any persistent coordinator session through the coordinator paths by capability instead.

"Recent events per agent" reads `events` by `(agent_name, created_at)` (existing index), limit 12 per agent, and only for agents that are not completed unless the caller asks. The UI derives the one-line "doing now" with the existing `buildTimeline` + `describeLatest`, so server and UI agree without a second summarizer.

**Agent status buckets** (used by counts, filters and attention):

- busy: a turn is running (live state `turnActive`, or a persistent coordinator mid-turn).
- idle: alive, between turns, no unread mail.
- stuck: busy with no new event for 5 minutes, or state `stalled`.
- failed: state `zombie`, or the last turn ended in an error and no turn followed.
- done: `completed`.

**Attention kinds.** Only these, to keep the list meaningful:

- `question`, `error`, `escalation`: unread mail to `operator` of those types. Cleared when read or replied.
- `result` from a coordinator to `operator` ("Job complete"): shown as "job finished, review it". Cleared when read, or when the job is finished or stopped.
- `stuck`, `failed`: from the buckets above. Cleared when the agent's state changes.
- `merge_conflict`: merge queue entries in `conflict` or `failed` for the job's agents. Cleared when the entry leaves that state.

The operator can dismiss any item; dismissals are kept in the browser (localStorage) keyed by item ID, and an item that changes (new mail, new failure) reappears.

**Live updates.** The UI polls `/api/jobs`, `/api/attention` and the open job every 3 seconds, and uses the existing WebSocket agent rooms only for agents whose timeline is open or pinned. No new WebSocket protocol.

### UI

Navigation: **Jobs** (home), **Watching**, **All agents**, **Mail**. The run dropdown leaves the top bar. The top bar keeps connection status and theme, and gains the **needs you** button with a count, which opens the list as a panel from any page. The browser tab title shows the count, for example `(3) Overstory`.

**Jobs (`/`).** One row per job: status icon, title, status, agent counts, the latest line, age. Needs-you jobs sort first, then working, then the rest by start time. Finished jobs collapse under "Finished (n)". **New job** opens the existing new-run dialog (title + instructions).

```
Jobs                                         ⚑ 3 need you     [+ New job]
● Add login page   working     6 agents: 4 busy, 2 done          12m
     lead-auth: running bun test auth
⚑ Fix flaky CI     needs you   asks: which of two fixes to keep  40m
✓ Upgrade deps     done        merged 3 branches                  2h
```

**Job page (`/jobs/:id`).** Left: the coordinator chat (today's Console page, parameterized by coordinator name). Right: the agent tree (coordinator → leads → workers by `parentAgent`), one line each: status dot, name, capability, task, the "doing now" line, age; filter (all / busy / stuck / done) and search. Clicking a row opens a side panel with the agent's timeline and controls (Send, Open in terminal, Stop), reusing `AgentTimeline` and `AgentControls`; a pin toggle adds it to Watching. Header: title, status, counts, **Finish job** once the coordinator reports it complete, and **Stop job** (two clicks).

```
Add login page                                  working · 6 agents · 12m
-------------------------------------------------------------------------
you: add a login page …        | ● lead-auth        running bun test auth
coordinator: two leads, one    |   ● builder-form   editing Login.tsx
  for the form, one for the API|   ✓ builder-api    done · 3 commits
                               | ● lead-docs        thinking…
[message the coordinator…]     |   ⚠ builder-readme stuck for 6m
```

**Watching (`/watch`).** Today's Live grid, showing only pinned agents (at most 6; pins in localStorage). Empty state explains how to pin.

**All agents (`/agents`).** Rows grouped by job, same columns as the job tree, with filters (busy, stuck, failed, done) and search by name or task. Clicking a row opens the same side panel. No virtualization: a few hundred rows render fine; revisit only if measured otherwise.

**Mail (`/mail`).** Unchanged, plus a job filter.

**Old URLs.** `/coordinator` redirects to the job page of the running legacy `coordinator` if there is one, else Jobs. `/live` redirects to `/watch`. `/agents/:name` stays as the full-page agent view.

## Constraints

- Bun, TypeScript strict, Biome, no new runtime dependencies (UI already has React, react-query, react-router, shadcn components).
- Tests colocated; server routes tested with the real-server harness in `src/commands/serve/agent-routes.test.ts`; UI logic (status buckets, tree building, sorting, attention dismissal) as pure functions with `bun test` in `ui/`.
- Windows first: no tmux, process identity checks unchanged. Linux/macOS paths keep working.
- `ui/dist` rebuilt with `bun run build:ui` at the end.
- Agent prompts (`agents/*.md`) are emitted by Canopy from `.canopy/`; change them with the local `cn` (`.tools/ecosystem/node_modules/.bin/cn.exe`: `cn update`, then `cn emit`) so a later emit does not undo the cross-job rules. The stored lead prompt has drifted from `agents/lead.md` (two `--to coordinator` lines stored, three emitted); reconcile it first, keeping `agents/lead.md` as the content that runs today.

## Verification

- Unit and route tests for everything above; typecheck and lint clean; no new real failures against the baseline test list.
- Live run in a throwaway repository: two jobs started from the dashboard at once, each with a lead and builders. Check: leads that job A's coordinator starts after job B has started still belong to job A; each coordinator sees only its own agents in detail; each lead's `merge_ready` and `worker_done` reach its own coordinator; `ov merge --all` from one does not merge the other's branches; hook events from both coordinators carry the right names; a question to the operator shows in needs-you; stopping one job leaves the other running; a server restart resumes both coordinators.

## Calls made in this design (for the operator to check)

The operator approved the overall shape (jobs list, needs-you, job page, pinned watching, all agents) and left the how to the designer. These are the designer's calls:

1. A job is a run with its own coordinator, in the same project (approach A).
2. A finished job's coordinator waits, idle, for the operator to click Finish job, so follow-up questions stay possible.
3. Coordinators don't count toward the 25-agent limit; the limit itself is unchanged.
4. Agents a coordinator spawns belong to its job through the caller's session, not through `--parent`, so the 5-per-lead cap does not apply to coordinators.
5. Cross-job awareness is light: a coordinator sees other jobs' titles and leads, not their file scopes; tracker isolation is by prompt rule plus group ownership, not tracker tags.
6. Pins (at most 6) and dismissed needs-you items live in the browser, not on the server.
7. Polling every 3 seconds for the overview; WebSocket streams only for open or pinned agents.

## Left to the builder

- Exact component split and file names under `ui/src/routes/`.
- Styling within the existing design system.
- How the merged-branch count is computed (merge queue entries with status `merged` for the job's agents is the expected source).
- Whether recent events are fetched in one SQL query or one per agent, as long as it stays within the existing index.
