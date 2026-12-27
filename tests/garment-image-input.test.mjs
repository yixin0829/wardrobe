import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import sharp from "sharp";
import { wardrobeImportApi } from "../scripts/import-job-api.mjs";

test("garment edits bound every crop while preserving originals, aspect ratio and small images", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-image-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000001";
  const dir = path.join(root, "data/jobs", id);
  await mkdir(dir, { recursive: true });
  const sources = [
    { width: 4000, height: 4600 },
    { width: 4600, height: 4000 },
    { width: 32, height: 24 },
  ];
  const files = sources.map((_source, index) => `crop-${index}.png`);
  for (const [index, size] of sources.entries()) {
    const bytes = await sharp({ create: { ...size, channels: 4, background: { r: 100, g: 60, b: 20, alpha: 0.5 } } }).png().toBuffer();
    await writeFile(path.join(dir, files[index]), bytes);
  }
  const stage = (status) => ({ status, attempts: 0, images: [], assetUrl: null });
  const jobFile = path.join(dir, "job.json");
  await writeFile(jobFile, JSON.stringify({ id, status: "active", metadata: { name: "Boot pair", part: "shoes", color: "#614832" }, stages: { crop: stage("approved"), garment: stage("queued"), modeled: stage("pending") }, internal: { originalFile: files[0], cropFile: files[0], sourceFiles: files }, createdAt: new Date().toISOString() }));
  let sent;
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    assert.match(url, /\/images\/edits$/);
    sent = await Promise.all(body.getAll("image[]").map(async (image) => sharp(Buffer.from(await image.arrayBuffer())).metadata()));
    return { ok: false, status: 503, json: async () => ({ error: { message: "Fixture complete" } }) };
  });
  const plugin = wardrobeImportApi({ env: { OPENAI_API_KEY: "fixture-key", OPENAI_IMAGE_QUALITY: "xhigh" } });
  await plugin.configResolved({ root });
  let saved;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    saved = JSON.parse(await readFile(jobFile, "utf8"));
    if (saved.stages.garment.status === "failed") break;
    await delay(20);
  }
  assert.equal(sent?.length, 3, `All source views reach the image edit: ${saved.stages.garment.error || saved.stages.garment.status}`);
  for (const [index, dimensions] of sent.entries()) {
    assert.equal(dimensions.format, "webp");
    assert.ok(Math.max(dimensions.width, dimensions.height) <= 2048, "Each uploaded crop must fit within 2048px");
    assert.ok(Math.abs(dimensions.width / dimensions.height - sources[index].width / sources[index].height) < 0.002);
    assert.equal(dimensions.hasAlpha, true);
    const original = await sharp(await readFile(path.join(dir, files[index]))).metadata();
    assert.equal(original.width, sources[index].width);
    assert.equal(original.height, sources[index].height);
  }
  assert.equal(sent[2].width, 32);
  assert.equal(sent[2].height, 24);
});

test("a provider header timeout is saved as an actionable generation error", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-image-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000002";
  const dir = path.join(root, "data/jobs", id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "crop.png"), await sharp({ create: { width: 16, height: 16, channels: 3, background: "white" } }).png().toBuffer());
  const stage = (status) => ({ status, attempts: 0, images: [], assetUrl: null });
  const jobFile = path.join(dir, "job.json");
  await writeFile(jobFile, JSON.stringify({ id, status: "active", metadata: { name: "Boot pair", part: "shoes", color: "#614832" }, stages: { crop: stage("approved"), garment: stage("queued"), modeled: stage("pending") }, internal: { originalFile: "crop.png", cropFile: "crop.png" } }));
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
  });
  await wardrobeImportApi({ env: { OPENAI_API_KEY: "fixture-key" } }).configResolved({ root });
  let saved;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    saved = JSON.parse(await readFile(jobFile, "utf8"));
    if (saved.stages.garment.status === "failed") break;
    await delay(20);
  }
  assert.equal(saved.stages.garment.status, "failed");
  assert.match(saved.stages.garment.error, /timed out.*OpenAI/i);
  assert.match(saved.stages.garment.error, /smaller images|lower quality/i);
});
