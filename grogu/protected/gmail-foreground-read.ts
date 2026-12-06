import type { ProtectedForegroundGmailProviderApproval } from "@openclaw/gateway-protocol/protected";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { AdmittedGmailMcpOperation } from "./gmail-mcp.js";
import type { GmailSearchProgress } from "./gmail-search-diagnostics.js";

type Execute = ReturnType<typeof createGmailCredentialCustody>["execute"];
type Connection = Parameters<Execute>[0]["connection"];
type Binding = Readonly<Connection & { sessionHash: string; runId: string }>;
type Result = Parameters<NonNullable<Parameters<Execute>[2]>["release"]>[0];
type ApproveForm = Extract<AdmittedGmailMcpOperation, { mode: "foreground" }>["approveForm"];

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
  presentApproval,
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
  presentApproval: (prompt: {
    form: Parameters<ApproveForm>[0];
    // Resolve the binding from the protected owner, never from the form or client body.
    respond: (serverBinding: Binding, choice: unknown) => void;
  }) => undefined;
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
  let prompted = false;
  let approval: ProtectedForegroundGmailProviderApproval = "not-requested";

  const approveForm: ApproveForm = (form) => {
    if (prompted) {
      throw new Error("Gmail read already requested approval.");
    }
    prompted = true;
    const answer = Promise.withResolvers<Awaited<ReturnType<ApproveForm>>>();
    let answered = false;
    presentApproval({
      form,
      respond: (owner, choice) => {
        if (answered || form.signal.aborted) {
          return;
        }
        answered = true;
        if (
          owner.profileId !== profileId ||
          owner.connectionId !== connectionId ||
          owner.googleAccountId !== googleAccountId ||
          owner.sessionHash !== sessionHash ||
          owner.runId !== runId ||
          choice !== "ALLOW_ONCE"
        ) {
          answer.resolve({ action: "cancel" });
          return;
        }
        approval = "allowed-once";
        answer.resolve({ action: "accept", content: { approval_choice: choice } });
      },
    });
    return answer.promise;
  };

  return async () => {
    if (started) {
      throw new Error("Gmail foreground action already used.");
    }
    started = true;
    const assertAction = () => assertCurrent(binding);
    const outcome = await custody.execute(
      { connection: binding, sessionHash, signal, assertCurrent: assertAction },
      { mode: "foreground", request, approveForm },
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
