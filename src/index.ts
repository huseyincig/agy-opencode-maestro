import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

  let shuttingDown = false;
  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.stdin.on("end", () => {
    void shutdown();
  });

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
