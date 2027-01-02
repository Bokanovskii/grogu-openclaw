import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { packageActivationRuntimeIdentity } from "./package-update-activation-paths.js";
import type { ImmutableInstallRecord } from "./update-immutable-install-schema.js";
import { inspectImmutableInstall } from "./update-immutable-install.js";

const { read } = vi.hoisted(() => ({
  read: vi.fn<typeof import("./update-immutable-install-record.js").readImmutableInstallRecord>(),
}));
vi.mock("./update-immutable-install-record.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-immutable-install-record.js")>()),
  readImmutableInstallRecord: read,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const currentSha = "a".repeat(40);
const nextSha = "b".repeat(40);
const buildDigest = "c".repeat(64);
let root: string;
let record: ImmutableInstallRecord;
const pointer = () => fs.readlink(path.join(root, "current"));
const identity = (file: string) => {
  const stat = fsSync.lstatSync(file);
  return `${stat.dev}:${stat.ino}`;
};

beforeEach(async () => {
  vi.resetAllMocks();
  const parent = await fs.realpath(dirs.make("openclaw-immutable-adapter-"));
  root = path.join(parent, "installation");
  const currentPath = path.join(root, "releases", currentSha);
  await fs.mkdir(currentPath, { recursive: true, mode: 0o755 });
  await fs.writeFile(path.join(currentPath, "serving"), "previous Gateway bytes");
  await fs.symlink(`releases/${currentSha}`, path.join(root, "current"));
  const runtime = await fs.realpath(process.execPath);
  // The Testbox runner is unprivileged; preserve real inode, mode, and pointer
  // observations while projecting the installation's required root ownership.
  const lstat = fsSync.lstatSync;
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    const stat = lstat(...args);
    if (stat && String(args[0]).startsWith(`${parent}${path.sep}`)) {
      Object.defineProperty(stat, "uid", { value: typeof stat.uid === "bigint" ? 0n : 0 });
    }
    return stat;
  });
  if (process.geteuid) {
    vi.spyOn(process, "geteuid").mockReturnValue(0);
  }
  record = {
    revision: 0,
    descriptor: {
      version: 1,
      kind: "immutable",
      root,
      rootIdentity: identity(root),
      releasesIdentity: identity(path.join(root, "releases")),
      current: {
        sha: currentSha,
        path: currentPath,
        identity: identity(currentPath),
        pointerIdentity: identity(path.join(root, "current")),
        buildDigest,
      },
      service: {
        unit: "openclaw-fixture.service",
        scope: "system",
        account: "openclaw-fixture",
        stateDir: path.join(parent, "state"),
        configPath: path.join(parent, "state", "openclaw.json"),
        profile: null,
      },
      runtime: { path: runtime, identity: packageActivationRuntimeIdentity(runtime) },
      source: "https://github.com/openclaw/openclaw.git",
    },
    prepared: null,
  };
  read.mockImplementation(async () => record);
});
afterEach(() => vi.restoreAllMocks());

it("recognizes only an explicitly adopted release layout", async () => {
  read.mockResolvedValueOnce(null);
  await expect(inspectImmutableInstall(record.descriptor.current.path)).rejects.toThrow(
    "not adopted",
  );
  expect(await inspectImmutableInstall(path.join(root, "current"))).toEqual({
    root,
    currentSha,
    currentPath: record.descriptor.current.path,
  });
  expect(await inspectImmutableInstall(path.dirname(root))).toBeNull();
  expect(await pointer()).toBe(`releases/${currentSha}`);
});

it("leaves an ordinary checkout with an unrelated current file to its existing updater", async () => {
  const checkout = dirs.make("openclaw-ordinary-checkout-");
  await fs.mkdir(path.join(checkout, ".git"));
  await fs.writeFile(path.join(checkout, "current"), "operator notes");

  await expect(inspectImmutableInstall(checkout)).resolves.toBeNull();

  expect(read).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(checkout, "current"), "utf8")).toBe("operator notes");
});

it("refuses a replaced pointer without changing the adopted generation", async () => {
  await fs.mkdir(path.join(root, "releases", nextSha), { mode: 0o755 });
  await fs.unlink(path.join(root, "current"));
  await fs.symlink(`releases/${nextSha}`, path.join(root, "current"));
  await expect(inspectImmutableInstall(root)).rejects.toThrow("changed since adoption");
  expect(await pointer()).toBe(`releases/${nextSha}`);
});

it("recognizes an adopted absolute pointer to the same contained generation", async () => {
  const current = path.join(root, "current");
  await fs.unlink(current);
  await fs.symlink(record.descriptor.current.path, current);
  record.descriptor.current.pointerIdentity = identity(current);

  await expect(inspectImmutableInstall(root)).resolves.toMatchObject({
    root,
    currentSha,
    currentPath: record.descriptor.current.path,
  });
  expect(await pointer()).toBe(record.descriptor.current.path);
});

it.each(["relative", "absolute"])("refuses a %s current pointer outside releases", async (form) => {
  const foreign = path.join(path.dirname(root), "foreign", currentSha);
  await fs.mkdir(foreign, { recursive: true, mode: 0o755 });
  const current = path.join(root, "current");
  const target = form === "absolute" ? foreign : path.relative(root, foreign);
  await fs.unlink(current);
  await fs.symlink(target, current);
  record.descriptor.current.pointerIdentity = identity(current);

  await expect(inspectImmutableInstall(root)).rejects.toThrow(/current must|contained/u);
  expect(await pointer()).toBe(target);
});
