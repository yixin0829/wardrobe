import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { wardrobeImportApi } from "../scripts/import-job-api.mjs";
import { ownsRun, recoverJob, stageState, transitionJob } from "../scripts/import-transitions.mjs";
import { describeJob } from "../src/import-review.js";

const png = (background) => sharp({ create: { width: 48, height: 32, channels: 3, background } }).png().toBuffer();
const read = async (file) => JSON.parse(await readFile(file, "utf8"));
const answer = (bytes) => ({ ok: true, json: async () => ({ data: [{ b64_json: bytes.toString("base64") }] }) });
const now = "2026-01-01T00:00:00.000Z";

async function until(fn) {
  for (let i = 0; i < 400; i++) {
    const result = await fn();
    if (result) return result;
    await delay(15);
  }
  assert.fail("Timed out waiting for an import transition");
}

async function fixture(t, edit) {
  const root = await mkdtemp(path.join(tmpdir(), "wardrobe-lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const data = path.join(root, "data");
  const reference = path.join(root, "ref.png");
  const source = await png("white");
  await writeFile(reference, source);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://test.invalid/images/edits");
    calls.push(options);
    return edit ? edit(calls.length, options) : answer(source);
  });
  let handle;
  async function start() {
    const plugin = wardrobeImportApi({
      env: { WARDROBE_DATA_DIR: data, WARDROBE_MODEL_REFERENCE: reference, OPENAI_API_KEY: "mock", OPENAI_API_BASE_URL: "https://test.invalid" },
      analyzeImages: async () => [{
        name: "Shirt", part: "upperbody", color: "#333333", canLayer: false,
        views: [{ imageIndex: 0, boundingBox: { x: 0, y: 0, width: 1000, height: 1000 } }],
      }],
    });
    await plugin.configResolved({ root });
    plugin.configureServer({ middlewares: { use(fn) { handle = fn; } } });
  }
  await start();
  async function request(route, method = "GET", payload = {}) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { url: "/api/import/" + route, method });
    const res = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
    await handle(req, res, () => assert.fail("Unexpected route"));
    return { status: res.statusCode, body: res.body };
  }
  const upload = async () => {
    const result = await request("jobs", "POST", { imageBase64: source.toString("base64") });
    assert.equal(result.status, 202);
    return result.body.jobs[0];
  };
  const command = (job, stage, action, extra = {}) => request(`jobs/${job.id}/stages/${stage}/${action}`, "POST", { expectedRevision: job.revision, ...extra });
  const waitFor = (id, phase) => until(async () => {
    const { body } = await request("jobs/" + id);
    return describeJob(body).phase === phase && body;
  });
  const updateDisk = async (id, change) => {
    const file = path.join(data, "jobs", id, "job.json");
    const job = await read(file);
    change(job);
    await writeFile(file, JSON.stringify(job));
  };
  const history = () => read(path.join(data, "photo-history/index.json"));
  return { data, start, calls, request, upload, command, waitFor, updateDisk, history };
}

test("review commands cannot skip a predecessor, reuse a revision, or retain stale cleanup state", () => {
  const job = {
    revision: "crop", status: "active",
    stages: { crop: { status: "review" }, garment: stageState(), modeled: stageState() },
  };
  const apply = (stage, action) => transitionJob(job, { stage, action, input: { expectedRevision: job.revision }, runId: "new", now });
  for (const stage of ["garment", "modeled"]) {
    for (const action of ["regenerate", "approve", "reject"]) assert.throws(() => apply(stage, action), { status: 409 });
  }
  const approved = apply("crop", "approve");
  assert.equal(job.stages.crop.status, "review");
  assert.equal(approved.stages.garment.status, "queued");
  assert.equal(ownsRun(approved, "garment", "new", "queued"), true);
  assert.equal(ownsRun(approved, "garment", "old", "queued"), false);
  Object.assign(job.stages, { crop: { status: "approved" }, garment: { status: "failed", attempts: 2, failedAssetUrl: "old", cleanupPreviewUrl: "stale" } });
  const retry = apply("garment", "regenerate");
  assert.equal(retry.stages.garment.attempts, 2);
  assert.equal(retry.stages.garment.failedAssetUrl, null);
  assert.equal(retry.stages.garment.cleanupPreviewUrl, null);
  assert.throws(() => transitionJob(job, { stage: "garment", action: "regenerate", input: { expectedRevision: "old" } }), { status: 409 });
});

test("approval is bound to the displayed revision including metadata and a single modeled image", async (t) => {
  const f = await fixture(t);
  const crop = await f.upload();
  assert.equal((await f.command(crop, "garment", "regenerate")).status, 409);
  assert.equal((await f.command(crop, "crop", "approve", { expectedRevision: undefined })).status, 409);
  const queued = await f.command(crop, "crop", "approve");
  assert.equal(queued.body.stages.garment.status, "queued");
  const garment = await f.waitFor(crop.id, "garment-review");
  const stale = await f.command(crop, "garment", "approve", { metadata: { name: "Wrong" } });
  assert.equal(stale.status, 409);
  assert.equal((await f.request("jobs/" + crop.id)).body.metadata.name, "Shirt");
  assert.deepEqual((await f.request("wardrobe")).body, []);
  const approved = await f.command(garment, "garment", "approve", { metadata: { name: "Saved shirt" } });
  assert.equal(approved.body.storedItem.name, "Saved shirt");
  const a = await f.waitFor(crop.id, "modeled-review");
  assert.equal((await f.command(a, "garment", "regenerate")).status, 409);
  assert.equal((await f.command(a, "modeled", "regenerate")).status, 202);
  const b = await f.waitFor(crop.id, "modeled-review");
  assert.notEqual(a.revision, b.revision);
  assert.equal((await f.command(a, "modeled", "approve", { reviewedImageIds: [a.stages.modeled.images[0].id] })).status, 409);
  assert.equal((await f.command(a, "modeled", "reject")).status, 409);
  assert.equal((await f.request("wardrobe")).body[0].modeledImages.length, 0);
  assert.deepEqual((await f.history()).targets[0].versions.map((v) => v.status), ["rejected", "pending"]);
  const current = await f.command(b, "modeled", "approve");
  assert.equal(current.status, 200);
  assert.equal(current.body.storedItem.modeledImages[0].id, b.stages.modeled.images[0].id);
  assert.deepEqual((await f.history()).targets[0].versions.map((v) => v.status), ["rejected", "accepted"]);
  assert.deepEqual((await f.request("jobs")).body, []);
  assert.equal((await f.request("jobs/" + crop.id)).status, 404);
  assert.equal(f.calls.length, 3);
});

test("restart resumes a legacy pending cutout and publishes an approved one before modeling", async (t) => {
  const f = await fixture(t);
  const crop = await f.upload();
  await f.updateDisk(crop.id, (job) => {
    delete job.revision;
    job.stages.crop.status = "approved";
  });
  await f.start();
  const garment = await f.waitFor(crop.id, "garment-review");
  assert.ok(garment.revision);
  assert.equal(f.calls.length, 1);
  await f.updateDisk(crop.id, (job) => {
    job.stages.garment.status = "approved";
    job.metadata.canLayer = true;
  });
  await f.start();
  const review = await f.waitFor(crop.id, "modeled-review");
  assert.equal(f.calls.length, 3);
  assert.equal((await f.request("wardrobe")).body.length, 1);
  await f.start();
  assert.equal(f.calls.length, 3);
  assert.equal((await f.request("wardrobe")).body.length, 1);
  const reviewedImageIds = review.stages.modeled.images.map((image) => image.id);
  assert.equal((await f.command(review, "modeled", "approve", { reviewedImageIds: reviewedImageIds.slice(0, 1) })).status, 409);
  assert.equal((await f.command(review, "modeled", "approve", { reviewedImageIds })).status, 200);
});

test("in-flight provider requests require an explicit retry after restart", async (t) => {
  const f = await fixture(t);
  const crop = await f.upload();
  await f.updateDisk(crop.id, (job) => {
    job.stages.crop.status = "approved";
    Object.assign(job.stages.garment, { status: "processing", attempts: 1 });
  });
  await f.start();
  const failed = await f.waitFor(crop.id, "garment-failed");
  assert.match(failed.stages.garment.error, /interrupted/i);
  assert.equal(recoverJob(failed, { now, runId: "new" }), failed);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.command(failed, "garment", "regenerate")).status, 202);
  assert.equal((await f.waitFor(crop.id, "garment-review")).stages.garment.attempts, 2);
  assert.equal(f.calls.length, 1);
});

test("a missing layer preserves the accepted default and interrupted previews stay inactive", async (t) => {
  const f = await fixture(t);
  const crop = await f.upload();
  await f.command(crop, "crop", "approve");
  const garment = await f.waitFor(crop.id, "garment-review");
  await f.command(garment, "garment", "approve");
  const review = await f.waitFor(crop.id, "modeled-review");
  const { storedItem } = (await f.command(review, "modeled", "approve")).body;
  const route = "wardrobe/" + storedItem.id;
  await f.request(route, "PATCH", { canLayer: true });
  assert.equal((await f.request(route + "/modeled", "POST")).status, 202);
  const pair = await f.waitFor(crop.id, "modeled-review");
  assert.equal(f.calls.length, 3, "only the missing mode should be generated");

  // Simulate an interrupted run by reverting its job file to the last state
  // saved before publishing the generated layer. The archived result remains.
  await f.updateDisk(crop.id, (job) => {
    Object.assign(job.stages.modeled, { status: "processing", images: [], assetUrl: null });
  });
  await f.start();
  const failed = await f.waitFor(crop.id, "modeled-failed");
  const history = await f.history();
  assert.equal(history.targets.find((entry) => entry.mode === "layer").versions[0].status, "rejected");
  assert.equal(history.targets.find((entry) => entry.mode === "default").versions[0].status, "accepted");
  assert.equal(f.calls.length, 3);
  assert.equal((await f.command(pair, "modeled", "approve")).status, 409);
  await f.command(failed, "modeled", "regenerate");
  const replacement = await f.waitFor(crop.id, "modeled-review");
  const reviewedImageIds = replacement.stages.modeled.images.map((image) => image.id);
  const result = await f.command(replacement, "modeled", "approve", { reviewedImageIds });
  assert.equal(result.status, 200);
  assert.equal(f.calls.length, 4);
  const images = result.body.storedItem.modeledImages;
  assert.deepEqual(images[0], storedItem.modeledImages[0]);
  assert.equal(images[1].mode, "layer");
});

test("a canceled generation cannot claim a new job with the same item ID", async (t) => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  const f = await fixture(t, (n) => n === 1 ? old.promise : next.promise);
  const id = randomUUID();
  const itemId = "import-" + id;
  const name = itemId + "-garment.png";
  await writeFile(path.join(f.data, "imported", name), await png("black"));
  await writeFile(path.join(f.data, "library.json"), JSON.stringify([{
    id: itemId, importJobId: id, name: "Shirt", part: "upperbody", image: "/api/import/library/" + name,
  }]));
  const create = () => f.request("wardrobe/" + itemId + "/modeled", "POST");
  const first = await create();
  assert.equal(first.status, 202);
  await until(() => f.calls.length === 1);
  const processing = (await f.request("jobs/" + id)).body;
  assert.equal((await f.request("jobs/" + id, "DELETE", { expectedRevision: processing.revision })).status, 200);
  assert.equal(f.calls[0].signal.aborted, true);
  const second = await create();
  await until(() => f.calls.length === 2);
  assert.notEqual(second.body.job.stages.modeled.runId, first.body.job.stages.modeled.runId);
  // Simulate a provider that returns a result even after cancellation.
  old.resolve(answer(await png("red")));
  await until(async () => (await f.history()).targets[0]?.versions[0]?.status === "rejected");
  next.resolve(answer(await png("blue")));
  const review = await f.waitFor(id, "modeled-review");
  assert.equal(review.stages.modeled.attempts, 1);
  assert.equal(review.stages.modeled.generationGarmentUrl, second.body.job.stages.garment.assetUrl);
  const files = await readdir(path.join(f.data, "jobs", id));
  assert.equal(files.filter((file) => file.startsWith("modeled-")).length, 1);
  assert.equal((await f.command(review, "modeled", "reject")).status, 200);
  assert.equal((await f.request("wardrobe")).body.length, 1);
  assert.deepEqual((await f.history()).targets[0].versions.map((version) => version.status), ["rejected", "rejected"]);
  assert.equal((await f.request("wardrobe/" + itemId, "DELETE")).status, 200);
  assert.deepEqual((await f.request("wardrobe")).body, []);
});
