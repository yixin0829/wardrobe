import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { transformWithEsbuild } from "vite";
import * as model from "../src/wardrobe-model.js";
import { createHookHarness, findElement as find } from "./helpers/react-harness.mjs";

const file = new URL("../src/App.jsx", import.meta.url);
const { code } = await transformWithEsbuild(`${await readFile(file, "utf8")}\nexport { ItemViewer };`, file.pathname, {
  loader: "jsx", jsx: "transform", jsxFactory: "React.createElement", format: "cjs",
});
const piece = { id: "import-shirt", name: "Shirt", part: "upperbody", color: "#123456", tags: [], modeledImage: "first.png" };
const editor = (tree) => find(tree, (node) => node.type.name === "ItemEditor").props;
const button = (tree, className) => find(tree, (node) => node.type === "button" && node.props.className === className).props;

function viewer(t, actions = {}) {
  const h = createHookHarness(code, {
    globals: {
      document: { addEventListener() {}, removeEventListener() {}, body: { classList: { add() {}, remove() {} } } },
      clearTimeout,
    },
    modules: {
      "./wardrobe-model.js": model,
      "./PhotoActions.jsx": { usePhotoCollection: () => ({ photos: [] }), PhotoActions: () => null },
    },
  });
  t.after(() => h.close());
  return (item = piece) => h.render(h.ItemViewer, { item, onClose: () => {}, ...actions });
}

test("typing and receiving a new photo preserve editor focus, draft and color picker", (t) => {
  const render = viewer(t);
  const tree = render();
  let focusCalls = 0;
  button(tree, "viewer-icon-close").ref.current = { focus: () => { focusCalls++; } };
  editor(tree).setDraft((draft) => ({ ...draft, name: "Unsaved" }));
  editor(render()).setSampling("secondary");
  const changed = { ...piece, modeledImage: "second.png" };
  render(changed);
  const updated = render(changed);
  assert.equal(editor(updated).draft.name, "Unsaved");
  assert.equal(editor(updated).sampling, "secondary");
  assert.equal(focusCalls, 0);
});

test("a save failure preserves edits and a successful save adopts normalized metadata", async (t) => {
  let attempt = 0;
  const render = viewer(t, { onSave: async () => { if (++attempt === 1) throw new Error("Save failed"); } });
  editor(render()).setDraft({ ...piece, name: "  New name  " });
  await button(render(), "primary-button").onClick();
  assert.equal(editor(render()).draft.name, "  New name  ");
  await button(render(), "primary-button").onClick();
  const updated = render({ ...piece, name: "New name" });
  assert.equal(editor(updated).draft.name, "New name");
  assert.equal(find(updated, (node) => node.props.role === "alert"), null);
});

test("a pending delete blocks duplicate operations and a failure stays in the editor", async (t) => {
  let calls = 0;
  const deletion = Promise.withResolvers();
  const render = viewer(t, { onDelete: () => { calls++; return deletion.promise; } });
  const remove = button(render(), "delete-button").onClick;
  const pending = remove();
  await remove();
  assert.equal(calls, 1);
  assert.equal(button(render(), "primary-button").disabled, true);
  deletion.reject(new Error("Deletion failed"));
  await pending;
  const tree = render();
  assert.equal(button(tree, "delete-button").disabled, false);
  assert.equal(find(tree, (node) => node.props.role === "alert").props.children, "Deletion failed");
});

test("a reused server ID remains visible and each wardrobe deletion notifies the import tray", async (t) => {
  const storage = new Map([["open-wardrobe-deleted-v1", '["import-shirt","local"]']]);
  const h = createHookHarness(code, {
    globals: { localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) } },
    fetch: async (url, options) => {
      if (options.method === "DELETE") {
        assert.equal(url, "/api/import/wardrobe/import-shirt");
        return { ok: true };
      }
      return { ok: true, json: async () => [piece, { ...piece, id: "local" }] };
    },
  });
  t.after(() => h.close());
  const render = () => h.render(h.App);
  const tray = (tree) => find(tree, (node) => node.props.onGarmentApproved).props;
  render();
  await new Promise((resolve) => setImmediate(resolve));
  storage.set("open-wardrobe-deleted-v1", '["local"]');
  for (const expectedId of ["shirt", "other", "other"]) {
    const tree = render();
    assert.equal(find(tree, (node) => node.props.className === "piece-count").props.children[0], 1);
    const tile = find(tree, (node) => node.props.item?.id === piece.id && node.props.onOpen);
    tile.props.onOpen(piece.id);
    const selected = find(render(), (node) => node.type === h.ItemViewer);
    assert.ok(selected.key.endsWith(piece.id));
    await selected.props.onDelete(piece.id);
    assert.equal(tray(render()).removedJobId, expectedId);
    assert.equal(tray(render()).removedJobId, null);
    assert.equal(storage.get("open-wardrobe-deleted-v1"), '["local"]');
    tray(render()).onGarmentApproved({ ...piece, importJobId: "other" });
  }
});

test("late initial wardrobe responses preserve an import approved during loading", async (t) => {
  const initial = Promise.withResolvers();
  const h = createHookHarness(code, { fetch: () => initial.promise });
  t.after(() => h.close());
  const tray = find(h.render(h.App), (node) => node.props.onGarmentApproved);
  tray.props.onGarmentApproved(piece);
  initial.resolve({ ok: true, json: async () => [{ ...piece, id: "import-jacket" }] });
  await new Promise((resolve) => setImmediate(resolve));
  const tree = h.render(h.App);
  for (const id of [piece.id, "import-jacket"]) assert.ok(find(tree, (node) => node.props.item?.id === id));
});
