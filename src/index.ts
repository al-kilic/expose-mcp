import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseConfig } from "./config.js";
import { createExposeMcpServer, SERVER_VERSION } from "./server.js";

function logStderr(msg: string): void {
  process.stderr.write(`[expose-mcp] ${msg}\n`);
}

function printHelp(): void {
  const help = `expose-mcp v${SERVER_VERSION}

Usage:
  expose-mcp --folder <path> [options]

Options:
  --folder, -f <path>           Photo library folder (one folder in Free edition)
  --permission <mode>           read-only (default) or can-change
  --allow-changes               Shortcut for --permission can-change
  --read-only                   Shortcut for --permission read-only
  --edit-existing-sidecars      Allow merging into existing non-expose-mcp .xmp sidecars
  --trip-gap-hours <hours>      Date-gap trip threshold for flat folders (default 36, range 6-720)
  --data-dir <path>             Override local index/cache directory
  --help, -h                    Show this help message
  --version, -v                 Show version
`;
  process.stderr.write(help);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    process.exit(0);
  }

  let config;
  try {
    config = parseConfig(argv, process.env);
  } catch (err) {
    logStderr(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const runtime = await createExposeMcpServer(config);
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    await runtime.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await runtime.server.connect(transport);
  logStderr(
    `ready v${SERVER_VERSION} (root="${runtime.ctx.indexer.getCanonicalRoot()}", mode=${config.permission}, db=${runtime.db.engine})`
  );
}

main().catch((err) => {
  logStderr(`fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});
