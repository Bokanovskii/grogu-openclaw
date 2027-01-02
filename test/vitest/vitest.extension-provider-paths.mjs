// Test routing roots for model provider extension suites.
export const providerExtensionTestRoots = ["extensions/github-copilot"];

export function isProviderExtensionRoot(root) {
  return providerExtensionTestRoots.includes(root);
}
