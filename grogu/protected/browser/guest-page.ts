import type { Page, Request, Response } from "playwright-core";
import type { AlcoveBrowserResult } from "../alcove-browser/contract.js";
import { documentResponse, type DocumentResult } from "./document-result.js";
import { waitForPageReadiness, type PageActivity } from "./readiness.js";
import { createBrowserCapture } from "./snapshot.js";

/** Installed only on the MCP process's fresh job-owned Page, not in a renderer. */
export function createGuestPageFacade(page: Page, signal: AbortSignal, deadline: number) {
  const capture = createBrowserCapture();
  const activity: PageActivity = { pending: new Set(), changedAt: Date.now() };
  let revision = 0;
  let document: DocumentResult | undefined;
  let closed = false;
  const invalidate = () => {
    revision += 1;
    document = undefined;
    capture.invalidate();
  };
  const isDocument = (request: Request) =>
    request.isNavigationRequest() && request.frame() === page.mainFrame();
  const request = (current: Request) => {
    activity.pending.add(current);
    activity.changedAt = Date.now();
    activity.wake?.();
    if (isDocument(current)) {
      invalidate();
    }
  };
  const finished = (current: Request) => {
    if (activity.pending.delete(current)) {
      activity.changedAt = Date.now();
      activity.wake?.();
    }
  };
  const response = (current: Response) => {
    if (["eventsource", "websocket"].includes(current.request().resourceType())) {
      finished(current.request());
    }
    if (isDocument(current.request())) {
      capture.invalidate();
      revision += 1;
      // The proxy supplies policy outcomes separately. Never trust site headers as authority.
      document = documentResponse(current.status(), current.url(), false);
    }
  };
  const failed = (current: Request) => {
    finished(current);
    if (isDocument(current)) {
      invalidate();
      document = {
        status: "failed",
        reason: "The main document could not be loaded. Inspect the job network outcome.",
      };
    }
  };
  const navigated = () => {
    revision += 1;
    capture.invalidate();
  };
  const frameNavigated = (frame: ReturnType<Page["mainFrame"]>) => {
    if (frame === page.mainFrame()) {
      navigated();
    }
  };
  const dispose = () => {
    closed = true;
    capture.invalidate();
    activity.wake?.();
    page.off("request", request);
    page.off("requestfinished", finished);
    page.off("response", response);
    page.off("requestfailed", failed);
    page.off("framenavigated", frameNavigated);
    page.off("close", dispose);
    signal.removeEventListener("abort", dispose);
  };
  page.on("request", request);
  page.on("requestfinished", finished);
  page.on("response", response);
  page.on("requestfailed", failed);
  page.on("framenavigated", frameNavigated);
  page.once("close", dispose);
  signal.addEventListener("abort", dispose, { once: true });

  return {
    async snapshot(input: { cursor?: string } = {}): Promise<AlcoveBrowserResult> {
      if (closed || signal.aborted || page.isClosed() || Date.now() >= deadline) {
        capture.invalidate();
        return { status: "unavailable", reason: "This browser episode has ended." };
      }
      if (input.cursor !== undefined) {
        return capture.continue(input.cursor);
      }
      capture.invalidate();
      if (document === undefined) {
        return { status: "failed", reason: "The page has no main-document HTTP response." };
      }
      if (typeof document !== "number") {
        return document;
      }
      const readiness = await waitForPageReadiness(page, activity, signal, deadline);
      const capturedRevision = revision;
      const raw = await page.ariaSnapshot({
        mode: "ai",
        timeout: Math.max(1, deadline - Date.now()),
      });
      const title = await page.title();
      if (closed || signal.aborted || Date.now() >= deadline) {
        return { status: "unavailable", reason: "This browser episode has ended." };
      }
      if (typeof document !== "number") {
        return (
          document ?? { status: "failed", reason: "The page has no main-document HTTP response." }
        );
      }
      if (capturedRevision !== revision) {
        return {
          status: "failed",
          reason: "The page navigated during capture. Capture a fresh snapshot.",
        };
      }
      return capture.freeze(
        {
          httpStatus: document,
          url: page.url(),
          title,
          readiness:
            activity.pending.size === 0 && Date.now() - activity.changedAt >= 500
              ? readiness
              : "loading",
        },
        raw,
      );
    },
    dispose,
  };
}

export type GuestPageFacade = ReturnType<typeof createGuestPageFacade>;
