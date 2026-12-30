import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { encodePngRgba, readImageProbeFromHeader } from "rastermill";
import { createImageProcessor } from "../../src/media/image-processor.js";
import {
  attachmentPath,
  createAttachmentBindings,
  mountedUploadLine,
  prepareProtectedAttachments,
  protectedAttachmentPolicy,
  protectedModelAttachments,
} from "./attachments.js";
import { ProtectedError } from "./errors.js";
import { protectedMaxFileBytes } from "./settings.js";

const policy = protectedAttachmentPolicy(protectedMaxFileBytes);
const limit = 1024;
const orientedGpsExif = Buffer.from(
  "ffe100944578696600004d4d002a00000008000201120003000000010006000088250004000000010000002600000000000400010002000000024e00000000020005000000030000005c000300020000000257000000000400050000000300000074000000000000002a00000001000000030000000100000009000000010000007b0000000100000004000000010000000800000001",
  "hex",
);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
const image = new File([new Uint8Array(Buffer.from(png, "base64"))], "synthetic.png", {
  type: "image/png",
});
const text = (name: string, size: number, type = "text/plain") =>
  new File(["a".repeat(size)], name, { type });
const prepare = (
  inputs: Parameters<typeof prepareProtectedAttachments>[1],
  provider = "github-copilot",
  modelInputs: readonly string[] = ["text", "image"],
  currentPolicy = policy,
) =>
  prepareProtectedAttachments(
    "00000000-0000-4000-8000-000000000001",
    inputs,
    currentPolicy,
    protectedModelAttachments(provider, modelInputs),
  );
const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof ProtectedError && error.status === status && error.code === code;

void test("attachment reads distinguish an empty chat without expanding document visibility", async () => {
  const [visible, hidden] = await prepare([text("visible.txt", 4), text("hidden.txt", 8)]);
  assert.ok(visible && hidden);
  const files = {
    async read() {
      assert.fail("An unadmitted attachment must not open storage.");
    },
  };
  await assert.rejects(
    createAttachmentBindings(files, [], async () => {}).read({
      id: hidden.metadata.id,
    }),
    (error: unknown) =>
      refused(404, "attachment_not_found")(error) &&
      error instanceof Error &&
      error.message === "There are no attachments in this chat.",
  );
  await assert.rejects(
    createAttachmentBindings(files, [visible.metadata], async () => {}).read({
      id: hidden.metadata.id,
    }),
    refused(404, "attachment_not_found"),
  );
});

void test("attachment admission honors exact file and batch byte limits", async () => {
  assert.equal((await prepare(Array.from({ length: 10 }, () => image))).length, 10);
  await assert.rejects(
    prepare(Array.from({ length: 11 }, () => image)),
    refused(422, "attachment_invalid"),
  );

  const bounded = (files: File[]) =>
    prepare(files, "github-copilot", ["text", "image"], protectedAttachmentPolicy(limit));
  assert.equal((await bounded([text("whole.txt", limit)]))[0]?.metadata.size, limit);
  await assert.rejects(
    bounded([text("over.txt", limit + 1)]),
    refused(413, "attachment_too_large"),
  );

  assert.equal((await bounded([text("a.txt", limit / 2), text("b.txt", limit / 2)])).length, 2);
  await assert.rejects(
    bounded([text("a.txt", limit / 2), text("b.txt", limit / 2), text("c.txt", 1)]),
    refused(413, "attachment_too_large"),
  );
});

void test("the model decides how many images it receives", async () => {
  assert.equal((await prepare([image, image], "sparky")).length, 2);
  await assert.rejects(
    prepare([image, image, image], "sparky"),
    refused(422, "attachment_images_unavailable"),
  );
  await assert.rejects(
    prepare([image], "github-copilot", ["text"]),
    refused(422, "attachment_images_unavailable"),
  );
  assert.equal((await prepare([text("note.txt", 4)], "sparky", ["text"])).length, 1);
});

void test("a later admission error does not mask the first attachment refusal", async () => {
  const mismatched = text("not-a-photo.jpg", 8, "image/jpeg");
  await assert.rejects(prepare([mismatched, text("bad/name.txt", 4)]), {
    message: "The image content does not match its file type.",
  });
});

void test(
  "even one HEIC gets a smaller JPEG model copy while the upload stays HEIC",
  {
    skip: process.platform !== "darwin" && "Requires the host's HEIC encoder.",
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "alcove-heic-"));
    try {
      const source = join(directory, "fixture.png");
      const output = join(directory, "fixture.heic");
      const width = 2304;
      const height = 480;
      const pixels = Buffer.allocUnsafe(width * height * 4);
      let noise = 42;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
        pixels[offset] = noise >>> 24;
        pixels[offset + 1] = noise >>> 16;
        pixels[offset + 2] = noise >>> 8;
        pixels[offset + 3] = 255;
      }
      await writeFile(source, encodePngRgba(pixels, width, height, 0));
      await promisify(execFile)("/usr/bin/sips", [
        "-s",
        "format",
        "heic",
        "-s",
        "formatOptions",
        "55",
        source,
        "--out",
        output,
      ]);
      const original = await readFile(output);
      const [file] = await prepare([
        new File([new Uint8Array(original)], "fixture.heic", { type: "image/heic" }),
      ]);
      assert.deepEqual(file?.bytes, original);
      assert.equal(file?.modelImage?.mimeType, "image/jpeg");
      const shown = readImageProbeFromHeader(file.modelImage.bytes);
      assert.ok(shown);
      assert.equal(shown.width, 2_048);
      const path = `/work/uploads/${attachmentPath(file.metadata).split("/").at(-1)}`;
      assert.equal(
        mountedUploadLine(file, "00000000-0000-4000-8000-000000000001"),
        `Upload "fixture.heic": Shown at ${shown.width}×${shown.height}. Original ${width}×${height}: ${path}. Crop the original with Pillow and pillow_heif for small details. Call pillow_heif.register_heif_opener() before Image.open().`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

void test("large JPEG model copies are upright and smaller without changing original files", async () => {
  const width = 2304;
  const height = 288;
  const pixels = Buffer.alloc(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const value = (offset >>> 8) % 256;
    pixels[offset] = value;
    pixels[offset + 1] = 255 - value;
    pixels[offset + 2] = value ^ 85;
    pixels[offset + 3] = offset < pixels.length / 2 ? 255 : 64;
  }
  const screenshot = encodePngRgba(pixels, width, height, 4);
  const processor = createImageProcessor();
  const jpeg = await processor.encode(screenshot, { format: "jpeg", quality: 100 });
  const compressed = await processor.encode(screenshot, { format: "jpeg", quality: 5 });
  const small = await processor.encode(screenshot, {
    format: "jpeg",
    resize: { maxSide: 768 },
  });
  const exif = orientedGpsExif;
  const photo = Buffer.concat([jpeg.data.subarray(0, 2), exif, jpeg.data.subarray(2)]);
  assert.equal(readImageProbeFromHeader(photo)?.orientation, 6);
  const tiff = exif.subarray(10);
  const pngExif = Buffer.alloc(tiff.length + 12);
  pngExif.writeUInt32BE(tiff.length);
  pngExif.write("eXIf", 4);
  tiff.copy(pngExif, 8);
  pngExif.writeUInt32BE(crc32(pngExif.subarray(4, -4)), pngExif.length - 4);
  const orientedPng = Buffer.concat([screenshot.subarray(0, 33), pngExif, screenshot.subarray(33)]);
  const gif = Buffer.from(
    "R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBCgABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7",
    "base64",
  );
  const originals = [photo, screenshot, gif, jpeg.data, orientedPng, compressed.data, small.data];
  const facts: { originalBytes: number; modelBytes: number; elapsedMs: number }[] = [];
  const files = await prepareProtectedAttachments(
    "00000000-0000-4000-8000-000000000001",
    originals.map(
      (bytes, index) =>
        new File([new Uint8Array(bytes)], `synthetic-${index}`, {
          type: index === 1 || index === 4 ? "image/png" : index === 2 ? "image/gif" : "image/jpeg",
        }),
    ),
    policy,
    protectedModelAttachments("github-copilot", ["text", "image"]),
    undefined,
    (value) => facts.push(value),
  );
  const [portrait, screen, animation, landscape, oriented, smallerOriginal, tiny] = files.map(
    (file) => file.modelImage,
  );
  assert.ok(portrait && screen && animation && landscape && oriented && smallerOriginal && tiny);
  const portraitHeader = readImageProbeFromHeader(portrait.bytes);
  assert.ok(portraitHeader && portraitHeader.width < portraitHeader.height);
  assert.equal(portraitHeader.orientation, null);
  assert.equal(portrait.bytes.includes("Exif\0\0"), false);
  assert.equal(portraitHeader.height, 2_048);
  assert.equal(portraitHeader.width, 256);
  assert.ok(portrait.bytes.length < photo.length);
  const screenHeader = readImageProbeFromHeader(screen.bytes);
  assert.equal(screen.mimeType, "image/png");
  assert.equal(
    (await createImageProcessor().transparency(screen.bytes)).hasTransparentPixels,
    true,
  );
  assert.ok(
    screenHeader && screenHeader.width === width && screenHeader.width > screenHeader.height,
  );
  assert.deepEqual(screen.bytes, screenshot);
  assert.deepEqual(animation.bytes, gif);
  assert.equal(readImageProbeFromHeader(landscape.bytes)?.width, 2_048);
  assert.deepEqual(smallerOriginal.bytes, compressed.data);
  assert.deepEqual(tiny.bytes, small.data);
  assert.deepEqual(oriented.bytes, orientedPng);
  assert.equal(facts.length, 1);
  const [recorded] = facts;
  assert.ok(recorded);
  assert.deepEqual(recorded, {
    originalBytes: photo.length + jpeg.data.length + compressed.data.length + small.data.length,
    modelBytes:
      portrait.bytes.length + landscape.bytes.length + compressed.data.length + small.data.length,
    elapsedMs: recorded.elapsedMs,
  });
  assert.ok(Number.isInteger(recorded.elapsedMs) && recorded.elapsedMs >= 0);
  for (const [index, file] of files.entries()) {
    assert.deepEqual(file.bytes, originals[index]);
    const chatId = "00000000-0000-4000-8000-000000000001";
    const path = `/work/uploads/${attachmentPath(file.metadata).split("/").at(-1)}`;
    const label = `Upload "synthetic-${index}":`;
    const original =
      index === 0 ? `Original ${height}×${width} upright` : `Original ${width}×${height}`;
    const shown = index === 0 ? "256×2048" : "2048×256";
    const crop =
      index === 0
        ? "Crop the original with Pillow for small details after ImageOps.exif_transpose()."
        : "Crop the original with Pillow for small details.";
    assert.equal(
      mountedUploadLine(file, chatId),
      index === 0 || index === 3
        ? `${label} Shown at ${shown}. ${original}: ${path}. ${crop}`
        : `${label} ${path}`,
    );
  }
});

void test(
  "tagged JPEG copies normalize color without reducing the pixel dimensions",
  { skip: process.platform !== "darwin" },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "alcove-color-"));
    try {
      const width = 96;
      const height = 64;
      const channel = Buffer.from([220, 68, 90, 255]);
      const fixture = encodePngRgba(Buffer.alloc(width * height * 4).fill(channel), width, height);
      const jpeg = await createImageProcessor().encode(fixture, { format: "jpeg" });
      const input = join(directory, "source.jpg");
      await writeFile(input, jpeg.data);
      const profiles = "/System/Library/ColorSync/Profiles";
      const displayP3 = `${profiles}/Display P3.icc`;
      const icc = await readFile(displayP3);
      const description = Buffer.from("Display P3 Gamut with sRGB Transfer", "utf16le").swap16();
      // Append an ICC localized description without changing the Display P3 color tags.
      const tag = Buffer.alloc(28 + description.length);
      tag.write("mluc");
      tag.writeUInt32BE(1, 8);
      tag.writeUInt32BE(12, 12);
      tag.write("enUS", 16);
      tag.writeUInt32BE(description.length, 20);
      tag.writeUInt32BE(28, 24);
      description.copy(tag, 28);
      const renamed = Buffer.concat([icc, tag]);
      renamed.writeUInt32BE(renamed.length, 0);
      const descriptionEntry = Array.from(
        { length: icc.readUInt32BE(128) },
        (_, index) => 132 + index * 12,
      ).find((offset) => icc.toString("ascii", offset, offset + 4) === "desc");
      assert.ok(descriptionEntry !== undefined);
      renamed.writeUInt32BE(icc.length, descriptionEntry + 4);
      renamed.writeUInt32BE(tag.length, descriptionEntry + 8);
      const skiaP3 = join(directory, "skia-p3.icc");
      await writeFile(skiaP3, renamed);
      const tagged = await Promise.all(
        [displayP3, `${profiles}/sRGB Profile.icc`, skiaP3].map(async (profile, index) => {
          const name = `profile-${index}.jpg`;
          const output = join(directory, name);
          await promisify(execFile)("/usr/bin/sips", [
            "--embedProfile",
            profile,
            input,
            "--out",
            output,
          ]);
          if (profile === skiaP3) {
            const { stdout } = await promisify(execFile)("/usr/bin/sips", [
              "--getProperty",
              "profile",
              output,
            ]);
            assert.match(stdout, /profile: Display P3 Gamut with sRGB Transfer/u);
          }
          const bytes = await readFile(output);
          return [
            name,
            index === 0
              ? Buffer.concat([bytes.subarray(0, 2), orientedGpsExif, bytes.subarray(2)])
              : bytes,
          ] as const;
        }),
      );
      const inputs = tagged.map(
        ([name, bytes]) => new File([new Uint8Array(bytes)], name, { type: "image/jpeg" }),
      );
      const [p3, srgb, skia] = await prepare(inputs);
      assert.ok(p3?.modelImage && srgb?.modelImage && skia?.modelImage);
      assert.equal(p3.modelImage.bytes.includes("ICC_PROFILE\0"), false);
      // The original EXIF block includes both a rotation tag and a synthetic GPS directory.
      assert.equal(p3.modelImage.bytes.includes("Exif\0\0"), false);
      const dimensions = readImageProbeFromHeader(p3.modelImage.bytes);
      assert.deepEqual(
        [dimensions?.width, dimensions?.height, dimensions?.orientation],
        [height, width, null],
      );
      assert.deepEqual(p3.bytes, tagged[0]?.[1]);
      assert.deepEqual(srgb.modelImage.bytes, tagged[1]?.[1]);
      assert.equal(skia.modelImage.bytes.includes("ICC_PROFILE\0"), false);
      assert.deepEqual(skia.bytes, tagged[2]?.[1]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

void test("only the mounted PDF upload gets the page reading hint", async () => {
  const chatId = "00000000-0000-4000-8000-000000000001";
  const bytes = "%PDF-1.7\nDo not include this content in the hint.";
  const [pdf, impostor] = await prepare([
    new File([bytes], "paper.pdf", { type: "application/pdf" }),
    text("fake.pdf", 1, "application/pdf"),
  ]);
  assert.ok(pdf && impostor);
  assert.equal(pdf.metadata.mimeType, "application/octet-stream");
  assert.equal(pdf.bytes.toString(), bytes);
  const filename = attachmentPath(pdf.metadata).split("/").at(-1);
  assert.equal(
    mountedUploadLine(pdf, chatId),
    `Upload "paper.pdf": PDF at /work/uploads/${filename}. Count pages with len(pypdfium2.PdfDocument(path)). Read text or render pages with pypdfium2; if a page has no text, render it and view the image.`,
  );
  assert.doesNotMatch(mountedUploadLine(impostor, chatId) ?? "", /pypdfium2/u);
  assert.equal(mountedUploadLine(pdf, "foreign"), undefined);
});

void test("arbitrary file types preserve their bytes and are never passed to the text reader", async () => {
  for (const input of [
    text("paper.pdf", 1, "application/pdf"),
    text("bundle.zip", 1, "application/zip"),
    text("tool.exe", 1),
    text("bad.json", 1, "application/json"),
    new File([new Uint8Array([97, 0])], "nul.txt", { type: "text/plain" }),
    new File([new Uint8Array([0xc3, 0x28])], "utf8.txt", { type: "text/plain" }),
  ]) {
    const [file] = await prepare([input]);
    assert.ok(file, input.name);
    assert.deepEqual(file.bytes, Buffer.from(await input.arrayBuffer()));
    assert.equal(file.metadata.mimeType, "application/octet-stream");
    assert.match(attachmentPath(file.metadata), /\.bin$/u);
    await assert.rejects(
      createAttachmentBindings(
        {
          async read() {
            assert.fail("A binary file must not be opened by a text reader.");
          },
        },
        [file.metadata],
        async () => {},
      ).read({ id: file.metadata.id }),
      refused(422, "attachment_invalid"),
    );
  }
  const supported = [
    text("a.md", 1, "text/markdown"),
    text("b.csv", 1, "text/csv"),
    new File(["{}"], "c.json", { type: "application/json" }),
  ];
  assert.equal((await prepare(supported)).length, 3);
});
