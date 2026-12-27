import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { transformWithEsbuild } from "vite";
import { createHookHarness, findElement as find } from "./helpers/react-harness.mjs";

const file = new URL("../src/OutfitGallery.jsx", import.meta.url);
const { code } = await transformWithEsbuild(`${await readFile(file, "utf8")}\nexport { OutfitViewer };`, file.pathname, {
  loader: "jsx", jsx: "transform", jsxFactory: "React.createElement", format: "cjs",
});
const api = "/api/import/outfits";
const idle = { status: "idle", completed: 0, total: 6 };
const generating = { ...idle, status: "generating", id: "batch" };
const existing = [{ id: "a", name: "Wool", image: "a.png", rating: "up" }, { id: "b", name: "Linen", image: "b.png", rating: null }];
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const shuffle = (tree) => find(tree, (node) => node.props["aria-describedby"] === "outfit-shuffle-note").props;
const archiveDisliked = (tree) => find(tree, (node) => node.props.className === "secondary-button outfit-archive").props;
const shuffleNote = (tree) => find(tree, (node) => node.props.id === "outfit-shuffle-note").props.children.join("");
const tile = (tree, name) => find(tree, (node) => node.props["aria-label"] === "View outfit " + name);
const viewer = (tree) => find(tree, (node) => node.type.name === "OutfitViewer");
const alert = (tree) => find(tree, (node) => node.props.role === "alert");

async function gallery(t, replies) {
  const requests = [];
  const timers = new Set();
  const fetch = async (url, options) => {
    requests.push([url, options.method || "GET", options.body]);
    return replies.shift();
  };
  const h = createHookHarness(code, {
    fetch,
    globals: {
      setTimeout(fn) { timers.add(fn); return fn; },
      clearTimeout(fn) { timers.delete(fn); },
      requestAnimationFrame(fn) { fn(); },
    },
  });
  t.after(() => h.close());
  const render = () => h.render(h.OutfitGallery);
  assert.equal(shuffle(render()).disabled, true);
  await new Promise((resolve) => setImmediate(resolve));
  render();
  function poll() {
    assert.equal(timers.size, 1);
    const [fn] = timers;
    timers.delete(fn);
    return fn();
  }
  function details(collection = { photos: [] }) {
    const pane = createHookHarness(code, {
      fetch,
      globals: { document: { addEventListener() {}, removeEventListener() {}, body: { classList: { add() {}, remove() {} } } } },
      modules: { "./PhotoActions.jsx": { usePhotoCollection: () => collection, PhotoActions: () => null } },
    });
    t.after(() => pane.close());
    return () => pane.render(pane.OutfitViewer, viewer(render()).props);
  }
  return { render, requests, timers, poll, details };
}

const shirt = { id: "shirt", name: "Navy shirt", part: "upperbody", tags: ["cotton"], color: "#123456", image: "/api/import/photo-history/shirt.png" };
const affected = { ...existing[0], deletedItems: [shirt, { id: "legacy-shoes" }] };
const warning = (tree) => find(tree, (node) => node.props.className === "outfit-tile__warning");
const archive = (tree) => find(tree, (node) => node.type === "button" && node.props.className === "secondary-button");
const controls = (tree) => find(tree, (node) => node.type.name === "PhotoActions").props;

test("only affected outfits warn, and closing the details keeps the photo, rating and deleted items", async (t) => {
  const { render, requests, details } = await gallery(t, [response(idle), response([affected, existing[1]])]);
  const liked = tile(render(), "Wool, liked, 2 deleted items");
  assert.equal(warning(liked).props.title, "2 deleted items");
  const other = tile(render(), "Linen");
  assert.equal(warning(other), null);
  liked.props.onClick({ currentTarget: { focus() {} } });
  const pane = details({ photos: [{ image: "a.png", feedback: { rating: "up" } }] });
  find(pane(), (node) => node.props.className === "outfit-viewer__image").props.onLoad();
  const tree = pane();
  assert.ok(find(tree, (node) => node.props.src === shirt.image));
  for (const text of [shirt.name, "Top · cotton", "legacy-shoes"]) assert.ok(find(tree, (node) => node.props.children === text));
  assert.equal(controls(tree).disabled, false);
  assert.match(controls(tree).regenerateDisabledReason, /every item/);
  find(tree, (node) => node.props["aria-label"] === "Close outfit viewer").props.onClick();
  assert.equal(viewer(render()), null);
  assert.ok(tile(render(), "Wool, liked, 2 deleted items"));
  other.props.onClick({ currentTarget: {} });
  const otherPane = details();
  const unaffected = otherPane();
  assert.equal(archive(unaffected), null);
  assert.equal(controls(unaffected).regenerateDisabledReason, "");
  assert.ok(requests.every(([, method]) => method === "GET"));
});

test("archive submits once, retains details on failure and replaces the gallery after retry", async (t) => {
  const pending = Promise.withResolvers();
  const looks = [{ ...existing[1], deletedItems: [shirt] }, existing[0]];
  const { render, requests, details } = await gallery(t, [
    response(idle), response(looks), pending.promise, response([existing[0]]),
  ]);
  tile(render(), "Linen, 1 deleted item").props.onClick({ currentTarget: {} });
  const collection = { photos: [], pending: true };
  const pane = details(collection);
  assert.equal(archive(pane()).props.disabled, true);
  collection.pending = false;
  const submit = archive(pane()).props.onClick;
  const first = submit();
  await submit();
  assert.deepEqual(requests.slice(2), [[api + "/b/archive", "POST", "{}"]]);
  assert.equal(archive(pane()).props.disabled, true);
  pending.resolve(response({ error: "Wait for Shuffle." }, 409));
  await first;
  assert.equal(alert(pane()).props.children, "Wait for Shuffle.");
  assert.equal(archive(pane()).props.disabled, false);
  await archive(pane()).props.onClick();
  assert.equal(viewer(render()), null);
  assert.equal(tile(render(), "Linen, 1 deleted item"), null);
  assert.ok(tile(render(), "Wool, liked"));
  assert.equal(shuffle(render()).disabled, false);
});

test("Shuffle blocks archiving affected outfits", async (t) => {
  const { render, details } = await gallery(t, [response(generating), response([affected])]);
  tile(render(), "Wool, liked, 2 deleted items").props.onClick({ currentTarget: {} });
  const pane = details();
  assert.equal(archive(pane()).props.disabled, true);
});

test("a lost archive response refreshes the gallery without submitting twice", async (t) => {
  const { render, requests, details } = await gallery(t, [
    response(idle), response([affected]), { ok: true, status: 200, json: async () => { throw new Error("Lost response"); } }, response([]),
  ]);
  tile(render(), "Wool, liked, 2 deleted items").props.onClick({ currentTarget: {} });
  const pane = details();
  await archive(pane()).props.onClick();
  assert.equal(viewer(render()), null);
  assert.equal(tile(render(), "Wool, liked, 2 deleted items"), null);
  assert.deepEqual(requests.slice(2), [[api + "/a/archive", "POST", "{}"], [api, "GET", undefined]]);
});

test("Shuffle submits once, keeps the existing looks visible and reloads only after the batch finishes", async (t) => {
  const pending = Promise.withResolvers();
  const fresh = Array.from({ length: 6 }, (_, i) => ({ id: "new-" + i, name: "Look " + i, image: i + ".png" }));
  const { render, requests, timers, poll } = await gallery(t, [
    response(idle), response(existing), pending.promise,
    response({ ...generating, completed: 3 }),
    response({ ...generating, status: "complete", completed: 6 }), response([...fresh, existing[0]]),
  ]);
  assert.ok(tile(render(), "Wool, liked"));
  const { onClick, disabled } = shuffle(render());
  assert.equal(disabled, false);
  const first = onClick();
  await onClick();
  assert.equal(shuffle(render()).disabled, true);
  assert.doesNotMatch(shuffleNote(render()), /safe to close/);
  assert.deepEqual(requests.slice(2), [[api + "/shuffle", "POST", "{}"]]);
  pending.resolve(response(generating, 202));
  await first;
  assert.match(shuffleNote(render()), /0 of 6 ready.*safe to close this tab.*few minutes/);
  tile(render(), "Linen").props.onClick({ currentTarget: {} });
  assert.equal(viewer(render()).props.shuffling, true);
  await poll();
  const halfway = render();
  assert.match(shuffleNote(halfway), /3 of 6 ready.*safe to close this tab/);
  assert.equal(requests.filter(([url]) => url === api).length, 1);
  await poll();
  const complete = render();
  assert.equal(timers.size, 0);
  assert.equal(shuffle(complete).disabled, false);
  assert.doesNotMatch(shuffleNote(complete), /safe to close/);
  assert.equal(viewer(complete), null);
  assert.equal(tile(complete, "Linen"), null);
  assert.ok(tile(complete, "Wool, liked"));
  for (const look of fresh) assert.ok(tile(complete, look.name));
});

test("opening Outfits resumes progress, retries a connection error and keeps the grid on failure", async (t) => {
  const { render, requests, timers, poll } = await gallery(t, [
    response(generating), response(existing), response({}, 503),
    response({ ...generating, status: "failed", error: "Photo generation failed." }),
  ]);
  assert.equal(shuffle(render()).disabled, true);
  assert.match(shuffleNote(render()), /safe to close this tab/);
  await poll();
  assert.ok(alert(render()));
  assert.equal(shuffle(render()).disabled, true);
  await poll();
  const failed = render();
  assert.equal(timers.size, 0);
  assert.match(find(alert(failed), (node) => node.type === "p").props.children, /Photo generation failed/);
  assert.ok(tile(failed, "Linen"));
  assert.equal(shuffle(failed).disabled, false);
  assert.doesNotMatch(shuffleNote(failed), /safe to close/);
  assert.ok(requests.every(([, method]) => method === "GET"));
});

test("liked markers track saved feedback and a conflicting POST joins the other tab's batch", async (t) => {
  const { render, timers } = await gallery(t, [
    response(idle), response(existing), response({ error: "Already shuffling." }, 409), response(generating),
  ]);
  tile(render(), "Linen").props.onClick({ currentTarget: { focus() {} } });
  const { onPhotoChange, onClose } = viewer(render()).props;
  onPhotoChange("b", "b.png", "up");
  assert.ok(tile(render(), "Linen, liked"));
  onPhotoChange("b", "b.png", null);
  assert.ok(tile(render(), "Linen"));
  onClose();
  await shuffle(render()).onClick();
  const current = render();
  assert.equal(shuffle(current).disabled, true);
  assert.equal(alert(current), null);
  assert.equal(timers.size, 1);
});

test("an empty collection can start Shuffle and gets an actionable setup error", async (t) => {
  const { render } = await gallery(t, [
    response(idle), response([]), response({ error: "Add a model reference." }, 503),
  ]);
  assert.equal(shuffle(render()).disabled, false);
  await shuffle(render()).onClick();
  const failed = render();
  assert.equal(find(alert(failed), (node) => node.type === "p").props.children, "Add a model reference.");
  assert.equal(shuffle(failed).disabled, false);
});

test("Archive disliked follows saved votes and submits once without shuffling or removing unrated looks", async (t) => {
  const pending = Promise.withResolvers();
  const looks = [...existing, { id: "c", name: "Silk", image: "c.png", rating: null }];
  const { render, requests } = await gallery(t, [response(idle), response(looks), pending.promise]);
  assert.equal(archiveDisliked(render()).disabled, true);
  tile(render(), "Silk").props.onClick({ currentTarget: { focus() {} } });
  const { onPhotoChange, onClose } = viewer(render()).props;
  onPhotoChange("c", "c.png", "down");
  onClose();
  assert.ok(tile(render(), "Silk, disliked"));
  const action = archiveDisliked(render());
  assert.equal(action.disabled, false);
  assert.match(action.children.join(""), /Archive disliked \(1\)/);
  const save = action.onClick();
  await action.onClick();
  await shuffle(render()).onClick();
  assert.equal(shuffle(render()).disabled, true);
  assert.equal(archiveDisliked(render()).disabled, true);
  pending.resolve(response(existing));
  await save;
  assert.deepEqual(requests.slice(2), [[api + "/archive-disliked", "POST", "{}"]]);
  assert.equal(tile(render(), "Silk, disliked"), null);
  assert.ok(tile(render(), "Wool, liked"));
  assert.ok(tile(render(), "Linen"));
  assert.match(shuffleNote(render()), /Archived 1 disliked outfit\./);
  assert.equal(archiveDisliked(render()).disabled, true);
  assert.equal(shuffle(render()).disabled, false);
});

test("bulk archive is disabled during Shuffle, reports failures and recovers a lost response", async (t) => {
  const looks = [...existing, { id: "c", name: "Silk", rating: "down" }];
  const { render, requests, poll } = await gallery(t, [
    response(generating), response(looks), response({ ...generating, status: "complete" }), response(looks),
    response({ error: "Archive unavailable" }, 503), response(null), response(existing),
  ]);
  assert.equal(archiveDisliked(render()).disabled, true);
  await poll();
  await archiveDisliked(render()).onClick();
  assert.ok(tile(render(), "Silk, disliked"));
  assert.equal(find(alert(render()), (node) => node.type === "p").props.children, "Archive unavailable");
  await archiveDisliked(render()).onClick();
  assert.equal(alert(render()), null);
  assert.equal(tile(render(), "Silk, disliked"), null);
  assert.equal(requests.filter(([, method]) => method === "POST").length, 2);
  assert.deepEqual(requests.at(-1), [api, "GET", undefined]);
});
