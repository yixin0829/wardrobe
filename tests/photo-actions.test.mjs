import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createHookHarness, findElement as find } from "./helpers/react-harness.mjs";
import React from "react";
import { transformWithEsbuild } from "vite";

const file = new URL("../src/PhotoActions.jsx", import.meta.url);
const { code } = await transformWithEsbuild(await readFile(file, "utf8"), file.pathname, {
  loader: "jsx", jsx: "transform", jsxFactory: "React.createElement", format: "cjs",
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const response = (photos, error) => ({ ok: !error, json: async () => error ? { error } : { photos } });
const settle = () => new Promise((resolve) => setImmediate(resolve));
const photo = (rating = "up", versionId = "v1") => ({ versionId, mode: "default", feedback: rating ? { rating, comment: "Existing note" } : null });

function harness(fetch) { return createHookHarness(code, { fetch }); }
const thumb = (tree, rating) => find(tree, (node) => node.type === "button" && node.props["aria-label"] === (rating === "up" ? "Like this photo" : "Dislike this photo"));
const dialog = (tree) => find(tree, (node) => typeof node.type === "function" && node.type.name === "PhotoDialog");

for (const rating of ["up", "down"]) {
  test(`${rating}: clicking the selected thumb clears without a dialog and suppresses rapid duplicates`, async () => {
    const h = harness();
    const pending = deferred();
    const calls = [];
    const collection = { loading: false, pending: false, act: async (action, body) => { calls.push({ action, body }); return pending.promise; } };
    let props = { collection, photo: photo(rating) };
    const tree = h.render(h.PhotoActions, props);
    const first = thumb(tree, rating).props.onClick();
    await thumb(tree, rating).props.onClick();
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { action: "feedback", body: { versionId: "v1", rating: null, comment: "" } });
    assert.equal(dialog(h.render(h.PhotoActions, props)), null);
    pending.resolve(true);
    await first;
    props = { ...props, photo: photo(null) };
    const neutral = h.render(h.PhotoActions, props);
    assert.equal(thumb(neutral, rating).props["aria-pressed"], false);
    assert.ok(find(neutral, (node) => node.props.role === "status" && node.props.children === "Feedback removed for this photo."));
    h.close();
  });
}

test("initial ratings and switching direction preserve the comment dialog flow", async () => {
  for (const [saved, clicked] of [[null, "up"], [null, "down"], ["up", "down"], ["down", "up"]]) {
    const h = harness();
    const calls = [];
    const props = { photo: photo(saved), collection: { loading: false, pending: false, act: async (action, body) => { calls.push({ action, body }); return true; } } };
    await thumb(h.render(h.PhotoActions, props), clicked).props.onClick();
    const tree = h.render(h.PhotoActions, props);
    assert.ok(dialog(tree));
    assert.equal(calls.length, 0);
    await find(tree, (node) => node.type === "form").props.onSubmit({ preventDefault() {} });
    assert.equal(calls[0].body.rating, clicked);
    assert.equal(calls[0].body.comment, saved ? "Existing note" : "");
    h.close();
  }
});

test("failed clearing leaves the rating selected and reports the collection error", async () => {
  const h = harness();
  const props = { photo: photo("up"), collection: { loading: false, pending: false, act: async () => false, error: "Save failed" } };
  await thumb(h.render(h.PhotoActions, props), "up").props.onClick();
  const tree = h.render(h.PhotoActions, props);
  assert.equal(thumb(tree, "up").props["aria-pressed"], true);
  assert.equal(dialog(tree), null);
  assert.ok(find(tree, (node) => node.props.role === "alert"));
  assert.equal(find(tree, (node) => node.props.children === "Feedback removed for this photo."), null);
  h.close();
});

test("busy or unavailable controls cannot clear or open a dialog", async () => {
  for (const options of [{ pending: true }, { loading: true }]) {
    const h = harness();
    const props = { photo: photo("up"), collection: { loading: false, pending: false, act: () => assert.fail("No mutation allowed"), ...options } };
    await thumb(h.render(h.PhotoActions, props), "up").props.onClick();
    assert.equal(dialog(h.render(h.PhotoActions, props)), null);
    h.close();
  }
});

test("a missing garment blocks regeneration while keeping photo feedback available", async (t) => {
  const h = harness();
  t.after(() => h.close());
  const props = { photo: photo(null), collection: { loading: false, pending: false }, regenerateDisabledReason: "A piece is missing." };
  const tree = h.render(h.PhotoActions, props);
  const regenerate = find(tree, (node) => node.props["aria-label"] === "Regenerate photo");
  assert.equal(regenerate.props.disabled, true);
  assert.equal(regenerate.props.title, props.regenerateDisabledReason);
  for (const rating of ["up", "down"]) assert.equal(thumb(tree, rating).props.disabled, false);
  await thumb(tree, "up").props.onClick();
  assert.ok(dialog(h.render(h.PhotoActions, props)));
});

test("collection rejects duplicate mutations and ignores stale refresh responses", async () => {
  const stale = deferred();
  const mutation = deferred();
  let gets = 0;
  let posts = 0;
  const h = harness((_url, options) => {
    if (options.method === "POST") { posts += 1; return mutation.promise; }
    gets += 1;
    return gets === 1 ? Promise.resolve(response([photo("up")])) : stale.promise;
  });
  h.render(h.usePhotoCollection, "item", "a");
  await settle();
  let state = h.render(h.usePhotoCollection, "item", "a");
  const refresh = state.refresh();
  const clearing = state.act("feedback", { rating: null });
  assert.equal(await state.act("feedback", { rating: null }), false);
  assert.equal(posts, 1);
  mutation.resolve(response([photo(null)]));
  assert.equal(await clearing, true);
  stale.resolve(response([photo("up")]));
  await refresh;
  state = h.render(h.usePhotoCollection, "item", "a");
  assert.equal(state.photos[0].feedback, null);
  assert.equal(state.pending, false);
  h.close();
});

test("mutation failures retain persisted feedback and release the pending guard", async () => {
  const h = harness((_url, options) => Promise.resolve(options.method === "POST" ? response([], "Save failed") : response([photo("down")])));
  h.render(h.usePhotoCollection, "item", "a");
  await settle();
  let state = h.render(h.usePhotoCollection, "item", "a");
  assert.equal(await state.act("feedback", { rating: null }), false);
  state = h.render(h.usePhotoCollection, "item", "a");
  assert.equal(state.photos[0].feedback.rating, "down");
  assert.equal(state.error, "Save failed");
  assert.equal(state.pending, false);
  h.close();
});

test("responses from the previous target cannot overwrite or unlock a newer mutation", async () => {
  const old = deferred();
  const current = deferred();
  const h = harness((url, options) => options.method === "POST" ? (url.includes("/a/") ? old.promise : current.promise) : Promise.resolve(response([photo("up", url.endsWith("/a") ? "a1" : "b1")])));
  h.render(h.usePhotoCollection, "item", "a");
  await settle();
  const oldAction = h.render(h.usePhotoCollection, "item", "a").act("feedback", { rating: null });
  h.render(h.usePhotoCollection, "item", "b");
  await settle();
  const currentAction = h.render(h.usePhotoCollection, "item", "b").act("feedback", { rating: null });
  old.resolve(response([photo(null, "a1")]));
  assert.equal(await oldAction, false);
  let state = h.render(h.usePhotoCollection, "item", "b");
  assert.equal(state.photos[0].versionId, "b1");
  assert.equal(state.pending, true);
  assert.equal(await state.act("feedback", { rating: "down" }), false);
  current.resolve(response([photo(null, "b1")]));
  assert.equal(await currentAction, true);
  state = h.render(h.usePhotoCollection, "item", "b");
  assert.equal(state.photos[0].feedback, null);
  assert.equal(state.pending, false);
  h.close();
});

function timers() {
  const active = new Map();
  return {
    globals: {
      setTimeout(callback, delay) { active.set(callback, delay); return callback; },
      clearTimeout(callback) { active.delete(callback); },
    },
    run(delay) {
      assert.equal(active.size, 1);
      const [[callback, expected]] = active;
      assert.equal(expected, delay);
      active.delete(callback);
      return callback();
    },
    get count() { return active.size; },
  };
}

test("slow photo polling waits for completion and stops when generation finishes", async (t) => {
  const clock = timers();
  const slow = deferred();
  const generating = { ...photo(), generating: true };
  const calls = [];
  const h = createHookHarness(code, {
    globals: clock.globals,
    fetch: async (_url, options) => {
      calls.push(options.signal);
      if (calls.length === 2) return slow.promise;
      return response([calls.length === 1 ? generating : photo(null, "v2")]);
    },
  });
  t.after(() => h.close());
  const render = () => h.render(h.usePhotoCollection, "item", "a");
  render();
  await settle();
  const pending = render();
  const first = clock.run(2000);
  assert.equal(clock.count, 0);
  await pending.refresh();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].aborted, false);
  slow.resolve(response([generating]));
  await first;
  render();
  await clock.run(2000);
  assert.equal(render().photos[0].versionId, "v2");
  assert.equal(clock.count, 0);
});

test("Undo stops scheduling ticks exactly at the server deadline", (t) => {
  const clock = timers();
  let now = 10000;
  const h = createHookHarness(code, { globals: { ...clock.globals, Date: { now: () => now, parse: Date.parse } } });
  t.after(() => h.close());
  const props = { collection: {}, photo: { ...photo(), undo: { expiresAt: new Date(now + 650).toISOString(), previousVersionId: "v0" } } };
  const undo = () => find(h.render(h.PhotoActions, props), (node) => node.props["aria-label"] === "Undo photo regeneration");
  assert.ok(undo());
  now += 500;
  clock.run(500);
  assert.ok(undo());
  now += 150;
  clock.run(150);
  assert.equal(undo(), null);
  assert.equal(clock.count, 0);
});
