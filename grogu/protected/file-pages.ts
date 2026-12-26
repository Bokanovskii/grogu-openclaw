import type { ProtectedMemberArtifact } from "@openclaw/gateway-protocol/protected";
import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { resolveByteResponse } from "../../src/gateway/http-byte-range.js";
import { escapeHtml } from "../../src/shared/html-escape.js";

export const isFilePage = (path: string) => path.startsWith("/files/");

const noFraming = "frame-ancestors 'none'";
const sandbox = `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-forms allow-modals; ${noFraming}`;
const filePageHeaders = {
  "cache-control": "private, no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const inertType =
  /^(?:application\/pdf|image\/(?:png|jpeg|webp|gif|avif|bmp|heic|heif)|audio\/[\w.+-]+|video\/[\w.+-]+)$/u;
const codeFile = /\.(?:bash|c|cc|cpp|go|h|java|jsx|kt|py|rb|rs|sh|sql|swift|toml|ts|tsx|zsh)$/iu;

export function filePageDownload(
  request: Request,
  file: { name: string; size: number },
  stream: (offset: number, length: number) => ReadableStream<Uint8Array>,
) {
  const mime = /\.xhtml$/iu.test(file.name)
    ? "application/xhtml+xml"
    : (mimeTypeFromFilePath(file.name) ??
      (codeFile.test(file.name) ? "text/plain" : "application/octet-stream"));
  const plain = /^text\/(?!html$|xml$)|^application\/(?:json|yaml)$/u.test(mime);
  const plan = resolveByteResponse({
    file,
    method: request.method,
    request: {
      headersDistinct: {},
      headers: {
        range: request.headers.get("range") ?? undefined,
        "if-range": request.headers.get("if-range") ?? undefined,
      },
    },
  });
  const length = plan.contentLength ?? 0;
  const filename = encodeURIComponent(file.name.toWellFormed()).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const headers = {
    ...filePageHeaders,
    "content-security-policy": plain || inertType.test(mime) ? noFraming : sandbox,
    "content-type": plain ? "text/plain; charset=utf-8" : mime,
    "content-disposition": `inline; filename*=UTF-8''${filename}`,
    "content-length": String(length),
    "accept-ranges": "bytes",
    ...(plan.kind === "partial"
      ? { "content-range": `bytes ${plan.range.start}-${plan.range.end}/${file.size}` }
      : plan.kind === "unsatisfiable"
        ? { "content-range": `bytes */${file.size}` }
        : {}),
  };
  const body =
    request.method === "HEAD" || length === 0
      ? null
      : stream(plan.kind === "partial" ? plan.range.start : 0, length);
  return new Response(body, { status: plan.statusCode, headers });
}

export function filePageListing(
  title: string,
  links: readonly { href: string; label: string }[],
  head: boolean,
) {
  const heading = escapeHtml(title);
  return new Response(
    head
      ? null
      : `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${heading}</title><h1>${heading}</h1><ul>${links
          .map(
            ({ href, label }) => `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a></li>`,
          )
          .join("")}</ul></html>`,
    {
      headers: {
        ...filePageHeaders,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; base-uri 'none'; form-action 'none'; ${noFraming}`,
      },
    },
  );
}

export function filePageNames(artifacts: readonly ProtectedMemberArtifact[]) {
  const counts = new Map<string, number>();
  const files = artifacts.filter((artifact) => artifact.kind === "file");
  for (const { name } of files) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return files.map((file) => ({
    file,
    segment:
      counts.get(file.name) === 1 && file.name.isWellFormed() && !/^\.{0,2}$/u.test(file.name)
        ? encodeURIComponent(file.name).replaceAll("~", "%7E")
        : `~${file.id}`,
  }));
}
