import { toUSVString } from "node:util";
import { Type } from "typebox";
import type { PersonalMcpReadTool } from "./personal-mcp.js";

const secondsPerDay = 86_400;
const maxWindowSeconds = 31 * secondsPerDay;
const nativeReferenceSeconds = Date.UTC(2001, 0, 1) / 1000;
const instant = Type.String({
  pattern:
    "^[0-9]{4}-(0[1-9]|1[0-2])-([0-2][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]{1,3})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$",
});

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
  const events = Type.Refine(
    Type.Object(
      {
        calendarId: Type.Enum(ids),
        start: instant,
        end: instant,
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 50 })),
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
    { name: "calendar_list_events", arguments: events },
  ]);
}
