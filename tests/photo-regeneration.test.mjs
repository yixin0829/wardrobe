import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { atomicJson, readJson, withLibraryLock } from "../scripts/library-store.mjs";
import { createPhotoFeedbackApi } from "../scripts/photo-feedback-api.mjs";
import { archiveGeneratedPhoto, createPhotoHistoryStore, resolvePhotoFile, UNDO_MS } from "../scripts/photo-history.mjs";

const png = (background, width = 48) => sharp({ create: { width, height: 32, channels: 3, background } }).png().toBuffer();
const pieceId = "test-piece";

async function fixture(t, kind = "item", mode = "default") {
  const scratch = await realpath(tmpdir());
  const dataDir = await realpath(await mkdtemp(path.join(scratch, "wardrobe-regeneration-")));
  assert.equal(path.dirname(dataDir), scratch);
  assert.ok(path.basename(dataDir).startsWith("wardrobe-regeneration-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const library = path.join(dataDir, "library.json");
  const outfits = path.join(dataDir, "outfits.json");
  const targetId = kind === "item" ? pieceId : "test-look";
  const imported = path.join(dataDir, "imported");
  await mkdir(imported);
  const asset = async (name, color) => {
    const file = `${pieceId}-${name}.png`;
    await writeFile(path.join(imported, file), await png(color));
    return `/api/import/library/${file}`;
  };
  const modeledImages = [
    { id: "normal", mode: "default", image: await asset("normal", "red") },
    { id: "layered", mode: "layer", image: await asset("layered", "green") },
  ];
  await atomicJson(library, [{
    id: pieceId, name: "Shirt", part: "upperbody", canLayer: true, image: await asset("cutout", "white"),
    modeledImages, modeledImage: modeledImages[0].image,
  }]);
  await atomicJson(outfits, { outfits: [{ id: "test-look", name: "One look", garmentIds: [pieceId], image: await asset("outfit", "black") }] });
  const reference = path.join(dataDir, "reference.png");
  await writeFile(reference, await png("white"));
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const now = () => clock;
  let calls = 0;
  const create = () => createPhotoFeedbackApi({
    root: dataDir, dataDir, now,
    env: { OPENAI_API_KEY: "fixture", WARDROBE_MODEL_REFERENCE: reference },
    buildItemPrompt: () => "fixture prompt",
    editImage: async () => { calls++; started.resolve(); return result.promise; },
  });
  let api = create();
  const store = createPhotoHistoryStore(dataDir, now);
  const target = (history) => store.target(history, kind, targetId, mode, false);
  const entry = async () => target(await store.read());
  const request = async (action = "", input = {}) => {
    const req = Readable.from(action ? [Buffer.from(JSON.stringify({ mode, ...input }))] : []);
    Object.assign(req, { method: action ? "POST" : "GET", url: `/api/import/photos/${kind}/${targetId}${action && "/" + action}` });
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await api.handle(req, res, () => assert.fail("Unexpected route"));
    return { status: res.statusCode, photo: res.body.photos?.find((photo) => photo.mode === mode), error: res.body.error };
  };
  const original = (await request()).photo;
  async function start() {
    const response = await request("regenerate", { expectedVersionId: original.versionId });
    assert.equal(response.status, 202, response.error);
    assert.equal(response.photo.generating, true);
    await started.promise;
  }
  async function finish() {
    result.resolve(await png("blue", kind === "item" ? 48 : 32));
    // Do not refresh through the API here. That would reconcile the catalog
    // with history and conceal a stale worker publishing over a CLI change.
    for (let i = 0; i < 300; i++) {
      if ((await entry()).job.status !== "generating") return withLibraryLock(library, entry);
      await delay(10);
    }
    assert.fail("Timed out waiting for mocked image generation");
  }
  // The deterministic importer archives inactive versions and then publishes
  // the catalog while holding the wardrobe lock.
  async function replace(selected = mode) {
    return withLibraryLock(library, async () => {
      const version = await archiveGeneratedPhoto({ dataDir, kind: "item", targetId, mode: selected, bytes: await png("yellow"), activate: false });
      const records = await readJson(library, []);
      records[0].modeledImages.find((image) => image.mode === selected).image = version.image;
      records[0].modeledImage = records[0].modeledImages[0].image;
      await atomicJson(library, records);
      return version;
    });
  }
  const catalogImage = async (selected = mode) => kind === "outfit" ? (await readJson(outfits)).outfits[0].image
    : (await readJson(library))[0].modeledImages.find((image) => image.mode === selected).image;
  async function swapCatalog(version) {
    const records = await readJson(library);
    const image = records[0].modeledImages.find((candidate) => candidate.mode === mode);
    Object.assign(image, { image: version.image, versionId: version.id });
    records[0].modeledImage = records[0].modeledImages[0].image;
    await atomicJson(library, records);
  }
  return {
    original, request, start, finish, replace, entry, catalogImage, swapCatalog, store, target, now,
    advance: (ms) => { clock += ms; }, calls: () => calls,
    reload: async () => { api = create(); await api.initialize(); },
    assetBytes: (image) => readFile(resolvePhotoFile(dataDir, image)),
  };
}

for (const mode of ["default", "layer"]) {
  test(`late regeneration keeps a newer CLI replacement for ${mode}`, async (t) => {
    const f = await fixture(t, "item", mode);
    await f.start();
    const replacement = await f.replace();
    const entry = await f.finish();
    assert.equal(entry.job.status, "failed");
    assert.equal(entry.versions.at(-1).status, "rejected");
    assert.equal(entry.undo, null);
    assert.equal(await f.catalogImage(), replacement.image);
    assert.equal((await f.request()).photo.versionId, replacement.id);
    assert.equal((await f.request("regenerate", { expectedVersionId: f.original.versionId })).status, 409);
    assert.equal(f.calls(), 1);
  });
}

test("a new layer does not invalidate a concurrent default regeneration", async (t) => {
  const f = await fixture(t);
  const oldCopy = await f.catalogImage();
  await f.start();
  const replacement = await f.replace("layer");
  const entry = await f.finish();
  assert.equal(entry.job.status, "complete");
  assert.equal(await f.catalogImage("layer"), replacement.image);
  assert.equal(await f.catalogImage(), entry.versions.at(-1).image);
  await assert.rejects(f.assetBytes(oldCopy), { code: "ENOENT" });
  assert.deepEqual(await f.assetBytes(f.original.image), await png("red"));
});

for (const kind of ["item", "outfit"]) {
  test(`${kind} Undo survives reload until the last millisecond and keeps both versions`, async (t) => {
    const f = await fixture(t, kind);
    await f.start();
    const entry = await f.finish();
    const expectedVersionId = entry.activeVersionId;
    assert.equal(entry.undo.previousVersionId, f.original.versionId);
    f.advance(UNDO_MS - 1);
    await f.reload();
    assert.equal((await f.request("undo", { expectedVersionId: f.original.versionId })).status, 409);
    const restored = await f.request("undo", { expectedVersionId });
    assert.equal(restored.status, 200);
    assert.equal(restored.photo.versionId, f.original.versionId);
    assert.equal(restored.photo.undo, null);
    assert.equal(restored.photo.versions.length, 2);
    assert.equal(await f.catalogImage(), f.original.image);
    assert.equal((await f.request("undo", { expectedVersionId })).status, 409);
    assert.equal((await f.entry()).events.at(-1).type, "undo");
  });
}

test("Undo expires at the exact deadline", async (t) => {
  const f = await fixture(t);
  await f.start();
  const entry = await f.finish();
  f.advance(UNDO_MS);
  assert.equal((await f.request()).photo.undo, null);
  assert.equal((await f.request("undo", { expectedVersionId: entry.activeVersionId })).status, 409);
  assert.equal(await f.catalogImage(), entry.versions.at(-1).image);
});

test("Undo cannot overwrite a new catalog version delivered during its window", async (t) => {
  const f = await fixture(t);
  await f.start();
  const entry = await f.finish();
  const replacement = await f.replace();
  assert.equal((await f.request("undo", { expectedVersionId: entry.activeVersionId })).status, 409);
  assert.equal(await f.catalogImage(), replacement.image);
  assert.equal((await f.entry()).activeVersionId, replacement.id);
});

for (const swapped of [false, true]) {
  test(`restart ${swapped ? "after" : "before"} the catalog swap resolves a pending activation without another model call`, async (t) => {
    const f = await fixture(t);
    const expiresAt = new Date(f.now() + UNDO_MS).toISOString();
    const version = await f.store.transaction(async (history) => {
      const entry = f.target(history);
      const version = await f.store.archive(entry, await png("blue"), { source: "regeneration", prompt: "kept prompt" });
      entry.job = { id: "interrupted", status: "generating" };
      entry.pendingActivation = {
        action: "regenerate", jobId: entry.job.id, fromVersionId: entry.activeVersionId, versionId: version.id, expiresAt,
      };
      return version;
    });
    if (swapped) await f.swapCatalog(version);
    f.advance(5000);
    await f.reload();
    await f.reload();
    const saved = await f.entry();
    assert.equal(saved.pendingActivation, undefined);
    assert.equal(saved.activeVersionId, swapped ? version.id : f.original.versionId);
    assert.equal(saved.job.status, swapped ? "complete" : "failed");
    assert.equal(saved.versions.length, 2);
    assert.equal(saved.versions.at(-1).prompt, "kept prompt");
    assert.equal(saved.undo?.expiresAt, swapped ? expiresAt : undefined);
    assert.equal(f.calls(), 0);
  });
}

test("recovery finishes an interrupted Undo once without discarding either version", async (t) => {
  const f = await fixture(t);
  await f.start();
  const saved = await f.finish();
  const previous = saved.versions.find((version) => version.id === saved.undo.previousVersionId);
  await f.store.transaction((history) => {
    f.target(history).pendingActivation = { action: "undo", fromVersionId: saved.activeVersionId, versionId: previous.id };
  });
  await f.swapCatalog(previous);
  await f.reload();
  await f.reload();
  const restored = await f.entry();
  assert.equal(restored.activeVersionId, f.original.versionId);
  assert.equal(restored.undo, null);
  assert.equal(restored.versions.length, 2);
  assert.equal(restored.events.filter((event) => event.type === "undo").length, 1);
  assert.equal(f.calls(), 1);
});
