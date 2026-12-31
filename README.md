# <img src="assets/logo.svg" alt="Antigravity OpenCode Maestro" width="36" align="absmiddle" /> Antigravity OpenCode Maestro

[![CI](https://github.com/huseyincig/agy-opencode-maestro/actions/workflows/ci.yml/badge.svg)](https://github.com/huseyincig/agy-opencode-maestro/actions/workflows/ci.yml)
[![Version: v0.5.12](https://img.shields.io/badge/Version-v0.5.12-3b82f6?logo=github&logoColor=white)](https://github.com/huseyincig/agy-opencode-maestro)
[![OpenCode: v2.x](https://img.shields.io/badge/OpenCode-v2.x%20(v2.7.0%20verified)-10b981?logo=terminal&logoColor=white)](https://opencode.ai)
[![MCP Tools: 18 aom_*](https://img.shields.io/badge/MCP%20Tools-18%20aom__*-8b5cf6?logo=modelcontextprotocol&logoColor=white)](#-mcp-tool-reference-18-aom_-tools)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[Installation](#-installation) · [Key Highlights](#-key-highlights) · [Maestro Control Center](#-maestro-control-center) · [Specialist Roles](#-specialist-roles--boundaries) · [MCP Tools](#-mcp-tool-reference-18-aom_-tools) · [Architecture](#-architecture--execution-lifecycle) · [Configuration & Security](#-configuration--security-model) · [Verification & Live Acceptance](#-verification--live-acceptance) · [Validation & Testing](#-validation--testing) · [Changelog](CHANGELOG.md)

A native Antigravity plugin that bridges **Antigravity** to **OpenCode v2** over MCP. The prebuilt distribution does not require `npm install` after plugin installation.

**Antigravity is the Maestro:** it owns the user's objective, technical decisions, orchestration, integration and final acceptance. OpenCode supplies seven configurable specialists for research, architecture, security, implementation, interface design, documentation and visual inspection. Use direct Antigravity work for simple requests; delegate when specialization, parallelism or context isolation adds value. Configured custom roles can extend the built-in capability profiles.

---

## 📦 Installation

### Prerequisites

- Antigravity (`agy`)
- OpenCode v2 with at least one configured model provider (check `opencode --version`)
- Node.js >=22.0.0

### 1. Install from GitHub

```bash
agy plugin install https://github.com/huseyincig/agy-opencode-maestro
```

### 2. Install from a local clone

```bash
git clone https://github.com/huseyincig/agy-opencode-maestro.git
cd agy-opencode-maestro
agy plugin install .
```

### 3. Verify installation

Ask Antigravity:

> Run `aom_doctor` and show me the active OpenCode models and Maestro roles.

On first run, Maestro materializes its user configuration if needed. Use `configPaths.user` from `aom_doctor` or `aom_list_roles` to locate the actual file. Existing user configuration is not replaced merely by updating the examples.

`mcp_config.json` configures Antigravity native `background: "always"` on `aom_delegate_task`, `aom_delegate_batch` and `aom_wait_tasks` (long-running calls stay non-blocking with reactive completion wakeup), while `aom_start_task`, `aom_steer_task`, `aom_task_status`, `aom_cancel_task` and `aom_doctor` stay immediate foreground tools. Non-Antigravity MCP hosts (e.g. Claude Code, Codex) have no per-tool backgrounding, so use `aom_start_task` plus short `mode: "any"` waits there instead of long synchronous calls.

The plugin's [`hooks.json`](hooks.json) also registers three native lifecycle hooks, served by the prebuilt `dist/hook.mjs`:

| Hook | Event | Purpose |
| :--- | :--- | :--- |
| `aom-session-start` | `SessionStart` | Injects the specialist roster and routing guidance |
| `aom-turn-reminder` | `PreInvocation` | Default-to-Maestro reminder, only when `invocationNum === 0` |
| `aom-routing-gate` | `PreToolUse` | Enforces shared-tree active-writer safety and routes `2+`-file direct edits and engineering `invoke_subagent`/`run_workflow` calls to AOM; `image-generator` and trivial single-file edits are preserved |

Hooks fail open on errors. Opting out of routing does not bypass the active-writer safety check.

### Rules and skills

| File | Audience | Purpose |
| :--- | :--- | :--- |
| [`rules/GEMINI.md`](rules/GEMINI.md) | Antigravity | General, proportionate engineering principles shipped for plugin users |
| [`rules/AGENTS.md`](rules/AGENTS.md) | Antigravity | Maestro-specific orchestration and acceptance behavior |
| [`skills/agy-opencode-maestro/SKILL.md`](skills/agy-opencode-maestro/SKILL.md) | Antigravity | Operational tool selection and runtime usage |
| [`src/roles/instructions.ts`](src/roles/instructions.ts) | OpenCode workers | Role-specific system instructions and task context |
| [`worker-skills/`](worker-skills/) | OpenCode workers | Seven specialist methodology skills selected by effective role configuration |

Antigravity handles plugin rule and skill loading. The bundled engineering rules are general-purpose and do not grant additional permissions or replace project instructions. If an identical global `GEMINI.md` is already active, keeping both copies is unnecessary; removing the global copy means these bundled principles will depend on the plugin remaining enabled. Do not remove unrelated global or project rules.

Maestro injects worker role instructions and selected skill bodies through OpenCode session instruction entries; Antigravity's plugin rules are not automatically copied verbatim into worker sessions by this mechanism. Respect applicable project instructions and confirm actual worker/host behavior where that matters.

### 4. Live terminal statusline (optional)

For Antigravity CLI, add the following block to the CLI settings file (commonly `~/.gemini/antigravity-cli/settings.json`), adjusting the command path to your actual installed plugin location and preserving the rest of your settings:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.gemini/config/plugins/agy-opencode-maestro/scripts/statusline.mjs",
    "stack_with_default": true
  }
}
```

The statusline displays active roles, models, phases and progress for the current workspace (pass `--all` to show workers across all workspaces); it hides the Maestro display when idle. Use the supported Antigravity statusline controls (such as `/statusline off` or `/statusline delete` where available) or remove the configuration to disable it.

---

## ✨ Key Highlights

- **Native integration:** 18 `aom_*` MCP tools; built distribution, rules, three lifecycle hooks, orchestration skill and seven bundled worker skills.
- **Specialist autonomy:** each built-in role has its own engineering prompt and default methodology skill. Role, model, effort, skill, native-agent and permission settings remain configurable within the effective policy.
- **Parallel work with ownership:** independent workers can run concurrently; overlapping shared-tree writers are serialized both in-process and across concurrent local Maestro processes via repository-root write leases with dead-process OpenCode session reconciliation. Coder and designer can use optional separate Git worktrees with explicit integration status visibility (`active`, `clean_empty`, `isolated_changes_pending`, `unintegrated_commits`, `unknown`).
- **Native multimodal & skill attachments:** `aom_delegate_task`, `aom_delegate_batch` and `aom_start_task` support local image (`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`) and `.pdf` attachments with distinct per-modality model validation and fail-closed host enforcement, plus native OpenCode prompt `skills[]` attachment for OpenCode-only skills without double-sending injected skill bodies.
- **Ready-queue DAGs, persisted batch manifests, revision-aware handoff and asynchronous execution:** batch `dependsOn` and async `dependsOnTaskIds` release on the runtime success predicate; both `aom_delegate_batch` and multi-task `aom_start_task({ tasks: [...] })` persist bounded, redacted batch manifests (`runs/batches/<batchId>.json`) for live and historical Batch/DAG inspection in Control Center; unified structured handoff transfers bounded, redacted, nonce-fenced evidence with revision and file-fingerprint freshness tags (`valid`, `stale`, `missing`, `isolated`, `unverified`); optional single-process collaboration groups (`aom_team`, `aom_collab_publish`, `aom_collab_read`) support manager-mediated shared context with explicit open-idle and automatic batch closure semantics.
- **Structured `outputContract` & presets with bounded same-session repair:** `aom_delegate_task`, `aom_delegate_batch`, and `aom_start_task` accept either an inline bounded JSON-Schema subset (`outputContract`) or a built-in preset (`outputContractPreset`: `"review_findings"`, `"investigation_report"`, `"verification_summary"`), preflight-validated before dispatch. When a completed turn finishes with `verification.ok === false` or `contract.ok === false`, Maestro automatically performs up to `global.maxVerificationRepairTurns` (default `1`, `0–3`) bounded same-session repair turns with target-bound anti-gaming enforcement, elevating any unresolved failure into Control Center's `Attention` (`verification_failed`).
- **Liveness-driven execution:** queue and execution budgets are separate; default standalone tasks use a pure liveness/stall watchdog up to a 30-minute safety cap with unified `3×` stall windows for reasoning, streaming, compaction, active tools, and active background jobs, and zero budget-extension noise while actively progressing. Batch default deadline (`global.batchDefaultTimeoutMs`, default 1,800 s), wait heartbeat default (`global.waitDefaultTimeoutMs`, default 180 s), verification repair cap (`global.maxVerificationRepairTurns`, default 1), and reviewer diff cap (`global.diffMaxChars`, default 256,000, range 4,000..500,000) are declarative; explicit timeouts remain binding.
- **Main-model preference and recovery:** configured model candidates, effort/variant mapping, model/provider cooldowns and optional native OpenCode Go account rotation.
- **Skill discovery:** project, global, bundled and native OpenCode skill catalogs with bounded injection and separate injected/recommended/used reporting.
- **Recoverable operational evidence:** persisted task records, redacted JSONL logs, bounded handoffs, reconciliation and optional live terminal statusline.
- **Host-native background execution & compact live status:** On Antigravity, `mcp_config.json` sets per-tool `background: "always"` for `aom_delegate_task`, `aom_delegate_batch` and `aom_wait_tasks`, so multi-minute runs do not freeze the chat turn and completion wakes the coordinator reactively; `aom_task_status` filtering (`activeOnly`, `taskIds`, `limit`, `includeResult: false`) and live `TaskSnapshot` activity fields (`lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`) inspect active and recent work compactly without dumping large result bodies.

---

## 🎛️ Maestro Control Center

The Maestro Control Center is a standalone local browser cockpit (`dist/control-center.mjs`, binary `aom-control-center`) for operational observability and diagnostics: workspace-first overview cards, adaptive OpenCode Go `QuotaStrip` (distinguishing full rolling/weekly/monthly quota bars from restricted/model-only API keys without fabricating `0%` bars), live active-worker telemetry, persisted Batch/DAG history, `outputContract` summaries, session/attempt inspection, paginated redacted JSONL logs (`tail=1` & `prevCursor`), leases, performance, doctor/config information, and scoped redacted exports. Start it from a development checkout with `npm run control-center` (run `npm run build` first after source changes), or run the installed `aom-control-center` binary directly:

```bash
npm run control-center
# equivalent installed binary:
aom-control-center --no-open
```

**The initial release is strictly read-only.** The Control Center cannot steer or cancel tasks, edit configuration, dismiss findings, or clean up worktrees from the browser. Where action is needed, the UI shows copyable Antigravity/MCP commands (for example `aom_steer_task` or `aom_cancel_task` with the task ID prefilled) for you to paste into your MCP client, where they run under the normal Maestro permission model. One Control Center instance runs per data directory; starting a second one reports the already-running instance and exits.

The MCP server auto-starts a detached Control Center on startup when user config `global.autoStartControlCenter` is `true` (default `true`; set `false` in `${PLUGIN_DATA}/config.json` or via `aom_configure_role` to opt out), using `global.controlCenterPort` (`0` = ephemeral, default `0`, or `1024..65535`). Manage it through `aom_doctor({ controlCenter: "open" })` to start or cleanly reissue a fresh bootstrap link, `aom_doctor({ controlCenter: "status" })` (the default, secret-free) to inspect state, or `aom_doctor({ controlCenter: "stop" })` to stop it. Bootstrap codes last 5 minutes (300 seconds).

| Flag | Default / meaning |
| :--- | :--- |
| `--data-dir <path>` | Maestro data directory (`runs/`, `locks/`, `config.json`). If omitted, the data directory is auto-discovered (including via `AOM_DATA_DIR` / `PLUGIN_DATA`). |
| `--workspace <path>` | Authorized workspace root; repeatable. Default: workspaces found in the data directory. |
| `--port <num>` | Loopback TCP port; `0` (default) picks an ephemeral port. |
| `--host <host>` | Loopback bind host only (`127.0.0.1`, `localhost`, or `::1`); default `127.0.0.1`. Non-loopback values such as `0.0.0.0` or `::` are rejected — use `ssh -L` forwarding or `--socket` for remote access. |
| `--socket <path>` | Listen on a Unix socket (`0600`) instead of TCP. |
| `--idle-timeout <sec>` | Seconds of inactivity before shutdown; default `1800`, `0` disables. |
| `--allow-host <host>` | Extra allowed `Host` header value; repeatable. |
| `--no-open` | Accepted for compatibility; Control Center never opens a browser automatically (open the printed URL manually). |
| `--json-ready` | Print a single JSON ready line (URL, port, PID, bootstrap code/URL, TTL, SSH hint) instead of the text banner; used by the detached auto-start launcher. |
| `--help` (`-h`) | Show help and exit. |

Flags accept both `--flag value` and `--flag=value` forms.

### Bootstrap sign-in

The startup banner prints a one-time bootstrap code and, for TCP mode, an `Open:` URL carrying it in the fragment (`#bootstrap=<code>`). Use it promptly: codes are single-use and expire after 5 minutes (300 seconds). Calling `aom_doctor({ controlCenter: "open" })` (even from another Maestro instance sharing the same data directory) reissues a fresh code in place without restarting the running Control Center or invalidating existing browser sessions. Five failed attempts lock bootstrap exchange; to clear a lockout, explicitly stop and restart (`aom_doctor({ controlCenter: "stop" })` followed by `"open"`). The browser exchanges the fragment code for an `HttpOnly; SameSite=Strict` session cookie; revoking or expiring a session also terminates its active SSE stream. The code is never sent as a query parameter. In `--socket` mode there is no printed URL, so open the forwarded address (below) and paste the code printed in the server console when prompted.

Sessions persist across page reloads and Control Center restarts. Only SHA-256 hashes of the session and CSRF tokens (no plaintext secrets, at most 32 sessions) are written atomically to `control-center.sessions.json` in the data directory (`${PLUGIN_DATA}`) with mode `0600`; an unsafe, oversized or malformed file is ignored. A session expires after 7 days of inactivity and no later than 7 days after sign-in, and its cookie carries a matching `Max-Age`. After a reload or restart, the UI recovers its CSRF token through `POST /api/auth/csrf` (which requires a loopback or explicitly allowed `Host`/`Origin`, `X-Maestro-CSRF: 1` and a valid session cookie, and rejects any `Sec-Fetch-Site` value other than `same-origin`), so you do not need a new bootstrap code. Set a fixed `global.controlCenterPort` (for example `8383`) so the Control Center returns at the same address after a restart and open tabs and bookmarks keep working.

### Remote access with `ssh -L`

Keep the server on loopback and forward it from your workstation. The startup banner prints the exact forwarding command for the mode you started:

```bash
# TCP mode (banner prints this with the bound <port>):
ssh -L <port>:127.0.0.1:<port> <host>
# then open the printed local URL in your workstation browser

# Unix-socket mode (run with --socket <socket-path>):
ssh -L 8383:<socket-path> <host>
# then open http://127.0.0.1:8383/ and paste the one-time bootstrap code
```

Replace `<host>` and `<socket-path>` with your remote host and the socket path you passed to `--socket`.

---

## 🎯 Specialist Roles & Boundaries

Every built-in role has a distinct system prompt and a configured default worker skill. Local read/search and native skill permissions are common to all roles. Custom roles inherit the selected built-in capability profile through `extends`.

| Role | Bundled default skill | Responsibility | Capability profile |
| :--- | :--- | :--- | :--- |
| **`explorer`** | `codebase-investigation` | Source tracing, codebase and external technical research | Read-only; LSP, web, configured research MCPs |
| **`architect`** | `architecture-review` | System design, algorithms, boundaries, trade-offs and independent correctness review | Read-only; LSP, `gitDiffScope`, parsed findings |
| **`sentinel`** | `security-assessment` | Security assessment, trust boundaries, threat modeling and independent security review | Read-only; LSP, `gitDiffScope`, parsed findings |
| **`coder`** | `implementation-verification` | Software engineering, debugging, refactoring and testing | Scoped direct writes, LSP, configured shell, diff audit, verification summary |
| **`designer`** | `interface-design` | Interaction design, UI/UX, accessibility and frontend implementation | Same code-write capability profile as coder; interface-focused task intent |
| **`writer`** | `technical-writing` | Technical documentation and specifications | Scoped direct writes; default Markdown/MDX/text globs; source extension denials; no shell |
| **`vision`** | `interface-inspection` | Visual artifacts and observable interface assessment | Read-only; parsed findings when present; actual visual capability depends on host and model |

For writing roles, task `writeScope` narrows direct writes to authorized role paths. It does not narrow normal read/LSP permissions. With no nonempty `writeScope`, the effective role write allowance applies; shared-tree writers can serialize. Coder/designer can use `useWorktree: true` (default `worktreeBase: "head"` with dirty-tree warnings, or `worktreeBase: "working-tree"` to snapshot safe uncommitted changes into the isolated worktree). Neither a worktree nor a shell allowlist provides OS sandboxing.

Tasks across all roles accept optional native local `attachments` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.pdf`; up to 8 files, `<=10 MB` each, `<=20 MB` total) validated against workspace containment, secret-floor rules, and the target model's declared input modalities (`image` and `pdf` checked separately; known-incompatible models are rejected, undeclared capabilities emit a warning and rely on host validation, and older hosts rejecting `files[]` fail closed without dropping attachments). Files are also re-validated right before prompt dispatch after queue waits. Browser automation or live rendering still depends on host tooling.

Skill resolution is project → global → bundled → OpenCode catalog. Same-name higher-priority definitions can shadow bundled skills. User `defaultSkills` can replace or clear role defaults; workspace defaults are additive. Explicit task skills supplement effective defaults; a nonempty explicit list suppresses automatic relevance selection. Local skill bodies may be injected within runtime limits; native-only skills are recommended for the worker to load. `skillsInjected`, `skillsRecommended` and `skillsUsed` represent different evidence.

---

## 🛠️ MCP Tool Reference (18 `aom_*` Tools)

The live tool schemas define supported arguments and limits. See the [operational skill](skills/agy-opencode-maestro/SKILL.md) for workflow guidance and examples.

| Tool | Purpose |
| :--- | :--- |
| `aom_delegate_task` | Execute one task (with optional `outputContract` or `outputContractPreset`) and return the result; auto-backgrounds on Antigravity (`background: "always"`), synchronous on foreground-only hosts (prefer `aom_start_task` for multi-minute work there) |
| `aom_delegate_batch` | Execute up to 10 tasks with optional `id`, `dependsOn`, `outputContract`/`outputContractPreset`, concurrency, batch deadline, persisted batch manifest (`runs/batches/`) and optional collaboration group; auto-backgrounds on Antigravity (`background: "always"`), synchronous on foreground-only hosts |
| `aom_start_task` | Start one task or up to 10 tasks asynchronously, with optional local `id`/`dependsOn` multi-wave DAG edges, `dependsOnTaskIds`, `outputContract`/`outputContractPreset`, persisted batch manifest (`runs/batches/`, when `tasks.length >= 2`) and collaboration group enrollment (rolls back already-started items and newly created groups on mid-launch failure) |
| `aom_wait_tasks` | Wait for up to 20 task IDs, mode `all` or `any`, optional `summaryMode` (`full`, `excerpt`, `metadata`); defaults to `global.waitDefaultTimeoutMs` (180 s) when `timeoutMs` is omitted while waking immediately on completion or `needs_input`; auto-backgrounds on Antigravity (`background: "always"`), window expiry never cancels workers, and on foreground-only hosts prefer `mode: "any"` with shorter explicit `timeoutMs` |
| `aom_task_status` | Inspect task/session state, phase, dependency wait reason, live activity (`lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`), warnings and available results; optional `activeOnly`, `taskIds` (max 50, unknown IDs ignored), `limit` (1–200, newest-first), and `includeResult: false` (returns compact `resultSummary` instead of full `result` bodies; default `true`) keep status views compact, while a single `taskId` ignores list filters and throws if unknown |
| `aom_task_logs` | Inspect redacted JSONL logs using cursor, tail or limit |
| `aom_steer_task` | Live steering, queued follow-up, answer `needs_input` or resume a prior task when supported; resuming a finished/`needs_input` task returns immediately after resume preparation while the resumed turn executes asynchronously (collect via `aom_wait_tasks` or `aom_task_status`) |
| `aom_cancel_task` | Interrupt a task (including waiting or `needs_input`) and optionally clean up a worktree; deterministically refuses cancelling a live actively-thinking/streaming task (`stale: false`) without `confirmActiveCancel: true`; force cleanup can discard changes |
| `aom_integrate_worktree` | Safely preview (`dryRun: true`) or 3-way merge a settled `useWorktree: true` task's isolated changes back into the target checkout with lock/HEAD-drift/floor/scope/verification gates and optional automatic worktree cleanup |
| `aom_collab_publish` | Publish a bounded, redacted technical entry (`evidence`, `inform`, `question`, `answer`, `blocker`) into an authorized collaboration group |
| `aom_collab_read` | Read bounded, paginated entries, peer membership and unresolved blockers/questions from an authorized collaboration group |
| `aom_team` | Manager-only group lifecycle (`list`, `status`, `close`): inspect authorized groups, member/dependency/question state, and explicitly close settled groups |
| `aom_doctor` | Inspect service connectivity, role/model health, configuration and recovery state |
| `aom_list_roles` | List effective built-in/custom roles, models, skill defaults, permissions and native agents |
| `aom_list_models` | Discover live model IDs, tool support and supported variants |
| `aom_find_skills` | Search project, global, bundled and native OpenCode skills |
| `aom_configure_role` | Persist authorized role/global changes (including `batchDefaultTimeoutMs`, `waitDefaultTimeoutMs`, `maxVerificationRepairTurns` and `diffMaxChars`) to user/workspace configuration |
| `aom_feedback` | Compile a project-agnostic, sanitized AOM issue draft from recent run logs (`action: "draft"`) and optionally submit a GitHub issue only after explicit user approval (`action: "submit"`, `confirmSubmit: true`, matching `draftHash`) |

### Choosing the execution shape

Responsiveness follows a two-layer model:

- **Antigravity native backgrounding:** `mcp_config.json` sets `background: "always"` on `aom_delegate_task`, `aom_delegate_batch` and `aom_wait_tasks`, so long runs do not freeze the chat turn; completion (including `needs_input`) wakes the coordinator reactively, with no manual polling loop and with MCP cancellation propagated to the background call.
- **Parallel ad-hoc work:** While workers run in the background, answer user questions immediately without cancelling or disturbing active work, and run extra independent requests concurrently — directly or via `aom_start_task` (immediate async launch, not host-backgrounded) with disjoint `writeScope` or `useWorktree: true`, leaving capacity headroom under `maxConcurrency`.

On **foreground-only MCP hosts** (no native tool backgrounding, e.g. Claude Code or Codex) there is no host background layer: launch multi-minute or uncertain-duration work with `aom_start_task`, yield via a non-blocking host timer when available, and otherwise use short `mode: "any"` `aom_wait_tasks` windows (`<= 60000` ms); a wait-window expiry never cancels a worker.

Use synchronous delegation for a needed immediate result, batch for a bounded independent set or static DAG, and asynchronous start/wait for longer work. Both batch `dependsOn` (local item IDs) and async `dependsOnTaskIds` (up to 10 already-issued same-workspace task IDs) release on `completed` with no explicit failed structured verification; waiting async successors hold no execution slots, file locks or worktrees until ready. Worker-to-worker coordination remains manager-mediated via `aom_collab_publish` / `aom_collab_read` and `aom_steer_task`. See the operational skill for handoffs, multi-model consultation and recovery.

### Timeouts and progress

| Execution method | Current behavior |
| :--- | :--- |
| Standalone task, `timeoutMs` omitted | Pure liveness/stall watchdog with separate queue guard: stays alive without extension warnings while progress continues within `stallThresholdMs` (default 120 s; 3x during `receiving_reasoning`, `streaming_output`, `compacting`, active tools, or active background jobs), aborts promptly if stalled, and enforces a 1800 s (30 min) safety cap. One wrap-up steer is sent 60 s before the cap, and bounded streaming finish grace adds 30 s steps (up to +120 s / 1920 s total) while `streaming_output` grows |
| Explicit task/resume `timeoutMs` | Fixed execution budget (1,000–1,800,000 ms) with separate queue/preparation guards; no speculative 60 s extensions, while real-scale tasks (`>= 90 s`) still receive a pre-deadline wrap-up cue and tasks (`>= 60 s`) receive bounded streaming finish grace in 30 s steps (up to +120 s) only while actively streaming growing output |
| Batch | Overall deadline, default 1800 s (configurable via `global.batchDefaultTimeoutMs`, 10–1800 s), including dependencies and queueing; items receive explicit remaining-budget limits |
| Wait | Observation window, default 180 s (configurable via `global.waitDefaultTimeoutMs`, 10–300 s) and maximum 300 s; wakes immediately on completion/`needs_input` and expiry never cancels the underlying worker |

Streaming finish grace is conditional on active, growing output, and the liveness watchdog stays active only while events arrive within `stallThresholdMs`. Use asynchronous tasks with omitted `timeoutMs` when liveness-driven execution up to the 30-minute safety cap is desired and no binding shorter deadline exists. All methods remain subject to host availability, configured concurrency and actual runtime limits.

The runtime observes reasoning and output character counts, tools, compaction, background jobs and event age. `stale` is a diagnostic indication of missing events, not proof that a model has failed. Inspect task status and logs before steering, cancelling or retrying. Preserve the assigned primary model; normal slowness or reasoning is not a reason to select another model.

### Results and continuation

`completed` is execution status, not acceptance. Structured findings and verification are convenience evidence; inspect the actual artifacts and relevant checks. Continue workers with `aom_steer_task` when supported and inspect partial effects and reconciliation before retrying interrupted work. Cancellation does not automatically roll back files.

---

## 🏗️ Architecture & Execution Lifecycle

```mermaid
flowchart LR
    AGY["Antigravity (Maestro)"] -->|MCP Stdio: 18 aom_* tools| SRV["Maestro Server (dist/server.mjs)"]
    AGY -->|SessionStart, PreInvocation, PreToolUse| HOOK["Lifecycle Hooks (dist/hook.mjs)"]
    SRV --> CFG["Config & Policy Layer\n(defaults -> user -> workspace)"]
    SRV --> DAG["Ready-Queue DAG & Admission\n(file locks, workspace/model/global caps)"]
    DAG --> RUN["TaskRunner Execution & Recovery\n(session turns, quota recovery, diff audit)"]
    RUN -->|HTTP + SSE /api/*| OC["OpenCode v2 Server"]
    RUN -->|Reactive usage check| GO["OpenCode Go Usage API"]
    RUN -->|Redacted JSONL + index + batches| DISK["PLUGIN_DATA/runs & worktrees"]
```

1. **Resolve and admit:** load effective config, select role/effort/model, discover relevant skills, compile session permissions, validate work scope and acquire runtime capacity/ownership.
2. **Execute and observe:** create or resume the OpenCode session, send instructions and prompt, observe native events and record compact progress and task evidence. Queue and execution budgets are tracked separately.
3. **Recover:** classify supported retryable errors, keep configured model/fallback policy and prevent overlapping replacement sessions when prior termination is unconfirmed. Preserve partial work and reconcile interrupted sessions.
4. **Collect and integrate:** return bounded summaries, evidence, changed paths and any preserved worktree. Antigravity integrates and validates the actual outcome. It must not infer successful integration merely from isolated worker completion.

Admission semaphores are scoped per Maestro process. Shared-tree write-scope ownership is coordinated both in-process and across concurrent local Maestro processes via repository-root lease files with dead-process OpenCode session reconciliation; use `useWorktree: true` when parallel refactors should stay physically isolated.

### Go account recovery

With user-only `global.autoRotateGoAccounts` enabled, qualifying Go rate-limit/quota errors may trigger native credential recovery. The implementation queries usage where available, distinguishes generic `429` with healthy quota from depletion, and preserves the active account when generic `429` cannot be verified. Explicit quota signals can trigger recovery even without a successful usage query. Candidate credentials with healthy reported usage are ranked by earliest monthly reset, then earliest weekly reset, then lowest bottleneck (`max(rolling, weekly, monthly)`), followed by monthly, weekly and rolling percentage tie-breaks. The runtime can retry the same model up to three times through this recovery path. This is separate from the model-candidate limit. If no healthy candidate is found while one or more candidate usage probes were unavailable, recovery falls back (`model_fallback` with `unverifiedCandidates: true`) rather than claiming all accounts are exhausted; `all_exhausted` is reported only when depletion was verified for every candidate. Both `aom_doctor` and model resolution also automatically hydrate cold or partial OpenCode model catalogs (via `/api/provider` before `/api/model`) when configured providers such as `opencode-go` are missing, and `aom_doctor` flags when an active Go credential is already exhausted or resets later than another healthy credential.

---

## ⚙️ Configuration & Security Model

### Configuration layers and precedence

| Layer | Location | Scope |
| :--- | :--- | :--- |
| Built-in defaults | `src/config/defaults.ts`, `src/roles/definitions.ts`, config schema/resolve | Effective values for omitted settings |
| User configuration | `${PLUGIN_DATA}/config.json` (reported by discovery tools) | Persistent operator choices, user-only settings and authorized capabilities |
| Workspace configuration | `<workspace>/.agy-opencode.json` | Project overrides subject to effective user policy and runtime validation |
| Task arguments | Live MCP schema | Task-specific role, effort, optional model/agent, skills, scope, output and time budget |

Use standard JSON for runtime configuration. `strictModelPolicy` controls automatic catalog expansion; `allowAdHocModelOverride` separately controls explicit models outside the configured role pool. Workspace model expansion is governed by the user's policy. An explicit allowed model retains configured alternatives unless `strictExplicitModel: true`; that flag does not disable same-model quota recovery. Consult the live catalog for supported variants rather than guessing variant names.

CWD authorization uses workspace roots and effective `allowedExternalRoots`/`allowExternalCwd`. Config mutation is subject to actual runtime policy; widening protected settings through MCP depends on user-granted `allowAgentPolicyEscalation` and supported fields. These are operator choices, not reasons to hardcode additional restrictions in prompts.

### Ready-to-use configuration examples

- [`examples/config.example.jsonc`](examples/config.example.jsonc) — annotated reference for global settings, built-in roles and custom roles; strip comments before using as runtime JSON.
- [`examples/config.example.json`](examples/config.example.json) — copy-ready conservative fresh-install example with bundled default skills and subcommand-scoped shell patterns.
- [`examples/config.trusted-local.example.json`](examples/config.trusted-local.example.json) — copy-ready trusted personal workstation example allowing broader configuration management and external CWDs while retaining its shell baseline.

Choose the profile that fits the environment. Do not replace an existing user config simply to adopt an example; preserve the operator's intentional model, skill, permission and resource settings. Use `aom_list_roles` and `aom_doctor` to inspect the effective configuration.

### Environment variables

| Variable | Purpose |
| :--- | :--- |
| `OPENCODE_SERVER_URL` | Connect to a specified OpenCode server rather than auto-discover the local service |
| `OPENCODE_SERVER_USERNAME` | Basic Auth username for a custom/remote OpenCode server (default `opencode`) |
| `OPENCODE_PASSWORD` / `OPENCODE_SERVER_TOKEN` | Authentication for a custom/remote OpenCode server |
| `OPENCODE_BIN` | Explicit OpenCode executable path |
| `AGY_OPENCODE_DEBUG=1` | Debug diagnostics on stderr |

### Trust boundaries and non-guarantees

- **Host-enforced permissions:** Maestro compiles per-session OpenCode permission rules, including deny rules for protected paths, recursive worker tools and external directory access. Actual direct tool, shell and native-agent enforcement is performed by the connected OpenCode server. Read-only access profiles do not confer authorization for side-effecting external operations.
- **Shell allowlists are not sandboxes:** build/test scripts and child processes can have effects beyond direct edit scopes. Post-run audits detect relevant changes; they do not prevent all filesystem effects or roll them back.
- **Git worktrees are not sandboxes:** they provide separate working trees for coder/designer, not process, network or host isolation. Integrate intended changes before removing a dirty worktree. Force cleanup can permanently discard uncommitted changes.
- **Model allowlists are not billing caps:** provider quotas and charges remain external. An enabled Go recovery policy can switch the shared native credential state; disable `autoRotateGoAccounts` if the active account must remain fixed.
- **Best-effort redaction:** common sensitive tokens and headers are masked; arbitrary private formats and filenames are not guaranteed to be redacted. Use logs with appropriate care.

---

## 📊 Verification & Live Acceptance

![Recorded verification and live OpenCode v2.7.0 acceptance results](assets/verification-overview.svg)

The project's recorded acceptance checks span **OpenCode v2.5.1–v2.7.0**, **Antigravity CLI 1.6.6**, and **Node.js 26.15.1** (most recently recorded on **31 December 2026**). These are historical recorded results, not a guarantee for every model, future host version or local configuration.

- **Automated unit and regression suite:** 1,910/1,910 tests across 137 test files, covering role permissions (including `agent` deny floor, Node inline-eval deny floor, and safe pre-`-m` Python verification flags), fail-closed write-audit `.git`/secret floor enforcement before sibling/ephemeral-cache filtering with overlapping-sibling monorepo `dist/` diagnostics, write-role default `"build"` agent resume parity (`sessionReused: true`), rotation `#variant`/`resolvedEffort` persistence and config-drift fidelity, accurate `requestedSkills: []` vs. legacy skill tracking, bounded same-session verification and `outputContract` repair (`global.maxVerificationRepairTurns`, default `1`, with target-bound anti-gaming enforcement and nonce-fenced evidence), declarative `aom_wait_tasks` heartbeat default (`global.waitDefaultTimeoutMs`, default `180 s`), built-in `outputContractPreset` schemas (`review_findings`, `investigation_report`, `verification_summary`), async multi-task `aom_start_task` persisted batch manifests (`runs/batches/`) with generation-fenced settlement tracking, workspace override trust boundaries, deterministic primary-model fallback protection and active-thinking `aom_cancel_task` guards, bundled skills, terminal status, idle MCP instance presence, TDD RED→GREEN and Python/lint verification accuracy, streaming progress and unified `3×` reasoning/streaming/compacting/active-work liveness watchdogs, configurable `batchDefaultTimeoutMs` / `diffMaxChars`, zero-dependency `outputContract` JSON-Schema validation, Antigravity `mcp_config.json` per-tool `background: "always"` and validator contracts, `aom_task_status` filtering (`activeOnly`, `taskIds`, `limit`, `includeResult: false`) and live `TaskSnapshot` activity fields (`lastTool`, `touchedFiles`/`touchedCount`, `toolCounts`), `AbortSignal` cancellation propagation, Control Center Cockpit (`QuotaStrip`, Batch/DAG history, `ContractSummary`, truthful role/worktree Verification & Integration milestones with `hasWorktree` projection, `verification_failed` Attention elevation, honest `Injected (active in prompt)` vs `Native skill tool calls` telemetry, 24h Attention recency, paginated Tasks, structured Native/Worktree cards, symlink-safe disk readers, SSE initial `resync: true` / backpressure / `prevCursor` log pagination / auth / singleton locking), in-process and cross-process file ownership leases, worktree integration visibility, native multimodal and skill attachments, deterministic session/message idempotency IDs, revision- and fingerprint-aware structured handoff, verified session reuse and context-saturation rotation, protocol-first incomplete-turn recovery, whole-file reviewer diff packing, two-tier run retention, scoped verification evidence, DAG scheduling, optional collaboration groups and `aom_team` lifecycle management, async dependencies, restart reconciliation, model/config policy, 4 MiB SSE handling and bounded redaction, OpenCode `username` / `XDG_STATE_HOME` parity, Go account recovery and approval-gated `aom_feedback`.
- **v0.5.12 hooks, diff & verification coverage:** native `SessionStart`/`PreInvocation`/`PreToolUse` hooks, smarter reviewer diffs (`global.diffMaxChars` default `256,000`, build-output exclusion, source-first packing), quote-aware verification and anti-gaming fixes, and persisted `nextActions` (`tests/agy-hook.test.ts`, `tests/v0512-verification-and-next-actions.test.ts`).
- **v0.5.11 routing, hardening & session coverage:** Default-to-Maestro routing gate with explicit direct-vs-Maestro thresholds and an anti-inertia stop rule; OpenCode `v2.7.0` alignment (7 non-overridable control-plane denies, `webfetch` removed from `explorer` tool descriptions, 34-type filtered SSE with unfiltered fallback on HTTP `400`/`422`, `session.tool.durable` progress, and major-version health probing in the Control Center resolver); persistent hashed `0600` Control Center sessions with fail-closed loading and CSRF hydration after reload/restart (`tests/opencode-v270-hardening.test.ts`, `tests/opencode-v270-sse-and-resolver.test.ts`, `tests/control-center-persistent-session.test.ts`); and `SKILL.md` at `22,836` of `24,000` bytes.
- **v0.5.10 hardening & alignment coverage:** verification accuracy and anti-gaming (runner-scoped supersession, strictness/option-carrier modifiers, full-command `commandHash` identity for truncated `>300`-char commands with `truncatedFamily: "other"` preserving identical-command recovery while denying `|| true` / cross-target credit, chained failure pinning in repair turns, `commandHash`-aware resume evidence merge, long-command `passingFamilies` RED→GREEN support, and O(N) prose parsing that excludes HTTP status phrasing such as `500 errors` and repaired-count verbs such as `removed`/`eliminated`/`cleared`); write-audit and durability (sticky `auditIncomplete` and non-violating audit-timeout uncertainty across clean/failed resumes, persisted worktree `integrationState` refresh after `aom_integrate_worktree`, and compact `contract: { ok }` surviving hot→cold compaction); Control Center cold-catalog hydration (`/api/provider` before `/api/model`, 3 s warming TTL), explicit `dataOmitted: true` 32 KB contract message, `contract.ok === false` Attention elevation, copyable worktree/status command hints, `maxVerificationRepairTurns` in Runtime Policy and accurate catalog readiness/worktree tab visibility; and rule, skill (`SKILL.md` at `22,246` of `24,000` bytes) and MCP schema alignment.
- **v0.5.9 friction-removal & hardening coverage:** single-step `aom_integrate_worktree` (`dryRun`, temp-index 3-way merge, `worktreeBaselineTree` delta persistence/hydration, dedicated `integratingTasks` lock without hanging waiters/dependents, linked-worktree targeting, post-lock HEAD-drift/scope/floor re-checks, `allowPartial`, omitted gitignored-output preservation, automatic `worktree_removed` session rotation across integration and auto-cleanup, inherited boundary-violation re-audit with crash durability and explicit `allowedWriteGlobs: []` deny-all), single-call `aom_start_task` local `id`/`dependsOn` multi-wave DAGs with atomic preflight/rollback and critical-path `dependencyWaitTimeoutMs` separated from execution `timeoutMs`, automatic collaboration group outcome publishing with supersession/cancel-retirement/post-dispatch ID-tracked delivery/multi-line entry forgery prevention, and `investigation_report.answer` `16,000`-char ceiling + `32,768`-byte `MAX_DATA_BYTES` with `dataOmitted: true` reporting.
- **v0.5.8 hardening coverage:** raised bounded `outputContractPreset` string `maxLength` ceilings (`review_findings`, `investigation_report`, `verification_summary`) with schema-length guidance, workspace-scoped verification target identity (`-w`/`--workspace` for `npm`/`pnpm`/`yarn`/`bun` before `--`, named `typecheck:*`/`lint:*`/`build:*` scripts, boolean `-w`/`--workspaces` preservation), verification-repair out-of-scope `[NEEDS_INPUT]` prevention and accurate `needs_input` pause warnings, lock-safe per-item `updateBatchManifest`/`reconcileBatchManifestTask` across resume/steer/cancel with post-mutation redaction and dead-owner takeover, floor-prioritized capped `BOUNDARY VIOLATION` warnings (10 detailed + summary), and native `edit`/`write` + scoped parallel test guidance.
- **v0.5.7 hardening coverage:** segment-wise glob overlap matching for file ownership locks (`src/lock-glob-overlap.ts`), empty-value & `$VAR` env-prefix verification canonicalization plus anti-gaming no-op/ANSI-C guards across test/typecheck/lint/build, trailing `Step interrupted` clean-stop recovery, bounded 64 KB tail scanning for fenced JSON `outputContract` payloads and concise schema-skeleton guidance, multi-owner OpenCode daemon state registry and startup orphan sweep, batch `hardCapMs` preserving `stallThresholdMs` watchdogs, hardened shell deny floor (`*rg *--pre*`, `*git *--output*`, `*git * -o*`, process substitution `*<(*` / `*>(*`) and wildmatch `.agy-opencode.json` diff-exclude protection, and Control Center idle cache / strict argv-token cmdline / longest-root / IPv6 / export hardening.
- **Static and package validation:** passing results for `npm run typecheck`, `npm run validate`, reproducible 5-bundle build (`dist/server.mjs`, `dist/control-center.mjs`, `dist/hook.mjs`, `dist/control-center-ui.js`, `dist/control-center-ui.css`), examples parity, `npm audit` (0 vulnerabilities) and `agy plugin validate . --strict` (`skills 1 · agents 0 · rules 2 · hooks 3 · mcpServers 1`, 0 errors, 0 warnings).
- **Live host & OpenCode acceptance:** recorded checks on OpenCode v2.5.1 (discovery, multimodal `vision` PNG attachments, CWD/permission/write-scope boundaries, parallel/serialized coders, worktrees, async lifecycle), live `agy 1.5.32` + OpenCode v2.6.0 checks (per-tool `background: "always"` reactive completion wakeup, non-blocking parallel ad-hoc dispatch, inline `aom_task_status({ activeOnly: true })`, MCP cancellation propagation via `manage_task kill`), and live `agy 1.6.3` + OpenCode v2.6.7 checks confirming `aom_doctor({ controlCenter: "open" })`, live `/api/health`, `/api/snapshot`, `/api/tasks/:id/logs?tail=1`, SSE initial `resync: true` framing, session creation with `{ action: "agent", resource: "*", effect: "deny" }`, and compact `aom_task_status({ includeResult: false })` with live `lastTool`/`toolCounts`. Live OpenCode v2.7.0 (`0bca64a`) checks confirmed the 34-type filtered SSE request (`GET /api/event?types=...`, HTTP `200`), the 7-action deny floor on `POST /api/session`, and a built-`dist` persistent-session end-to-end run. For v0.5.12, the `PreInvocation` hook was observed injecting the live `[Default-to-Maestro]` reminder inside `agy 1.6.6`, and a `dist/hook.mjs` subprocess end-to-end run (`~25 ms`) passed across all 3 events.
- **Live Go account recovery:** recorded recovery from an exhausted monthly quota to another healthy configured credential, completing on the same primary model without exposing API keys.

| Component | Acceptance baseline | Interface |
| :--- | :--- | :--- |
| OpenCode | v2.7.0 (v2.5.1+ verified) | Native `/api/*` HTTP and SSE, model/agent/skill/session discovery, native `files[]`/`skills[]` attachments, credential activation |
| Antigravity CLI | `agy` (1.6.6 verified) | Plugin validation and installation, MCP Stdio, per-tool `background: "always"` |
| Runtime and toolchain | Node.js >=22 | 5 reproducible ESM/UI bundles, TypeScript, Vitest |

Re-run the relevant checks below when changing the implementation or validating a new environment. Multimodal attachment support depends on the actual host version and target model's declared input modalities.

---

## ✅ Validation & Testing

From a development checkout, run the checks relevant to your change. For a release or a change to worker instructions/runtime source, rebuild the distributable and validate installation as applicable:

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run validate
agy plugin validate . --strict
```

A successful build, passing regression tests and a real OpenCode/Antigravity session establish different kinds of evidence. Verify real host/model behavior when the change or claim depends on it.

---

## 📄 License

[MIT](LICENSE)
