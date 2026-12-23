import fs from "node:fs";
import path from "node:path";
import { telemetryDatabaseName } from "./telemetry-contract.js";

/** The trace store belongs to the protected listener's service user. */
export function resolveProtectedTelemetryDatabase(directory: string, create: boolean) {
  if (create) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const owner = process.getuid?.();
  const directoryStat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!directoryStat) {
    return undefined;
  }
  if (
    !directoryStat.isDirectory() ||
    (directoryStat.mode & 0o077) !== 0 ||
    directoryStat.uid !== owner
  ) {
    throw new Error("Protected telemetry requires an owner-only directory");
  }
  const filename = path.join(directory, telemetryDatabaseName);
  for (const suffix of ["", "-wal", "-shm"]) {
    const stat = fs.lstatSync(filename + suffix, { throwIfNoEntry: false });
    if (!stat && suffix === "" && !create) {
      return undefined;
    }
    if (
      stat &&
      (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== owner)
    ) {
      throw new Error("Protected telemetry requires owner-only regular SQLite files");
    }
  }
  return filename;
}
