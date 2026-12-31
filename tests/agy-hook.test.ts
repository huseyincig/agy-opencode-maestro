import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { handleHookEvent, runHook, type HookPayload } from "../src/hook/main.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let tmp: string;
let workspace: string;
let artifacts: string;
let dataDir: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aom-hook-")));
  workspace = path.join(tmp, "ws");
  artifacts = path.join(tmp, "artifacts");
  dataDir = path.join(tmp, "data");
  fs.mkdirSync(workspace);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function payload(extra: HookPayload): HookPayload {
  return { conversationId: "c1", cwd: workspace, artifactDirectoryPath: artifacts, ...extra };
}

function tool(name: string, args: Record<string, unknown> = {}, extra: HookPayload = {}) {
  return handleHookEvent(payload({ hookEventName: "PreToolUse", toolCall: { name, args }, ...extra }), {
    PLUGIN_DATA: dataDir,
  });
}

function write(file: string, extra: HookPayload = {}) {
  return tool("write_to_file", { TargetFile: file }, extra);
}

function newTurn(extra: HookPayload = {}) {
  return handleHookEvent(payload({ hookEventName: "PreInvocation", invocationNum: 0, ...extra }), {});
}

function writeIndex(...records: Array<Record<string, unknown>>) {
  fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "runs", "index.json"), JSON.stringify(records));
}

const running = (extra: Record<string, unknown> = {}) => ({
  taskId: "task-1", status: "running", role: "coder", baseRole: "coder", cwd: workspace, ...extra,
});

const statePath = () => path.join(artifacts, "scratch", ".aom-hook-state.json");
const decision = (out: ReturnType<typeof handleHookEvent>) => (out as { decision?: string }).decision;
const reason = (out: ReturnType<typeof handleHookEvent>) => (out as { reason?: string }).reason ?? "";
const message = (out: ReturnType<typeof handleHookEvent>) =>
  (out as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> }).injectSteps[0].systemMessage.systemMessage;

describe("SessionStart and PreInvocation", () => {
  it("injects the specialist roster at session start with only protocol keys", () => {
    const out = handleHookEvent(payload({ hookEventName: "SessionStart" }), {});
    expect(out).toEqual({ injectSteps: [{ systemMessage: { systemMessage: expect.any(String) } }] });
    for (const role of ["explorer", "coder", "designer", "writer", "architect", "sentinel", "vision"]) {
      expect(message(out)).toContain(role);
    }
  });

  it.each([0, undefined])("reminds on a fresh turn (invocationNum=%s)", (invocationNum) => {
    const out = newTurn({ invocationNum });
    expect(Object.keys(out)).toEqual(["injectSteps"]);
    expect(message(out)).toContain("aom_start_task");
    expect(message(out)).toContain("useWorktree: true");
  });

  it("stays silent and keeps turn state on follow-up rounds", () => {
    write("a.ts");
    expect(newTurn({ invocationNum: 2 })).toEqual({});
    expect(decision(write("b.ts"))).toBe("deny");
  });

  it("returns {} for unknown events", () => {
    expect(handleHookEvent(payload({ hookEventName: "Stop" }), {})).toEqual({});
  });
});

describe("delegation tools", () => {
  it.each(["self", "research", "Research", "my-engineer", undefined])("denies subagent %s", (TypeName) => {
    const out = tool("invoke_subagent", { TypeName });
    expect(decision(out)).toBe("deny");
    expect(reason(out)).toContain("aom_start_task");
  });

  it("allows image-generator, including batches made only of it", () => {
    expect(tool("invoke_subagent", { TypeName: "Image-Generator" })).toEqual({ decision: "allow" });
    expect(tool("invoke_subagent", { Subagents: [{ TypeName: "image-generator" }] })).toEqual({ decision: "allow" });
    expect(decision(tool("invoke_subagent", { Subagents: [{ TypeName: "image-generator" }, { TypeName: "self" }] }))).toBe("deny");
  });

  it("denies run_workflow and ignores unrelated tools", () => {
    expect(reason(tool("run_workflow"))).toContain("dependsOn");
    expect(tool("view_file", { path: "a.ts" })).toEqual({ decision: "allow" });
  });

  it.each([
    "AOM kullanma", "maestro  kullanma", "do it without Maestro", "skip aom please",
    "direct edit only", "kendin düzenle", "KENDIN DÜZENLE", "kendin duzenle", "kendin yap",
  ])("honors opt-out %s", (lastUserInput) => {
    expect(tool("run_workflow", {}, { lastUserInput })).toEqual({ decision: "allow" });
  });

  it.each(["KENDİN yap", "KENDİN DÜZENLE", "kendın yap"])("honors Turkish dotted/dotless i opt-out %s", (lastUserInput) => {
    expect(tool("run_workflow", {}, { lastUserInput })).toEqual({ decision: "allow" });
  });

  it("does not treat a longer word as an opt-out", () => {
    expect(decision(tool("run_workflow", {}, { lastUserInput: "kendin yapma, delege et" }))).toBe("deny");
  });
});

describe("direct-absorption guard", () => {
  it("allows one file repeatedly, denies a second, and resets per turn", () => {
    expect(write("a.ts")).toEqual({ decision: "allow" });
    expect(write(path.join(workspace, "a.ts"))).toEqual({ decision: "allow" });
    const out = write("b.ts");
    expect(decision(out)).toBe("deny");
    expect(reason(out)).toContain(path.join(workspace, "a.ts"));
    expect(reason(out)).toContain(path.join(workspace, "b.ts"));
    newTurn();
    expect(write("b.ts")).toEqual({ decision: "allow" });
  });

  it.each([
    ["edit_file", "path"], ["write_file", "Path"], ["replace_file_content", "TargetFile"],
    ["multi_replace_file_content", "TargetFile"], ["write_to_file", "TargetFile"],
  ])("guards %s via args.%s", (name, key) => {
    tool(name, { [key]: "a.ts" });
    expect(decision(tool(name, { [key]: "b.ts" }))).toBe("deny");
  });

  it("does not count exempt or missing targets", () => {
    write("a.ts");
    const exempt = [
      path.join(artifacts, "plan.md"), path.join(os.homedir(), ".gemini", "x.md"), ".temp/x", "MEMORY.md",
    ];
    for (const file of exempt) expect(write(file)).toEqual({ decision: "allow" });
    expect(tool("write_to_file", {})).toEqual({ decision: "allow" });
  });

  it.each(["src/brain/x.ts", "scratch/x.ts", ".gemini/x.md", "docs/MEMORY.md", "src/.temp/x"])(
    "does not exempt %s by name alone",
    (file) => {
      write("a.ts");
      expect(decision(write(file))).toBe("deny");
    },
  );

  it("checks every path argument, so a decoy cannot bypass the gate", () => {
    write("a.ts");
    const out = tool("write_to_file", { Path: "MEMORY.md", TargetFile: "src/app.ts" });
    expect(decision(out)).toBe("deny");
    expect(reason(out)).toContain(path.join(workspace, "src", "app.ts"));
    newTurn();
    expect(decision(tool("write_to_file", { Path: "a.ts", path: "b.ts" }))).toBe("deny");
  });

  it.each([
    "do not skip maestro", "Don't skip AOM.", "don’t ever skip aom", "not without aom",
    "why does it edit without maestro?", "why does this happen without maestro",
  ])("does not treat %j as an opt-out", (lastUserInput) => {
    expect(decision(tool("run_workflow", {}, { lastUserInput }))).toBe("deny");
  });

  it("honors an explicit opt-out next to a question", () => {
    const lastUserInput = "Why is this slow? Skip maestro.";
    expect(tool("run_workflow", {}, { lastUserInput })).toEqual({ decision: "allow" });
  });

  it("uses a private per-user temp directory without artifact or data dirs, ignoring symlinked state", () => {
    vi.stubEnv("TMPDIR", tmp);
    const dir = path.join(tmp, `aom-hook-${process.getuid?.() ?? "user"}`);
    const extra = { artifactDirectoryPath: undefined };
    expect(write("a.ts", extra)).toEqual({ decision: "allow" });
    expect(decision(write("b.ts", extra))).toBe("deny");
    const victim = path.join(tmp, "victim");
    const content = JSON.stringify({ conversations: [{ id: "c1", directWrittenFiles: ["x"] }] });
    fs.writeFileSync(victim, content);
    fs.rmSync(path.join(dir, "state.json"));
    fs.symlinkSync(victim, path.join(dir, "state.json"));
    expect(write("b.ts", extra)).toEqual({ decision: "allow" });
    expect(fs.readFileSync(victim, "utf8")).toBe(content);
    expect(fs.lstatSync(path.join(dir, "state.json")).isFile()).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("isolates conversations and evicts the least recently used beyond 32", () => {
    for (let i = 0; i < 33; i++) expect(decision(write(`f${i}.ts`, { conversationId: `c${i}` }))).toBe("allow");
    const ids = JSON.parse(fs.readFileSync(statePath(), "utf8")).conversations.map((c: { id: string }) => c.id);
    expect(ids).toHaveLength(32);
    expect(ids).not.toContain("c0");
    expect(ids.at(-1)).toBe("c32");
  });

  it("recovers from a corrupt state file", () => {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), "{nope");
    expect(write("a.ts")).toEqual({ decision: "allow" });
    expect(decision(write("b.ts"))).toBe("deny");
  });

  it("fails open when state cannot be written", () => {
    fs.writeFileSync(artifacts, "not a directory");
    expect(write("a.ts")).toEqual({});
    expect(newTurn()).toEqual({});
  });
});

describe("shared-tree writer safety", () => {
  it.each(["coder", "designer", "writer"])("denies even the first edit while a %s runs", (role) => {
    writeIndex(running({ role, baseRole: role }));
    const out = write("a.ts");
    expect(decision(out)).toBe("deny");
    expect(reason(out)).toContain(`(task-1, ${role})`);
  });

  it("matches custom roles by their base role", () => {
    writeIndex(running({ role: "backend-dev", ownerPid: process.pid }));
    expect(decision(write("a.ts"))).toBe("deny");
  });

  it.each([
    ["finished", { status: "completed" }],
    ["read-only", { role: "explorer", baseRole: "explorer" }],
    ["worktree", { worktreePath: "/elsewhere" }],
    ["other workspace", { cwd: "/elsewhere" }],
    ["dead owner", { ownerPid: 2 ** 30 }],
  ])("ignores %s tasks", (_label, extra) => {
    writeIndex(running(extra));
    expect(write("a.ts")).toEqual({ decision: "allow" });
  });

  it.each(["a.ts", ".temp/x", "MEMORY.md"])("is not bypassed by opt-out or exemptions for %s", (file) => {
    writeIndex(running());
    expect(reason(write(file, { lastUserInput: "skip maestro" }))).toContain("[Maestro Safety]");
    expect(reason(write(file))).toContain("[Maestro Safety]");
  });

  it("checks a decoyed second path argument", () => {
    writeIndex(running());
    const args = { Path: path.join(artifacts, "plan.md"), TargetFile: "src/app.ts" };
    expect(reason(tool("write_to_file", args))).toContain("[Maestro Safety]");
  });

  it("protects sibling packages through lockRoot", () => {
    writeIndex(running({ cwd: path.join(workspace, "packages", "a"), lockRoot: workspace }));
    expect(decision(write("packages/b/x.ts"))).toBe("deny");
  });

  it("ignores host files under a broad writer root, but not a writer working inside them", () => {
    writeIndex(running({ cwd: tmp }));
    expect(write(path.join(artifacts, "plan.md"))).toEqual({ decision: "allow" });
    writeIndex(running({ cwd: artifacts }));
    expect(decision(write(path.join(artifacts, "plan.md")))).toBe("deny");
  });

  it.each(["AOM_DATA_DIR", "default"])("finds the index via %s without PLUGIN_DATA", (source) => {
    vi.stubEnv("HOME", tmp);
    if (source === "default") {
      dataDir = path.join(tmp, ".gemini", "antigravity-cli", "plugin_data", "agy-opencode-maestro");
    }
    writeIndex(running());
    const env = source === "default" ? {} : { AOM_DATA_DIR: dataDir };
    const call = { name: "write_to_file", args: { TargetFile: "a.ts" } };
    expect(decision(handleHookEvent(payload({ hookEventName: "PreToolUse", toolCall: call }), env))).toBe("deny");
  });

  it("still detects a writer in an index between 2 and 8 MiB", () => {
    writeIndex(running({ summaryExcerpt: "x".repeat(3 * 1024 * 1024) }));
    expect(decision(write("a.ts"))).toBe("deny");
  });

  it("skips corrupt or oversized indexes", () => {
    writeIndex(running({ summaryExcerpt: "x".repeat(8 * 1024 * 1024) }));
    expect(write("a.ts")).toEqual({ decision: "allow" });
    fs.writeFileSync(path.join(dataDir, "runs", "index.json"), "{nope");
    expect(write("a.ts")).toEqual({ decision: "allow" });
  });
});

describe("packaging", () => {
  let outDir: string;
  let bundle: string;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-hook-bundle-"));
    bundle = path.join(outDir, "hook.mjs");
    await build({
      entryPoints: [path.join(root, "src", "hook", "main.ts")],
      outfile: bundle, bundle: true, platform: "node", target: "node22", format: "esm", minify: true,
    });
  });

  afterAll(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const cli = (input: string) => spawnSync(process.execPath, [bundle], { input, encoding: "utf8", timeout: 5000 });

  it("answers over stdin/stdout from a bundle under 10 KiB", () => {
    expect(fs.statSync(bundle).size).toBeLessThan(10 * 1024);
    const res = cli(JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_workflow" } }));
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).decision).toBe("deny");
  });

  it.each(["", "not json", "null"])("fails open on stdin %j", (input) => {
    const res = cli(input);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("{}");
    expect(runHook(input, {})).toBe("{}");
  });

  it("registers the three events in hooks.json", () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks.json"), "utf8"));
    const events = Object.assign({}, ...Object.values(hooks)) as Record<string, unknown[]>;
    expect(Object.keys(events).sort()).toEqual(["PreInvocation", "PreToolUse", "SessionStart"]);
    const command = { type: "command", command: "node ./dist/hook.mjs", timeout: 5 };
    expect(events.SessionStart).toEqual([command]);
    expect(events.PreInvocation).toEqual([command]);
    expect(events.PreToolUse).toEqual([{ matcher: expect.stringContaining("run_workflow"), hooks: [command] }]);
  });
});
