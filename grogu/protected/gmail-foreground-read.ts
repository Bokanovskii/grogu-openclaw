import type { ProtectedForegroundGmailProviderApproval } from "@openclaw/gateway-protocol/protected";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { AdmittedGmailMcpOperation } from "./gmail-mcp.js";
import type { GmailSearchProgress } from "./gmail-search-diagnostics.js";

type Execute = ReturnType<typeof createGmailCredentialCustody>["execute"];
type Connection = Parameters<Execute>[0]["connection"];
type Binding = Readonly<Connection & { sessionHash: string; runId: string }>;
type Result = Parameters<NonNullable<Parameters<Execute>[2]>["release"]>[0];

export function projectGmailSearchPreviews(result: Result, limit: number) {
  if (result.kind !== "search_page" || result.threads.length > limit) {
    throw new Error("Gmail returned an invalid search page.");
  }
  return result.threads.map((thread) => ({
    subject: thread.messagePreview[0]?.subject?.slice(0, 256) ?? null,
    messageCount: thread.messageCount ?? null,
  }));
}

/** Only a protected owner can supply a deliberate action and live authority. */
export function prepareGmailForegroundRead({
  custody,
  diagnostics,
  action,
  assertCurrent,
  revalidate,
  releasePrivateResult,
  pinnedVersion,
}: {
  custody: Pick<ReturnType<typeof createGmailCredentialCustody>, "execute">;
  diagnostics?: GmailSearchProgress;
  action: Readonly<{
    binding: Binding;
    request: AdmittedGmailMcpOperation["request"];
    signal: AbortSignal;
  }>;
  assertCurrent: (binding: Binding) => undefined;
  revalidate: (assertCurrent: () => undefined) => Promise<void>;
  pinnedVersion?: string;
  releasePrivateResult: (
    result: Result,
    approval: ProtectedForegroundGmailProviderApproval,
  ) => undefined;
}) {
  const { profileId, connectionId, googleAccountId, sessionHash, runId } = action.binding;
  const binding = Object.freeze({ profileId, connectionId, googleAccountId, sessionHash, runId });
  const request = Object.freeze({ ...action.request });
  const { signal } = action;
  let started = false;
  let approval: ProtectedForegroundGmailProviderApproval = "not-requested";
  const approved = () => {
    approval = "allowed-once";
    return undefined;
  };

  return async () => {
    if (started) {
      throw new Error("Gmail foreground action already used.");
    }
    started = true;
    const assertAction = () => assertCurrent(binding);
    const outcome = await custody.execute(
      { connection: binding, sessionHash, signal, assertCurrent: assertAction },
      { request, approved },
      {
        pinnedVersion,
        diagnostics,
        revalidate: () => revalidate(assertAction),
        release: (result) => releasePrivateResult(result, approval),
      },
    );
    return outcome.kind;
  };
}
