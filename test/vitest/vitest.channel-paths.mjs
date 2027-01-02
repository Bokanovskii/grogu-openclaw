// Test routing roots and globs for core channel tests and channel plugin tests.
import path from "node:path";

const normalizeRepoPath = (value) => value.split(path.sep).join("/");

export const coreChannelTestInclude = ["src/channels/**/*.test.ts"];

export function isChannelSurfaceTestFile(filePath) {
  return normalizeRepoPath(filePath).startsWith("src/channels/");
}
