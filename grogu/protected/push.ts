import { createHash, randomBytes } from "node:crypto";
import {
  isWithinProtectedAutomationQuietHours,
  type ProtectedAutomationQuietHours,
} from "../../packages/gateway-protocol/src/protected-automation.js";
import type { WebPushMutationGuard } from "../../src/infra/push-web-store.records.js";
import {
  clearBoundWebPushSubscription,
  hasBoundWebPushSubscriptions,
  prepareWebPushNotificationSender,
  registerWebPushSubscription,
  resolveVapidKeys,
  withBoundWebPushSubscriptionByEndpoint,
  withBoundWebPushSubscriptions,
} from "../../src/infra/push-web.js";
import { isProtectedAdmissionCurrent, listProtectedAdmissions } from "./admission-store.js";
import { listProtectedAutomationOwnerInbox } from "./automation-lifecycle-store.js";
import { withoutAutomationNoticeMarkers } from "./automation-notification-text.js";
import type { ProtectedWorkerOutageReason } from "./member-worker-health.js";
import { plainReplyOptions } from "./reply-options.js";
import {
  automationPushTtlSeconds,
  type AutomationPushUpdate,
  type TelemetryWrite,
} from "./telemetry-contract.js";

// High urgency asks push services not to defer delivery to idle devices.
const ownerDeliveryOptions = {
  TTL: automationPushTtlSeconds,
  urgency: "high",
  timeout: 10_000,
} as const;
type AutomationPushEvent = Extract<TelemetryWrite["events"][number], { type: "automation.push" }>;
type AutomationPushTelemetry = {
  register(events: AutomationPushEvent[]): Promise<void>;
  update(update: AutomationPushUpdate): Promise<void>;
};

export function automationPushEventId(profileId: string, receiptToken: string) {
  return createHash("sha256").update(`automation-push:${profileId}:${receiptToken}`).digest("hex");
}

function pushProvider(endpoint: string) {
  const host = new URL(endpoint).hostname;
  if (host === "web.push.apple.com") {
    return "apple";
  }
  if (host === "fcm.googleapis.com") {
    return "fcm";
  }
  return "other";
}

export async function sendProtectedOwnerPushTest(params: {
  stateDir: string;
  profileId: string;
  assertCurrent: () => void;
}) {
  if (!(await hasBoundWebPushSubscriptions(params.stateDir))) {
    return [];
  }
  const send = await prepareWebPushNotificationSender(params.stateDir);
  return (
    (await withBoundWebPushSubscriptions(params.stateDir, (subscriptions, assertCurrent) => {
      const targets = subscriptions.filter(
        (entry) => entry.userProfileId === params.profileId && entry.devicePreferences.enabled,
      );
      const providers = new Map(
        targets.map((entry) => [entry.subscriptionId, pushProvider(entry.endpoint)]),
      );
      return {
        start: async () => {
          assertCurrent();
          params.assertCurrent();
          const results = await send({
            subscriptions: targets,
            payload: { tag: "owner-push-test" },
            deliveryOptions: ownerDeliveryOptions,
          });
          return results.map(({ subscriptionId, ok, statusCode }) => ({
            provider: providers.get(subscriptionId) ?? "other",
            status:
              statusCode !== undefined &&
              Number.isInteger(statusCode) &&
              statusCode >= 100 &&
              statusCode <= 599
                ? statusCode
                : null,
            outcome: ok
              ? "accepted"
              : statusCode === 404 || statusCode === 410
                ? "expired"
                : "failed",
          }));
        },
      };
    })) ?? []
  );
}

function deviceId(endpoint: string): string {
  return `alcove-${createHash("sha256").update(endpoint).digest("hex")}`;
}

function ownerGuard(profileId: string, assertCurrent: () => void): WebPushMutationGuard {
  return {
    family: "worker",
    profiles: { original: profileId, current: profileId },
    assertCurrent,
    assertProfiles: (facts) => {
      if (!facts.bindingCurrent || facts.profileId !== profileId) {
        throw new Error("Owner push authority changed.");
      }
    },
  };
}

export async function protectedPushPublicKey(stateDir: string, assertCurrent: () => void) {
  assertCurrent();
  const keys = await resolveVapidKeys(stateDir);
  assertCurrent();
  return keys.publicKey;
}

export async function subscribeProtectedPush(params: {
  stateDir: string;
  profileId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  assertCurrent: () => void;
}) {
  params.assertCurrent();
  const subscription = await registerWebPushSubscription({
    baseDir: params.stateDir,
    endpoint: params.endpoint,
    keys: params.keys,
    binding: { deviceId: deviceId(params.endpoint), userProfileId: params.profileId },
    guard: ownerGuard(params.profileId, params.assertCurrent),
  });
  params.assertCurrent();
  return subscription.subscriptionId;
}

export async function unsubscribeProtectedPush(params: {
  stateDir: string;
  profileId: string;
  endpoint: string;
  assertCurrent: () => void;
}) {
  params.assertCurrent();
  const removed = await clearBoundWebPushSubscription({
    baseDir: params.stateDir,
    endpoint: params.endpoint,
    expectedDeviceId: deviceId(params.endpoint),
    expectedUserProfileId: params.profileId,
    guard: ownerGuard(params.profileId, params.assertCurrent),
  });
  params.assertCurrent();
  return removed;
}

/** Read-only: whether this exact device endpoint is still bound to the caller's profile. */
export async function protectedPushStatus(params: {
  stateDir: string;
  profileId: string;
  endpoint: string;
  assertCurrent: () => void;
}) {
  params.assertCurrent();
  const registered = await withBoundWebPushSubscriptionByEndpoint(
    { stateDir: params.stateDir, endpoint: params.endpoint },
    (subscription) => ({
      start: () =>
        subscription?.userProfileId === params.profileId &&
        subscription.deviceId === deviceId(params.endpoint),
    }),
  );
  params.assertCurrent();
  return registered === true;
}

/** Member removal retires every device subscription bound to the removed profile. */
export async function clearProtectedMemberPush(params: {
  stateDir: string;
  profileId: string;
  assertCurrent: () => void;
}) {
  if (!(await hasBoundWebPushSubscriptions(params.stateDir))) {
    return;
  }
  const owned: Array<{ endpoint: string; deviceId: string }> = [];
  await withBoundWebPushSubscriptions(params.stateDir, (subscriptions) => {
    for (const subscription of subscriptions) {
      if (subscription.userProfileId === params.profileId) {
        owned.push({ endpoint: subscription.endpoint, deviceId: subscription.deviceId });
      }
    }
    return undefined;
  });
  for (const subscription of owned) {
    params.assertCurrent();
    await clearBoundWebPushSubscription({
      baseDir: params.stateDir,
      endpoint: subscription.endpoint,
      expectedDeviceId: subscription.deviceId,
      expectedUserProfileId: params.profileId,
      guard: ownerGuard(params.profileId, params.assertCurrent),
    });
  }
}

/** Some enabled devices rejected a push; `accepted` others may still have shown it. */
export class ProtectedPushDeliveryError extends Error {
  constructor(readonly accepted: number) {
    super("Owner push delivery failed.");
    this.name = "ProtectedPushDeliveryError";
  }
}

async function notifyProtectedOwner(params: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
  /** Targets one approved member instead of the owner. */
  profileId?: string;
  assertCurrent?: () => void;
  payload: { title?: string; body?: string; tag: string; url?: string };
  onStorageDelivery?: (accepted: number) => void;
  automation?: {
    profileId: string;
    automationId: string;
    runId: string;
    postCount: number;
    claimDelivery?(): Promise<boolean>;
    /** The automation's push-silence window; the Main alert is already committed. */
    quietHours?: ProtectedAutomationQuietHours;
    telemetry: AutomationPushTelemetry;
    onOutcome?(outcome: string): void;
    revalidate(): Promise<void>;
    assertCurrent(): void;
  };
}) {
  let outcome = "failed";
  let phase = "owner-configuration";
  let delivery:
    | {
        attempted: number;
        accepted: number;
        expired: number;
        failed: number;
        statusCodes: number[];
      }
    | undefined;
  try {
    if (!params.ownerSubject && !params.automation && !params.profileId) {
      outcome = "owner-not-configured";
      return;
    }
    phase = "subscriptions";
    if (!(await hasBoundWebPushSubscriptions(params.stateDir))) {
      outcome = "no-bound-subscriptions";
      return;
    }
    phase = "owner-admission";
    const owner = (await listProtectedAdmissions(params.stateDir)).find(
      (person) =>
        person.issuer === params.issuer &&
        (params.automation
          ? person.profileId === params.automation.profileId
          : params.profileId
            ? person.profileId === params.profileId
            : person.subject === params.ownerSubject) &&
        person.status === "approved",
    );
    if (!owner?.profileId) {
      outcome = "owner-unavailable";
      return;
    }
    const ownerProfileId = owner.profileId;
    if (params.automation && params.automation.profileId !== owner.profileId) {
      outcome = "not-service-owner";
      return;
    }
    phase = "transport-setup";
    const send = await prepareWebPushNotificationSender(params.stateDir);
    phase = "device-selection";
    const results = await withBoundWebPushSubscriptions(
      params.stateDir,
      async (subscriptions, assertCurrent) => {
        const targets = subscriptions.filter(
          (subscription) =>
            subscription.userProfileId === owner.profileId &&
            subscription.devicePreferences.enabled,
        );
        if (targets.length === 0) {
          outcome = "no-enabled-owner-subscriptions";
          return undefined;
        }
        const automation = params.automation;
        if (automation) {
          const entries = await listProtectedAutomationOwnerInbox(params.stateDir, automation);
          if (
            !entries.some(
              (entry) =>
                entry.runId === automation.runId && entry.automationId === automation.automationId,
            )
          ) {
            outcome = "inbox-ineligible";
            return undefined;
          }
          if (
            automation.quietHours &&
            isWithinProtectedAutomationQuietHours(automation.quietHours, Date.now())
          ) {
            outcome = "quiet-hours";
            return undefined;
          }
          await automation.revalidate();
        } else if (
          params.assertCurrent &&
          (!owner.subject ||
            !(await isProtectedAdmissionCurrent(params.stateDir, {
              id: owner.id,
              profileId: ownerProfileId,
              issuer: owner.issuer,
              subject: owner.subject,
              revision: owner.revision,
            })))
        ) {
          outcome = "owner-unavailable";
          return undefined;
        }
        const receiptTokens = new Map<string, { token: string; event: AutomationPushEvent }>();
        if (automation) {
          const now = Date.now();
          for (const target of targets) {
            const token = randomBytes(24).toString("base64url");
            receiptTokens.set(target.subscriptionId, {
              token,
              event: {
                event_id: automationPushEventId(ownerProfileId, token),
                trace_id: automation.runId,
                span_id: null,
                at_ms: now,
                recorded_at_ms: now,
                source: "protected-automation",
                type: "automation.push",
                schema_version: 1,
                phase: null,
                reason: null,
                http_status: null,
                facts: {
                  provider: pushProvider(target.endpoint),
                  accepted_at_ms: null,
                  worker_received_at_ms: null,
                  worker_shown_at_ms: null,
                  receipt_at_ms: null,
                  delivery_delay_ms: null,
                },
              },
            });
          }
          await automation.telemetry.register(
            Array.from(receiptTokens.values(), ({ event }) => event),
          );
          if (
            automation.quietHours &&
            isWithinProtectedAutomationQuietHours(automation.quietHours, Date.now())
          ) {
            outcome = "quiet-hours";
            return undefined;
          }
          automation.assertCurrent();
          if (automation.claimDelivery && !(await automation.claimDelivery())) {
            outcome = "not-claimed";
            return undefined;
          }
        }
        return {
          start: async () => {
            assertCurrent();
            params.assertCurrent?.();
            automation?.assertCurrent();
            phase = "provider-send";
            const acknowledgments: Promise<void>[] = [];
            const sent = await send({
              subscriptions: targets,
              payload: automation
                ? (target) => {
                    return {
                      ...params.payload,
                      receiptToken: receiptTokens.get(target.subscriptionId)?.token,
                      receiptProfile: ownerProfileId,
                    };
                  }
                : params.payload,
              deliveryOptions: params.onStorageDelivery
                ? { ...ownerDeliveryOptions, timeout: 5_000 }
                : ownerDeliveryOptions,
              ...(automation && {
                onResult(result, acceptedAtMs) {
                  const attempt = receiptTokens.get(result.subscriptionId);
                  if (!attempt || !result.ok) {
                    return;
                  }
                  const { provider } = attempt.event.facts;
                  const { statusCode } = result;
                  const { runId } = automation;
                  process.stderr.write(
                    `${JSON.stringify({
                      event: "automation-alert-push-accepted",
                      runId,
                      provider,
                      acceptedAtMs,
                      statusCode,
                      ttlSeconds: ownerDeliveryOptions.TTL,
                      urgency: ownerDeliveryOptions.urgency,
                    })}\n`,
                  );
                  acknowledgments.push(
                    automation.telemetry.update({
                      kind: "accepted",
                      eventId: attempt.event.event_id,
                      acceptedAtMs,
                    }),
                  );
                },
              }),
            });
            await Promise.all(acknowledgments);
            return sent;
          },
        };
      },
    );
    if (results) {
      const accepted = results.filter((result) => result.ok).length;
      const expired = results.filter(
        (result) => !result.ok && (result.statusCode === 404 || result.statusCode === 410),
      ).length;
      const failed = results.length - accepted - expired;
      delivery = {
        attempted: results.length,
        accepted,
        expired,
        failed,
        statusCodes: [
          ...new Set(
            results.flatMap(({ statusCode }) =>
              statusCode !== undefined &&
              Number.isInteger(statusCode) &&
              statusCode >= 100 &&
              statusCode <= 599
                ? [statusCode]
                : [],
            ),
          ),
        ].toSorted((a, b) => a - b),
      };
      const partialStorageDelivery = Boolean(
        params.onStorageDelivery && accepted > 0 && failed > 0,
      );
      outcome = partialStorageDelivery
        ? "partially-accepted"
        : failed > 0
          ? "rejected"
          : accepted > 0
            ? "accepted"
            : "expired";
      if (failed > 0 && !partialStorageDelivery) {
        throw new ProtectedPushDeliveryError(accepted);
      }
    }
  } finally {
    if (params.automation) {
      params.automation.onOutcome?.(outcome);
      process.stderr.write(
        `${JSON.stringify({
          event: "automation-alert-push",
          runId: params.automation.runId,
          postCount: params.automation.postCount,
          outcome,
          ...delivery,
        })}\n`,
      );
    }
    if (params.onStorageDelivery) {
      process.stderr.write(
        `${JSON.stringify({
          event: "storage-alert-push",
          tag: params.payload.tag,
          phase,
          outcome,
          statusCodes: [],
          ...delivery,
        })}\n`,
      );
      params.onStorageDelivery(delivery?.accepted ?? 0);
    }
  }
}

export function notifyProtectedAccessRequest(params: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
}) {
  return notifyProtectedOwner({
    ...params,
    payload: {
      title: "Alcove",
      body: "A request needs review.",
      tag: "access-request",
      url: "/settings/admin",
    },
  });
}

export function notifyProtectedIssueReport(params: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
}) {
  return notifyProtectedOwner({
    ...params,
    payload: { tag: "issue-report" },
  });
}

export function notifyProtectedWorkerOutage({
  reason,
  ...owner
}: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
  assertCurrent: () => void;
  reason: ProtectedWorkerOutageReason;
}) {
  return notifyProtectedOwner({
    ...owner,
    payload: {
      title: "Alcove chat is unavailable",
      body:
        reason === "filesystem-unavailable"
          ? "The chat worker disk failed its startup check and has been left stopped. Recover it through the worker installer."
          : reason === "turn-failures"
            ? "The chat worker failed multiple turns despite readiness checks. Check the worker service on the deployment host."
            : "The chat worker has not stayed ready for at least three minutes. Check the worker service on the deployment host.",
      tag: `worker-${reason}`,
      url: "/",
    },
  });
}

async function notifyProtectedStorage(
  owner: { stateDir: string; issuer: string; ownerSubject?: string; assertCurrent?: () => void },
  payload: Parameters<typeof notifyProtectedOwner>[0]["payload"],
) {
  let accepted = 0;
  await notifyProtectedOwner({
    ...owner,
    payload,
    onStorageDelivery: (count) => {
      accepted = count;
    },
  });
  return accepted > 0;
}

export function notifyProtectedHostStorage(params: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
  assertCurrent?: () => void;
  thresholdGiB: 20 | 30;
  quarantined?: boolean;
}) {
  return notifyProtectedStorage(params, {
    tag: `host-storage-low:${params.thresholdGiB}`,
    ...(params.quarantined
      ? {
          title: "Alcove host storage is low",
          body: `The Alcove host has less than ${params.thresholdGiB} GiB free. A quarantined worker disk is retained at /private/var/db/ai.grogu.member-worker/.quarantined-disk.`,
        }
      : {}),
  });
}

export function notifyProtectedWorkerStorage(params: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
  assertCurrent?: () => void;
  pressure: "warning" | "critical";
}) {
  return notifyProtectedStorage(params, { tag: `worker-storage-low:${params.pressure}` });
}

export function notifyProtectedCopilotTokenExpiry(params: {
  stateDir: string;
  issuer: string;
  profileId: string;
  daysLeft: number;
}) {
  return notifyProtectedOwner({
    stateDir: params.stateDir,
    issuer: params.issuer,
    profileId: params.profileId,
    payload: {
      title: "Grogu · Copilot token",
      body:
        params.daysLeft <= 0
          ? "Your GitHub Copilot token expired. Replace it in Model accounts."
          : `Your GitHub Copilot token expires in ${params.daysLeft} ${params.daysLeft === 1 ? "day" : "days"}. Replace it in Model accounts.`,
      tag: `copilot-token-expiry:${params.profileId}:${params.daysLeft}`,
      url: COPILOT_TOKEN_SETTINGS_URL,
    },
  });
}

export const COPILOT_TOKEN_SETTINGS_URL = "/settings/models/github-copilot";

const automationAlertPreviewLimit = 120;
/** Plain-text headline of a Main alert, with Markdown removed and emoji kept. */
export function automationAlertPreview(
  text: string,
  limit = automationAlertPreviewLimit,
): string | undefined {
  for (const line of withoutAutomationNoticeMarkers(plainReplyOptions(text)).split(/\r?\n/u)) {
    if (/^\*\*From .+\*\*$/u.test(line)) {
      continue;
    }
    const plain = line
      .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/u, "")
      .replace(/\*\*|__|~~|`/gu, "")
      .replace(/\*(\S(?:[^*]*\S)?)\*/gu, "$1")
      .replace(/\s+/gu, " ")
      .trim();
    if (
      !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(plain) ||
      /^(?:result ready|a new (?:alert|result) is ready)[.!]?$/iu.test(
        plain.replace(/^[^\p{L}\p{N}]+/u, ""),
      )
    ) {
      continue;
    }
    const graphemes = Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(plain),
      ({ segment }) => segment,
    );
    if (graphemes.length <= limit) {
      return plain;
    }
    const cut = graphemes.slice(0, limit - 1).join("");
    const word = cut.lastIndexOf(" ");
    const endsAtWord = graphemes[limit - 1] === " " || cut.endsWith(" ");
    return `${(endsAtWord || word < 0 ? cut : cut.slice(0, word)).trimEnd()}…`;
  }
  return undefined;
}

export async function notifyProtectedAutomationAlert(params: {
  stateDir: string;
  issuer: string;
  ownerSubject?: string;
  automation: NonNullable<Parameters<typeof notifyProtectedOwner>[0]["automation"]>;
  main: { chatId: string; messageId: string };
  automationName: string;
  text: string;
}) {
  const { text, automationName, ...owner } = params;
  const { postCount } = owner.automation;
  const suffix = postCount > 1 ? ` (+${postCount - 1} more)` : "";
  const headline = automationAlertPreview(text, automationAlertPreviewLimit - suffix.length);
  if (!headline) {
    const outcome = "no-preview";
    owner.automation.onOutcome?.(outcome);
    process.stderr.write(
      `${JSON.stringify({
        event: "automation-alert-push",
        runId: owner.automation.runId,
        postCount,
        outcome,
      })}\n`,
    );
    return;
  }
  await notifyProtectedOwner({
    ...owner,
    payload: {
      title: `Grogu · ${automationName}`,
      body: headline + suffix,
      tag: `automation-alert:${owner.main.messageId}`,
      url: `/#main/${encodeURIComponent(owner.main.chatId)}/${encodeURIComponent(owner.main.messageId)}`,
    },
  });
}
