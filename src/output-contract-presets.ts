export const OUTPUT_CONTRACT_PRESET_NAMES = [
  "review_findings",
  "investigation_report",
  "verification_summary",
] as const;

export type OutputContractPresetName = (typeof OUTPUT_CONTRACT_PRESET_NAMES)[number];

type JsonSchema = Record<string, unknown>;

const PRESETS: Record<OutputContractPresetName, JsonSchema> = {
  review_findings: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "clean", "findings"],
    properties: {
      summary: { type: "string", maxLength: 4000 },
      clean: { type: "boolean" },
      findings: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["severity", "title", "evidence"],
          properties: {
            severity: { type: "string", enum: ["critical", "high", "medium", "low", "info"] },
            file: { type: "string", maxLength: 400 },
            line: { type: "integer", minimum: 1 },
            title: { type: "string", maxLength: 300 },
            evidence: { type: "string", maxLength: 3000 },
            fix: { type: "string", maxLength: 1500 },
          },
        },
      },
    },
  },
  investigation_report: {
    type: "object",
    additionalProperties: false,
    required: ["answer", "confidence", "evidence"],
    properties: {
      answer: { type: "string", maxLength: 16000 },
      confidence: { type: "string", enum: ["high", "medium", "low"] },
      evidence: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["file", "detail"],
          properties: {
            file: { type: "string", maxLength: 400 },
            line: { type: "integer", minimum: 1 },
            detail: { type: "string", maxLength: 2000 },
          },
        },
      },
      gaps: {
        type: "array",
        maxItems: 20,
        items: { type: "string", maxLength: 800 },
      },
    },
  },
  verification_summary: {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "checks"],
    properties: {
      verdict: { type: "string", enum: ["pass", "fail", "blocked"] },
      checks: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["command", "outcome"],
          properties: {
            command: { type: "string", maxLength: 500 },
            outcome: { type: "string", enum: ["pass", "fail", "not_run"] },
            detail: { type: "string", maxLength: 1500 },
          },
        },
      },
      risks: {
        type: "array",
        maxItems: 20,
        items: { type: "string", maxLength: 800 },
      },
    },
  },
};

function isPresetName(name: string): name is OutputContractPresetName {
  return (OUTPUT_CONTRACT_PRESET_NAMES as readonly string[]).includes(name);
}

function clonePreset(name: OutputContractPresetName): JsonSchema {
  return JSON.parse(JSON.stringify(PRESETS[name])) as JsonSchema;
}

export function getOutputContractPreset(name: OutputContractPresetName): Record<string, unknown> {
  if (!isPresetName(name)) {
    throw new Error(
      `Unknown outputContractPreset "${String(name)}". Allowed presets: ${OUTPUT_CONTRACT_PRESET_NAMES.join(", ")}.`,
    );
  }
  return clonePreset(name);
}

export function resolveEffectiveOutputContract(input: {
  outputContract?: Record<string, unknown>;
  outputContractPreset?: string;
}): Record<string, unknown> | undefined {
  if (input.outputContract !== undefined && input.outputContractPreset !== undefined) {
    throw new Error("Cannot specify both outputContract and outputContractPreset.");
  }
  if (input.outputContractPreset !== undefined) {
    if (!isPresetName(input.outputContractPreset)) {
      throw new Error(
        `Unknown outputContractPreset "${input.outputContractPreset}". Allowed presets: ${OUTPUT_CONTRACT_PRESET_NAMES.join(", ")}.`,
      );
    }
    return clonePreset(input.outputContractPreset);
  }
  return input.outputContract;
}
