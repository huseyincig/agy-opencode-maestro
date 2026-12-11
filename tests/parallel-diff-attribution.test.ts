import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parallel coder diff attribution", () => {
  it("attributes repo-wide session diff cleanly across 3 parallel non-overlapping coders and ignores unchanged pre-existing dirty files", async () => {
    const dataDir = makeTmp("aom-par-diff-data-");
    const workDir = makeTmp("aom-par-diff-work-");
    initGitRepo(workDir);
    fs.writeFileSync(path.join(workDir, "src", "b.ts"), "export const b = 1;\n", "utf8");
    fs.writeFileSync(path.join(workDir, "src", "c.ts"), "export const c = 1;\n", "utf8");
    fs.writeFileSync(path.join(workDir, "README.md"), "# initial\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: workDir });
    execFileSync("git", ["commit", "-q", "-m", "add files"], { cwd: workDir });

    fs.writeFileSync(path.join(workDir, "README.md"), "# user dirty edit\n", "utf8");

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    let seq = 0;
    const fileBySession = new Map<string, string>();
    const writtenFiles = new Set<string>(["README.md"]);
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_par_${++seq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string, body: { text: string }) => {
        const target = body.text.includes("app.ts") ? "src/app.ts" : body.text.includes("b.ts") ? "src/b.ts" : "src/c.ts";
        fileBySession.set(sid, target);
        writtenFiles.add(target);
        fs.writeFileSync(path.join(workDir, target), `export const edited = "${sid}";\n`, "utf8");
      },
      waitSession: async () => {
        await new Promise((r) => setTimeout(r, 40));
      },
      getSessionContext: async (sid: string) => {
        const target = fileBySession.get(sid);
        if (!target) return [];
        return [
          {
            info: { role: "assistant" },
            parts: [
              { type: "tool", tool: "edit", input: { filePath: path.join(workDir, target) } },
              { type: "text", text: "done" },
            ],
          },
        ];
      },
      getSessionDiff: async () => Array.from(writtenFiles).map((p) => ({ path: p })),
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const store = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });

    const [rA, rB, rC] = await Promise.all([
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit app.ts" }),
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/b.ts"], prompt: "edit b.ts" }),
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/c.ts"], prompt: "edit c.ts" }),
    ]);

    expect(rA.status).toBe("completed");
    expect(rB.status).toBe("completed");
    expect(rC.status).toBe("completed");
    expect(rA.filesChanged).toEqual(["src/app.ts"]);
    expect(rB.filesChanged).toEqual(["src/b.ts"]);
    expect(rC.filesChanged).toEqual(["src/c.ts"]);
  });

  it("retains sibling write evidence while a peer is finalizing between activeTurnGeneration clear and finishedAt stamp", async () => {
    const dataDir = makeTmp("aom-par-fin-data-");
    const workDir = makeTmp("aom-par-fin-work-");
    initGitRepo(workDir);
    fs.writeFileSync(path.join(workDir, "src", "b.ts"), "export const b = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: workDir });
    execFileSync("git", ["commit", "-q", "-m", "add b"], { cwd: workDir });

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    let seq = 0;
    const fileBySession = new Map<string, string>();
    const writtenFiles = new Set<string>();
    let resolveArchiveEntered!: () => void;
    const archiveEntered = new Promise<void>((r) => { resolveArchiveEntered = r; });
    let releaseArchive!: () => void;
    const archiveGate = new Promise<void>((r) => { releaseArchive = r; });
    let resolveBothPrompted!: () => void;
    const bothPrompted = new Promise<void>((r) => { resolveBothPrompted = r; });

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_fin_${++seq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string, body: { text: string }) => {
        const target = body.text.includes("app.ts") ? "src/app.ts" : "src/b.ts";
        fileBySession.set(sid, target);
        if (fileBySession.size === 2) resolveBothPrompted();
        // Wait until BOTH siblings have captured their clean preDirtySnapshot before mutating disk!
        await bothPrompted;
        writtenFiles.add(target);
        fs.writeFileSync(path.join(workDir, target), `export const edited = "${sid}";\n`, "utf8");
      },
      waitSession: async (sid: string) => {
        await bothPrompted;
        // Let sibling A complete its turn first, then wait until A is inside async updateSession(archived: true)
        // (after activeTurnGeneration was cleared and before finishedAt is stamped) before sibling B audits.
        if (fileBySession.get(sid) === "src/b.ts") {
          await archiveEntered;
        }
      },
      getSessionContext: async (sid: string) => {
        const target = fileBySession.get(sid);
        if (!target) return [];
        return [
          {
            info: { role: "assistant" },
            parts: [
              { type: "tool", tool: "edit", input: { filePath: path.join(workDir, target) } },
              { type: "text", text: "done" },
            ],
          },
        ];
      },
      getSessionDiff: async () => Array.from(writtenFiles).map((p) => ({ path: p })),
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async (sid: string) => {
        if (fileBySession.get(sid) === "src/app.ts") {
          resolveArchiveEntered();
          await archiveGate;
        } else {
          releaseArchive();
        }
      },
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const store = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });

    const [rA, rB] = await Promise.all([
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit app.ts" }),
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/b.ts"], prompt: "edit b.ts" }),
    ]);

    expect(rA.status).toBe("completed");
    expect(rB.status).toBe("completed");
    expect(rA.filesChanged).toEqual(["src/app.ts"]);
    expect(rB.filesChanged).toEqual(["src/b.ts"]);
  });
});
