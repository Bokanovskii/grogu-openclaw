import {
  isProtectedTurnDiagnostics,
  type ProtectedTurnDiagnostics,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";

export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const sdkErrorDiagnosticPrefix = "native-sdk:";

export function parseProtectedTurnDiagnostics(
  value: string | null,
): ProtectedTurnDiagnostics | undefined {
  if (value === null) {
    return;
  }
  const diagnostics: unknown = JSON.parse(value);
  if (!isProtectedTurnDiagnostics(diagnostics)) {
    throw new Error("Stored protected turn diagnostics are invalid.");
  }
  return diagnostics;
}

export const protectedReportRequestPrefix = "/request/";

// Request reports can grow when the Send settles after submission.
export const protectedReportRequestFailureBytes = 512;

export function protectedReportRequestTarget(requestId: string): string {
  // A saved reply ID is a single URL path segment and cannot use this namespace.
  return `${protectedReportRequestPrefix}${requestId}`;
}
