# Read-only Apple Calendar source

This standalone MCP server reads Apple Calendar through EventKit, the macOS calendar framework. It uses standard input and output and does not use a network connection.

The stdio server does not request Calendar permission. It does not open Calendar.app or invoke AppleScript. It does not expose writes, prompts, or resources. macOS grants full Calendar access to the process identity, but the server queries only the selected calendars. The [Calendar Reader app](../personal-reader-release.md#personal-reader-release-companion) uses the same executable for the user-initiated permission request and for reads. Re-grant Calendar access after replacing an ad-hoc local build; the fixed identifier and path do not carry the old grant to new bytes.

The pinned [Apple-Calendar-MCP source](https://github.com/JonathanRReed/Apple-MCPs/tree/e356e70b71c03642d83a57dc24ab0b2fdcaff7ab/Apple-Calendar-MCP) is a reference, not a dependency. Its standalone server can fall back to Calendar.app, and its native helper can request access and write. This first-party source does not copy or run that code.

## Tool contract

Pass one exact EventKit calendar identifier per launch argument, or the single argument `--all-calendars` to read every calendar that macOS grants. The launcher owns these arguments, not the MCP caller. An empty selection or a blank argument disables all reads. Duplicate identifiers count once, but distinct calendars with the same title remain distinct. EventKit identifiers belong to the native store and can change after a sync.

| Tool                      | Arguments                                         | Successful result                                       |
| ------------------------- | ------------------------------------------------- | ------------------------------------------------------- |
| `calendar_status`         | `{}`                                              | `{"status":"ready"}` or a non-ready status              |
| `calendar_list_calendars` | `{}`                                              | `{"calendars":[{"id":"example-id","title":"Example"}]}` |
| `calendar_list_events`    | `start`, `end`, optional `calendarId` and `limit` | `{"events":[],"truncated":false}` for an empty window   |

`not_configured` means the launch selection is absent or invalid. `denied` means macOS does not grant full Calendar access. `unavailable` means the source cannot resolve a selected calendar or read valid native data. Status and calendar listing require every selected identifier to resolve. Event reads require only the requested identifier to resolve. Selected mode requires `calendarId`. In all-calendars mode, `calendar_list_calendars` lists every calendar, `calendarId` is optional, and omitting it reads all calendars; each event then also includes its calendar's runtime `calendarName`, bounded like titles, or `Calendar` when the name is empty, too long, or has control characters.

Read failures return `isError: true` and a `code` field. Other read errors are `calendar_not_selected` and `invalid_arguments`. Tool results include the same JSON in `structuredContent` and in one text item.

The event window starts at `start` and excludes `end`. Use RFC 3339 timestamps with a UTC designator or numeric offset and at most three fractional digits. The window must be positive and no longer than 31 days of 24 hours each. Omit `limit` to return at most 50 events. The server accepts limits from 1 to 100. `truncated` means at least one more match exists. The response follows EventKit enumeration order and does not supply a page cursor.

Each event includes `calendarId`, `title`, `start`, `end`, and `isAllDay`. The timestamps use UTC. Each all-day event also includes `startDate`, `endDateExclusive`, and `timeZone` in the default time zone that EventKit uses. The server returns each matching occurrence of a recurring event that EventKit supplies. It does not expand rules itself or collapse occurrences.

The reviewed `apple-calendar-scheduled-v1` provider launches the same reader with a fixed internal mode. In that mode the reader advertises and accepts only `calendar_list_scheduled_events_v1`, with the same argument schema and limits. It adds `location`, `calendarName`, and `attendeeCount` to an event when available from EventKit. Missing fields are omitted; zero attendees is distinct from an absent count. The reader does not extract notes, event URLs, or attendee identities. Scheduled text and results are bounded; rejected values produce a content-free error. The foreground catalog and event shape are unchanged.

## Source qualification

From the repository root on macOS, compile the production source without running it. Run the synthetic tests with a fake store. The tests do not link EventKit, query Calendar, or request permission.

```sh
(
  set -eu
  cd grogu/protected/calendar-mcp
  out=$(mktemp -d)
  trap 'rm -f "$out/calendar-mcp" "$out/calendar-tests"; rmdir "$out"' EXIT
  swiftc -warnings-as-errors CalendarReader.swift CalendarMCP.swift EventKitStore.swift \
    CalendarPermission.swift main.swift \
    -o "$out/calendar-mcp"
  swiftc -warnings-as-errors CalendarReader.swift CalendarMCP.swift CalendarMCPTests.swift \
    -o "$out/calendar-tests"
  "$out/calendar-tests"
)
```

Native qualification is separate. On the intended macOS 14 or later host, use the approved process identity and seeded test calendars. Make sure that macOS grants or denies access as expected without a prompt from this server. Make sure that a selected calendar reads correctly, a same-name excluded calendar stays out, and native recurrence and all-day dates match the fixtures. This change does not install or activate the source.
