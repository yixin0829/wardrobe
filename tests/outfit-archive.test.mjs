import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { wardrobeImportApi } from "../scripts/import-job-api.mjs";
import { atomicJson } from "../scripts/library-store.mjs";
import { createPhotoHistoryStore, imageDigest, resolvePhotoFile } from "../scripts/photo-history.mjs";

async function fixture(t) {
  const scratch = await realpath(tmpdir());
  const data = await realpath(await mkdtemp(path.join(scratch, "wardrobe-archive-")));
  assert.equal(path.dirname(data), scratch);
  assert.ok(path.basename(data).startsWith("wardrobe-archive-"));
  t.after(() => rm(data, { recursive: true, force: true, maxRetries: 3 }));
  t.mock.method(globalThis, "fetch", () => assert.fail("No generation expected"));
  const library = path.join(data, "library.json");
  const bytes = (url) => readFile(resolvePhotoFile(data, url), "utf8");
  async function asset(id, label) {
    const url = `/api/import/library/${id}-${label}.png`;
    await writeFile(resolvePhotoFile(data, url), label);
    return url;
  }
  await mkdir(path.join(data, "imported"));
  const id = `import-${randomUUID()}`;
  const jacket = {
    id, name: "Navy jacket", part: "wholebody_up", color: "#102040", tags: ["wool"],
    image: await asset(id, "cutout"), thumbnail: await asset(id, "thumbnail"),
    canLayer: false, modeledImages: [
      { mode: "default", image: await asset(id, "normal") },
      { mode: "layer", image: await asset(id, "hidden-layer") },
    ],
  };
  const pants = { id: `import-${randomUUID()}`, name: "Stone chinos", part: "lowerbody" };
  pants.image = await asset(pants.id, "chinos");
  const other = { id: `import-${randomUUID()}`, name: "Other jacket", image: jacket.thumbnail };
  const looks = [
    { id: "pair", garmentIds: [id, pants.id], garmentModes: [{ garmentId: id, role: "outer", mode: "layer" }] },
    { id: "single", garmentIds: [id] },
    { id: "unaffected", garmentIds: [other.id] },
  ];
  for (const look of looks) look.image = await asset(look.id, "outfit-" + look.id);
  let handle;
  async function restart() {
    const api = wardrobeImportApi({ env: { WARDROBE_DATA_DIR: data, OPENAI_API_KEY: "fixture" } });
    await api.configResolved({ root: data });
    api.configureServer({ middlewares: { use(handler) { handle = handler; } } });
  }
  async function request(route, method = "GET", input = {}, expected = 200) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), {
      url: "/api/import/" + route, method, headers: { "content-type": "application/json" },
    });
    const res = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
    await handle(req, res, () => assert.fail("Unexpected route"));
    assert.equal(res.statusCode, expected, res.body.error);
    return res.body;
  }
  // Publish after startup so deletion must capture newly imported image versions itself.
  await restart();
  await atomicJson(library, [jacket, pants, other]);
  await atomicJson(path.join(data, "outfits.json"), { version: 1, outfits: looks });
  return { jacket, pants, other, request, restart, bytes, library, store: createPhotoHistoryStore(data) };
}

const archiveDisliked = "outfits/archive-disliked";

async function rate(request, id, rating) {
  const route = "photos/outfit/" + id;
  const [{ versionId }] = (await request(route)).photos;
  await request(route + "/feedback", "POST", { versionId, rating, comment: "Review " + id });
}

test("Archive disliked keeps likes and unrated outfits, ignoring cleared and superseded dislikes", async (t) => {
  const { request, library, restart } = await fixture(t);
  for (const { id } of await request("outfits")) await rate(request, id, "down");
  await rate(request, "single", "up");
  await rate(request, "unaffected", null);
  const [, liked, unrated] = await request("outfits");
  assert.deepEqual(await request(archiveDisliked, "POST"), [liked, unrated]);
  await rate(request, "single", "down");
  // Replace the source before the next history refresh. The previous vote must
  // not remove the new, unrated photo even if the index still says "down".
  await writeFile(resolvePhotoFile(path.dirname(library), liked.image), "replacement");
  const current = await request(archiveDisliked, "POST");
  assert.deepEqual(current, [{ ...liked, rating: null }, unrated]);
  await restart();
  assert.deepEqual(await request("outfits"), current);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("Archive disliked saves every target and its feedback once, including looks with missing garments", async (t) => {
  const { request, restart, store, pants, bytes } = await fixture(t);
  await request("wardrobe/" + pants.id, "DELETE");
  await rate(request, "pair", "down");
  await rate(request, "single", "down");
  const [missingPiece, complete, untouched] = await request("outfits");
  assert.deepEqual(await request(archiveDisliked, "POST"), [untouched]);
  await restart();
  assert.deepEqual(await request("outfits"), [untouched]);
  assert.deepEqual(await request(archiveDisliked, "POST"), [untouched]);
  const history = await store.read();
  for (const look of [missingPiece, complete]) {
    const entry = store.target(history, "outfit", look.id, "default", false);
    const events = entry.events.filter((event) => event.type === "archive");
    assert.equal(events.length, 1);
    assert.equal(events[0].versionId, entry.activeVersionId);
    assert.deepEqual(events[0].outfit.garmentIds, look.garmentIds);
    assert.equal(await bytes(events[0].outfit.image), "outfit-" + look.id);
    assert.equal(store.publicPhoto(entry).feedback.comment, "Review " + look.id);
    assert.equal(store.publicPhoto(entry).feedback.rating, "down");
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

for (const blocker of ["shuffle", "regeneration", "missing photo"]) {
  test(`Archive disliked rejects the entire batch on ${blocker}`, async (t) => {
    const { request, store, library } = await fixture(t);
    await rate(request, "pair", "down");
    await rate(request, "single", "down");
    const before = await request("outfits");
    await store.transaction((history) => {
      if (blocker === "shuffle") history.shuffle = { status: "generating", staged: [] };
      if (blocker === "regeneration") store.target(history, "outfit", "single", "default").job = { status: "generating" };
    });
    if (blocker === "missing photo") await rm(resolvePhotoFile(path.dirname(library), before[1].image));
    const history = await store.read();
    await request(archiveDisliked, "POST", {}, 409);
    assert.deepEqual(await request("outfits"), before);
    assert.deepEqual(await store.read(), history);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  });
}

test("deleting pieces preserves outfit photos and feedback until individual archive", async (t) => {
  const { jacket, pants, other, request, restart, bytes, store } = await fixture(t);
  const [pair, single, unaffected] = await request("outfits");
  const photo = "photos/outfit/pair";
  const [{ versionId, image }] = (await request(photo)).photos;
  await request("wardrobe/" + jacket.id, "DELETE");
  const [first, second, third] = await request("outfits");
  assert.deepEqual(third, unaffected);
  const wardrobe = await request("wardrobe");
  assert.deepEqual(wardrobe.map((item) => item.id), [pants.id, other.id]);
  assert.equal(await bytes(wardrobe.find((item) => item.id === other.id).image), "thumbnail");
  assert.deepEqual(second.deletedItems.map((item) => item.id), [jacket.id]);
  const [missing] = first.deletedItems;
  for (const key of ["id", "name", "part", "color", "tags"]) assert.deepEqual(missing[key], jacket[key]);
  assert.equal(missing.role, "outer");
  assert.equal(missing.mode, "layer");
  assert.notEqual(missing.image, jacket.image);
  assert.equal(await bytes(missing.image), "cutout");
  const history = await store.read();
  const [snapshot] = history.archivedItems;
  assert.equal(snapshot.id, jacket.id);
  assert.equal(snapshot.image, missing.image);
  assert.notEqual(snapshot.thumbnail, jacket.thumbnail);
  assert.equal(await bytes(snapshot.thumbnail), "thumbnail");
  for (const [mode, label] of [["default", "normal"], ["layer", "hidden-layer"]]) {
    const entry = store.target(history, "item", jacket.id, mode, false);
    const modeled = snapshot.modeledImages.find((photo) => photo.mode === mode);
    assert.equal(modeled.image, store.publicPhoto(entry).image);
    assert.equal(await bytes(modeled.image), label);
  }

  await request("wardrobe/" + pants.id, "DELETE");
  await request(photo + "/regenerate", "POST", { expectedVersionId: versionId }, 409);
  await request(photo + "/feedback", "POST", { versionId, rating: "up", comment: "Keep this idea" });
  await restart();
  const [saved, remaining] = await request("outfits");
  assert.equal(saved.image, pair.image);
  assert.equal(saved.rating, "up");
  assert.deepEqual(saved.deletedItems.map((item) => item.name), [jacket.name, pants.name]);
  assert.deepEqual(remaining, second);
  assert.equal(remaining.image, single.image);
  const updated = await request("outfits/pair/archive", "POST");
  assert.deepEqual(updated, [remaining, unaffected]);
  await restart();
  assert.deepEqual(await request("outfits"), updated);
  await request(photo, "GET", {}, 404);
  await request("outfits/pair/archive", "POST", {}, 404);
  const archived = store.target(await store.read(), "outfit", "pair", "default", false);
  const event = archived.events.at(-1);
  assert.equal(event.type, "archive");
  assert.equal(event.versionId, versionId);
  assert.deepEqual(event.outfit.garmentIds, pair.garmentIds);
  assert.deepEqual(event.outfit.garmentModes, pair.garmentModes);
  assert.equal(event.outfit.image, image);
  assert.equal(archived.versions.find((version) => version.id === versionId).feedback.comment, "Keep this idea");
  assert.equal(await bytes(image), "outfit-pair");
});

test("same-ID reimport clears only that piece's warning and prevents stale archive", async (t) => {
  const { jacket, pants, request, library } = await fixture(t);
  await request("wardrobe/" + jacket.id, "DELETE");
  await request("wardrobe/" + pants.id, "DELETE");
  const [pair] = await request("outfits");
  const restored = { ...jacket, image: pair.deletedItems[0].image, modeledImages: [] };
  await atomicJson(library, [...await request("wardrobe"), restored]);
  const [partial, complete] = await request("outfits");
  assert.deepEqual(partial.deletedItems.map((item) => item.id), [pants.id]);
  assert.deepEqual(complete.deletedItems, []);
  await request("outfits/single/archive", "POST", {}, 409);
  assert.deepEqual((await request("outfits"))[1], complete);
});

test("a failed backup keeps the item, source files and outfits intact", async (t) => {
  const { jacket, request, bytes, store } = await fixture(t);
  const before = await request("wardrobe");
  const gallery = await request("outfits");
  await mkdir(store.assets, { recursive: true });
  const damaged = path.join(store.assets, imageDigest(Buffer.from("cutout")) + ".png");
  await writeFile(damaged, "partial");
  const result = await request("wardrobe/" + jacket.id, "DELETE", {}, 409);
  assert.match(result.error, /archive/i);
  assert.deepEqual(await request("wardrobe"), before);
  assert.deepEqual(await request("outfits"), gallery);
  assert.equal(await bytes(jacket.image), "cutout");
  assert.equal(await bytes(jacket.modeledImages[1].image), "hidden-layer");
  assert.equal((await store.read()).archivedItems?.length ?? 0, 0);
});

test("deletion repairs a missing modeled backup and drops only unshared catalog files", async (t) => {
  const { jacket, request, bytes, store, library } = await fixture(t);
  const [{ image, versionId }] = (await request("photos/item/" + jacket.id)).photos;
  await rm(resolvePhotoFile(path.dirname(library), image));
  await request("wardrobe/" + jacket.id, "DELETE");
  assert.equal(await bytes(image), "normal");
  const [snapshot] = (await store.read()).archivedItems;
  assert.equal(snapshot.modeledImages[0].versionId, versionId);
  for (const url of [jacket.image, ...jacket.modeledImages.map((entry) => entry.image)]) {
    await assert.rejects(bytes(url), { code: "ENOENT" });
  }
  assert.equal(await bytes(jacket.thumbnail), "thumbnail");
});

test("an outfit cannot be archived while a photo job owns it", async (t) => {
  const { pants, request, store } = await fixture(t);
  await request("photos/outfit/pair");
  await request("wardrobe/" + pants.id, "DELETE");
  const before = await request("outfits");
  await store.transaction((history) => {
    store.target(history, "outfit", "pair", "default").job = { status: "generating" };
  });
  const failure = await request("outfits/pair/archive", "POST", {}, 409);
  assert.match(failure.error, /regenerat/i);
  assert.deepEqual(await request("outfits"), before);
});

test("legacy deletions fall back to recorded metadata and failed outfit archival keeps the look", async (t) => {
  const { jacket, pants, other, request, library, store } = await fixture(t);
  await request("photos/item/" + jacket.id);
  await atomicJson(library, [other]);
  const before = await request("outfits");
  const [known, unknown] = before[0].deletedItems;
  assert.equal(known.name, jacket.name);
  assert.equal(known.role, "outer");
  assert.deepEqual(unknown, { id: pants.id });
  await rm(resolvePhotoFile(path.dirname(library), before[0].image));
  const failure = await request("outfits/pair/archive", "POST", {}, 409);
  assert.match(failure.error, /outfit photo/i);
  assert.deepEqual(await request("outfits"), before);
  assert.ok(!store.target(await store.read(), "outfit", "pair", "default", false));
});
