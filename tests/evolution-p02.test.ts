import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  filterModelsForAttachments,
  validateTaskAttachments,
} from "../src/attachments.js";
import { getEffectiveRoleConfig, loadEffectiveConfig } from "../src/config.js";
import { evaluateRoleModelHealth, ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient } from "../src/opencode/client.js";
import { normalizeModel } from "../src/opencode/process-helpers.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { buildPromptMessageId, buildSessionIdempotencyId } from "../src/runner/helpers.js";
import type { ModelInfo, ModelRef } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-p02-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Minimal valid 1x1 PNG header bytes (non-empty regular file)
const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");

describe("P02 F-02: model modality parsing & attachment validation", () => {
  it("normalizes capabilities.input into lowercase inputModalities and preserves undefined when absent", () => {
    const withCaps = normalizeModel({
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
      capabilities: { tools: true, input: ["Text", "IMAGE", "image"] },
      variants: ["high"],
    });
    expect(withCaps?.inputModalities).toEqual(["text", "image"]);

    const withoutCaps = normalizeModel({
      providerID: "opencode-go",
      modelID: "legacy-model",
      tool_call: true,
    });
    expect(withoutCaps?.inputModalities).toBeUndefined();
  });

  it("flags vision role health when primary model declares text-only inputModalities", () => {
    const dataDir = makeTmpDir();
    const cfg = loadEffectiveConfig({ dataDir });
    const visionCfg = getEffectiveRoleConfig(cfg, "vision");
    const primaryKey = visionCfg.model.split("#")[0];
    const [providerID, modelID] = primaryKey.split("/");
    const catalog = new Map<string, ModelInfo>([
      [
        primaryKey,
        {
          id: primaryKey,
          providerID,
          modelID,
          name: "Text Only",
          isFree: false,
          supportsTools: true,
          variants: [],
          inputModalities: ["text"],
        },
      ],
    ]);
    const health = evaluateRoleModelHealth(visionCfg, catalog, new ProviderCooldownTracker());
    expect(health.modalityWarnings?.length).toBeGreaterThan(0);
    expect(health.modalityWarnings?.[0]).toMatch(/image/i);
  });

  it("validates PNG and PDF attachments and enforces symlink, secret-floor, extension, and size checks", () => {
    const root = makeTmpDir();
    const outside = makeTmpDir();
    fs.writeFileSync(path.join(root, "shot.png"), SAMPLE_PNG);
    fs.writeFileSync(path.join(root, "spec.pdf"), SAMPLE_PDF);
    fs.writeFileSync(path.join(root, "empty.png"), Buffer.alloc(0));
    fs.writeFileSync(path.join(root, "script.ts"), "export const x = 1;\n");
    fs.mkdirSync(path.join(root, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(root, "secrets", "leak.png"), SAMPLE_PNG);
    fs.writeFileSync(path.join(outside, "escape.png"), SAMPLE_PNG);
    fs.symlinkSync(path.join(outside, "escape.png"), path.join(root, "link-escape.png"));

    const valid = validateTaskAttachments(root, ["shot.png", "spec.pdf"], [root]);
    expect(valid).toHaveLength(2);
    expect(valid[0].modality).toBe("image");
    expect(valid[0].fileAttachment.uri.startsWith("file://")).toBe(true);
    expect(valid[1].modality).toBe("pdf");

    expect(() => validateTaskAttachments(root, ["link-escape.png"], [root])).toThrow(/outside|escape|authorized/i);
    expect(() => validateTaskAttachments(root, ["secrets/leak.png"], [root])).toThrow(/secret|blocked|floor/i);
    expect(() => validateTaskAttachments(root, ["script.ts"], [root])).toThrow(/unsupported|extension/i);
    expect(() => validateTaskAttachments(root, ["empty.png"], [root])).toThrow(/empty/i);
    expect(() => validateTaskAttachments(root, ["https://example.com/a.png"], [root])).toThrow(/local|url|file/i);
  });

  it("distinguishes image vs pdf modality support and fails closed when no candidate supports pdf", () => {
    const root = makeTmpDir();
    fs.writeFileSync(path.join(root, "doc.pdf"), SAMPLE_PDF);
    const attachments = validateTaskAttachments(root, ["doc.pdf"], [root]);

    const imageOnly: ModelInfo = {
      id: "opencode-go/deepseek-v4.1-flash",
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
      name: "DeepSeek",
      isFree: false,
      supportsTools: true,
      variants: ["high"],
      inputModalities: ["text", "image"],
    };
    const pdfCapable: ModelInfo = {
      id: "opencode-go/muse-spark-1.3-contributor",
      providerID: "opencode-go",
      modelID: "muse-spark-1.3-contributor",
      name: "Muse",
      isFree: false,
      supportsTools: true,
      variants: ["high"],
      inputModalities: ["text", "image", "pdf"],
    };
    const catalog = new Map<string, ModelInfo>([
      [imageOnly.id, imageOnly],
      [pdfCapable.id, pdfCapable],
    ]);

    const cands: ModelRef[] = [
      { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "high" },
      { providerID: "opencode-go", modelID: "muse-spark-1.3-contributor", variant: "high" },
    ];
    const warnings: string[] = [];
    const filtered = filterModelsForAttachments(cands, catalog, attachments, warnings);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].modelID).toBe("muse-spark-1.3-contributor");
    expect(warnings.some((w) => w.includes("pdf"))).toBe(true);

    // Fails closed if only image-only model is available for a PDF attachment.
    expect(() =>
      filterModelsForAttachments([cands[0]], catalog, attachments, []),
    ).toThrow(/pdf/i);
  });
});

describe("P02 F-02 + F-06B + F-07: runner native attachments, skills[], and idempotency IDs", () => {
  it("builds OpenCode-compatible deterministic session and unique per-turn message IDs", () => {
    const s0 = buildSessionIdempotencyId("tsk_abc_123", 0);
    const s1 = buildSessionIdempotencyId("tsk_abc_123", 1);
    expect(s0).toMatch(/^ses[A-Za-z0-9_-]+$/);
    expect(s0).toBe(buildSessionIdempotencyId("tsk_abc_123", 0));
    expect(s0).not.toBe(s1);

    const m1 = buildPromptMessageId("tsk_abc_123", 1, 0);
    const m2 = buildPromptMessageId("tsk_abc_123", 2, 0);
    const m1Retry = buildPromptMessageId("tsk_abc_123", 1, 1);
    expect(m1).toMatch(/^msg_[A-Za-z0-9_-]+$/);
    expect(m1).not.toBe(m2);
    expect(m1).not.toBe(m1Retry);
  });

  function createMockRunner(opts: {
    models: ModelInfo[];
    ocSkills?: Array<{ id: string; name?: string; description?: string }>;
    promptImpl?: (
      sessionID: string,
      input: {
        text: string;
        delivery?: "steer" | "queue";
        id?: string;
        files?: Array<{ uri: string; name?: string }>;
        skills?: Array<{ id: string }>;
      },
    ) => Promise<void>;
  }) {
    const dataDir = makeTmpDir();
    const cwd = makeTmpDir();
    const createCalls: Array<Record<string, unknown>> = [];
    const promptCalls: Array<Record<string, unknown>> = [];
    const instructionCalls: Array<{ key: string; value: string }> = [];

    const client = {
      listModels: vi.fn(async () => opts.models),
      getDefaultModel: vi.fn(async () => null),
      listAgents: vi.fn(async () => []),
      listSkills: vi.fn(async () => opts.ocSkills ?? []),
      createSession: vi.fn(async (input: Record<string, unknown>) => {
        createCalls.push(input);
        return { id: typeof input.id === "string" ? input.id : "ses_mock" };
      }),
      putSessionInstruction: vi.fn(async (_sid: string, key: string, value: string) => {
        instructionCalls.push({ key, value });
      }),
      promptSession: vi.fn(async (sid: string, input: Record<string, unknown>) => {
        promptCalls.push({ sid, ...input });
        if (opts.promptImpl) {
          await opts.promptImpl(sid, input as never);
        }
      }),
      waitSession: vi.fn(async () => undefined),
      listActiveSessions: vi.fn(async () => []),
      getSessionContext: vi.fn(async () => [
        { role: "assistant", id: "msg_resp_1", content: [{ type: "text", text: "Inspected cleanly." }] },
      ]),
      getSessionDiff: vi.fn(async () => []),
      updateSession: vi.fn(async () => undefined),
      interruptSession: vi.fn(async () => ({ interrupted: true })),
      subscribeEvents: vi.fn(() => () => undefined),
      waitEventStreamReady: vi.fn(async () => true),
      close: vi.fn(),
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({
      dataDir,
      getClient: () => Promise.resolve(client),
      models,
      cooldowns,
      runLogs,
    });
    return { runner, cwd, createCalls, promptCalls, instructionCalls };
  }

  it("sends native files[], OpenCode-only skills[] (without double-sending injected skills), and idempotency IDs", async () => {
    const { runner, cwd, createCalls, promptCalls, instructionCalls } = createMockRunner({
      models: [
        {
          id: "opencode-go/mimo-v2.6-flash",
          providerID: "opencode-go",
          modelID: "mimo-v2.6-flash",
          name: "MiMo",
          isFree: false,
          supportsTools: true,
          variants: [],
          inputModalities: ["text", "image"],
        },
      ],
      ocSkills: [
        { id: "native-only-skill", description: "Native OpenCode skill" },
        { id: "local-injected-skill", description: "Also local" },
      ],
    });
    fs.writeFileSync(path.join(cwd, "ui.png"), SAMPLE_PNG);
    fs.mkdirSync(path.join(cwd, ".opencode", "skills", "local-injected-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".opencode", "skills", "local-injected-skill", "SKILL.md"),
      "---\nname: local-injected-skill\ndescription: Local skill\n---\nLocal instructions body.\n",
    );

    const res = await runner.runSync(
      {
        role: "vision",
        prompt: "Inspect ui.png",
        cwd,
        attachments: ["ui.png"],
        skills: ["local-injected-skill", "native-only-skill"],
      },
      { mcpRoots: [cwd] },
    );

    expect(res.status).toBe("completed");
    expect(createCalls).toHaveLength(1);
    expect(String(createCalls[0].id)).toMatch(/^ses[A-Za-z0-9_-]+$/);

    expect(promptCalls).toHaveLength(1);
    expect(String(promptCalls[0].id)).toMatch(/^msg_[A-Za-z0-9_-]+$/);
    expect(promptCalls[0].files).toEqual([
      { uri: expect.stringMatching(/^file:\/\/.*ui\.png$/), name: "ui.png" },
    ]);
    // OpenCode-only skill goes via native skills[]; local-injected skill is sent via putSessionInstruction only!
    expect(promptCalls[0].skills).toEqual([{ id: "native-only-skill" }]);
    expect(instructionCalls.some((c) => c.key.includes("local-injected-skill"))).toBe(true);
    expect(instructionCalls.some((c) => c.key.includes("native-only-skill"))).toBe(false);
  });

  it("fails closed when server rejects files[] instead of silently dropping attachments", async () => {
    const { runner, cwd, promptCalls } = createMockRunner({
      models: [
        {
          id: "opencode-go/mimo-v2.6-flash",
          providerID: "opencode-go",
          modelID: "mimo-v2.6-flash",
          name: "MiMo",
          isFree: false,
          supportsTools: true,
          variants: [],
        },
      ],
      promptImpl: async () => {
        throw new OpenCodeHttpError(400, "OpenCode HTTP 400: Unrecognized key(s) in object: 'files'", "Unrecognized key: files");
      },
    });
    fs.writeFileSync(path.join(cwd, "ui.png"), SAMPLE_PNG);

    const res = await runner.runSync(
      {
        role: "vision",
        prompt: "Inspect ui.png",
        cwd,
        attachments: ["ui.png"],
      },
      { mcpRoots: [cwd] },
    );

    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/attachment|files/i);
    // Must NOT retry promptSession without files!
    expect(promptCalls).toHaveLength(1);
  });

  it("gracefully retries without skills[] on HTTP 400 rejecting skills while keeping files[] intact", async () => {
    let calls = 0;
    const { runner, cwd, promptCalls } = createMockRunner({
      models: [
        {
          id: "opencode-go/mimo-v2.6-flash",
          providerID: "opencode-go",
          modelID: "mimo-v2.6-flash",
          name: "MiMo",
          isFree: false,
          supportsTools: true,
          variants: [],
          inputModalities: ["text", "image"],
        },
      ],
      ocSkills: [{ id: "native-only-skill", description: "Native skill" }],
      promptImpl: async (_sid, input) => {
        calls++;
        if (calls === 1 && input.skills && input.skills.length > 0) {
          throw new OpenCodeHttpError(400, "OpenCode HTTP 400: Unrecognized key(s) in object: 'skills'", "Unrecognized key: skills");
        }
      },
    });
    fs.writeFileSync(path.join(cwd, "ui.png"), SAMPLE_PNG);

    const res = await runner.runSync(
      {
        role: "vision",
        prompt: "Inspect ui.png",
        cwd,
        attachments: ["ui.png"],
        skills: ["native-only-skill"],
      },
      { mcpRoots: [cwd] },
    );

    expect(res.status).toBe("completed");
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[0].skills).toEqual([{ id: "native-only-skill" }]);
    expect(promptCalls[1].skills).toBeUndefined();
    expect(promptCalls[1].files).toEqual(promptCalls[0].files);
    expect(res.warnings.some((w) => /skills\[\]|native skill/i.test(w))).toBe(true);
  });
});
