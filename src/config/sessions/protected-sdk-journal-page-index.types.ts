import type { ProtectedMessage } from "../../../packages/gateway-protocol/src/protected.js";

export type ProtectedSdkJournalPageIndex = {
  version: number;
  generation: string;
  unsupported?: true;
  exchanges: {
    start: number;
    end: number;
    anchors: Pick<ProtectedMessage, "id" | "role" | "createdAt">[];
  }[];
  photos: {
    assetId: string;
    range: { offset: number; bytes: number };
    derived?: { sourceSha256: string; sha256: string; mimeType: string; size: number };
  }[];
};
