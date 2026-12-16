import path from "node:path";
import { root } from "../../src/infra/fs-safe.js";
import { createProtectedDeploymentControl } from "./deployment-control.js";
import { parseDeploySettings, readSettingsJson } from "./deployment-settings.js";
import { createProtectedEntryDisclosures, createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedServer } from "./server.js";
import { createProtectedStaticClient } from "./static-client.js";

async function main() {
  const configPath = process.argv[2];
  const clientPath = process.argv[3];
  if (!configPath || !clientPath || !path.isAbsolute(configPath) || !path.isAbsolute(clientPath)) {
    throw new Error("Select absolute release configuration and client paths.");
  }
  const { origin, port } = parseDeploySettings(await readSettingsJson(configPath));
  const disclosures = createProtectedEntryDisclosures();
  const entry = createProtectedReleaseEntry({
    origin,
    runtimeUrl: `http://127.0.0.1:${port + 2}`,
    fetch,
    initialMaintenance: true,
    disclosures,
  });
  const client = await createProtectedStaticClient(await root(clientPath, { symlinks: "reject" }));
  const stateDir = path.resolve(path.dirname(configPath), "../state");
  const server = createProtectedServer(origin, entry.fetch, client, "entry", stateDir);
  const control = await createProtectedDeploymentControl(
    path.join(path.dirname(configPath), "entry-control.sock"),
    entry.control,
    "entry",
    disclosures,
    entry.closeDisclosureAdmission,
  );
  server.on("error", () => {
    process.stderr.write("Protected release entry failed. Inspect its logs.\n");
    process.exit(1);
  });
  server.listen(port, "127.0.0.1");
  process.once("SIGTERM", () => {
    entry.stop();
    void control.close().then(() => {
      server.closeAllConnections();
      server.close(() => process.exit(0));
    });
  });
}

void main().catch(() => {
  process.stderr.write(
    "Protected release entry startup failed. Inspect its configuration and client artifacts.\n",
  );
  process.exit(1);
});
