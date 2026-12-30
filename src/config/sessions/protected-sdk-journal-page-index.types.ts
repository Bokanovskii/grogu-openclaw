import type { ProtectedMessage } from "../../../packages/gateway-protocol/src/protected.js";

export type ProtectedSdkJournalPageIndex = {
  version: number;
  generation: string;
  unsupported?: true;
  exchanges: {
    start: number;
    end: number;
    identityKeys?: string[];
    anchors: Pick<ProtectedMessage, "id" | "role" | "createdAt">[];
  }[];
  photos: {
    assetId: string;
    range: { offset: number; bytes: number };
    derived?: { sourceSha256: string; sha256: string; mimeType: string; size: number };
  }[];
  photoReferences: [filename: string, assetId: string, mimeType: string, size: number][];
};

export type SdkJournalPageIndexFields = {
  /** Size charged to the chat for the current encrypted derived index row. */
  pageIndexBytes?: number;
  /** Worker-only transport field; the canonical writer stores it separately. */
  pageIndex?: ProtectedSdkJournalPageIndex;
};
