import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import {
  createForegroundPersonalReadSlot,
  type ForegroundPersonalReadOperator,
} from "./personal-mcp-foreground-admission.js";
import type {
  LocalForegroundCalendarList,
  LocalForegroundMessagesConversation,
} from "./personal-mcp.js";
import { createPersonalReaderCalendarOperator } from "./personal-reader-control.js";
import type { parseRuntimeSettings } from "./settings.js";

type Connector = Readonly<{
  /** Public identifier; never a source path, credential, or native account identifier. */
  id: string;
  revoked: AbortSignal;
  operator: Omit<ForegroundPersonalReadOperator, "sessionId" | "slot" | "observeStatus"> &
    Required<Pick<ForegroundPersonalReadOperator, "observeStatus">>;
}>;

type CalendarReader = Omit<Connector, "operator"> &
  Pick<LocalForegroundCalendarList, "selectedCalendars"> &
  Parameters<typeof createPersonalReaderCalendarOperator>[0] & {
    main?: Readonly<{
      admission: Pick<ProtectedAdmissionIdentity, "id" | "revision">;
      model: string;
    }>;
  };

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
    | { calendarReader: CalendarReader }
    | {
        messagesReader: Connector &
          Pick<LocalForegroundMessagesConversation, "reviewedConversation">;
        calendarReader?: CalendarReader;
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
  const calendarReader = host && "calendarReader" in host ? host.calendarReader : undefined;
  const messagesReader = host && "messagesReader" in host ? host.messagesReader : undefined;
  const nativeIds = [
    ...(calendarReader ? [calendarReader.id, calendarReader.generation] : []),
    ...(messagesReader ? [messagesReader.id, messagesReader.operator.generation] : []),
  ];
  const validId = (id: string) => /^[\w-]{1,256}$/u.test(id);
  if (
    !host ||
    !settings.ownerSubject ||
    host.issuer !== settings.accessIssuer ||
    host.ownerSubject !== settings.ownerSubject ||
    !host.profileId ||
    !host.sessionId ||
    ("recentMessages" in host
      ? ![host.calendar.id, host.recentMessages.id].every(validId) ||
        host.calendar.id === host.recentMessages.id
      : !nativeIds.length ||
        !/^[a-f0-9]{64}$/u.test(host.sessionId) ||
        ![host.profileId, ...nativeIds].every(validId) ||
        (calendarReader && calendarReader.id === messagesReader?.id))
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
  if ("recentMessages" in host) {
    return {
      localForegroundCalendarList: {
        ...bind(host.calendar),
        selectedCalendars: host.calendar.selectedCalendars,
      },
      localForegroundRecentMessages: bind(host.recentMessages),
    };
  }
  return {
    ...(calendarReader && {
      localForegroundCalendarList: {
        ...bind({
          ...calendarReader,
          operator: createPersonalReaderCalendarOperator(calendarReader),
        }),
        selectedCalendars: calendarReader.selectedCalendars,
        ...(calendarReader.main && {
          main: {
            model: calendarReader.main.model,
            owner: {
              id: calendarReader.main.admission.id,
              revision: calendarReader.main.admission.revision,
              profileId,
              issuer: host.issuer,
              subject: host.ownerSubject,
            },
          },
        }),
      },
    }),
    ...(messagesReader && {
      localForegroundMessagesReader: {
        ...bind(messagesReader),
        reviewedConversation: messagesReader.reviewedConversation,
      },
    }),
  };
}
