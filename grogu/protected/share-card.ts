import { readFile } from "node:fs/promises";
import { escapeHtml } from "../../src/shared/html-escape.js";

const route = /^\/request-access\/(s|f)\/([A-Za-z0-9_-]{1,128})$/u;
const previewAgent =
  /\b(?:facebookexternalhit\/|Twitterbot\/|Slackbot-LinkExpanding\b|WhatsApp\/)/iu;
export const protectedShareCardImagePath = "/request-access/share-card-v1.png";
let imageBytes: Promise<Buffer> | undefined;
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
  vary: "User-Agent",
};

export async function protectedShareCardImageResponse(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { "cache-control": "no-store", allow: "GET, HEAD" },
    });
  }
  const image = await (imageBytes ??= readFile(
    new URL("./alcove-share-card-v1.png", import.meta.url),
  ));
  return new Response(request.method === "HEAD" ? null : Uint8Array.from(image), {
    headers: {
      "cache-control": "public, max-age=31536000, immutable",
      "content-length": String(image.byteLength),
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
    },
  });
}

export function protectedShareCardResponse(
  request: Request,
  url: URL,
  { origin, filesOrigin }: { origin: string; filesOrigin?: string },
  limitPreview: (request: Request) => void,
): Response | undefined {
  const match = route.exec(url.pathname);
  if (!match) {
    return undefined;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  }
  if (!previewAgent.test(request.headers.get("user-agent") ?? "")) {
    const [, kind, id] = match;
    const destination =
      kind === "s" ? new URL(`/s/${id}`, origin) : new URL(`/files/${id}`, filesOrigin ?? origin);
    const artifact = url.searchParams.get("artifact");
    if (kind === "s" && artifact !== null) {
      destination.searchParams.set("artifact", artifact);
    }
    return new Response(null, { status: 302, headers: { ...headers, location: destination.href } });
  }
  limitPreview(request);
  // User agents are not authority. Never read or expose item data on this public route.
  const image = escapeHtml(new URL(protectedShareCardImagePath, origin).href);
  const title = "Shared on Alcove";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${title}</title>
<meta property="og:title" content="${title}">
<meta property="og:description" content="Shared with you on Alcove. Sign in to open.">
<meta property="og:site_name" content="Alcove">
<meta property="og:type" content="website">
<meta property="og:image" content="${image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
</head><body></body></html>`;
  return new Response(request.method === "HEAD" ? null : html, {
    headers: {
      ...headers,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    },
  });
}
