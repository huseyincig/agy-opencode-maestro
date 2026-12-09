import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSkills, findSkills, loadSkillsForInjection } from "../src/skills.js";

function writeSkill(dir: string, folder: string, content: string) {
  const sdir = path.join(dir, folder);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "SKILL.md"), content);
}

describe("skill discovery, BM25 search & injection", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-skills-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prefers project skills over global skills and reports symlink escapes in skippedDefinitions", () => {
    const repo = path.join(tmpDir, "repo");
    const globalDir = path.join(tmpDir, "global-skills");
    const outside = path.join(tmpDir, "outside-skill");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    writeSkill(
      path.join(repo, ".agents/skills"),
      "shared",
      "---\nname: shared\ndescription: Project version\n---\nProject body",
    );
    writeSkill(globalDir, "shared", "---\nname: shared\ndescription: Global version\n---\nGlobal body");
    writeSkill(
      globalDir,
      "sql-durability",
      "---\nname: sql-durability\ndescription: SQLite WAL and migrations\n---\nWAL details",
    );
    writeSkill(outside, "evil", "---\nname: evil\ndescription: Escaped\n---\nBad");
    fs.symlinkSync(path.join(outside, "evil"), path.join(repo, ".agents/skills/evil"));

    const res = discoverSkills({ cwd: repo, globalDirs: [globalDir] });
    const shared = res.skills.find((s) => s.name === "shared");
    expect(shared?.source).toBe("project");
    expect(shared?.description).toBe("Project version");
    expect(res.skills.find((s) => s.name === "evil")).toBeUndefined();
    expect(res.skippedDefinitions.some((s) => s.path.includes("evil"))).toBe(true);

    const hits = findSkills(res.skills, { query: "sqlite wal migration", limit: 5 });
    expect(hits[0]?.name).toBe("sql-durability");
    expect(hits[0]?.score).toBeGreaterThan(0);
  });

  it("caps per-skill and total injected characters and reports missing skills", () => {
    const repo = path.join(tmpDir, "repo2");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    writeSkill(path.join(repo, ".agents/skills"), "big", `---\nname: big\ndescription: Big\n---\n${"A".repeat(20000)}`);

    const { skills } = discoverSkills({ cwd: repo, globalDirs: [] });
    const loaded = loadSkillsForInjection(skills, ["big", "does-not-exist"], {
      maxPerSkillChars: 16000,
      maxTotalChars: 32000,
    });
    expect(loaded.injected).toHaveLength(1);
    expect(loaded.injected[0].truncated).toBe(true);
    expect(loaded.injected[0].content.length).toBeLessThanOrEqual(16000);
    expect(loaded.missing).toEqual(["does-not-exist"]);
    expect(loaded.warnings.length).toBeGreaterThan(0);
  });

  it("discovers all 7 bundled worker skills and lets project skills override built-ins by name", () => {
    const repo = path.join(tmpDir, "repo3");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    writeSkill(
      path.join(repo, ".agents/skills"),
      "codebase-investigation",
      "---\nname: codebase-investigation\ndescription: Custom project override\n---\nProject custom investigation body",
    );

    const res = discoverSkills({ cwd: repo, globalDirs: [] });
    const names = res.skills.map((s) => s.name);
    for (const expected of [
      "codebase-investigation",
      "architecture-review",
      "security-assessment",
      "implementation-verification",
      "interface-design",
      "technical-writing",
      "interface-inspection",
    ]) {
      expect(names).toContain(expected);
    }
    const overridden = res.skills.find((s) => s.name === "codebase-investigation");
    expect(overridden?.source).toBe("project");
    expect(overridden?.description).toBe("Custom project override");
    const builtin = res.skills.find((s) => s.name === "security-assessment");
    expect(builtin?.source).toBe("builtin");
  });
});
