# Changelog

All notable changes to **Antigravity OpenCode Maestro** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.12] - 2026-12-31

Native Antigravity lifecycle hooks, smarter reviewer diffs with more generous limits, verification accuracy and anti-gaming fixes, and actionable `nextActions` (`1,910/1,910` tests across `137` suites, `agy 1.6.6`, `OpenCode v2.7.0`, `Node.js 26.15.1`).

### Added

- **Native Antigravity lifecycle hooks (`hooks.json`, `src/hook/main.ts`, `dist/hook.mjs`, `scripts/build.mjs`):** Bundled `3` native plugin hooks: `aom-session-start` (`SessionStart`), `aom-turn-reminder` (`PreInvocation`, gated to `invocationNum === 0`) and `aom-routing-gate` (`PreToolUse`). The routing gate sends `2+`-file direct edits and engineering `invoke_subagent`/`run_workflow` calls to AOM, while preserving `image-generator` and trivial single-file edits. Hook state is stored atomically with `0700`/`0600` modes, and hooks fail open on errors.
- **Actionable `nextActions` (`src/types.ts`, `src/runner/execution-finalize.ts`, `src/runner/session-resume.ts`, `src/runner/persisted-record.ts`, `src/runner/worktree-integrate-helpers.ts`):** `TaskResult` now persists `nextActions` for build-output boundary violations (`useWorktree: true`), pending worktrees (`aom_integrate_worktree({ dryRun: true })`, cleared automatically on integrate/detach), unresolved verification (`aom_steer_task`) and truncated diffs.

### Fixed

- **Verification accuracy (`src/structured-verification.ts`, `src/structured-verification-helpers.ts`, `src/structured.ts`):** Replaced naive whitespace splitting with quote-aware `tokenizeShellArgs`, so quoted test filters (`--test-name-pattern="pending reload"`) stay intact and can be superseded by unfiltered reruns, and enabled safe same-directory prefix supersession for `pkg:test` (`tests/gui-`) without letting non-recursive directory commands clear nested subdirectory tests.
- **Historical prose recognition (`src/structured-prose.ts`):** Tightened recognition of past failures (`before my fix`, `the first test run failed`, `reported failure ... came from`), while active, remaining and pre-existing failure prose still fails.

### Security

- **Shared-tree active-writer safety in hooks (`src/hook/main.ts`):** The routing gate enforces it unconditionally, checking `lockRoot ?? cwd` against `runs/index.json` (up to 8 MiB); routing opt-out and path substring tricks do not bypass it.
- **Verification anti-gaming (`src/structured-verification.ts`, `src/structured-verification-helpers.ts`):** Unquoted `#` shell comments are treated as control operators to prevent comment spoofing.
- **Reviewer-diff secret floor (`src/runner/reviewer-diff.ts`, `src/runner/reviewer-diff-helpers.ts`):** Guarded per-file overflow recapture against secret-floor leaks.

### Changed

- **Smart reviewer diffs & generous limits (`src/runner/reviewer-diff.ts`, `src/runner/reviewer-diff-helpers.ts`, `src/config/*`, `examples/*`):** Raised the `global.diffMaxChars` default from `128,000` to `256,000` and its ceiling from `200,000` to `500,000`; raised untracked-file local caps to `40` files / `400` lines / `128 KiB` / `100` header names; excluded root and package-root build outputs (`dist/**`, `packages/*/dist/**`, `apps/*/dist/**`, `mcps/*/dist/**`, `build/**`, `.next/**`, `coverage/**`, `*.tsbuildinfo`) by default without hiding handwritten `src/build/` source; and added source-first priority packing when diffs exceed the budget.
- **Smart `.md` limits (`scripts/validate-plugin.mjs`, `tests/config-policy-and-catalog.test.ts`, `tests/output-contract-presets.test.ts`):** Removed the artificial fatal 24 KB cliff on on-demand `SKILL.md` (aligned to AGY's 46,080-byte single-read window), warn on AGY's real 24,000-byte truncation boundary for `rules/*.md`, kept the 500-line ceiling strictly for code (`src/`, `tests/`, `scripts/`), and added `hooks.json` + `dist/hook.mjs` validation.
- **MCP ergonomics, rules & skill (`src/mcp/*`, `rules/*`, `skills/*`):** The `outputContract` tool schema now lists supported and unsupported JSON Schema keywords, `createCollaborationGroup` is accepted on both `aom_start_task` and `aom_delegate_batch`, and `rules/AGENTS.md`, `rules/GEMINI.md` and `skills/agy-opencode-maestro/SKILL.md` were tightened.

## [0.5.11] - 2026-12-30

Default-to-Maestro routing, OpenCode `v2.7.0` security hardening and SSE/resolver alignment, and persistent Control Center sessions (`1,765/1,765` tests across `135` suites, `agy 1.6.6`, `OpenCode v2.7.0` `0bca64a`, `Node.js 26.15.1`).

### Added

- **Default-to-Maestro routing gate (`rules/AGENTS.md`, `rules/GEMINI.md`, `skills/agy-opencode-maestro/SKILL.md`, `src/mcp/server.ts`):** Added explicit direct-vs-Maestro routing thresholds and an anti-inertia stop rule so Antigravity dispatches specialists on multi-file, multi-domain, UI/GUI, broad-research, or review tasks without user reminders; rewrote the `SKILL.md` frontmatter description around task-type triggers (`22,836` of its `24,000`-byte budget) while keeping `GEMINI.md` strictly role-agnostic.
- **Persistent Control Center sessions (`src/control-center/auth-store.ts`, `src/control-center/auth.ts`, `src/control-center/server.ts`, `src/control-center/main.ts`):** Sessions now survive restarts through `${PLUGIN_DATA}/control-center.sessions.json`, with a 7-day idle and 7-day absolute (`createdAt`) lifetime, `Max-Age` on the `HttpOnly; SameSite=Strict` cookie, and 5-minute throttled touch persistence. A fixed `global.controlCenterPort` (e.g. `8383`) keeps the same address across restarts.
- **CSRF hydration after reload/restart (`src/control-center/server.ts`, `src/control-center/auth.ts`, `src/control-center/ui/api.ts`, `src/control-center/ui/index.tsx`):** Added `POST /api/auth/csrf` and UI `hydrateCsrfToken()` so reloaded pages and restarted Control Centers keep full sessions without re-entering a bootstrap code.

### Fixed

- **OpenCode `v2.7.0` SSE alignment (`src/opencode/events.ts`, `src/opencode/client.ts`, `src/runner/session-events.ts`):** Filtered `GET /api/event?types=...` to 34 canonical `AOM_SSE_EVENT_TYPES`, with automatic fallback to unfiltered `/api/event` on HTTP `400`/`422`, and counted `session.tool.durable` as progress.
- **Control Center resolver alignment (`src/control-center/native/resolve.ts`):** Made `probeHealth()` use `isSupportedV2Major(parseMajorVersion(version).major)` and removed the dead Tier-2 `/api/credential` fallback.

### Security

- **Non-overridable control-plane denies (`src/roles/permissions.ts`):** Expanded `RESERVED_NON_MCP_ACTIONS` and appended 7 explicit final denies (`opencode_api`, `opencode_session_create`, `opencode_session_prompt`, `opencode_session_interrupt`, `opencode_session_rename`, `opencode_session_move`, `worktree_create`) in `pushFloorAndDenyRules`, verified live on `POST /api/session`.
- **Hashed, fail-closed session storage (`src/control-center/auth-store.ts`, `src/control-center/auth.ts`):** Persisted only SHA-256 `tokenHashHex`/`csrfHashHex` (no plaintext secrets, at most 32 sessions) atomically with mode `0600`; loading fails closed via `O_NOFOLLOW | O_NONBLOCK`, `lstat`/`fstat` inode/device/UID/mode checks and a 64 KiB cap, and revocation falls back to in-place truncation if both atomic write and unlink fail.
- **Guarded CSRF hydration endpoint (`src/control-center/server.ts`, `src/control-center/auth.ts`):** `POST /api/auth/csrf` requires a loopback or explicitly allowed `Host`/`Origin`, `X-Maestro-CSRF: 1`, and a valid session cookie, and rejects any `Sec-Fetch-Site` value other than `same-origin`.

### Changed

- **Explorer tool descriptions (`src/roles/instructions.ts`):** Removed the `webfetch` tool name deleted upstream (`#75741`), preserving the `webfetch` permission rule for Code Mode/media compatibility.

## [0.5.10] - 2026-12-29

Verification accuracy, write-audit durability, Control Center live-cockpit alignment, and rule/skill/MCP schema alignment (`1,719/1,719` tests across `132` suites, `agy 1.6.5`, `OpenCode v2.6.7`).

### Fixed

- **Verification accuracy (`src/structured-verification.ts`, `src/structured-verification-helpers.ts`, `src/structured.ts`, `src/runner/verification-repair.ts`, `src/runner/resume-helpers.ts`):** Scoped supersession by runner and accounted for strictness/option-carrier modifiers, identified truncated `>300`-char commands by full-command `commandHash` so identical-command recovery still works, pinned chained failures in repair turns, merged resume evidence by `commandHash`, and supported long-command RED→GREEN recovery through `passingFamilies`.
- **Prose verification parsing (`src/structured-prose.ts`):** Made parsing O(N) and excluded HTTP status phrasing (`500 errors`) and repaired-count verbs (`removed`/`eliminated`/`cleared`) from failure counts.
- **Write-audit & durability (`src/runner/persisted-record.ts`, `src/runner/resume-failure.ts`, `src/runner/session-resume.ts`, `src/run-log-lock.ts`, `src/run-log-validation.ts`, `src/run-log-compact.ts`, `src/runner/worktree-integrate.ts`):** Kept `auditIncomplete` sticky and persisted non-violating audit-timeout uncertainty across clean and failed resumes, refreshed the persisted worktree `integrationState` after `aom_integrate_worktree`, and retained a top-level `contract: { ok }` through hot→cold compaction.
- **Control Center live-cockpit alignment (`src/control-center/*`):** Hydrated cold `/api/model` catalogs via `/api/provider` in `NativeSessionResolver.listModels()` with a 3 s `DOCTOR_WARMING_TTL_MS`; showed a `dataOmitted: true` 32 KB message in `ContractSummary` instead of `null`; elevated `contract.ok === false` to Attention; added copyable `aom_integrate_worktree({ taskId, dryRun: true })` / `aom_task_status` hints in TaskDetail and Recovery; exposed `maxVerificationRepairTurns` under `System → Runtime Policy`; and corrected catalog readiness (`modelCount > 0`) and `hasWorktree` tab visibility.

### Security

- **Verification anti-gaming (`src/structured-verification.ts`, `src/structured-verification-helpers.ts`):** Classified the full command before truncation; commands that verify nothing are marked `truncatedFamily: "other"`, so a late `|| true` or a different target cannot earn verification credit.

### Changed

- **Rules, skills & MCP schema alignment (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`, `src/mcp/server.ts`, `src/mcp/task-tools.ts`, `src/roles/instructions.ts`, `worker-skills/*`):** Aligned `useWorktree: true` vs. disjoint `writeScope` guidance, `review_findings` JSON severity enum guidance, the `aom_steer_task` liveness/stall watchdog schema and `writeScope` preservation, the `writer` `.md`/`.mdx`/`.txt` boundary reminder, `attachments[]` / `gitDiffScope` activation cues, and the `contract.ok === false` acceptance gate, trimming `SKILL.md` to `22,246` of its `24,000`-byte budget.

## [0.5.9] - 2026-12-28

Zero-friction activation of Maestro's isolated worktree integration, single-call async multi-wave DAGs, automatic collaboration group memory, and expanded `investigation_report` retention (`1,256/1,256` tests across `128` suites, `18` `aom_*` MCP tools).

### Added

- **Single-step safe worktree integration (`aom_integrate_worktree`, `src/mcp/worktree-tools.ts`, `src/runner/worktree-integrate.ts`, `src/runner/worktree-integrate-helpers.ts`, `src/runner/worktree.ts`, `src/runner/worktree-status.ts`):** Added the 18th MCP tool to preview (`dryRun: true`) or 3-way merge a settled `useWorktree: true` task's isolated edits back into its target checkout (including nested and external linked worktrees) using temporary `GIT_INDEX_FILE` staging so the real Git index is never dirtied. Captures and persists `worktreeBaselineTree` for `worktreeBase: "working-tree"` tasks (surviving restarts), enforces repository write locks via dedicated `integratingTasks` claims (blocking concurrent steer/cleanup without hanging `aom_wait_tasks` or dependents), re-validates idle/outcome/HEAD-drift/containment/scope after lock acquisition, detects and warns on omitted gitignored task outputs (preserving the worktree by default), refuses non-completed or contract-failed tasks unless `allowPartial: true`, and supports automatic worktree cleanup with forced session rotation (`rotationReason: "worktree_removed"`).
- **Single-call local multi-wave DAGs in `aom_start_task` (`src/mcp/start-task-dag.ts`, `src/mcp/task-tools.ts`, `src/runner/execution.ts`, `src/runner/async-batch-manifest.ts`):** Enabled local `id` + `dependsOn` edges directly inside `aom_start_task({ tasks: [...] })` with atomic preflight validation (duplicate IDs, unknown dependencies, cycles, fan-in/size limits, workspace boundaries), topological launch order, newest-first rollback on mid-launch failure, multi-wave `plannedWaves` persistence in `runs/batches/<batchId>.json`, and critical-path `dependencyWaitTimeoutMs` scaling (including upstream external `dependsOnTaskIds` wait allowance) separated from each dependent's own execution `timeoutMs`.
- **Automatic collaboration group memory (`src/runner/collaboration-auto.ts`, `src/runner/collaboration-helpers.ts`, `src/runner/index.ts`, `src/runner/session-resume.ts`, `src/runner/session-control.ts`):** Settled tasks in an active `collaborationGroupId` now automatically publish bounded, redacted `evidence`/`question`/`blocker` entries with per-settlement `replayId`s, superseding prior auto-outcomes on recovery (`failed → completed`, `needs_input → completed`) and retiring open auto-questions on cancellation (`needs_input → cancelled`). Subsequent and steered peers automatically receive newly delivered peer entries (tracked by exact rendered entry IDs, committed only after prompt dispatch, with truncation omission notices and full visible group context on rotated sessions).

### Fixed

- **Inherited worktree boundary-violation enforcement & crash durability (`src/runner/resume-helpers.ts`, `src/runner/session-resume.ts`, `src/runner/persisted-record.ts`, `src/runner/worktree-integrate-helpers.ts`):** Preserved `boundaryViolation` across resumed turns and in-flight resume crashes (`PendingTaskEvidence`), failed closed on unknown/empty/escaping prior paths and still-existing gitignored files (e.g. `.env`) during worktree re-audit, enforced `writeScope` and explicit empty `allowedWriteGlobs: []` (deny-all) on every integrated path, and detached session directory bindings (`markWorktreeDetachedInMemory`) across all automatic empty-worktree cleanup sites (`src/runner/execution-finalize.ts`, `src/runner/execution.ts`).
- **Expanded `investigation_report.answer` ceiling & explicit `dataOmitted` signal (`src/output-contract-presets.ts`, `src/output-contract.ts`, `src/types.ts`):** Raised `investigation_report.answer.maxLength` from `6,000` to `16,000` chars and `MAX_DATA_BYTES` from `16,384` to `32,768` bytes so large valid investigation reports retain `contract.data`, while emitting `dataOmitted: true` whenever an oversized valid payload exceeds the retention cap.

### Security

- **Multi-line collaboration entry forgery prevention (`src/runner/collaboration-helpers.ts`):** Prefixed multi-line continuation lines inside fenced shared context with `\n  | ` and flattened line breaks in topics and references so untrusted worker output cannot forge peer or manager entries.
- **Built-bundle tool parity validation (`scripts/validate-plugin.mjs`):** Verified that every tool in `REGISTERED_AOM_TOOLS` (18 `aom_*` tools) is present in the built `dist/server.mjs` bundle.

### Changed

- **Coordinator playbook alignment (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`, `README.md`):** Documented deliberate activation workflows for `aom_steer_task`, `outputContractPreset`, `useWorktree: true` + `aom_integrate_worktree`, `aom_start_task` local multi-wave DAGs, and automatic collaboration group memory while keeping `SKILL.md` under the 24,000-byte budget (`23,884` bytes).

## [0.5.8] - 2026-12-26

Realistic bounded output-contract limits, workspace-scoped verification, lock-safe batch reconciliation, and capped boundary diagnostics (`1,154/1,154` tests across `125` suites).

### Fixed

- **Realistic bounded `outputContractPreset` string limits (`src/output-contract-presets.ts`, `src/output-contract.ts`):** Raised tight string `maxLength` caps (`review_findings`: `summary: 4000`, `evidence: 3000`, `fix: 1500`, `title: 300`, `file: 400`; `investigation_report`: `answer: 6000`, `detail: 2000`, `gaps: 800`, `file: 400`; `verification_summary`: `detail: 1500`, `risks: 800`, `command: 500`) that triggered avoidable contract repair turns on valid JSON reports, and added concise length-constraint guidance.
- **Verification repair `needs_input` avoidance & accurate pause warnings (`src/runner/verification-repair.ts`):** Instructed repair turns to report out-of-scope/parallel-sibling blockers cleanly without emitting `[NEEDS_INPUT]` solely due to `writeScope` boundaries, and replaced misleading `"exhausted"` warnings with an accurate paused-for-input warning whenever a repair turn returns `needs_input`.
- **Lock-safe batch manifest reconciliation across resume/steer/cancel (`src/runner/async-batch-manifest.ts`, `src/runner/batch-manifest.ts`, `src/runner/session-resume.ts`, `src/runner/session-control.ts`):** Added atomic `updateBatchManifest` and `reconcileBatchManifestTask` so steered, resumed, or cancelled batch items update `runs/batches/<batchId>.json` even after initial batch settlement or process restart; adopted dead-owner PID/start-time atomically when reopening a dead owner's batch (preventing mid-resume pruning); and merged per-item changes in both async launchers and sync trackers (preserving `reconciledAt` items instead of overwriting with stale snapshots).
- **Workspace-scoped verification targets & named workspace scripts (`src/structured-verification.ts`):** Recognized `typecheck:*`, `lint:*`, and `build:*` workspace scripts (with short `-v` no-op detection), scoped `-w`/`--workspace` selectors strictly to package-manager commands before `--`, embedded normalized workspace identity into target keys/supersession rules, and preserved boolean `-w`/`--workspaces` targets for tools like `prettier -w <dir>`.
- **Floor-prioritized `BOUNDARY VIOLATION` warning cap (`src/runner/write-audit.ts`):** Capped verbose per-path violation warnings to 10 detailed entries plus a summary count while keeping `boundaryViolation: true` and the full `filesChanged` list intact.

### Security

- **Workspace verification isolation (`src/structured-verification.ts`):** Prevented a passing check in one workspace (e.g. `npm test -w packages/b`) from clearing or superseding a failing check in another workspace or root.
- **Post-mutation manifest sanitization & floor-violation priority (`src/runner/batch-manifest.ts`, `src/runner/write-audit.ts`):** Re-ran `sanitizeManifest` after every locked `updateBatchManifest` mutation so reconciled error/model fields stay redacted and length-clipped, and sorted `.git`/secret floor, workspace-escape, and blocked-extension violations ahead of ordinary scope violations before the 10-line warning cap.

### Changed

- **Worker edit & parallel-test guidance (`src/roles/instructions.ts`):** Added concise reminders for code-write roles to use native `edit`/`write` tools instead of inline `python3`/`node` shell heredocs and to prefer scoped tests covering assigned `writeScope` files in shared-tree parallel waves.

## [0.5.7] - 2026-12-25

Live-telemetry reliability fixes, blind cross-family audit and architect/sentinel review hardening, and top-of-page Installation onboarding (`1,114/1,114` tests across `123` suites).

### Fixed

- **Segment-wise glob overlap for file ownership locks (`src/lock-glob-overlap.ts`, `src/locks.ts`):** Replaced coarse substring/prefix checks with a bounded dynamic-programming segment matcher (`**` across path segments, character-level DP for `*`/`?`, conservative fallback for extglob/brace/character-class syntax), eliminating false lock contention on disjoint multi-segment globs (e.g. `mcps/*/skills/**/*.md` vs. `mcps/oc-krita/src/**`); queued waiters now drain downstream waiters when an earlier waiter aborts.
- **Empty-value and `$VAR` env-prefixed verification canonicalization (`src/structured-verification.ts`):** Recognized empty assignments (`OPENCODE_PASSWORD= npx vitest ...`) and `$VAR`/`${VAR}` values (`FOO=$BAR npm test`), expanded `TEST_EXECUTION_OUTPUT_RE` (`FAILED`, `failing`, `# fail`/`# pass`, `not ok`), and preserved `isSuite` guards before Node exit-9 probe shortcuts.
- **Verification repair and command symbol fidelity (`src/structured.ts`, `src/runner/verification-repair.ts`):** Hardened narrative-veto handling during repair and preserved unbounded command symbols across clone/merge paths.
- **Trailing `Step interrupted` recovery & bounded `outputContract` tail scanning (`src/runner/output.ts`, `src/output-contract.ts`, `src/roles/instructions.ts`):** Recovered from trailing `Step interrupted` artifacts after clean `finish: "stop"` completions without masking empty or non-stop interrupted turns; scanned the last 64 KB for fenced JSON output contracts and added concise schema-skeleton guidance.
- **Multi-owner OpenCode daemon state registry (`src/opencode/daemon-state.ts`, `src/opencode/daemon.ts`):** Replaced a single shared `daemon.json` with per-owner `daemons/daemon-<ownerPid>.json` records and a startup orphan sweep so one process cannot clobber another's daemon state.
- **Batch, lock, cancellation, progress, and reviewer diff lifecycle:** Reconciled async batch manifests through `queued -> planned -> running` (`src/runner/async-batch-manifest.ts`); made batch `hardCapMs` preserve `stallThresholdMs` watchdogs when items omit `timeoutMs` (`src/batch.ts`, `src/runner/exec-context.ts`, `src/runner/types.ts`); reclaimed 0-byte/unparseable lock files as stale (`src/run-log-lock.ts`); emitted collaboration notifications on `needs_input` cancellation (`src/runner/session-control.ts`); made `aom_wait_tasks` progress ticks monotonic (`src/mcp/task-tools.ts`); and reported excluded untracked files in reviewer diff headers (`src/runner/reviewer-diff.ts`).
- **Control Center freshness, scoping, and rendering:** Resolved `isMain` for symlinked `aom-control-center` via `realpathSync` fallback and rejected blank `--workspace` values (`src/control-center/main.ts`); suppressed `instances[].ageMs` delta noise, retried watches on missing directories, and added `lastRefreshAt` + `dirty` idle-cache freshness (`src/control-center/snapshot/watcher.ts`, `diff.ts`, `router-helpers.ts`); showed the full pre-scope ranked Attention list (`src/control-center/snapshot/build.ts`); resolved longest-matching workspace roots (`src/control-center/security/project.ts`); handled numeric/`null` `tokens.output`, redacted `T2` `touchedFiles`, and enforced strict `batchId` export filtering (`src/control-center/export/json.ts`); aligned metric dates with `finishedAt ?? updatedAt ?? startedAt` (`src/control-center/metrics/aggregate.ts`); and bracketed IPv6 URLs (`src/control-center/server.ts`).

### Security

- **Verification anti-gaming hardening (`src/structured-verification.ts`):** Rejected no-op flags (`--version`, `--help`, `--list`, `--collect-only`, `--show-config`/`--showconfig`, `go test -list`, tool-scoped `-v`) across test/typecheck/lint/build, applied full shell unquoting with fail-closed rejection of `$'...'` ANSI-C quoting and unquoted redirects/command substitutions, and tracked `test:<name>` scripts under separate non-suite keys.
- **Hardened `SHELL_SAFETY_DENY_PATTERNS` (`src/roles/definitions.ts`):** Added env/path-resilient `*rg *--pre*`, `*rg *--hostname-bin*`, `*git *--output*`, and `*git * -o*` (preserving `git log --oneline`), plus bash process-substitution patterns `*<(*` / `*>(*`.
- **Workspace config precedence & reviewer diff protection (`src/config/resolve.ts`):** Ensured rejected workspace fallbacks preserve user fallbacks and custom roles inherit user parent variants; `isBlanketDiffExcludePattern` now blocks wildmatch character-class (`[...]`) / extglob patterns that could hide `.agy-opencode.json`.
- **Post-completion boundary audit & worktree retention (`src/runner/session-turn.ts`, `src/runner/turn-helpers.ts`, `src/runner/execution-finalize.ts`):** Never wipes a confirmed `boundaryViolation` on bare `postSignal.aborted`, audits known `currentTurnFiles` on timeout/catch fallbacks, and preserves `working-tree` worktrees on boundary/audit errors.
- **Strict argv-token cmdline matching (`src/control-center/main.ts`, `src/control-center-launcher.ts`):** `checkControlCenterCmdline` now matches argv basenames strictly, rejecting unrelated `node -e` / `-p` argument mentions while handling separate-value Node flags accurately.

### Changed

- **Installation-first `README.md`:** Reordered the repository page so `📦 Installation` appears immediately after the intro ahead of highlights and verification evidence, with a matching top navigation bar and `Verification & Live Acceptance` placed directly before `Validation & Testing`.

## [0.5.6] - 2026-12-24

Antigravity Marketplace manifest alignment (`1,028/1,028` tests across `117` suites).

### Changed

- **Official Antigravity Marketplace schema alignment (`plugin.json`):** Added `"$schema": "https://antigravity.google/schemas/v1/plugin.json"`, removed the non-schema `"category"` key (`additionalProperties: false`), updated `"displayName"` to `"OpenCode Maestro"` per Marketplace naming rules (keeping `"name": "agy-opencode-maestro"` unchanged for full backward compatibility), and tightened `"description"` to 138 characters for Marketplace cards.

## [0.5.5] - 2026-12-24

Session-resume continuity for write roles, rotation effort/variant preservation, accurate modern skill tracking, and fail-closed write-audit floor hardening (`1,028/1,028` tests across `117` suites).

### Fixed

- **Write-role `aom_steer_task` session reuse (`src/runner/execution-helpers.ts`, `src/runner/session-resume.ts`):** `prepareResumedSession` now resolves the default `"build"` write agent via `lookupDefaultWriteAgent` on resume (matching initial launch and falling back to the persisted `t.agent` on transient `listAgents` errors while still rotating when `"build"` is genuinely absent), eliminating false `policy_or_model_drift` session rotations on steered `coder`/`designer`/`writer` tasks and restoring genuine `sessionReused: true` + prompt-cache reuse.
- **Rotation `#variant` / `resolvedEffort` preservation & config-drift fidelity (`src/runner/resume-helpers.ts`, `src/runner/session-resume.ts`, `src/runner/persisted-record.ts`, `src/run-log.ts`, `src/run-log-lock.ts`, `src/run-log-validation.ts`):** Persisted `resolvedEffort` with strict enum validation (`fast` / `balanced` / `deep`) and normalized hydration, hashed `variantsByEffort` into permission-drift checks, and updated `resolveResumePreferredVariant` so rotated sessions preserve the task's effort-mapped variant (e.g. `#max`) across rotations and restarts while immediately honoring user config variant changes (including explicit `null` suppression).
- **False `"predates task-specific skill tracking"` warning on modern tasks (`src/runner/execution-prepare.ts`, `src/runner/types.ts`, `src/runner/persisted-record.ts`, `src/run-log-lock.ts`):** New tasks now persist `requestedSkills: []` even when no explicit skills were requested, and hydrated legacy records lacking the field are explicitly marked `legacySkillsUntracked`, so modern tasks no longer trigger legacy warnings on rotation while genuine pre-tracking records continue to warn.

### Security

- **Non-overridable `.git`/secret floor enforced before write-audit excuses (`src/roles/write-audit.ts`, `src/runner/write-audit.ts`):** Added `isFloorBlockedInWorkspace` and enforced it before ephemeral tool-cache filtering and sibling-evidence excuses so floor-blocked paths (`.git`, `.env`, `**/secrets/**`, keys, and workspace-escaping symlinks) can never be bypassed by concurrent sibling claims.

### Changed

- **Monorepo parallel build diagnostics & guidance (`src/runner/write-audit.ts`, `src/roles/instructions.ts`, `rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`):** Preserved strict fail-closed auditing on unattributed `dist/`/`build/` writes while adding a clear overlapping-sibling diagnostic hint recommending `useWorktree: true` or `--noEmit` checks, aligned with updated worker and coordinator guidance (`SKILL.md` kept under the 24 KB loader ceiling).

## [0.5.4] - 2026-12-24

Self-healing verification & contract engine, declarative wait heartbeat, built-in `outputContractPreset` shortcuts, async multi-task Batch Manifests, and truthful Control Center milestone & skill telemetry (`1,012/1,012` tests across `115` suites).

### Added

- **Bounded same-session verification & `outputContract` repair (`src/runner/verification-repair.ts`, `src/runner/execution.ts`, `src/config/*`):**
  - Added declarative `global.maxVerificationRepairTurns` (default `1`, clamped `0..3`; workspace config may lower but never raise above the user cap), exposed in `aom_configure_role`, `aom_doctor`, and all example configs.
  - When a completed turn ends with `verification.ok === false` (code/shell roles) or `contract.ok === false` (all roles) and remaining deadline budget is `>= 30 s`, Maestro automatically sends a bounded same-session repair steer reusing the active session, prompt cache, slots, and write lease.
  - Enforced target-bound anti-gaming verification acceptance (`verifiedByToolEvents` + passing coverage/supersession of originally failing targets), nonce-fenced untrusted failure evidence (`fenceUntrustedContent`) truncated before fixed host constraints, and safe preservation of prior completed outcomes on non-abort/empty repair errors.
- **Declarative `aom_wait_tasks` heartbeat default (`global.waitDefaultTimeoutMs`):** Added schema-validated `global.waitDefaultTimeoutMs` (default `180,000` ms / 180 s, range `10,000..300,000` ms) across config, `aom_configure_role`, `aom_doctor`, `aom_wait_tasks`, Control Center's `System` screen (`Wait heartbeat default`), examples, and coordinator rules/skill — eliminating hardcoded 60 s polling while preserving instant wakeups on completion or `needs_input`.
- **Built-in `outputContractPreset` shortcuts (`src/output-contract-presets.ts`, `src/mcp/schemas.ts`, `src/runner/execution.ts`):** Added zero-friction named presets (`"review_findings"`, `"investigation_report"`, `"verification_summary"`) across `aom_delegate_task`, `aom_delegate_batch`, and `aom_start_task`, preflight-validated before launch and before dependency waits (rejecting conflicts when both `outputContract` and `outputContractPreset` are provided).
- **Persisted Batch Manifests for multi-task `aom_start_task` waves (`src/runner/async-batch-manifest.ts`, `src/runner/index.ts`, `src/mcp/task-tools.ts`):** Multi-task `aom_start_task({ tasks: [...] })` launches (`tasks.length >= 2`) now stamp `batchId`/`batchItemId`/`batchWave`, persist live manifests under `runs/batches/bat_*.json` after atomic launch confirmation, return `batchId`, and track settlement with prune-safe ordering and `(taskId, turnGeneration, status)` generation fencing across `needs_input` and `aom_steer_task` resumptions.

### Changed

- **Truthful Control Center Verification & Integration milestones (`src/control-center/snapshot/build.ts`, `router-helpers.ts`, `ui/viewmodel/milestones.ts`, `Overview.tsx`, `TaskDetail.tsx`, `States.tsx`):**
  - Replaced unconditional `worktreeStatus: { integrationState: null }` with boolean `hasWorktree` projection (never leaking raw `worktreePath`) and `worktreeStatus: null` on non-worktree tasks, fixing the `worktreeTracked` bug that displayed `Integration: unknown` on all shared-tree tasks.
  - Unified milestone semantics across screens: no-shell roles show `Verification: N/A (no shell)` (omitted from Overview noise); shell roles distinguish `Verified`, `Failed`, `Not run`, and `Incomplete`; non-worktree tasks show `Integration: Direct (working tree)` or `Integration: N/A (read-only)` while reserving `Integration: unknown` strictly for genuine worktree ambiguity.
  - Added `rec.verification ?? rec.structured?.verification` fallback projection and elevated unresolved recent `completed` tasks with `verification.ok === false` into Control Center `Attention` (`verification_failed`, red tone).
- **Honest Skill Telemetry labels (`src/control-center/ui/viewmodel/performance.ts`, `Performance.tsx`, `TaskDetailTabs.tsx`):** Distinguished `Injected (active in prompt)` from `Native skill tool calls` with an explanatory note so injected local skills are never misread as unused, without fabricating or inflating `skillsUsed`.
- **Coordinator & worker guidance (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`, `src/mcp/server.ts`, `src/roles/instructions.ts`):** Added clear activation guidance for `aom_steer_task` session reuse, `outputContractPreset`, `useWorktree: true`, collaboration group thresholds, `--noEmit` / `writeScope` build-output hygiene, and non-acceptance of `verification.ok === false` tasks (keeping `SKILL.md` cleanly under the 24 KB loader ceiling).

### Fixed

- **False `Verification: failed` from non-test probes (`src/structured-verification.ts`):** Treated Python 3.12+ `unittest` exit code `5` (`NO TESTS RAN`) on non-test source targets as a non-failure probe when a real test suite passes, and allowed unsupported-file lint probes (`No parser could be inferred` / `Unsupported file`) to be superseded strictly when the same lint tool passes on every remaining supported file.
- **Mixed-workspace batch item authorization under non-enumerable authorizers (`src/control-center/snapshot/build.ts`):** Prevented unauthorized batch items with an explicit `item.workspaceId` from falling back to `manifest.workspaceId` under non-enumerable R03 authorizers.

## [0.5.3] - 2026-12-24

Live-log hardening: Node inline-eval shell deny-floor fix, ephemeral tool-cache write-audit filtering, and shared-tree editing hygiene (`939/939` tests across `108` suites).

### Security

- **Closed `node --test -e` / `--eval` / `-p` / `--print` shell deny-floor bypass (`src/roles/permissions.ts`):** Added `NODE_INLINE_DENY_PATTERNS` (`node -e*`, `node * -e*`, `node --eval*`, `node * --eval*`, `node -p*`, `node * -p*`, `node --print*`, `node * --print*`, combined short flags, and path-qualified `*/node ...` forms) to the final non-overridable deny floor while keeping legitimate `node --test <file>` and `node --check <file>` commands allowed.

### Fixed

- **Ephemeral tool-cache false `boundary_violation` failures (`src/runner/write-audit.ts`):** Passive verification-runner cache artifacts (`__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.vitest/`, `*.pyc`, `*.pyo`, `*.tsbuildinfo`) in repo-wide git diffs are now ignored when not directly written via `write`/`edit` tools (`!ownTouchedNorm.has(norm)`), eliminating false `boundary_violation` failures on passing Python/TS verification runs while still catching explicit direct writes outside `writeScope`.

### Changed

- **Worker & orchestration guidance (`src/roles/instructions.ts`, `rules/AGENTS.md`):** Recommended `PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest` for clean Python verification and explicitly warned coordinators not to edit files directly in a shared working tree while non-worktree writers are actively running.

## [0.5.2] - 2026-12-23

Deterministic primary-model protection, active-thinking cancel guard, and orchestration rule alignment preventing impatient cancellations or manual fallback overrides on healthy deep-reasoning models (`937/937` tests across `107` suites).

### Added

- **Deterministic primary-model fallback protection (`src/models.ts`):** While `allowAdHocModelOverride` is `false` (default), manually passing a configured fallback model via `model` is now deterministically rejected whenever the role's primary model is healthy in the live catalog, supports tools, and is not in cooldown — reserving configured fallbacks strictly for automatic runtime error, outage, or quota recovery (explicit `#variant` overrides on the primary model itself remain allowed, as does explicit fallback selection when the primary is unavailable/cooling down or `allowAdHocModelOverride: true`).
- **Deterministic active-thinking cancel guard (`src/mcp/schemas.ts`, `src/mcp/task-tools.ts`):** `aom_cancel_task` now deterministically refuses cancelling a live actively-thinking/streaming worker (`status: "running"`, `stale: false`, phase `receiving_reasoning` / `streaming_output` / `compacting`, fresh event `< 30 s`, zero permission rejections) unless `confirmActiveCancel: true` is explicitly passed for a user-requested abort or obsolete objective.

### Changed

- **Unified deep-reasoning continuity guidance (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`, `src/mcp/server.ts`):** Removed the read-only wording loophole and clarified across Antigravity rules, operational skill (kept cleanly under the 24 KB loader ceiling with 0 warnings), and MCP server instructions that `receiving_reasoning` / `streaming_output` with growing chars and `stale: false` is active forward progress across all roles (including `coder`, `designer`, `writer`) even with `0` writes and `0` new tool calls across multiple wait windows.

## [0.5.1] - 2026-12-23

End-to-end Control Center visual & UX polish (verified live across 1440px desktop and 390px mobile), idle MCP instance presence, and TDD verification accuracy (`933/933` tests across `106` suites).

### Added

- **Idle MCP instance presence (`src/live-status.ts`, `src/mcp/server.ts`):** The MCP server now maintains a lightweight live presence heartbeat (`startPresence`, `setPresenceWorkspaceRoots`, `clear`) with an unref'd timer and clean shutdown removal so Control Center's status bar and `System → Maestro instances` report active idle servers accurately while keeping `scripts/statusline.mjs` completely silent when no tasks are running.

### Changed

- **Control Center navigation, readability & drawers (`Shell.tsx`, `Drawers.tsx`, `styles.css`, `Overview.tsx`, `Tasks.tsx`, `TaskDetail*.tsx`, `Performance.tsx`, `Recovery.tsx`, `System.tsx`):**
  - Clarified topbar labels (`All AGY sessions`, `All time` / `Last 1h` / `Last 24h` / `Last 7d`), prevented 390px mobile nav clipping of `System`, prevented mid-word role splitting (`.cc-role`), collapsed long workspace strips to top 5 + `+N more`, and removed misplaced billing disclaimers from `Tasks` and `Recent Completions` headers.
  - Added 30-row client-side pagination on `Tasks` (`Show 30 more` / `Show all`), left-aligned prose task titles, deduplicated `Group by batch` cards when a `Batch Manifest` is present, and updated Export drawer actions to plain-language labels.
  - Standardized `Task Detail` tabs to Title Case (`Summary`, `Timeline`, `Logs`, `Native`, `Worktree`, `Collab`), moved the full `Completion milestones` and `Read-only command hints` blocks into `Summary` with a compact 1-line header across other tabs, replaced raw single-line JSON dumps on `Native` and `Worktree` tabs with structured `.cc-kv-grid` cards (with collapsible `Raw JSON` details), resolved readable workspace names, split skill pills into individual clickable chips, formatted `Logs` timestamps in local time, and used `—` for error-free attempts in `Timeline`.
  - Formatted `Performance` token totals (`43,610,369 (43.6M)`), collapsed `Skills funnel` to top 12 active skills + `Show all`, added `Tasks` alongside `Failed` inspect links, labeled 100%-exhausted Go accounts as `Rate-limited`, added inline `Boundary violation` badges and >5 collapse toggles in `Recovery`, and updated `System` to show `Built-in default` instructions, `—` for explicit-null variants (`vision`), and human-readable KiB retention sizes.

### Fixed

- **Semantic Milestone badges & separated verification commands (`States.tsx`, `TaskDetailTabs.tsx`, `Overview.tsx`):** `Verification: failed` now renders red (`.cc-ms-err`) instead of fixed green, `Integration: unknown` is omitted for read-only/non-worktree tasks, repeated per-row `Acceptance` boxes are replaced with a single table footer note, and verification `Commands:` render as cleanly separated items instead of concatenating without spaces.
- **TDD RED→GREEN `verification.ok` false alarms (`src/structured.ts`):** Historical TDD RED-phase failure lines in worker summaries no longer override authoritative passing final verification tool exit codes (`ok: true`) when passing GREEN evidence supersedes them.
- **Gantt right-edge clipping & DAG readability (`GanttView.tsx`, `DagView.tsx`, `layout/dag.ts`):** Subtracted `LABEL_WIDTH + 24` from Gantt track width so 100% zoom fits inside the viewport without clipping the newest task bars; defaulted DAG view to connected/batch nodes with a toggle for standalone tasks and fanned edge spacing.
- **Invisible `Open GitHub issue` button & `OpenCode version: unknown` in Feedback draft (`styles.css`, `Drawers.tsx`, `router.ts`):** Restored high-contrast white-on-blue text for `a.cc-btn-primary` and resolved live `opencodeVersion` in `/api/feedback/draft`.
- **24-hour Attention recency & summary Markdown cleanup (`snapshot/build.ts`, `ui/format.ts`):** Scoped terminal failure/boundary attention items to the last 24 hours with relative timestamps (keeping `needs_input`, `needsReconciliation`, and `stale` age-independent) and stripped stray `**` / code-fence artifacts from `summaryLine()`.

## [0.5.0] - 2026-12-23

Control Center Cockpit redesign, persisted Batch/DAG history, zero-dependency `outputContract` JSON-Schema validation, refreshed single-fallback role defaults, and a 3-round full-system security, concurrency, and UI reliability audit (`901/901` tests across `103` suites).

### Added

- **Control Center Cockpit redesign (`QuotaStrip`, workspace-first cards, live activity):** Redesigned the Control Center overview and task surfaces around workspace-first cards, live active-worker telemetry, and an adaptive OpenCode Go `QuotaStrip` (`src/control-center/ui/components/QuotaStrip.tsx`) that renders compact rolling/weekly/monthly usage bars when the active credential exposes quota windows and an honest single-line unavailable status for restricted/model-only API keys (never fabricating `0%` bars).
- **Persisted Batch manifests & Control Center Batch/DAG history (`src/runner/batch-manifest.ts`, `src/runner/batch-manifest-prune.ts`, `src/control-center/readers/batches.ts`, `src/control-center/ui/viewmodel/batches.ts`):** `aom_delegate_batch` now writes lock-coordinated, redacted batch manifests under `runs/batches/<batchId>.json` (bounded retention and size), streamed into Control Center snapshots and `SnapshotDelta` updates for live and historical wave/DAG inspection.
- **Zero-dependency `outputContract` JSON-Schema validation (`src/output-contract.ts`, `src/control-center/ui/components/ContractSummary.tsx`):** `aom_delegate_task`, `aom_delegate_batch`, and `aom_start_task` accept an optional bounded JSON-Schema subset (`type: "object"` root; strict keyword allowlist, depth/node/size bounds, contradiction detection, prototype-key blocking). Validated at preflight before dispatch, injected into role guidance, evaluated against the worker's final fenced ` ```json ` block, surfaced under `structured.contract`, and rendered in Control Center's `ContractSummary`.
- **Symlink- and TOCTOU-safe Control Center disk reader (`src/control-center/readers/safe-read.ts`):** Consolidated Control Center file readers onto a shared `lstat` + `O_NOFOLLOW` + `fstat` regular-file reader with size bounds.
- **`aom_configure_role` declarative timeout/diff controls (`src/mcp/config-tools.ts`):** Exposed `batchDefaultTimeoutMs` (`10,000..1,800,000` ms) and `diffMaxChars` (`4,000..200,000` chars) on `aom_configure_role` under existing configuration policy.

### Changed

- **Refreshed 7-role single-fallback model defaults & adaptive effort variants (`src/roles/definitions.ts`, `examples/config.example.json*`):** Streamlined built-in recommended role defaults to focused primary + single-fallback pairs (`explorer`: `muse-ember-1.1#high` → `deepseek-v4.1-flash#high`; `architect`/`sentinel`: `muse-ember-1.1#max` → `deepseek-v4.1-flash#max`; `coder`/`designer`: `deepseek-v4.1-flash#high` → `muse-ember-1.1#max`; `writer`: `hy4-flash#high` → `muse-ember-1.1#high`; `vision`: `mimo-v2.6-flash` → `muse-ember-1.1#high`) with aligned adaptive effort variants and 3-way example config parity.
- **Modularized Control Center Task Detail live tabs (`src/control-center/ui/screens/TaskDetailLiveTabs.tsx`, `src/control-center/ui/live-refresh.ts`):** Split live log/native/worktree/collab tabs and sequence-guarded background refresh coordination into cohesive modules within the 500-line ceiling.

### Security

- **Hardened workspace config override boundaries (`src/config/resolve.ts`, `src/config/update.ts`):** Enforced strict gating on untrusted workspace overrides of `agent`, `instructions`, `routingKeywords`, and workspace-only write `customRoles` while preserving documented additive workspace `defaultSkills`.
- **Symlink, traversal, and redaction hardening (`src/control-center/readers/*`, `src/control-center/auth.ts`, `src/control-center/security/project.ts`, `src/runner/reviewer-diff.ts`, `src/runner/write-audit.ts`, `src/feedback.ts`):** Prevented symlink/TOCTOU escapes across Control Center JSON/JSONL/batch/lock/collab readers, tightened workspace containment and secret redaction across batch manifests, diff excerpts, feedback drafts, and projected API payloads.
- **Atomic multi-task launch rollback (`src/mcp/task-tools.ts`):** `handleStartTask` now cancels already-started tasks and closes any newly created collaboration group if a subsequent item in a multi-task `aom_start_task` call fails during launch.

### Fixed

- **3-round full-system audit fixes (+87 TDD regression tests across `tests/audit-loop-*.test.ts`):**
  - **OpenCode, Go-quota, and lock concurrency:** Isolated caller `AbortSignal`s from shared Go-quota single-flight probes while bypassing stale in-flight cache reuse on `forceRefresh: true`; hardened daemon/launcher ownership verification, lock reclamation, and restart reconciliation so stale write leases cannot resurrect after recovery.
  - **Runner, batch, and session lifecycle:** Preserved real `taskId`s on batch cancellation/abort, hardened session resume/event handling, dependency handoff freshness, reviewer diff boundaries, and write-audit detection.
  - **Control Center SSE and backend readers:** Fixed null-snapshot client connect crash in `SnapshotWatcher`, replaced single-pass `if` refresh coalescing with a `while (refreshQueued && !closed)` loop, emitted `resync: true` on fresh SSE connections without `Last-Event-ID` so restarted servers reset monotonic UI `seq` counters cleanly, included `batches`/`degraded`/`sources` in `SnapshotDelta`, and repaired `logs.ts` `tail=1` + `prevCursor` backward pagination (including >256 KiB sparse-filter windows with zero matches).
  - **Control Center UI reliability:** Fixed broken Logs tab query/field contract (`tail=1`, `summary`, `prevCursor`), Collab `[object Object]` rendering, Skip-link hash hijack, global search space-key interception, inverted Gantt zoom controls, SSE `401` session-expiry handling, Overview doctor live refresh, and `TaskDetail` background refresh failure recovery (with inline warning banner and manual Retry).

## [0.4.6] - 2026-12-23

OpenCode `v2.6.0–v2.6.7` runtime alignment, compact live task-progress UX, and removal of premature knife-edge limits.

### Added

- **Compact `aom_task_status` summaries (`includeResult: false`):** Optional `includeResult` flag (default `true` preserved) omits bulky finished `result` bodies on mixed active+finished status peeks and returns a compact, redacted `resultSummary` (`status`, `summaryChars`, `summaryExcerpt`) instead.
- **Additive live `TaskSnapshot` activity fields:** Active and completed snapshots now expose `lastTool`, `touchedFiles` (up to 8 safe workspace-relative paths) + `touchedCount`, and deduplicated `toolCounts: { read, write, shell, other }`, enabling crisp one-line progress updates and concrete stall/loop diagnosis across `aom_wait_tasks` and `aom_task_status`.
- **Declarative batch and reviewer-diff caps (`global.batchDefaultTimeoutMs`, `global.diffMaxChars`):** Replaced hardcoded `240 s` batch and `64,000`-char reviewer diff defaults with schema-validated user config defaults (`1_800_000` ms / `10_000..1_800_000` and `128_000` chars / `4_000..200_000`), surfaced in `aom_doctor` and documented across `examples/config.example.json*`.
- **OpenCode `v2.6.x` Basic Auth `username` support:** Daemon discovery, `service.json` resolution, Control Center native service attachment, and `OPENCODE_SERVER_USERNAME` now support custom server usernames (defaulting to `"opencode"`).

### Changed

- **Unified `3×` stall window across watchdog and `stale` telemetry (`effectiveStallWindowMs`):** Both the execution liveness watchdog (`src/runner/helpers.ts`) and `computeStallState()` (`src/runner/task-store.ts`) now apply the same `3×` (`360 s`) window during `receiving_reasoning`, `streaming_output`, `compacting`, active tool calls, and active background jobs, preventing premature stalls on deep-thinking models (e.g. `#high`/`#max` reasoning).
- **Pathology-only monitoring & live progress guidance (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`, `src/mcp/server.ts`):** Removed knife-edge "high toolCount / long thinking / 0 writes → steer" heuristics in favor of concrete pathology checks (repeating identical failing targets, rising `permissionRejectionCount`, consecutive `stale: true` with zero delta) and canonical repeating background `aom_wait_tasks({ mode: "any", timeoutMs: 60000 })` one-line progress reporting.
- **4 MiB SSE buffer & bounded secret redaction (`src/opencode/events.ts`, `src/security.ts`, `src/runner/turn-helpers.ts`, `src/runner/output.ts`):** Raised `MAX_SSE_BUFFER_CHARS` from `1 MiB` to `4 MiB` for OpenCode `v2.6.7`'s `1 MiB` `tools.shell` cap and added `redactExcerpt()` / bounded `extractShellOutput()` to prevent secret truncation leaks across excerpt boundaries.
- **Worker ergonomics (`src/roles/instructions.ts`, `src/roles/permissions.ts`):** Clarified native `read`/`grep`/`glob`/`list` and separate-command guidance for `coder`, added a `/**` → `/**/*.md` hint for `writer`, and allowed safe pre-`-m` Python verification flags (`-I`, `-B`, `-u`, `-s`, `-E`, excluding `-O`) while reinforcing the inline `python* -c*` deny floor.

### Security

- **OpenCode `v2.6.0+` recursive subagent deny floor (`src/roles/permissions.ts`):** Added `{ action: "agent", resource: "*", effect: "deny" }` to the final permission floor and reserved `"agent"` in `RESERVED_NON_MCP_ACTIONS` (verified live on OpenCode `v2.6.7`).
- **Transitive audit maintenance (`package-lock.json`):** Updated transitive `hono` to `4.13.28` (`GHSA-fchq-xxfc-3c5m`), preserving `0 vulnerabilities` in `npm audit` and `npm audit --omit=dev` with 2 declared runtime dependencies.

### Fixed

- **Daemon vs. Control Center `XDG_STATE_HOME` parity:** Aligned absolute-path validation and `HOME.trim()` normalization across `src/opencode/process-helpers.ts` and `src/control-center/native/service.ts`.
- **Progress formatting parity:** Fixed `withLiveProgress` and `formatActiveCrumb` to include live tool counts (`Nt`) while omitting noisy `0t`, and prevented duplicate tool-call events from double-counting `toolCounts`.

## [0.4.5] - 2026-12-17

Host-native Antigravity background execution, compact `aom_task_status` filtering, and lifecycle/validation fixes.

### Added

- **Antigravity host-native per-tool backgrounding (`mcp_config.json`):** Per-tool `background: "always"` for `aom_delegate_task`, `aom_delegate_batch` and `aom_wait_tasks`, eliminating multi-minute turn freezes and manual polling loops with reactive completion wakeup and MCP cancellation propagation (`aom_start_task`, `aom_steer_task`, `aom_task_status`, `aom_cancel_task` and `aom_doctor` stay immediate foreground tools).
- **Backward-compatible `aom_task_status` filters:** Optional `activeOnly`, `taskIds` and `limit` with pre-snapshot filtering and input length bounds (`taskIds` max 50, unknown IDs ignored; `limit` 1–200, newest-first). A single `taskId` ignores the list filters and throws if unknown.
- **Strict plugin validation for MCP tool backgrounding (`scripts/validate-plugin.mjs`):** Validates `mcpServers.aom.tools` — required background entries, tool-name/key allowlists, and an eager ban on unintended entries.

### Changed

- **Cross-host responsiveness alignment (`src/mcp/server.ts`, `src/mcp/task-tools.ts`, `rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`, `README.md`):** Aligned cross-host instructions, tool descriptions and project documentation to the two-layer responsiveness model (Antigravity native backgrounding plus parallel ad-hoc work via `aom_start_task`, with a foreground-only MCP host fallback using short `mode: "any"` waits), parallel ad-hoc task execution alongside active waves, and clarified the pre-existing async resume behavior of `aom_steer_task` (immediate return after resume preparation while the resumed turn executes asynchronously).

### Fixed

- **`cancelTask` false-positive cancellation report:** No longer falsely reports `{ cancelled: true }` when aborting a pre-commit resume preparation leaves the task in a non-cancelled terminal state.
- **Empty single-task status lookup:** `aom_task_status({ taskId: "" })` now fails schema validation instead of dumping full history.
- **Sessionless queued-task steering error:** `steerTask` now reports the queued-slot error instead of "not found" for sessionless queued tasks.

## [0.4.4] - 2026-12-16

Updated built-in recommended specialist model defaults and non-blocking user responsiveness guidance during multi-minute worker runs.

### Changed

- **Updated built-in role model defaults & example configs (`src/roles/definitions.ts`, `examples/config.example.json`, `examples/config.example.jsonc`, `examples/config.trusted-local.example.json`):** Refreshed recommended primary models, effort-tier variants, and fallback chains across all 7 built-in roles (`explorer`: `muse-ember-1.1#high`, `architect`/`coder`/`designer`: `deepseek-v4.1-flash#high`, `sentinel`: `muse-ember-1.1#max`, `writer`: `hy4-flash#high`, `vision`: `mimo-v2.6-flash`).
- **Non-blocking wait responsiveness guidance (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`):** Guided Antigravity to avoid 240–300 s blocking `aom_wait_tasks` holds that freeze incoming user messages in `sending...`, preferring `aom_start_task` + non-blocking `45–60 s` timer wakeups (`schedule` with `TimerCondition: "any"`) for multi-minute runs and `<= 60 s` `mode: "any"` waits for short tasks.

## [0.4.3] - 2026-12-15

Cold/partial OpenCode model catalog auto-hydration, accurate missing-provider diagnostics, and OpenCode Go soonest-reset-first quota discipline.

### Fixed

- **Automatic hydration of cold/partial model catalogs:** OpenCode can initially return a non-empty `/api/model` list before credential-backed providers such as `opencode-go` have hydrated. `OpenCodeClient.listModels(..., { hydrate: true })` now triggers best-effort `/api/provider` hydration before reading `/api/model` (falling back cleanly to `/api/model` on servers without `/api/provider`), and both `ModelCatalogService.resolveModelChain()` and `aom_doctor` automatically invalidate and hydrate once when configured providers or role candidates are missing from the cached catalog instead of caching a partial catalog for 30 seconds or failing with false `model_policy` / `unavailable` errors.
- **Accurate missing-provider doctor warnings:** When an entire configured provider has zero live models even after hydration, `aom_doctor` now reports the missing provider/credential hydration state instead of instructing the orchestrator to overwrite user role models via `aom_configure_role`.
- **OpenCode Go reset-order diagnostics:** `aom_doctor` now warns when the active Go credential is already quota-exhausted or resets strictly later (`monthly.resetsAt` / `weekly.resetsAt`) than another healthy credential.

### Changed

- **Orchestration & skill policy alignment (`rules/AGENTS.md`, `skills/agy-opencode-maestro/SKILL.md`):** Explicitly documented refreshing partial/cold catalogs (`aom_list_models({ refresh: true })`) and checking `opencodeGoAccounts` before abandoning Maestro, and forbidding manual switching away from a healthy soonest-resetting Go account (`< 100%`) onto a fresher/later-resetting account.

## [0.4.2] - 2026-12-13

Control Center and runtime security, concurrency, authorization, caching, and performance drill-down hardening release.

### Security

- **In-place authenticated singleton bootstrap reissue:** Opening Control Center from another Maestro instance sharing the same data directory now issues a fresh, short-lived, single-use bootstrap code from a bounded pool via a locally authenticated `POST /api/auth/reissue` endpoint (`0600` HMAC/nonce key, rejecting browser `Origin` and `Sec-Fetch-Site` headers, never persisting plaintext bootstrap codes), preserving the running PID, port, and existing authenticated browser sessions.
- **Fail-closed explicit workspace authorization:** Explicit workspace restrictions now enforce authorization consistently across `/api/collab/:groupId`, `/api/feedback/draft`, `/api/config`, `/api/performance`, `/api/export`, `/api/snapshot`, and live SSE projections (`buildSnapshot`), failing closed whenever an explicit allow-list is empty, unavailable, malformed, or throws, while preserving normal unrestricted multi-repository discovery.
- **Session-bound SSE revocation and idle expiry:** Revoking a session via `DELETE /api/auth/session` or exceeding its idle TTL now immediately terminates only that session's active `/api/events` SSE streams without passive SSE heartbeats extending idle TTL.
- **Zero npm audit vulnerabilities:** Upgraded `zod` (`^4.6.7`, runtime), `vitest` (`^5.1.2`, dev), and `esbuild` (`^0.28.2`, dev), tightening unbounded integer MCP schemas in `aom_collab_*` to 32-bit bounds for Zod v4 JSON Schema compatibility (`npm audit` and `npm audit --omit=dev` both report `0 vulnerabilities`, retaining 2 runtime dependencies).

### Fixed

- **Three-process lock reclamation and process-identity safety:** Serialized lock acquisition, stale reclamation, and ownership-scoped release behind a per-lock transaction gate (`${lockPath}.gate`) with exact pre/post-rename `dev + ino + token + raw` verification, preventing a third contender from claiming a temporarily vacant lock path during reclamation or replacement restoration. Added 3-state command-line verification (`confirmed`, `different_process`, `unverifiable`) and recorded `pidStartTime` in lock files so unverifiable live PIDs (including on Windows) fail closed on startup and never receive unsafe stop signals.
- **Effective SSE backpressure bounds:** `SnapshotWatcher` now tracks `waitingForDrain`, enforces event-count and byte caps before queueing blocked frames, and disconnects only the slow client without affecting healthy subscribers.
- **Live Task Detail auto-refresh and native context usage contract:** `TaskDetail` now refreshes automatically via `AbortController` + sequence-guarded background fetches whenever the selected task's summary or live signature changes, and `NativePanel` reads normalized flat `ContextUsageProjection` fields directly without `NaN` on missing/zero limits while displaying degraded reasons honestly.
- **Scoped Control Center exports:** `ExportDrawer` and `GET /api/export` now enforce the active UI scope (`ws`, `instance`, `range`, `q`, `role`, `model`, `status`, `batch`, `skill`, `attemptModel`, `attemptStatus`) with consistent recomputed counts and an explicit `scope=all` authorized-data option.
- **Attempt-level performance drill-down and genuine `sessionReused`:** `Performance` now separates final-task model tables (with multi-model fallback caveats) from recorded attempt-ledger tables whose drill-down links filter `task.attempts` on the same attempt record with exact `#variant` and distinct `failed` vs `timed_out` semantics, while `sessionReused` is persisted explicitly on genuine same-session reuse rather than inferred from `turnGeneration`.
- **Same-origin upgrade asset caching:** `GET /` serves `Cache-Control: no-store` referencing content-hashed `immutable` `/assets/app.<hash>.js|css` bundles, while stable `/assets/app.js|css` routes use `Cache-Control: no-cache` with `ETag`/`304` validation.

## [0.4.1] - 2026-12-13

Control Center usability, responsive layout, cross-screen navigation, and live runtime reliability fixes.

### Changed

- **Control Center: full responsive layout (360px mobile to 1920px+ desktop):** Removed the rigid `1200px` main-content width cap, added proper `box-sizing: border-box` and wrapping topbar/filter controls, introduced compact `.cc-kpi-grid` KPI strips, added 2-line summary clamping and flex-wrapped milestone badges on desktop, converted wide tables to stacked key-value cards (`data-label`) below `900px`, and scaled Gantt charts dynamically to their container width via `ResizeObserver`.
- **Control Center: readable chronology.** Task lists now show the local start date and time (with "5m ago"), a one-line summary of what each worker did, human durations (`4m 57s`), and the Antigravity session each task came from. All Control Center times use the viewer's own time zone instead of UTC. Lists group by day (default), Antigravity session, or batch, and the workspace selector shows readable folder names with task counts.
- **Control Center: click-through everywhere.** Overview counters, Performance models/roles/skills, System roles/sessions, and Task Detail role/model/session/batch/OpenCode-session now link to the matching filtered Tasks list (new `role`, `model`, `status`, `batch`, `skill` filters). Active filters appear as removable chips and survive opening a task and going back.
- **Control Center: Gantt/DAG focus.** Charts default to the latest work burst instead of squeezing all history into one axis; a window selector offers last hour / 6 hours / 24 hours / all history, and bars are labelled with role and local start time.

### Fixed

- **Task Detail showed empty data against the live server.** `/api/tasks/:id` nests the task summary under `task` (with `lineage`, `attempts`, `tokens` etc. beside it) but the screen expected a flat object, so role, model, status, lineage and session fields rendered blank outside unit-test fixtures. The payload is now normalized before rendering and covered by a test with the real response shape.
- **Control Center auto-start failed after a plugin reinstall.** MCP server processes started before `agy plugin install` keep a working directory that no longer exists, and the detached Control Center inherited it and crashed on startup (`spawn_failed`). The launcher now starts it in the Maestro data directory.
- Task Detail no longer prints "Subscription / Unknown" twice; Overview no longer says "Idle" under Attention when nothing needs attention; the System "Refresh health" button re-enables after its cooldown without needing another render.

## [0.4.0] - 2026-12-13

Introduces **Maestro Control Center** — a local, read-only browser interface for live and historical observability of Maestro specialist runs — along with richer execution lineage, attempt history, and honest metric accounting while preserving Maestro's 17 MCP tools and 2 runtime dependencies.

### Added

- **Maestro Control Center (`dist/control-center.mjs`):** Standalone local observability server and Preact web UI completely decoupled from `dist/server.mjs` (zero new runtime dependencies, zero external fonts or CDNs).
  - **Five-section real-time UI:** `Overview` (attention-first health strip, active workers, live queue/cooldowns), `Tasks` (list view plus pure-SVG Gantt timeline and Dependency/Handoff DAG), `Task Detail` (six tabs covering summary, execution attempts, paginated redacted JSONL logs, native OpenCode session inspection with explicit content opt-in, lazy worktree & evidence freshness checks, and collaboration logs), `Performance` (models, roles, 4-stage skills funnel, tokens & prompt-cache hit rates), `Recovery` (clustered failures, active/reconciling write leases, worktree integration audit), and `System` (doctor health, safe effective configuration, instances, retention stats, sanitized issue draft, and static JSON/HTML export).
  - **Real-time SSE updates:** Lock-free disk readers paired with file watching and versioned Server-Sent Events (`snapshot`, `delta`, `resync`, `shutdown`, `Last-Event-ID` replay) update every view automatically without page refreshes or write-lock contention.
  - **Automatic detached lifecycle & `aom_doctor` integration:** New user settings `global.autoStartControlCenter` (default `true`) and `global.controlCenterPort` (default `0`, ephemeral) automatically keep a single detached Control Center instance available across Antigravity restarts (exiting cleanly after idle timeout). Existing `aom_doctor` now accepts `controlCenter: "status" | "open" | "stop"` to inspect status, start or reissue a fresh 5-minute one-time sign-in link, or stop the server without adding a new MCP tool.
  - **Defense-in-depth browser & daemon security:** Loopback-only binding (`127.0.0.1` or `0600` Unix `--socket`), `ssh -L` port-forwarding compatible `Host`/`Origin` hostname pinning, 128-bit single-use bootstrap code (5-minute TTL, 5-attempt lockout) exchanged for `HttpOnly; SameSite=Strict` session cookies + in-memory `X-Maestro-CSRF` verification, strict CSP with zero inline scripts, strictly read-only endpoints (with copyable Antigravity/MCP commands for steering or cancellation), workspace-scoped authorization (`--workspace`), and a verified 3-tier read-only OpenCode native session resolver that never exposes managed-daemon credentials, raw secrets, or custom role `instructions`.
- **Execution lineage & attempt telemetry:** Persisted task records now optionally capture batch/wave membership, dependency and handoff parent task IDs, session-rotation history, bounded per-attempt model/outcome/credential-label history, execution start timestamps, explicit missing-vs-zero token presence, and live runtime slot/cooldown state — fully backward-compatible with older `runs/index.json` records and bounded by an 8 MiB cold-compaction budget.

### Changed

- **Truthful metric presentation across Control Center:** Missing numeric values stay explicitly distinct from `0`, measured `$0.00` cost is distinguished from `Subscription / Unknown`, zero reported reasoning tokens carry an explicit provider-accounting caveat, prompt-cache hit rates derive strictly from reported tokens rather than session reuse, and execution completion, tool verification, worktree integration, and human acceptance remain four separate indicators with no composite quality score.
- **Build and plugin validation:** `npm run build` now produces reproducible `dist/control-center.mjs`, `dist/control-center-ui.js`, `dist/control-center-ui.css`, and `dist/server.mjs` (enforcing zero `src/control-center/**` imports in `dist/server.mjs`), and `npm run validate` extends its 500-line ceiling, BOM, `console.log`, and static `innerHTML`/`dangerouslySetInnerHTML` bans to `.tsx` sources.

## [0.3.5] - 2026-12-12

Structural reliability, shell flexibility, protocol-driven turn recovery, diff packing, and two-tier run retention improvements from real multi-worker runs.

### Changed

- **Pure liveness/stall watchdog for default standalone runs:** Replaced fixed 120 s countdown + repeated 60 s budget-extension warnings with an event-scheduled liveness watchdog up to the 30-minute safety cap. Actively progressing workers run cleanly without warning noise; stalled workers still abort promptly after `stallThresholdMs` (3x during active tools, background jobs, or compaction) and report actual elapsed duration rather than the 30-minute ceiling. Resumed sessions now also receive a single pre-deadline wrap-up steer and bounded streaming finish grace.
- **Whole-file boundary packing for reviewer diffs (`gitDiffScope`):** Multi-file diffs that exceed `maxChars` now stop cleanly at file (`diff --git`) boundaries instead of slicing patches mid-hunk, listing omitted patch files accurately while strictly respecting `maxChars` (falling back to a line-boundary slice only when the very first file alone exceeds the budget).
- **Two-tier run retention (`global.maxRetainedRuns`):** Added user-scoped `maxRetainedRuns` (default `200`, configurable `10..1000`, protected against unauthorized MCP modification while `allowAgentPolicyEscalation` is `false`). The newest 50 terminal runs (plus all active, `needs_input`, and reconciliation-pending runs) retain full `.jsonl` event logs and full index metadata, while older retained runs up to `maxRetainedRuns` remain as compact ledger entries in `runs/index.json` with their bulky `.jsonl` files pruned.

### Added

- **Protocol-first incomplete-turn recovery:** Assistant output extraction now reads OpenCode v2.5's native `finish` reason (`length`, `tool-calls`, `unknown`, resetting cleanly across messages and excluding `content-filter`) alongside stream-truncation and language-agnostic structural checks, automatically issuing at most one in-session continuation steer when a read-only turn stops prematurely mid-task.
- **Flexible allowlisted verification commands & opt-in `workspace-safe` profile:** Explicit `allowedShellPatterns` now automatically accept safe environment-variable prefixes (`KEY=VAL <cmd>`, `env KEY=VAL <cmd>`), reordered Node verification flags (`node --import ./path --test ...`), and `./node_modules/.bin/*` local binaries while enforcing a defense-in-depth deny floor (blocking dangerous loader/path env vars, command substitution, semicolon chaining, inline interpreters, network/git-mutation commands, and secret paths). Trusted workstations can also opt into `["workspace-safe"]` in `config.json` while fresh installs preserve the conservative positive allowlist.
- **Persisted run-ledger telemetry fields:** `runs/index.json` now persists `costProvenance`, `errorCategory`, `boundaryViolation`, and `fallbackReason` alongside existing run metrics for accurate post-run diagnostics.

### Fixed

- **Scoped verification target accuracy:** `structured.verification.ok` now tracks verification outcomes per tool and target scope (project/file/filter), preventing earlier TDD red-phase failures or CLI usage probes from causing false negatives after a clean rerun while ensuring distinct `tsconfig`/lint targets, filtered test subsets, and non-verification commands cannot mask genuine failures or fabricate `ok: true`.
- **Read-only tool and workspace boundary clarity:** Normalized host `No tool named "shell"` errors on read-only roles into clear role-policy messages and explicitly documented disabled `bash`/`shell` and `external_directory` boundaries in worker instructions and built-in research skills.
- **Compacted `verifiedCommands` output:** Passing verification commands no longer duplicate verbose `outputExcerpt` text in structured results, and read-only inspection commands (`rg`, `git status/diff/log/show`, `wc -l`) are filtered out when real verification commands are present.

## [0.3.4] - 2026-12-12

Small field telemetry and output-visibility improvements from live multi-worker runs.

### Fixed

- **Preserved `skillsInjected` / `skillsRecommended` on resumed session reuse:** Continuing a finished task via `aom_steer_task` while reusing the same OpenCode session now preserves the session's initial `skillsInjected` and `skillsRecommended` metadata in the returned `TaskResult` instead of resetting them to empty arrays, without re-injecting instructions.
- **Failed and denied tool logging in JSONL run logs:** Tool completions that fail or are denied/rejected now append a structured `tool_error` entry (tool name, status, optional exit code and redacted reason) to `${PLUGIN_DATA}/runs/<taskId>.jsonl`, keeping successful read logs compact while making permission denials and tool errors directly visible.
- **Suspected incomplete narration warning:** Completed turns that stop after multiple tool calls (`>= 3`) with zero file edits and a short (`<= 240` char) unstructured intermediate narration (e.g. `"Let me read ... / Let me use grep."`) now emit a non-blocking warning suggesting `aom_steer_task` continuation without altering task status.

## [0.3.3] - 2026-12-11

Orchestration rule refinement, decision-oriented Maestro playbook restructuring, security-finding label alignment, and plugin validator completeness.

### Changed

- **Refined orchestration rules (`rules/AGENTS.md`):** Scoped Maestro's identity cleanly to specialist orchestration, reinforced using Maestro as the primary execution path for substantial specialist work while keeping simple tasks direct, guided Antigravity to advance independent work instead of duplicating active worker investigations or polling repeatedly, and clarified choosing roles by domain responsibility rather than configured model.
- **Decision-oriented Maestro playbook (`skills/agy-opencode-maestro/SKILL.md`):** Added a quick execution-shape decision table, split long combined paragraphs into scannable subsections, added explicit consumption rules for handoff evidence freshness tags (`valid`, `stale`, `missing`, `isolated`, `unverified`), documented actionable `worktreeStatus` inspection (including post-restart single-task refresh), added compact `summaryMode` guidance for multi-task waits, separated skill-selection guidance cleanly, and replaced unmeasured prompt-cache claims on session reuse with accurate provider/context wording.
- **Worker finding contract & plugin validation alignment:** Aligned `worker-skills/security-assessment/SKILL.md` with Maestro's canonical finding severity labels (`Critical`, `Important`, `Minor`, `Info`) while preserving security-specific severity/confidence detail in prose, and updated `scripts/validate-plugin.mjs` to validate `rules/GEMINI.md` alongside `rules/AGENTS.md`.

## [0.3.2] - 2026-12-11

Restart, recovery, cross-process lease ownership, worktree status, and full-codebase hardening release.

### Fixed

- **Restart-safe idempotency generations:** Persisted `turnGeneration` on durable task records and saved incremented generations strictly before dispatching prompts or creating rotated sessions so resumes after a restart or failed rotation never collide with prior message or session IDs; legacy persisted records without `turnGeneration` start above prior turn counts safely.
- **Scoped lease reconciliation, PID-reuse resilience, and fail-closed storage:** Cross-process write-lease reconciliation now filters strictly by lease/task/owner metadata and timestamp and never evicts active healthy leases on reused sessions; corrupt or unreadable lease files fail closed instead of admitting writes; and process ownership checks verify kernel process start times (with a cross-platform boot-time fallback) so recycled PIDs (such as container PID 1) never wedge write admission or recovery.
- **Evidence freshness stability across non-finalizing persistence:** File-fingerprint snapshots are now captured only when a new execution result finalizes rather than on reconciliation, cancellation, or worktree cleanup, preventing stale prior-turn findings from being re-certified as valid after restart.
- **Lazy worktree status recovery and cleanup consistency:** Restored tasks now compute live `worktreeStatus` lazily on status/wait inspection (avoiding synchronous Git subprocesses during startup), `cleanupWorktree` and resumed-turn auto-cleanup clear both `worktreePath` and `worktreeStatus`, and `working-tree` base worktrees check for unintegrated commits before removing clean trees.
- **Full-codebase lifecycle, daemon, config, and validation hardening:** Unknown legacy hydrated roles now fail closed as write-capable for quarantine safety; managed OpenCode daemon startup fails fast on signal termination (`signalCode`) and cancels unreadable health-check bodies; `TaskSnapshot` includes `permissionRejectionCount`; `cancelTask` waits across resume-promise handoffs; embedded `#variant` config patches enforce the 64-character variant limit; `jsonResult` handles `undefined` and fails closed on deeply nested secret strings (`[REDACTED_DEPTH]`); `validateContextFiles` canonicalizes non-existent symlink-aliased paths; attachment opens add `O_NOFOLLOW` after `realpathSync`; multi-paragraph YAML block-scalar skill descriptions preserve text across blank lines; `stdin` close uses the same clean exit path as `SIGINT`/`SIGTERM`; and `scripts/validate-plugin.mjs` reports broken symlinks cleanly.

## [0.3.1] - 2026-12-11

Release hardening for cross-process write leases, idempotency on OpenCode Go retries, fail-closed Go rotation locking, DAG handoff freshness propagation, target-HEAD worktree integration status, attachment re-validation, rotated-session native skills, and per-request progress isolation.

### Fixed

- **Cross-process write-lease lifecycle & session binding:** Persisting the OpenCode `sessionId` onto a cross-process write lease now fails closed before prompt dispatch if the write fails; leases whose session termination is unconfirmed (`needsReconciliation` or `confirmedSessionTerminal === false`) are retained on disk for cross-process reconciliation rather than released early, and process exit cleanup no longer deletes leases that already have a bound OpenCode session.
- **Distinct idempotency IDs on Go account rotation, fallback prompts, and live steering:** Session and prompt idempotency IDs now advance on a monotonic dispatch sequence separate from the model-candidate index so same-model OpenCode Go account retries never collide with prior session IDs; schema-fallback prompt retries without `skills[]` use a distinct message ID, and live `aom_steer_task` messages include unique deterministic message IDs.
- **Fail-closed cross-process Go credential rotation lock:** OpenCode Go credential activation now defers to model fallback whenever the cross-process rotation lock cannot be acquired or live credentials cannot be re-verified under the lock instead of proceeding unlocked.
- **DAG handoff freshness propagation & temporal fingerprint safety:** Static batch (`dependsOn`) and in-memory async (`dependsOnTaskIds`) dependency handoffs now forward `sourceRevision` and `fileFingerprints` alongside persisted/managed handoffs; prior-turn fingerprints are cleared on new turns, and read-only tasks omit fingerprints for files modified during their execution window so concurrent edits stay `unverified`.
- **Target-HEAD worktree integration status & `TaskResult` visibility:** Unintegrated worktree commits are now measured against the parent repository's actual target `HEAD` (failing closed to `unknown` when the parent `HEAD` cannot be verified, rather than treating reachability from any branch as integrated), and `TaskResult` now exposes compact `worktreeStatus` metadata whenever a worktree is retained.
- **Dispatch-time attachment re-validation, rotated-session native skills, and exact progress ownership:** Attached files are re-validated right before prompt dispatch after queue waits and undeclared model modalities emit an explicit warning; rotated sessions forward native OpenCode `skills[]` consistently with initial runs; MCP progress notifications are scoped strictly to the exact task IDs launched by each request; and the verification overview graphic matches the current OpenCode v2.5.1 baseline.

## [0.3.0] - 2026-12-11

Native OpenCode v2.5 multimodal and skill attachments, deterministic idempotency IDs, revision-aware handoff freshness, cross-process shared-tree write leases, worktree integration visibility, verified session reuse, and unified event-driven progress.

### Added

- **Native multimodal attachments (`attachments[]`) across all task tools:** `aom_delegate_task`, `aom_delegate_batch`, and `aom_start_task` now accept up to 8 authorized workspace local image (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) or `.pdf` files (`<=10 MB` each, `<=20 MB` total), normalized with canonical containment, symlink, regular-file, and secret-floor checks. Model input modalities (`image` vs. `pdf`) are parsed from OpenCode's catalog and checked separately, failing closed when a model or older OpenCode server does not support the required modality; `aom_doctor` also flags text-only `vision` primary models.
- **Native OpenCode `skills[]` prompt attachment:** OpenCode-native-only skills (not already injected as full local markdown bodies) are now passed via OpenCode's native `skills[]` prompt field without double-sending injected skills, with automatic warning and fallback on older servers.
- **Deterministic session and per-turn message idempotency IDs:** Session creation and prompt dispatch now supply OpenCode-compatible deterministic session IDs (`ses_...`) and unique per-turn message IDs (`msg_...`), never stripping IDs on uncertain failures and never reusing a message ID across different prompt payloads.
- **Revision- and file-fingerprint-aware handoff freshness:** Completed tasks persist their short Git `HEAD` revision and capped SHA-256 file fingerprints; structured handoff blocks annotate every referenced file as `valid`, `stale` (including uncommitted edits when `HEAD` has not moved), `missing`, `isolated`, or `unverified`.
- **Cross-process shared-tree write-scope leases with session reconciliation:** Concurrent local Maestro processes sharing a repository now coordinate overlapping `writeScope` edits through atomic lease files (`${PLUGIN_DATA}/locks/`). Dead-process leases with an attached `sessionId` are never evicted blindly — Maestro verifies active OpenCode session state and interrupts/quarantines still-running orphan sessions before admitting a conflicting writer, while isolated `useWorktree: true` tasks remain unblocked.
- **Worktree integration visibility:** Worktree listings now record `worktreeBase` and `baseRevision` and report `currentMainHead`, `headDrifted`, `unintegratedCommitCount`, uncommitted `changedFiles`, and an explicit `integrationState` (`active`, `clean_empty`, `isolated_changes_pending`, `unintegrated_commits`, or `unknown`).

### Changed

- **Verified session reuse and native context-saturation rotation:** `aom_steer_task` now verifies session unarchiving and checks actual native OpenCode message token usage against the model's `contextLimit` before reusing an existing session, rotating cleanly when unarchiving fails or native context reaches saturation and returning explicit `sessionReused` and `rotationReason` fields.
- **Event-driven progress notifications & fair multi-task wait budgets:** Unified MCP progress updates onto event-driven OpenCode SSE transitions (with redacted `needs_input` question snippets and a single 10 s keepalive scoped to active requests), replaced 5–10 ms `resumingTasks` spin loops with direct signal wakeups, and added water-filling fair summary budgeting (`48,000` chars) for multi-task `aom_wait_tasks` `"full"` responses.
- **Completed persisted telemetry & Go credential rotation coordination:** Persisted `actualModelUsed`, `queueMs`, `executionMs`, and `permissionRejectionCount` on task index records, added `cacheWriteTokens` reporting to `aom_feedback`, and added active-credential re-checking plus a brief cross-process rotation lock around OpenCode Go credential activation.
- **Read-only Git lock optimization & effort routing refinement:** All read-only `git` subprocesses now run with `GIT_OPTIONAL_LOCKS=0` to prevent `.git/index.lock` contention during parallel reviews/audits; removed arbitrary prompt-length/bullet-count triggers from automatic `effort: "deep"` classification while preserving explicit `effort` selections; deduplicated `aom_start_task` schema fields.

### Fixed

- **OpenCode v2.5 built-in agent classification:** Agent matching in `aom_doctor` and default `"build"` write-agent selection now prioritize canonical agent `id` over display `name` case-insensitively, eliminating false custom-agent warnings when OpenCode v2.5 returns capitalized agent names.
- **Reviewer diff inline secret redaction & validator path-leak regex:** `gitDiffScope` now applies secret redaction before untrusted-content fencing so `[REDACTED]` markers remain visible to `sentinel` without exposing raw secret values, and `scripts/validate-plugin.mjs` properly anchors absolute path-leak checks across macOS, Linux, and Windows paths.

## [0.2.1] - 2026-12-11

Fixes a race condition in parallel write-scope boundary auditing when two shared-tree writers finish nearly simultaneously.

### Fixed

- **Parallel writer boundary audit during sibling finalization:** Kept a sibling writer's positive write evidence eligible while it is still finalizing (between turn completion and session archival / terminal timestamping), preventing false-positive boundary violations on concurrently finishing shared-tree tasks while preserving strict turn-window filtering.

## [0.2.0] - 2026-12-11

Adds a project-agnostic, privacy-sanitized, approval-gated GitHub issue feedback tool (`aom_feedback`).

### Added

- **`aom_feedback` MCP tool (17th `aom_*` tool):**
  - **`action: "draft"` (read-only, local):** Scans recent Maestro run logs (`runs/index.json` + `.jsonl`) and compiles a project-agnostic GitHub issue draft covering environment versions, aggregate token/cache telemetry, and detected AOM anomalies (timeouts, boundary violations, permission rejections, needs-input pauses, skill truncation/discovery warnings, verification telemetry gaps, and provider/quota warnings). Automatically strips workspace paths, relative filenames, private skill names, prompts, code snippets, and secret tokens, returning a deterministic `draftHash` and a prefilled GitHub issue URL.
  - **`action: "submit"` (explicit user approval required):** Fails closed unless `confirmSubmit: true`, a matching `draftHash`, and sanitized title/body are supplied. Files directly on `huseyincig/agy-opencode-maestro` via `gh issue create` when `gh` CLI is available and authenticated, or returns a ready-to-open prefilled GitHub issue URL when `gh` is unavailable or `delivery: "url"` is requested.

## [0.1.5] - 2026-12-11

Removes operational friction on long refactors, nested `writeScope` globs, skill discovery/size caps, shell verification, and test-result accuracy.

### Fixed

- **`writeScope` `/**/` glob parity with OpenCode:** Write/edit rules containing `/**/` or leading `**/` now automatically emit their zero-depth counterparts (`dir/**/*.mjs` → also `dir/*.mjs`, `**/*.ts` → also `*.ts`), fixing permission denials on root-level files inside a globbed directory.
- **Accurate `structured.verification.ok` after read-only searches and TDD re-runs:** Read-only inspection commands (`rg`, `git status|diff|log|show`, `wc -l`) no longer mark verification failed when returning non-zero (such as `rg` exit 1 for no matches), and re-running the same verification command after a fix uses its latest exit code while keeping conflicting same-call evidence and unresolved failures fail-closed.
- **Premature 120 s timeout during deep reasoning synthesis:** Adaptive extension's active progress window now follows `stallThresholdMs` (up to 120 s instead of clamping to 60 s), preventing active deep-reasoning models from being cut off at 120 s during a 60–120 s synthesis pause.
- **Single-task `aom_start_task` `worktreeBase` schema parity:** Exposed `worktreeBase: "head" | "working-tree"` on top-level single-task `aom_start_task` calls in addition to `tasks[]`, `aom_delegate_task`, and `aom_delegate_batch`.

### Changed

- **Higher adaptive execution ceiling (1,800 s / 30 min):** Raised the adaptive execution hard cap and explicit `timeoutMs` maximum from 600 s to 1,800 s (30 minutes) so actively progressing refactors finish cleanly instead of hitting a 10-minute wall, while `stallThresholdMs` (120 s) continues aborting stalled tasks promptly.
- **Full-body skill injection & Antigravity plugin skill discovery:** Raised default skill injection budgets from 16,000/64,000 chars to 64,000 chars per skill and 128,000 chars total, and added automatic discovery of installed Antigravity plugin skill directories (`~/.gemini/config/plugins/*/skills`, excluding Maestro's own skill).
- **Additional safe verification shell patterns & clearer denial guidance:** Added `wc -l*`, absolute Node verification paths (`/usr/bin/node --test*`, `/usr/bin/node --check*`, `/usr/local/bin/node --test*`, `/usr/local/bin/node --check*`), and repo verification script globs (`node scripts/*test*`, `*check*`, `*gate*`, `*validate*`, `*verify*`, `*lint*`) across defaults, shipped example configs, and worker instructions; clarified in instructions that a denial on one non-allowlisted command does not disable allowlisted verification commands.
- **Clearer session-reuse guidance:** Updated the Maestro operational skill to emphasize preferring `aom_steer_task` on `needs_input` or partial tasks to preserve warm prompt caches.

## [0.1.4] - 2026-12-10

OpenCode v2.5 tool-event wire-format parity and broader polyglot verification shell defaults.

### Fixed

- **OpenCode v2.5 completed host-tool recognition (`executed: false`):** OpenCode v2.5 marks all host-executed tools (`edit`, `write`, `shell`, `skill`, `read`) with `executed: false` (meaning not provider-executed) alongside `state.status: "completed"` and `metadata.exit`. Maestro now distinguishes completed host tools from unexecuted/rejected calls across both SSE and REST extraction, fixing:
  - False-positive `boundary_violation` failures between parallel shared-tree (`useWorktree: false`) coders with disjoint `writeScope`s.
  - Missing `verifiedByToolEvents` / `verificationEvidence` telemetry on completed shell verification commands, and extracting stdout excerpts from OpenCode v2.5's `state.content` blocks.
  - Missing `skillsUsed` entries and blank `[skill]` breadcrumbs by reading OpenCode v2.5's `input.id` field alongside `input.name` and `input.skill`.

### Changed

- **Broader polyglot verification shell allowlist:** Expanded default `allowedShellPatterns` for `coder` and `designer` to cover standard read-only/verification/test/lint/typecheck/syntax/build commands across Node/JS/TS, Python (`pytest`, `unittest`, `py_compile`, `ruff`, `mypy`, `pyright`, `flake8`), Go (`go test`, `go vet`, `go build`, `golangci-lint`, `staticcheck`), Rust (`cargo test/check/clippy/build/fmt --check`), shell syntax (`bash -n`, `sh -n`, `shellcheck`), Make, Gradle/Maven, .NET, Ruby, Elixir, Swift, Zig, and PHP, while keeping arbitrary code execution (`node -e`, `python -c`, `bash -c`, etc.) excluded.

## [0.1.3] - 2026-12-10

Operational reliability improvements for isolated worktrees, parallel shared-tree auditing, verification shell commands, reviewer diffs, and OpenCode service warm-up.

### Added

- **Working-tree snapshot option for worktrees (`worktreeBase`):** `aom_delegate_task`, `aom_start_task`, and `aom_delegate_batch` now accept `worktreeBase: "head" | "working-tree"` when `useWorktree: true`. The default `"head"` mode warns whenever uncommitted edits in the main working tree (especially overlapping `writeScope`) are absent from the worktree; `"working-tree"` snapshots tracked changes and safe non-secret untracked files into the isolated worktree.

### Fixed

- **False-positive `boundary_violation` on parallel shared-tree tasks:** Sibling write-role attribution now respects each sibling's effective write globs (even when a sibling such as `writer` runs without an explicit `writeScope` override) and recognizes finalized `filesChanged` from siblings completed during the current turn window, preventing a sibling's authorized edits from being flagged as a boundary violation on a parallel coder.
- **Write-role agent conflict with custom primary OpenCode agents:** When a write role (`coder`, `designer`, `writer`) has no explicit `agent` configured and OpenCode exposes the native `"build"` primary agent, Maestro automatically selects `"build"` so write tasks are not blocked by read-only or custom orchestrator default agents. `aom_doctor` also notes when custom primary agents are present alongside `"build"`.
- **Verification shell execution for `coder` and `designer`:** Compiled shell allowlists now permit both `shell` and `bash` permission actions for allowlisted verification patterns, expanded defaults to include `node --test*`, `oxlint*`, `npx oxlint*`, `eslint*`, `npx eslint*`, `biome*`, `npx biome*`, and `* check*`, and included the active allowlist guidance in worker instructions so workers use `read`/`glob`/`grep` for inspection instead of hitting denials on `ls`/`wc`.
- **Complete changed-file visibility on truncated reviewer diffs:** `gitDiffScope` now uses wider `--stat=200,160` formatting so long file paths are not elided and appends an explicit list of file paths whose patch bodies were omitted when `maxChars` truncates the diff.
- **Cold-start false alarms in `aom_doctor`:** When the OpenCode server is reachable right after a restart but returns an empty model catalog (`0` models), `aom_doctor` now performs a brief bounded retry with cache invalidation and reports `warmingUp: true` if providers are still loading.

## [0.1.2] - 2026-12-09

Follow-up reliability fixes for partial log archival, partial structured findings, long-streaming reports, and non-blocking task startup.

### Fixed

- **Lossless partial log archival on timeout, failure, interruption, and form-blocked turns:** When a task terminates early with partial assistant output, Maestro now writes the full redacted partial text to the task's `.jsonl` log (`type: "result"`, `partial: true`) before recording the terminal event, so truncated summaries beyond `maxOutputChars` remain completely recoverable via `aom_task_logs`.
- **Cleaner structured findings on mid-stream cutoffs:** Partial output parsing now strips incomplete mid-sentence trailing fragments before extracting structured findings, and bare unbracketed severity words require a delimiter (`:`, `-`, `–`, `—`) so ordinary prose bullets are not misclassified as findings.
- **Non-blocking Git HEAD lookup at task startup:** Replaced synchronous `git` subprocess calls during task preparation with an asynchronous single-spawn lookup guarded by a `.git` ancestor check and short TTL cache, preventing event-loop stalls on non-Git directories and busy hosts.

### Changed

- **Multi-step streaming finish grace:** Real-scale tasks (`>= 60 s`) actively streaming their final response now receive up to +120 s of bounded finish grace in 30 s steps (instead of a single +30 s step), granted only while output length keeps growing with recent progress so long reports can finish cleanly without leaving stalled tasks running.

## [0.1.1] - 2026-12-09

Fixes and refinements from real-world multi-worker usage.

### Fixed

- **False failures after recovered step errors:** Completed reports are no longer marked `failed` when an earlier intermediate OpenCode step hit a transient interruption (`Step interrupted`) that the session subsequently recovered from; the recovered error is recorded as a warning instead.
- **Read-only inspection of source files under `secrets/` directories:** Read-only roles and code reviews can now read source-code files (`.ts`, `.js`, `.py`, `.go`, `.rs`, etc.) inside directories named `secrets/` while writes, edits, shell access, `.env*`, `*.key`, `*.pem`, config/data files, and `.git/**` remain strictly denied. Worker instructions also include the verified workspace Git `HEAD` commit so read-only workers do not need direct `.git` access.
- **Prevented mid-sentence cutoffs on explicit timeouts:** Real-scale tasks with an explicit `timeoutMs` (`>= 90 s`) now receive a pre-deadline wrap-up cue, and tasks (`>= 60 s`) actively streaming their final response receive a single bounded +30 s finish grace instead of being cut off mid-sentence.
- **Accurate launch-time model/variant reporting:** `aom_start_task` now resolves effort-based variants immediately so the returned `model` matches the variant actually executed.
- **Accurate final tool counts:** Paired tool-call and tool-result message parts are deduplicated by `callID` so final `toolCount` matches live progress instead of double-counting.

### Changed

- **Clearer cost and reasoning telemetry:** Added `costProvenance` (`"measured"` or `"unknown"`) alongside `costUsd`, added a warning when a provider reports `tokens.reasoning = 0` while streaming reasoning text, and noted in `routing.reason` when an explicit `effort` targets a model without variant support.
- **Compact multi-task waits and direct `contextFiles` reading:** Added optional `summaryMode` (`"full"`, `"excerpt"`, `"metadata"`) to `aom_wait_tasks` to keep large parallel wait responses compact, and guided workers to read supplied `contextFiles` directly before running broad workspace searches.

## [0.1.0] - 2026-12-09

### Added

- Native Antigravity plugin (`agy-opencode-maestro`) bridging Antigravity to OpenCode v2 over MCP stdio with 16 `aom_*` tools and a reproducible single-file bundle (`dist/server.mjs`).
- Seven permission-bounded specialist roles (`explorer`, `architect`, `sentinel`, `coder`, `designer`, `writer`, `vision`), bundled 1:1 worker skills (`worker-skills/`), and extensible `customRoles`.
- Two-tier configuration (`${PLUGIN_DATA}/config.json` + `<workspace>/.agy-opencode.json`), non-overridable security floor, repository-root file ownership locks, optional Git worktree isolation, and ready-to-use JSON/JSONC/trusted-local examples.
- Ready-queue batch DAGs (`dependsOn`), asynchronous task dependencies (`dependsOnTaskIds`), unified nonce-fenced structured handoff, optional single-process collaboration groups (`aom_collab_publish`, `aom_collab_read`, `aom_team`), and restart reconciliation.
- Progress-aware adaptive execution budgets, reactive OpenCode Go account quota verification/rotation, redacted JSONL run logs, and workspace-scoped live terminal statusline (`scripts/statusline.mjs`).
- Automated test suite, plugin validator, and GitHub Actions CI across Node.js 22, 24, and 26.

[Unreleased]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.12...HEAD
[0.5.12]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.11...v0.5.12
[0.5.11]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.10...v0.5.11
[0.5.10]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.9...v0.5.10
[0.5.9]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.8...v0.5.9
[0.5.8]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.7...v0.5.8
[0.5.7]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.6...v0.5.7
[0.5.6]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.6...v0.5.0
[0.4.6]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.1.5...v0.2.0
[0.1.5]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/huseyincig/agy-opencode-maestro/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/huseyincig/agy-opencode-maestro/releases/tag/v0.1.0
