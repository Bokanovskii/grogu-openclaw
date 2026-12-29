import type { NativeClaimRefusal } from "./member-worker-contract.js";

export const nativeWarmOrigins = [
  "startup",
  "after-claim",
  "lease-expiry",
  "app-hint",
  "account-change",
  "chat-open",
  "journal-refresh",
  "workspace-lost",
] as const;
export type NativeWarmOrigin = (typeof nativeWarmOrigins)[number];

export const nativeWarmRetirementReasons = [
  "workspace_missing",
  "renewal_failed",
  "expired",
  "superseded",
  "authority_ended",
  "chat_closed",
  "reservation_discarded",
  "taken",
] as const;
export type NativeWarmRetirement = {
  reason: (typeof nativeWarmRetirementReasons)[number];
  facts: {
    scope: "draft" | "saved_chat";
    warm_origin?: NativeWarmOrigin;
    replacement_origin?: NativeWarmOrigin;
  };
};

export const nativeClaimRefusalMarks = {
  "workspace-missing": "nativeHotMissClaimWorkspaceMissing",
  "native-job-missing": "nativeHotMissClaimNativeJobMissing",
  "idle-expired": "nativeHotMissClaimIdleExpired",
  "not-warm": "nativeHotMissClaimNotWarm",
  "not-prepared": "nativeHotMissClaimNotPrepared",
  preempted: "nativeHotMissClaimPreempted",
  "job-mismatch": "nativeHotMissClaimJobMismatch",
  "workspace-retired": "nativeHotMissClaimWorkspaceRetired",
  "job-cancelled": "nativeHotMissClaimJobCancelled",
  "job-settled": "nativeHotMissClaimJobSettled",
  "job-expired": "nativeHotMissClaimJobExpired",
  "engine-unavailable": "nativeHotMissClaimEngineUnavailable",
  "channel-unavailable": "nativeHotMissClaimChannelUnavailable",
  "conflicting-job": "nativeHotMissClaimConflictingJob",
  "warm-authority-revoked": "nativeHotMissClaimWarmAuthorityRevoked",
  "worker-boot-replaced": "nativeHotMissClaimWorkerBootReplaced",
} as const satisfies Record<NativeClaimRefusal, string>;

export const nativeWarmMissMarks = [
  "nativeHotMissNoLease",
  "nativeHotMissNoLeaseAfterClaim",
  "nativeHotMissNoLeaseHostBusy",
  "nativeHotMissNoLeaseUnavailable",
  "nativeHotMissNoLeaseCapacity",
  "nativeHotMissNoLeaseNotReady",
  "nativeHotMissNoLeaseStartFailed",
  "nativeHotMissNoLeaseExpired",
  "nativeHotMissNoLeaseRevoked",
  "nativeHotMissNoLeaseReplaced",
  "nativeHotMissNoLeaseWorkspaceLost",
  "nativeHotMissNoLeaseNotRequested",
  "nativeHotMissPending",
  "nativeHotMissBindingMismatch",
  "nativeHotMissBindingMismatchOtherChat",
  "nativeHotMissBindingMismatchJournalGeneration",
  "nativeHotMissBindingMismatchBinding",
  "nativeHotMissBindingMismatchGithub",
  "nativeHotMissBindingMismatchTrace",
  "nativeHotMissBindingMismatchModel",
  "nativeHotMissGuestRefused",
  ...Object.values(nativeClaimRefusalMarks),
] as const;
