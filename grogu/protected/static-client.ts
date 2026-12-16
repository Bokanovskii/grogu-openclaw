import { FsSafeError, type Root } from "../../src/infra/fs-safe.js";

const types = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".webmanifest", "application/manifest+json"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".woff2", "font/woff2"],
]);
const headers = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'",
};
const asset = /^assets\/(?:[A-Za-z0-9_-]+-[A-Za-z0-9_-]+\.(?:js|css)|[A-Za-z0-9_-]+\.woff2)$/u;
const publicAsset =
  /^request-access\/assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]+\.(?:js|css|woff2|png)$/u;
// Hashed asset names change with their content, so the browser and the Cloudflare edge may keep them.
// The shell, sw.js, the manifest and icons keep stable names and must stay no-store.
const immutable = "public, max-age=31536000, immutable";
const standalone = new Set([
  "sw.js",
  "manifest.webmanifest",
  "notebook.svg",
  "alcove-180.png",
  "alcove-192.png",
  "alcove-512.png",
]);
const readOptions = {
  symlinks: "reject",
  hardlinks: "reject",
  maxBytes: 16 * 1024 * 1024,
} as const;

export async function createProtectedStaticClient(root: Root) {
  await root.readBytes("index.html", readOptions);
  return async (request: Request): Promise<Response | undefined> => {
    const pathname = new URL(request.url).pathname;
    const appRoute =
      pathname === "/" ||
      pathname === "/settings/admin" ||
      pathname === "/settings/notifications" ||
      // Copilot token expiry alerts link here (push.ts COPILOT_TOKEN_SETTINGS_URL).
      pathname === "/settings/models/github-copilot" ||
      /^\/s\/[^/]+$/u.test(pathname);
    const name = appRoute
      ? "index.html"
      : pathname === "/request-access"
        ? "request-access/index.html"
        : pathname.slice(1);
    if (
      !appRoute &&
      pathname !== "/request-access" &&
      !standalone.has(name) &&
      !asset.test(name) &&
      !publicAsset.test(name)
    ) {
      return undefined;
    }
    const type = types.get(name.slice(name.lastIndexOf(".")));
    if (!type) {
      return undefined;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
    }
    try {
      const bytes = await root.readBytes(name, readOptions);
      return new Response(request.method === "HEAD" ? null : Uint8Array.from(bytes), {
        headers: {
          ...headers,
          ...(asset.test(name) || publicAsset.test(name) ? { "cache-control": immutable } : {}),
          "content-type": type,
          "content-length": String(bytes.length),
        },
      });
    } catch (error) {
      if (error instanceof FsSafeError) {
        return new Response(null, { status: 404, headers });
      }
      throw error;
    }
  };
}
