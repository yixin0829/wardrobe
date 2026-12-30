import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { describeJob } from "../src/import-review.js";
import { MAX_UPLOAD_BYTES } from "../src/upload-images.js";
import { body, json } from "./http-json.mjs";
import { prepareImportBatch } from "./import-batch.mjs";
import { buildModeledPrompt, createImportWorker, openAIEdit } from "./import-generation.mjs";
import { chooseChromaKey, cleanupTolerance, processChromaBackground } from "./import-images.mjs";
import { applyMetadataPatch, metadataPatch } from "./import-metadata.mjs";
import { recoverImportReviews } from "./import-review-transaction.mjs";
import { ASSET_ROOT, createImportStore, publicJob } from "./import-store.mjs";
import { recoverJob, requireRevision, stageState, transitionJob } from "./import-transitions.mjs";
import { createPhotoFeedbackApi } from "./photo-feedback-api.mjs";
import { resolveWardrobeDataDir } from "./wardrobe-paths.mjs";

// Keep the public helper imports stable for scripts and integrations.
export { buildAnalysisPrompt } from "./import-batch.mjs";
export { buildGarmentPrompt, buildModeledPrompt } from "./import-generation.mjs";
export { frameTransparentGarment, processChromaBackground, removeChromaBackground } from "./import-images.mjs";
export { normalizeMetadata } from "./import-metadata.mjs";

const API_ROOT = "/api/import/jobs";

export function wardrobeImportApi(options = {}) {
  let root;
  let dataDirectory;
  let store;
  let worker;
  let photoApi;
  const setting = (name, fallback = "") => options.env?.[name] || process.env[name] || fallback;
  const apiBaseUrl = () => setting("OPENAI_API_BASE_URL", "https://api.openai.com/v1").replace(/\/$/, "");

  async function setupStatus() {
    const hasApiKey = Boolean(setting("OPENAI_API_KEY").trim());
    const referenceSetting = setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png");
    const referencePath = path.resolve(root, referenceSetting);
    let hasModelReference = false;
    try {
      hasModelReference = (await stat(referencePath)).isFile();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return {
      ready: hasApiKey && hasModelReference,
      hasApiKey,
      hasModelReference,
      modelReference: referenceSetting,
    };
  }

  async function removeJob(id) {
    const job = await store.loadJob(id);
    if (!job) return;
    worker.cancel(job);
    if (job.status !== "complete") await store.recordDecision(id, job.stages.modeled.images, "rejected");
    await rm(path.join(store.jobsDir, id), { recursive: true, force: true });
  }

  async function publishCutout(job) {
    const item = await store.persistImported(job);
    // Subsequent generation must never recreate a deleted catalog entry.
    job.internal.requiresExistingRecord = true;
    job.internal.libraryGarmentImage = item.image;
    return item;
  }

  async function decide(job, stage, action, input) {
    if (stage === "modeled" && action === "approve") job.metadata = await store.effectiveMetadata(job);
    const next = transitionJob(job, { stage, action, input, runId: randomUUID(), now: new Date().toISOString() });
    const approvingGarment = stage === "garment" && action === "approve";
    if (approvingGarment && input.metadata) {
      next.metadata = applyMetadataPatch(job.metadata, metadataPatch(input));
    }

    // Save intent before publication so a restart can finish either approval.
    await store.saveJob(next);
    let storedItem;
    try {
      if (approvingGarment) storedItem = await publishCutout(next);
      if (next.status === "complete") storedItem = await store.persistImported(next, true);
      if (stage === "modeled" && action === "regenerate") {
        await store.recordDecision(job.id, job.stages.modeled.images, "rejected");
      }
    } catch (error) {
      await store.saveJob(job);
      throw error;
    }
    if (approvingGarment) await store.saveJob(next);
    if (describeJob(next).terminal) await removeJob(job.id);
    else worker.schedule(next);
    return { ...publicJob(next), ...(storedItem ? { storedItem } : {}) };
  }

  async function resume(saved) {
    const { phase } = describeJob(saved);
    if (phase === "rejected") return removeJob(saved.id);
    if (phase === "complete") {
      try {
        await store.persistImported(saved, true);
      } catch (error) {
        saved.status = "active";
        Object.assign(saved.stages.modeled, { status: "review", decision: null, error: error.message });
        return store.saveJob(saved);
      }
      return removeJob(saved.id);
    }

    await store.discardInterruptedLooks(saved);
    const job = recoverJob(saved, { runId: randomUUID(), now: new Date().toISOString() });
    const needsCutout = job.stages.garment.status === "approved" && !job.internal.requiresExistingRecord;
    if (needsCutout) {
      try {
        await publishCutout(job);
      } catch (error) {
        // The cutout never became durable. Let the user review it again.
        Object.assign(job.stages.garment, { status: "review", decision: null, error: error.message });
        job.stages.modeled = stageState();
      }
    }
    if (job !== saved || !job.revision || needsCutout) await store.saveJob(job);
    worker.schedule(job);
  }

  async function handle(req, res, next) {
    const url = new URL(req.url, "http://localhost");
    const { jobsDir, libraryAssetDir, loadImported, patchImported, loadJob, saveJob, effectiveMetadata } = store;
    if (!url.pathname.startsWith("/api/import/")) return next();
    try {
      if (url.pathname === "/api/import/wardrobe" && req.method === "GET") {
        return json(res, 200, await loadImported());
      }
      if (url.pathname === "/api/import/config" && req.method === "GET") {
        return json(res, 200, await setupStatus());
      }
      const wardrobeItemMatch = url.pathname.match(/^\/api\/import\/wardrobe\/(import-[a-f0-9-]{36})$/i);
      if (wardrobeItemMatch && req.method === "PATCH") {
        const changes = metadataPatch(await body(req));
        return json(res, 200, await patchImported(wardrobeItemMatch[1], changes));
      }
      const existingModeledMatch = url.pathname.match(/^\/api\/import\/wardrobe\/(import-[a-f0-9-]{36})\/modeled$/i);
      if (existingModeledMatch && req.method === "POST") {
        const result = await store.startExistingModeled(existingModeledMatch[1]);
        if (!result.reused) worker.schedule(result.job);
        return json(res, result.reused ? 200 : 202, { job: publicJob(result.job) });
      }
      if (wardrobeItemMatch && req.method === "DELETE") {
        const id = wardrobeItemMatch[1];
        await store.deleteImported(id, removeJob);
        return json(res, 200, { deleted: true, id });
      }
      const libraryAssetMatch = url.pathname.match(/^\/api\/import\/library\/([\w.-]+)$/i);
      if (libraryAssetMatch && req.method === "GET") {
        const file = path.join(libraryAssetDir, path.basename(libraryAssetMatch[1]));
        await stat(file);
        const bytes = url.searchParams.get("thumbnail") === "1"
          ? await sharp(file)
            .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 1 })
            .resize(384, 512, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .png()
            .toBuffer()
          : await readFile(file);
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.end(bytes);
      }
      const assetMatch = url.pathname.match(/^\/api\/import\/assets\/([a-f0-9-]{36})\/([\w.-]+)$/i);
      if (assetMatch && req.method === "GET") {
        const file = path.join(jobsDir, assetMatch[1], path.basename(assetMatch[2]));
        await stat(file);
        res.setHeader("Content-Type", file.endsWith(".svg") ? "image/svg+xml" : "image/png");
        res.setHeader("Cache-Control", "no-store");
        return res.end(await readFile(file));
      }
      if ((url.pathname === API_ROOT || url.pathname === `${API_ROOT}/regroup`) && req.method === "POST") {
        const setup = await setupStatus();
        if (!setup.ready) {
          const missing = [
            !setup.hasApiKey && "OPENAI_API_KEY in .env",
            !setup.hasModelReference && `a PNG photo of yourself at ${setup.modelReference}`,
          ].filter(Boolean).join(" and ");
          return json(res, 503, { error: `Setup required: add ${missing}, then restart the app.` });
        }
        const input = await body(req, MAX_UPLOAD_BYTES);
        const regroup = url.pathname.endsWith("/regroup");
        const result = await prepareImportBatch({ input, regroup, dataDirectory, store, setting, apiBaseUrl, analyzeImages: options.analyzeImages });
        return json(res, 202, result);
      }
      if (url.pathname === API_ROOT && req.method === "GET") {
        const jobs = await store.withJobIndex(store.listJobs);
        const active = jobs.filter((job) => !describeJob(job).terminal).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return json(res, 200, active.map(publicJob));
      }
      const match = url.pathname.match(/^\/api\/import\/jobs\/([a-f0-9-]{36})(?:\/(.*))?$/i);
      if (!match) return json(res, 404, { error: "Not found" });
      const job = await loadJob(match[1]);
      if (!job) return json(res, 404, { error: "Job not found" });
      const action = match[2] || "";
      if (!action && req.method === "GET") { job.metadata = await effectiveMetadata(job); return json(res, 200, publicJob(job)); }
      if (!action && req.method === "DELETE") {
        const { expectedRevision } = await body(req);
        requireRevision(job, expectedRevision);
        await removeJob(job.id);
        return json(res, 200, { deleted: true, id: job.id });
      }
      if (action === "metadata" && (req.method === "PATCH" || req.method === "PUT")) {
        const input = await body(req);
        requireRevision(job, input.expectedRevision);
        const changes = metadataPatch(input);
        job.metadata = applyMetadataPatch(await effectiveMetadata(job), changes);
        await patchImported(`import-${job.id}`, changes, false);
        await saveJob(job);
        return json(res, 200, publicJob(job));
      }
      const cleanupAction = action.match(/^stages\/garment\/(cleanup-preview|cleanup-accept)$/);
      if (cleanupAction && req.method === "POST") {
        const stage = job.stages.garment;
        if (!describeJob(job).cleanup) {
          throw Object.assign(new Error("No failed garment source is available for cleanup"), { status: 409 });
        }
        const input = await body(req);
        requireRevision(job, input.expectedRevision);
        const tolerance = cleanupTolerance(input.tolerance);
        const sourceName = path.basename(new URL(stage.failedAssetUrl, "http://localhost").pathname);
        const source = await readFile(path.join(jobsDir, job.id, sourceName));
        const key = stage.chromaKey || chooseChromaKey(job.metadata?.color);
        const cleaned = await processChromaBackground(source, key, { tolerance });
        const previewName = `garment-${stage.attempts}-cleanup-${tolerance}.png`;
        const previewUrl = `${ASSET_ROOT}/${job.id}/${previewName}`;
        await writeFile(path.join(jobsDir, job.id, previewName), cleaned.bytes);
        stage.chromaKey = key;
        stage.cleanupTolerance = cleaned.tolerance;
        stage.cleanupDiagnostics = cleaned.verification;
        stage.cleanupPreviewUrl = previewUrl;
        stage.updatedAt = new Date().toISOString();
        if (cleanupAction[1] === "cleanup-accept") {
          stage.status = "review";
          stage.decision = null;
          stage.error = null;
          stage.assetUrl = previewUrl;
        }
        await saveJob(job);
        return json(res, 200, publicJob(job));
      }
      const stageMatch = action.match(/^stages\/(crop|garment|modeled)\/(approve|reject|regenerate)$/);
      if (stageMatch && req.method === "POST") {
        const [, stage, decision] = stageMatch;
        const result = await decide(job, stage, decision, await body(req));
        return json(res, decision === "regenerate" ? 202 : 200, result);
      }
      return json(res, 404, { error: "Not found" });
    } catch (error) {
      const statusCode = error.code === "ENOENT" ? 404 : error.status || 500;
      return json(res, statusCode, { error: statusCode === 500 ? "Internal server error" : error.message, ...(process.env.NODE_ENV === "development" && statusCode === 500 ? { detail: error.message } : {}) });
    }
  }

  async function routeWithJobLock(req, res, next) {
    const { withJobLock, loadImported } = store;
    const pathname = new URL(req.url, "http://localhost").pathname;
    const jobMatch = pathname.match(/^\/api\/import\/jobs\/([a-f0-9-]{36})(?:\/|$)/i);
    if (jobMatch) return withJobLock(jobMatch[1], () => handle(req, res, next));
    const modeled = pathname.match(/^\/api\/import\/wardrobe\/import-([a-f0-9-]{36})\/modeled$/i);
    if (modeled && req.method === "POST") return withJobLock(modeled[1], () => handle(req, res, next));
    const deletion = pathname.match(/^\/api\/import\/wardrobe\/(import-[a-f0-9-]{36})$/i);
    if (deletion && req.method === "DELETE") {
      const record = (await loadImported()).find((item) => item.id === deletion[1]);
      const id = record?.importJobId || deletion[1].slice("import-".length);
      return withJobLock(id, () => handle(req, res, next));
    }
    return handle(req, res, next);
  }

  return {
    name: "wardrobe-import-job-api",
    apply: "serve",
    async configResolved(config) {
      root = config.root;
      const dataDir = resolveWardrobeDataDir(root, options.env?.WARDROBE_DATA_DIR);
      dataDirectory = dataDir;
      store = createImportStore(dataDirectory, setupStatus, options.now);
      await store.initialize();
      worker = createImportWorker({ store, root, dataDirectory, options, setting, apiBaseUrl });
      await store.withJobIndex(() => recoverImportReviews(dataDirectory));
      photoApi = createPhotoFeedbackApi({ root, dataDir, env: options.env, now: options.now, buildItemPrompt: buildModeledPrompt, editImage: openAIEdit });
      await photoApi.initialize();
      for (const job of await store.listJobs()) await resume(job);
    },
    configureServer(server) { server.middlewares.use((req, res, next) => photoApi.handle(req, res, () => routeWithJobLock(req, res, next))); },
    configurePreviewServer(server) { server.middlewares.use((req, res, next) => photoApi.handle(req, res, () => routeWithJobLock(req, res, next))); },
  };
}
