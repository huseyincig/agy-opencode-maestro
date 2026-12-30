import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMaestroServer } from "../src/mcp/server.js";
import { ROLE_DEFINITIONS } from "../src/roles/definitions.js";
import { buildRoleInstructions } from "../src/roles/instructions.js";
import { compileRolePermissions } from "../src/roles/permissions.js";
import type { PermissionRule, RoleName } from "../src/types.js";

const CONTROL_PLANE_ACTIONS = [
  "opencode_api",
  "opencode_session_create",
  "opencode_session_prompt",
  "opencode_session_interrupt",
  "opencode_session_rename",
  "opencode_session_move",
  "worktree_create",
];

const BROAD_MCP_ALLOWS = ["opencode_*", "exec*", "worktree_*", "web*"];
const ROLES = Object.keys(ROLE_DEFINITIONS) as RoleName[];

function lastRuleFor(rules: PermissionRule[], action: string): PermissionRule | undefined {
  return rules.filter((r) => r.action === action || r.action === "*").filter((r) => r.resource === "*").at(-1);
}

describe("OpenCode v2.7.0 permission floor", () => {
  it.each(ROLES)("%s ends with a deny for every control-plane action", (role) => {
    const rules = compileRolePermissions(role, { extraMcpAllows: BROAD_MCP_ALLOWS });
    for (const action of CONTROL_PLANE_ACTIONS) {
      const matching = rules.filter((r) => r.action === action);
      expect(matching).toEqual([{ action, resource: "*", effect: "deny" }]);
      expect(lastRuleFor(rules, action)?.effect).toBe("deny");
    }
  });

  it.each(ROLES)("%s drops wildcard MCP allows that match built-in actions", (role) => {
    const rules = compileRolePermissions(role, { extraMcpAllows: [...BROAD_MCP_ALLOWS, "context7_*"] });
    const allowed = rules.filter((r) => r.effect === "allow").map((r) => r.action);
    for (const pattern of BROAD_MCP_ALLOWS) expect(allowed).not.toContain(pattern);
    expect(allowed).not.toContain("execute");
    expect(allowed).toContain("context7_*");
  });

  it.each(["coder", "designer"] as const)("%s keeps edit allowed while worktree_create is denied", (role) => {
    const rules = compileRolePermissions(role);
    expect(rules.some((r) => r.action === "edit" && r.effect === "allow")).toBe(true);
    expect(lastRuleFor(rules, "worktree_create")?.effect).toBe("deny");
  });

  it("keeps explorer web permissions and leaves execute to the base deny", () => {
    const rules = compileRolePermissions("explorer");
    expect(lastRuleFor(rules, "websearch")?.effect).toBe("allow");
    expect(lastRuleFor(rules, "webfetch")?.effect).toBe("allow");
    expect(lastRuleFor(rules, "execute")?.effect).toBe("deny");
  });
});

describe("OpenCode v2.7.0 explorer tool list", () => {
  it("lists websearch and not the removed webfetch tool", () => {
    const instructions = buildRoleInstructions("explorer", { outputFormat: "structured" });
    expect(instructions).toContain("read, glob, grep, list, lsp, websearch, skill");
    expect(instructions).not.toContain("webfetch");
  });
});

describe("MCP default-to-Maestro instructions", () => {
  it("routes substantial work to specialists without waiting to be asked", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-v270-"));
    const fakeDaemon = { shutdown: async () => undefined } as never;
    const { server, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v270-client", version: "1.0.0" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("default to Maestro specialists");
      expect(instructions).toContain("explorer, coder, designer, writer, architect, sentinel, vision");
      expect(instructions).toContain("WITHOUT waiting for the user to mention Maestro or AOM");
      expect(instructions).toContain("trivial single-file changes");
    } finally {
      await client.close();
      await server.close();
      await shutdown();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
