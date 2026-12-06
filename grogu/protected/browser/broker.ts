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
  type AlcoveBrowserResult,
} from "../alcove-browser/contract.js";
import { documentResponse, type DocumentResult } from "./document-result.js";
import { egressRefusalHeader, startEgressProxy, type EgressProxy } from "./egress-proxy.js";
import { waitForPageReadiness, type PageActivity } from "./readiness.js";
import { createBrowserCapture, normalizeBrowserUserAgent } from "./snapshot.js";

const maxSessions = 4;
const navigationTimeoutMs = 20_000;
const snapshotTimeoutMs = 10_000;
const idleBrowserCloseMs = 60_000;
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
  openSession: (input: {
    signal: AbortSignal;
    snapshotPageChars?: number;
    assertCurrent?: () => void;
  }) => ProtectedBrowserSession;
  shutdown: () => Promise<void>;
};

type Runtime = { browser: Browser; proxy: EgressProxy; userAgent: string };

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
          userAgent = normalizeBrowserUserAgent(version.userAgent);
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
    openSession({ signal, snapshotPageChars, assertCurrent }) {
      let context: BrowserContext | undefined;
      let page: Page | undefined;
      let opening: Promise<Page> | undefined;
      let sessionClosed = false;
      let queue: Promise<unknown> = Promise.resolve();
      let navigationRevision = 0;
      const capture = createBrowserCapture(snapshotPageChars);
      const navigationResults = new WeakMap<Page, DocumentResult>();
      const pageActivity = new WeakMap<Page, PageActivity>();
      const recordResponse = (target: Page, response: Response) => {
        const request = response.request();
        if (!request.isNavigationRequest() || request.frame() !== target.mainFrame()) {
          return;
        }
        capture.invalidate();
        navigationRevision += 1;
        const httpStatus = response.status();
        const url = response.url();
        const policyDenied =
          httpStatus === 403 &&
          new URL(url).protocol === "http:" &&
          response.headers()[egressRefusalHeader] === "1";
        navigationResults.set(target, documentResponse(httpStatus, url, policyDenied));
      };

      let holdsSlot = false;
      let closing: Promise<void> | undefined;
      const close = () =>
        (closing ??= (async () => {
          sessionClosed = true;
          capture.invalidate();
          signal.removeEventListener("abort", onAbort);
          await opening?.catch(() => undefined);
          const current = context;
          context = undefined;
          page = undefined;
          await current?.close().catch(() => undefined);
          if (holdsSlot) {
            holdsSlot = false;
            slots -= 1;
          }
          scheduleIdleClose();
        })());
      const onAbort = () => void close();
      const checkCurrent = () => {
        signal.throwIfAborted();
        assertCurrent?.();
      };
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
          capture.invalidate();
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
              capture.invalidate();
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
              capture.invalidate();
              navigationRevision += 1;
              navigationResults.set(opened, pageFailure(request.failure()?.errorText ?? ""));
            }
          });
          opened.on("framenavigated", (frame) => {
            if (frame === opened.mainFrame()) {
              capture.invalidate();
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
      const describe = async (target: Page, deadline: number): Promise<AlcoveBrowserResult> => {
        capture.invalidate();
        let navigation = navigationResults.get(target);
        if (navigation === undefined) {
          return { status: "failed", reason: "The page has no main-document HTTP response." };
        }
        if (typeof navigation !== "number") {
          return navigation;
        }
        const activity = pageActivity.get(target);
        if (!activity) {
          throw new Error("The page has no request activity owner.");
        }
        const state = await waitForPageReadiness(target, activity, signal, deadline);
        const revision = navigationRevision;
        const raw = await target.ariaSnapshot({
          mode: "ai",
          timeout: Math.max(1, deadline - Date.now()),
        });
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
        return capture.freeze(
          {
            httpStatus: navigation,
            url: target.url(),
            title,
            readiness:
              activity.pending.size === 0 && Date.now() - activity.changedAt >= 500
                ? state
                : "loading",
          },
          raw,
        );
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
        checkCurrent();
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
        checkCurrent();
        capture.invalidate();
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
                if (!page || page.isClosed()) {
                  capture.invalidate();
                }
                return capture.continue(input.cursor);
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
              checkCurrent();
              capture.invalidate();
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
