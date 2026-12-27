import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { getExpectedModeledModes, normalizeLayering } from "../src/wardrobe-model.js";
import { describeJob } from "../src/import-review.js";
import { archiveGeneratedPhoto } from "./photo-history.mjs";
import { chooseChromaKey, normalizeImage, removeChromaBackground } from "./import-images.mjs";
import { ASSET_ROOT } from "./import-store.mjs";
import { matchesGeneratedLayering, ownsRun } from "./import-transitions.mjs";

export function buildGarmentPrompt(metadata = {}, chromaKey = "#00ff00") {
  const name = metadata.name || "clothing item";
  const category = metadata.part || "wardrobe item";
  const isShoes = metadata.part === "shoes";
  const primary = metadata.color || "the exact visible color";
  const secondary = metadata.secondaryColor ? ` with distinct secondary color ${metadata.secondaryColor}` : "";
  const details = Array.isArray(metadata.tags) && metadata.tags.length
    ? metadata.tags.join(", ")
    : "all visible construction and design details";

  return `Use case: background-extraction
Asset type: ecommerce catalog product cutout source

Input image: The reference photograph shows the exact garment, either by itself or worn by a person. Use it only to identify and reconstruct the garment.

Primary request: Reconstruct ONLY the complete empty ${name} (${category}) as a clean, ${isShoes ? "three-quarter" : "front-facing"} ecommerce catalog product photograph. If a wearer is present, remove them. Remove every other garment, object, and background element. Show the complete item naturally arranged${isShoes ? "" : " and symmetrical"}, with no person, body, mannequin, or hanger visible.

Garment fidelity: Preserve the reference garment's exact primary color ${primary}${secondary}, material and texture, silhouette, neckline, sleeves, fastenings, pattern, and distinctive details (${details}). Preserve any clearly legible existing graphic or logo exactly, but do not invent or reinterpret uncertain logos, text, pockets, seams, hardware, colors, or decoration.

Composition: Centered ${isShoes ? "three-quarter product view with each toe (shoe head) facing the bottom right and heel toward the upper left" : "straight-on product view"}. Keep the entire garment inside the frame with generous, even padding on every side. No cropping or truncation.

Background: Perfectly flat, absolutely uniform solid ${chromaKey} chroma-key color, edge-to-edge. No shadows, gradient, texture, vignette, floor, horizon, reflection, or lighting variation.

Lighting: Neutral diffuse product lighting contained on the garment only.

Avoid: person, body, skin, hair, mannequin, hanger, props, other garments, retail tags, cast shadow, contact shadow, reflection, watermark, caption, border, background variation, or chroma spill.

Critical: Use no ${chromaKey} anywhere in the garment. Produce exactly one complete garment with a crisp, separable outer silhouette.`;
}

export function buildModeledPrompt(metadata = {}, mode = "default", referenceCount = 1, direction = "") {
  const garmentIndex = referenceCount + 1;
  const identity = referenceCount > 1
    ? `Image 1 is for face and hair identity only. Images 2 through ${referenceCount} are body-proportion references. Preserve the person's recognizable face, hair, age, build, skin texture and body proportions from those respective references.`
    : "Image 1 is the identity reference. Preserve the person's recognizable face, hair, age, build, skin texture and body proportions.";
  const wearing = mode === "layer"
    ? "Use the featured garment as an OUTER LAYER over a visibly present, compatible inner garment. Apply thoughtful menswear styling with the judgment of an experienced menswear stylist: balance fit, proportion, color, texture, fabric weight and occasion. Choose an inner T-shirt, lightweight hoodie, fine knit or another appropriate base to suit this particular piece; allow enough room and avoid bulky, strained combinations. Wear real buttoned or zipped openings open when appropriate; for pullovers, show the inner garment naturally at the neckline or hem. Preserve the source-supported construction and fasteners. Keep the featured garment's sleeves, hem and distinctive details readable."
    : "Show the featured garment in its STANDARD LOOK, worn naturally in a usual way appropriate to its construction and category. Fasten its real buttons, snaps or zipper where appropriate. Use well-balanced supporting clothes needed to complete a wearable outfit without covering or competing with the featured item.";
  return `Create a professional horizontal 3:2 editorial fashion photograph of this person wearing the exact ${metadata.name || "garment"} from Image ${garmentIndex}. ${identity}

Preserve the featured garment precisely: color, material, fit, construction, pattern, graphics, logos, text, proportions, closure and distinctive details. Do not redesign, simplify, replace or reinterpret it. ${wearing}

Use a natural pose with arms and accessories away from the garment. Keep the complete featured item visible; for bottoms and shoes frame the full person from head to shoes with uncropped feet. Place the person in a tasteful real-world setting with warm natural light, realistic shadows, authentic skin and fabric texture and restrained editorial color grading. Leave environmental breathing room for flexible cropping. ${direction ? `User modeling preference: ${direction}` : ""}

Avoid hidden details, invented openings or closures, fake text or logos, extra statement pieces, crossed arms, bags or scarves covering the item, cropped item extremities, extra people, text overlays, watermarks, product-mockup styling, unrealistic anatomy or synthetic AI polish.`;
}

export async function openAIEdit({ key, baseUrl, model, prompt, images, size, background, quality, signal }) {
  const form = new FormData();
  form.set("model", model);
  form.set("prompt", prompt);
  form.set("size", size);
  form.set("quality", quality || "high");
  form.set("output_format", "png");
  if (background) form.set("background", background);
  for (const [index, image] of images.entries()) {
    // Bound API inputs and avoid large camera-crop PNG uploads; retain originals and PNG outputs.
    const normalized = await sharp(image.data).rotate()
      .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
      .toColorspace("srgb").webp({ quality: 95 }).toBuffer();
    form.append("image[]", new Blob([normalized], { type: "image/webp" }), image.name?.replace(/\.[^.]+$/, ".webp") || `image-${index + 1}.webp`);
  }
  let response;
  try {
    response = await fetch(`${baseUrl}/images/edits`, {
      method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form, signal,
    });
  } catch (error) {
    const code = error.cause?.code;
    if (code === "UND_ERR_HEADERS_TIMEOUT") {
      throw new Error("Image generation timed out while waiting for OpenAI (UND_ERR_HEADERS_TIMEOUT). Try smaller images or lower quality, then retry.", { cause: error });
    }
    if (error.message === "fetch failed") {
      const detail = typeof code === "string" && /^[A-Z_]+$/.test(code) ? ` (${code})` : "";
      throw new Error(`OpenAI image request failed before a response was received${detail}. Please retry.`, { cause: error });
    }
    throw error;
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.message || `OpenAI image request failed (${response.status})`);
  const encoded = result.data?.[0]?.b64_json;
  if (!encoded) throw new Error("OpenAI response did not contain image data");
  return Buffer.from(encoded, "base64");
}

export function createImportWorker({ store, root, dataDirectory, options, setting, apiBaseUrl }) {
  const { jobsDir, withJobLock, saveJob, loadJob, effectiveMetadata } = store;
  const running = new Map();

  async function garment(current, dir, key, signal) {
    const stage = current.stages.garment;
    const cropFiles = current.internal.cropFiles || current.internal.sourceFiles;
    const sourceFiles = cropFiles?.length ? cropFiles : [current.internal.cropFile || current.internal.originalFile];
    const originals = await Promise.all(sourceFiles.map(async (name) => ({ data: await readFile(path.join(dir, name)), mime: "image/png", name })));
    const chromaKey = chooseChromaKey(current.metadata.color);
    const basePrompt = (options.garmentPrompt || buildGarmentPrompt(current.metadata, chromaKey)) + (originals.length > 1 ? `\nAll ${originals.length} input images show different views of the SAME item or matching shoe pair. Combine their construction details into one faithful product image, never several copies. For shoes show one matching pair.` : "");
    const bytes = await openAIEdit({ key, signal, baseUrl: apiBaseUrl(), model: setting("OPENAI_GARMENT_MODEL", setting("OPENAI_IMAGE_MODEL", "gpt-image-2")), quality: setting("OPENAI_IMAGE_QUALITY", "high"), size: "1024x1024", images: originals, prompt: current.stages.garment.prompt ? `${basePrompt}\nUser regeneration direction: ${current.stages.garment.prompt}` : basePrompt });
    const name = `garment-${stage.attempts}.png`;
    try {
      const cleaned = await removeChromaBackground(bytes, chromaKey);
      return { files: [{ name, bytes: cleaned }], fields: { chromaKey, assetUrl: `${ASSET_ROOT}/${current.id}/${name}` } };
    } catch (error) {
      error.cleanup = { name: `garment-${stage.attempts}-source.png`, bytes, chromaKey };
      throw error;
    }
  }

  async function modeled(current, dir, key, signal, attempts) {
    const stage = current.stages.modeled;
    const generatedImages = structuredClone(current.internal.retainedModeledImages || []);
    const files = [];
    const garmentName = current.stages.garment.assetUrl
      ? path.basename(new URL(current.stages.garment.assetUrl, "http://localhost").pathname)
      : `garment-${current.stages.garment.attempts}.png`;
    const garmentFile = path.join(dir, garmentName);
    const garment = { data: await readFile(garmentFile), mime: "image/png", name: "garment.png" };
    const modelPath = path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png"));
    let modelData;
    try {
      modelData = await readFile(modelPath);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`Model reference not found at ${modelPath}. Set WARDROBE_MODEL_REFERENCE or add data/model-reference.png.`);
      throw error;
    }
    const references = [{ data: modelData, mime: "image/png", name: "face-reference.png" }];
    for (const index of [2, 3]) {
      const bodyPath = path.join(path.dirname(modelPath), `model-reference-${index}.png`);
      if (bodyPath === modelPath) continue;
      try { references.push({ data: await readFile(bodyPath), mime: "image/png", name: `body-reference-${index}.png` }); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const modes = getExpectedModeledModes(current.metadata);
    const batchId = randomUUID();
    const model = setting("OPENAI_MODELED_MODEL", setting("OPENAI_IMAGE_MODEL", "gpt-image-2"));
    for (const mode of modes) {
      if (generatedImages.some((image) => image.mode === mode)) continue;
      signal.throwIfAborted();
      const basePrompt = buildModeledPrompt(current.metadata, mode, references.length, options.modeledDirection || setting("WARDROBE_MODEL_DIRECTION"));
      const prompt = [basePrompt, options.modeledPrompt, current.stages.modeled.prompt ? `User regeneration direction: ${current.stages.modeled.prompt}` : null].filter(Boolean).join("\n");
      const imageBytes = await openAIEdit({
        key, signal, baseUrl: apiBaseUrl(), model, quality: setting("OPENAI_IMAGE_QUALITY", "high"),
        size: "1536x1024", images: [...references, garment], prompt,
      });
      const targetId = `import-${current.id}`;
      const archive = (bytes, status) => archiveGeneratedPhoto({
        dataDir: dataDirectory, kind: "item", targetId, mode, bytes, activate: false, source: "import", status, prompt,
        context: { name: current.metadata.name, garmentIds: [targetId], mode, model, modelDirection: setting("WARDROBE_MODEL_DIRECTION"), runId: stage.runId },
      });
      let normalized;
      try { normalized = await normalizeImage(imageBytes); }
      catch (failure) {
        await archive(imageBytes, "invalid");
        throw failure;
      }
      const dimensions = await sharp(normalized).metadata();
      const validAspect = Math.abs((dimensions.width / dimensions.height) - 1.5) <= 0.02;
      const version = await archive(normalized, validAspect ? "pending" : "invalid");
      if (!validAspect) throw new Error("Modeled photo must be horizontal 3:2. Regenerate the complete set.");
      attempts.push({ mode, versionId: version.id });
      const name = `modeled-${stage.attempts}-${mode}-${batchId}.png`;
      files.push({ name, bytes: normalized });
      generatedImages.push({ id: `${mode}-${batchId}`, versionId: version.id, mode, image: `${ASSET_ROOT}/${current.id}/${name}` });
    }
    const images = modes.map((mode) => generatedImages.find((image) => image.mode === mode));
    return {
      files,
      fields: {
        images, assetUrl: images[0].image, generationLayering: normalizeLayering(current.metadata),
        generationGarmentUrl: current.stages.garment.assetUrl,
      },
    };
  }

  async function run(id, name, runId, signal) {
    const dir = path.join(jobsDir, id);
    const attempts = [];
    let published = false;
    try {
      const current = await withJobLock(id, async () => {
        const job = await loadJob(id);
        if (!ownsRun(job, name, runId, "queued")) return null;
        const stage = job.stages[name];
        stage.status = "processing";
        stage.attempts += 1;
        stage.updatedAt = new Date().toISOString();
        await saveJob(job);
        return job;
      });
      if (!current) return;
      current.metadata = await effectiveMetadata(current);
      const key = setting("OPENAI_API_KEY");
      if (!key) throw new Error("OPENAI_API_KEY is not configured");
      signal.throwIfAborted();
      const result = name === "garment"
        ? await garment(current, dir, key, signal)
        : await modeled(current, dir, key, signal, attempts);

      // A canceled job's ID can be reused immediately for this wardrobe item.
      // Check ownership under the lock before writing even the first asset.
      await withJobLock(id, async () => {
        const fresh = await loadJob(id);
        if (!ownsRun(fresh, name, runId, "processing")) return;
        fresh.metadata = await effectiveMetadata(fresh);
        if (name === "modeled" && !matchesGeneratedLayering(fresh.metadata, result.fields.generationLayering)) {
          throw new Error("Layering settings changed while generating. Regenerate the modeled photos for the new settings.");
        }
        for (const file of result.files) await writeFile(path.join(dir, file.name), file.bytes);
        Object.assign(fresh.stages[name], result.fields, { status: "review", updatedAt: new Date().toISOString() });
        await saveJob(fresh);
        published = true;
      });
    } catch (error) {
      await withJobLock(id, async () => {
        const fresh = await loadJob(id);
        if (!ownsRun(fresh, name, runId, "processing")) return;
        const stage = fresh.stages[name];
        if (error.cleanup) {
          const source = error.cleanup;
          await writeFile(path.join(dir, source.name), source.bytes);
          stage.failedAssetUrl = `${ASSET_ROOT}/${id}/${source.name}`;
          stage.chromaKey = source.chromaKey;
        }
        Object.assign(stage, { status: "failed", error: error.message, updatedAt: new Date().toISOString() });
        await saveJob(fresh);
      });
    } finally {
      // A partial pair, canceled run or obsolete result cannot reach review.
      if (!published && attempts.length) await store.recordDecision(id, attempts, "rejected");
    }
  }

  function schedule(job) {
    const name = describeJob(job).workingStage;
    const stage = job.stages[name];
    if (stage?.status !== "queued" || !stage.runId || running.has(stage.runId)) return;
    const controller = new AbortController();
    const { runId } = stage;
    running.set(runId, controller);
    void run(job.id, name, runId, controller.signal)
      .catch((error) => console.error("Import job could not be saved:", error.message))
      .finally(() => running.delete(runId));
  }

  function cancel(job) {
    for (const stage of Object.values(job.stages)) running.get(stage.runId)?.abort();
  }

  return { schedule, cancel };
}
