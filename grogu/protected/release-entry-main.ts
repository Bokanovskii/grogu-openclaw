import path from "node:path";
import { root } from "../../src/infra/fs-safe.js";
import type { ProtectedHostFailureReason } from "./api-response-outcomes.js";
import { createProtectedDeploymentControl } from "./deployment-control.js";
import { parseDeploySettings, readSettingsJson } from "./deployment-settings.js";
import {
  createProtectedEntryDisclosures,
  createProtectedReleaseEntry,
  createProtectedTunnelObserver,
  inspectProtectedReleaseCustody,
} from "./release-entry.js";
import { createProtectedServer } from "./server.js";
import { createProtectedStaticClient } from "./static-client.js";
import { publishHostFailure } from "./telemetry-failure-handoff.js";

const configPath = process.argv[2];
const stateDir =
  configPath && path.isAbsolute(configPath)
    ? path.resolve(path.dirname(configPath), "../state")
    : undefined;

async function recordHostFailure(reason: ProtectedHostFailureReason) {
  if (stateDir) {
    try {
      await publishHostFailure(stateDir, reason);
    } catch {
      process.stderr.write("Protected release entry failure telemetry could not be saved.\n");
    }
  }
}

async function main() {
  const clientPath = process.argv[3];
  if (!configPath || !stateDir || !clientPath || !path.isAbsolute(clientPath)) {
    throw new Error("Select absolute release configuration and client paths.");
  }
  const { origin, filesOrigin, port } = parseDeploySettings(await readSettingsJson(configPath));
  const configDirectory = path.dirname(configPath);
  const releases = path.resolve(configDirectory, "../releases");
  const disclosures = createProtectedEntryDisclosures();
  const entry = createProtectedReleaseEntry({
    origin,
    runtimeUrl: `http://127.0.0.1:${port + 2}`,
    fetch,
    initialMaintenance: true,
    disclosures,
    releaseCustody: () =>
      inspectProtectedReleaseCustody(
        releases,
        "/var/run/ai.grogu.protected.release",
        "/Library/PrivilegedHelperTools/.ai.grogu.protected.entry-upgrade",
      ),
  });
  const client = await createProtectedStaticClient(await root(clientPath, { symlinks: "reject" }));
  const server = createProtectedServer(origin, entry.fetch, client, "entry", stateDir, filesOrigin);
  const control = await createProtectedDeploymentControl(
    path.join(configDirectory, "entry-control.sock"),
    entry.control,
    "entry",
    disclosures,
    entry.closeDisclosureAdmission,
  );
  server.on("error", () => {
    process.stderr.write("Protected release entry failed. Inspect its logs.\n");
    void recordHostFailure("entry_listener_failed").then(() => process.exit(1));
  });
  let maintenanceTimer: NodeJS.Timeout | undefined;
  let stopping = false;
  const checkTunnel = createProtectedTunnelObserver(fetch, async (reason) => {
    if (!stopping) {
      await recordHostFailure(reason);
    }
  });
  const reconcile = async () => {
    void checkTunnel();
    await entry.reconcileMaintenance(performance.now());
    if (!stopping) {
      maintenanceTimer = setTimeout(() => void reconcile(), 10_000);
      maintenanceTimer.unref();
    }
  };
  server.listen(port, "127.0.0.1", () => void reconcile());
  process.once("SIGTERM", () => {
    stopping = true;
    clearTimeout(maintenanceTimer);
    entry.stop();
    void control.close().then(() => {
      server.closeAllConnections();
      server.close(() => {
        void server.flushFailureHandoff().then(
          () => process.exit(0),
          () => {
            console.error("[protected-telemetry] failure handoff could not be saved at shutdown");
            process.exit(1);
          },
        );
      });
    });
  });
}

void main().catch(async () => {
  process.stderr.write(
    "Protected release entry startup failed. Inspect its configuration and client artifacts.\n",
  );
  await recordHostFailure("entry_start_failed");
  process.exit(1);
});
