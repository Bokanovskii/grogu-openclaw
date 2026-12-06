import { GatewayScheduler, type GatewaySchedulerClock } from "../../src/infra/gateway-scheduler.js";
import { executeOpenClawStateWorker } from "../../src/state/openclaw-state-worker-store.js";
import { listProtectedAdmissions } from "./admission-store.js";
import { ProtectedError } from "./errors.js";
import { createProtectedModelAccounts, githubLoginPattern } from "./model-accounts.js";
import { notifyProtectedCopilotTokenExpiry, ProtectedPushDeliveryError } from "./push.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

const dayMs = 24 * 60 * 60_000;
const sweepIntervalMs = 60 * 60_000;
const alertDays = [14, 3, 1, 0] as const;
const patPattern = /^github_pat_[A-Za-z0-9_]{20,500}$/u;
const userUrl = "https://api.github.com/copilot_internal/user";
const defaultApiUrl = "https://api.githubcopilot.com";

export function isCopilotPersonalAccessToken(token: string) {
  return patPattern.test(token);
}

function invalidToken(message: string, code = "model_account_token_invalid") {
  return new ProtectedError(400, code, message);
}

/** GitHub reports `YYYY-MM-DD HH:MM:SS UTC` on every response made with an expiring token. */
export function parseGithubTokenExpiration(value: string | null): number | undefined {
  const [, date, time, offset] =
    value?.trim().match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/u) ?? [];
  if (!date || !time || !offset) {
    return undefined;
  }
  const zone = offset === "UTC" ? "Z" : `${offset.slice(0, 3)}:${offset.slice(3)}`;
  const parsed = Date.parse(`${date}T${time}${zone}`);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Proves a pasted fine-grained PAT before it is stored: GitHub accepts it, it
 * has a Copilot entitlement, and the Copilot API accepts it (Copilot Requests).
 */
export async function verifyCopilotPersonalAccessToken(
  token: string,
  options: { fetch?: typeof fetch; now?: number; signal?: AbortSignal } = {},
) {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now();
  if (!isCopilotPersonalAccessToken(token)) {
    throw invalidToken(
      "Paste a fine-grained GitHub personal access token. It starts with github_pat_.",
    );
  }
  const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
  const user = await request(userUrl, { headers, signal: options.signal }).catch(() => {
    throw new ProtectedError(
      502,
      "model_account_token_check_failed",
      "GitHub could not be reached. Try again.",
    );
  });
  const expiresAt = parseGithubTokenExpiration(
    user.headers.get("github-authentication-token-expiration"),
  );
  if (user.status === 401 || (expiresAt !== undefined && expiresAt <= now)) {
    throw invalidToken(
      expiresAt !== undefined && expiresAt <= now
        ? "This GitHub token has expired. Create a new one and paste it here."
        : "GitHub rejected this token. Check that it was copied completely and has not expired.",
      expiresAt !== undefined && expiresAt <= now
        ? "model_account_token_expired"
        : "model_account_token_invalid",
    );
  }
  if (user.status === 403 || user.status === 404) {
    throw invalidToken(
      "This GitHub account does not have GitHub Copilot access.",
      "model_account_token_permission",
    );
  }
  if (!user.ok) {
    throw new ProtectedError(
      502,
      "model_account_token_check_failed",
      "GitHub could not check this token. Try again.",
    );
  }
  const body = (await user.json().catch(() => undefined)) as
    | { endpoints?: { api?: unknown }; login?: unknown }
    | undefined;
  const api =
    typeof body?.endpoints?.api === "string" && /^https:\/\/[^/]+$/u.test(body.endpoints.api)
      ? body.endpoints.api
      : defaultApiUrl;
  const models = await request(`${api}/models`, {
    headers: { ...headers, "Copilot-Integration-Id": "copilot-developer-cli" },
    signal: options.signal,
  }).catch(() => {
    throw new ProtectedError(
      502,
      "model_account_token_check_failed",
      "GitHub Copilot could not be reached. Try again.",
    );
  });
  if (models.status === 401 || models.status === 403) {
    throw invalidToken(
      "This token is missing the Copilot Requests permission. Edit the token on GitHub and add it.",
      "model_account_token_permission",
    );
  }
  if (!models.ok) {
    throw new ProtectedError(
      502,
      "model_account_token_check_failed",
      "GitHub Copilot could not check this token. Try again.",
    );
  }
  const login =
    typeof body?.login === "string" && githubLoginPattern.test(body.login) ? body.login : undefined;
  return { expiresAt, ...(login ? { login } : {}) };
}

/** Most urgent days-left alert already due, until a day after the token expires. */
export function copilotTokenAlertDue(expiresAt: number, now: number) {
  if (now >= expiresAt + dayMs) {
    return undefined;
  }
  return alertDays.findLast((days) => expiresAt - days * dayMs <= now);
}

export async function sweepCopilotTokenExpiry(params: {
  stateDir: string;
  issuer: string;
  now: number;
  notify?: typeof notifyProtectedCopilotTokenExpiry;
}) {
  const accounts = createProtectedModelAccounts(params.stateDir, () => {});
  if (!accounts.available()) {
    return;
  }
  const notify = params.notify ?? notifyProtectedCopilotTokenExpiry;
  const worker = captureProtectedStateWorkerContext(params.stateDir);
  for (const person of await listProtectedAdmissions(params.stateDir)) {
    if (person.status !== "approved" || person.issuer !== params.issuer || !person.profileId) {
      continue;
    }
    // One member's unreadable account or failed push must not skip the others.
    try {
      const expiry = await accounts.tokenExpiry(person.profileId);
      const daysLeft =
        expiry?.credential === "personal-access-token"
          ? copilotTokenAlertDue(expiry.expiresAt, params.now)
          : undefined;
      if (!expiry || daysLeft === undefined) {
        continue;
      }
      const alert = { profileId: person.profileId, expiresAt: expiry.expiresAt, daysLeft };
      if (
        await executeOpenClawStateWorker(worker, {
          type: "protectedCopilotTokenAlerts.sent",
          input: alert,
        })
      ) {
        continue;
      }
      try {
        await notify({
          stateDir: params.stateDir,
          issuer: params.issuer,
          profileId: person.profileId,
          daysLeft,
        });
      } catch (error) {
        // Retry only when no device showed the alert; a partial delivery must not repeat hourly.
        if (!(error instanceof ProtectedPushDeliveryError) || error.accepted === 0) {
          throw error;
        }
      }
      await executeOpenClawStateWorker(worker, {
        type: "protectedCopilotTokenAlerts.record",
        input: { ...alert, now: params.now },
      });
    } catch (error) {
      process.stderr.write(
        `${JSON.stringify({
          event: "copilot-token-alert-failed",
          error: error instanceof Error ? error.name : typeof error,
          at: params.now,
        })}\n`,
      );
    }
  }
  await executeOpenClawStateWorker(worker, {
    type: "protectedCopilotTokenAlerts.prune",
    input: params.now,
  });
}

export function startProtectedCopilotTokenAlerts(
  stateDir: string,
  issuer: string,
  clock?: GatewaySchedulerClock,
) {
  const scheduler = new GatewayScheduler({ clock });
  // The first sweep runs at startup so alerts that came due while the Gateway was down still go out.
  scheduler.schedule({
    id: "protected-copilot-token-expiry",
    delayMs: 0,
    everyMs: sweepIntervalMs,
    run: async () => {
      await sweepCopilotTokenExpiry({ stateDir, issuer, now: scheduler.now() });
    },
  });
  return {
    beginClose: () => scheduler.beginClose(),
    stop: () => scheduler.stop(),
  };
}
