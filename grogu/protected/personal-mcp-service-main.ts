import { writeSync } from "node:fs";
import { loadPersonalMcpServiceConfig } from "./personal-mcp-service-config.js";
import { PersonalMcpServiceError, runPersonalMcpService } from "./personal-mcp-service.js";

async function main(args: string[]) {
  if (args.length !== 2 || args[0] !== "--config" || !args[1]) {
    console.error("Usage: personal-mcp-service-main.ts --config <absolute-operator-file>");
    return 64;
  }
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    let config: Awaited<ReturnType<typeof loadPersonalMcpServiceConfig>>;
    try {
      config = await loadPersonalMcpServiceConfig(args[1]);
    } catch {
      // System and JSON errors can contain private paths or configuration text.
      console.error("Personal MCP operator configuration was rejected.");
      return 78;
    }
    try {
      await runPersonalMcpService(config, shutdown.signal, () => {
        console.log("personal-mcp-service ready");
      });
      return 0;
    } catch (error) {
      if (error instanceof PersonalMcpServiceError) {
        if (error.cleanupUnconfirmed) {
          // A leaked handle can keep the helper alive. Report uncertainty before leaving.
          try {
            writeSync(process.stderr.fd, `${error.message}\n`);
          } finally {
            process.exit(74);
          }
        }
        console.error(error.message);
      } else {
        console.error("Personal MCP service failed.");
      }
      return 69;
    }
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

process.exitCode = await main(process.argv.slice(2));
