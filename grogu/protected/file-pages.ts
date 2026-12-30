import { createHash } from "node:crypto";
import { mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { resolveByteResponse } from "../../src/gateway/http-byte-range.js";
import { escapeHtml } from "../../src/shared/html-escape.js";
import { renderSafeMarkdown } from "../../src/shared/render-safe-markdown.js";
import { protectedApiReasonHeader } from "./api-response-outcomes.js";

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
const pagePolicy = `default-src 'none'; base-uri 'none'; form-action 'none'; ${noFraming}`;
const textPageStyle = `
  :root { color-scheme: light dark; background: Canvas; color: CanvasText; }
  body { margin: 0; font: 1.0625rem/1.6 system-ui, sans-serif; }
  main { max-width: 72ch; margin-inline: auto; padding: 1rem clamp(1rem, 5vw, 2rem) 3rem; overflow-wrap: anywhere; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between;
    gap: 0 1rem; padding-block-end: .5rem; border-block-end: 1px solid color-mix(in srgb, CanvasText 24%, Canvas); }
  header h1 { margin: 0; min-width: 0; font-size: 1.375rem; line-height: 1.25; }
  header a { display: inline-flex; align-items: center; min-height: 44px; }
  a { color: LinkText; text-underline-offset: .15em; }
  a:focus-visible { outline: 2px solid currentColor; outline-offset: 3px; }
  article { margin-block-start: 1.5rem; }
  article > :first-child { margin-block-start: 0; }
  h1, h2, h3 { line-height: 1.25; text-wrap: balance; }
  pre { margin-block: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
  code { font-family: ui-monospace, monospace; }
  blockquote { margin-inline: 0; padding-inline-start: .875rem; border-inline-start: 1px solid currentColor; }
  table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; }
  th, td { padding: .25rem .5rem; border: 1px solid currentColor; }
`;
const textPagePolicy = `${pagePolicy}; style-src 'sha256-${createHash("sha256").update(textPageStyle).digest("base64")}'`;
const maxRenderedMarkdownBytes = 256 * 1024;
type FileByteStream = (offset: number, length: number) => ReadableStream<Uint8Array>;

async function fileTextPage(
  file: { name: string; size: number },
  mime: string,
  stream: FileByteStream,
) {
  const name = escapeHtml(file.name);
  const start = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title><style>${textPageStyle}</style></head>
<body><main><header><h1>${name}</h1><a href="?download=1">Download</a></header><article>`;
  const end = "</article></main></body></html>";
  const headers = {
    ...filePageHeaders,
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": textPagePolicy,
  };
  if (file.size === 0) {
    return new Response(`${start}${end}`, { headers });
  }
  const bytes = stream(0, file.size);
  if (mime === "text/markdown" && file.size <= maxRenderedMarkdownBytes) {
    const markdown = await new Response(bytes).text();
    return new Response(`${start}${renderSafeMarkdown(markdown)}${end}`, { headers });
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  return new Response(
    bytes.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${start}<pre>\n`));
        },
        transform(chunk, controller) {
          controller.enqueue(encoder.encode(escapeHtml(decoder.decode(chunk, { stream: true }))));
        },
        flush(controller) {
          controller.enqueue(encoder.encode(`${escapeHtml(decoder.decode())}</pre>${end}`));
        },
      }),
    ),
    { headers },
  );
}

export async function filePageDownload(
  request: Request,
  file: { name: string; size: number },
  stream: FileByteStream,
) {
  const mime = /\.xhtml$/iu.test(file.name)
    ? "application/xhtml+xml"
    : (mimeTypeFromFilePath(file.name) ??
      (codeFile.test(file.name) ? "text/plain" : "application/octet-stream"));
  const plain = /^text\/(?!html$|xml$)|^application\/(?:json|yaml)$/u.test(mime);
  const download = plain && new URL(request.url).searchParams.get("download") === "1";
  if (
    plain &&
    !download &&
    request.method === "GET" &&
    !request.headers.has("range") &&
    request.headers.get("sec-fetch-mode") === "navigate" &&
    request.headers.get("sec-fetch-dest") === "document"
  ) {
    return fileTextPage(file, mime, stream);
  }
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
    "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${filename}`,
    "content-length": String(length),
    "accept-ranges": "bytes",
    ...(plan.kind === "partial"
      ? { "content-range": `bytes ${plan.range.start}-${plan.range.end}/${file.size}` }
      : plan.kind === "unsatisfiable"
        ? { "content-range": `bytes */${file.size}`, [protectedApiReasonHeader]: "invalid_range" }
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
  status = 200,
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
      status,
      headers: {
        ...filePageHeaders,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": pagePolicy,
      },
    },
  );
}
