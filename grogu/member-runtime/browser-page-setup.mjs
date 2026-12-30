export const nativeBrowserTimeouts = { action: 5000, navigation: 60_000 };

export default function configureBrowserPage({ page }) {
  // MCP action options do not reach the Page passed to run-code scripts.
  const context = page.context();
  context.setDefaultTimeout(nativeBrowserTimeouts.action);
  // Keep the existing 30 s script default; browser_navigate still allows 60 s for slow pages.
  context.setDefaultNavigationTimeout(30_000);
}
