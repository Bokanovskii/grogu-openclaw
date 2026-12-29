export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const sdkErrorDiagnosticPrefix = "native-sdk:";

export const protectedReportRequestPrefix = "/request/";

export function protectedReportRequestTarget(requestId: string): string {
  // A saved reply ID is a single URL path segment and cannot use this namespace.
  return `${protectedReportRequestPrefix}${requestId}`;
}
