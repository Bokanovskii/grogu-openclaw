import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runExec = vi.hoisted(() => vi.fn());
const realMkdirSync = fs.mkdirSync.bind(fs);
const realMkdtempSync = fs.mkdtempSync.bind(fs);
const realRmSync = fs.rmSync.bind(fs);
const realWriteFileSync = fs.writeFileSync.bind(fs);
const realRealpathSyncNative = fs.realpathSync.native.bind(fs.realpathSync);
const realCpSync = fs.cpSync.bind(fs);

vi.mock("../process/exec.js", () => ({
  runExec,
}));

describe("browser maintenance trash export", () => {
  let testRoot = "";
  let homeDir = "";
  let tmpDir = "";

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    testRoot = realRealpathSyncNative(
      realMkdtempSync(path.join(os.tmpdir(), "openclaw-browser-maintenance-")),
    );
    homeDir = path.join(testRoot, "home", "test");
    tmpDir = path.join(testRoot, "tmp");
    realMkdirSync(path.join(homeDir, ".Trash"), { recursive: true, mode: 0o700 });
    realMkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    runExec.mockReset();
    vi.spyOn(os, "homedir").mockReturnValue(homeDir);
    vi.spyOn(os, "tmpdir").mockReturnValue(tmpDir);
    vi.spyOn(fs.realpathSync, "native").mockImplementation((candidate) =>
      realRealpathSyncNative(candidate),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (testRoot) {
      realRmSync(testRoot, { recursive: true, force: true });
    }
  });

  function writeTrashTarget(name = "demo"): string {
    const target = path.join(tmpDir, name);
    realWriteFileSync(target, "demo");
    return target;
  }

  function expectTrashDestination(
    destination: string,
    target: string,
    trashDir = path.join(homeDir, ".Trash"),
  ) {
    expect(destination.startsWith(`${trashDir}${path.sep}`)).toBe(true);
    expect(path.basename(destination)).toBe(path.basename(target));
    expect(fs.realpathSync.native(destination)).toBe(destination);
    const reservation = path.dirname(destination);
    expect(reservation).not.toBe(trashDir);
    const stat = fs.lstatSync(reservation);
    expect(stat.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o700);
    }
  }

  function expectMovedTarget(target: string, destination: string, trashDir?: string) {
    expectTrashDestination(destination, target, trashDir);
    expect(fs.readFileSync(destination, "utf8")).toBe("demo");
    expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
  }

  it.each(["direct", "symlinked"] as const)(
    "reserves a private trash destination under a %s home without PATH commands",
    async (home) => {
      let trashDir = path.join(homeDir, ".Trash");
      if (home === "symlinked") {
        const resolvedHome = path.join(testRoot, "real", "home", "test");
        trashDir = path.join(resolvedHome, ".Trash");
        realMkdirSync(trashDir, { recursive: true, mode: 0o700 });
        realRmSync(homeDir, { recursive: true });
        fs.symlinkSync(resolvedHome, homeDir, process.platform === "win32" ? "junction" : "dir");
      } else {
        realRmSync(trashDir, { recursive: true });
      }
      const renameSync = vi.spyOn(fs, "renameSync");
      const cpSync = vi.spyOn(fs, "cpSync");
      const rmSync = vi.spyOn(fs, "rmSync");
      const { movePathToTrash } = await import("./browser-maintenance.js");
      const target = writeTrashTarget();
      const original = fs.lstatSync(target, { bigint: true });
      const moved = await movePathToTrash(target);
      expectMovedTarget(target, moved, trashDir);
      expect(runExec).not.toHaveBeenCalled();
      if (process.platform !== "win32") {
        expect(fs.lstatSync(trashDir).mode & 0o777).toBe(0o700);
      }
      expect(fs.lstatSync(moved, { bigint: true }).ino).toBe(original.ino);
      expect(renameSync).toHaveBeenCalledWith(target, moved);
      expect(cpSync).not.toHaveBeenCalled();
      expect(rmSync).not.toHaveBeenCalled();
      expect(fs.readdirSync(path.join(homeDir, ".Trash"))).toEqual([
        path.basename(path.dirname(moved)),
      ]);
    },
  );

  it.each([
    ["root", "Refusing to trash root path"],
    ["outside", "Refusing to trash path outside allowed roots"],
    ["symlink", "Refusing to use non-directory/symlink trash directory"],
  ] as const)("rejects unsafe trash %s", async (kind, message) => {
    let target = "/";
    if (kind === "outside") {
      const outsideDir = path.join(testRoot, "outside");
      realMkdirSync(outsideDir, { recursive: true });
      target = path.join(outsideDir, "openclaw-demo");
      realWriteFileSync(target, "outside");
    } else if (kind === "symlink") {
      const realTrashDir = path.join(testRoot, "real-trash");
      realRmSync(path.join(homeDir, ".Trash"), { recursive: true, force: true });
      realMkdirSync(realTrashDir, { recursive: true, mode: 0o700 });
      fs.symlinkSync(realTrashDir, path.join(homeDir, ".Trash"), "dir");
      vi.spyOn(fs, "mkdirSync").mockImplementation(() => undefined);
      target = writeTrashTarget();
    }
    const { movePathToTrash } = await import("./browser-maintenance.js");
    await expect(movePathToTrash(target)).rejects.toThrow(message);
  });

  it.each(["rename", "copy"] as const)(
    "retries a concurrent %s destination collision without replacing its occupant",
    async (kind) => {
      let first = "";
      let firstInode: bigint | undefined;
      const occupy = (source: fs.PathLike, destination: fs.PathLike) => {
        first = String(destination);
        realWriteFileSync(destination, "occupied");
        firstInode = fs.lstatSync(destination, { bigint: true }).ino;
        expect(fs.readFileSync(source, "utf8")).toBe("demo");
      };
      const renameSync = vi.spyOn(fs, "renameSync");
      const cpSync = vi.spyOn(fs, "cpSync");
      const rmSync = vi.spyOn(fs, "rmSync");
      if (kind === "copy") {
        renameSync.mockImplementation(() => {
          throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
        });
        cpSync.mockImplementationOnce((source, destination, options) => {
          occupy(source, destination);
          realCpSync(source, destination, options);
        });
      } else {
        renameSync.mockImplementationOnce((source, destination) => {
          occupy(source, destination);
          throw Object.assign(new Error("exists"), { code: "EEXIST" });
        });
      }
      const { movePathToTrash } = await import("./browser-maintenance.js");
      const target = writeTrashTarget();
      const original = fs.lstatSync(target, { bigint: true });
      const moved = await movePathToTrash(target);
      expectMovedTarget(target, moved);
      expectTrashDestination(first, target);
      expect(moved).not.toBe(first);
      expect(fs.readFileSync(first, "utf8")).toBe("occupied");
      expect(fs.lstatSync(first, { bigint: true }).ino).toBe(firstInode);
      if (kind === "copy") {
        expect(fs.lstatSync(moved, { bigint: true }).ino).not.toBe(original.ino);
        expect(cpSync).toHaveBeenCalledTimes(2);
        for (const [index, destination] of [first, moved].entries()) {
          expect(cpSync).toHaveBeenNthCalledWith(index + 1, target, destination, {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
        }
        expect(rmSync).toHaveBeenCalledTimes(1);
        expect(rmSync).toHaveBeenCalledWith(target, { recursive: true, force: false });
      } else {
        expect(renameSync).toHaveBeenCalledTimes(2);
        expect(renameSync).toHaveBeenNthCalledWith(1, target, first);
        expect(renameSync).toHaveBeenNthCalledWith(2, target, moved);
        expect(cpSync).not.toHaveBeenCalled();
        expect(rmSync).not.toHaveBeenCalled();
      }
    },
  );
});
