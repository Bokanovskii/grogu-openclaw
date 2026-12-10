import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attachmentPath,
  attachmentRequestMaxBytes,
  createAttachmentBindings,
  prepareProtectedAttachments,
  protectedAttachmentPolicy,
  protectedModelAttachments,
} from "./attachments.js";
import { ProtectedError } from "./errors.js";
import { protectedMaxFileBytes } from "./settings.js";

const policy = protectedAttachmentPolicy(protectedMaxFileBytes);
const mebibyte = 1024 * 1024;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
const image = { name: "synthetic.png", mimeType: "image/png", data: png };
const text = (name: string, size: number) => ({
  name,
  mimeType: "text/plain",
  data: Buffer.alloc(size, 97).toString("base64"),
});
const prepare = (
  inputs: Parameters<typeof prepareProtectedAttachments>[1],
  provider = "github-copilot",
  modelInputs: readonly string[] = ["text", "image"],
) =>
  prepareProtectedAttachments(
    "00000000-0000-4000-8000-000000000001",
    inputs,
    policy,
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

void test("the production policy admits exactly 10 items and 2 MiB decoded", async () => {
  assert.equal((await prepare(Array.from({ length: 10 }, () => image))).length, 10);
  await assert.rejects(
    prepare(Array.from({ length: 11 }, () => image)),
    refused(422, "attachment_invalid"),
  );

  assert.equal((await prepare([text("whole.txt", 2 * mebibyte)]))[0]?.metadata.size, 2 * mebibyte);
  await assert.rejects(
    prepare([text("over.txt", 2 * mebibyte + 1)]),
    refused(413, "attachment_too_large"),
  );

  assert.equal((await prepare([text("a.txt", mebibyte), text("b.txt", mebibyte)])).length, 2);
  await assert.rejects(
    prepare([text("a.txt", mebibyte), text("b.txt", mebibyte), text("c.txt", 1)]),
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

void test("arbitrary file types preserve their bytes and are never passed to the text reader", async () => {
  const bytes = Buffer.from("x").toString("base64");
  for (const input of [
    { name: "paper.pdf", mimeType: "application/pdf", data: bytes },
    { name: "bundle.zip", mimeType: "application/zip", data: bytes },
    { name: "tool.exe", mimeType: "text/plain", data: bytes },
    { name: "bad.json", mimeType: "application/json", data: bytes },
    { name: "nul.txt", mimeType: "text/plain", data: Buffer.from([97, 0]).toString("base64") },
    {
      name: "utf8.txt",
      mimeType: "text/plain",
      data: Buffer.from([0xc3, 0x28]).toString("base64"),
    },
  ]) {
    const [file] = await prepare([input]);
    assert.ok(file, input.name);
    assert.deepEqual(file.bytes, Buffer.from(input.data, "base64"));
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
    { name: "a.md", mimeType: "text/markdown", data: bytes },
    { name: "b.csv", mimeType: "text/csv", data: bytes },
    { name: "c.json", mimeType: "application/json", data: Buffer.from("{}").toString("base64") },
  ];
  assert.equal((await prepare(supported)).length, 3);
});

void test("the request ceiling is the approved size and fits a representative maximal batch", () => {
  assert.equal(attachmentRequestMaxBytes, 2_844_204);
  assert.equal(policy.maxRequestBytes, attachmentRequestMaxBytes);
  const files = Array.from({ length: 10 }, (_, index) => ({
    name: `${"n".repeat(120)}${index}.txt`,
    mimeType: "text/plain",
    data: Buffer.alloc(Math.floor((2 * mebibyte) / 10), 97).toString("base64"),
  }));
  const body = JSON.stringify({
    requestId: "00000000-0000-4000-8000-000000000000",
    text: "t".repeat(16_000),
    provider: "github-copilot",
    model: "synthetic-model",
    attachments: files,
  });
  assert.ok(Buffer.byteLength(body) <= attachmentRequestMaxBytes);
});
