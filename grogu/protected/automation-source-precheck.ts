const MAX_CURSOR_LENGTH = 512;
const READ_TIMEOUT_MS = 30_000;

/**
 * Reads a content-free connector position, such as a Gmail history ID or the newest
 * Messages metadata timestamp. Returns undefined when the automation watches no source.
 */
export type ProtectedAutomationSourceCursorReader = (input: {
  profileId: string;
  automationId: string;
  version: string;
  signal: AbortSignal;
}) => Promise<string | undefined>;

export type ProtectedAutomationSourcePrecheck = ReturnType<
  typeof createProtectedAutomationSourcePrecheck
>;

/**
 * Lets a scheduled check skip its model run when its watched source has not moved since the
 * last successful run. Seen cursors are process memory only, so a restart runs the model once.
 */
export function createProtectedAutomationSourcePrecheck(options: {
  readCursor: ProtectedAutomationSourceCursorReader;
  recordSkip: (input: { profileId: string; now: number }) => Promise<unknown>;
  now?: () => number;
}) {
  const seen = new Map<string, { profileId: string; version: string; cursor: string }>();
  const run = { skip: false as const, succeeded: () => {} };
  return {
    async check(input: {
      profileId: string;
      automation: { id: string; version: string };
    }): Promise<{ skip: true } | { skip: false; succeeded: () => void }> {
      const { profileId, automation } = input;
      let cursor: string | undefined;
      try {
        cursor = await options.readCursor({
          profileId,
          automationId: automation.id,
          version: automation.version,
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
      } catch {
        // An unreadable source must not hide new activity; the model run checks it directly.
        return run;
      }
      if (typeof cursor !== "string" || !cursor || cursor.length > MAX_CURSOR_LENGTH) {
        return run;
      }
      const last = seen.get(automation.id);
      if (
        last?.profileId === profileId &&
        last.version === automation.version &&
        last.cursor === cursor
      ) {
        try {
          await options.recordSkip({ profileId, now: (options.now ?? Date.now)() });
        } catch {
          // Content-free telemetry must not turn an unchanged source into a failed check.
          process.stderr.write("Protected automation precheck skip could not be counted.\n");
        }
        return { skip: true };
      }
      const observed = { profileId, version: automation.version, cursor };
      return { skip: false, succeeded: () => seen.set(automation.id, observed) };
    },
  };
}
