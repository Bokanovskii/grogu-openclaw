import { z } from "zod";

const packageMetadataSchema = z
  .object({
    version: z.string(),
    packageManager: z.string().regex(/^pnpm@[0-9.]+\+/),
    openclaw: z
      .object({
        updateAdmissionProtocol: z.number().int().nonnegative(),
        schemaVersions: z
          .object({
            state: z.number().int().nonnegative(),
            agent: z.number().int().nonnegative(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export function parsePackageMetadata(value: unknown) {
  const metadata = packageMetadataSchema.parse(value);
  return {
    version: metadata.version,
    packageManager: metadata.packageManager,
    stateSchemaVersion: metadata.openclaw.schemaVersions.state,
    agentSchemaVersion: metadata.openclaw.schemaVersions.agent,
    updateAdmissionProtocol: metadata.openclaw.updateAdmissionProtocol,
  };
}
