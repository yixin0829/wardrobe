import assert from "node:assert/strict";
import { test } from "node:test";
import { planOutfits, SHUFFLE_COUNT } from "../scripts/outfit-planner.mjs";

const tops = Array.from({ length: 6 }, (_, i) => ({ id: `shirt-${i}`, part: "upperbody", canLayer: i < 2 }));
const basics = [...tops, { id: "jeans", part: "lowerbody" }];
const library = [
  ...basics,
  { id: "boots", part: "shoes", canLayer: true },
  { id: "cap", part: "accessories_up" },
  { id: "coat", part: "wholebody_up", canLayer: true, image: "private.png" },
  { id: "jacket", part: "wholebody_up", canLayer: false },
];
const settings = { key: "test-key", baseUrl: "https://fixture.invalid/v1", model: "test-model", library };
const look = (top, overrides) => ({
  top, bottom: "jeans", shoes: "boots", outer: null, accessory: null,
  name: `Look with ${top}`, occasion: ["weekend"], reason: "A relaxed silhouette.", setting: "a park", ...overrides,
});

function mockPlanner(t, ...rounds) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    const text = JSON.stringify({ outfits: rounds[requests.length] });
    requests.push({ url, body, data: JSON.parse(body.input[0].content[0].text) });
    return Response.json({ output: [{ content: [{ type: "output_text", text }] }] });
  });
  return requests;
}

test("planning separates feedback from instructions and maps only selected wardrobe pieces to wearing modes", async (t) => {
  const feedback = [
    { name: "Favorite", garmentIds: ["shirt-1", "jeans", "coat"], rating: "up", comment: "Like the structure" },
    { name: "Pass", garmentIds: ["shirt-2", "jeans", "cap"], rating: "down", comment: "Skip caps", image: "private.png" },
  ];
  const ideas = tops.map(({ id }) => look(id));
  ideas[0] = look("shirt-0", { outer: "coat", accessory: "cap" });
  const requests = mockPlanner(t, ideas);
  const outfits = await planOutfits({ ...settings, feedback });
  assert.equal(requests.length, 1);
  const [{ url, body, data }] = requests;
  assert.equal(url, settings.baseUrl + "/responses");
  assert.equal(body.model, settings.model);
  assert.doesNotMatch(body.instructions, /Skip caps/);
  assert.doesNotMatch(JSON.stringify(data), /private.png|test-key/);
  assert.deepEqual(data.feedback.map((item) => item.comment), ["Like the structure", "Skip caps"]);
  const schema = body.text.format.schema.properties.outfits;
  assert.deepEqual(schema.items.properties.outer.enum, [null, "shirt-0", "shirt-1", "coat"]);
  assert.equal(outfits.length, SHUFFLE_COUNT);
  assert.deepEqual(outfits[0].garmentIds, ["shirt-0", "jeans", "coat", "boots", "cap"]);
  assert.deepEqual(outfits[0].garmentModes, [
    { garmentId: "shirt-0", role: "top", mode: "default" },
    { garmentId: "jeans", role: "bottom", mode: "default" },
    { garmentId: "coat", role: "outer", mode: "layer" },
    { garmentId: "boots", role: "shoes", mode: "default" },
    { garmentId: "cap", role: "accessory", mode: "default" },
  ]);
});

test("a retry replaces only collisions, including old unordered combinations and top/outer swaps", async (t) => {
  const previous = Array.from({ length: 120 }, (_, i) => ({ garmentIds: [`old-${i}`, "jeans"] }));
  previous.push({ garmentIds: ["boots", "jeans", "shirt-2"] });
  const requests = mockPlanner(t, [
    look("shirt-0", { outer: "shirt-1" }),
    look("shirt-1", { outer: "shirt-0" }),
    look("shirt-2", { name: "Renamed old look" }),
    look("shirt-3"), look("shirt-4"), look("shirt-5"),
  ], [look("shirt-0"), look("shirt-1")]);
  const outfits = await planOutfits({ ...settings, previous });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.text.format.schema.properties.outfits.maxItems, 2);
  assert.ok(requests[1].data.excluded.some((ids) => ids.includes("shirt-2")));
  assert.deepEqual(outfits.map((item) => item.garmentIds[0]), ["shirt-0", "shirt-3", "shirt-4", "shirt-5", "shirt-0", "shirt-1"]);
});

test("invalid selections and repeated items cannot sneak through either planning attempt", async (t) => {
  const invalid = [
    look("invented"), look("coat"), look("shirt-0", { outer: "shirt-0" }),
    look("shirt-1", { outer: "jacket" }), look("shirt-2", { shoes: null }), look("shirt-3", { accessory: "boots" }),
  ];
  const requests = mockPlanner(t, invalid, [look("shirt-1"), look("shirt-1"), look("shirt-2"), look("shirt-3"), look("shirt-4"), look("shirt-5")]);
  await assert.rejects(planOutfits(settings), { status: 502 });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.text.format.schema.properties.outfits.maxItems, 6);
});

test("a small wardrobe can provide six distinct looks without filling absent roles", async (t) => {
  const library = basics.map(({ id, part }) => ({ id, part }));
  const requests = mockPlanner(t, tops.map(({ id }) => look(id, { shoes: null })));
  const outfits = await planOutfits({ ...settings, library });
  assert.ok(outfits.every((outfit) => outfit.garmentIds.length === 2));
  await assert.rejects(planOutfits({ ...settings, library, previous: [outfits[0]] }), { status: 409 });
  await assert.rejects(planOutfits({ ...settings, library: tops }), { status: 409 });
  assert.equal(requests.length, 1, "insufficient unseen looks should fail before the provider call");
});

test("a provider failure is neither retried nor forwarded verbatim", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: settings.key } }, { status: 429 }));
  await assert.rejects(planOutfits(settings), (error) => error.status === 502 && error.message.includes("429") && !error.message.includes(settings.key));
  assert.equal(fetch.mock.callCount(), 1);
});

test("a different accessory or shoe alone is insufficient when six fresh clothing combinations exist", async (t) => {
  const previous = [{ garmentIds: ["shirt-0", "jeans", "boots", "cap"] }];
  const replacements = [look("shirt-0", { outer: "coat" }), look("shirt-5")];
  const requests = mockPlanner(t, [
    look("shirt-0"), look("shirt-1"), look("shirt-1", { shoes: "sneakers" }),
    look("shirt-2"), look("shirt-3"), look("shirt-4"),
  ], replacements);
  const fresh = await planOutfits({ ...settings, library: [...library, { id: "sneakers", part: "shoes" }], previous });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.text.format.schema.properties.outfits.minItems, 2);
  assert.deepEqual(fresh.map((look) => look.garmentIds[0]), ["shirt-1", "shirt-2", "shirt-3", "shirt-4", "shirt-0", "shirt-5"]);
  assert.ok(fresh[4].garmentIds.includes("coat"));
});
