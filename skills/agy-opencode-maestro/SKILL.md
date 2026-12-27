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
| Multi-wave async DAG or dependencies on already-launched tasks | `aom_start_task` with local `id`+`dependsOn` and/or `dependsOnTaskIds` |
| Isolated parallel writers | `useWorktree: true` + `aom_integrate_worktree` (safe 3-way apply + cleanup) |
| Follow-up fixes, review remediations or refinements in the same workspace/files of a finished or `needs_input` task | `aom_steer_task` (reuses session & prompt cache; prefer over a cold duplicate) |
| Cooperating workers that need shared decisions/evidence | Opt-in collaboration group (`aom_collab_*`, `aom_team`) |
| Independent second opinions on a high-stakes decision | Parallel read-only `aom_delegate_batch` |

### Execution and coordination tools

| Tool | Purpose |
|---|---|
| `aom_delegate_task` | Single-task delegation (optional bounded `outputContract` JSON Schema). Host-native background task on Antigravity (reactive wakeup); synchronous elsewhere. |
| `aom_delegate_batch` | Parallel batch (1–10 tasks) with topological `dependsOn` waves, `outputContract`, and persisted manifests (`runs/batches/`). Host-native background task on Antigravity. |
| `aom_start_task` | Immediate async launch (1–10 tasks) returning `taskId`s immediately — supports adaptive budgets, local `id`+`dependsOn` DAG waves and `dependsOnTaskIds` (max 10 combined), `outputContract`, and collaboration groups (rolls back on mid-launch failure). |
| `aom_wait_tasks` | Collect up to 20 async task IDs (`mode: "any" \| "all"`, `summaryMode: "full" \| "excerpt" \| "metadata"`). Host-native background task on Antigravity; expiry never cancels workers. Snapshots carry `lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`. |
| `aom_task_status` | Inspect task state, phase, wait reason, model, progress or results (`activeOnly`, `taskIds`, `limit`, `includeResult: false` for compact `resultSummary`); single `taskId` ignores list filters and throws if unknown. |
| `aom_task_logs` | Inspect lossless redacted logs (`tail`, `cursor`, `limit`) for evidence, errors or unexpected progress. |
| `aom_steer_task` | Answer `needs_input`, redirect an active worker, or continue a prior task/session. Returns immediately after resume preparation while the resumed turn executes asynchronously; collect via `aom_wait_tasks` or `aom_task_status`. |
| `aom_cancel_task` | Stop unneeded/unsafe work (queued, waiting, `needs_input`), with optional worktree cleanup. Blocks cancelling live actively-thinking/streaming tasks (`stale: false`) unless `confirmActiveCancel: true`. |
| `aom_integrate_worktree` | Safely integrate a finished worktree into the main working tree (`dryRun`, 3-way conflict check, floor/symlink & verification gates, repo lock, auto-cleanup). |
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

Use `prompt` for the objective, expected deliverable, requirements, exclusions and acceptance evidence. Put paths, scopes, skills and optional `outputContract` in structured fields (`cwd`, `contextFiles`, `writeScope`, `skills`, `outputContract`) rather than repeating them in prose. `contextFiles` are workspace-relative reading hints, not read restrictions. `outputContract` (bounded root-`object` JSON-Schema subset, preflight-validated for unsupported keywords/contradictions) injects schema guidance, validates the final fenced ` ```json ` object, and reports `structured.contract` (`ok`, `data`, `errors`). Built-in `outputContractPreset` shortcuts (mutually exclusive with `outputContract`): `review_findings` for `architect`/`sentinel` reviews, `investigation_report` for structured `explorer` audits, `verification_summary` for check rollups.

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

`useWorktree: true` (for `coder`/`designer`) is for concurrent edits touching overlapping files/shared manifests or risky exploratory refactors needing isolation; otherwise prefer disjoint `writeScope` in the shared tree. When parallel `coder` tasks run builds that emit tracked `dist/` artifacts in a monorepo, use `useWorktree: true` or `--noEmit` checks. Default `worktreeBase: "head"` branches from `HEAD` and warns about uncommitted main-tree edits; `worktreeBase: "working-tree"` snapshots uncommitted tracked and safe untracked changes into the worktree. A worktree is not an OS sandbox.

Inspect `worktreeStatus` (`dirty`, `baseRevision`, `currentMainHead`, `headDrifted`, `unintegratedCommitCount`, `integrationState`) whenever returned (after a restart, call single-task `aom_task_status({taskId})` or `aom_wait_tasks` to refresh live `worktreeStatus` lazily rather than relying on the list-all view):

- Treat `isolated_changes_pending` and `unintegrated_commits` as pending integration, not completed delivery.
- If `integrationState` is `unknown` or `headDrifted` is `true`, inspect the relevant Git state before integrating or cleaning up.
- A `clean_empty` worktree does not independently establish task acceptance.
- Integrate verified worktrees in one step via `aom_integrate_worktree({ taskId })` (use `dryRun: true` to preview files/conflicts; auto-cleans on success). Never discard unintegrated work without authorization; `aom_cancel_task` supports `cleanupWorktree: true` and `forceCleanupWorktree: true`.

### Independent diff review

Use `architect` or `sentinel` with `gitDiffScope: {"mode":"working-tree"}` or `{"mode":"branch","baseRef":"main"}`. Reviewer `gitDiffScope` defaults to a 128,000-character cap (configurable via `diffMaxChars`). Supply requirements without steering the reviewer toward the implementer's conclusion. Account for diff exclusions, truncation, current revision and uninspected paths.

## 5. Time, progress and main-model continuity

Choose time budgets deliberately (milliseconds in tool inputs):

- **Default standalone (`aom_delegate_task` / `aom_start_task` without `timeoutMs`):** Liveness/stall watchdog with separate queue wait — stays alive while progress continues within `stallThresholdMs` (default 120 s; 3× during `receiving_reasoning`, `streaming_output`, `compacting`, active tools or background jobs), aborts promptly if stalled, and enforces a 1,800 s cap with one wrap-up steer 60 s before and bounded 30 s streaming grace steps (up to +120 s / 1,920 s total).
- **Explicit `timeoutMs` (1,000–1,800,000 ms):** strict wall-clock cap; tasks `>= 90 s` still get one pre-deadline wrap-up steer, and tasks `>= 60 s` still get bounded streaming finish grace (+30 s steps up to +120 s) while `streaming_output` grows.
- **Batch (`aom_delegate_batch`):** Overall deadline (default 1,800 s; configurable via `batchDefaultTimeoutMs`, max 1,800 s) covers queueing and dependencies; items receive explicit remaining-budget caps rather than standalone adaptive extensions.
- **Wait (`aom_wait_tasks.timeoutMs`):** wait window only (omitted: `global.waitDefaultTimeoutMs`; explicit 1–300 s), not a worker deadline.

Keep user chat responsive while workers execute — two-layer model:

- **Antigravity (native tool backgrounding):** `mcp_config.json` sets per-tool `background: "always"` on `aom_delegate_task`, `aom_delegate_batch`, and `aom_wait_tasks`, so they run as background tasks — no turn freeze or polling loop; completion and `needs_input` wake reactively.
- **Parallel ad-hoc user work during active waves:** Answer user questions immediately without touching running tasks; dispatch independent extra tasks via `aom_start_task` (read-only tasks skip write locks; writers use disjoint `writeScope` or isolated worktree, mindful of `maxConcurrency`).
- **Foreground-only hosts (no native backgrounding):** launch multi-minute work with `aom_start_task` (omit `timeoutMs` for uncertain duration) and use a non-blocking host timer if available, or `mode: "any"` `aom_wait_tasks` windows (also for short/fast tasks).

**Canonical Antigravity multi-worker monitoring cadence:**

1. Launch the wave with `aom_start_task`.
2. Call `aom_wait_tasks({ taskIds, mode: "any", summaryMode: "excerpt" })` (omit `timeoutMs`, honoring configured `global.waitDefaultTimeoutMs`, default 180 s, customizable in `config.json`), waking immediately on completion or `needs_input`.
3. On each wake, emit one concise progress line with concrete activity (result status, active `lastTool`/breadcrumb, `touchedFiles`/`touchedCount`, `toolCounts`). Across ALL roles, `receiving_reasoning`/`streaming_output` with growing `reasoningChars`/`outputChars` and `stale: false` is live progress even with `0` writes/tool calls — NEVER steer, cancel (`aom_cancel_task` blocks live thinking without `confirmActiveCancel: true`), downgrade `effort`, or pass a fallback `model` merely because a configured primary thinks deeply. Intervene only on concrete pathology (repeated failures, rising `permissionRejectionCount`, or `stale: true` with zero delta), then re-wait.
4. Avoid silent `mode: "all"` waits and manual `schedule`+status polling with background `aom_wait_tasks`.

Inspect `phase`, event age, active tools/jobs, queue and execution time before intervening; slow reasoning, compaction or active tools alone never justify switching models or config.

## 6. Continue, handoff, collaborate and accept

### Session continuation (`aom_steer_task`)

Prefer `aom_steer_task` for follow-up fixes, review remediations or iterative refinements in the same workspace/files of a finished or `needs_input` task to reuse its session and prompt cache instead of a cold duplicate; actual cache hits depend on provider, model and request prefix.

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

- Prefer `handoffFromTaskIds` + `dependsOn`/`dependsOnTaskIds` for ordinary 2–3 task waves; use `createCollaborationGroup` (`enableCollaborationGroup: true` in batch) for larger multi-wave (4+ worker) investigations — settled tasks auto-publish bounded findings to the active group and later/steered peers receive them automatically (`aom_collab_*`, `aom_team`).
- Implicit batch groups close automatically when the batch ends; explicit groups stay open and idle (no slots) until `aom_team({action:"close", groupId})` once members settle (limits: 20 open, 50 retained closed; capacity rejects new groups rather than closing open ones). Coordination remains manager-mediated.
- For interrupted or restarted tasks, inspect actual files, task/session state, warnings and partial evidence before resuming or replacing. Respect pending reconciliation; do not launch conflicting work or assume interruption rolled back edits.

### Acceptance & verification

`completed` is execution status, not unconditional acceptance. Inspect `filesChanged`, `warnings`, `errorCategory`, `actualModelUsed`, `fallbackUsed`, `skillsInjected`, `skillsRecommended`, `skillsUsed`, `structured`, `worktreeStatus` and progress evidence. Partial, failed, cancelled or timed-out tasks may still hold usable evidence or changes. `verifiedByToolEvents` tracks observed numeric exit codes, not correctness or full coverage; parsed `structured.findings` is a bounded view of review text, not proof. Tasks with `verification.ok === false` or `boundaryViolation: true` are never accepted as verified; Maestro runs up to `maxVerificationRepairTurns` (default `1`) bounded same-session repair turns, and remaining failures surface in `Attention` (`verification_failed`) and must be resolved or reported explicitly. Integrate contributions and run the smallest sufficient verification of the user's actual outcome.

## 7. Skills, models and configuration

| Tool | Purpose |
|---|---|
| `aom_doctor` | Diagnose OpenCode connectivity, role/model health, config warnings and recovery state. Pass `controlCenter: "open" \| "status" \| "stop"` to open/reissue a 5-min bootstrap link, inspect secret-free status (default), or stop Control Center. |
| `aom_list_roles` | Discover effective roles, default skills, permissions, models and native agents. |
| `aom_list_models` | Discover live models and supported reasoning variants. |
| `aom_find_skills` | Discover relevant project, global, bundled and OpenCode skills. |
| `aom_configure_role` | Apply authorized user/workspace configuration changes (including `batchDefaultTimeoutMs`, `waitDefaultTimeoutMs` and `diffMaxChars`). |
| `aom_feedback` | Draft a sanitized AOM issue from run telemetry (`action: "draft"`) and submit (`action: "submit"`) only after explicit user approval (`confirmSubmit: true`, matching `draftHash`). |

### Skill selection & precedence

Use discovery when needed, not as a ritual before every call. Precedence is **project → global** (including installed Antigravity plugin skill directories `~/.gemini/config/plugins/*/skills` except Maestro's own skill) **→ bundled → OpenCode catalog**; higher-priority same-name skills shadow bundled defaults.

- When a role's bundled default skill suffices, do not construct a manual `skills` list.
- Pass explicit `skills` when the user requested a specific skill or the task needs specialized methodology; nonempty explicit `skills` suppresses automatic relevance selection, while omitting `skills` or passing `skills: []` does not disable auto-selection.
- Local skill bodies inject up to 64,000 chars each (128,000 total); OpenCode-native-only skills pass via native `skills[]` without double-sending (clean fallback on older servers).
- Distinguish `skillsInjected`, `skillsRecommended` (not proof of use) and `skillsUsed`. Avoid attaching oversized skills that add no value to the task. User `defaultSkills: []` clears role defaults; workspace defaults are additive.

### Models, agents & configuration policy

- Use `agent` only when a discovered native agent fits the task and effective permissions.
- Avoid redundant model overrides. While `allowAdHocModelOverride` is `false`, Maestro rejects manually passing a configured fallback while the primary is healthy — fallbacks are only for automatic runtime error/outage/quota recovery (primary `#variant` overrides remain allowed). `allowAdHocModelOverride: true` permits explicit switching; disabling `strictModelPolicy` widens catalog candidates; `strictExplicitModel: true` disables other-model fallback without disabling same-model Go account recovery.
- Respect effective user (`${PLUGIN_DATA}/config.json`, reported in `configPaths`) and workspace configuration. Do not impose factory-default restrictions over permitted user policy, and never mutate configuration merely to finish an unrelated task.
- **Cold/partial catalog recovery:** Never abandon Maestro or propose replacing user models solely because configured roles probe `unavailable`. Inspect `opencodeGoAccounts` and call `aom_list_models({ refresh: true })` first; `aom_doctor` and model resolution also auto-hydrate stale/partial catalogs.
- **OpenCode Go account quota & soonest-reset-first policy:** With user-only `autoRotateGoAccounts`, eligible quota/rate-limit failures retry the same model on another native credential (up to 3 retries per execution, separate from `maxFallbackAttempts`), selecting the healthy account with the **earliest reset (`monthly.resetsAt` → `weekly.resetsAt`)**. Generic 429 with healthy quota or unavailable usage preserves the account; explicit quota signals recover even when usage probes fail. With no healthy candidate and any unavailable probe, recovery falls back (`model_fallback`, `unverifiedCandidates: true`), not `all_exhausted`.
  - **Never manually switch away from an active healthy Go account (`< 100%`) to a lower-usage/later-resetting account** (do not start a fresh `0%` account while a healthy one with an earlier `monthly.resetsAt` has quota).
  - If manual switching is explicitly requested or the active account is `100%` depleted, **select the healthy account with the earliest `monthly.resetsAt` (then `weekly.resetsAt`)**, never lowest usage %.
