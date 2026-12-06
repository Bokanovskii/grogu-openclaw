import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProtectedAdmission } from "../../src/state/protected-admission.js";
import { isProtectedAdmissionCurrent } from "./admission-store.js";
import { isPublicCopilotAccountEndpoint } from "./copilot-account-endpoints.js";
import { PRIVATE_CONNECTOR_COPILOT_MODEL } from "./main-connector-grant.js";
import { isMainConnectorLoopback } from "./main-connector-tools/contract.js";
import { composeProtectedPersonalConnectionHost } from "./personal-mcp-host.js";
import { sparky, type parseRuntimeSettings } from "./settings.js";

const pinPath = "/private/etc/ai.grogu.personal-reader-runtime.json";
const tlsLimit = 64 * 1024;
const identifier = /^[A-Za-z0-9_-]{1,256}$/u;
const sessionDigest = /^[a-f0-9]{64}$/u;
const unavailable = () => new Error("Installed Seaglass requires current, trusted reader pins.");

function isExactRecord<K extends string>(
  value: unknown,
  ...keys: K[]
): value is Record<K, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function tlsPath(value: unknown): value is string {
  return (
    matches(value, /^\/[A-Za-z0-9._/-]+$/u) &&
    value
      .split("/")
      .slice(1)
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

async function readRootFile(file: string, limit: number, mode: number, gid?: number) {
  // The trusted ancestors, not a caller's configuration directory, anchor each file.
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const info = await fs.lstat(dir);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw unavailable();
    }
    if (dir === "/") {
      break;
    }
  }
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== 0 ||
      info.nlink !== 1 ||
      (info.mode & 0o7777) !== mode ||
      (gid !== undefined && info.gid !== gid) ||
      info.size <= 0 ||
      info.size > limit
    ) {
      throw unavailable();
    }
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) {
      throw unavailable();
    }
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseCalendarPin(value: unknown, messagesConnectionId: string) {
  if (value === undefined) {
    return undefined;
  }
  if (!isExactRecord(value, "connectionId", "registrationGeneration", "calendars")) {
    throw unavailable();
  }
  const { connectionId, registrationGeneration, calendars } = value;
  if (
    !matches(connectionId, identifier) ||
    connectionId === messagesConnectionId ||
    !matches(registrationGeneration, identifier) ||
    !Array.isArray(calendars)
  ) {
    throw unavailable();
  }
  // An empty list reads every granted calendar. Labels and native IDs are validated again by
  // the Calendar reader that consumes them.
  const selectedCalendars = calendars.map((entry: unknown) => {
    if (
      !isExactRecord(entry, "calendarId", "label") ||
      typeof entry.calendarId !== "string" ||
      typeof entry.label !== "string"
    ) {
      throw unavailable();
    }
    return { calendarId: entry.calendarId, label: entry.label };
  });
  return { connectionId, registrationGeneration, selectedCalendars };
}

function parsePins(bytes: Buffer) {
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const keys = ["profileId", "sessionId", "connectionId", "registrationGeneration", "tls"] as const;
  if (
    !(
      isExactRecord(raw, ...keys) ||
      (isExactRecord(raw, ...keys, "calendar") && raw.calendar !== undefined)
    )
  ) {
    throw unavailable();
  }
  const { profileId, sessionId, connectionId, registrationGeneration, tls } = raw;
  if (
    !matches(profileId, identifier) ||
    !matches(sessionId, sessionDigest) ||
    !matches(connectionId, identifier) ||
    !matches(registrationGeneration, identifier) ||
    !isExactRecord(tls, "ca", "cert", "key") ||
    !tlsPath(tls.ca) ||
    !tlsPath(tls.cert) ||
    !tlsPath(tls.key) ||
    new Set([tls.ca, tls.cert, tls.key]).size !== 3 ||
    [tls.ca, tls.cert, tls.key].includes(pinPath)
  ) {
    throw unavailable();
  }
  return {
    binding: { profileId, sessionId, connectionId, registrationGeneration },
    calendar: parseCalendarPin("calendar" in raw ? raw.calendar : undefined, connectionId),
    tls: { ca: tls.ca, cert: tls.cert, key: tls.key },
  };
}

export async function loadInstalledSeaglass(
  settings: Pick<
    ReturnType<typeof parseRuntimeSettings>,
    "localPersonalConnections" | "accessIssuer" | "ownerSubject" | "stateDir"
  >,
  admissions: readonly ProtectedAdmission[],
  assertStateCurrent: () => void,
  shutdown: AbortSignal,
  modelBaseUrl: string | undefined,
  privateCopilotOrigin?: string,
) {
  if (!settings.localPersonalConnections) {
    return undefined;
  }
  const owner = admissions.find(
    ({ status, issuer, subject }) =>
      status === "approved" &&
      issuer === settings.accessIssuer &&
      subject === settings.ownerSubject,
  );
  const gid = process.getegid?.();
  if (
    process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY !== "1" ||
    !settings.ownerSubject ||
    !owner?.subject ||
    !owner.profileId ||
    !Number.isSafeInteger(owner.revision) ||
    owner.revision < 1 ||
    !gid
  ) {
    throw unavailable();
  }
  const admission = { ...owner, profileId: owner.profileId, subject: owner.subject };
  const revoked = new AbortController();
  const lifetime = AbortSignal.any([shutdown, revoked.signal]);
  const checkCurrent = (signal: AbortSignal) => {
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    assertStateCurrent();
  };
  try {
    checkCurrent(lifetime);
    const bytes = await readRootFile(pinPath, 4096, 0o644);
    const { binding, calendar, tls } = parsePins(bytes);
    if (binding.profileId !== admission.profileId) {
      throw unavailable();
    }
    const calendarBinding = calendar && {
      profileId: binding.profileId,
      sessionId: binding.sessionId,
      connectionId: calendar.connectionId,
      registrationGeneration: calendar.registrationGeneration,
    };
    const assertEnabled = async (requested: typeof binding, signal: AbortSignal) => {
      checkCurrent(signal);
      if (
        !isDeepStrictEqual(requested, binding) &&
        !(calendarBinding && isDeepStrictEqual(requested, calendarBinding))
      ) {
        throw unavailable();
      }
      if (!(await isProtectedAdmissionCurrent(settings.stateDir, admission))) {
        revoked.abort(unavailable());
        throw unavailable();
      }
      if (!(await readRootFile(pinPath, 4096, 0o644).catch(() => undefined))?.equals(bytes)) {
        revoked.abort(unavailable());
        throw unavailable();
      }
      checkCurrent(signal);
    };
    const [ca, cert, key] = await Promise.all([
      readRootFile(tls.ca, tlsLimit, 0o644),
      readRootFile(tls.cert, tlsLimit, 0o644),
      readRootFile(tls.key, tlsLimit, 0o640, gid),
    ]);
    await assertEnabled(binding, lifetime);
    const qualifiedCopilot =
      privateCopilotOrigin !== undefined && isPublicCopilotAccountEndpoint(privateCopilotOrigin);
    // Native owner chats read without a private model route; only private replay needs one.
    const privateRoute = qualifiedCopilot || isMainConnectorLoopback(modelBaseUrl);
    return composeProtectedPersonalConnectionHost(settings, {
      issuer: admission.issuer,
      ownerSubject: admission.subject,
      profileId: admission.profileId,
      sessionId: binding.sessionId,
      messagesReader: {
        id: binding.connectionId,
        generation: binding.registrationGeneration,
        tls: { ca, cert, key },
        revoked: lifetime,
        ...(privateRoute && {
          main: {
            admission,
            model: qualifiedCopilot ? PRIVATE_CONNECTOR_COPILOT_MODEL : sparky.id,
          },
        }),
        mainOnly: true,
        assertEnabled,
      },
      ...(calendar && {
        calendarReader: {
          id: calendar.connectionId,
          generation: calendar.registrationGeneration,
          selectedCalendars: calendar.selectedCalendars,
          tls: { ca, cert, key },
          revoked: lifetime,
          assertEnabled,
        },
      }),
    });
  } catch {
    // Neither provisioned paths nor assertion hashes belong in startup diagnostics.
    throw unavailable();
  }
}
