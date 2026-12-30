import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { body, json } from "../scripts/http-json.mjs";
import { fitWithin, MAX_UPLOAD_BYTES, prepareUploadImages, TOO_LARGE_MESSAGE } from "../src/upload-images.js";

test("an oversized request is read to the end, so the sender receives the 413", async (t) => {
  const limit = 64 * 1024;
  const server = createServer(async (req, res) => {
    try { json(res, 200, await body(req, limit)); }
    catch (error) { json(res, error.status, { error: error.message }); }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  let sent = false;
  const status = await new Promise((resolve, reject) => {
    const req = request({ port: server.address().port, host: "127.0.0.1", method: "POST" }, (res) => {
      assert.equal(sent, true, "The response must wait for the upload");
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.write(Buffer.alloc(limit * 2));
    setTimeout(() => { sent = true; req.end(Buffer.alloc(limit)); }, 100);
  });
  assert.equal(status, 413);
});

test("photos shrink to fit without being enlarged", () => {
  assert.deepEqual(fitWithin(4284, 5712), { width: 2304, height: 3072 });
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
});

test("large photos are resized, and undecodable ones are sent unchanged", async (t) => {
  const saved = ["FileReader", "createImageBitmap", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => { for (const [key, value] of saved) value ? Object.defineProperty(globalThis, key, value) : delete globalThis[key]; });
  const small = { size: 1000, url: "small" };
  let canvasSize;
  globalThis.FileReader = class { readAsDataURL(blob) { this.result = blob.url; this.onload(); } };
  globalThis.createImageBitmap = async (file) => {
    if (file.name === "raw.heic") throw new Error("Unsupported");
    return { width: 5712, height: 4284, close() {} };
  };
  globalThis.document = { createElement: () => ({
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob(done) { canvasSize = [this.width, this.height]; done(small); },
  }) };
  const photo = (name, url = "original", size = 8e6) => ({ name, url, size });
  assert.deepEqual(await prepareUploadImages([photo("a.jpg"), photo("raw.heic"), photo("tiny.png", "tiny", 10)]), [
    { imageDataUrl: "small", name: "a.jpg" }, { imageDataUrl: "original", name: "raw.heic" }, { imageDataUrl: "tiny", name: "tiny.png" },
  ]);
  assert.deepEqual(canvasSize, [3072, 2304]);
  const half = "x".repeat(MAX_UPLOAD_BYTES / 2);
  await assert.rejects(prepareUploadImages([photo("raw.heic", half), photo("raw.heic", half)]), { message: TOO_LARGE_MESSAGE });
});
