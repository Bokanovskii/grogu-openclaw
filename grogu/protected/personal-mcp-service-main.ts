import { writeSync } from "node:fs";
import { claimPersonalMcpServiceAdmission } from "./personal-mcp-service-admission.js";
import { loadPersonalMcpServiceConfig } from "./personal-mcp-service-config.js";
import { PersonalMcpServiceError, runPersonalMcpService } from "./personal-mcp-service.js";
import { sealedSeaglassMode } from "./personal-reader-seaglass.js";

async function main(args: string[]) {
  const sealedLaunch =
    args.length === 3 &&
    args[1] === "/private/var/db/ai.grogu.personal-reader/manifest.json" &&
    args[2] === `--${sealedSeaglassMode}`;
  if ((!sealedLaunch && args.length !== 2) || args[0] !== "--config" || !args[1]) {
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
      config = await loadPersonalMcpServiceConfig(args[1], sealedLaunch);
    } catch {
      // System and JSON errors can contain private paths or configuration text.
      console.error("Personal MCP operator configuration was rejected.");
      return 78;
    }
    if (shutdown.signal.aborted) {
      return 0;
    }
    let release: Awaited<ReturnType<typeof claimPersonalMcpServiceAdmission>>;
    try {
      release = await claimPersonalMcpServiceAdmission(config);
    } catch {
      console.error("Personal MCP host admission is uncertain. Do not retry.");
      return 74;
    }
    if (!release) {
      console.error("Personal MCP host admission is active, used, or expired.");
      return 78;
    }
    let status = 0;
    try {
      await runPersonalMcpService(config.service, shutdown.signal, () => {
        console.log("personal-mcp-service ready");
      });
    } catch (error) {
      if (!(error instanceof PersonalMcpServiceError) || error.cleanupUnconfirmed) {
        // A leaked handle can keep the helper alive. Keep the claim and report before leaving.
        try {
          writeSync(process.stderr.fd, "Service cleanup was not confirmed. Do not retry.\n");
        } finally {
          process.exit(74);
        }
      }
      console.error(error.message);
      status = 69;
    }
    try {
      await release();
    } catch {
      console.error("Personal MCP host admission is uncertain. Do not retry.");
      return 74;
    }
    return status;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

process.exitCode = await main(process.argv.slice(2));
