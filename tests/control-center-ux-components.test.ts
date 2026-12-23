import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";

// Regression tests for Control Center core UI/component/chart/CSS defects.
// UI .tsx modules are loaded through non-literal specifiers so the root
// server tsconfig does not pull JSX into tests (same pattern as other suites).
const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

let Shell: any;
let States: any;
let GanttView: any;
let DagView: any;
let ExportDrawer: any;
let computeDagLayout: any;

beforeAll(async () => {
  Shell = (await import(spec("../src/control-center/ui/components/Shell.js"))).Shell;
  States = await import(spec("../src/control-center/ui/components/States.js"));
  GanttView = (await import(spec("../src/control-center/ui/components/GanttView.js"))).GanttView;
  DagView = (await import(spec("../src/control-center/ui/components/DagView.js"))).DagView;
  ExportDrawer = (await import(spec("../src/control-center/ui/components/Drawers.js"))).ExportDrawer;
  computeDagLayout = (await import(spec("../src/control-center/ui/layout/dag.js"))).computeDagLayout;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const src = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
const styles = (): string => src("control-center/ui/styles.css");

function cssBlocks(text: string): Array<{ selector: string; body: string }> {
  const blocks: Array<{ selector: string; body: string }> = [];
  for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    blocks.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" });
  }
  return blocks;
}

describe("Drawers: primary anchor contrast and clear export labels", () => {
  it("gives primary anchor buttons explicit ink color and no underline across states", () => {
    const rule = cssBlocks(styles()).find(
      (block) => /\ba\.cc-btn-primary\b/.test(block.selector) && block.selector.includes(":visited") && block.selector.includes(":hover"),
    );
    expect(rule).toBeTruthy();
    expect(rule?.body).toContain("color: var(--cc-accent-ink)");
    expect(rule?.body).toContain("text-decoration: none");
  });

  it("renders end-user-friendly export labels while preserving href query params and T0-T4 note", () => {
    const html = render(h(ExportDrawer, { onClose: noop, scope: { ws: "ws-a", range: "1h", q: "mock" } }));
    expect(html).toContain("Download JSON — summary &amp; metrics (current view)");
    expect(html).toContain("Download JSON — include redacted logs (current view)");
    expect(html).toContain("Download HTML report (current view)");
    expect(html).toContain("Download JSON — summary &amp; metrics (all authorized data)");
    expect(html).toContain("Download JSON — include redacted logs (all authorized data)");
    expect(html).toContain("Download HTML report (all authorized data)");
    expect(html).not.toContain("Download JSON (T0/T1 only)");
    expect(html).toContain("format=json");
    expect(html).toContain("format=html");
    expect(html).toContain("scope=filtered");
    expect(html).toContain("scope=all");
    expect(html).toContain("includeT2=1");
    expect(html).toContain("ws=ws-a");
    expect(html).toContain("range=1h");
    for (const tier of ["T0", "T1", "T2", "T3", "T4"]) expect(html).toContain(tier);
    expect(html).toContain("always excluded");
  });
});

describe("MilestoneBadges semantic colors and compact props", () => {
  it("colors verification failed red, verified green, unknown/not-recorded muted", () => {
    const failed = render(h(States.MilestoneBadges, {
      execLabel: "Execution: completed", verifyLabel: "Verification: failed", integrateLabel: "Integration: unintegrated",
    }));
    expect(failed).toMatch(/class="cc-milestone cc-ms-err">Verification: failed</);
    const verified = render(h(States.MilestoneBadges, {
      execLabel: "Execution: completed", verifyLabel: "Verification: Verified: 2 cmds exit 0", integrateLabel: "Integration: integrated",
    }));
    expect(verified).toMatch(/class="cc-milestone cc-ms-ok">Verification: Verified: 2 cmds exit 0</);
    for (const label of ["Verification: unknown", "Verification: Not recorded"]) {
      const html = render(h(States.MilestoneBadges, {
        execLabel: "Execution: completed", verifyLabel: label, integrateLabel: null,
      }));
      expect(html).toContain(`class="cc-milestone cc-ms-muted">${label}<`);
    }
  });

  it("maps execution labels to failed/warn/ok/running tones", () => {
    const cases: Array<[string, string]> = [
      ["Execution: failed", "cc-ms-err"],
      ["Execution: timed_out", "cc-ms-err"],
      ["Execution: needs_input", "cc-ms-warn"],
      ["Execution: cancelled", "cc-ms-warn"],
      ["Execution: completed", "cc-ms-ok"],
      ["Execution: running", "cc-ms-exec"],
      ["Execution: queued", "cc-ms-exec"],
    ];
    for (const [label, tone] of cases) {
      const html = render(h(States.MilestoneBadges, {
        execLabel: label, verifyLabel: "Verification: Not recorded", integrateLabel: null,
      }));
      expect(html).toContain(`class="cc-milestone ${tone}">${label}<`);
    }
  });

  it("maps integration pending/unintegrated amber, integrated green, unknown muted, and omits null/empty", () => {
    const cases: Array<[string, string]> = [
      ["Integration: pending", "cc-ms-warn"],
      ["Integration: unintegrated", "cc-ms-warn"],
      ["Integration: integrated", "cc-ms-ok"],
      ["Integration: unknown", "cc-ms-muted"],
    ];
    for (const [label, tone] of cases) {
      const html = render(h(States.MilestoneBadges, {
        execLabel: "Execution: completed", verifyLabel: "Verification: Not recorded", integrateLabel: label,
      }));
      expect(html).toContain(`class="cc-milestone ${tone}">${label}<`);
    }
    for (const integrateLabel of [null, "", undefined]) {
      const html = render(h(States.MilestoneBadges, {
        execLabel: "Execution: completed", verifyLabel: "Verification: Not recorded", integrateLabel,
      }));
      expect(html).not.toContain("cc-ms-integrate");
      expect(html).not.toContain("Integration:");
    }
  });

  it("keeps acceptance by default and hides it when showAcceptance is false", () => {
    const base = { execLabel: "Execution: completed", verifyLabel: "Verification: verified", integrateLabel: "Integration: integrated" };
    expect(render(h(States.MilestoneBadges, base))).toContain("Acceptance: Unobservable — human only");
    const compact = render(h(States.MilestoneBadges, { ...base, showAcceptance: false }));
    expect(compact).not.toContain("cc-ms-accept");
    expect(compact).not.toContain("Acceptance:");
    expect(compact).toContain("Verification: verified");
  });

  it("defines semantic milestone CSS and allows narrow-viewport wrapping", () => {
    const text = styles();
    const blocks = cssBlocks(text);
    const toneVars: Record<string, string> = {
      "cc-ms-ok": "--cc-ok",
      "cc-ms-err": "--cc-danger",
      "cc-ms-warn": "--cc-warn",
      "cc-ms-muted": "--cc-text-muted",
    };
    for (const [cls, cssVar] of Object.entries(toneVars)) {
      const rule = blocks.find((block) => block.selector.split(",").some((part) => part.trim() === `.${cls}`));
      expect(rule?.body, cls).toContain(cssVar);
    }
    const milestone = blocks.find((block) => block.selector === ".cc-milestone");
    expect(milestone?.body).toContain("max-width: 100%");
    expect(milestone?.body).toContain("overflow-wrap: anywhere");
    expect(milestone?.body).not.toContain("white-space: nowrap");
  });
});

describe("GanttView width at 100% zoom", () => {
  it("fits total SVG width inside the container so all bars including newest stay visible", () => {
    const items = [
      { taskId: "tsk_a", label: "tsk_a", role: "coder", status: "running", startedAt: 1_000_000, finishedAt: 1_010_000 },
      { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "completed", startedAt: 1_020_000, finishedAt: 1_040_000 },
      { taskId: "tsk_newest", label: "tsk_newest", role: "coder", status: "completed", startedAt: 1_050_000, finishedAt: 1_060_000 },
    ];
    const html = render(h(GanttView, { items, onSelect: noop }));
    const svgTag = html.match(/<svg[^>]*class="cc-gantt"[^>]*>/)?.[0] ?? "";
    const viewBoxWidth = Number((html.match(/viewBox="0 0 ([0-9.]+) [0-9.]+"/) ?? [])[1]);
    const renderedWidth = Number((svgTag.match(/\bwidth="([0-9.]+)"/) ?? [])[1]);
    // Container fallback width is 760; track must fit inside it at 100% zoom.
    const expected = 160 + Math.max(240, 760 - 160 - 24);
    expect(viewBoxWidth).toBe(expected);
    expect(renderedWidth).toBe(expected);
    expect(viewBoxWidth).toBeLessThanOrEqual(760);
    expect(svgTag).toMatch(/max-width:\s*none/);
    expect(html).toContain("cc-gantt-seg-exec");
  });
});

describe("DagView readability and layout fanning", () => {
  it("defaults to connected nodes only with a standalone toggle when both groups exist", () => {
    const nodes = [
      { taskId: "tsk_a", label: "Connected Alpha", role: "coder", status: "completed" },
      { taskId: "tsk_b", label: "Connected Beta", role: "coder", status: "running", dependsOnTaskIds: ["tsk_a"] },
      { taskId: "tsk_s1", label: "Standalone One", role: "coder", status: "completed" },
      { taskId: "tsk_s2", label: "Standalone Two", role: "coder", status: "completed" },
    ];
    const html = render(h(DagView, { nodes, onSelect: noop }));
    expect(html).toContain("Connected Alpha");
    expect(html).toContain("Connected Beta");
    expect(html).not.toContain("Standalone One");
    expect(html).not.toContain("Standalone Two");
    expect(html).toContain("Show standalone tasks (2)");
    expect(src("control-center/ui/components/DagView.tsx")).toContain("Connected only");
  });

  it("treats multi-node batch members as connected and falls back to all nodes when none are connected", () => {
    const mixed = [
      { taskId: "tsk_b1", label: "Batch One", role: "coder", status: "completed", batchId: "bat_1" },
      { taskId: "tsk_b2", label: "Batch Two", role: "coder", status: "completed", batchId: "bat_1" },
      { taskId: "tsk_solo", label: "Lone Runner", role: "coder", status: "completed" },
    ];
    const mixedHtml = render(h(DagView, { nodes: mixed, onSelect: noop }));
    expect(mixedHtml).toContain("Batch One");
    expect(mixedHtml).toContain("Batch Two");
    expect(mixedHtml).not.toContain("Lone Runner");
    expect(mixedHtml).toContain("Show standalone tasks (1)");

    const allStandalone = [
      { taskId: "tsk_x", label: "Solo Xray", role: "coder", status: "completed" },
      { taskId: "tsk_y", label: "Solo Yankee", role: "coder", status: "completed" },
    ];
    const soloHtml = render(h(DagView, { nodes: allStandalone, onSelect: noop }));
    expect(soloHtml).toContain("Solo Xray");
    expect(soloHtml).toContain("Solo Yankee");
    expect(soloHtml).not.toContain("Show standalone tasks");
  });

  it("fans multiple edges at shared nodes and adds comfortable layout spacing", () => {
    const layout = computeDagLayout([
      { taskId: "tsk_a", label: "a", role: "coder", status: "completed" },
      { taskId: "tsk_b", label: "b", role: "coder", status: "completed", dependsOnTaskIds: ["tsk_a"] },
      { taskId: "tsk_c", label: "c", role: "coder", status: "completed", dependsOnTaskIds: ["tsk_a"] },
    ]);
    const outgoing = layout.edges.filter((edge: any) => edge.fromTaskId === "tsk_a");
    expect(outgoing).toHaveLength(2);
    expect(outgoing[0].y1).not.toBe(outgoing[1].y1);
    expect(outgoing[0].path).toContain(" C ");
    const byId = new Map<string, any>();
    for (const node of layout.nodes as any[]) byId.set(node.taskId, node);
    const a = byId.get("tsk_a");
    const b = byId.get("tsk_b");
    const c = byId.get("tsk_c");
    expect(b.x - (a.x + a.width)).toBeGreaterThanOrEqual(80);
    expect(Math.abs(b.y - c.y)).toBeGreaterThanOrEqual(80);
  });
});

describe("Shell topbar labels, mobile nav and CSS utilities", () => {
  it("shows human-readable range labels and clarifies All AGY sessions", () => {
    const html = render(h(Shell, {
      route: { section: "tasks", scope: { range: "all" } },
      connection: "live", lastSyncAtMs: null, workspaces: ["ws-a"], workspaceLabels: { "ws-a": "Workspace A" },
      instances: ["inst-a"], instanceLabels: { "inst-a": "Session A" },
      ranges: ["all", "1h", "24h", "7d"], search: "", attentionCount: 0, statusNote: "ok",
      onScopeChange: noop, onSearch: noop, onNavigate: noop,
    }));
    expect(html).toContain("All AGY sessions");
    expect(html).not.toContain(">All sessions<");
    expect(html).toContain("All time");
    expect(html).toContain("Last 1h");
    expect(html).toContain("Last 24h");
    expect(html).toContain("Last 7d");
    expect(html).not.toContain(">all</option>");
    expect(html).not.toContain(">1h</option>");
  });

  it("wraps and compacts the five nav tabs at 390px without clipping System", () => {
    const html = render(h(Shell, {
      route: { section: "overview", scope: {} }, connection: "live", lastSyncAtMs: null,
      workspaces: [], instances: [], ranges: ["all"], search: "", attentionCount: 0, statusNote: "ok",
      onScopeChange: noop, onSearch: noop, onNavigate: noop,
    }));
    for (const label of ["Overview", "Tasks", "Performance", "Recovery", "System"]) expect(html).toContain(label);
    const text = styles();
    expect(text).toMatch(/\.cc-nav\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(text).toMatch(/@media \(max-width: 480px\) \{[\s\S]*?\.cc-nav\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(text).toMatch(/@media \(max-width: 480px\) \{[\s\S]*?\.cc-nav-link\s*\{[^}]*flex-wrap|\.cc-nav-link\s*\{[^}]*font-size:\s*12px/);
  });

  it("provides role nowrap, prose task-title, command list and kv-grid utilities", () => {
    const text = styles();
    const blocks = cssBlocks(text);
    const roleRule = blocks.find((block) => /\[data-label="Role"\]/.test(block.selector) || /\.cc-role\b/.test(block.selector));
    expect(roleRule?.body).toContain("white-space: nowrap");
    const titleRule = blocks.find((block) => /(^|,\s*)\.cc-task-title-link\b/.test(block.selector));
    expect(titleRule?.body).toContain("text-align: left");
    expect(titleRule?.body).toContain("background: transparent");
    const cmdList = blocks.find((block) => /(^|,\s*)\.cc-cmd-list\b/.test(block.selector));
    expect(cmdList?.body).toContain("display: flex");
    expect(cmdList?.body).toContain("gap:");
    const cmdItem = blocks.find((block) => /(^|,\s*)\.cc-cmd-item\b/.test(block.selector));
    expect(cmdItem?.body).toContain("display: inline-block");
    const kv = blocks.find((block) => /(^|,\s*)\.cc-kv-grid\b/.test(block.selector));
    expect(kv?.body).toContain("display: grid");
    expect(kv?.body).toContain("gap:");
  });
});
