---
name: agy-opencode-maestro
description: Use when delegating specialist work to OpenCode through Maestro, coordinating parallel tasks or dependencies, reviewing results, or managing worker sessions and configuration. Not needed for ordinary direct work.
---

# Maestro — Operational Playbook

Apply the existing engineering and orchestration rules. This skill explains how to use Maestro's actual capabilities; it does not introduce another workflow, permission policy or mandatory review process. Use the live MCP tool schemas as the authority for inputs and limits; consult current effective role settings for actual permissions.

## 1. Select the execution shape

| Tool | Use when |
|---|---|
| `aom_delegate_task` | One bounded task whose result you need before continuing. |
| `aom_delegate_batch` | Independent tasks or a known dependency graph within one bounded batch. |
| `aom_start_task` | Long, uncertain or independent work that can run while you coordinate other work. Supports up to 10 tasks, optional `dependsOnTaskIds` on already-issued task IDs, and optional collaboration group enrollment. |
| `aom_wait_tasks` | Collect asynchronous results using `mode: "any"` or `"all"`, with optional `summaryMode` (`"full"`, `"excerpt"`, or `"metadata"`) to keep multi-task responses compact. |
| `aom_task_status` | Inspect task state, phase, dependency wait reason, model, progress or recent results. Omit `taskId` to list tasks. |
| `aom_task_logs` | Inspect relevant evidence, errors or unexpected progress using `tail`, `cursor` and `limit`. |
| `aom_steer_task` | Answer a question, redirect an active worker or continue a previous task/session when supported. |
| `aom_cancel_task` | Stop work that is no longer needed or cannot safely continue (including waiting or `needs_input`); optionally clean up its worktree. |
| `aom_collab_publish` | Publish a bounded, redacted technical entry (`evidence`, `inform`, `question`, `answer`, `blocker`) into an authorized collaboration group. |
| `aom_collab_read` | Read bounded paginated entries, peer membership and unresolved blockers/questions from an authorized collaboration group. |
| `aom_team` | Manager-only collaboration group lifecycle: `action: "list"` (authorized open groups, optional `includeClosed`), `"status"` (compact member/dependency/question/blocker summary), or `"close"` (end an idle explicit group once all members are settled). |

Use synchronous execution when the result is needed immediately. Prefer asynchronous execution for uncertain-duration work that benefits from adaptive budgets or concurrent coordination. Batch and asynchronous multi-start accept up to 10 tasks per call; effective concurrency remains subject to runtime limits. For async dependencies on already-started same-workspace tasks, pass `dependsOnTaskIds` (max 10): waiting successors hold no execution slots, file locks or worktrees until all prerequisites succeed under the same success predicate as static batch, and pin prerequisite evidence at readiness. `aom_wait_tasks` accepts up to 20 task IDs; a wait window expiring does not cancel their execution.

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

Use a configured custom role when it fits better. `role: "auto"` assists classification when the appropriate specialist is unclear. Choose `effort: "fast"`, `"balanced"`, `"deep"` or `"auto"` to suit the task and effective model variant mapping. Respect the configured main model and fallback chain; do not substitute models merely for speed or convenience.

All roles have local read/search and native skill permissions. Explorer also has LSP, web and configured research MCP access; architect, sentinel, coder and designer have LSP. Explorer, architect, sentinel and vision are read-only. Coder/designer may edit authorized paths and run allowed shell commands; writer is intended for authorized documentation writes (default Markdown/MDX/text, source extensions denied). Designer and coder share the same code-write capability profile; task intent determines their specialization. Tasks across `aom_delegate_task`, `aom_delegate_batch` and `aom_start_task` support native local `attachments` (up to 8 authorized workspace `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif` or `.pdf` files, `<=10 MB` each, `<=20 MB` total); Maestro validates image vs. PDF model input modalities separately (rejecting known-incompatible models, emitting a warning when a model omits modality metadata, re-validating files at dispatch after queue waits, and failing closed if the host rejects `files[]`). Browser control or live UI rendering still depends on actual host/tooling availability.

## 3. Prepare and dispatch work

Use `prompt` for the objective, expected deliverable, relevant requirements, exclusions and sufficient acceptance evidence. Use `cwd`, `contextFiles`, `writeScope`, `skills` and other structured fields for their respective purposes rather than duplicating them in prose. `contextFiles` are workspace-relative reading hints, not a restriction on reading. Give specialists freedom to choose methods within the task and effective permissions. No fixed skill, tool sequence, worker count or task file count is required.

Partition substantial work by independent outcomes, actual contracts and ownership, not an arbitrary file count. Start compatible work together; do not wait for an unrelated investigation before starting an already clear implementation. For broad unknown-scope discovery or general bug-hunting scans, fan out independent `explorer` slices via `aom_start_task` or `aom_delegate_batch` and pass relevant evidence to follow-up specialists through `contextFiles` and `handoffFromTaskIds`; dispatch `architect` or `sentinel` directly only when a specific architectural or security target is already clear (using `gitDiffScope` for diff-focused reviews). Assign compatible scopes to concurrent writers, including shared manifests, lockfiles, generated artifacts and snapshots. A dependency is needed only when a consumer actually requires a producer's output.

Example arguments for `aom_delegate_batch` (adapt paths, tasks and time budget to the project):

```json
{
  "tasks": [
    {"id":"api","role":"coder","prompt":"Fix the specified API error and add focused tests.","writeScope":["src/api.ts","tests/api.test.ts"]},
    {"id":"docs","role":"writer","prompt":"Correct the unrelated installation instructions.","writeScope":["README.md"]}
  ]
}
```

For a dependent item, specify `dependsOn: ["api"]` using the producer's batch item ID. The ready queue starts a consumer after its dependencies succeed; the runtime success predicate requires `completed` and no explicit `structured.verification.ok === false`. Failed, cancelled, empty, timed-out or needs-input prerequisites block their dependents. Upstream summaries are bounded context, not a replacement for the actual artifact. If acceptance requires judgment beyond the runtime predicate, inspect the prerequisite before dispatching its consumer. A resumed worker does not automatically revive an earlier batch's skipped items.

When a high-stakes design, security or debugging decision genuinely benefits from independent second opinions, dispatch 2–3 parallel read-only tasks via `aom_delegate_batch` with distinct authorized models (or roles) on the same prompt and `contextFiles`, then synthesize and judge their evidence directly in Antigravity rather than chaining sequential reviews.

## 4. Ownership, worktrees and review

`writeScope` narrows effective direct write/edit permissions within the role's `allowedWriteGlobs`; omitted/empty scope uses the effective role allowance. It does not narrow ordinary read or LSP permissions to those paths. Shared-tree writers with overlapping scopes serialize within the process and across concurrent local Maestro processes via repository-root write leases (with dead-process OpenCode session reconciliation before reclaiming a lease), while `useWorktree: true` tasks run independently without blocking shared-tree leases. Shell allowlists and direct-tool permissions are host-enforced; project scripts and child processes can have effects beyond direct edit permissions. Account for generated outputs and shared resources when scheduling. Post-run auditing detects relevant changes but is not preventive OS isolation or automatic rollback.

`useWorktree: true` is available for coder/designer when separate Git working trees genuinely help. By default (`worktreeBase: "head"`) it branches from `HEAD` and warns when uncommitted edits exist in the main working tree; pass `worktreeBase: "working-tree"` to snapshot current uncommitted tracked and safe untracked changes into the isolated worktree. A worktree is not an OS sandbox. Inspect its returned `worktreePath`, integrate the intended changes into the main working tree, and verify the integrated outcome. Do not discard unintegrated work. `aom_cancel_task` supports `cleanupWorktree: true` and a separate destructive `forceCleanupWorktree` option; use force only when explicitly authorized to discard the changes.

For independent review, use architect or sentinel with `gitDiffScope: {"mode":"working-tree"}` or `{"mode":"branch","baseRef":"main"}` as appropriate. Supply the requirements without leading the reviewer toward the implementer's conclusion. Account for diff exclusions, truncation, current revision and evidence gaps; do not infer full repository coverage from a limited diff.

## 5. Time, progress and main-model continuity

Choose time budgets deliberately. Current runtime behavior (milliseconds in tool inputs):

- `aom_delegate_task` and `aom_start_task`: omitting `timeoutMs` uses a 120-second initial execution budget, with separate queue waiting and controlled progress-based extensions of up to 60 seconds per step, capped at 1,800 seconds (30 minutes) of execution while observed progress continues within `stallThresholdMs` (up to 120 s). Bounded streaming finish grace applies in 30-second steps (up to +120 seconds / 1,920 seconds total) only while `streaming_output` continues growing with recent progress, and one wrap-up steer is sent 60 seconds before the cap on adaptive standalone tasks. Extensions require recent observed progress and active work; they are not guaranteed.
- An explicit task or resume `timeoutMs` disables speculative 60-second adaptive extensions. The tool accepts 1,000–1,800,000 ms. Real-scale explicit tasks (`>= 90 s`) still send one pre-deadline wrap-up steer, and tasks (`>= 60 s`) still receive bounded streaming finish grace in 30-second steps (up to +120 seconds) only while `streaming_output` continues growing with recent progress. Queue waiting is guarded separately; this is not a promise of the same total wall-clock duration for standalone tasks.
- `aom_delegate_batch` has an overall deadline (default 240 seconds, maximum 1,800 seconds) including queueing and dependencies; its items receive explicit remaining-budget limits. Omitting an item's timeout does not enable standalone adaptive extensions inside a batch.
- `aom_wait_tasks.timeoutMs` is a wait window (default 60 seconds, maximum 300 seconds), not the worker execution deadline. Collect unfinished tasks later using their IDs.

For uncertain-duration work, use `aom_start_task` without an explicit timeout when adaptive execution is desired; collect with `aom_wait_tasks` while preserving the user's actual deadline requirements. Do not set a short explicit timeout merely to make a synchronous call return sooner.

Inspect `phase`, `reasoningChars`, `outputChars`, active tools/background jobs, event age, queue and execution times. `stale: true` indicates missing recent events, not a proven model failure. Long reasoning, text generation, compaction and active tools are not reasons to switch models. Investigate the actual session and available evidence before steering, cancelling or retrying. Use the configured fallback and account-rotation behavior for genuine supported technical failures; do not change configuration to work around ordinary slowness.

## 6. Continue, recover and accept

For `needs_input` or partially finished work that needs a quick follow-up within the same scope, prefer `aom_steer_task({taskId, message})` on the existing task to preserve its warm prompt cache rather than spawning a cold replacement task; if the returned report is already sufficient and needs no follow-up, close a `needs_input` task with `aom_cancel_task` so it does not remain pending. Use `delivery: "steer"` for a meaningful course correction, or `"queue"` for a follow-up to the active session. Do not steer a queued task. A continuation verifies that the archived session can be unarchived and checks native OpenCode token utilization before reusing it; if policy drifted, unarchive failed, or native context is saturated, Maestro rotates cleanly to a fresh session and reports `sessionReused` and `rotationReason`.

Use `handoffFromTaskIds` (up to five prior same-workspace task IDs) or batch/async dependencies for unified structured handoff: Maestro transfers bounded, redacted, nonce-fenced evidence (status, verification, findings, changed paths, revision and per-file freshness tags `valid`/`stale`/`missing`/`isolated`/`unverified`, worktree visibility and summary within a 16,000-character total budget) without duplicating sources. For optional shared context across cooperating tasks within one Maestro process, opt in with `createCollaborationGroup: true` / `collaborationGroupId` (or `enableCollaborationGroup: true` on batch) and coordinate via `aom_collab_publish`, `aom_collab_read` and `aom_team` (`list`, `status`, `close`). Implicit static-batch groups close automatically when their batch ends; explicit manager-created groups stay open and idle (holding no worker or model slots) after members finish so you can inspect results and add follow-up tasks, then close deliberately with `aom_team({action:"close", groupId})` once no member is running, queued, resuming, transitioning, needs input or pending reconciliation (up to 20 open groups and 50 retained closed groups; capacity rejects new groups rather than silently closing open ones). Worker-to-worker coordination remains manager-mediated via collaboration tools and `aom_steer_task` rather than direct worker-to-worker HTTP calls. For interrupted work, inspect actual files, task/session status, warnings and available partial evidence before resuming or creating a replacement. Respect pending reconciliation; do not launch conflicting work or assume interruption rolled back changes. Avoid repeated status polling when the wait tool suffices.

`completed` is execution status, not unconditional acceptance. Inspect relevant `filesChanged`, `warnings`, `errorCategory`, `actualModelUsed`, `fallbackUsed`, `skillsInjected`, `skillsRecommended`, `skillsUsed`, `structured` and progress evidence where returned. Empty, failed, cancelled and timed-out results may still contain useful evidence or partial effects. Preserve successful independent work. `verifiedByToolEvents` describes completeness of observed numeric command exit codes, not correctness or complete test coverage; check the actual commands and results. For architect/sentinel/vision, parsed `structured.findings` is a bounded convenience view of the text, not independent confirmation or exhaustive coverage. Review findings are claims to assess, not automatic defects or mandatory changes.

Integrate results and perform the smallest sufficient verification of the actual user outcome. Request independent review where useful or required. Do not repeat every specialist investigation or silently accept an incomplete result.

## 7. Skills, models and configuration

| Tool | Purpose |
|---|---|
| `aom_doctor` | Diagnose OpenCode connectivity, role/model health, configuration warnings and relevant recovery state. |
| `aom_list_roles` | Discover effective roles, default skills, permissions, models and available native agents. |
| `aom_list_models` | Discover live models and supported reasoning variants. |
| `aom_find_skills` | Discover relevant project, global, bundled and OpenCode skills. |
| `aom_configure_role` | Make authorized user/workspace configuration changes. |
| `aom_feedback` | Compile a project-agnostic, sanitized AOM issue draft from recent run telemetry (`action: "draft"`) and open a GitHub issue (`action: "submit"`) ONLY after showing the draft and receiving explicit user approval (`confirmSubmit: true`, matching `draftHash`). |

Use discovery when necessary, not as a ritual before every dispatch. A healthy role/model catalog does not establish every model or tool capability in a live session. Bundled specialist skills are configured defaults, not immutable mandatory content. Skill discovery precedence is project, global (including installed Antigravity plugin skill directories `~/.gemini/config/plugins/*/skills` except Maestro's own skill), bundled, then OpenCode catalog. Same-name higher-priority definitions can shadow bundled skills; user `defaultSkills: []` can clear the role defaults, while workspace defaults are additive. Explicit `skills` add task-specific skills; nonempty explicit selection suppresses automatic relevance selection. Omitting `skills` or passing an empty array does not itself disable auto-selection. Local skill bodies may be injected subject to runtime limits (currently 64,000 characters per skill and 128,000 total); OpenCode-native-only skills not injected as bodies are attached via native prompt `skills[]` (with graceful fallback on older servers) and never double-sent. Distinguish injected, recommended and actually invoked skills.

Use `agent` only when a discovered native agent is appropriate and compatible with effective permissions. Avoid redundant model overrides; if requested, select an authorized live model and supported variant. `allowAdHocModelOverride` independently controls explicit models outside the role pool; disabling `strictModelPolicy` can add catalog candidates. `strictExplicitModel: true` with an explicit model disables other-model fallback, not same-model Go account recovery.

Respect effective user and workspace configuration. The user file is `${PLUGIN_DATA}/config.json`; use reported `configPaths` rather than guessing installation paths. Workspace settings and configuration mutations follow the runtime's actual policy. Do not impose factory-default restrictions when the user has configured a different permitted policy. Do not change model assignments, role instructions, skill defaults, permissions or other settings merely to finish an unrelated task. OpenCode Go account rotation follows the user-only `autoRotateGoAccounts` setting. Eligible quota/rate-limit failures may trigger same-model retry on another native credential (up to three such retries per execution, separate from the `maxFallbackAttempts` model-candidate limit). Generic 429 with healthy quota or unavailable usage verification preserves the account; explicit quota signals can trigger recovery even if usage verification fails. Credential switching is shared server state. Inspect warnings and account health. When no healthy candidate is selected and any candidate usage probe was unavailable, recovery falls back (`model_fallback` with `unverifiedCandidates: true`) instead of claiming `all_exhausted`; `all_exhausted` is reported only when depletion was verified for every candidate.
