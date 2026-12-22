import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm, mkdtemp, mkdir, symlink, truncate } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatResult, formatError, resolveImage, sniffImageType, MAX_IMAGE_BYTES } from "./tools.js";
import { XpensliApiError } from "./client.js";

test("formatResult renders data and appends the settlement tx when present", () => {
  const r = formatResult({ data: { answer: "ok" }, settlementTx: "0xabc" });
  const text = (r.content[0] as { text: string }).text;
  assert.match(text, /"answer": "ok"/);
  assert.match(text, /settled on Base, tx 0xabc/);
  assert.notEqual(r.isError, true);
});

test("formatResult omits the settlement line when there is no tx", () => {
  const r = formatResult({ data: { ok: true }, settlementTx: null });
  const text = (r.content[0] as { text: string }).text;
  assert.doesNotMatch(text, /settled on Base/);
});

test("formatError maps a 403 with setup_url to a setup instruction", () => {
  const err = new XpensliApiError(403, { setup_url: "https://xpensli.app/setup/acc_1?token=t" });
  const r = formatError(err);
  assert.equal(r.isError, true);
  const text = (r.content[0] as { text: string }).text;
  assert.match(text, /needs setup/i);
  assert.match(text, /https:\/\/xpensli\.app\/setup\/acc_1\?token=t/);
});

test("formatError surfaces status + body for other API errors", () => {
  const r = formatError(new XpensliApiError(500, { error: "boom" }));
  assert.equal(r.isError, true);
  assert.match((r.content[0] as { text: string }).text, /HTTP 500.*boom/);
});

test("formatError handles plain Errors", () => {
  const r = formatError(new Error("wallet missing"));
  assert.equal(r.isError, true);
  assert.match((r.content[0] as { text: string }).text, /wallet missing/);
});

test("resolveImage passes through a public image_url", async () => {
  const out = await resolveImage({ image_url: "https://x/r.png" });
  assert.deepEqual(out, { imageUrl: "https://x/r.png" });
});

test("resolveImage rejects when neither or both image inputs are given", async () => {
  await assert.rejects(() => resolveImage({}), /exactly one/);
  await assert.rejects(
    () => resolveImage({ image_path: "/tmp/a.png", image_url: "https://x/r.png" }),
    /exactly one/,
  );
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "xpensli-mcp-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sniffImageType recognises JPEG, PNG, WebP and GIF by their bytes only", () => {
  assert.equal(sniffImageType(JPEG), "jpeg");
  assert.equal(sniffImageType(PNG), "png");
  assert.equal(sniffImageType(WEBP), "webp");
  assert.equal(sniffImageType(GIF), "gif");
  assert.equal(sniffImageType(Buffer.from("GIF87a")), "gif");
  assert.equal(sniffImageType(Buffer.from("%PDF-1.7")), null);
  assert.equal(sniffImageType(Buffer.from("RIFF\0\0\0\0WAVE")), null);
  assert.equal(sniffImageType(PNG.subarray(0, 4)), null, "a truncated PNG signature is not a PNG");
  assert.equal(sniffImageType(Buffer.alloc(0)), null);
});

test("resolveImage reads each accepted image type and base64-encodes it", async () => {
  await withDir(async (dir) => {
    for (const [name, bytes] of [["a.png", PNG], ["a.jpg", JPEG], ["a.webp", WEBP], ["a.gif", GIF]] as const) {
      const path = join(dir, name);
      await writeFile(path, bytes);
      const out = await resolveImage({ image_path: path });
      assert.equal(out.imageBase64, bytes.toString("base64"), name);
      assert.equal(out.imageUrl, undefined);
    }
  });
});

test("resolveImage refuses a non-image file even when it is named .png", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "id_rsa.png");
    await writeFile(path, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    await assert.rejects(() => resolveImage({ image_path: path }), /not a JPEG, PNG, WebP or GIF/);
  });
});

test("resolveImage refuses an empty file", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "empty.jpg");
    await writeFile(path, "");
    await assert.rejects(() => resolveImage({ image_path: path }), /not a JPEG, PNG, WebP or GIF/);
  });
});

test("resolveImage refuses a file over 10 MB without reading it", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "big.png");
    await writeFile(path, PNG);
    await truncate(path, MAX_IMAGE_BYTES + 1); // sparse: a valid PNG header, one byte over the limit
    await assert.rejects(() => resolveImage({ image_path: path }), /limit is 10\.0 MB/);
  });
});

test("resolveImage accepts a file of exactly 10 MB", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "edge.png");
    await writeFile(path, PNG);
    await truncate(path, MAX_IMAGE_BYTES);
    const out = await resolveImage({ image_path: path });
    assert.equal(Buffer.from(out.imageBase64!, "base64").length, MAX_IMAGE_BYTES);
  });
});

test("resolveImage refuses a directory and a missing path", async () => {
  await withDir(async (dir) => {
    const sub = join(dir, "receipts.png");
    await mkdir(sub);
    await assert.rejects(() => resolveImage({ image_path: sub }), /not a regular file/);
    await assert.rejects(() => resolveImage({ image_path: join(dir, "nope.png") }), /ENOENT/);
  });
});

test("resolveImage refuses a FIFO without blocking on it", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const path = join(dir, "pipe.png");
    execFileSync("mkfifo", [path]);
    await assert.rejects(() => resolveImage({ image_path: path }), /not a regular file/);
  });
});

test("resolveImage holds a symlink's target to the same rules", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const secret = join(dir, "secret.txt");
    await writeFile(secret, "API_KEY=abc\n");
    const badLink = join(dir, "receipt.png");
    await symlink(secret, badLink);
    await assert.rejects(() => resolveImage({ image_path: badLink }), /not a JPEG, PNG, WebP or GIF/);

    const real = join(dir, "real.png");
    await writeFile(real, PNG);
    const goodLink = join(dir, "link.png");
    await symlink(real, goodLink);
    const out = await resolveImage({ image_path: goodLink });
    assert.equal(out.imageBase64, PNG.toString("base64"));
  });
});
