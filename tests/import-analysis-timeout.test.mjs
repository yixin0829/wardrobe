import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeImportImages } from "../scripts/import-analysis.mjs";
import sharp from "sharp";
const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: "white" } }).png().toBuffer();

test("stalled detection returns an actionable timeout rather than blocking the upload queue", async (t) => {
  t.mock.method(globalThis, "fetch", (_url, { signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  let watchdog;
  try {
    await assert.rejects(Promise.race([
      analyzeImportImages({ key: "test", baseUrl: "http://fixture", model: "test", images: [{ data: image }], prompt: "Detect clothing.", timeoutMs: 20 }),
      new Promise((_resolve, reject) => { watchdog = setTimeout(() => reject(new Error("Detection remained stuck past its deadline")), 150); }),
    ]), (error) => error.status === 504 && /timed out.*retry/i.test(error.message));
  } finally { clearTimeout(watchdog); }
});

test("high-resolution photos use a bounded JPEG detection input while preserving the source", async (t) => {
  const original = await sharp({ create: { width: 5712, height: 4284, channels: 3, background: "white" } }).png().toBuffer();
  let sentImage;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const request = JSON.parse(options.body);
    const url = request.input[0].content.find((entry) => entry.type === "input_image").image_url;
    assert.equal(url.startsWith("data:image/jpeg;base64,"), true);
    sentImage = Buffer.from(url.split(",")[1], "base64");
    return { ok: true, json: async () => ({ output_text: '{"items":[]}' }) };
  });
  await analyzeImportImages({ key: "test", baseUrl: "http://fixture", model: "test", images: [{ data: original }], prompt: "Detect clothing." });
  const sent = await sharp(sentImage).metadata();
  const source = await sharp(original).metadata();
  assert.equal(sent.width, 2048);
  assert.equal(sent.height, 1536);
  assert.equal(source.width, 5712);
  assert.equal(source.height, 4284);
});

test("provider errors remain actionable without exposing the configured credential", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "Rate limit for test-secret" } }) }));
  await assert.rejects(analyzeImportImages({ key: "test-secret", baseUrl: "http://fixture", model: "test", images: [{ data: image }], prompt: "Detect clothing." }), (error) => error.status === 502 && /Rate limit/.test(error.message) && !error.message.includes("test-secret"));
});
