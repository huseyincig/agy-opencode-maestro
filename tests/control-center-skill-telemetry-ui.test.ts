import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { buildPerformanceViewModel } from "../src/control-center/ui/viewmodel/performance.js";
import type { PerformanceReport } from "../src/control-center/snapshot/types.js";

// Server-render the real Preact screens through non-literal dynamic specifiers
// so the Node-side tsconfig (no jsx/DOM) does not pull .tsx into the server
// program while Vitest still executes the real component code.
const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

let PerformanceReportView: any;
let SummaryPanel: any;

beforeAll(async () => {
  const load = async (p: string): Promise<any> => import(spec(p));
  PerformanceReportView = (await load("../src/control-center/ui/screens/Performance.js")).PerformanceReportView;
  SummaryPanel = (await load("../src/control-center/ui/screens/TaskDetailTabs.js")).SummaryPanel;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;

function telemetryReport(): PerformanceReport {
  const skills = {
    totalTasks: 200,
    stages: {
      requested: { stage: "requested", knownCount: 200, totalCount: 200, sampleDenominator: "200/200", taskCount: 180, assignmentCount: 185, distinctSkills: 12 },
      injected: { stage: "injected", knownCount: 179, totalCount: 200, sampleDenominator: "179/200", taskCount: 179, assignmentCount: 179, distinctSkills: 8 },
      recommended: { stage: "recommended", knownCount: 160, totalCount: 200, sampleDenominator: "160/200", taskCount: 150, assignmentCount: 160, distinctSkills: 20 },
      used: { stage: "used", knownCount: 4, totalCount: 200, sampleDenominator: "4/200", taskCount: 4, assignmentCount: 4, distinctSkills: 2 },
    },
    funnel: [],
    rows: [
      {
        skill: "local-skill", requestedCount: 179, injectedCount: 179, recommendedCount: 0, usedCount: 0,
        injectedFromRequested: 1, recommendedFromRequested: null, usedFromRequested: 0, usedFromInjected: 0,
      },
      {
        skill: "native-skill", requestedCount: 0, injectedCount: 0, recommendedCount: 0, usedCount: 4,
        injectedFromRequested: null, recommendedFromRequested: null, usedFromRequested: null, usedFromInjected: null,
      },
    ],
    perSkill: [],
    conversions: {
      injectedTaskRatio: null, recommendedTaskRatio: null, usedTaskRatio: null,
      usedFromRequested: null, usedFromInjected: null,
    },
  };
  return {
    asOf: 1_700_000_000_000,
    totalTasks: 200,
    skills,
  } as unknown as PerformanceReport;
}

describe("skill telemetry semantics", () => {
  it("buildPerformanceViewModel labels stages distinctly while preserving raw counts", () => {
    const vm = buildPerformanceViewModel(telemetryReport(), null);
    expect(vm.skillStages.map((s) => s.stage)).toEqual(["requested", "injected", "recommended", "used"]);
    expect(vm.skillStages.map((s) => s.label)).toEqual([
      "Requested",
      "Injected (active in prompt)",
      "Recommended (native catalog)",
      "Native skill tool calls",
    ]);
    const injected = vm.skillStages.find((s) => s.stage === "injected");
    const used = vm.skillStages.find((s) => s.stage === "used");
    expect(injected?.knownCount).toBe(179);
    expect(injected?.assignmentCount).toBe(179);
    expect(used?.knownCount).toBe(4);
    expect(used?.assignmentCount).toBe(4);

    const local = vm.skillFunnel.find((r) => r.skill === "local-skill");
    const native = vm.skillFunnel.find((r) => r.skill === "native-skill");
    expect(local?.injectedCount).toBe(179);
    expect(local?.usedCount).toBe(0);
    expect(native?.injectedCount).toBe(0);
    expect(native?.usedCount).toBe(4);
  });

  it("keeps stage labels truthful even when telemetry is absent", () => {
    const vm = buildPerformanceViewModel(null, null);
    expect(vm.skillStages.map((s) => s.label)).toEqual([
      "Requested",
      "Injected (active in prompt)",
      "Recommended (native catalog)",
      "Native skill tool calls",
    ]);
    expect(vm.skillStages.map((s) => s.knownCount)).toEqual([null, null, null, null]);
    expect(vm.skillStages.map((s) => s.knownLabel)).toEqual(["Not reported", "Not reported", "Not reported", "Not reported"]);
  });

  it("PerformanceReportView renders the funnel clarification and clear column headers", () => {
    const vm = buildPerformanceViewModel(telemetryReport(), null);
    const html = render(h(PerformanceReportView, { vm, snapshot: null, scope: {}, onSelectTask: noop }));
    expect(html).toContain("Skills funnel (requested → injected → recommended → native tool calls)");
    expect(html).toContain(
      "Local skills injected into session instructions are already active for the worker and do not require calling OpenCode's native skill tool; 'Native tool calls' tracks only on-demand native skill invocations.",
    );
    expect(html).toContain("Injected (active in prompt)");
    expect(html).toContain("Recommended (native catalog)");
    expect(html).toContain("Native skill tool calls");
    expect(html).toMatch(/<th[^>]*title="[^"]+"[^>]*>Injected<\/th>/);
    expect(html).toMatch(/<th[^>]*title="[^"]+"[^>]*>Native tool calls<\/th>/);
    expect(html).toContain("179/200");
    expect(html).toContain("4/200");
  });

  it("SummaryPanel labels injected-active and native tool calls without hiding or fabricating skill entries", () => {
    const detail: any = {
      taskId: "tsk_skills", role: "coder", baseRole: "coder", status: "completed", modelUsed: "mock/m1",
      workspaceId: "ws-a", startedAt: 1_700_000_000_000,
      requestedSkills: ["local-skill"],
      skillsInjected: ["local-skill"],
      skillsRecommended: ["native-skill"],
      skillsUsed: ["native-skill"],
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop, scope: {} }));
    expect(html).toContain("Requested:");
    expect(html).toContain("Injected (active):");
    expect(html).toContain("Recommended:");
    expect(html).toContain("Native tool calls:");
    expect(html).toContain("local-skill");
    expect(html).toContain("native-skill");
    expect(html).toContain("skill=local-skill");
    expect(html).toContain("skill=native-skill");
  });

  it("SummaryPanel omits empty stages and keeps native tool calls distinct from injected skills", () => {
    const detail: any = {
      taskId: "tsk_no_native", role: "coder", baseRole: "coder", status: "completed", modelUsed: "mock/m1",
      workspaceId: "ws-a", startedAt: 1_700_000_000_000,
      skillsInjected: ["local-skill"],
      skillsUsed: [],
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop, scope: {} }));
    expect(html).toContain("Injected (active):");
    expect(html).toContain("local-skill");
    expect(html).not.toContain("Native tool calls:");
    expect(html).not.toContain("Requested:");
    expect(html).not.toContain("Recommended:");
  });
});
