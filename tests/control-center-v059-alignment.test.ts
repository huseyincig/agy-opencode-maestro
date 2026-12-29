import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { h } from "preact";
import { render } from "preact-render-to-string";
import { NativeSessionResolver } from "../src/control-center/native/resolve.js";
import { createConfigAndDoctorReader, DOCTOR_WARMING_TTL_MS } from "../src/control-center/readers/config.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { normalizeTaskDetail } from "../src/control-center/ui/detail.js";
import { buildReadOnlyCommandHints } from "../src/control-center/ui/viewmodel/tasks.js";
import { buildSystemViewModel } from "../src/control-center/ui/viewmodel/system.js";
import { buildRecoveryViewModel } from "../src/control-center/ui/viewmodel/recovery.js";
import { compactLedgerRecord } from "../src/run-log-compact.js";
import { isPersistedTaskRecord } from "../src/run-log-validation.js";
import { buildPersistedRecord } from "../src/runner/persisted-record.js";

const spec = (p: string): string => p;
let ContractSummary: any;
let SystemSummaryGrid: any;
let tabIsEmpty: any;
let RecoveryContent: any;

beforeAll(async () => {
  ContractSummary = (await import(spec("../src/control-center/ui/components/ContractSummary.js"))).ContractSummary;
  SystemSummaryGrid = (await import(spec("../src/control-center/ui/screens/System.js"))).SystemSummaryGrid;
  tabIsEmpty = (await import(spec("../src/control-center/ui/screens/TaskDetail.js"))).tabIsEmpty;
  RecoveryContent = (await import(spec("../src/control-center/ui/screens/Recovery.js"))).RecoveryContent;
});

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-align-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("Control Center v0.5.9 alignment fixes", () => {
  it("hydrates cold empty /api/model via /api/provider in NativeSessionResolver.listModels()", async () => {
    const home = makeTmpDir();
    const stateDir = path.join(home, ".local", "state", "opencode");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(stateDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:41234", pid: process.pid, version: "2.6.7" }),
      { mode: 0o600 },
    );
    const routes: string[] = [];
    let hydrated = false;
    const resolver = new NativeSessionResolver({
      dataDir: makeTmpDir(),
      homedir: home,
      platform: "linux",
      tier2Enabled: false,
      fetchFn: async (url) => {
        const route = new URL(url).pathname;
        routes.push(route);
        if (route === "/api/info") return { status: 200, text: async () => JSON.stringify({ version: "2.6.7" }) };
        if (route === "/api/provider") {
          hydrated = true;
          return { status: 200, text: async () => JSON.stringify({ data: [{ id: "opencode-go" }] }) };
        }
        if (route === "/api/model") {
          const data = hydrated ? [{ id: "muse-ember-1.1", modelID: "muse-ember-1.1", providerID: "opencode-go" }] : [];
          return { status: 200, text: async () => JSON.stringify({ data }) };
        }
        return { status: 404, text: async () => "{}" };
      },
    });
    const models = await resolver.listModels();
    expect(models).toHaveLength(1);
    expect(routes).toContain("/api/provider");
    expect(routes.filter((r) => r === "/api/model")).toHaveLength(2);
  });

  it("uses short DOCTOR_WARMING_TTL_MS when catalog is warming up instead of 30s cache", async () => {
    let now = 10_000;
    let calls = 0;
    const reader = createConfigAndDoctorReader({
      dataDir: makeTmpDir(),
      now: () => now,
      resolver: {
        probeHealth: async () => ({ version: "2.6.7", v2Compatible: true }),
        listModels: async () => {
          calls++;
          return calls === 1 ? [] : [{ id: "opencode-go/muse-ember-1.1", providerID: "opencode-go", modelID: "muse-ember-1.1" }];
        },
      },
    });
    const first = await reader.getDoctorSnapshot();
    expect(first.warmingUp).toBe(true);
    expect(first.modelCount).toBe(0);
    now += DOCTOR_WARMING_TTL_MS + 100;
    const second = await reader.getDoctorSnapshot();
    expect(second.warmingUp).toBe(false);
    expect(second.modelCount).toBe(1);
  });

  it("preserves contract.dataOmitted and renders a clear omission message instead of null", () => {
    const detail = normalizeTaskDetail({
      taskId: "tsk_omitted",
      role: "explorer",
      baseRole: "explorer",
      status: "completed",
      modelUsed: "opencode-go/muse-ember-1.1#high",
      startedAt: 1000,
      structured: { contract: { ok: true, dataOmitted: true } },
    });
    expect(detail.contract).toEqual({ ok: true, dataOmitted: true });
    const html = render(h(ContractSummary, { contract: detail.contract }));
    expect(html).toContain("Output contract passed");
    expect(html).toContain("32 KB retention cap");
    expect(html).not.toContain(">null<");
  });

  it("elevates completed tasks with contract.ok === false into snapshot Attention", () => {
    const now = Date.now();
    const snap = buildSnapshot({
      dataDir: "",
      nowMs: now,
      indexReader: [
        {
          taskId: "tsk_contract_fail",
          cwd: "/workspace/demo",
          role: "architect",
          baseRole: "architect",
          status: "completed",
          modelUsed: "opencode-go/muse-ember-1.1#max",
          startedAt: now - 5_000,
          finishedAt: now - 1_000,
          structured: { contract: { ok: false, errors: [{ path: "$.clean", message: "required" }] } },
        },
      ],
    });
    expect(snap.tasks[0]?.contractOk).toBe(false);
    expect(snap.attention.some((a) => a.taskId === "tsk_contract_fail" && a.kind === "verification_failed")).toBe(true);
    expect(snap.attention[0]?.message).toContain("Output contract validation failed");
  });

  it("surfaces aom_integrate_worktree dryRun hints in TaskDetail and Recovery for unintegrated worktrees", () => {
    const hints = buildReadOnlyCommandHints({
      taskId: "tsk_wt",
      status: "completed",
      integrationState: "isolated_changes_pending",
    });
    const mergeHint = hints.find((entry) => entry.tool === "aom_integrate_worktree");
    expect(mergeHint).toBeDefined();
    expect(mergeHint?.args).toEqual({ taskId: "tsk_wt", dryRun: true });
    const now = Date.now();
    const snap = buildSnapshot({
      dataDir: "",
      nowMs: now,
      indexReader: [
        {
          taskId: "tsk_wt",
          cwd: "/workspace/demo",
          role: "coder",
          baseRole: "coder",
          status: "completed",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          startedAt: now - 2_000,
          finishedAt: now - 1_000,
          worktreePath: "/tmp/wt",
          worktreeStatus: { integrationState: "isolated_changes_pending" },
        },
      ],
    });
    const vm = buildRecoveryViewModel(snap, {});
    const html = render(h(RecoveryContent, {
      vm,
      snapshot: snap,
      leasesLoading: false,
      leasesError: null,
      leasesPayload: null,
      copied: null,
      onSelectTask: () => undefined,
      onCopyHint: () => undefined,
    }));
    expect(html).toContain("aom_integrate_worktree");
    expect(html).toContain("dryRun");
  });

  function persistedRecord(taskId: string, result: Record<string, unknown>, worktreePath?: string) {
    const startedAt = Date.now() - 2_000;
    const managed = {
      taskId, role: "coder", baseRole: "coder", cwd: "/workspace/demo", modelUsed: "mock/m", status: "completed",
      startedAt, finishedAt: startedAt + 1_000, turnGeneration: 1, toolCount: 1, writeScopeRecorded: true,
      requestedSkills: [], ...(worktreePath ? { worktreePath } : {}),
    };
    return buildPersistedRecord(
      { instanceId: "inst", runLogs: { getLogPath: () => "/tmp/log" } } as never,
      managed as never,
      {
        taskId, role: "coder", baseRole: "coder", status: "completed", modelUsed: "mock/m", summary: "done",
        durationMs: 1_000, toolCount: 1, costUsd: 0, filesChanged: [], logPath: "/tmp/log", warnings: [],
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        ...result,
      } as never,
      "/workspace/demo",
    );
  }

  function renderRecovery(record: unknown): { vm: ReturnType<typeof buildRecoveryViewModel>; html: string } {
    const snap = buildSnapshot({ dataDir: "", nowMs: Date.now(), indexReader: [record] as never });
    const vm = buildRecoveryViewModel(snap, {});
    const noop = () => undefined;
    const html = render(h(RecoveryContent, {
      vm, snapshot: snap, leasesLoading: false, leasesError: null, leasesPayload: null,
      copied: null, onSelectTask: noop, onCopyHint: noop,
    }));
    return { vm, html };
  }

  it("persists worktree integrationState through to the Recovery audit", () => {
    const record = persistedRecord("tsk_state", { worktreeStatus: { dirty: true, integrationState: "unintegrated_commits" } }, "/tmp/wt");
    expect(record.integrationState).toBe("unintegrated_commits");
    expect(isPersistedTaskRecord(record)).toBe(true);
    const { vm, html } = renderRecovery(record);
    expect(vm.worktreeAudit[0]?.integrationState).toBe("unintegrated_commits");
    expect(vm.unintegratedCount).toBe(1);
    expect(html).toContain("aom_integrate_worktree");
    expect(html).not.toContain("aom_task_status");
  });

  it("keeps legacy worktree records without integrationState in the audit", () => {
    const record = persistedRecord("tsk_legacy", {}, "/tmp/wt");
    expect(record).not.toHaveProperty("integrationState");
    const { vm, html } = renderRecovery(record);
    expect(vm.worktreeAudit[0]).toMatchObject({ taskId: "tsk_legacy", integrationState: null, integrationStateLabel: "unknown" });
    expect(vm.unintegratedCount).toBe(0);
    expect(html).toContain("aom_task_status");
    expect(html).not.toContain("aom_integrate_worktree");
  });

  it("keeps a failed output contract in Attention after hot->cold compaction", () => {
    const record = persistedRecord("tsk_cold", { structured: { contract: { ok: false, errors: [] } } });
    expect(record.contract).toEqual({ ok: false });
    const { contract: _contract, ...legacy } = record;
    for (const hot of [record, legacy]) {
      const cold = compactLedgerRecord(compactLedgerRecord(hot));
      expect(cold).not.toHaveProperty("structured");
      expect(cold.contract).toEqual({ ok: false });
      expect(isPersistedTaskRecord(cold)).toBe(true);
      const snap = buildSnapshot({ dataDir: "", nowMs: Date.now(), indexReader: [cold] as never });
      expect(snap.tasks[0]?.contractOk).toBe(false);
      expect(snap.attention.some((a) => a.taskId === "tsk_cold" && a.message?.includes("Output contract"))).toBe(true);
    }
    expect(isPersistedTaskRecord({ ...record, contract: { ok: "no" } })).toBe(false);
    expect(isPersistedTaskRecord({ ...record, contract: null })).toBe(false);
  });

  it("displays maxVerificationRepairTurns in Runtime Policy, treats modelCount>0 as Ready, and respects hasWorktree in tabIsEmpty", () => {
    const vm = buildSystemViewModel(
      null,
      { ok: true, serviceHealthy: true, rolesReady: true, modelCount: 149, warmingUp: false },
      { global: { maxConcurrency: 5, stallThresholdMs: 120000, batchDefaultTimeoutMs: 1800000, waitDefaultTimeoutMs: 180000, maxVerificationRepairTurns: 2, diffMaxChars: 128000, maxRetainedRuns: 200 } },
      { resolvedTier: 1, readOnly: true },
    );
    expect(vm.runtimePolicy.maxVerificationRepairTurns).toBe(2);
    expect(vm.modelCatalog.readinessState).toBe("ready");
    const html = render(h(SystemSummaryGrid, { vm }));
    expect(html).toContain("Verification repair turns: 2");
    expect(html).toContain("Model catalog: Ready");
    expect(tabIsEmpty("worktree", { integrationState: null, hasWorktree: true } as never)).toBe(false);
    expect(tabIsEmpty("worktree", { integrationState: null, hasWorktree: false } as never)).toBe(true);
  });
});
