// ClawHub Fixture Server tests cover the local package fixture HTTP contract.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkClawHubPackageTrust } from "../../src/infra/clawhub-install-trust.js";
import { createPluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import { bindPluginInstanceModuleLoader } from "../../src/plugins/plugin-instance-module-loader.js";
import { PluginInstance } from "../../src/plugins/plugin-instance.js";
import { withinTest } from "../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const SCRIPT_PATH = path.resolve("scripts/e2e/lib/clawhub-fixture-server.cjs");
const PACKAGE_NAME = "@openclaw/kitchen-sink";
const PLUGINS_PACKAGE_NAME = "@openclaw/plugin-e2e-fixture";
const PACKAGE_PATH = `/api/v1/packages/${encodeURIComponent(PACKAGE_NAME)}`;
const KITCHEN_SINK_VERSION = "0.2.5";
const servers: ChildProcess[] = [];

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.unstubAllGlobals();
    // Keep startup records and artifacts alive until every fixture process has exited.
    await Promise.all(servers.splice(0).map(stopServer));
    cleanup();
  }),
);

function collectStream(stream: NodeJS.ReadableStream) {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text += chunk;
  });
  return () => text;
}

async function stopServer(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  child.kill("SIGTERM");
  await exited;
}

async function startFixtureServer(
  profile: string,
  signal: AbortSignal,
  args: string[] = [],
  cwd = process.cwd(),
) {
  const root = tempDirs.make("openclaw-clawhub-fixture-server-");
  const portFile = path.join(root, "port");
  const child = spawn(process.execPath, [SCRIPT_PATH, profile, portFile, ...args], {
    cwd,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const readStdout = collectStream(expectDefined(child.stdout, "fixture stdout pipe"));
  const readStderr = collectStream(expectDefined(child.stderr, "fixture stderr pipe"));
  servers.push(child);

  // The fixture publishes its port only after listen and the synchronous port-file write.
  let onMessage: (message: unknown) => void = () => {};
  let onClose = () => {};
  let onError: (error: Error) => void = () => {};
  const ready = new Promise<number>((resolve, reject) => {
    onMessage = (message) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "port" in message &&
        typeof message.port === "number" &&
        Number.isInteger(message.port) &&
        message.port > 0
      ) {
        resolve(message.port);
      }
    };
    onClose = () =>
      reject(
        new Error(`fixture server exited early: stdout=${readStdout()} stderr=${readStderr()}`),
      );
    onError = reject;
    child.on("message", onMessage);
    child.once("close", onClose);
    child.once("error", onError);
  });
  try {
    const port = await withinTest(ready, signal);
    expect(Number(readFileSync(portFile, "utf8"))).toBe(port);
    return { baseUrl: `http://127.0.0.1:${port}` };
  } finally {
    child.off("message", onMessage);
    child.off("close", onClose);
    child.off("error", onError);
  }
}

async function fetchJson(baseUrl: string, requestPath: string) {
  const response = await fetch(`${baseUrl}${requestPath}`);
  expect(response.status).toBe(200);
  return response.json();
}

function runPrepublishAssertion(
  baseUrl?: string,
  packageName?: string,
  version?: string,
  securityMode?: "required" | "absent",
  cwd = process.cwd(),
  attempts?: number | "complete",
  minimumAttempts?: number,
  env = process.env,
) {
  return spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      "assert-prepublish-requests",
      baseUrl ?? "",
      packageName ?? "",
      version ?? "",
      ...(securityMode || attempts ? [securityMode ?? "required"] : []),
      ...(attempts ? [String(attempts)] : []),
      ...(minimumAttempts ? [String(minimumAttempts)] : []),
    ],
    { cwd, encoding: "utf8", env: { ...env } },
  );
}

function runNoRequestsAssertion(baseUrl?: string, cwd = process.cwd(), env = process.env) {
  return spawnSync(process.execPath, [SCRIPT_PATH, "assert-no-requests", baseUrl ?? ""], {
    cwd,
    encoding: "utf8",
    env: { ...env },
  });
}

describe("ClawHub fixture server", () => {
  it.for([
    ["plugins", "0.1.0", PLUGINS_PACKAGE_NAME],
    ["kitchen-sink-plugin", KITCHEN_SINK_VERSION, PACKAGE_NAME],
    ["catalog-search", "0.1.0", PACKAGE_NAME],
  ] as const)(
    "serves an accepted install audit for the %s profile",
    async ([profile, version, packageName], { signal }) => {
      const { baseUrl } = await startFixtureServer(profile, signal);
      const auditMessages: string[] = [];
      const trust = await checkClawHubPackageTrust({
        subject: { kind: "plugin", packageName },
        version,
        baseUrl,
        mode: "update",
        logger: { info: (message) => auditMessages.push(message) },
      });

      expect(trust.ok).toBe(true);
      expect(auditMessages).toHaveLength(1);
      expect(auditMessages[0]).toContain("Outcome: Safe");
      expect(auditMessages[0]).toContain("No security concerns found in the fixture release.");
      const packagePath = `/api/v1/packages/${encodeURIComponent(packageName)}`;
      expect(auditMessages[0]).toContain(`${baseUrl}${packagePath}/versions/${version}/security`);
    },
  );

  it("serves package metadata and npm-pack artifacts for kitchen-sink fixtures", async ({
    signal,
  }) => {
    const { baseUrl } = await startFixtureServer("kitchen-sink-plugin", signal);

    const packageDetail = await fetchJson(baseUrl, PACKAGE_PATH);
    expect(packageDetail.package.name).toBe(PACKAGE_NAME);
    expect(packageDetail.package.latestVersion).toBe(KITCHEN_SINK_VERSION);
    expect(packageDetail.package.artifact.format).toBe("tgz");

    const versionDetail = await fetchJson(
      baseUrl,
      `${PACKAGE_PATH}/versions/${KITCHEN_SINK_VERSION}/artifact`,
    );
    expect(versionDetail.artifact).toMatchObject({
      artifactKind: "npm-pack",
      packageName: PACKAGE_NAME,
      source: "clawhub",
      version: KITCHEN_SINK_VERSION,
    });

    const artifactResponse = await fetch(
      `${baseUrl}${PACKAGE_PATH}/versions/${KITCHEN_SINK_VERSION}/artifact/download`,
    );
    expect(artifactResponse.status).toBe(200);
    expect(artifactResponse.headers.get("x-clawhub-artifact-type")).toBe("npm-pack-tarball");
    expect(artifactResponse.headers.get("x-clawhub-artifact-sha256")).toMatch(/^[a-f0-9]{64}$/u);
    expect(Buffer.from(await artifactResponse.arrayBuffer()).length).toBeGreaterThan(100);

    const missingResponse = await fetch(`${baseUrl}/missing`);
    expect(missingResponse.status).toBe(404);
    const methodResponse = await fetch(`${baseUrl}${PACKAGE_PATH}`, { method: "POST" });
    expect(methodResponse.status).toBe(405);
  });

  it.for(["local", "parent-fallback"] as const)(
    "loads the captured kitchen-sink artifact with a %s dependency",
    async (dependencyPlacement, { signal }) => {
      const { baseUrl } = await startFixtureServer("kitchen-sink-plugin", signal);
      const response = await fetch(
        `${baseUrl}${PACKAGE_PATH}/versions/${KITCHEN_SINK_VERSION}/artifact/download`,
      );
      expect(response.status).toBe(200);
      const root = tempDirs.make("kitchen-sink-captured-dependency-");
      const archive = path.join(root, "fixture.tgz");
      writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
      execFileSync("tar", ["-xzf", archive, "-C", root]);
      const writeFixtureFile = (relative: string, content: string) => {
        const file = path.join(root, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
      };
      const dependencyManifest = '{"name":"is-number","version":"7.0.0","main":"index.js"}';
      // Only local fixture files: accidentally borrowing the parent's dependency must fail.
      writeFixtureFile("node_modules/is-number/package.json", dependencyManifest);
      writeFixtureFile(
        "node_modules/is-number/index.js",
        'throw new Error("host dependency fallback executed");',
      );
      if (dependencyPlacement === "local") {
        writeFixtureFile("package/node_modules/is-number/package.json", dependencyManifest);
        writeFixtureFile(
          "package/node_modules/is-number/index.js",
          "module.exports = value => value === 42;",
        );
      }
      // Keep the real generated plugin and instance loader; only the SDK entry factory is inert.
      const host = path.join(root, "sdk-host");
      writeFixtureFile(
        "sdk-host/package.json",
        JSON.stringify({
          name: "openclaw",
          type: "module",
          bin: { openclaw: "./openclaw.mjs" },
          exports: { "./plugin-sdk/plugin-entry": "./dist/plugin-sdk/plugin-entry.js" },
        }),
      );
      writeFixtureFile("sdk-host/openclaw.mjs", "export {};\n");
      writeFixtureFile(
        "sdk-host/dist/plugin-sdk/plugin-entry.js",
        "export const definePluginEntry = entry => entry;\n",
      );
      mkdirSync(path.join(host, "src"));
      mkdirSync(path.join(host, "extensions"));
      const pluginRoot = path.join(root, "package");
      const source = path.join(pluginRoot, "index.js");
      expect(JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8"))).toMatchObject(
        {
          version: KITCHEN_SINK_VERSION,
          dependencies: { "is-number": "7.0.0" },
        },
      );
      const instance = new PluginInstance("openclaw-kitchen-sink-fixture");
      try {
        withPluginCache(createPluginCache(), () =>
          bindPluginInstanceModuleLoader({
            instance,
            origin: "config",
            source,
            rootDir: pluginRoot,
            devSourceRoot: host,
          }),
        );
        if (dependencyPlacement === "parent-fallback") {
          expect(() => instance.loadModule(source)).toThrow("host dependency fallback executed");
          return;
        }
        // Captured bytes must survive changes to the installed dependency.
        writeFixtureFile(
          "package/node_modules/is-number/index.js",
          'throw new Error("uncaptured dependency executed");',
        );
        const api = {
          registerProvider: vi.fn<(provider: { id: string }) => void>(),
          registerContextEngine: vi.fn<(id: string) => void>(),
          registerChannel: vi.fn<(channel: { plugin: { id: string } }) => void>(),
        };
        const loaded = instance.loadModule(source) as {
          default: { register: (registration: typeof api) => void };
        };
        loaded.default.register(api);
        expect(api.registerProvider.mock.calls.map(([provider]) => provider.id)).toEqual([
          "kitchen-sink-provider",
        ]);
        expect(api.registerContextEngine.mock.calls.map(([id]) => id)).toEqual([
          "openclaw-kitchen-sink-fixture",
        ]);
        expect(api.registerChannel.mock.calls.map(([channel]) => channel.plugin.id)).toEqual([
          "kitchen-sink-channel",
        ]);
      } finally {
        await instance.dispose();
      }
    },
  );

  it("rejects missing startup arguments before binding a fixture server", () => {
    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "usage: clawhub-fixture-server.cjs <catalog-search|kitchen-sink-plugin|plugins|prepublish-artifacts> <port-file> [manifest-file]",
    );
    const assertion = runPrepublishAssertion();
    expect(assertion.status).toBe(1);
    expect(assertion.stderr).toContain(
      "assert-prepublish-requests requires <base-url> <package-name> <version>",
    );
    const emptyAssertion = runNoRequestsAssertion();
    expect(emptyAssertion.status).toBe(1);
    expect(emptyAssertion.stderr).toContain("assert-no-requests requires <base-url>");
  });

  it("serves exact prepublish tarballs through the ClawHub artifact contract", async ({
    signal,
  }) => {
    const root = tempDirs.make("openclaw-clawhub-prepublish-");
    const isolatedCwd = tempDirs.make("openclaw-clawhub-isolated-");
    const packageDir = path.join(root, "package");
    const tarball = "openclaw-whatsapp-2026.8.1-beta.1.tgz";
    const tarballPath = path.join(root, tarball);
    const version = "2026.8.1-beta.1";
    mkdirSync(packageDir);
    writeFileSync(
      path.join(packageDir, "package.json"),
      `${JSON.stringify({ name: "@openclaw/whatsapp", version, openclaw: { extensions: ["./index.js"] } })}\n`,
    );
    writeFileSync(
      path.join(packageDir, "openclaw.plugin.json"),
      `${JSON.stringify({ id: "whatsapp", configSchema: { type: "object" } })}\n`,
    );
    execFileSync("tar", ["-czf", tarballPath, "-C", root, "package"]);
    const archive = readFileSync(tarballPath);
    const sha256 = createHash("sha256").update(archive).digest("hex");
    const npmIntegrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
    const npmShasum = createHash("sha1").update(archive).digest("hex");
    const coreRoot = path.join(root, "core");
    mkdirSync(path.join(coreRoot, "package"), { recursive: true });
    writeFileSync(
      path.join(coreRoot, "package", "package.json"),
      JSON.stringify({ name: "@openclaw/ai", version }),
    );
    const coreTarball = "openclaw-ai.tgz";
    execFileSync("tar", ["-czf", path.join(root, coreTarball), "-C", coreRoot, "package"]);
    const coreSha256 = createHash("sha256")
      .update(readFileSync(path.join(root, coreTarball)))
      .digest("hex");
    const manifestPath = path.join(root, "prepublish-plugin-registry.json");
    writeFileSync(
      manifestPath,
      `${JSON.stringify({
        packages: [
          { name: "@openclaw/ai", version, tarball: coreTarball, sha256: coreSha256 },
          { name: "@openclaw/whatsapp", version, tarball, sha256 },
        ],
      })}\n`,
    );

    const { baseUrl } = await startFixtureServer(
      "prepublish-artifacts",
      signal,
      [manifestPath],
      isolatedCwd,
    );
    expect(runNoRequestsAssertion(baseUrl, isolatedCwd).status).toBe(0);
    expect(
      runPrepublishAssertion(
        baseUrl,
        "@openclaw/whatsapp",
        version,
        "required",
        isolatedCwd,
        "complete",
      ).status,
    ).toBe(1);
    const whatsappPath = `/api/v1/packages/${encodeURIComponent("@openclaw/whatsapp")}`;
    const detail = await fetchJson(baseUrl, whatsappPath);
    expect(detail.package).toMatchObject({
      latestVersion: version,
      runtimeId: "whatsapp",
      tags: { beta: version, latest: version },
    });
    const artifact = await fetchJson(baseUrl, `${whatsappPath}/versions/${version}/artifact`);
    expect(artifact.artifact).toMatchObject({
      artifactKind: "npm-pack",
      artifactSha256: sha256,
    });
    const securityUrl = `${baseUrl}${whatsappPath}/versions/${version}/security`;
    const fetchImpl = globalThis.fetch;
    let security: unknown;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await fetchImpl(input, init);
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === securityUrl) {
        security = await response.clone().json();
      }
      return response;
    });
    const auditMessages: string[] = [];
    const trust = await checkClawHubPackageTrust({
      subject: { kind: "plugin", packageName: "@openclaw/whatsapp" },
      version,
      baseUrl,
      mode: "update",
      logger: { info: (message) => auditMessages.push(message) },
    });
    expect(security).toEqual({
      package: {
        name: "@openclaw/whatsapp",
        displayName: "@openclaw/whatsapp",
        family: "code-plugin",
      },
      release: {
        releaseId: `fixture:@openclaw/whatsapp@${version}`,
        version,
        artifactKind: "npm-pack",
        artifactSha256: sha256,
        npmIntegrity,
        npmShasum,
        npmTarballName: tarball,
        createdAt: 0,
      },
      overview: "No security concerns found in the fixture release.",
      securityAuditUrl: securityUrl,
      trust: {
        scanStatus: "clean",
        moderationState: null,
        blockedFromDownload: false,
        reasons: [],
        pending: false,
        stale: false,
      },
    });
    expect(auditMessages).toHaveLength(1);
    expect(auditMessages[0]).toContain("ClawHub Security Audit");
    expect(auditMessages[0]).toContain("Outcome: Safe");
    expect(auditMessages[0]).toContain("No security concerns found in the fixture release.");
    expect(auditMessages[0]).toContain("Details:");
    expect(auditMessages[0]).toContain(securityUrl);
    expect(trust).toEqual({
      ok: true,
      trustInstallRecordFields: {
        clawhubTrustDisposition: "clean",
        clawhubTrustScanStatus: "clean",
        clawhubTrustCheckedAt: expect.any(String),
      },
    });
    const download = await fetch(`${baseUrl}${whatsappPath}/versions/${version}/artifact/download`);
    expect(download.headers.get("x-clawhub-artifact-sha256")).toBe(sha256);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(archive);
    expect((await fetchJson(baseUrl, "/__fixture__/requests")).requests).toEqual([
      `GET ${whatsappPath}`,
      `GET ${whatsappPath}/versions/${version}/artifact`,
      `GET ${whatsappPath}/versions/${version}/security`,
      `GET ${whatsappPath}/versions/${version}/artifact/download`,
    ]);
    expect(
      runPrepublishAssertion(baseUrl, "@openclaw/whatsapp", version, undefined, isolatedCwd).status,
    ).toBe(0);
    const completeWithMinimum = runPrepublishAssertion(
      baseUrl,
      "@openclaw/whatsapp",
      version,
      "required",
      isolatedCwd,
      "complete",
      2,
    );
    expect(completeWithMinimum.status).toBe(1);
    expect(completeWithMinimum.stderr).toContain(
      "expected 2-16 complete ClawHub artifact audit sequences",
    );
    const unexpectedStartupRequest = runNoRequestsAssertion(baseUrl, isolatedCwd);
    expect(unexpectedStartupRequest.status).toBe(1);
    expect(unexpectedStartupRequest.stderr).toContain("unexpected ClawHub fixture requests");
    const completeRequestPaths = [
      whatsappPath,
      `${whatsappPath}/versions/${version}/artifact`,
      `${whatsappPath}/versions/${version}/security`,
      `${whatsappPath}/versions/${version}/artifact/download`,
    ];
    for (const requestPath of completeRequestPaths) {
      const response = await fetch(`${baseUrl}${requestPath}`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect(
      runPrepublishAssertion(baseUrl, "@openclaw/whatsapp", version, "required", isolatedCwd, 2)
        .status,
    ).toBe(0);
    for (let attempt = 2; attempt < 4; attempt += 1) {
      for (const requestPath of completeRequestPaths) {
        const response = await fetch(`${baseUrl}${requestPath}`);
        expect(response.status).toBe(200);
        await response.arrayBuffer();
      }
    }
    expect(runPrepublishAssertion(baseUrl, "@openclaw/whatsapp", version).status).toBe(1);
    const complete = runPrepublishAssertion(
      baseUrl,
      "@openclaw/whatsapp",
      version,
      "required",
      isolatedCwd,
      "complete",
      2,
    );
    expect(complete.status, complete.stderr).toBe(0);
    expect(complete.stdout).toContain("Verified 4 complete ClawHub artifact audit sequence(s).");

    expect((await fetch(`${baseUrl}${whatsappPath}`)).status).toBe(200);
    const partial = runPrepublishAssertion(
      baseUrl,
      "@openclaw/whatsapp",
      version,
      "required",
      isolatedCwd,
      "complete",
      2,
    );
    expect(partial.status).toBe(1);

    expect((await fetch(`${baseUrl}/api/v1/packages/%40openclaw%2Fforeign`)).status).toBe(404);
    for (const requestPath of completeRequestPaths.slice(1, 3)) {
      expect((await fetch(`${baseUrl}${requestPath}`)).status).toBe(200);
    }
    const foreign = runPrepublishAssertion(
      baseUrl,
      "@openclaw/whatsapp",
      version,
      "required",
      isolatedCwd,
      "complete",
      2,
    );
    expect(foreign.status).toBe(1);
    expect(foreign.stderr).toContain("unexpected ClawHub fixture requests");

    const { baseUrl: maximumBaseUrl } = await startFixtureServer(
      "prepublish-artifacts",
      signal,
      [manifestPath],
      isolatedCwd,
    );
    for (let attempt = 0; attempt < 17; attempt += 1) {
      for (const requestPath of completeRequestPaths) {
        const response = await fetch(`${maximumBaseUrl}${requestPath}`);
        expect(response.status).toBe(200);
        await response.arrayBuffer();
      }
    }
    const aboveMaximum = runPrepublishAssertion(
      maximumBaseUrl,
      "@openclaw/whatsapp",
      version,
      "required",
      isolatedCwd,
      "complete",
      2,
    );
    expect(aboveMaximum.status).toBe(1);
    expect(aboveMaximum.stderr).toContain(
      "expected 2-16 complete ClawHub artifact audit sequences",
    );
    expect((await fetch(`${baseUrl}/api/v1/packages/%40openclaw%2Fai`)).status).toBe(404);
  });

  it("serves separate plugin-family and skill search fixtures", async ({ signal }) => {
    const { baseUrl } = await startFixtureServer("catalog-search", signal);

    const codePlugins = await fetchJson(
      baseUrl,
      "/api/v1/packages/search?q=calendar&family=code-plugin&limit=5",
    );
    expect(codePlugins.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          score: 4,
          package: expect.objectContaining({
            name: "@acme/calendar",
            family: "code-plugin",
          }),
        }),
      ]),
    );

    const bundlePlugins = await fetchJson(
      baseUrl,
      "/api/v1/packages/search?q=calendar&family=bundle-plugin&limit=5",
    );
    expect(bundlePlugins.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          score: 12,
          package: expect.objectContaining({
            name: "@acme/calendar",
            family: "bundle-plugin",
          }),
        }),
      ]),
    );

    const skills = await fetchJson(baseUrl, "/api/v1/search?q=calendar&limit=5");
    expect(skills.results).toEqual([
      expect.objectContaining({
        score: 99,
        slug: "calendar-skill",
      }),
    ]);

    const empty = await fetchJson(
      baseUrl,
      "/api/v1/packages/search?q=empty&family=code-plugin&limit=5",
    );
    expect(empty).toEqual({ results: [] });

    const unavailable = await fetch(
      `${baseUrl}/api/v1/packages/search?q=unavailable&family=code-plugin&limit=5`,
    );
    expect(unavailable.status).toBe(503);
    await expect(unavailable.json()).resolves.toEqual({ error: "catalog unavailable" });
  });
});
