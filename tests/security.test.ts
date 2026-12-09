import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseModelString,
  redactText,
  redactValue,
  isPathInsideDir,
  resolveSafeCwd,
  validateContextFiles,
  fenceUntrustedContent,
  writeFileAtomicPrivate,
} from "../src/security.js";

describe("security primitives", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-sec-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses valid provider/model#variant and rejects CLI flag injection", () => {
    expect(parseModelString("opencode-go/hy4-flash")).toEqual({
      providerID: "opencode-go",
      modelID: "hy4-flash",
    });
    expect(parseModelString("openai/daybreak-blue#high")).toEqual({
      providerID: "openai",
      modelID: "daybreak-blue",
      variant: "high",
    });
    expect(() => parseModelString("--attach=http://evil")).toThrow();
    expect(() => parseModelString("no-slash-model")).toThrow();
    expect(() => parseModelString("provider/model#")).toThrow();
  });

  it("redacts API keys, bearer/basic tokens, and secret object keys without mangling normal English prose", () => {
    const text =
      "Authorization: Bearer secret_tok_123 Authorization: Basic dXNlcjpwYXNz Basic YWRtaW46cGFzcw== sk-ant-api03-abcdef123456 ghp_1234567890abcdef";
    const cleaned = redactText(text);
    expect(cleaned).not.toContain("secret_tok_123");
    expect(cleaned).not.toContain("dXNlcjpwYXNz");
    expect(cleaned).not.toContain("YWRtaW46cGFzcw==");
    expect(cleaned).not.toContain("sk-ant-api03");
    expect(cleaned).not.toContain("ghp_1234567890abcdef");

    const prose = 'Use "quick" for basic searches, Basic authentication overview, and bearer authentication flow.';
    expect(redactText(prose)).toBe(prose);

    const obj = redactValue({ apiKey: "top-secret", nested: { password: "pw", ok: "keep" } });
    expect(obj.apiKey).toBe("[REDACTED]");
    expect(obj.nested.password).toBe("[REDACTED]");
    expect(obj.nested.ok).toBe("keep");
  });

  it("blocks sibling prefix bypass and symlink escapes in isPathInsideDir and validateContextFiles", () => {
    const repo = path.join(tmpDir, "repo");
    const sibling = path.join(tmpDir, "repo-evil");
    fs.mkdirSync(repo);
    fs.mkdirSync(sibling);
    const outsideFile = path.join(sibling, "secret.ts");
    fs.writeFileSync(outsideFile, "secret");
    fs.symlinkSync(outsideFile, path.join(repo, "escape.md"));
    fs.writeFileSync(path.join(repo, "ok.md"), "hello");

    expect(isPathInsideDir(sibling, repo)).toBe(false);
    expect(isPathInsideDir(path.join(repo, "escape.md"), repo)).toBe(false);
    expect(isPathInsideDir(path.join(repo, "ok.md"), repo)).toBe(true);

    expect(validateContextFiles(repo, ["ok.md"])).toEqual(["ok.md"]);
    expect(() => validateContextFiles(repo, ["../repo-evil/secret.ts"])).toThrow();
    expect(() => validateContextFiles(repo, ["escape.md"])).toThrow();
  });

  it("resolves default cwd via explicit -> mcpRoots -> safe fallback and rejects pluginRoot or /", () => {
    const pluginDir = path.join(tmpDir, "plugin");
    const workDir = path.join(tmpDir, "work");
    fs.mkdirSync(pluginDir);
    fs.mkdirSync(workDir);

    expect(resolveSafeCwd({ explicitCwd: workDir, pluginRoot: pluginDir })).toBe(fs.realpathSync(workDir));
    expect(resolveSafeCwd({ mcpRoots: [pathToFileURL(workDir).href], pluginRoot: pluginDir })).toBe(fs.realpathSync(workDir));
    expect(() => resolveSafeCwd({ fallbackCwd: pluginDir, pluginRoot: pluginDir })).toThrow(/cwd/i);
    expect(() => resolveSafeCwd({ fallbackCwd: "/", pluginRoot: pluginDir })).toThrow(/cwd/i);
  });

  it("wraps untrusted content with a random hex nonce fence and writes private files atomically", () => {
    const { fenced, nonce } = fenceUntrustedContent("GIT DIFF", "diff --git a/x b/x");
    expect(nonce).toMatch(/^[0-9a-f]{16,}$/);
    expect(fenced).toContain(`BEGIN UNTRUSTED GIT DIFF ${nonce}`);
    expect(fenced).toContain(`END UNTRUSTED GIT DIFF ${nonce}`);

    const target = path.join(tmpDir, "priv", "secret.json");
    writeFileAtomicPrivate(target, '{"ok":true}');
    expect(fs.readFileSync(target, "utf8")).toBe('{"ok":true}');
    if (process.platform !== "win32") {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
    }
  });
});
