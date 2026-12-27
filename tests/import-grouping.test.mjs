import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import sharp from "sharp";
import { wardrobeImportApi } from "../scripts/import-job-api.mjs";
import { analyzeImportImages, validateGroupedItems } from "../scripts/import-analysis.mjs";
import { getUntouchedReviewBatch, isProcessingImport } from "../src/import-review.js";

const box = { x: 0, y: 0, width: 1000, height: 1000 };
const item = (name, indexes) => ({ name, part: "shoes", color: "#614832", secondaryColor: null, tags: ["leather"], canLayer: false, views: indexes.map((imageIndex) => ({ imageIndex, boundingBox: box })) });
async function fixture(t, analyzeImages, env = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-grouping-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reference = path.join(root, "reference.png");
  await writeFile(reference, await sharp({ create: { width: 32, height: 24, channels: 3, background: "white" } }).png().toBuffer());
  const plugin = wardrobeImportApi({ env: { OPENAI_API_KEY: "test", OPENAI_VISION_MODEL: "requested-model", WARDROBE_MODEL_REFERENCE: reference, ...env }, analyzeImages });
  await plugin.configResolved({ root });
  let handle;
  plugin.configureServer({ middlewares: { use(fn) { handle = fn; } } });
  return { root, async request(input, suffix = "", method = "POST") {
    const req = Readable.from([Buffer.from(JSON.stringify(input))]);
    Object.assign(req, { method, url: `/api/import/jobs${suffix}` });
    const res = { statusCode: 200, setHeader() {}, end(text) { this.value = JSON.parse(text); } };
    await handle(req, res, () => assert.fail("Unexpected route"));
    return { ...res.value, status: res.statusCode };
  } };
}
async function photo(color) {
  const data = await sharp({ create: { width: 32, height: 24, channels: 3, background: color } }).png().toBuffer();
  return { imageDataUrl: `data:image/png;base64,${data.toString("base64")}`, name: `${color}.png` };
}

test("six photos yield two review jobs with three preserved source views each", async (t) => {
  const f = await fixture(t, async ({ images, model }) => {
    assert.equal(images.length, 6); assert.equal(model, "requested-model");
    return [item("Boot pair", [0, 2, 4]), item("Oxford pair", [1, 3, 5])];
  });
  const result = await f.request({ images: await Promise.all(["red", "blue", "green", "yellow", "black", "white"].map(photo)) });
  assert.equal(result.status, 202, JSON.stringify(result)); assert.equal(result.jobs.length, 2);
  assert.deepEqual(result.jobs[0].batchJobIds, result.jobs.map((job) => job.id));
  for (const job of result.jobs) {
    assert.equal(job.sourceImages.length, 3); assert.equal(job.stages.crop.status, "review"); assert.equal(job.internal, undefined);
    const saved = JSON.parse(await readFile(path.join(f.root, "data/jobs", job.id, "job.json"), "utf8"));
    assert.equal(saved.internal.cropFiles.length, 3);
    assert.equal(saved.visionModel, "requested-model");
  }
});

test("regroup deduplicates shared originals, replaces untouched reviews, and archives them", async (t) => {
  let run = 0;
  const f = await fixture(t, async ({ images }) => ++run === 1 ? [item("Left shoe", [0]), item("Right shoe", [0])] : (assert.equal(images.length, 1), [item("Matching pair", [0])]));
  const first = await f.request({ images: [await photo("red")] });
  const ids = first.jobs.map((job) => job.id);
  const result = await f.request({ jobIds: ids }, "/regroup");
  assert.equal(result.status, 202); assert.equal(result.jobs.length, 1); assert.deepEqual(result.replacedJobIds, ids);
  const archived = await readdir(path.join(f.root, "data/import-review-archive"));
  assert.equal((await readdir(path.join(f.root, "data/import-review-archive", archived[0]))).length, 2);
  assert.equal((await readdir(path.join(f.root, "data/jobs"))).length, 1);
});

test("regroup keeps missed photos in upload order and deduplicates views by index", async (t) => {
  let run = 0;
  const f = await fixture(t, async ({ images }) => {
    assert.equal(images.length, 3);
    if (!run++) return [item("Shirt", [2, 0]), item("Pants", [2])];
    assert.deepEqual(images.map((image) => image.name), ["red.png", "blue.png", "red.png"]);
    return [item("Previously missed", [1])];
  });
  const first = await f.request({ images: await Promise.all(["red", "blue", "red"].map(photo)) });
  assert.equal(first.jobs[0].sourceImages.length, 2);
  const second = await f.request({ jobIds: first.jobs.map((job) => job.id).reverse() }, "/regroup");
  assert.equal(second.status, 202);
  assert.equal(second.jobs[0].sourceImages[0].name, "blue.png");
  await assert.rejects(readdir(path.join(f.root, "data/raw")), { code: "ENOENT" });
});

test("failed or empty reanalysis preserves the previous reviews", async (t) => {
  let next = [item("Pair", [0])];
  const f = await fixture(t, async () => next);
  const first = await f.request({ images: [await photo("red")] });
  next = [];
  const result = await f.request({ jobIds: [first.jobs[0].id] }, "/regroup");
  assert.equal(result.noClothingDetected, true);
  assert.equal((await readdir(path.join(f.root, "data/jobs"))).length, 1);
  next = [item("Bad reference", [99])];
  assert.equal((await f.request({ jobIds: [first.jobs[0].id] }, "/regroup")).status, 500);
  assert.equal((await readdir(path.join(f.root, "data/jobs"))).length, 1);
});

test("invalid and repeated source indices cannot silently attach the wrong photos", () => {
  assert.throws(() => validateGroupedItems([item("Pair", [0, 0])], 2));
  assert.throws(() => validateGroupedItems([item("Pair", [2])], 2));
});

test("polling only follows generation work and skips crop reviews that may be regrouped", () => {
  const stages = (crop, garment, modeled) => ({ stages: { crop: { status: crop }, garment: { status: garment }, modeled: { status: modeled } } });
  assert.equal(isProcessingImport(stages("review", "pending", "pending")), false);
  assert.equal(isProcessingImport(stages("approved", "pending", "pending")), true);
  assert.equal(isProcessingImport(stages("approved", "review", "pending")), false);
  assert.equal(isProcessingImport(stages("approved", "approved", "pending")), true);
  assert.equal(isProcessingImport(stages("approved", "approved", "processing")), true);
  assert.equal(isProcessingImport(stages("approved", "approved", "review")), false);
});

test("regroup refuses to replace an approved crop", async (t) => {
  const f = await fixture(t, async () => [item("Pair", [0])]);
  const first = await f.request({ images: [await photo("red")] });
  const id = first.jobs[0].id;
  const file = path.join(f.root, "data/jobs", id, "job.json");
  const job = JSON.parse(await readFile(file, "utf8"));
  job.stages.crop.status = "approved";
  await writeFile(file, JSON.stringify(job));
  assert.equal((await f.request({ jobIds: [id] }, "/regroup")).status, 409);
  assert.equal(JSON.parse(await readFile(file, "utf8")).stages.crop.status, "approved");
});

test("legacy reviews cannot combine unrelated uploads or rerun an untracked original", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls += 1; return [item("Pair", [0])]; });
  const first = await f.request({ images: [await photo("red")] });
  const second = await f.request({ images: [await photo("blue")] });
  const legacy = [first.jobs[0], second.jobs[0]];
  for (const job of legacy) {
    const file = path.join(f.root, "data/jobs", job.id, "job.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    delete saved.batchId; delete saved.batchJobIds;
    await writeFile(file, JSON.stringify(saved));
    delete job.batchId; delete job.batchJobIds;
  }
  assert.deepEqual(getUntouchedReviewBatch(legacy, legacy[0]), []);
  assert.equal((await f.request({ jobIds: [legacy[0].id] }, "/regroup")).status, 409);
  assert.equal(calls, 2, "Unsafe reruns must stop before calling the provider");
  assert.equal((await readdir(path.join(f.root, "data/jobs"))).length, 2);
});

for (const change of ["approved", "rejected", "deleted"]) {
  test(`regroup cannot recreate a ${change} sibling from the same source photo`, async (t) => {
    let calls = 0;
    const f = await fixture(t, async () => { calls += 1; return [item("Shirt", [0]), item("Pants", [0])]; });
    const first = await f.request({ images: [await photo("red")] });
    const [shirt, pants] = first.jobs;
    const dir = path.join(f.root, "data/jobs", shirt.id);
    if (change === "deleted") await rm(dir, { recursive: true, force: true });
    else {
      const file = path.join(dir, "job.json");
      const saved = JSON.parse(await readFile(file, "utf8"));
      saved.stages.crop.status = change;
      await writeFile(file, JSON.stringify(saved));
      shirt.stages.crop.status = change;
    }
    assert.deepEqual(getUntouchedReviewBatch(change === "deleted" ? [pants] : first.jobs, pants), []);
    const result = await f.request({ jobIds: [pants.id] }, "/regroup");
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.equal(calls, 1);
    assert.equal(JSON.parse(await readFile(path.join(f.root, "data/jobs", pants.id, "job.json"), "utf8")).stages.crop.status, "review");
  });
}

test("replacement uploads cannot bypass the complete-batch guard", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls += 1; return [item("Shirt", [0]), item("Pants", [0])]; });
  const first = await f.request({ images: [await photo("red")] });
  const result = await f.request({ images: [await photo("blue")], replaceJobIds: [first.jobs[1].id] });
  assert.equal(result.status, 409);
  assert.equal(calls, 1);
});

test("regroup cannot combine complete but unrelated batches", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls += 1; return [item("Pair", [0])]; });
  const first = await f.request({ images: [await photo("red")] });
  const second = await f.request({ images: [await photo("blue")] });
  assert.equal((await f.request({ jobIds: [first.jobs[0].id, second.jobs[0].id] }, "/regroup")).status, 409);
  assert.equal(calls, 2);
});

test("the model sees every photo together with an explicit shoe-pair grouping instruction", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const request = JSON.parse(options.body);
    const content = request.input[0].content;
    assert.equal(content.filter((entry) => entry.type === "input_image").length, 2);
    assert.match(content[0].text, /pair of shoes is ONE wardrobe item/);
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ items: [item("Pair", [0, 1])] }) }) };
  });
  const data = Buffer.from((await photo("red")).imageDataUrl.split(",")[1], "base64");
  const result = await analyzeImportImages({ key: "test", baseUrl: "http://fixture", model: "test", images: [{ data }, { data }], prompt: "Detect clothing." });
  assert.equal(result[0].views.length, 2);
});

test("uploads save only normalized source PNGs in jobs and do not create a raw archive", async (t) => {
  const jpeg = await sharp({ create: { width: 24, height: 32, channels: 3, background: "red" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const f = await fixture(t, async () => [item("Pair", [0])]);
  const result = await f.request({ images: [{ imageDataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`, name: "camera.JPG" }] });
  assert.equal(result.status, 202);
  const job = result.jobs[0];
  const original = await sharp(await readFile(path.join(f.root, "data/jobs", job.id, "original-1.png"))).metadata();
  assert.equal(original.format, "png");
  assert.equal(original.width, 32);
  assert.equal(original.height, 24);
  assert.equal(original.orientation, undefined);
  assert.equal(job.sourceImages[0].rawFile, undefined);
  await assert.rejects(readdir(path.join(f.root, "data/raw")), { code: "ENOENT" });
  assert.equal((await f.request({}, `/${job.id}`, "DELETE")).status, 409);
  assert.equal((await f.request({ expectedRevision: job.revision }, `/${job.id}`, "DELETE")).status, 200);
  await assert.rejects(readdir(path.join(f.root, "data/jobs", job.id)), { code: "ENOENT" });
});

for (const outcome of ["no clothing", "provider failure"]) {
  test(`uploads with ${outcome} do not create a raw archive`, async (t) => {
    const f = await fixture(t, async () => {
      if (outcome === "provider failure") throw Object.assign(new Error("Provider unavailable"), { status: 502 });
      return [];
    });
    const result = await f.request({ images: [await photo("red")] });
    assert.equal(result.status, outcome === "no clothing" ? 202 : 502);
    assert.equal((await readdir(path.join(f.root, "data/jobs"))).length, 0);
    await assert.rejects(readdir(path.join(f.root, "data/raw")), { code: "ENOENT" });
  });
}
