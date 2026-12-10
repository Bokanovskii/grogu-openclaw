import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attachmentPath,
  createAttachmentBindings,
  prepareProtectedAttachments,
  protectedAttachmentPolicy,
  protectedModelAttachments,
} from "./attachments.js";
import { ProtectedError } from "./errors.js";
import { protectedMaxFileBytes } from "./settings.js";

const policy = protectedAttachmentPolicy(protectedMaxFileBytes);
const limit = 1024;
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
