import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunLogStore, type PersistedTaskRecord } from "../src/run-log.js";
import { acquireIndexLock, releaseIndexLock } from "../src/run-log-lock.js";
import { autoSelectRelevantSkills } from "../src/router.js";
import { expandSkillQueryTerms } from "../src/skill-search.js";
import { discoverSkills, loadSkillsForInjection, type SkillRecord } from "../src/skills.js";
import { extractStructuredOutput, parseVerifierSummary } from "../src/structured.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-wave6-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const emptyTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function makeRecord(overrides: Partial<PersistedTaskRecord> & { taskId: string; logPath: string }): PersistedTaskRecord {
  const base: PersistedTaskRecord = {
    taskId: overrides.taskId,
    logPath: overrides.logPath,
    role: "coder",
    baseRole: "coder",
    cwd: tmpDir,
    modelUsed: "mock/m",
    status: "completed",
    startedAt: 1_000,
    updatedAt: 1_000,
    durationMs: 10,
    toolCount: 0,
    tokens: { ...emptyTokens },
    costUsd: 0,
    filesChanged: [],
    summaryExcerpt: "ok",
  };
  return Object.assign(base, overrides);
}

describe("wave6 persistence, bounded skill reading, routing & structured verification", () => {
  it("F10: shares Unicode normalization + Turkish synonym expansion with router auto-skill eligibility", () => {
    const terms = expandSkillQueryTerms("Veritabanı kalıcılık");
    expect(terms).toEqual(expect.arrayContaining(["veritabani", "kalicilik", "database", "sqlite", "sql", "durability"]));

    const catalog: SkillRecord[] = [
      {
        name: "sqlite-durability",
        description: "SQLite WAL transactions, migrations, and durability",
        source: "project",
        excerpt: "SQLite WAL",
      },
      {
        name: "unrelated-visual",
        description: "Screenshot contrast and layout inspection",
        source: "project",
        excerpt: "visuals",
      },
    ];
    const picked = autoSelectRelevantSkills("Veritabanı kalıcılık sorunlarını incele", catalog);
    expect(picked).toContain("sqlite-durability");
    expect(picked).not.toContain("unrelated-visual");
  });

  it("F15: persists, redacts and bounds recovered evidence fields in the run-log index", () => {
    const store = new RunLogStore(tmpDir);
    const longWarning = "w".repeat(600);
    store.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f15",
        logPath: store.getLogPath("tsk_f15"),
        fallbackUsed: true,
        truncated: true,
        skillsInjected: ["sqlite-durability", "x".repeat(300)],
        skillsRecommended: ["security-assessment"],
        skillsUsed: ["sqlite-durability"],
        warnings: ["Authorization: Bearer super_secret_token_999", longWarning],
        structured: {
          findings: [{ severity: "critical", message: "Authorization: Bearer super_secret_token_999" }],
        },
        verification: {
          ok: false,
          commands: ["curl -H 'Authorization: Bearer super_secret_token_999' https://example.test"],
          failedTests: ["auth.test.ts"],
          verifiedByToolEvents: false,
        },
      }),
    );

    const rec = store.getTaskRecord("tsk_f15");
    expect(rec).toBeDefined();
    expect(rec!.fallbackUsed).toBe(true);
    expect(rec!.truncated).toBe(true);
    expect(rec!.skillsInjected?.[0]).toBe("sqlite-durability");
    expect(rec!.skillsInjected?.[1].length).toBe(200);
    expect(rec!.skillsRecommended).toEqual(["security-assessment"]);
    expect(rec!.skillsUsed).toEqual(["sqlite-durability"]);
    expect(rec!.warnings?.[0]).not.toContain("super_secret_token_999");
    expect(rec!.warnings?.[1].length).toBe(500);
    expect(rec!.verification).toMatchObject({ ok: false, verifiedByToolEvents: false, failedTests: ["auth.test.ts"] });
    expect(JSON.stringify(rec)).not.toContain("super_secret_token_999");
  });

  it("F20: named failing tests override a numeric 0-failed summary while tool exit codes stay authoritative", () => {
    const summary = parseVerifierSummary("Tests 0 failed\nFAIL auth.test.ts\nTests 0 passed");
    expect(summary?.failed).toBe(0);
    expect(summary?.failingTests).toEqual(["auth.test.ts"]);
    expect(summary?.ok).toBe(false);

    const structured = extractStructuredOutput("coder", "Tests 0 failed\nFAIL auth.test.ts");
    expect(structured?.verification?.ok).toBe(false);

    const failedExit = extractStructuredOutput("coder", "Tests 0 failed\nFAIL auth.test.ts", [
      { command: "npm test", exitCode: 1, status: "completed" },
    ]);
    expect(failedExit?.verification?.ok).toBe(false);
    expect(failedExit?.verification?.verifiedByToolEvents).toBe(true);

    expect(parseVerifierSummary("Tests 3 passed")?.ok).toBe(true);
  });

  it("F22: prunes with a missing index but aborts on corrupt or malformed index bytes", () => {
    const store = new RunLogStore(path.join(tmpDir, "data-corrupt"), 10);
    for (const id of ["tsk_a", "tsk_b", "tsk_c"]) store.append(id, { ts: "2026-12-08T00:00:00Z", type: "start" });
    const runsDir = path.join(tmpDir, "data-corrupt", "runs");
    const listLogs = () => fs.readdirSync(runsDir).filter((f) => f.endsWith(".jsonl")).sort();
    const before = listLogs();
    const indexPath = store.getIndexPath();

    const corrupt = "{ not valid json !!!";
    fs.writeFileSync(indexPath, corrupt, "utf8");
    store.pruneOldRuns("tsk_a");
    expect(fs.readFileSync(indexPath, "utf8")).toBe(corrupt);
    expect(listLogs()).toEqual(before);

    const malformed = JSON.stringify([{ taskId: "tsk_a" }]);
    fs.writeFileSync(indexPath, malformed, "utf8");
    store.pruneOldRuns("tsk_a");
    expect(fs.readFileSync(indexPath, "utf8")).toBe(malformed);
    expect(listLogs()).toEqual(before);

    // A genuinely missing index must still allow normal unindexed retention.
    const missingStore = new RunLogStore(path.join(tmpDir, "data-missing"), 2);
    for (const id of ["tsk_1", "tsk_2", "tsk_3", "tsk_4"]) {
      missingStore.append(id, { ts: "2026-12-08T00:00:00Z", type: "start" });
    }
    expect(fs.existsSync(missingStore.getIndexPath())).toBe(false);
    missingStore.pruneOldRuns("tsk_4");
    const missingRunsDir = path.join(tmpDir, "data-missing", "runs");
    expect(fs.readdirSync(missingRunsDir).filter((f) => f.endsWith(".jsonl")).length).toBeLessThanOrEqual(2);
  });

  it("F31: owner-token lock reclaims dead owners and refuses to release a contended lock", () => {
    const lockPath = path.join(tmpDir, "runs", "index.json.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    const handle = acquireIndexLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseIndexLock(handle);
    expect(fs.existsSync(lockPath)).toBe(false);

    // Dead owner -> stale reclamation must let us acquire again.
    fs.writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 2_147_483_646, ts: Date.now() - 60_000 }));
    const reclaimed = acquireIndexLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseIndexLock(reclaimed);
    expect(fs.existsSync(lockPath)).toBe(false);

    // A contender replaced our lock file; releasing our stale handle must not delete it.
    const owned = acquireIndexLock(lockPath);
    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, JSON.stringify({ token: "contender", pid: process.pid, ts: Date.now() }));
    releaseIndexLock(owned);
    expect(fs.existsSync(lockPath)).toBe(true);
    fs.unlinkSync(lockPath);
  });

  it("F50: never emits or advances past an incomplete trailing JSONL line", () => {
    const store = new RunLogStore(tmpDir);
    store.append("tsk_f50", { ts: "2026-12-08T00:00:00Z", type: "start" });
    const logPath = store.getLogPath("tsk_f50");

    fs.appendFileSync(logPath, '{"ts":"2026-12-08T00:00:01Z","type":"partial"', "utf8");
    const first = store.readLogs("tsk_f50", { cursor: 0, limit: 50 });
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0].type).toBe("start");
    expect(first.totalLines).toBe(1);
    expect(first.nextCursor).toBe(1);

    fs.appendFileSync(logPath, ',"summary":"ok"}\n', "utf8");
    const second = store.readLogs("tsk_f50", { cursor: first.nextCursor, limit: 50 });
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0].type).toBe("partial");
    expect(second.entries[0].summary).toBe("ok");
    expect(second.totalLines).toBe(2);
  });

  it("F52: a discovered SKILL.md replaced by a FIFO is rejected without hanging", () => {
    if (process.platform !== "linux") return;
    const repo = path.join(tmpDir, "repo");
    const skillFile = path.join(repo, ".agents", "skills", "fifo-skill", "SKILL.md");
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.writeFileSync(skillFile, "---\nname: fifo-skill\ndescription: FIFO swap\n---\nBody\n");

    const { skills } = discoverSkills({ cwd: repo, globalDirs: [] });
    const rec = skills.find((s) => s.name === "fifo-skill");
    expect(rec).toBeDefined();

    fs.unlinkSync(skillFile);
    execFileSync("mkfifo", [skillFile]);

    const loaded = loadSkillsForInjection(skills, ["fifo-skill"]);
    expect(loaded.injected).toHaveLength(0);
    expect(loaded.missing).toContain("fifo-skill");
    expect(loaded.warnings.some((w) => /not a regular file|failed to read/i.test(w))).toBe(true);
  });
});
