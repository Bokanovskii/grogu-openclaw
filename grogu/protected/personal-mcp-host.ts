import {
  createForegroundPersonalReadSlot,
  type ForegroundPersonalReadOperator,
} from "./personal-mcp-foreground-admission.js";
import type { LocalForegroundCalendarList } from "./personal-mcp.js";
import { createPersonalReaderCalendarOperator } from "./personal-reader-control.js";
import type { parseRuntimeSettings } from "./settings.js";

type Connector = Readonly<{
  /** Public identifier; never a source path, credential, or native account identifier. */
  id: string;
  revoked: AbortSignal;
  operator: Omit<ForegroundPersonalReadOperator, "sessionId" | "slot" | "observeStatus"> &
    Required<Pick<ForegroundPersonalReadOperator, "observeStatus">>;
}>;

/** Supplied by trusted host code, never by member requests or runtime JSON. */
export type ProtectedPersonalConnectionHost = Readonly<{
  issuer: string;
  ownerSubject: string;
  profileId: string;
  sessionId: string;
}> &
  (
    | {
        calendar: Connector & Pick<LocalForegroundCalendarList, "selectedCalendars">;
        recentMessages: Connector;
      }
    | {
        calendarReader: Omit<Connector, "operator"> &
          Pick<LocalForegroundCalendarList, "selectedCalendars"> &
          Parameters<typeof createPersonalReaderCalendarOperator>[0];
      }
  );

export function composeProtectedPersonalConnectionHost(
  settings: Pick<
    ReturnType<typeof parseRuntimeSettings>,
    "localPersonalConnections" | "accessIssuer" | "ownerSubject"
  >,
  host?: ProtectedPersonalConnectionHost,
) {
  if (!settings.localPersonalConnections) {
    return undefined;
  }
  if (
    !host ||
    !settings.ownerSubject ||
    host.issuer !== settings.accessIssuer ||
    host.ownerSubject !== settings.ownerSubject ||
    !host.profileId ||
    !host.sessionId ||
    ("calendarReader" in host
      ? !/^[a-f0-9]{64}$/u.test(host.sessionId) ||
        ![host.profileId, host.calendarReader.id, host.calendarReader.generation].every((id) =>
          /^[\w-]{1,256}$/u.test(id),
        )
      : ![host.calendar.id, host.recentMessages.id].every((id) => /^[\w-]{1,256}$/u.test(id)) ||
        host.calendar.id === host.recentMessages.id)
  ) {
    throw new Error(
      "Local personal connections require a matching owner and trusted host binding.",
    );
  }
  const { profileId, sessionId } = host;
  const slot = createForegroundPersonalReadSlot();
  const bind = ({
    id,
    revoked,
    operator: { generation, observeStatus, admit, retire },
  }: Connector) => ({
    id,
    revoked,
    profileId,
    operator: { sessionId, generation, slot, observeStatus, admit, retire },
  });
  if ("calendarReader" in host) {
    const { generation, tls, assertEnabled, selectedCalendars } = host.calendarReader;
    return {
      localForegroundCalendarList: {
        ...bind({
          ...host.calendarReader,
          operator: createPersonalReaderCalendarOperator({
            generation,
            tls,
            assertEnabled,
          }),
        }),
        selectedCalendars,
      },
    };
  }
  return {
    localForegroundCalendarList: {
      ...bind(host.calendar),
      selectedCalendars: host.calendar.selectedCalendars,
    },
    localForegroundRecentMessages: bind(host.recentMessages),
  };
}
