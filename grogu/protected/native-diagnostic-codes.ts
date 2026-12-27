export const sdkFailureCodes = [
  "ERR_INVALID_STATE",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "EIO",
  "main_journal_resume_failed",
  "main_journal_open_failed",
  "operation_failed",
  "max_tool_turns",
  "no_response",
  "sdk_error",
] as const;
export const sdkFailureClasses = [
  "MemberWorkerFailure",
  "NativeWorkerRequestFailure",
  "ProtectedError",
  "TypeError",
  "ToolInputError",
  "RangeError",
  "Error",
  "non-Error",
] as const;
export const journalProjectionMismatchMessage =
  "The SDK journal did not preserve chat history and the completed turn.";
export const journalPublishReasons = {
  "The SDK journal publication lease is no longer current.": "lease_changed",
  "The SDK journal snapshot does not match the admitted session.": "snapshot_mismatch",
  "The SDK journal changed during snapshot transfer.": "snapshot_changed",
  "The SDK journal snapshot checksum did not match.": "checksum_mismatch",
  [journalProjectionMismatchMessage]: "projection_mismatch",
  "The SDK journal generation was not acknowledged.": "commit_not_acknowledged",
} as const;
