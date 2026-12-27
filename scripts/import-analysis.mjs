import sharp from "sharp";

const boxSchema = {
  type: "object", additionalProperties: false,
  properties: Object.fromEntries(["x", "y", "width", "height"].map((key) => [key, { type: "integer", minimum: key === "x" || key === "y" ? 0 : 1, maximum: 1000 }])),
  required: ["x", "y", "width", "height"],
};

export function validateGroupedItems(items, imageCount) {
  if (!Array.isArray(items) || items.length > 64) throw new Error("Clothing detection returned an invalid item list.");
  return items.map((item) => {
    if (!Array.isArray(item.views) || !item.views.length) throw new Error("A detected item has no source photos.");
    const seen = new Set();
    for (const view of item.views) {
      if (!Number.isInteger(view.imageIndex) || view.imageIndex < 0 || view.imageIndex >= imageCount || seen.has(view.imageIndex)) throw new Error("Clothing detection returned an invalid source-photo reference.");
      seen.add(view.imageIndex);
      const box = view.boundingBox;
      if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 || box.x + box.width > 1000 || box.y + box.height > 1000) throw new Error("Clothing detection returned an invalid crop.");
    }
    return item;
  });
}

export async function analyzeImportImages({ key, baseUrl, model, images, prompt, timeoutMs = 120000 }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const color = { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" };
  const properties = {
    name: { type: "string" }, part: { type: "string", enum: ["upperbody", "wholebody_up", "lowerbody", "accessories_up", "shoes"] }, color,
    secondaryColor: { anyOf: [color, { type: "null" }] }, tags: { type: "array", items: { type: "string" }, maxItems: 4 }, canLayer: { type: "boolean" },
    views: { type: "array", minItems: 1, maxItems: images.length, items: { type: "object", additionalProperties: false, properties: { imageIndex: { type: "integer", minimum: 0, maximum: images.length - 1 }, boundingBox: boxSchema }, required: ["imageIndex", "boundingBox"] } },
  };
  try {
    const content = [{ type: "input_text", text: `${prompt}\nAnalyze ALL these photos together. Group repeated views of the SAME physical wardrobe item into ONE record, with one view for each source photo in which it appears. A matching left/right pair of shoes is ONE wardrobe item; crop BOTH shoes together when both are visible. Never create separate records for left and right shoes or repeat the same item per angle. In isolated product photos, focus on the deliberately featured item; ignore incidental background garments or the photographer's own shoes at the edges. Match distinctive construction, color, material, sole, closure, wear marks and details across views. Do not merge merely similar but distinct garments. Each source photo can contain several different featured items. Return zero-based imageIndex and a normalized boundingBox for each view. Include every relevant source view, with each image index at most once per item.` }];
    for (const [imageIndex, image] of images.entries()) {
      const data = await sharp(image.data).rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true }).flatten({ background: "white" }).jpeg({ quality: 90 }).toBuffer();
      content.push({ type: "input_text", text: `Source photo ${imageIndex}` }, { type: "input_image", image_url: `data:image/jpeg;base64,${data.toString("base64")}` });
    }
    const response = await fetch(`${baseUrl}/responses`, {
      method: "POST", signal, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: [{ role: "user", content }], text: { format: { type: "json_schema", name: "wardrobe_groups", strict: true, schema: { type: "object", additionalProperties: false, properties: { items: { type: "array", maxItems: 64, items: { type: "object", additionalProperties: false, properties, required: Object.keys(properties) } } }, required: ["items"] } } } }),
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(`Clothing detection failed: ${String(result.error?.message || response.status).replaceAll(key, "<REDACTED>")}`), { status: 502 });
    const text = result.output_text || result.output?.flatMap((entry) => entry.content || []).find((entry) => entry.type === "output_text")?.text;
    if (!text) throw Object.assign(new Error("Clothing detection returned no complete result. Please retry the images."), { status: 502 });
    return validateGroupedItems(JSON.parse(text).items, images.length);
  } catch (error) {
    if (signal.aborted) throw Object.assign(new Error("Clothing detection timed out. Please retry these images."), { status: 504 });
    throw error;
  }
}
