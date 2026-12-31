---
name: agy-opencode-maestro
description: Use by default for any multi-file implementation, refactor, UI/GUI/frontend build, multi-item fix, broad codebase investigation, technical documentation update, or independent architecture/security review — orchestrate OpenCode specialists (explorer, coder, designer, writer, architect, sentinel, vision) via aom_* tools without waiting for the user to ask for Maestro. Skip only for simple questions or trivial single-file edits.
---

# Maestro — Operational Playbook

Apply the engineering (`GEMINI.md`) and orchestration (`AGENTS.md`) rules; this playbook covers runtime usage and adds no workflow, permission policy or review chain. Live MCP tool schemas govern inputs and limits; effective role settings govern permissions.

Native AGY `hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`) enforces Default-to-Maestro routing and shared-tree safety.

## 1. Select the execution shape

### Quick decision guide

| Work situation | Preferred execution shape |
|---|---|
| Simple question, 1–2 file lookup, trivial single-file edit (no active shared-tree writer) or single operational command | Handle directly in Antigravity |
| One bounded specialist task needed immediately | `aom_delegate_task` |
| Independent tasks or a known dependency graph | `aom_delegate_batch` (with `dependsOn`) |
| Long, uncertain-duration, dynamically evolving, or parallel ad-hoc work alongside an active wave | `aom_start_task` (returns `taskId`s immediately) + `aom_wait_tasks` / `aom_task_status` |
| Multi-wave async DAG or dependencies on already-launched tasks | `aom_start_task` with local `id`+`dependsOn` and/or `dependsOnTaskIds` |
| Isolated parallel writers | `useWorktree: true` + `aom_integrate_worktree` (safe 3-way apply + cleanup) |
| Follow-up fixes, review remediations or refinements in the same workspace/files of a finished or `needs_input` task | `aom_steer_task` (reuses session & prompt cache; prefer over a cold duplicate) |
| Cooperating workers that need shared decisions/evidence | Opt-in collaboration group (`aom_collab_*`, `aom_team`) |
| Independent second opinions on a high-stakes decision | Parallel read-only `aom_delegate_batch` |

### Execution and coordination tools

| Tool | Purpose |
|---|---|
| `aom_delegate_task` | Single-task delegation (optional `outputContract` or `outputContractPreset`). Host-native background task on Antigravity (reactive wakeup); synchronous elsewhere. |
| `aom_delegate_batch` | Parallel batch (1–10 tasks) with `dependsOn` waves, `outputContract`/`outputContractPreset`, and persisted manifests (`runs/batches/`). Backgrounded on Antigravity. |
| `aom_start_task` | Immediate async launch (1–10 tasks) returning `taskId`s — adaptive budgets, `id`+`dependsOn`/`dependsOnTaskIds` DAG waves (max 10 combined), output contracts and collaboration groups (atomic rollback on mid-launch failure). |
| `aom_wait_tasks` | Collect up to 20 async task IDs (`mode: "any" \| "all"`, `summaryMode: "full" \| "excerpt" \| "metadata"`). Backgrounded on Antigravity; expiry never cancels workers. Snapshots carry `lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`. |
| `aom_task_status` | Inspect task state, phase, wait reason, model, progress or results (`activeOnly`, `taskIds`, `limit`, `includeResult: false` for compact `resultSummary`); single `taskId` ignores list filters and throws if unknown. |
| `aom_task_logs` | Inspect lossless redacted logs (`tail`, `cursor`, `limit`) for evidence, errors or unexpected progress. |
| `aom_steer_task` | Answer `needs_input`, redirect an active worker, or continue a prior task/session within its original `writeScope`. Returns immediately after resume prep while the resumed turn runs async; collect via `aom_wait_tasks` or `aom_task_status`. |
| `aom_cancel_task` | Stop unneeded/unsafe work (queued, waiting, `needs_input`), with optional worktree cleanup. Blocks cancelling live actively-thinking/streaming tasks (`stale: false`) unless `confirmActiveCancel: true`. |
| `aom_integrate_worktree` | Safely integrate a settled worktree into the main checkout (3-way merge, floor/scope gates, repo lock; options in §4). |
| `aom_collab_publish` | Publish a bounded, redacted technical entry (`evidence`, `inform`, `question`, `answer`, `blocker`) into an authorized collaboration group. |
| `aom_collab_read` | Read bounded paginated entries, peer membership and unresolved blockers/questions from an authorized group. |
| `aom_team` | Manager-only collaboration lifecycle: `"list"` (open groups, optional `includeClosed`), `"status"`, or `"close"` (idle explicit groups only). |

Waiting local `dependsOn` and `dependsOnTaskIds` successors hold no execution slots, file locks or worktrees until prerequisites succeed under the same success predicate as static batch, pin prerequisite evidence at readiness, and separate dependency wait (`dependencyWaitTimeoutMs`, critical-path scaled up to 3 h) from execution `timeoutMs`. When collecting many parallel tasks via `aom_wait_tasks`, prefer `summaryMode: "excerpt"` or `"metadata"` and read full details selectively via `aom_task_logs`.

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

- **Read/search & LSP:** All roles have local read/search and native skill access. `explorer` adds LSP, `websearch` and configured research MCP access; `architect`, `sentinel`, `coder` and `designer` have LSP.
- **OpenCode v2.7.0:** The standalone `webfetch` tool is removed (the `webfetch` permission remains). Maestro's non-overridable floor explicitly denies `subagent`, `task`, `agent`, `external_directory`, `opencode_api`, `opencode_session_*` (create/prompt/interrupt/rename/move) and `worktree_create`.
- **Write scope:** `explorer`, `architect`, `sentinel` and `vision` are read-only. `coder` and `designer` share the same code-write and allowed-shell profile (task intent determines the role). `writer` is scoped to documentation writes (default Markdown/MDX/text; source extensions denied). For Markdown-only `writer` scopes, use `dir/**/*.md` rather than `dir/**`.
- **Native attachments (`attachments[]`):** Supported on `aom_delegate_task`, `aom_delegate_batch` and `aom_start_task` for up to 8 authorized local workspace `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif` or `.pdf` files (`<=10 MB` each, `<=20 MB` total). Maestro checks image vs. PDF model modalities separately, warns when a model omits modality metadata, re-validates files at dispatch after queue waits, and fails closed if the host rejects `files[]`. Browser control or live UI rendering depends on actual host tooling.

## 3. Prepare and dispatch work

Use `prompt` for the objective, expected deliverable, requirements, exclusions and acceptance evidence. Put paths, scopes, skills and contracts in structured fields (`cwd`, `contextFiles`, `writeScope`, `skills`, `outputContract`/`outputContractPreset`) rather than repeating them in prose. `contextFiles` are workspace-relative reading hints, not read restrictions. `outputContract` (bounded root-`object` JSON-Schema subset, preflight-validated) injects schema guidance, validates the final fenced ` ```json ` object, and reports `structured.contract` (`ok`, `data`, `errors`, plus `dataOmitted: true` when valid JSON exceeds 32 KB `MAX_DATA_BYTES`). Built-in `outputContractPreset` shortcuts (mutually exclusive with `outputContract`): `review_findings` (`architect`/`sentinel`), `investigation_report` (`explorer`), `verification_summary` (check rollups).

Schema keywords — **supported:** `type` (one string), `properties`, `required`, `items`, `additionalProperties` (boolean), `enum`, `const`, `minLength`/`maxLength`, `minItems`/`maxItems`, `minimum`/`maximum`, `title`, `description`. **Rejected:** all others, including `$ref`, `$defs`, `pattern`, `format`, `allOf`/`anyOf`/`oneOf`/`not` and `if`/`then`/`else`.

- Fan out independent `explorer` slices via `aom_start_task` / `aom_delegate_batch` for broad discovery or codebase-wide bug scans; pass narrowed evidence via `contextFiles` and `handoffFromTaskIds`.
- Dispatch `architect` or `sentinel` directly when an architectural or security target is clear (use `gitDiffScope` for diff reviews).
- Assign compatible write scopes to concurrent writers (including manifests, lockfiles, generated files, snapshots). Declare dependencies only when a consumer needs a producer's output.
- For high-stakes second opinions, give 2–3 read-only batch tasks with distinct authorized models or roles the same `prompt` and `contextFiles`, then synthesize.

```json
{"tasks":[{"id":"api","role":"coder","prompt":"Fix API error and add focused tests.","writeScope":["src/api.ts","tests/api.test.ts"]},{"id":"docs","role":"writer","prompt":"Fix installation docs.","writeScope":["README.md"]}]}
```

Dependent items (`dependsOn`) require `completed` and no `structured.verification.ok === false`; failed, cancelled, empty, timed-out or `needs_input` prerequisites block dependents. Upstream summaries are bounded context, not artifact replacements, and resuming a worker does not revive skipped batch items.

## 4. Ownership, worktrees and review

### Shared-tree ownership

`writeScope` narrows direct writes within `allowedWriteGlobs` (omitted/empty uses the role allowance) without restricting reads/LSP. Overlapping shared-tree writers serialize in-process and across local Maestro processes via repository-root write leases (with dead-owner OpenCode session reconciliation). Shell allowlists are host-enforced, not OS sandboxes; post-run auditing detects unauthorized changes after the turn rather than preventing or rolling them back.

### Isolated worktrees & `worktreeStatus`

Use `useWorktree: true` (`coder`/`designer`) for concurrent edits touching overlapping files/shared manifests, monorepo builds emitting tracked `dist/` (or use `--noEmit`), or risky exploratory refactors; otherwise prefer disjoint `writeScope`. `worktreeBase: "head"` (default) branches from `HEAD` and warns if dirty; `"working-tree"` snapshots uncommitted tracked and safe untracked changes. Not an OS sandbox.

Inspect `worktreeStatus` (`dirty`, `baseRevision`, `currentMainHead`, `headDrifted`, `unintegratedCommitCount`, `integrationState`); after a restart, call single-task `aom_task_status({taskId})` or `aom_wait_tasks` to refresh it lazily:

- Treat `isolated_changes_pending` and `unintegrated_commits` as pending integration; `clean_empty` alone does not establish acceptance.
- If `integrationState` is `unknown` or `headDrifted` is `true`, inspect Git state before integrating or cleaning up.
- Integrate verified worktrees via `aom_integrate_worktree({ taskId })` (`dryRun: true` first; opt-ins `allowDriftedHead`, `allowUnverified`, `allowPartial` override individual gates but never boundary violations; auto-cleans unless `cleanupWorktree: false`, partial salvage, or omitted `gitignored` outputs exist). Persisted `worktreeBaselineTree` deltas survive restarts. Never discard unintegrated work without authorization (`aom_cancel_task` supports `cleanupWorktree`/`forceCleanupWorktree`).

### Independent diff review

Use `architect`/`sentinel` with `gitDiffScope: {"mode":"working-tree"}` or `{"mode":"branch","baseRef":"main"}` (`diffMaxChars` default 256,000, ceiling 500,000). `dist/**`, `build/**`, lockfiles and maps are excluded by default; truncation packs source first. State requirements without steering the reviewer toward the implementer's conclusion; account for exclusions, truncation and uninspected paths.

## 5. Time, progress and main-model continuity

Choose time budgets deliberately (milliseconds in tool inputs):

- **Default standalone (`aom_delegate_task` / `aom_start_task` without `timeoutMs`):** Liveness/stall watchdog with separate queue and dependency wait (`dependencyWaitTimeoutMs` does not consume execution time) — stays alive while progress continues within `stallThresholdMs` (default 120 s; 3× during `receiving_reasoning`, `streaming_output`, `compacting`, active tools or background jobs), aborts if stalled, and enforces a 1,800 s cap with one wrap-up steer 60 s before and +30 s streaming grace steps (up to +120 s / 1,920 s).
- **Explicit `timeoutMs` (1,000–1,800,000 ms):** strict wall-clock cap; tasks `>= 90 s` still get one pre-deadline wrap-up steer, and tasks `>= 60 s` still get bounded streaming finish grace (+30 s steps up to +120 s) while `streaming_output` grows.
- **Batch (`aom_delegate_batch`):** Overall deadline (default 1,800 s; configurable via `batchDefaultTimeoutMs`, max 1,800 s) covers queueing and dependencies; items receive explicit remaining-budget caps rather than standalone adaptive extensions.
- **Wait (`aom_wait_tasks.timeoutMs`):** wait window only (omitted: `global.waitDefaultTimeoutMs`; explicit 1–300 s), not a worker deadline.

Keep user chat responsive while workers execute — two-layer model:

- **Antigravity:** `mcp_config.json` sets `background: "always"` on `aom_delegate_task`, `aom_delegate_batch` and `aom_wait_tasks`; completion and `needs_input` wake reactively.
- **Extra work during active waves:** answer questions without touching running tasks; dispatch extra tasks via `aom_start_task` (writers use disjoint `writeScope` or a worktree, never direct shared-tree edits).
- **Foreground-only hosts (no native backgrounding):** launch multi-minute work with `aom_start_task` (omit `timeoutMs` for uncertain duration) and use a non-blocking host timer if available, or `mode: "any"` `aom_wait_tasks` windows (also for short/fast tasks).

**Canonical Antigravity multi-worker cadence:** (1) Launch via `aom_start_task`; (2) repeat `aom_wait_tasks({ taskIds, mode: "any", summaryMode: "excerpt" })` (omit `timeoutMs`: `global.waitDefaultTimeoutMs`, default 180 s); (3) on each wake, emit one concise progress line (`status`, `lastTool`/breadcrumb, `touchedFiles`/`touchedCount`, `toolCounts`) — across ALL roles, `receiving_reasoning`/`streaming_output` with growing chars and `stale: false` is live progress even with `0` writes/tool calls, so NEVER steer, cancel (`aom_cancel_task` blocks live thinking without `confirmActiveCancel: true`), downgrade `effort`, or pass a fallback `model` for slow thinking; intervene only on concrete pathology (repeated failures, rising `permissionRejectionCount`, `stale: true` with zero delta), then re-wait; (4) avoid silent `mode: "all"` waits and manual `schedule` polling.

Inspect `phase`, event age, active tools/jobs, queue and execution time before intervening; slow reasoning, compaction or active tools alone never justify switching models or config.

## 6. Continue, handoff, collaborate and accept

### Session continuation (`aom_steer_task`)

Prefer `aom_steer_task` for follow-up fixes, review remediations or refinements within the same `writeScope`/files of a finished or `needs_input` task to reuse session and prompt cache (dispatch a new task for files outside that `writeScope`).

- Use `delivery: "steer"` for course corrections or `needs_input` answers, or `"queue"` for active-session follow-ups. Never steer a queued task; close sufficient `needs_input` reports with `aom_cancel_task`.
- Maestro verifies unarchiving and native token usage before reusing a session; on policy drift, unarchive failure, context saturation, or removed worktree (`rotationReason: "worktree_removed"`), it rotates cleanly to a fresh session and reports `sessionReused` and `rotationReason`.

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

- Prefer `handoffFromTaskIds` + `dependsOn`/`dependsOnTaskIds` for 2–3 task waves; use `createCollaborationGroup` (same flag on `aom_start_task` and `aom_delegate_batch`) for larger 4+ worker multi-wave investigations — settled tasks auto-publish bounded findings to active/steered peers (`aom_collab_*`, `aom_team`).
- Implicit batch groups close on batch end; explicit groups stay open/idle until `aom_team({action:"close", groupId})` once settled (limits: 20 open, 50 retained closed). Coordination stays manager-mediated.
- For interrupted/restarted tasks, inspect files, state, warnings and partial evidence before resuming/replacing; respect pending reconciliation and never assume rollback.

### Acceptance & verification

`completed` is execution status, not acceptance. Inspect `filesChanged`, `warnings`, `errorCategory`, `actualModelUsed`, `fallbackUsed`, `skillsInjected`/`skillsRecommended`/`skillsUsed`, `structured`, `worktreeStatus` and progress evidence; partial/failed/cancelled tasks may still hold usable changes. `verifiedByToolEvents` tracks observed exit codes, not full coverage; `structured.findings` is a bounded view, not proof. Tasks with `verification.ok === false`, `contract.ok === false`, or `boundaryViolation: true` are never accepted as verified (and inspect `auditIncomplete` warnings before accepting); Maestro runs up to `maxVerificationRepairTurns` (default `1`) bounded same-session repair turns, and unresolved failures surface in `Attention` (`verification_failed`) and must be resolved or reported explicitly. Verify the user's actual integrated outcome.

`TaskResult.nextActions` suggests follow-ups to check against evidence and authority: `useWorktree`, `aom_integrate_worktree`, `aom_steer_task` or `gitDiffScope` review.

## 7. Skills, models and configuration

| Tool | Purpose |
|---|---|
| `aom_doctor` | Diagnose OpenCode connectivity, role/model health, config warnings and recovery state. Pass `controlCenter: "open" \| "status" \| "stop"` to open/reissue a 5-min bootstrap link, inspect secret-free status (default), or stop Control Center. |
| `aom_list_roles` | Discover effective roles, default skills, permissions, models and native agents. |
| `aom_list_models` | Discover live models and supported reasoning variants. |
| `aom_find_skills` | Discover relevant project, global, bundled and OpenCode skills. |
| `aom_configure_role` | Apply authorized user/workspace configuration changes (including `batchDefaultTimeoutMs`, `waitDefaultTimeoutMs`, `maxVerificationRepairTurns`, and `diffMaxChars`). |
| `aom_feedback` | Draft a sanitized AOM issue from run telemetry (`action: "draft"`) and submit (`action: "submit"`) only after explicit user approval (`confirmSubmit: true`, matching `draftHash`). |

### Skill selection & precedence

Discover skills when needed, not as a ritual. Precedence: **project → global** (including installed plugin skills `~/.gemini/config/plugins/*/skills` except Maestro's own) **→ bundled → OpenCode catalog**; higher-priority same-name skills shadow bundled defaults.

- Omit `skills` when the role's bundled default suffices. Nonempty explicit `skills` suppresses automatic relevance selection; omitting `skills` or passing `skills: []` keeps auto-selection enabled.
- Local skill bodies inject up to 64,000 chars each (128,000 total); native-only skills pass via OpenCode `skills[]` without double-sending. Distinguish `skillsInjected`, `skillsRecommended` (not proof of use) and `skillsUsed`. User `defaultSkills: []` clears role defaults; workspace defaults are additive.

### Models, agents & configuration policy

- Use `agent` only when a discovered native agent fits the task and effective permissions.
- Avoid redundant model overrides. While `allowAdHocModelOverride` is `false`, passing a configured fallback while the primary is healthy is rejected — fallbacks are for automatic runtime error/outage/quota recovery (primary `#variant` overrides remain allowed). `allowAdHocModelOverride: true` permits explicit switching; disabling `strictModelPolicy` widens catalog candidates; `strictExplicitModel: true` disables other-model fallback without disabling same-model Go recovery.
- Respect effective user (`${PLUGIN_DATA}/config.json`, `configPaths`) and workspace configuration; never mutate config merely to finish an unrelated task.
- **Cold/partial catalog recovery:** Never abandon Maestro or replace user models solely because roles probe `unavailable`; inspect `opencodeGoAccounts` and call `aom_list_models({ refresh: true })` first (`aom_doctor` and model resolution also auto-hydrate).
- **OpenCode Go quota & soonest-reset-first policy:** With user-only `autoRotateGoAccounts`, eligible quota/rate-limit failures retry the same model on another credential (up to 3 retries, separate from `maxFallbackAttempts`), selecting the healthy account with the **earliest reset (`monthly.resetsAt` → `weekly.resetsAt`)**. Generic 429 with healthy/unavailable usage preserves the account; explicit quota signals recover even when usage probes fail. With no healthy candidate and any unavailable probe, recovery falls back (`model_fallback`, `unverifiedCandidates: true`), not `all_exhausted`.
  - **Never manually switch away from a healthy active Go account (`< 100%`)**; if asked to switch or it is depleted, apply the same earliest-reset order, never lowest usage %.
