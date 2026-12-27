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
