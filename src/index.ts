import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEffectiveConfig } from "./config.js";
import { controlCenterLauncher } from "./control-center-launcher.js";
import { createMaestroServer } from "./server.js";
import { PLUGIN_VERSION } from "./version.js";

function parseArgs(argv: string[]): { dataDir: string; showHelp: boolean } {
  let dataDir = "";
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      showHelp = true;
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length).trim();
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i].trim();
    }
  }

  if (!dataDir) {
    const xdgData = process.env.XDG_DATA_HOME?.trim();
    const base = xdgData && xdgData.length > 0 ? xdgData : path.join(os.homedir(), ".local", "share");
    dataDir = path.join(base, "agy-opencode-maestro");
  }

  return { dataDir: path.resolve(dataDir), showHelp };
}

async function main(): Promise<void> {
  const { dataDir, showHelp } = parseArgs(process.argv.slice(2));
  if (showHelp) {
    process.stderr.write(`agy-opencode-maestro MCP server v${PLUGIN_VERSION}\nUsage: node server.mjs [--data-dir=<path>]\n`);
    process.exit(0);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(here, "..");

  const { server, shutdown } = createMaestroServer({
    dataDir,
    pluginRoot,
  });

  // Real CLI entry only (never createMaestroServer/unit tests): detached
  // Control Center auto-start, fire-and-forget so stdio handshake is unblocked.
  if (process.env.VITEST !== "true") {
    try {
      const cfg = loadEffectiveConfig({ dataDir });
      if (cfg.autoStartControlCenter === true) {
        void controlCenterLauncher.ensureStarted({ dataDir, pluginRoot, port: cfg.controlCenterPort, configuredPort: cfg.controlCenterPort })
          .catch(() => undefined);
      }
    } catch { /* Control Center is optional; never block MCP startup */ }
  }

  let shuttingDown = false;
  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.stdin.on("end", onSignal);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (process.env.AGY_OPENCODE_DEBUG === "1") {
    process.stderr.write(`[agy-opencode-maestro] stdio MCP server started (dataDir=${dataDir})\n`);
  }
}

void main().catch((err) => {
  process.stderr.write(`[agy-opencode-maestro] fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
