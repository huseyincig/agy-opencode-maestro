---
name: agy-opencode-maestro
description: Use when delegating specialist work to OpenCode through Maestro, coordinating parallel tasks or dependencies, reviewing results, or managing worker sessions and configuration. Not needed for ordinary direct work.
---

# Maestro — Operational Playbook

Apply the existing engineering (`GEMINI.md`) and orchestration (`AGENTS.md`) rules. This playbook explains how to use Maestro's runtime capabilities accurately; it does not add a mandatory workflow, permission policy or review chain. Treat the live MCP tool schemas as the authority for inputs and limits, and consult effective role settings for actual permissions.

## 1. Select the execution shape

### Quick decision guide

| Work situation | Preferred execution shape |
|---|---|
| Small, clear change or quick lookup | Handle directly in Antigravity |
| One bounded specialist task needed immediately | `aom_delegate_task` |
| Independent tasks or a known dependency graph | `aom_delegate_batch` (with `dependsOn`) |
| Long, uncertain-duration, dynamically evolving, or parallel ad-hoc work alongside an active wave | `aom_start_task` (returns `taskId`s immediately) + `aom_wait_tasks` / `aom_task_status` |
| Dependencies on already-launched async tasks | `aom_start_task` with `dependsOnTaskIds` |
| Follow-up, fix or course-correction on an existing task | `aom_steer_task` |
| Cooperating workers that need shared decisions/evidence | Opt-in collaboration group (`aom_collab_*`, `aom_team`) |
| Independent second opinions on a high-stakes decision | Parallel read-only `aom_delegate_batch` |

### Execution and coordination tools

| Tool | Purpose |
|---|---|
| `aom_delegate_task` | Single-task delegation (with optional bounded `outputContract` JSON-Schema validation). On Antigravity it runs as a host-native background task (non-blocking turn, reactive completion wakeup); elsewhere synchronous. |
| `aom_delegate_batch` | Parallel batch (1–10 tasks) with optional topological `dependsOn` waves, `outputContract`, and persisted batch manifests (`runs/batches/`) within one bounded deadline. Host-native background task on Antigravity (see above). |
| `aom_start_task` | Immediate async launch (not host-backgrounded; 1–10 tasks) returning `taskId`s immediately — for dynamic waves or parallel ad-hoc work alongside an active wave. Supports adaptive budgets, `dependsOnTaskIds` (max 10 same-workspace prerequisites), `outputContract`, and collaboration group enrollment (cancels already-started items on mid-launch failure). |
| `aom_wait_tasks` | Collect up to 20 async task IDs via `mode: "any"` or `"all"` and `summaryMode` (`"full"`, `"excerpt"`, `"metadata"`). Host-native background task on Antigravity. An expired wait window never cancels workers. Returned `TaskSnapshot`s expose live activity fields (`lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`) useful for crisp one-line progress updates and concrete stall/repetition diagnosis. |
| `aom_task_status` | Inspect task state, phase, dependency wait reason, model, progress or recent results. Optional filters `activeOnly`, `taskIds`, `limit` inspect active/recent work compactly instead of dumping full history; omit `taskId` to list tasks. A single `taskId` ignores the list filters and throws if unknown. Pass `includeResult: false` on mixed `taskIds`/list peeks to return compact `resultSummary` instead of full `result` bodies (default `true` preserved). Live `TaskSnapshot` activity fields (`lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`) support crisp one-line progress updates and concrete stall/repetition diagnosis. |
| `aom_task_logs` | Inspect lossless redacted logs (`tail`, `cursor`, `limit`) for evidence, errors or unexpected progress. |
| `aom_steer_task` | Answer `needs_input`, redirect an active worker, or continue a prior task/session. Returns immediately after resume preparation while the resumed turn executes asynchronously; collect via `aom_wait_tasks` or `aom_task_status`. |
| `aom_cancel_task` | Stop unneeded or unsafe work (including queued, waiting or `needs_input`), with optional worktree cleanup. |
| `aom_collab_publish` | Publish a bounded, redacted technical entry (`evidence`, `inform`, `question`, `answer`, `blocker`) into an authorized collaboration group. |
| `aom_collab_read` | Read bounded paginated entries, peer membership and unresolved blockers/questions from an authorized group. |
| `aom_team` | Manager-only collaboration lifecycle: `"list"` (open groups, optional `includeClosed`), `"status"`, or `"close"` (idle explicit groups only). |

Waiting `dependsOnTaskIds` successors hold no execution slots, file locks or worktrees until all prerequisites succeed under the same success predicate as static batch, and pin prerequisite evidence at readiness. Effective concurrency always follows runtime limits. When collecting many parallel tasks via `aom_wait_tasks`, prefer `summaryMode: "excerpt"` or `"metadata"` and inspect full details selectively via `aom_task_logs` to keep manager context lean.

## 2. Select the specialist

| Role | Responsibility | Bundled default skill |
|---|---|---|
| `explorer` | Local and external technical investigation, source tracing and research | `codebase-investigation` |
| `architect` | System design, algorithms, contracts, trade-offs and independent architecture/correctness review | `architecture-review` |
| `sentinel` | Security assessment, trust boundaries and independent security review | `security-assessment` |
| `coder` | Software implementation, debugging, refactoring and tests | `implementation-verification` |
| `designer` | Interaction design, UI/UX and frontend implementation | `interface-design` |
| `writer` | Technical documentation and specifications | `technical-writing` |
| `vision` | Visual artifacts and observable interface inspection | `interface-inspection` |

Use a configured custom role when it fits better. `role: "auto"` assists classification when the right specialist is unclear. Choose `effort: "fast"`, `"balanced"`, `"deep"` or `"auto"` for the task and effective model variant mapping; respect configured models and fallback chains.

### Capability boundaries & attachments

- **Read/search & LSP:** All roles have local read/search and native skill access. `explorer` adds LSP, web and configured research MCP access; `architect`, `sentinel`, `coder` and `designer` have LSP.
- **Write scope:** `explorer`, `architect`, `sentinel` and `vision` are read-only. `coder` and `designer` share the same code-write and allowed-shell profile (task intent determines the role). `writer` is scoped to documentation writes (default Markdown/MDX/text; source extensions denied). For Markdown-only `writer` scopes, use `dir/**/*.md` rather than `dir/**`.
- **Native attachments (`attachments[]`):** Supported on `aom_delegate_task`, `aom_delegate_batch` and `aom_start_task` for up to 8 authorized local workspace `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif` or `.pdf` files (`<=10 MB` each, `<=20 MB` total). Maestro checks image vs. PDF model modalities separately, warns when a model omits modality metadata, re-validates files at dispatch after queue waits, and fails closed if the host rejects `files[]`. Browser control or live UI rendering depends on actual host tooling.

## 3. Prepare and dispatch work

Use `prompt` for the objective, expected deliverable, requirements, exclusions and acceptance evidence. Put paths, scopes, skills and optional `outputContract` in structured fields (`cwd`, `contextFiles`, `writeScope`, `skills`, `outputContract`) rather than repeating them in prose. `contextFiles` are workspace-relative reading hints, not read restrictions. When `outputContract` is supplied (a bounded root-`object` JSON-Schema subset, preflight-validated against unsupported keywords and contradictions), Maestro injects schema guidance, validates the worker's final fenced ` ```json ` object, and reports the result in `structured.contract` (`ok`, `data`, `errors`).

- Fan out independent `explorer` slices via `aom_start_task` or `aom_delegate_batch` for broad unknown-scope discovery or codebase-wide bug scans; pass narrowed evidence via `contextFiles` and `handoffFromTaskIds`.
- Dispatch `architect` or `sentinel` directly when a specific architectural or security target is already clear (using `gitDiffScope` for diff-focused reviews).
- Assign compatible write scopes to concurrent writers (including shared manifests, lockfiles, generated files and snapshots). Declare a dependency only when a consumer genuinely requires a producer's output.
- For high-stakes design, security or debugging decisions that benefit from independent second opinions, dispatch 2–3 parallel read-only tasks via `aom_delegate_batch` using distinct authorized models or roles on the same `prompt` and `contextFiles`, then synthesize and judge their evidence directly in Antigravity rather than chaining sequential reviews.

Example `aom_delegate_batch` payload:

```json
{
  "tasks": [
    {"id":"api","role":"coder","prompt":"Fix the specified API error and add focused tests.","writeScope":["src/api.ts","tests/api.test.ts"]},
    {"id":"docs","role":"writer","prompt":"Correct the unrelated installation instructions.","writeScope":["README.md"]}
  ]
}
```

For dependent items (`dependsOn: ["api"]`), the ready queue requires `completed` and no explicit `structured.verification.ok === false`. Failed, cancelled, empty, timed-out or `needs_input` prerequisites block dependents. Upstream summaries are bounded context, not replacements for actual artifacts, and resuming a worker does not automatically revive a prior batch's skipped items.

## 4. Ownership, worktrees and review

### Shared-tree ownership

`writeScope` narrows direct write/edit permissions within the role's `allowedWriteGlobs` (omitted/empty uses the role allowance) without restricting reads or LSP. Overlapping shared-tree writers serialize in-process and across concurrent local Maestro processes via repository-root write leases (with dead-owner OpenCode session reconciliation before eviction). Shell allowlists and direct tools are host-enforced; scripts and child processes can affect files beyond direct edit permissions. Post-run auditing detects unauthorized changes after the turn rather than acting as preventive OS sandboxing or automatic rollback.

### Isolated worktrees & `worktreeStatus`

`useWorktree: true` is available for `coder` and `designer` when separate Git working trees genuinely help. Default `worktreeBase: "head"` branches from `HEAD` and warns about uncommitted main-tree edits; `worktreeBase: "working-tree"` snapshots uncommitted tracked and safe untracked changes into the worktree. A worktree is not an OS sandbox.

Inspect `worktreeStatus` (`dirty`, `baseRevision`, `currentMainHead`, `headDrifted`, `unintegratedCommitCount`, `integrationState`) whenever returned (after a restart, call single-task `aom_task_status({taskId})` or `aom_wait_tasks` to refresh live `worktreeStatus` lazily rather than relying on the list-all view):

- Treat `isolated_changes_pending` and `unintegrated_commits` as pending integration, not completed delivery.
- If `integrationState` is `unknown` or `headDrifted` is `true`, inspect the relevant Git state before integrating or cleaning up.
- A `clean_empty` worktree does not independently establish task acceptance.
- Integrate intended changes into the main working tree and verify the integrated outcome. Never discard unintegrated work without authorization; `aom_cancel_task` supports `cleanupWorktree: true` and a separate destructive `forceCleanupWorktree: true` flag.

### Independent diff review

Use `architect` or `sentinel` with `gitDiffScope: {"mode":"working-tree"}` or `{"mode":"branch","baseRef":"main"}`. Reviewer `gitDiffScope` defaults to a 128,000-character cap (configurable via `diffMaxChars`). Supply requirements without steering the reviewer toward the implementer's conclusion. Account for diff exclusions, truncation, current revision and uninspected paths.

## 5. Time, progress and main-model continuity

Choose time budgets deliberately (milliseconds in tool inputs):

- **Default standalone (`aom_delegate_task` / `aom_start_task` without `timeoutMs`):** Pure liveness/stall watchdog with separate queue waiting — stays alive without arbitrary step extensions or warning noise while progress continues within `stallThresholdMs` (default 120 s; 3× during `receiving_reasoning`, `streaming_output`, `compacting`, active tools or background jobs), aborts promptly if stalled, and enforces a 1,800 s (30 min) safety cap. One wrap-up steer is sent 60 s before the cap, and bounded streaming finish grace adds 30 s steps (up to +120 s / 1,920 s total) while `streaming_output` grows.
- **Explicit `timeoutMs` (1,000–1,800,000 ms):** Enforces a strict wall-clock execution cap. Tasks `>= 90 s` still send one pre-deadline wrap-up steer, and tasks `>= 60 s` still receive bounded streaming finish grace (+30 s steps up to +120 s) while `streaming_output` grows.
- **Batch (`aom_delegate_batch`):** Overall deadline (default 1,800 s; configurable via `batchDefaultTimeoutMs`, max 1,800 s) covers queueing and dependencies; items receive explicit remaining-budget caps rather than standalone adaptive extensions.
- **Wait (`aom_wait_tasks.timeoutMs`):** Wait window only (default 60 s, max 300 s), never the worker execution deadline.

Keep user chat responsive while workers execute — two-layer model:

- **Antigravity (native tool backgrounding):** `mcp_config.json` sets per-tool `background: "always"` on `aom_delegate_task`, `aom_delegate_batch`, and `aom_wait_tasks`, so they automatically run as host-native background tasks — no turn freeze, no 45–60 s polling loop; completion and `needs_input` wake the coordinator reactively.
- **Parallel ad-hoc user work during active waves:** Answer user questions immediately without touching running tasks; dispatch independent extra tasks via `aom_start_task` (read-only tasks skip write locks; concurrent writers should use disjoint `writeScope` or `useWorktree: true` for `coder`/`designer`, mindful of `maxConcurrency` capacity).
- **Foreground-only MCP hosts (no native tool backgrounding):** Launch multi-minute work with `aom_start_task` (without an explicit timeout for uncertain-duration work) and use a non-blocking host timer if available, or short `<= 60 s` `mode: "any"` `aom_wait_tasks` windows (also for collecting short/fast tasks).

**Canonical Antigravity multi-worker monitoring cadence:**

1. Launch the wave with `aom_start_task`.
2. Call background `aom_wait_tasks({ taskIds, mode: "any", timeoutMs: 60000, summaryMode: "excerpt" })`.
3. On each wake (completion, `needs_input`, or 60 s heartbeat), emit one concise user-facing progress line naming each worker's concrete activity (e.g. finished result status, active `lastTool`/breadcrumb, `touchedFiles`/`touchedCount`, `toolCounts`/`toolCount`), never interrupt or steer merely for high `toolCount`, long reasoning, or `0` writes on read-only/investigation phases — intervene only on concrete pathology (repeated identical failing calls, rising `permissionRejectionCount`, or `stale: true` with zero delta across consecutive wakes), and re-wait remaining tasks.
4. Avoid silent `mode: "all", timeoutMs: 300000` waits on active waves and avoid manual `schedule`+status polling loops when host-native background `aom_wait_tasks` is available.

Inspect `phase`, `reasoningChars`, `outputChars`, active tools/background jobs, event age, queue time and execution time before intervening. `stale: true` means missing recent events, not a proven model failure. Do not switch models or alter config merely for slow reasoning, compaction or active tools.

## 6. Continue, handoff, collaborate and accept

### Session continuation (`aom_steer_task`)

Prefer continuing an existing compatible task for related follow-up work to preserve useful session context and avoid unnecessary re-investigation. Session reuse may improve prompt cache utilization, but actual cache hits depend on the provider, model and request prefix.

- Use `delivery: "steer"` for a meaningful course correction or `needs_input` answer, or `"queue"` for a follow-up to an active session. Never steer a queued task.
- If a `needs_input` report is already sufficient and needs no follow-up, close it with `aom_cancel_task`.
- Maestro verifies unarchiving and checks native OpenCode token usage before reusing a session; on policy drift, unarchive failure or context saturation, it rotates cleanly to a fresh session and reports `sessionReused` and `rotationReason`.

### Structured handoff & evidence freshness

Pass `handoffFromTaskIds` (up to 5 prior same-workspace task IDs) or batch/async dependencies to transfer bounded, redacted, nonce-fenced evidence (status, verification, findings, changed paths, revision, per-file freshness tags, worktree status and summary within a 16,000-character budget).

`valid` confirms only that the file fingerprint still matches; it does not prove the worker's claim is correct. Act on freshness tags deliberately:

| Freshness tag | Recommended Antigravity action |
|---|---|
| `valid` | Reuse existing evidence without re-scanning; still evaluate claim correctness |
| `stale` | Re-check the affected source before relying on prior findings |
| `missing` | Verify whether the referenced file was deleted or moved |
| `isolated` | Interpret the finding within the referenced worktree context |
| `unverified` | Perform targeted verification when the decision depends on it |

### Optional collaboration groups & interruption recovery

- Opt in to single-process shared context with `createCollaborationGroup: true` / `collaborationGroupId` (or `enableCollaborationGroup: true` on batch) and coordinate via `aom_collab_publish`, `aom_collab_read` and `aom_team`.
- Implicit static-batch groups close automatically when the batch ends; explicit manager-created groups stay open and idle (holding no worker/model slots) until closed with `aom_team({action:"close", groupId})` once all members are settled (limits: 20 open groups, 50 retained closed groups; capacity rejects new groups rather than closing open ones). Worker-to-worker coordination remains manager-mediated.
- For interrupted or restarted tasks, inspect actual files, task/session state, warnings and partial evidence before resuming or replacing. Respect pending reconciliation; do not launch conflicting work or assume interruption rolled back edits.

### Acceptance & verification

`completed` is execution status, not unconditional acceptance. Inspect `filesChanged`, `warnings`, `errorCategory`, `actualModelUsed`, `fallbackUsed`, `skillsInjected`, `skillsRecommended`, `skillsUsed`, `structured`, `worktreeStatus` and progress evidence. Partial, failed, cancelled or timed-out tasks may still hold usable evidence or file changes. `verifiedByToolEvents` tracks observed numeric exit codes, not correctness or complete test coverage; parsed `structured.findings` is a bounded view of review text, not independent proof. Integrate contributions and run the smallest sufficient verification of the user's actual outcome.

## 7. Skills, models and configuration

| Tool | Purpose |
|---|---|
| `aom_doctor` | Diagnose OpenCode connectivity, role/model health, configuration warnings and recovery state. Its `controlCenter: "open" \| "status" \| "stop"` parameter manages the Control Center: `"open"` starts/reissues a fresh 5-minute bootstrap link (returns `bootstrapUrl`/`bootstrapCode`), `"status"` (default) reports safe running/port state with no secrets, and `"stop"` stops it — use `aom_doctor({ controlCenter: "open" })` to open or reissue Control Center links. |
| `aom_list_roles` | Discover effective roles, default skills, permissions, models and native agents. |
| `aom_list_models` | Discover live models and supported reasoning variants. |
| `aom_find_skills` | Discover relevant project, global, bundled and OpenCode skills. |
| `aom_configure_role` | Apply authorized user/workspace configuration changes (including declarative global settings such as `batchDefaultTimeoutMs` and `diffMaxChars`). |
| `aom_feedback` | Draft a project-agnostic, sanitized AOM issue from recent run telemetry (`action: "draft"`) and open a GitHub issue (`action: "submit"`) only after explicit user approval (`confirmSubmit: true`, matching `draftHash`). |

For the Control Center, pass `controlCenter: "open" | "status" | "stop"` to `aom_doctor`: `"open"` opens the dashboard or reissues a fresh 5-minute bootstrap link, `"status"` is the secret-free default, and `"stop"` stops the detached instance.

### Skill selection & precedence

Use discovery when needed, not as a ritual before every call. Precedence is **project → global** (including installed Antigravity plugin skill directories `~/.gemini/config/plugins/*/skills` except Maestro's own skill) **→ bundled → OpenCode catalog**; higher-priority same-name skills shadow bundled defaults.

- When a role's bundled default skill suffices, do not construct a manual `skills` list.
- Pass explicit `skills` when the user requested a specific skill or the task needs specialized methodology; nonempty explicit `skills` suppresses automatic relevance selection, while omitting `skills` or passing `skills: []` does not disable auto-selection.
- Local skill bodies inject up to 64,000 chars per skill (128,000 chars total); OpenCode-native-only skills not injected as bodies pass via native prompt `skills[]` without double-sending (falling back cleanly on older servers).
- Distinguish `skillsInjected`, `skillsRecommended` (not proof of use) and `skillsUsed`. Avoid attaching oversized skills that add no value to the task. User `defaultSkills: []` clears role defaults; workspace defaults are additive.

### Models, agents & configuration policy

- Use `agent` only when a discovered native agent fits the task and effective permissions.
- Avoid redundant model overrides. `allowAdHocModelOverride` controls explicit models outside the role pool; disabling `strictModelPolicy` may widen catalog candidates; `strictExplicitModel: true` disables other-model fallback without disabling same-model Go account recovery.
- Respect effective user (`${PLUGIN_DATA}/config.json`, reported in `configPaths`) and workspace configuration. Do not impose factory-default restrictions over permitted user policy, and never mutate configuration merely to finish an unrelated task.
- **Cold/partial model catalog recovery:** Never abandon Maestro or propose replacing user models solely because an initial probe shows configured roles `unavailable`. Always inspect `opencodeGoAccounts` and call `aom_list_models({ refresh: true })` to force provider hydration first; Maestro also auto-hydrates stale/partial catalogs during `aom_doctor` and model resolution.
- **OpenCode Go account quota & soonest-reset-first policy:** OpenCode Go account rotation follows user-only `autoRotateGoAccounts`: eligible quota/rate-limit failures automatically retry the same model on another native credential (up to 3 retries per execution, separate from `maxFallbackAttempts`), selecting the healthy account with the **earliest reset timestamp (`monthly.resetsAt` → `weekly.resetsAt`)**. Generic 429 with healthy quota or unavailable usage preserves the account; explicit quota signals can recover even when usage probes fail. When no healthy candidate is selected and any probe was unavailable, recovery falls back (`model_fallback` with `unverifiedCandidates: true`) rather than claiming `all_exhausted`.
  - **Never manually switch away from an active healthy Go account (`< 100%`) to a lower-usage / later-resetting account** (do not start consuming a fresh `0%` account while a healthy account with an earlier `monthly.resetsAt` still has quota left).
  - If manual account switching is explicitly requested or an active account is already `100%` depleted, **always select the healthy account with the earliest `monthly.resetsAt` (then `weekly.resetsAt`)**, never by lowest usage percentage.
