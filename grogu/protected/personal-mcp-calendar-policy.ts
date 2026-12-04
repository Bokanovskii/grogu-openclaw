import { toUSVString } from "node:util";
import { ProtectedCalendarEventListFields } from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import { Memory } from "typebox/system";
import { Value } from "typebox/value";
import {
  createTimeZoneDayKeyFormatter,
  resolveTimezone,
} from "../../src/infra/format-time/format-datetime.js";
import { isPlainObject } from "../../src/infra/plain-object.js";
import type { PersonalMcpReadTool } from "./personal-mcp.js";

const secondsPerDay = 86_400;
const maxWindowSeconds = 31 * secondsPerDay;
const nativeReferenceSeconds = Date.UTC(2001, 0, 1) / 1000;
export const appleCalendarEventListTool = "calendar_list_events";

function nativeInstantSeconds(text: string): number {
  const date = text.slice(0, 10);
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  if (year === 0 || (date >= "1582-10-05" && date < "1582-10-15")) {
    return Number.NaN;
  }
  const unixMs = Date.parse(text);
  const midnight = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(unixMs) || !Number.isFinite(midnight.getTime())) {
    return Number.NaN;
  }
  // Foundation uses Julian dates before the Gregorian cutover in 1582.
  const julian = date < "1582-10-05";
  const julianLeapDay = julian && date.slice(5) === "02-29" && year % 100 === 0 && year % 400 !== 0;
  if (!julianLeapDay && !midnight.toISOString().startsWith(date)) {
    return Number.NaN;
  }
  const completedYear = month <= 2 ? year - 1 : year;
  const correctionDays = julian
    ? Math.floor(completedYear / 100) - Math.floor(completedYear / 400) - 2 - Number(julianLeapDay)
    : 0;
  return (unixMs + correctionDays * secondsPerDay * 1000) / 1000 - nativeReferenceSeconds;
}

type CalendarEvent = { title: string; start: string; end: string } & (
  | { isAllDay: false }
  | { isAllDay: true; startDate: string; endDateExclusive: string; timeZone: string }
);

export function projectAppleCalendarEvents(
  text: string,
  operation: { calendarId: string; start: string; end: string; limit: number },
  selectedIds: readonly string[],
): string {
  return JSON.stringify(validateAppleCalendarEvents(text, operation, selectedIds));
}

export type ScheduledCalendarEvents = Readonly<{
  events: readonly Readonly<Pick<CalendarEvent, "title" | "start" | "end" | "isAllDay">>[];
  truncated: boolean;
}>;

export function projectScheduledCalendarEvents(
  ...[text, operation, selectedIds]: Parameters<typeof projectAppleCalendarEvents>
): ScheduledCalendarEvents {
  const { events, truncated } = validateAppleCalendarEvents(text, operation, selectedIds);
  return Object.freeze({
    events: Object.freeze(
      events.map(({ title, start, end, isAllDay }) => {
        if (
          Buffer.byteLength(title) > 1024 ||
          /[\p{Cc}\p{Bidi_Control}]|\/\/|(?:www\.|\b(?:https?|ftp|mailto|file|data|tel):)|[^\s@]+@[^\s@]+/iu.test(
            title,
          )
        ) {
          throw new Error("The personal connection returned an invalid Calendar title.");
        }
        return Object.freeze({ title, start, end, isAllDay });
      }),
    ),
    truncated,
  });
}

function validateAppleCalendarEvents(
  text: string,
  operation: { calendarId: string; start: string; end: string; limit: number },
  selectedIds: readonly string[],
) {
  const { calendarId, limit } = operation;
  const windowStart = nativeInstantSeconds(operation.start);
  const windowEnd = nativeInstantSeconds(operation.end);
  const invalid = () => new Error("The personal connection returned an invalid Calendar result.");
  const reply: unknown = JSON.parse(text);
  if (!isPlainObject(reply)) {
    throw invalid();
  }
  const { events, truncated } = reply;
  if (
    !Array.isArray(events) ||
    events.length > limit ||
    typeof truncated !== "boolean" ||
    (truncated && events.length !== limit)
  ) {
    throw invalid();
  }
  const projected = events.map((event: unknown): CalendarEvent => {
    if (!isPlainObject(event) || event.calendarId !== calendarId) {
      throw invalid();
    }
    const { title, start, end, isAllDay } = event;
    if (
      typeof title !== "string" ||
      toUSVString(title) !== title ||
      !Value.Check(ProtectedCalendarEventListFields.start, start) ||
      !Value.Check(ProtectedCalendarEventListFields.end, end) ||
      typeof isAllDay !== "boolean"
    ) {
      throw invalid();
    }
    const eventStart = nativeInstantSeconds(start);
    const eventEnd = nativeInstantSeconds(end);
    if (
      !(
        eventStart < windowEnd &&
        eventEnd >= eventStart &&
        (eventEnd > windowStart || (eventStart === windowStart && eventEnd === windowStart))
      )
    ) {
      throw invalid();
    }
    const row = { title, start, end };
    let projectedEvent: CalendarEvent;
    if (isAllDay) {
      const { timeZone } = event;
      if (typeof timeZone !== "string" || timeZone.length > 128) {
        throw invalid();
      }
      const zone = resolveTimezone(timeZone.replace(/^GMT(?=[+-])/u, ""));
      if (!zone) {
        throw invalid();
      }
      const dayKey = createTimeZoneDayKeyFormatter(zone);
      const startDate = dayKey(new Date(Math.round((eventStart + nativeReferenceSeconds) * 1000)));
      const endDateExclusive = dayKey(
        new Date(Math.round((eventEnd + nativeReferenceSeconds) * 1000)),
      );
      if (
        event.startDate !== startDate ||
        event.endDateExclusive !== endDateExclusive ||
        endDateExclusive <= startDate
      ) {
        throw invalid();
      }
      projectedEvent = { ...row, isAllDay, startDate, endDateExclusive, timeZone };
    } else {
      projectedEvent = { ...row, isAllDay };
    }
    if (
      Object.values(projectedEvent).some(
        (value) => typeof value === "string" && selectedIds.some((id) => value.includes(id)),
      )
    ) {
      throw invalid();
    }
    return projectedEvent;
  });
  return { events: projected, truncated };
}

function freezePolicy<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    // TypeBox stores refinements in non-enumerable schema properties.
    for (const key of Reflect.ownKeys(value)) {
      freezePolicy(Object.getOwnPropertyDescriptor(value, key)?.value);
    }
    Object.freeze(value);
  }
  return value;
}

/** The composition owner must supply the same reviewed IDs used to launch CalendarMCP. */
export function createAppleCalendarReadPolicy(
  selectedCalendarIds: readonly string[],
): readonly PersonalMcpReadTool[] {
  const ids = [...selectedCalendarIds];
  if (
    !ids.length ||
    ids.some(
      (id) =>
        typeof id !== "string" || toUSVString(id) !== id || /^[\p{White_Space}\u200b]*$/u.test(id),
    ) ||
    new Set(ids).size !== ids.length
  ) {
    throw new Error("Apple Calendar requires a nonempty selection of unique, valid calendar IDs.");
  }

  const empty = Type.Object({}, { additionalProperties: false });
  const {
    start: startSchema,
    end: endSchema,
    limit,
  } = Memory.Clone(ProtectedCalendarEventListFields);
  const events = Type.Refine(
    Type.Object(
      {
        calendarId: Type.Enum(ids),
        start: startSchema,
        end: endSchema,
        limit: Type.Optional(limit),
      },
      { additionalProperties: false },
    ),
    ({ start, end }) => {
      const duration = nativeInstantSeconds(end) - nativeInstantSeconds(start);
      return duration > 0 && duration <= maxWindowSeconds;
    },
  );
  return freezePolicy([
    { name: "calendar_status", arguments: empty },
    { name: "calendar_list_calendars", arguments: empty },
    { name: appleCalendarEventListTool, arguments: events },
  ]);
}
