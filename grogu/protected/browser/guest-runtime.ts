import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { truncateUtf8Prefix, truncateUtf8Suffix } from "../../../src/utils/utf8-truncate.js";
import { readBrowserProcessEvidence } from "../../member-runtime/browser-process.mjs";
import {
  callGuestMcpEpisode,
  guestMcpCode,
  type GuestBrowserEpisodeRequest,
  type GuestMcpClient,
  type McpResponseParser,
} from "./guest-mcp.js";
import { createGuestPageFacade } from "./guest-page.js";
import { startGuestBrowserProxy } from "./guest-proxy.js";
import { normalizeBrowserUserAgent } from "./snapshot.js";

const nodeExecutable = "/usr/local/bin/node";
const chromiumExecutable = "/opt/chromium/chrome-linux-arm64/chrome";
const installedManifest = "/opt/member-runtime/package.json";
const installedPlaywrightVersion = "1.66.0-alpha-2026-11-18";

type InstalledSdk = {
  Client: new (info: { name: string; version: string }) => GuestMcpClient & {
    connect: (transport: unknown) => Promise<void>;
    close: () => Promise<void>;
  };
  StdioClientTransport: new (options: {
    command: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    stderr: "ignore";
  }) => { close: () => Promise<void> };
  StdioServerTransport: new () => unknown;
};

function installedTools() {
  const require = createRequire(installedManifest);
  const corePackage: { version: string } = require("playwright-core/package.json");
  const mcpPackage: { version: string } = require("@playwright/mcp/package.json");
  if (corePackage.version !== installedPlaywrightVersion || mcpPackage.version !== "0.0.86") {
    throw new Error("The pinned member MCP image is unavailable. No version fallback is allowed.");
  }
  const sdk: InstalledSdk = require("playwright-core/lib/utilsBundle");
  const { chromium }: typeof import("playwright-core") = require("playwright-core");
  const {
    tools,
  }: { tools: { parseResponse: McpResponseParser } } = require("playwright-core/lib/coreBundle");
  const mcp: {
    createConnection: (
      configuration: unknown,
      contextGetter: () => Promise<BrowserContext>,
    ) => Promise<{ connect: (transport: unknown) => Promise<void>; close: () => Promise<void> }>;
  } = require("@playwright/mcp");
  return { sdk, chromium, tools, mcp };
}

function requireGuest() {
  if (process.platform !== "linux" || !process.getuid || process.getuid() !== 10001) {
    throw new Error("This helper runs only in the nonroot member Docker job.");
  }
  if (process.version !== "v26.13.1") {
    throw new Error(
      "The pinned member Node runtime is unavailable. No version fallback is allowed.",
    );
  }
}

async function privateEndpoint(profile: string, child: ChildProcess, deadline: number) {
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("Chromium exited before its private debugging endpoint became ready.");
    }
    try {
      const [port, endpoint] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8"))
        .trim()
        .split("\n");
      if (
        port !== undefined &&
        endpoint !== undefined &&
        /^[1-9][0-9]{0,4}$/.test(port) &&
        Number(port) <= 65535 &&
        /^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint)
      ) {
        return `ws://127.0.0.1:${port}${endpoint}`;
      }
      throw new Error("Chromium returned an invalid private debugging endpoint.");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    await delay(10);
  }
  throw new Error("Chromium did not start within the browser episode deadline.");
}

const sandboxLabels = ["PID namespaces", "Network namespaces", "Seccomp-BPF sandbox"];
type SandboxRows = {
  limited: boolean;
  required: Array<{
    label: string;
    value: string | null;
    matches: number;
    malformed: boolean;
    limited: boolean;
    predicateMatch: boolean;
  }>;
};

async function sandboxFailure(
  page: Page | undefined,
  rows: SandboxRows | undefined,
  signal: AbortSignal,
) {
  const required = sandboxLabels.map((label) => {
    const row = rows?.required.find((item) => item.label === label);
    const value =
      row?.value === null || row?.value === undefined ? null : truncateUtf8Prefix(row.value, 256);
    return {
      label,
      value,
      predicateMatch: row?.predicateMatch ?? null,
      matches: row?.matches ?? null,
      malformed: row?.malformed ?? null,
      truncated: Boolean(row?.limited || (row?.value !== undefined && row.value !== value)),
      unavailable: value === null,
    };
  });
  const tableText = required
    .map((row) => `${row.label}\t${row.value ?? "[unavailable]"}`)
    .join("\n");
  const receipt = {
    stage: "sandbox-validation" as const,
    url: null as string | null,
    readyState: null as string | null,
    bodyText: null as string | null,
    bodyBytes: 0,
    bodyTruncated: false,
    tableText,
    tableBytes: Buffer.byteLength(tableText),
    required,
    captureLimited: Boolean(rows?.limited || rows?.required.some((row) => row.limited)),
    truncated: required.some((row) => row.truncated),
    unavailable: true,
    readError: false,
  };
  let interrupted: (() => void) | undefined;
  try {
    if (!page) {
      return receipt;
    }
    receipt.url = truncateUtf8Prefix(page.url(), 256);
    if (signal.aborted || !/^chrome:\/\/sandbox\/?$/.test(receipt.url)) {
      return receipt;
    }
    const aborted = new Promise<undefined>((resolve) => {
      interrupted = () => resolve(undefined);
      signal.addEventListener("abort", interrupted, { once: true });
    });
    const captured = await Promise.race([
      page.evaluate(() => {
        if (!/^chrome:\/\/sandbox\/?$/.test(location.href)) {
          return undefined;
        }
        const text = document.body?.textContent;
        return {
          url: location.href,
          readyState: document.readyState,
          text: text?.slice(0, 4_097) ?? null,
          limited: text !== null && text !== undefined && text.length > 4_097,
        };
      }),
      aborted,
    ]);
    if (!captured) {
      return receipt;
    }
    receipt.url = truncateUtf8Prefix(captured.url, 256);
    receipt.readyState = captured.readyState;
    receipt.bodyText = captured.text === null ? null : truncateUtf8Prefix(captured.text, 4_096);
    receipt.bodyBytes = Buffer.byteLength(receipt.bodyText ?? "");
    receipt.bodyTruncated = captured.limited || captured.text !== receipt.bodyText;
    receipt.captureLimited ||= captured.limited;
    receipt.truncated ||= receipt.bodyTruncated;
    receipt.unavailable = receipt.bodyText === null;
  } catch {
    // Diagnostic reads must not replace the primary sandbox refusal.
    receipt.readError = true;
  } finally {
    if (interrupted) {
      signal.removeEventListener("abort", interrupted);
    }
  }
  return receipt;
}

async function browserEvidence(
  browser: Browser,
  child: ChildProcess,
  launchArgs: string[],
  signal: AbortSignal,
  failure: { sandbox?: Awaited<ReturnType<typeof sandboxFailure>> },
) {
  const cdp = await browser.newBrowserCDPSession();
  let rawUserAgent: string;
  let product: string;
  let actualArguments: string[];
  try {
    const version = await cdp.send("Browser.getVersion");
    rawUserAgent = version.userAgent;
    product = version.product;
    const receipt = await readBrowserProcessEvidence(cdp);
    if (!child.pid || receipt.pid !== child.pid) {
      throw new Error("The debugging endpoint does not belong to the job's browser process.");
    }
    actualArguments = receipt.argv;
    if (JSON.stringify(actualArguments) !== JSON.stringify([chromiumExecutable, ...launchArgs])) {
      throw new Error("The actual browser command line does not match its owned launch receipt.");
    }
  } finally {
    await cdp.detach();
  }
  if (
    actualArguments.some(
      (argument) =>
        /^--(?:single-process|disable-dev-shm-usage)(?:=|$)/.test(argument) ||
        /AutomationControlled/.test(argument),
    )
  ) {
    throw new Error("The job browser has an unsupported sandbox, shared-memory, or identity flag.");
  }
  const manifest: { browsers: Array<{ name: string; browserVersion?: string }> } = JSON.parse(
    await readFile("/opt/member-runtime/node_modules/playwright-core/browsers.json", "utf8"),
  );
  const installed = manifest.browsers.find((entry) => entry.name === "chromium")?.browserVersion;
  if (!installed || product !== `Chrome/${installed}`) {
    throw new Error("The running browser does not match the pinned Playwright Chromium metadata.");
  }
  const context = await browser.newContext();
  let page: Page | undefined;
  let rows: SandboxRows | undefined;
  try {
    page = await context.newPage();
    await page.goto("chrome://sandbox", { timeout: 5_000 });
    rows = await page.evaluate((labels) => {
      const all = Array.from(document.querySelectorAll<HTMLTableRowElement>("#sandbox-status tr"));
      const limited = all.length > 64;
      return {
        limited,
        required: labels.map((label) => {
          const matches = all.slice(0, 64).filter((row) => row.cells[0]?.textContent === label);
          const row = matches[0];
          const value = row?.cells[1]?.textContent ?? null;
          const malformed = matches.some((item) => item.cells.length !== 2);
          return {
            label,
            value: value?.slice(0, 1_025) ?? null,
            matches: matches.length,
            malformed,
            limited: value !== null && value.length > 1_025,
            predicateMatch: !limited && matches.length === 1 && !malformed && value === "Yes",
          };
        }),
      };
    }, sandboxLabels);
    if (!rows.required.every((row) => row.predicateMatch)) {
      throw new Error("Chromium did not prove its namespace and seccomp sandbox.");
    }
  } catch (error) {
    failure.sandbox = await sandboxFailure(page, rows, signal);
    throw error;
  } finally {
    await context.close();
  }
  return {
    product,
    rawUserAgent,
    userAgent: normalizeBrowserUserAgent(rawUserAgent),
    argv: actualArguments,
    sandbox: { pidNamespaces: true, networkNamespaces: true, seccompBpf: true },
  };
}

/** Compile this module to one fixed .mjs artifact and stage it through the script broker. */
export async function runGuestBrowserEpisode(request: GuestBrowserEpisodeRequest): Promise<string> {
  requireGuest();
  if (request.version !== "member-browser-episode-v1") {
    throw new Error("Unsupported browser episode version.");
  }
  guestMcpCode(request.code);
  const now = Date.now();
  const rawDeadline = process.env.GROGU_JOB_DEADLINE_UNIX_MS;
  const jobDeadline = Number(rawDeadline);
  if (
    !rawDeadline ||
    !/^[1-9][0-9]*$/.test(rawDeadline) ||
    !Number.isSafeInteger(jobDeadline) ||
    jobDeadline - 2_000 <= now
  ) {
    throw new Error("The actual job deadline is missing, invalid, or expired.");
  }
  const deadline = Math.min(now + 58_000, jobDeadline - 2_000);
  const { sdk, chromium, tools } = installedTools();
  const jobDirectory = process.cwd();
  const scratch = path.join(jobDirectory, `.member-browser-${randomUUID()}`);
  await mkdir(scratch, { mode: 0o700 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
  const abort = () => controller.abort();
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  let browserProcess: ChildProcess | undefined;
  let browser: Browser | undefined;
  let client: InstanceType<InstalledSdk["Client"]> | undefined;
  let transport: InstanceType<InstalledSdk["StdioClientTransport"]> | undefined;
  let proxy: Awaited<ReturnType<typeof startGuestBrowserProxy>> | undefined;
  let evidenceReady = false;
  const failure: { sandbox?: Awaited<ReturnType<typeof sandboxFailure>> } = {};
  let chromiumStderr = Buffer.alloc(0);
  let chromiumStderrBytes = 0;
  let chromiumStderrComplete = false;
  let chromiumStderrReadFailed = false;
  let output: string;
  let cleanupFailure: AggregateError | undefined;
  try {
    proxy = await startGuestBrowserProxy({ signal: controller.signal, deadline });
    const profile = path.join(scratch, "profile");
    await mkdir(profile, { mode: 0o700 });
    const args = [
      "--headless=new",
      "--no-startup-window",
      `--user-data-dir=${profile}`,
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-extensions",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--renderer-process-limit=1",
      `--proxy-server=${proxy.server}`,
      "--proxy-bypass-list=<-loopback>",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-features=DnsOverHttps",
    ];
    const environment = { HOME: scratch, TMPDIR: scratch, PATH: "/usr/local/bin:/usr/bin:/bin" };
    browserProcess = spawn(chromiumExecutable, args, {
      cwd: scratch,
      env: environment,
      stdio: ["ignore", "ignore", "pipe"],
      signal: controller.signal,
    });
    browserProcess.stderr!.on("data", (chunk: Buffer) => {
      if (evidenceReady) {
        return;
      }
      chromiumStderrBytes += chunk.length;
      chromiumStderr = Buffer.from(Buffer.concat([chromiumStderr, chunk]).subarray(-4_096));
    });
    browserProcess.stderr!.once("end", () => {
      chromiumStderrComplete = true;
    });
    browserProcess.stderr!.on("error", () => {
      chromiumStderrReadFailed = true;
    });
    await new Promise<void>((resolve, reject) => {
      browserProcess!.once("spawn", resolve);
      browserProcess!.once("error", reject);
    });
    // AbortError is an expected process event during owned cancellation.
    browserProcess.on("error", (error) => {
      if (!controller.signal.aborted) {
        controller.abort(error);
      }
    });
    const endpoint = await privateEndpoint(
      profile,
      browserProcess,
      Math.min(deadline, Date.now() + 15_000),
    );
    browser = await chromium.connectOverCDP(endpoint, {
      timeout: Math.max(1, deadline - Date.now()),
    });
    const evidence = await browserEvidence(
      browser,
      browserProcess,
      args,
      controller.signal,
      failure,
    );
    evidenceReady = true;
    transport = new sdk.StdioClientTransport({
      command: nodeExecutable,
      args: [fileURLToPath(import.meta.url), "--member-mcp-server"],
      cwd: jobDirectory,
      env: {
        ...environment,
        MEMBER_BROWSER_ENDPOINT: endpoint,
        MEMBER_BROWSER_USER_AGENT: evidence.userAgent,
        MEMBER_BROWSER_DEADLINE: String(deadline),
        MEMBER_BROWSER_OUTPUT_DIR: scratch,
      },
      stderr: "ignore",
    });
    client = new sdk.Client({ name: "member-browser-episode", version: "1" });
    await client.connect(transport);
    const text = await callGuestMcpEpisode({
      client,
      parseResponse: tools.parseResponse,
      code: request.code,
      signal: controller.signal,
      deadline,
    });
    const result: { result: unknown; browser: unknown } = JSON.parse(text);
    output = JSON.stringify({
      result: result.result,
      browser: result.browser,
      evidence,
      network: proxy.outcomes,
    });
    if (Buffer.byteLength(output, "utf8") > 65_536) {
      throw new Error("The browser result and evidence exceed the 64 KiB returned-text limit.");
    }
  } catch (error) {
    const network = proxy?.outcomes ?? [];
    const denied = network.some((outcome) => outcome.status === "policy_denied");
    const decodedStderr = chromiumStderr.toString("utf8");
    const stderrTail = truncateUtf8Suffix(decodedStderr, 4_096);
    output = JSON.stringify({
      status: denied ? "blocked" : controller.signal.aborted ? "unavailable" : "failed",
      reason: denied
        ? "The job network policy denied the browser destination."
        : error instanceof Error
          ? error.message.slice(0, 1_000)
          : "The browser episode failed.",
      network,
      ...(browserProcess && !evidenceReady
        ? {
            diagnostics: {
              chromium: {
                // Snapshot before cleanup so forced termination is not reported as the cause.
                exitCode: browserProcess.exitCode,
                signalCode: browserProcess.signalCode,
                state:
                  browserProcess.exitCode !== null || browserProcess.signalCode !== null
                    ? "exited"
                    : browserProcess.pid
                      ? "running"
                      : "unavailable",
                stderrTail,
                stderrObservedBytes: chromiumStderrBytes,
                stderrTruncated:
                  chromiumStderrBytes > chromiumStderr.length || stderrTail !== decodedStderr,
                stderrComplete: chromiumStderrComplete,
                stderrReadFailed: chromiumStderrReadFailed,
              },
              ...(failure.sandbox ? { sandbox: failure.sandbox } : {}),
            },
          }
        : {}),
    });
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    controller.abort();
    const cleanup = await Promise.allSettled([
      (async () => {
        try {
          await client?.close();
        } finally {
          await transport?.close();
        }
      })(),
      (async () => {
        try {
          await browser?.close();
        } finally {
          const child = browserProcess;
          if (child?.pid && child.exitCode === null && child.signalCode === null) {
            await new Promise<void>((resolve) => {
              child.once("exit", () => resolve());
              child.kill("SIGKILL");
            });
          }
        }
      })(),
      proxy?.close(),
    ]);
    // The relay settles every job descendant before removing turn scratch.
    // Member Node code can create children that outlive the MCP process.
    const failures = cleanup.filter((result) => result.status === "rejected");
    if (failures.length) {
      cleanupFailure = new AggregateError(
        failures.map((result) => result.reason),
        "The browser episode cleanup failed.",
      );
    }
  }
  if (cleanupFailure) {
    throw cleanupFailure;
  }
  if (Buffer.byteLength(output, "utf8") > 65_536) {
    throw new Error("The browser result and diagnostics exceed the 64 KiB returned-text limit.");
  }
  return output;
}

async function serveGuestMcp() {
  requireGuest();
  const endpoint = process.env.MEMBER_BROWSER_ENDPOINT;
  const userAgent = process.env.MEMBER_BROWSER_USER_AGENT;
  const outputDir = process.env.MEMBER_BROWSER_OUTPUT_DIR;
  const deadline = Number(process.env.MEMBER_BROWSER_DEADLINE);
  if (
    !endpoint ||
    !/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint) ||
    !userAgent ||
    !outputDir ||
    path.dirname(outputDir) !== process.cwd() ||
    !/^\.member-browser-[0-9a-f-]{36}$/.test(path.basename(outputDir)) ||
    !Number.isSafeInteger(deadline) ||
    deadline <= Date.now() ||
    deadline > Date.now() + 60_000
  ) {
    throw new Error("The private browser episode configuration is missing or expired.");
  }
  const { sdk, chromium, mcp } = installedTools();
  const controller = new AbortController();
  const browser = await chromium.connectOverCDP(endpoint, {
    timeout: Math.max(1, deadline - Date.now()),
  });
  let context: BrowserContext | undefined;
  const pages = new Map<Page, ReturnType<typeof createGuestPageFacade>>();
  const server = await mcp.createConnection(
    {
      browser: { browserName: "chromium", isolated: false },
      imageResponses: "omit",
      outputDir,
      timeouts: { action: 5_000, navigation: 10_000 },
    },
    async () => {
      if (context) {
        return context;
      }
      context = await browser.newContext({
        userAgent,
        acceptDownloads: false,
        serviceWorkers: "block",
        permissions: [],
      });
      context.on("page", (page) => {
        const facade = createGuestPageFacade(page, controller.signal, deadline);
        pages.set(page, facade);
        page.once("close", () => pages.delete(page));
        Object.defineProperty(page, "memberBrowser", { value: Object.freeze(facade) });
      });
      return context;
    },
  );
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
  let cleanupFailure: AggregateError | undefined;
  process.once("SIGTERM", () => controller.abort());
  process.stdin.once("end", () => controller.abort());
  try {
    await server.connect(new sdk.StdioServerTransport());
    await new Promise<void>((resolve) => {
      if (controller.signal.aborted) {
        resolve();
        return;
      }
      controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    clearTimeout(timer);
    for (const page of pages.values()) {
      page.dispose();
    }
    const cleanup = await Promise.allSettled([server.close(), context?.close(), browser.close()]);
    const failures = cleanup.filter((result) => result.status === "rejected");
    if (failures.length) {
      cleanupFailure = new AggregateError(
        failures.map((result) => result.reason),
        "The MCP server cleanup failed.",
      );
    }
  }
  if (cleanupFailure) {
    throw cleanupFailure;
  }
}

if (
  process.argv[2] === "--member-mcp-server" &&
  process.argv[1] === fileURLToPath(import.meta.url)
) {
  await serveGuestMcp();
}
