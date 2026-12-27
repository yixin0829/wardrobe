import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { atomicJson, readJson } from "../scripts/library-store.mjs";
import { createPhotoFeedbackApi } from "../scripts/photo-feedback-api.mjs";
import { createPhotoHistoryStore } from "../scripts/photo-history.mjs";

const gallery = "/api/import/outfits";
const shuffle = `${gallery}/shuffle`;
const png = (r) => sharp({ create: { width: 32, height: 32, channels: 3, background: { r, g: 0, b: 0 } } }).png().toBuffer();
const tops = Array.from({ length: 6 }, (_, i) => `top-${i}`);

function plan(round) {
  return tops.map((top, i) => ({
    name: `Look ${round}-${i}`, occasion: ["casual"], reason: "Balanced colors", setting: "a park",
    top, bottom: `bottom-${round}`, shoes: "boots", outer: i === 0 ? "jacket" : null, accessory: i === 1 ? "cap" : null,
  }));
}

async function fixture(t, { beforeEdit } = {}) {
  const scratch = await realpath(tmpdir());
  const dataDir = await realpath(await mkdtemp(path.join(scratch, "wardrobe-shuffle-")));
  assert.equal(path.dirname(dataDir), scratch);
  assert.ok(path.basename(dataDir).startsWith("wardrobe-shuffle-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const reference = path.join(dataDir, "reference.png");
  const library = path.join(dataDir, "library.json");
  const outfits = path.join(dataDir, "outfits.json");
  const imported = path.join(dataDir, "imported");
  await mkdir(imported);
  await writeFile(reference, await png(255));
  const assets = new Map();
  async function asset(id) {
    const bytes = await png(assets.size);
    assets.set(id, bytes);
    await writeFile(path.join(imported, `${id}.png`), bytes);
    return `/api/import/library/${id}.png`;
  }
  const pieces = [];
  const categories = { upperbody: tops, lowerbody: ["bottom-0", "bottom-1", "bottom-2"], wholebody_up: ["jacket"], shoes: ["boots"], accessories_up: ["cap"] };
  for (const [part, ids] of Object.entries(categories)) {
    for (const id of ids) pieces.push({ id, part, name: id, canLayer: id === "jacket", image: await asset(id) });
  }
  await atomicJson(library, pieces);
  const originals = [];
  for (const [i, id] of ["favorite", "disliked", "cleared", "unrated"].entries()) {
    originals.push({ id, name: id, garmentIds: [tops[i], "bottom-0", "boots"], image: await asset(id) });
  }
  await atomicJson(outfits, { version: 1, outfits: originals });

  const prompts = [], edits = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://fixture.invalid/v1/responses");
    const { input } = JSON.parse(options.body);
    prompts.push(JSON.parse(input[0].content[0].text));
    return Response.json({ output_text: JSON.stringify({ outfits: plan(prompts.length) }) });
  });
  let api;
  async function reload() {
    api = createPhotoFeedbackApi({
      root: dataDir, dataDir,
      env: { OPENAI_API_KEY: "fixture", OPENAI_API_BASE_URL: "https://fixture.invalid/v1", WARDROBE_MODEL_REFERENCE: reference },
      editImage: async (request) => {
        const number = edits.push(request);
        await beforeEdit?.(number);
        return png(100 + number);
      },
    });
    await api.initialize();
  }
  await reload();

  async function request(url, input, expected = 200) {
    const req = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []);
    Object.assign(req, { url, method: input ? "POST" : "GET", headers: { "content-type": "application/json" } });
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await api.handle(req, res, () => assert.fail(`Unexpected route ${url}`));
    assert.equal(res.statusCode, expected, res.body.error);
    return res.body;
  }
  async function rate(id, rating, comment) {
    const url = `/api/import/photos/outfit/${id}`;
    const [{ versionId }] = (await request(url)).photos;
    await request(`${url}/feedback`, { versionId, rating, comment });
  }
  async function finish(expected = "complete") {
    for (let i = 0; i < 500; i++) {
      const job = await request(shuffle);
      if (job.status !== "generating") {
        assert.equal(job.status, expected, job.error);
        if (expected === "complete") assert.equal(job.completed, 6);
        return job;
      }
      await delay(10);
    }
    assert.fail("Timed out waiting for shuffle");
  }
  return { dataDir, library, outfits, store: createPhotoHistoryStore(dataDir), assets, prompts, edits, reload, request, rate, finish };
}

test("Shuffle keeps likes and learns from earlier dislikes across two rounds", async (t) => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, { beforeEdit: () => gate.promise });
  await f.rate("favorite", "up", "Crisp silhouette");
  await f.rate("disliked", "down", "Too much contrast");
  await f.rate("cleared", "up", "Disregard this comment");
  await f.rate("cleared", null);
  const before = await f.request(gallery);
  const job = await f.request(shuffle, {}, 202);
  assert.equal(job.status, "generating");
  assert.equal(job.total, 6);
  await f.request(shuffle, {}, 409);
  assert.deepEqual(await f.request(gallery), before);
  gate.resolve();
  await f.finish();

  const first = await f.request(gallery);
  assert.deepEqual(first.filter((look) => look.rating === "up"), [before.find((look) => look.id === "favorite")]);
  const fresh = first.filter((look) => look.rating === null);
  assert.equal(first.length, 7);
  assert.equal(fresh.length, 6);
  assert.equal(f.edits.length, 6);
  for (const look of fresh) {
    const edit = f.edits.find((entry) => entry.prompt.includes(look.name));
    assert.equal(edit.size, "1024x1024");
    assert.deepEqual(edit.images.map((image) => image.data), [await png(255), ...look.garmentIds.map((id) => f.assets.get(id))]);
  }
  await f.rate(fresh[0].id, "up");
  await f.rate(fresh[1].id, "down", "Bulky layers");
  await f.reload();
  await f.request(shuffle, {}, 202);
  await f.finish();
  const second = await f.request(gallery);
  assert.equal(second.length, 8);
  assert.deepEqual(second.filter((look) => look.rating === "up").map((look) => look.id).sort(), ["favorite", fresh[0].id].sort());
  const keys = (sets) => new Set(sets.map((ids) => [...ids].sort().join("|")));
  const previous = [...before, ...fresh].map((look) => look.garmentIds);
  const added = second.filter((look) => look.rating === null).map((look) => look.garmentIds);
  assert.equal(keys([...previous, ...added]).size, 16);
  assert.equal(f.edits.length, 12);
  assert.equal(f.prompts.length, 2);
  assert.deepEqual(keys(f.prompts[1].excluded), keys(previous));
  for (const { feedback } of f.prompts) {
    assert.ok(feedback.some((entry) => entry.rating === "up" && entry.comment === "Crisp silhouette"));
    assert.ok(feedback.some((entry) => entry.rating === "down" && entry.comment === "Too much contrast"));
    assert.ok(!feedback.some((entry) => entry.comment === "Disregard this comment"));
  }
  assert.ok(f.prompts[1].feedback.some((entry) => entry.rating === "down" && entry.comment === "Bulky layers"));
  const history = await f.store.read();
  const old = f.store.target(history, "outfit", "disliked", "default", false);
  assert.equal(f.store.publicPhoto(old).feedback.rating, "down");
});

test("a failed shuffle leaves the original gallery and its ratings intact", async (t) => {
  const f = await fixture(t, { beforeEdit: (n) => { if (n === 3) throw new Error("Image provider unavailable"); } });
  await f.rate("favorite", "up");
  const before = await f.request(gallery);
  const manifest = await readJson(f.outfits);
  await f.request(shuffle, {}, 202);
  assert.ok((await f.finish("failed")).error);
  assert.ok(f.edits.length >= 3);
  assert.deepEqual(await readJson(f.outfits), manifest);
  assert.deepEqual(await f.request(gallery), before);
  const history = await f.store.read();
  const staged = history.targets.filter((entry) => entry.versions[0]?.source === "shuffle");
  assert.ok(staged.length > 0);
  assert.ok(staged.every((entry) => !entry.activeVersionId && entry.versions[0].status === "rejected"));
  await f.request(shuffle, {}, 202);
  await f.finish();
  assert.equal((await f.request(gallery)).length, 7);
});

test("a new like and a cleared like on another device take effect at publication", async (t) => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, { beforeEdit: () => gate.promise });
  await f.rate("favorite", "up");
  await f.request(shuffle, {}, 202);
  try {
    await f.rate("favorite", null);
    await f.rate("unrated", "up");
    const url = "/api/import/photos/outfit/unrated";
    const [{ versionId }] = (await f.request(url)).photos;
    await f.request(`${url}/regenerate`, { expectedVersionId: versionId }, 409);
  } finally { gate.resolve(); }
  await f.finish();
  const looks = await f.request(gallery);
  assert.equal(looks.length, 7);
  assert.deepEqual(looks.filter((look) => look.rating === "up").map((look) => look.id), ["unrated"]);
  assert.equal(f.edits.length, 6);
});

test("an empty gallery can start without feedback and the planner only sees pieces with local cutouts", async (t) => {
  const f = await fixture(t);
  await rm(f.outfits);
  await atomicJson(f.library, [...await readJson(f.library), {
    id: "unavailable", part: "upperbody", image: "/api/import/library/missing.png",
  }]);
  await f.request(shuffle, {}, 202);
  await f.finish();
  assert.deepEqual(f.prompts[0].feedback, []);
  assert.ok(!f.prompts[0].wardrobe.some((piece) => piece.id === "unavailable"));
  const fresh = await f.request(gallery);
  assert.equal(fresh.length, 6);
  assert.ok(fresh.every((look) => look.rating === null));
});

test("Shuffle keeps liked incomplete outfits, but never restores an archived favorite", async (t) => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, { beforeEdit: () => gate.promise });
  await f.rate("favorite", "up");
  await f.rate("unrated", "up");
  await atomicJson(f.library, (await readJson(f.library)).filter((piece) => piece.id !== "bottom-0"));
  await f.request(gallery + "/favorite/archive", {});
  await f.request(shuffle, {}, 202);
  try {
    const failure = await f.request(gallery + "/unrated/archive", {}, 409);
    assert.match(failure.error, /Shuffle/);
  } finally { gate.resolve(); }
  await f.finish();
  await f.reload();
  const looks = await f.request(gallery);
  assert.equal(looks.length, 7);
  assert.ok(!looks.some((look) => look.id === "favorite"));
  const incomplete = looks.filter((look) => look.deletedItems.length);
  assert.deepEqual(incomplete.map((look) => look.id), ["unrated"]);
  assert.deepEqual(incomplete[0].deletedItems, [{ id: "bottom-0" }]);
});

test("too few usable pieces leaves the gallery in place without any provider calls", async (t) => {
  const f = await fixture(t);
  await atomicJson(f.library, (await readJson(f.library)).filter((piece) => piece.part !== "lowerbody"));
  const original = await f.request(gallery);
  await f.request(shuffle, {}, 202);
  assert.match((await f.finish("failed")).error, /fewer than 6/);
  assert.deepEqual(await f.request(gallery), original);
  assert.equal(f.prompts.length + f.edits.length, 0);
});

for (const change of ["deleted garment", "replaced catalog", "changed cutout"]) {
  test(`Shuffle refuses a stale batch after a ${change}`, async (t) => {
    const f = await fixture(t, {
      beforeEdit: async (number) => {
        if (number !== 5) return;
        if (change === "deleted garment") {
          const pieces = await readJson(f.library);
          await atomicJson(f.library, pieces.filter((piece) => piece.id !== "top-0"));
        } else if (change === "changed cutout") {
          await writeFile(path.join(f.dataDir, "imported", "top-0.png"), await png(220));
        } else {
          await atomicJson(f.outfits, { version: 1, outfits: [] });
        }
      },
    });
    const before = await readJson(f.outfits);
    await f.request(shuffle, {}, 202);
    await f.finish("failed");
    assert.deepEqual(await readJson(f.outfits), change === "replaced catalog" ? { version: 1, outfits: [] } : before);
  });
}

for (const swapped of [false, true]) {
  test(`restart ${swapped ? "after" : "before"} a Shuffle gallery swap reconciles all six photos without rebilling`, async (t) => {
    const f = await fixture(t);
    const before = await readJson(f.outfits);
    await f.request(shuffle, {}, 202);
    await f.finish();
    const after = await readJson(f.outfits);
    if (!swapped) await atomicJson(f.outfits, before);
    // Recreate the last durable checkpoint just before publishing the manifest.
    await f.store.transaction((history) => {
      Object.assign(history.shuffle, { status: "generating", pid: 2147483647, hostname: hostname() });
      for (const id of history.shuffle.staged) {
        const entry = f.store.target(history, "outfit", id, "default", false);
        entry.activeVersionId = entry.sourceSignature = null;
        entry.versions[0].status = "pending";
      }
    });
    await f.reload();
    await f.reload();
    assert.equal((await f.request(shuffle)).status, swapped ? "complete" : "failed");
    assert.deepEqual(await readJson(f.outfits), swapped ? after : before);
    const history = await f.store.read();
    for (const id of history.shuffle.staged) {
      const entry = f.store.target(history, "outfit", id, "default", false);
      assert.equal(entry.versions.length, 1);
      assert.equal(entry.versions[0].status, swapped ? "accepted" : "rejected");
      assert.equal(entry.activeVersionId, swapped ? entry.versions[0].id : null);
    }
    assert.equal(f.edits.length, 6);
    assert.equal(f.prompts.length, 1);
  });
}
