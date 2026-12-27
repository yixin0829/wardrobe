import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isUntouchedCropReview } from "../src/import-review.js";
import { analyzeImportImages, validateGroupedItems } from "./import-analysis.mjs";
import { cropDetectedItem, normalizeImage } from "./import-images.mjs";
import { normalizeMetadata } from "./import-metadata.mjs";
import { publishImportReviews } from "./import-review-transaction.mjs";
import { ASSET_ROOT, publicJob } from "./import-store.mjs";
import { stageState } from "./import-transitions.mjs";
import { atomicJson } from "./library-store.mjs";
import { imageDigest } from "./photo-history.mjs";

function decodeImage(input) {
  const raw = input.imageDataUrl || input.imageBase64;
  if (!raw || typeof raw !== "string") throw Object.assign(new Error("imageDataUrl or imageBase64 is required"), { status: 400 });
  const match = raw.match(/^data:([^;]+);base64,(.+)$/s);
  const mime = match?.[1] || input.mimeType || "image/png";
  const data = Buffer.from(match?.[2] || raw, "base64");
  if (!data.length) throw Object.assign(new Error("Image payload is empty"), { status: 400 });
  return { data, mime };
}

export function buildAnalysisPrompt() {
  return "Identify every distinct wearable clothing item visible in this image. A photo may show one isolated garment or a person wearing several items. Return one record per actual item that should enter a wardrobe. Ignore the person's body and non-wearable background objects. For each item, include a tight bounding box around only that item using integer coordinates normalized to a 1000 by 1000 image: x and y are the top-left corner, followed by width and height. Boxes may overlap when garments overlap, but each box must focus on one distinct item. Use only these category ids: upperbody (Tops), wholebody_up (Jackets), lowerbody (Bottoms), accessories_up (Accessories), shoes (Shoes). Keep each item's usual category. Suggest a concise specific name, primary hex color, optional genuinely distinct secondary hex color, and 1-4 useful lowercase detail tags. Independently infer canLayer for every item: true when its visible construction, fabric and fit make it suitable as an outer garment over a compatible inner garment. Casual flannel or textured shirts, zip-up jackets, cardigans and layer-friendly hoodies can qualify. Consider room for the inner garment and whether the result would be well-proportioned menswear. A formal dress shirt normally serves as an inner or standalone top and defaults to false; ordinary tees, bottoms, accessories and shoes generally default to false. Category alone must not decide suitability. Uncertain construction or suitability means false. Preserve source-supported openings and fasteners; do not invent them or infer suitability from color alone.";
}

// A photo can appear in several jobs, or none of the initial detections.
// Use the upload index to restore order. Older sources only have the pixels.
async function readBatchSources(ids, { loadJob, jobsDir }) {
  const sources = new Map();
  for (const id of ids) {
    const job = await loadJob(id);
    if (!job) throw Object.assign(new Error("The upload changed. Refresh your reviews."), { status: 409 });
    const views = job.sourceImages?.length ? job.sourceImages : [{ file: job.internal.originalFile, name: "Source photo" }];
    for (const source of [...views, ...(job.internal.unmatchedSources || [])]) {
      const index = source.imageIndex;
      if (Number.isInteger(index) && sources.has(index)) continue;
      const file = path.basename(source.originalAssetUrl || source.file);
      const data = await readFile(path.join(jobsDir, id, file));
      sources.set(Number.isInteger(index) ? index : imageDigest(data), { index, name: source.name, data, mime: "image/png" });
    }
  }
  return [...sources.values()].sort((a, b) => a.index - b.index);
}

export async function prepareImportBatch({ input, regroup, dataDirectory, store, setting, apiBaseUrl, analyzeImages = analyzeImportImages }) {
  const { loadJob, jobsDir, withJobLock, withJobIndex } = store;
  const replacements = regroup ? input.jobIds : input.replaceJobIds || [];
  if (!Array.isArray(replacements) || replacements.length > 64 || new Set(replacements).size !== replacements.length || replacements.some((id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id))) throw Object.assign(new Error("Invalid import review replacement."), { status: 400 });
  const checkReplacements = async () => {
    let batchId;
    for (const id of replacements) {
      const old = await loadJob(id);
      if (!isUntouchedCropReview(old)) throw Object.assign(new Error("Only untouched crop reviews can be replaced. Refresh and try again."), { status: 409 });
      if (!old.batchId || !Array.isArray(old.batchJobIds)) throw Object.assign(new Error("This upload can’t be reviewed again. Add its source photos as a new upload; your current reviews have been kept."), { status: 409 });
      batchId ||= old.batchId;
      if (old.batchId !== batchId || old.batchJobIds.length !== replacements.length
        || new Set(old.batchJobIds).size !== replacements.length
        || !old.batchJobIds.every((memberId) => replacements.includes(memberId))) {
        throw Object.assign(new Error("Review this upload again is available only before any of its items have been approved, rejected, or deleted. Your current reviews have been kept."), { status: 409 });
      }
    }
  };
  await checkReplacements();
  const sources = regroup ? await readBatchSources(replacements, store) : input.images || [input];
  if (!Array.isArray(sources)) throw Object.assign(new Error("Invalid source photos."), { status: 400 });
  const images = regroup ? sources : sources.map(decodeImage);
  if (!images.length || images.length > 12) throw Object.assign(new Error(regroup
    ? "These older reviews exceed the 12-photo limit. Reupload the related photos together in a batch of up to 12. Your current reviews have been kept."
    : "Choose between 1 and 12 images per import."), { status: 400 });
  const key = setting("OPENAI_API_KEY");
  const model = setting("OPENAI_VISION_MODEL", "gpt-5.4-mini");
  const detected = validateGroupedItems(await analyzeImages({ key, baseUrl: apiBaseUrl(), model, images, prompt: buildAnalysisPrompt() }), images.length);
  if (!detected.length) return { jobs: [], noClothingDetected: true };
  const batchId = randomUUID();
  const staging = path.join(dataDirectory, "import-staging", batchId);
  const archive = path.join(dataDirectory, "import-review-archive", batchId);
  await mkdir(staging, { recursive: true });
  const jobs = [];
  let preserveStaging = false;
  try {
    for (const item of detected) {
      const metadata = normalizeMetadata({ ...item, boundingBox: item.views[0].boundingBox, layeringSource: "ai" });
      const id = randomUUID();
      const dir = path.join(staging, id); await mkdir(dir, { recursive: true });
      const sourceImages = [];
      const cropFiles = [];
      for (const [index, view] of item.views.entries()) {
        const normalized = await normalizeImage(images[view.imageIndex].data);
        const originalFile = `original-${index + 1}.png`;
        const cropFile = `crop-${index + 1}.png`;
        await writeFile(path.join(dir, originalFile), normalized);
        await writeFile(path.join(dir, cropFile), await cropDetectedItem(normalized, view.boundingBox));
        cropFiles.push(cropFile);
        sourceImages.push({ id: `${id}-source-${index + 1}`, imageIndex: view.imageIndex, name: String(sources[view.imageIndex].name || `Photo ${view.imageIndex + 1}`).slice(0, 180), assetUrl: `${ASSET_ROOT}/${id}/${cropFile}`, originalAssetUrl: `${ASSET_ROOT}/${id}/${originalFile}`, boundingBox: view.boundingBox });
      }
      const now = new Date().toISOString();
      const cropStage = { ...stageState(), status: "review", assetUrl: sourceImages[0].assetUrl, updatedAt: now };
      const job = { id, revision: randomUUID(), batchId, visionModel: model, status: "active", metadata, sourceImages, stages: { crop: cropStage, garment: stageState(), modeled: stageState() }, createdAt: now, updatedAt: now, originalAssetUrl: sourceImages[0].originalAssetUrl, internal: { originalFile: "original-1.png", cropFile: "crop-1.png", cropFiles, originalMime: "image/png" } };
      jobs.push(job);
    }

    // Only normalized PNGs live with the reviews, never raw uploads. Unmatched
    // photos are private batch inputs, not additional crops of the first item.
    const assigned = new Set(detected.flatMap((item) => item.views.map((view) => view.imageIndex)));
    for (const [imageIndex, image] of images.entries()) {
      if (assigned.has(imageIndex)) continue;
      const file = `unmatched-${imageIndex}.png`;
      await writeFile(path.join(staging, jobs[0].id, file), await normalizeImage(image.data));
      (jobs[0].internal.unmatchedSources ||= []).push({
        file, imageIndex, name: String(sources[imageIndex].name || `Photo ${imageIndex + 1}`).slice(0, 180),
      });
    }
    const batchJobIds = jobs.map((job) => job.id);
    for (const job of jobs) {
      job.batchJobIds = batchJobIds;
      await atomicJson(path.join(staging, job.id, "job.json"), job);
    }
    await withJobIndex(() => publishImportReviews({
      jobsDir, stagingDir: staging, archiveDir: archive, jobs, replacementIds: replacements, checkReplacements, withJobLock,
    }));
  } catch (error) {
    preserveStaging = error.preserveReviewStaging === true;
    throw error;
  } finally { if (!preserveStaging) await rm(staging, { recursive: true, force: true }); }
  return { jobs: jobs.map(publicJob), replacedJobIds: replacements, noClothingDetected: false };
}
