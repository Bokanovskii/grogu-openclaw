import { randomUUID } from "node:crypto";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Request,
  type Response,
} from "playwright-core";
import {
  resolvePinnedHostnameWithPolicy,
  SsrFBlockedError,
  type LookupFn,
  type SsrFPolicy,
} from "../../../src/infra/net/ssrf.js";
import {
  isAlcoveBrowserSnapshotParameters,
  type AlcoveBrowserBindings,
  type AlcoveBrowserPage,
  type AlcoveBrowserResult,
} from "../alcove-browser/contract.js";
import { egressRefusalHeader, startEgressProxy, type EgressProxy } from "./egress-proxy.js";

const maxSessions = 4;
const snapshotMaxChars = 20_000;
const captureMaxChars = 1_000_000;
const readinessTimeoutMs = 5_000;
const navigationTimeoutMs = 20_000;
const snapshotTimeoutMs = 10_000;
const idleBrowserCloseMs = 60_000;
const redactedRoles = "textbox|searchbox|combobox|spinbutton";
const fieldLine = new RegExp(
  `^(\\s*)(- (?:${redactedRoles})(?: "(?:[^"\\\\]|\\\\.)*")?(?: \\[[^\\]]*\\])*)(:.*)?$`,
);

/**
 * Removes typed form values (including passwords and one-time codes) from an AI
 * snapshot. Page fields are never modified; only the text returned to the model is.
 */
export function redactSnapshot(snapshot: string): string {
  const output: string[] = [];
  let blockIndent: number | undefined;
  for (const line of snapshot.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== undefined) {
      if (line.trim() === "" || indent > blockIndent) {
        continue;
      }
      blockIndent = undefined;
    }
    const match = fieldLine.exec(line);
    const value = match?.[3];
    if (!match || value === undefined || value === ":") {
      output.push(line);
      continue;
    }
    output.push(`${match[1]}${match[2]}: [redacted]`);
    if (/^:\s*[|>][-+0-9]*\s*$/.test(value)) {
      blockIndent = indent;
    }
  }
  return output.join("\n");
}

function parseNavigationUrl(raw: string): URL | string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Use an absolute http or https URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "Only http and https pages can be opened.";
  }
  if (url.username || url.password) {
    return "URLs with embedded credentials are not allowed.";
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) {
    return "Only standard web ports are allowed.";
  }
  return url;
}

export type ProtectedBrowserSession = {
  bindings: AlcoveBrowserBindings;
  close: () => Promise<void>;
};

export type ProtectedBrowserBroker = {
  openSession: (input: { signal: AbortSignal }) => ProtectedBrowserSession;
  shutdown: () => Promise<void>;
};

type Runtime = { browser: Browser; proxy: EgressProxy; userAgent: string };
type NavigationResult = number | Exclude<AlcoveBrowserResult, { status: "ok" }>;
type PageActivity = { pending: Set<Request>; changedAt: number; wake?: () => void };

function pageFailure(message: string): Exclude<AlcoveBrowserResult, { status: "ok" }> {
  return /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY|ERR_HTTP_RESPONSE_CODE_FAILURE/.test(message)
    ? { status: "blocked", reason: "That address is not reachable from Alcove." }
    : { status: "failed", reason: "The page could not be loaded." };
}

export function createProtectedBrowserBroker(
  options: {
    policy?: SsrFPolicy;
    lookupFn?: LookupFn;
    executablePath?: string;
  } = {},
): ProtectedBrowserBroker {
  let runtime: Promise<Runtime> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let closed = false;
  let slots = 0;

  const stopRuntime = async () => {
    const current = runtime;
    runtime = undefined;
    const resolved = await current?.catch(() => undefined);
    await resolved?.browser.close().catch(() => undefined);
    await resolved?.proxy.close().catch(() => undefined);
  };
  const scheduleIdleClose = () => {
    clearTimeout(idleTimer);
    if (slots === 0 && runtime) {
      idleTimer = setTimeout(() => void stopRuntime(), idleBrowserCloseMs);
      idleTimer.unref();
    }
  };
  const ensureRuntime = () => {
    clearTimeout(idleTimer);
    runtime ??= (async () => {
      const proxy = await startEgressProxy({
        policy: options.policy,
        lookupFn: options.lookupFn,
      });
      let browser: Browser | undefined;
      try {
        const env: Record<string, string> = {};
        for (const name of ["HOME", "PATH", "TMPDIR"] as const) {
          const value = process.env[name];
          if (value) {
            env[name] = value;
          }
        }
        browser = await chromium.launch({
          headless: true,
          ...(options.executablePath ? { executablePath: options.executablePath } : {}),
          env,
          proxy: { server: proxy.server, username: proxy.username, password: proxy.password },
          args: [
            // Chromium bypasses proxies for loopback unless this removes the implicit rule.
            "--proxy-bypass-list=<-loopback>",
            "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--disable-breakpad",
            "--disable-crash-reporter",
            "--disable-features=DnsOverHttps",
          ],
        });
        const devtools = await browser.newBrowserCDPSession();
        let userAgent: string;
        try {
          const version = await devtools.send("Browser.getVersion");
          userAgent = version.userAgent.replace("HeadlessChrome/", "Chrome/");
        } finally {
          await devtools.detach();
        }
        const started = { browser, proxy, userAgent };
        browser.once("disconnected", () => {
          void proxy.close().catch(() => undefined);
          void runtime?.then((current) => {
            if (current === started) {
              runtime = undefined;
            }
          });
        });
        return started;
      } catch (error) {
        await browser?.close().catch(() => undefined);
        await proxy.close().catch(() => undefined);
        throw error;
      }
    })();
    const current = runtime;
    current.catch(() => {
      if (runtime === current) {
        runtime = undefined;
      }
    });
    return current;
  };

  return {
    openSession({ signal }) {
      let context: BrowserContext | undefined;
      let page: Page | undefined;
      let opening: Promise<Page> | undefined;
      let sessionClosed = false;
      let queue: Promise<unknown> = Promise.resolve();
      let navigationRevision = 0;
      let capture: { id: string; page: Page; result: AlcoveBrowserPage; text: string } | undefined;
      const navigationResults = new WeakMap<Page, NavigationResult>();
      const pageActivity = new WeakMap<Page, PageActivity>();
      const recordResponse = (target: Page, response: Response) => {
        const request = response.request();
        if (!request.isNavigationRequest() || request.frame() !== target.mainFrame()) {
          return;
        }
        capture = undefined;
        navigationRevision += 1;
        const httpStatus = response.status();
        const url = response.url();
        let result: NavigationResult = httpStatus;
        if (
          httpStatus === 403 &&
          new URL(url).protocol === "http:" &&
          response.headers()[egressRefusalHeader] === "1"
        ) {
          result = {
            status: "blocked",
            reason: "Private and local network addresses or nonstandard ports are not allowed.",
            url,
            httpStatus,
          };
        } else if (httpStatus === 401 || httpStatus === 403) {
          result = {
            status: "blocked",
            reason: `The site refused access (HTTP ${httpStatus}).`,
            url,
            httpStatus,
          };
        } else if (httpStatus === 429) {
          result = {
            status: "rate_limited",
            reason: "The site rate limited this browser (HTTP 429). Try later.",
            url,
            httpStatus,
          };
        } else if (httpStatus >= 400) {
          result = {
            status: "failed",
            reason: `The site returned an HTTP error (${httpStatus}).`,
            url,
            httpStatus,
          };
        }
        navigationResults.set(target, result);
      };

      let holdsSlot = false;
      const close = async () => {
        sessionClosed = true;
        capture = undefined;
        signal.removeEventListener("abort", onAbort);
        await opening?.catch(() => undefined);
        const current = context;
        context = undefined;
        page = undefined;
        if (holdsSlot) {
          holdsSlot = false;
          slots -= 1;
        }
        await current?.close().catch(() => undefined);
        scheduleIdleClose();
      };
      const onAbort = () => void close();
      signal.addEventListener("abort", onAbort, { once: true });
      const currentPage = async (): Promise<Page> => {
        if (page && !page.isClosed()) {
          return page;
        }
        opening ??= (async () => {
          if (closed || sessionClosed) {
            throw new Error("closed");
          }
          if (!holdsSlot) {
            if (slots >= maxSessions) {
              throw new Error("busy");
            }
            slots += 1;
            holdsSlot = true;
          }
          // A closed tab (page script or browser crash) gets a fresh context, never a reused one.
          const stale = context;
          context = undefined;
          page = undefined;
          capture = undefined;
          await stale?.close().catch(() => undefined);
          const { browser, userAgent } = await ensureRuntime();
          context = await browser.newContext({
            userAgent,
            acceptDownloads: false,
            serviceWorkers: "block",
            permissions: [],
            viewport: { width: 1280, height: 800 },
          });
          const created = context;
          if (closed || sessionClosed) {
            throw new Error("closed");
          }
          created.setDefaultNavigationTimeout(navigationTimeoutMs);
          created.setDefaultTimeout(snapshotTimeoutMs);
          const opened = await created.newPage();
          const activity: PageActivity = { pending: new Set(), changedAt: Date.now() };
          pageActivity.set(opened, activity);
          const finished = (request: Request) => {
            if (activity.pending.delete(request)) {
              activity.changedAt = Date.now();
              activity.wake?.();
            }
          };
          opened.on("request", (request) => {
            activity.pending.add(request);
            activity.changedAt = Date.now();
            activity.wake?.();
            if (request.isNavigationRequest() && request.frame() === opened.mainFrame()) {
              capture = undefined;
              navigationRevision += 1;
            }
          });
          opened.on("requestfinished", finished);
          opened.on("response", (response) => {
            // Open subscriptions do not finish; their later DOM changes still affect readiness.
            if (["eventsource", "websocket"].includes(response.request().resourceType())) {
              finished(response.request());
            }
            recordResponse(opened, response);
          });
          opened.on("requestfailed", (request) => {
            finished(request);
            if (request.isNavigationRequest() && request.frame() === opened.mainFrame()) {
              capture = undefined;
              navigationRevision += 1;
              navigationResults.set(opened, pageFailure(request.failure()?.errorText ?? ""));
            }
          });
          opened.on("framenavigated", (frame) => {
            if (frame === opened.mainFrame()) {
              capture = undefined;
              navigationRevision += 1;
            }
          });
          // One tab per session; popups and new windows are closed immediately.
          created.on("page", (extra) => {
            if (extra !== opened) {
              void extra.close().catch(() => undefined);
            }
          });
          opened.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
          page = opened;
          return opened;
        })();
        try {
          return await opening;
        } finally {
          opening = undefined;
        }
      };
      const waitForNetworkQuiet = async (target: Page, until: number): Promise<boolean> => {
        const activity = pageActivity.get(target);
        if (!activity) {
          throw new Error("The page has no request activity owner.");
        }
        while (Date.now() < until && !signal.aborted && !target.isClosed()) {
          const quiet = Math.max(0, 500 - (Date.now() - activity.changedAt));
          if (activity.pending.size === 0 && quiet === 0) {
            return true;
          }
          const waiting = Promise.withResolvers<void>();
          const wake = () => waiting.resolve();
          activity.wake = wake;
          signal.addEventListener("abort", wake, { once: true });
          target.once("close", wake);
          const remaining = until - Date.now();
          const timer = setTimeout(
            wake,
            Math.max(1, activity.pending.size ? remaining : Math.min(remaining, quiet)),
          );
          try {
            await waiting.promise;
          } finally {
            clearTimeout(timer);
            activity.wake = undefined;
            signal.removeEventListener("abort", wake);
            target.off("close", wake);
          }
        }
        return false;
      };
      const readiness = async (target: Page, deadline: number): Promise<"settled" | "loading"> => {
        const until = Math.min(deadline - 1_000, Date.now() + readinessTimeoutMs);
        if (!(await waitForNetworkQuiet(target, until))) {
          return "loading";
        }
        const budget = until - Date.now();
        if (budget <= 0) {
          return "loading";
        }
        const quiet = await target.evaluate(
          (timeout) =>
            new Promise<boolean>((resolve) => {
              let quietTimer: ReturnType<typeof setTimeout> | undefined;
              const callbacks = {
                finish(settled: boolean) {
                  clearTimeout(quietTimer);
                  clearTimeout(limit);
                  observer.disconnect();
                  window.removeEventListener("load", callbacks.changed);
                  resolve(settled);
                },
                changed() {
                  clearTimeout(quietTimer);
                  if (
                    document.readyState === "complete" &&
                    !document.querySelector('[aria-busy="true"], [role="progressbar"], progress')
                  ) {
                    quietTimer = setTimeout(() => callbacks.finish(true), 500);
                  }
                },
              };
              const observer = new MutationObserver(callbacks.changed);
              const limit = setTimeout(() => callbacks.finish(false), timeout);
              observer.observe(document, {
                subtree: true,
                childList: true,
                characterData: true,
                attributes: true,
              });
              window.addEventListener("load", callbacks.changed);
              callbacks.changed();
            }),
          budget,
        );
        if (!quiet || until <= Date.now()) {
          return "loading";
        }
        // Page changes can start new work after the first quiet check.
        return (await waitForNetworkQuiet(target, until)) ? "settled" : "loading";
      };
      const portion = (offset: number): AlcoveBrowserPage => {
        if (!capture) {
          throw new Error("No captured snapshot.");
        }
        const end = Math.min(offset + snapshotMaxChars, capture.text.length);
        return {
          ...capture.result,
          snapshot: Buffer.from(capture.text.slice(offset, end), "utf16le").toString("utf16le"),
          snapshotOffset: offset,
          truncated: end < capture.text.length || capture.result.captureLimited,
          ...(end < capture.text.length ? { nextCursor: `${capture.id}:${end}` } : {}),
        };
      };
      const describe = async (target: Page, deadline: number): Promise<AlcoveBrowserResult> => {
        capture = undefined;
        let navigation = navigationResults.get(target);
        if (navigation === undefined) {
          return { status: "failed", reason: "The page has no main-document HTTP response." };
        }
        if (typeof navigation !== "number") {
          return navigation;
        }
        const state = await readiness(target, deadline);
        const revision = navigationRevision;
        const raw = await target.ariaSnapshot({
          mode: "ai",
          timeout: Math.max(1, deadline - Date.now()),
        });
        const redacted = redactSnapshot(raw);
        const title = (await target.title()).slice(0, 300);
        // Page scripts can navigate while the snapshot is being read.
        navigation = navigationResults.get(target);
        if (typeof navigation !== "number") {
          return (
            navigation ?? {
              status: "failed",
              reason: "The page has no main-document HTTP response.",
            }
          );
        }
        if (revision !== navigationRevision) {
          return {
            status: "failed",
            reason: "The page navigated during capture. Request a fresh browser_snapshot.",
          };
        }
        const activity = pageActivity.get(target);
        if (!activity) {
          throw new Error("The page has no request activity owner.");
        }
        const result: AlcoveBrowserPage = {
          status: "ok",
          httpStatus: navigation,
          url: target.url(),
          title,
          snapshot: "",
          truncated: false,
          readiness:
            redacted.trim() && activity.pending.size === 0 && Date.now() - activity.changedAt >= 500
              ? state
              : "loading",
          snapshotOffset: 0,
          snapshotTotalChars: Math.min(redacted.length, captureMaxChars),
          captureLimited: redacted.length > captureMaxChars,
        };
        capture = {
          id: randomUUID(),
          page: target,
          result,
          // Copy the prefix so a V8 substring cannot retain the unbounded source string.
          text: Buffer.from(redacted.slice(0, captureMaxChars), "utf16le").toString("utf16le"),
        };
        return portion(0);
      };
      const serial = (
        run: (deadline: number) => Promise<AlcoveBrowserResult>,
        timeout = navigationTimeoutMs,
      ): Promise<AlcoveBrowserResult> => {
        const next = queue.then(async (): Promise<AlcoveBrowserResult> => {
          if (signal.aborted || sessionClosed || closed) {
            return { status: "unavailable", reason: "This turn has ended." };
          }
          let timer: NodeJS.Timeout | undefined;
          try {
            const result = await Promise.race([
              run(Date.now() + timeout),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  void close();
                  reject(new Error("deadline"));
                }, timeout);
              }),
            ]);
            return signal.aborted || sessionClosed
              ? { status: "unavailable", reason: "This turn has ended." }
              : result;
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (message === "busy") {
              return { status: "unavailable", reason: "Too many browsers are open. Try later." };
            }
            if (message === "closed") {
              return { status: "unavailable", reason: "This turn has ended." };
            }
            if (signal.aborted || (sessionClosed && message !== "deadline")) {
              return { status: "unavailable", reason: "This turn has ended." };
            }
            if (message === "deadline") {
              return {
                status: "failed",
                reason: "The browser operation exceeded its deadline. Its session was closed.",
              };
            }
            return pageFailure(message);
          } finally {
            clearTimeout(timer);
          }
        });
        queue = next;
        return next;
      };
      const navigate = async (raw: string, deadline: number): Promise<AlcoveBrowserResult> => {
        const url = parseNavigationUrl(raw);
        if (typeof url === "string") {
          return { status: "invalid", reason: url };
        }
        try {
          // Early, readable refusal; the egress proxy enforces the same policy per connection.
          await resolvePinnedHostnameWithPolicy(url.hostname.replace(/^\[|\]$/g, ""), {
            policy: options.policy,
            lookupFn: options.lookupFn,
            signal,
          });
        } catch (error) {
          return error instanceof SsrFBlockedError
            ? { status: "blocked", reason: "Private and local network addresses are not allowed." }
            : { status: "failed", reason: "The address could not be resolved." };
        }
        const target = await currentPage();
        capture = undefined;
        const response = await target.goto(url.href, {
          waitUntil: "commit",
          timeout: Math.max(1, deadline - Date.now() - 1_000),
        });
        if (response) {
          recordResponse(target, response);
        }
        return describe(target, deadline);
      };

      return {
        close,
        bindings: {
          browser: "fresh",
          open: ({ url }) => serial((deadline) => navigate(url, deadline)),
          snapshot: (input = {}) =>
            serial(async (deadline) => {
              if (!isAlcoveBrowserSnapshotParameters(input)) {
                return { status: "invalid", reason: "Invalid snapshot parameters." };
              }
              if (input.cursor !== undefined) {
                const [id, rawOffset] = input.cursor.split(":");
                const offset = Number(rawOffset);
                if (
                  !capture ||
                  capture.page !== page ||
                  page?.isClosed() ||
                  id !== capture.id ||
                  offset % snapshotMaxChars !== 0 ||
                  offset >= capture.text.length
                ) {
                  return {
                    status: "invalid",
                    reason: "Invalid or expired snapshot cursor. Capture a fresh browser_snapshot.",
                  };
                }
                return portion(offset);
              }
              return page && !page.isClosed()
                ? describe(page, deadline)
                : { status: "invalid", reason: "Open a page first." };
            }, snapshotTimeoutMs),
          followLink: ({ ref }) =>
            serial(async (deadline) => {
              if (!page || page.isClosed()) {
                return { status: "invalid", reason: "Open a page first." };
              }
              const link = page.locator(`aria-ref=${ref}`);
              const href = await link.getAttribute("href", { timeout: snapshotTimeoutMs });
              if (!href) {
                return { status: "invalid", reason: "That ref is not a link." };
              }
              return navigate(new URL(href, page.url()).href, deadline);
            }),
          back: () =>
            serial(async (deadline) => {
              if (!page || page.isClosed()) {
                return { status: "invalid", reason: "Open a page first." };
              }
              const canGoBack = await page.evaluate(() => window.navigation.canGoBack);
              if (!canGoBack) {
                return { status: "invalid", reason: "No earlier page." };
              }
              capture = undefined;
              const previous = await page.goBack({
                waitUntil: "commit",
                timeout: Math.max(1, deadline - Date.now() - 1_000),
              });
              if (previous) {
                recordResponse(page, previous);
              }
              return describe(page, deadline);
            }),
        },
      };
    },
    async shutdown() {
      closed = true;
      clearTimeout(idleTimer);
      await stopRuntime();
    },
  };
}
