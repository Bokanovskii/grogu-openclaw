import { expect, it } from "vitest";
import { resolvePnpmLockOverridePlan } from "../../scripts/generate-npm-package-lock.mts";

it("pins the parent to the version selected by a peer-qualified snapshot", () => {
  const plan = resolvePnpmLockOverridePlan({
    packages: {
      "parent@1.0.0": {},
      "proxy@5.0.1": {},
      "proxy@7.0.6": {},
    },
    snapshots: {
      "parent@1.0.0": { dependencies: { proxy: "5.0.1(peer@1.0.0)" } },
      "proxy@5.0.1(peer@1.0.0)": {},
      "proxy@7.0.6": {},
    },
  });

  expect(plan.scopedVersionOverrides["parent@1.0.0"]).toEqual({ proxy: "5.0.1" });
});
