import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  applyRoleConfigPatch,
  DEFAULT_WAIT_DEFAULT_TIMEOUT_MS,
  loadEffectiveConfig,
  resolveEffectiveConfigFromFiles,
} from "../src/config.js";
import { createConfigAndDoctorReader } from "../src/control-center/readers/config.js";
import { buildSystemViewModel } from "../src/control-center/ui/viewmodel/system.js";
import { waitTasks } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { TaskResult } from "../src/types.js";
import { createMaestroServer } from "../src/server.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeWaitState(dataDir: string | undefined, taskId: string): RunnerState {
  const now = Date.now();
  const managed = {
    taskId,
    role: "explorer",
    baseRole: "explorer",
    cwd: dataDir ?? "/tmp",
    modelUsed: "mock/m1",
    stallThresholdMs: 60_000,
    status: "running",
    phase: "running",
    startedAt: now,
    lastEventAt: now,
    toolCount: 0,
    recentBreadcrumbs: [],
    confirmedTouchedPaths: new Set<string>(),
    abortController: new AbortController(),
    promise: new Promise<TaskResult>(() => undefined),
  } as unknown as ManagedTask;
  return {
    tasks: new Map([[taskId, managed]]),
    resumingTasks: new Set<string>(),
    ...(dataDir !== undefined ? { dataDir } : {}),
  } as unknown as RunnerState;
}

describe("global.waitDefaultTimeoutMs declarative config", () => {
  it("defaults to 180000 and handles user/workspace overrides, invalid fallback, and clamping", () => {
    expect(DEFAULT_WAIT_DEFAULT_TIMEOUT_MS).toBe(180_000);
    const dataDir = makeTmp("aom-wait-cfg-data-");
    const wsDir = makeTmp("aom-wait-cfg-ws-");
    const userConfigPath = path.join(dataDir, "config.json");
    const wsConfigPath = path.join(wsDir, ".agy-opencode.json");

    const fresh = loadEffectiveConfig({ dataDir, cwd: wsDir });
    expect(fresh.waitDefaultTimeoutMs).toBe(180_000);

    fs.writeFileSync(userConfigPath, JSON.stringify({ global: { waitDefaultTimeoutMs: 240_000 } }));
    expect(loadEffectiveConfig({ dataDir, cwd: wsDir }).waitDefaultTimeoutMs).toBe(240_000);

    fs.writeFileSync(wsConfigPath, JSON.stringify({ global: { waitDefaultTimeoutMs: 120_000 } }));
    expect(loadEffectiveConfig({ dataDir, cwd: wsDir }).waitDefaultTimeoutMs).toBe(120_000);

    fs.writeFileSync(userConfigPath, JSON.stringify({ global: { waitDefaultTimeoutMs: 5_000 } }));
    fs.rmSync(wsConfigPath);
    const invalid = loadEffectiveConfig({ dataDir, cwd: wsDir });
    expect(invalid.waitDefaultTimeoutMs).toBe(180_000);
    expect(invalid.warnings.some((w) => w.includes("Invalid config file"))).toBe(true);

    expect(resolveEffectiveConfigFromFiles({ global: { waitDefaultTimeoutMs: 1 } }).waitDefaultTimeoutMs).toBe(10_000);
    expect(resolveEffectiveConfigFromFiles({ global: { waitDefaultTimeoutMs: 999_999 } }).waitDefaultTimeoutMs).toBe(300_000);
  });

  it("patches with clamping via aom_configure_role and exposes the value in aom_doctor", async () => {
    const dataDir = makeTmp("aom-wait-patch-data-");
    const applied = applyRoleConfigPatch({
      dataDir, scope: "user", mode: "replace", patch: { waitDefaultTimeoutMs: 240_000 },
    });
    expect(applied.effective.waitDefaultTimeoutMs).toBe(240_000);

    const low = applyRoleConfigPatch({
      dataDir, scope: "user", mode: "replace", patch: { waitDefaultTimeoutMs: 1_000 },
    });
    expect(low.effective.waitDefaultTimeoutMs).toBe(10_000);

    const high = applyRoleConfigPatch({
      dataDir, scope: "user", mode: "replace", patch: { waitDefaultTimeoutMs: 900_000 },
    });
    expect(high.effective.waitDefaultTimeoutMs).toBe(300_000);

    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: "http://127.0.0.1:1", headers: {}, source: "env" as const }),
      probeHealth: async () => ({ binary: null, version: "2.4.6", v2Compatible: true, endpoint: null }),
      shutdown: async () => undefined,
    };
    const maestro = createMaestroServer({ dataDir, daemon: fakeDaemon as never });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "wait-default-test", version: "1.0.0" });
    await Promise.all([maestro.server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", mode: "replace", waitDefaultTimeoutMs: 210_000 },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      expect(body.effective.waitDefaultTimeoutMs).toBe(210_000);

      const docRes = await client.callTool({ name: "aom_doctor", arguments: {} });
      expect(docRes.isError).toBeFalsy();
      const doc = JSON.parse((docRes.content as Array<{ text: string }>)[0].text);
      expect(doc.waitDefaultTimeoutMs).toBe(210_000);
    } finally {
      await client.close();
      await maestro.shutdown();
    }
  });

  it("uses configured waitDefaultTimeoutMs when timeoutMs is omitted, falls back to 180000, and honors explicit override", async () => {
    vi.useFakeTimers();
    try {
      const dataDir = makeTmp("aom-wait-runtime-data-");
      fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { waitDefaultTimeoutMs: 10_000 } }));

      let settled = false;
      const configured = waitTasks(makeWaitState(dataDir, "tsk_cfg"), ["tsk_cfg"], { mode: "any" });
      void configured.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const configuredResult = await configured;
      expect(settled).toBe(true);
      expect(configuredResult.running.map((t) => t.taskId)).toEqual(["tsk_cfg"]);

      settled = false;
      const explicit = waitTasks(makeWaitState(dataDir, "tsk_exp"), ["tsk_exp"], { mode: "any", timeoutMs: 1_000 });
      void explicit.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await explicit;
      expect(settled).toBe(true);

      settled = false;
      const fallback = waitTasks(makeWaitState(undefined, "tsk_def"), ["tsk_def"], { mode: "any" });
      void fallback.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(179_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await fallback;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("projects waitDefaultTimeoutMs into Control Center config snapshots and System runtime policy", () => {
    const dataDir = makeTmp("aom-wait-cc-data-");
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { waitDefaultTimeoutMs: 180_000 } }));
    const reader = createConfigAndDoctorReader({ dataDir });
    const snap = reader.getSafeConfigSnapshot();
    expect(snap.globalSettings.waitDefaultTimeoutMs).toBe(180_000);

    const vm = buildSystemViewModel(null, null, snap, null);
    expect(vm.runtimePolicy.waitDefaultTimeoutMs).toBe(180_000);
    expect(vm.runtimePolicy.waitDefaultTimeoutLabel).toBe("3m 00s");

    const missing = buildSystemViewModel(null, null, null, null);
    expect(missing.runtimePolicy.waitDefaultTimeoutMs).toBeNull();
    expect(missing.runtimePolicy.waitDefaultTimeoutLabel).toBe("Not reported");

    const screen = fs.readFileSync(
      path.join(import.meta.dirname, "..", "src", "control-center", "ui", "screens", "System.tsx"),
      "utf8",
    );
    expect(screen).toContain("Wait heartbeat default:");
  });

  it("documents configurable global.waitDefaultTimeoutMs in aom_wait_tasks descriptions", () => {
    const taskTools = fs.readFileSync(
      path.join(import.meta.dirname, "..", "src", "mcp", "task-tools.ts"),
      "utf8",
    );
    expect(taskTools).toContain("global.waitDefaultTimeoutMs");
    expect(taskTools).not.toContain("default 60000");
  });
});
