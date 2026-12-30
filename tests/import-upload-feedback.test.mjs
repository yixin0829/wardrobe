import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createHookHarness, findElement as find } from "./helpers/react-harness.mjs";
import * as importReview from "../src/import-review.js";
import * as wardrobeModel from "../src/wardrobe-model.js";
import { TOO_LARGE_MESSAGE } from "../src/upload-images.js";
import React from "react";
import { transformWithEsbuild } from "vite";

const file = new URL("../src/import-flow.jsx", import.meta.url);
const { code } = await transformWithEsbuild(`${await readFile(file, "utf8")}\nexport { CleanupEditor };`, file.pathname, {
  loader: "jsx", jsx: "transform", jsxFactory: "React.createElement", format: "cjs",
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const response = (value, error) => ({ ok: !error, json: async () => error ? { error } : value });
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(fetch, globals = {}) {
  return createHookHarness(code, {
    fetch,
    modules: {
      "./import-review.js": importReview, "./wardrobe-model.js": wardrobeModel,
      "./upload-images.js": { TOO_LARGE_MESSAGE, prepareUploadImages: async (files) => files.map(({ name }) => ({ name, imageDataUrl: "data:image/png;base64,AA==" })) },
    },
    globals: { window: { addEventListener() {}, removeEventListener() {} }, setTimeout, clearTimeout, ...globals },
  });
}
const textOf = (node) => React.isValidElement(node) ? React.Children.toArray(node.props.children).map(textOf).join(" ") : String(node ?? "");
const input = (tree) => find(tree, (node) => node.type === "input" && node.props.type === "file");
const tray = (tree) => find(tree, (node) => node.type === "aside");
const fileInput = { files: [{ name: "shirt.png", type: "image/png" }], value: "shirt.png" };
const job = { id: "test", metadata: { name: "Shirt" }, stages: { crop: { status: "review" } } };
async function uploadHarness(post, jobs = [], files = fileInput.files) {
  const h = harness((url, options) => options?.method === "POST" ? post() : Promise.resolve(response(url.endsWith("config") ? { ready: true } : jobs)));
  h.render(h.WardrobeImportFlow, {});
  await settle();
  input(h.render(h.WardrobeImportFlow, {})).props.onChange({ target: { ...fileInput, files } });
  await settle();
  return h;
}

test("upload feedback is visible before detection returns, even with existing review jobs", async () => {
  for (const jobs of [[], [job]]) {
    const pending = deferred();
    const h = await uploadHarness(() => pending.promise, jobs);
    try {
      const tree = h.render(h.WardrobeImportFlow, {});
      assert.match(tray(tree).props.className, /is-expanded/);
      assert.match(textOf(tray(tree)), /Finding clothing/);
      assert.match(textOf(tree), /shirt.png/);
      assert.equal(find(tree, (node) => node.props.className === "import-popover-backdrop").props["data-open"], true);
      pending.resolve(response({ jobs: [job] }));
      await settle();
      assert.match(textOf(tray(h.render(h.WardrobeImportFlow, {}))), /Crop ready for review/);
    } finally { pending.resolve(response({ jobs: [] })); h.close(); }
  }
});

test("failed uploads stay visible and can retry the same file", async () => {
  let calls = 0;
  const h = await uploadHarness(() => Promise.resolve(++calls === 1 ? response(null, "Connection lost") : response({ jobs: [job] })));
  try {
    let tree = h.render(h.WardrobeImportFlow, {});
    assert.match(textOf(tray(tree)), /Upload needs attention/);
    assert.match(textOf(find(tree, (node) => node.props.role === "alert")), /Connection lost/);
    const retry = find(tree, (node) => node.type === "button" && textOf(node).includes("Retry upload"));
    assert.ok(retry);
    await retry.props.onClick();
    await settle();
    tree = h.render(h.WardrobeImportFlow, {});
    assert.equal(calls, 2);
    assert.match(textOf(tray(tree)), /Crop ready for review/);
  } finally { h.close(); }
});

test("a dropped connection and an oversized batch explain what to do", async () => {
  for (const [post, expected] of [
    [() => Promise.reject(new TypeError("Load failed")), /connection to Wardrobe dropped/],
    [() => Promise.resolve({ ...response(null, "Request body too large"), status: 413 }), /Choose fewer photos/],
  ]) {
    const h = await uploadHarness(post);
    try {
      const alert = textOf(find(h.render(h.WardrobeImportFlow, {}), (node) => node.props.role === "alert"));
      assert.match(alert, expected);
      assert.doesNotMatch(alert, /Load failed/);
    } finally { h.close(); }
  }
});

test("batch uploads analyze photos together and retry the whole group after failure", async () => {
  const pending = deferred();
  let calls = 0;
  const files = [fileInput.files[0], { name: "jacket.png", type: "image/png" }];
  const h = await uploadHarness(() => ++calls === 1 ? pending.promise : Promise.resolve(response({ jobs: [job] })), [], files);
  try {
    const tree = h.render(h.WardrobeImportFlow, {});
    assert.match(textOf(tree), /jacket.png/);
    assert.equal(find(tree, (node) => node.props.children === "Waiting to upload"), null);
    assert.match(textOf(tray(tree)), /2 images remaining/);
    pending.resolve(response(null, "First image failed"));
    await settle();
    const finished = h.render(h.WardrobeImportFlow, {});
    assert.equal(calls, 1);
    assert.match(textOf(finished), /First image failed/);
    assert.match(textOf(tray(finished)), /Upload needs attention/);
    const retry = find(finished, (node) => node.type === "button" && textOf(node).includes("Retry upload"));
    await retry.props.onClick();
    await settle();
    assert.equal(calls, 2);
    assert.match(textOf(h.render(h.WardrobeImportFlow, {})), /Crop ready for review/);
  } finally { pending.resolve(response({ jobs: [] })); h.close(); }
});

test("no-clothing result is shown even when other pieces are already in review", async () => {
  const h = await uploadHarness(() => Promise.resolve(response({ jobs: [], noClothingDetected: true })), [job]);
  try {
    const tree = h.render(h.WardrobeImportFlow, {});
    assert.match(textOf(tree), /couldn’t find a distinct wearable item in shirt.png/);
    assert.equal(find(tree, (node) => node.props.className === "import-upload"), null);
  } finally { h.close(); }
});

test("reanalysis is scoped to the selected batch and preserves unrelated pending reviews", async () => {
  const review = (id, batchId, count) => ({ id, batchId, batchJobIds: [id], metadata: { name: id }, sourceImages: Array.from({ length: count }, (_, i) => ({ id: `${id}-${i}` })), stages: { crop: { status: "review" }, garment: { status: "pending" }, modeled: { status: "pending" } } });
  const first = review("first-pair", "batch-a", 6);
  const second = review("second-pair", "batch-b", 7);
  const regrouped = review("updated-pair", "batch-a", 6);
  const h = harness((url, options) => {
    if (options?.method === "POST") {
      assert.equal(url, "/api/import/jobs/regroup");
      assert.deepEqual(JSON.parse(options.body).jobIds, [first.id]);
      return Promise.resolve(response({ jobs: [regrouped], replacedJobIds: [first.id] }));
    }
    return Promise.resolve(response(url.endsWith("config") ? { ready: true } : [first, second]));
  });
  try {
    h.render(h.WardrobeImportFlow, {});
    await settle();
    const tree = h.render(h.WardrobeImportFlow, {});
    const button = find(tree, (node) => node.type === "button" && textOf(node).includes("Review this upload again"));
    assert.ok(button);
    await button.props.onClick();
    await settle();
    const result = textOf(h.render(h.WardrobeImportFlow, {}));
    assert.match(result, /second-pair/);
    assert.match(result, /updated-pair/);
    assert.doesNotMatch(result, /first-pair/);
  } finally { h.close(); }
});

test("review-again is hidden after a sibling progresses or disappears, and for legacy reviews", async () => {
  const review = (id, status = "review") => ({ id, batchId: "outfit", batchJobIds: ["shirt", "pants"], metadata: { name: id }, stages: { crop: { status }, garment: { status: "pending" }, modeled: { status: "pending" } } });
  for (const jobs of [[review("pants"), review("shirt", "approved")], [review("pants")], [{ ...review("pants"), batchId: undefined }]]) {
    const h = harness((url, options) => {
      assert.notEqual(options?.method, "POST", "Ineligible batches must not send a reanalysis request");
      return Promise.resolve(response(url.endsWith("config") ? { ready: true } : jobs));
    });
    try {
      h.render(h.WardrobeImportFlow, {});
      await settle();
      const tree = h.render(h.WardrobeImportFlow, {});
      assert.equal(find(tree, (node) => node.type === "button" && textOf(node).includes("Review this upload again")), null);
    } finally { h.close(); }
  }
});

const review = (id, revision = "r1", stage = "crop") => ({
  id, revision, metadata: { name: id, color: "#112233" },
  stages: {
    crop: { status: stage === "crop" ? "review" : "approved" },
    garment: { status: stage === "crop" ? "pending" : stage === "garment" ? "review" : "approved" },
    modeled: { status: stage === "modeled" ? "review" : "pending" },
  },
});
const processing = () => {
  const job = review("coat", "working", "modeled");
  job.stages.modeled.status = "processing";
  return job;
};
const editor = (tree) => find(tree, (node) => node.props.onAction)?.props;
const remove = (tree, name) => find(tree, (node) => node.props["aria-label"] === `Delete ${name} from import queue`)?.props;
const failure = (status) => ({ ...response(null, `Error ${status}`), status });

function clock() {
  const timers = new Set();
  return {
    timers,
    globals: {
      setTimeout(fn, delay) { const timer = { fn, delay }; timers.add(timer); return timer; },
      clearTimeout(timer) { timers.delete(timer); },
    },
    tick(delay) {
      assert.equal(timers.size, 1);
      const [timer] = timers;
      assert.equal(timer.delay, delay);
      timers.delete(timer);
      return timer.fn();
    },
  };
}

async function mountQueue(t, jobs, request, props = {}) {
  const time = clock();
  const h = harness(async (url, options) => {
    if (url.endsWith("/config")) return response({ ready: true });
    if (url.endsWith("/jobs") && !options.method) return response(await jobs);
    return request(url, options);
  }, time.globals);
  t.after(() => h.close());
  const render = (extra) => h.render(h.WardrobeImportFlow, { ...props, ...extra });
  render();
  await settle();
  render();
  return { render, ...time };
}

test("overlapping deletes cannot resurrect jobs, drop a new entry or unlock a pending request", async (t) => {
  const requests = new Map();
  const { render } = await mountQueue(t, [review("first"), review("second")], (url, options) => {
    const wait = deferred();
    requests.set(url.split("/").at(-1), { ...wait, options });
    return wait.promise;
  });
  const firstButton = remove(render(), "first");
  const first = firstButton.onClick();
  const duplicate = firstButton.onClick();
  const second = remove(render(), "second").onClick();
  assert.equal(requests.size, 2);
  for (const { options } of requests.values()) {
    assert.equal(options.method, "DELETE");
    assert.deepEqual(JSON.parse(options.body), { expectedRevision: "r1" });
  }
  render({ requestedJob: review("new") });
  requests.get("first").resolve(response({ deleted: true }));
  await Promise.all([first, duplicate]);
  assert.equal(remove(render(), "second").disabled, true);
  requests.get("second").resolve(response({ deleted: true }));
  await second;
  const tree = render();
  assert.ok(remove(tree, "new"));
  assert.equal(remove(tree, "first"), undefined);
  assert.equal(remove(tree, "second"), undefined);
});

test("a wardrobe deletion wins over a late initial job list", async (t) => {
  const initial = deferred();
  const { render, timers } = await mountQueue(t, initial.promise);
  render({ removedJobId: "coat" });
  initial.resolve([processing(), review("other")]);
  await settle();
  const tree = render();
  assert.equal(remove(tree, "coat"), undefined);
  assert.ok(remove(tree, "other"));
  assert.equal(timers.size, 0);
});

test("polls wait for settlement, back off on failure and stop after a 404", async (t) => {
  const slow = deferred();
  const responses = [slow.promise, response(processing()), failure(404)];
  const { render, tick, timers } = await mountQueue(t, [processing()], () => responses.shift());
  const pendingRead = tick(900);
  render();
  assert.equal(timers.size, 0, "No overlapping requests");
  slow.resolve(failure(503));
  await pendingRead;
  assert.match(textOf(render()), /Error 503/);
  await tick(1800);
  assert.doesNotMatch(textOf(render()), /Error 503/);
  await tick(900);
  assert.equal(remove(render(), "coat"), undefined);
  assert.equal(timers.size, 0);
});

test("a late poll cannot overwrite a new review with the same job ID", async (t) => {
  const slow = deferred();
  let signal;
  const { render, tick, timers } = await mountQueue(t, [processing()], (_, options) => { signal = options.signal; return slow.promise; });
  const poll = tick(900);
  render({ requestedJob: review("coat", "replacement", "modeled") });
  assert.equal(signal.aborted, true);
  slow.resolve(response(processing()));
  await poll;
  assert.equal(editor(render()).job.revision, "replacement");
  assert.equal(timers.size, 0);
});

test("conflicting garment approval refreshes once, preserves edits and needs a new approval", async (t) => {
  const requests = [];
  const approved = [];
  const refreshed = review("coat", "r2", "garment");
  refreshed.metadata.color = "#ccddee";
  const saved = { id: "import-coat", name: "Edited" };
  const responses = [failure(409), response(refreshed), response({ ...processing(), storedItem: saved })];
  const { render } = await mountQueue(t, [review("coat", "r1", "garment")], (url, options) => {
    requests.push({ url, method: options.method || "GET", body: options.body && JSON.parse(options.body) });
    return responses.shift();
  }, { onGarmentApproved: (item) => approved.push(item) });
  const initial = editor(render());
  initial.setDraft({ ...initial.draft, name: "Edited", tags: "wool, warm" });
  await editor(render()).onAction("approve");
  const current = editor(render());
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "/api/import/jobs/coat/stages/garment/approve");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].body.expectedRevision, "r1");
  assert.deepEqual(requests[0].body.metadata.tags, ["wool", "warm"]);
  assert.equal(requests[1].method, "GET");
  assert.equal(current.job.revision, "r2");
  assert.equal(current.draft.name, "Edited");
  assert.equal(current.draft.color, "#ccddee");
  assert.deepEqual(approved, []);
  await current.onAction("approve");
  assert.equal(requests[2].body.expectedRevision, "r2");
  assert.equal(requests[2].body.metadata.name, "Edited");
  assert.deepEqual(approved, [saved]);
});

test("all review commands reference the displayed revision, including a single modeled look", async (t) => {
  for (const [stage, action, payload] of [
    ["crop", "approve", {}], ["garment", "reject", {}], ["modeled", "regenerate", { prompt: "daylight" }],
    ["modeled", "approve", { reviewedImageIds: ["one"] }],
  ]) {
    const calls = [];
    const { render } = await mountQueue(t, [review("coat", "seen", stage)], (url, options) => {
      calls.push([url, JSON.parse(options.body)]);
      return failure(503);
    });
    await editor(render()).onAction(action, "daylight", ["one"]);
    assert.deepEqual(calls, [[`/api/import/jobs/coat/stages/${stage}/${action}`, { expectedRevision: "seen", ...payload }]]);
  }
});

test("accepting a cleanup cancels its delayed preview and submits the displayed tolerance and revision", async (t) => {
  const job = review("coat", "failed", "garment");
  job.stages.garment = { status: "failed", failedAssetUrl: "/image.png", cleanupTolerance: 46 };
  const calls = [];
  const { render } = await mountQueue(t, [job], (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    return response(review("coat", "review", "garment"));
  });
  const time = clock();
  const child = harness(undefined, time.globals);
  t.after(() => child.close());
  const cleanup = () => child.render(child.CleanupEditor, find(render(), (node) => node.props.onPreview).props);
  find(cleanup(), (node) => node.props.type === "range").props.onChange({ target: { value: "68" } });
  assert.equal(time.timers.size, 1);
  await find(cleanup(), (node) => node.type === "button" && textOf(node).includes("Use this cleanup")).props.onClick();
  assert.equal(time.timers.size, 0);
  assert.deepEqual(calls, [["/api/import/jobs/coat/stages/garment/cleanup-accept", { expectedRevision: "failed", tolerance: 68 }]]);
  assert.equal(editor(render()).stage, "garment");
});
