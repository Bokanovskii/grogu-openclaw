import { describe, expect, it, vi } from "vitest";
import {
  findExpiredDeprecatedDoctorRecords,
  main,
} from "../../scripts/check-doctor-deprecation-registry.js";
import * as registry from "../../src/commands/doctor/shared/deprecation-compat.js";
import { createCapturedIo } from "../helpers/captured-io.js";

const deadlineRecord = {
  code: "doctor-test-deadline",
  status: "deprecated",
  removeAfter: "2026-07-26",
} as const;

describe("doctor deprecation registry guard", () => {
  it.each([
    ["before", "2026-07-25", 0],
    ["on", "2026-07-26", 1],
    ["after", "2026-07-27", 1],
  ])("handles the %s-deadline date", (_label, asOf, expectedCount) => {
    expect(findExpiredDeprecatedDoctorRecords([deadlineRecord], asOf)).toHaveLength(expectedCount);
  });

  it("leaves removal-pending records in the explicit review queue", () => {
    expect(
      findExpiredDeprecatedDoctorRecords(
        [{ ...deadlineRecord, status: "removal-pending" }],
        "2026-08-08",
      ),
    ).toEqual([]);
  });

  it("prints every offending code and date with actionable guidance", () => {
    const record = {
      ...deadlineRecord,
      owner: "config",
      introduced: "2026-04-26",
      source: "legacyKey",
      migration: "test migration",
      replacement: "newKey",
      docsPath: "/cli/doctor",
      tests: [],
    } satisfies registry.DoctorDeprecationCompatRecord;
    const readRegistry = vi.spyOn(registry, "listDoctorDeprecationCompatRecords");
    readRegistry.mockReturnValueOnce([
      record,
      { ...record, code: "doctor-test-second-deadline", removeAfter: "2026-08-08" },
      { ...record, code: "doctor-test-pending", status: "removal-pending" },
    ]);
    const { io, readStderr } = createCapturedIo();
    try {
      expect(main(["--as-of", "2026-08-08"], io)).toBe(1);
      const stderr = readStderr();

      expect(stderr).toContain("doctor-test-deadline: removeAfter 2026-07-26");
      expect(stderr).toContain("doctor-test-second-deadline: removeAfter 2026-08-08");
      expect(stderr).not.toContain("doctor-test-pending");
      expect(stderr).toContain("Remove each migration after supported-upgrade proof");
      expect(stderr).toContain("move it to removal-pending with a documented blocker");
    } finally {
      readRegistry.mockRestore();
    }
  });
});
