// Test routing roots for miscellaneous provider/tool extension suites.
export const miscExtensionTestRoots = ["extensions/brave", "extensions/duckduckgo"];

export function isMiscExtensionRoot(root) {
  return miscExtensionTestRoots.includes(root);
}
