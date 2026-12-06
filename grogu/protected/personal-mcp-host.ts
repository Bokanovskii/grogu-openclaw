import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import type { ExistingOrdinaryChatPrivacyTarget } from "./deployment-control.js";
import {
  createForegroundPersonalReadSlot,
  type ForegroundPersonalReadOperator,
} from "./personal-mcp-foreground-admission.js";
import type {
  LocalForegroundCalendarList,
  LocalForegroundMessagesConversation,
} from "./personal-mcp.js";
import { createPersonalReaderForegroundOperator } from "./personal-reader-control.js";
import type { parseRuntimeSettings } from "./settings.js";

type Connector = Readonly<{
  /** Public identifier; never a source path, credential, or native account identifier. */
  id: string;
  revoked: AbortSignal;
  operator: Omit<ForegroundPersonalReadOperator, "sessionId" | "slot" | "observeStatus"> &
    Required<Pick<ForegroundPersonalReadOperator, "observeStatus">>;
}>;

type MainRegistration = Readonly<{
  admission: Pick<ProtectedAdmissionIdentity, "id" | "revision">;
  model: string;
  ordinary?: ExistingOrdinaryChatPrivacyTarget;
}>;

type FixedReader = Omit<Connector, "operator"> &
  Parameters<typeof createPersonalReaderForegroundOperator>[0];

type ReviewedMessages = Pick<LocalForegroundMessagesConversation, "reviewedConversation">;
type MessagesReader = FixedReader &
  (
    | (ReviewedMessages & { main?: MainRegistration })
    | ({ main: MainRegistration } & Partial<ReviewedMessages>)
  ) & { mainOnly?: true };

type CalendarReader = FixedReader &
  Pick<LocalForegroundCalendarList, "selectedCalendars"> & {
    main?: MainRegistration;
  };

/** Supplied by trusted host code, never by member requests. */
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
    | { recentMessages: Connector; calendarReader?: CalendarReader }
    | {
        messagesReader: MessagesReader;
        recentMessages?: never;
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
  const recentMessages = host && "recentMessages" in host ? host.recentMessages : undefined;
  const messagesReader = host && "messagesReader" in host ? host.messagesReader : undefined;
  const nativeIds = [
    ...(calendarReader ? [calendarReader.id, calendarReader.generation] : []),
    ...(messagesReader ? [messagesReader.id, messagesReader.generation] : []),
    ...(recentMessages ? [recentMessages.id, recentMessages.operator.generation] : []),
  ];
  const validId = (id: string) => /^[\w-]{1,256}$/u.test(id);
  if (
    !host ||
    !settings.ownerSubject ||
    host.issuer !== settings.accessIssuer ||
    host.ownerSubject !== settings.ownerSubject ||
    !host.profileId ||
    !host.sessionId ||
    (messagesReader && recentMessages) ||
    ("calendar" in host
      ? ![host.calendar.id, host.recentMessages.id].every(validId) ||
        host.calendar.id === host.recentMessages.id
      : !nativeIds.length ||
        !/^[a-f0-9]{64}$/u.test(host.sessionId) ||
        ![host.profileId, ...nativeIds].every(validId) ||
        (calendarReader &&
          (calendarReader.id === messagesReader?.id || calendarReader.id === recentMessages?.id)))
  ) {
    throw new Error(
      "Local personal connections require a matching owner and trusted host binding.",
    );
  }
  const { profileId, sessionId } = host;
  const slot = createForegroundPersonalReadSlot();
  const bindMain = ({ admission, model, ordinary }: MainRegistration) => ({
    model,
    ...(ordinary && { ordinary: { ...ordinary, sessionHash: sessionId } }),
    owner: {
      id: admission.id,
      revision: admission.revision,
      profileId,
      issuer: host.issuer,
      subject: host.ownerSubject,
    },
  });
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
  const recent = recentMessages && {
    localForegroundRecentMessages: bind(recentMessages),
  };
  if ("calendar" in host) {
    return {
      localForegroundCalendarList: {
        ...bind(host.calendar),
        selectedCalendars: host.calendar.selectedCalendars,
      },
      ...recent,
    };
  }
  return {
    ...recent,
    ...(calendarReader && {
      localForegroundCalendarList: {
        ...bind({
          ...calendarReader,
          operator: createPersonalReaderForegroundOperator(calendarReader),
        }),
        selectedCalendars: calendarReader.selectedCalendars,
        ...(calendarReader.main && { main: bindMain(calendarReader.main) }),
      },
    }),
    ...(messagesReader && {
      localForegroundMessagesReader: {
        ...bind({
          ...messagesReader,
          operator: createPersonalReaderForegroundOperator(messagesReader),
        }),
        ...(messagesReader.reviewedConversation && {
          reviewedConversation: messagesReader.reviewedConversation,
        }),
        ...(messagesReader.main && { main: bindMain(messagesReader.main) }),
        ...(messagesReader.mainOnly && { mainOnly: true as const }),
      },
    }),
  };
}
