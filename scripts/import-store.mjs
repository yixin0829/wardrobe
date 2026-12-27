import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getExpectedModeledModes, getModeledImages, normalizeLayering, normalizeWardrobeItem } from "../src/wardrobe-model.js";
import { describeJob } from "../src/import-review.js";
import { atomicJson, readJson, withLibraryLock } from "./library-store.mjs";
import { createPhotoHistoryStore, imageDigest, resolvePhotoFile } from "./photo-history.mjs";
import { applyMetadataPatch, normalizeMetadata } from "./import-metadata.mjs";
import { stageState, verifyModeledBatch } from "./import-transitions.mjs";

export const ASSET_ROOT = "/api/import/assets";
export const LIBRARY_ASSET_ROOT = "/api/import/library";

export function publicJob(job) {
  const copy = structuredClone(job);
  delete copy.internal;
  return copy;
}

export function createImportStore(dataDirectory, setupStatus, now = Date.now) {
  const jobsDir = path.join(dataDirectory, "jobs");
  const importedFile = path.join(dataDirectory, "library.json");
  const libraryAssetDir = path.join(dataDirectory, "imported");
  const history = createPhotoHistoryStore(dataDirectory, now);
  const jobWrites = new Map();
  let libraryWrites = Promise.resolve();

  function withJobLock(id, operation) {
    const previous = jobWrites.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    jobWrites.set(id, task);
    void task.finally(() => { if (jobWrites.get(id) === task) jobWrites.delete(id); }).catch(() => {});
    return task;
  }

  // Serialize this process's writes before taking the cross-process library lock.
  function queueLibraryWrite(operation) {
    const task = libraryWrites.catch(() => {}).then(() => withLibraryLock(importedFile, operation));
    libraryWrites = task;
    return task;
  }

  async function effectiveMetadata(job) {
    const existing = (await loadImported()).find((record) => record.id === `import-${job.id}`);
    verifyExistingGarment(job, existing);
    return importMetadata(job, existing);
  }

  function verifyExistingGarment(job, existing) {
    if (!job.internal?.requiresExistingRecord) return;
    if (!existing) throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
    if (existing.image !== job.internal.libraryGarmentImage) throw Object.assign(new Error("The garment changed. Start its modeled photos again from the current wardrobe item."), { status: 409 });
  }

  function importMetadata(job, existing) {
    // Once a cutout is imported, its current library metadata is authoritative.
    // Later modeled approval must not undo an edit made in the gallery.
    const metadata = existing ? { ...job.metadata, ...existing } : job.metadata;
    return normalizeMetadata(metadata, existing);
  }

  async function loadJob(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) return null;
    try {
      const job = JSON.parse(await readFile(path.join(jobsDir, id, "job.json"), "utf8"));
      job.metadata = normalizeMetadata(job.metadata);
      return job;
    }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }

  async function saveJob(job) {
    job.revision = randomUUID();
    job.updatedAt = new Date().toISOString();
    await atomicJson(path.join(jobsDir, job.id, "job.json"), job);
  }

  async function listJobs() {
    const ids = await readdir(jobsDir);
    return (await Promise.all(ids.map(loadJob))).filter(Boolean);
  }

  // Hold the index lock only while moving directories or taking a list snapshot.
  const withJobIndex = (operation) => withJobLock("index", () => withLibraryLock(path.join(jobsDir, "index"), operation));

  async function recordDecision(id, images, decision, from = "pending") {
    const generated = images?.filter((image) => image.versionId);
    if (!generated?.length) return;
    await history.transaction((index) => {
      for (const image of generated) {
        const entry = history.target(index, "item", `import-${id}`, image.mode, false);
        const version = entry?.versions.find((candidate) => candidate.id === image.versionId);
        if (version?.status === from) {
          version.status = decision;
          history.event(entry, "import-review", { versionId: version.id, decision });
        }
      }
    });
  }

  async function discardInterruptedLooks(job) {
    const { status, runId } = job.stages.modeled;
    if (status !== "processing" || !runId) return;
    // A crash can occur after archiving the first of a pair, before the worker
    // has a complete review to save. It will never be shown for approval.
    const { targets } = await history.read();
    const partial = targets
      .filter((entry) => entry.kind === "item" && entry.targetId === `import-${job.id}`)
      .flatMap((entry) => entry.versions
        .filter((version) => version.status === "pending" && version.context?.runId === runId)
        .map((version) => ({ mode: entry.mode, versionId: version.id })));
    await recordDecision(job.id, partial, "rejected");
  }

  async function loadImported() {
    try { return JSON.parse(await readFile(importedFile, "utf8")).map(normalizeWardrobeItem); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }

  async function persistImported(job, includeModeled = false) {
    return queueLibraryWrite(async () => {
      const id = `import-${job.id}`;
      const records = await loadImported();
      const existing = records.find((record) => record.id === id);
      verifyExistingGarment(job, existing);
      if (existing && !includeModeled) return existing;
      // A crash after catalog publication but before job removal must not replay
      // an older photo over a subsequent regeneration or an agent reimport.
      if (includeModeled && existing?.modeledApprovalId && existing.modeledApprovalId === job.revision) return existing;
      const metadata = importMetadata(job, existing);
      const sourceImages = includeModeled ? verifyModeledBatch(job, metadata) : [];
      await mkdir(libraryAssetDir, { recursive: true });
      const digest = (bytes) => imageDigest(bytes).slice(0, 20);
      let garmentUrl = existing?.image;
      if (!garmentUrl) {
        const garmentSource = job.stages.garment.assetUrl
          ? path.basename(new URL(job.stages.garment.assetUrl, "http://localhost").pathname)
          : `garment-${job.stages.garment.attempts}.png`;
        const garmentBytes = await readFile(path.join(jobsDir, job.id, garmentSource));
        const garmentName = `${id}-garment-${digest(garmentBytes)}.png`;
        await writeFile(path.join(libraryAssetDir, garmentName), garmentBytes);
        garmentUrl = `${LIBRARY_ASSET_ROOT}/${garmentName}`;
      }
      const modeledImages = includeModeled ? [] : getModeledImages(existing);
      for (const image of sourceImages) {
        // A kept photo uses the item's current image, which a regeneration may have replaced since the job started.
        const kept = job.internal.retainedModeledImages?.some((entry) => entry.id === image.id)
          && getModeledImages(existing).find((entry) => entry.mode === image.mode);
        if (kept) {
          modeledImages.push({ ...kept });
          continue;
        }
        if (getModeledImages(existing).some((entry) => entry.mode === image.mode)) {
          throw Object.assign(new Error("A newer photo was saved for this look. Refresh your wardrobe."), { status: 409 });
        }
        const source = path.basename(new URL(image.image, "http://localhost").pathname);
        const bytes = await readFile(path.join(jobsDir, job.id, source));
        const name = `${id}-modeled-${image.mode}-${digest(bytes)}.png`;
        await writeFile(path.join(libraryAssetDir, name), bytes);
        modeledImages.push({ ...image, image: `${LIBRARY_ASSET_ROOT}/${name}` });
      }
      const record = {
        ...existing,
        id,
        name: metadata.name,
        part: metadata.part,
        color: metadata.color,
        secondaryColor: metadata.secondaryColor,
        palette: [metadata.color, metadata.secondaryColor].filter(Boolean),
        tags: metadata.tags,
        ...normalizeLayering(metadata),
        image: garmentUrl,
        thumbnail: existing?.thumbnail || garmentUrl,
        ...(includeModeled ? { modeledApprovalId: job.revision } : {}),
        modeledImages,
        modeledImage: modeledImages[0]?.image || null,
        importJobId: job.id,
      };
      // Save provenance before the catalog becomes visible to photo readers.
      // A process exit leaves a complete job to replay. A caught write failure
      // returns the same images to pending review along with the job.
      await recordDecision(job.id, sourceImages, "accepted");
      try {
        await atomicJson(importedFile, [...records.filter((item) => item.id !== id), record]);
      } catch (error) {
        await recordDecision(job.id, sourceImages, "pending", "accepted");
        throw error;
      }
      return record;
    });
  }

  async function patchImported(id, changes, required = true) {
    return queueLibraryWrite(async () => {
      const records = await loadImported();
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) {
        if (!required) return null;
        throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
      }
      const existing = records[index];
      const metadata = applyMetadataPatch(existing, changes);
      const { boundingBox, ...fields } = metadata;
      const record = { ...existing, ...fields, palette: [fields.color, fields.secondaryColor].filter(Boolean) };
      records[index] = record;
      await atomicJson(importedFile, records);
      return record;
    });
  }

  async function startExistingModeled(id) {
    return queueLibraryWrite(async () => {
      const record = (await loadImported()).find((item) => item.id === id);
      if (!record) throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
      const jobId = id.slice("import-".length);
      const pending = await loadJob(jobId);
      if (pending && !describeJob(pending).terminal) {
        pending.metadata = importMetadata(pending, record);
        return { job: pending, reused: true };
      }
      const metadata = normalizeMetadata(record);
      const expected = getExpectedModeledModes(metadata);
      const accepted = getModeledImages(record);
      if (expected.every((mode) => accepted.some((image) => image.mode === mode))) {
        throw Object.assign(new Error("This item already has its modeled looks."), { status: 409 });
      }
      const setup = await setupStatus();
      if (!setup.ready) throw Object.assign(new Error("Add an OpenAI API key and model reference before creating modeled photos."), { status: 503 });
      const libraryFile = (image) => {
        try { return resolvePhotoFile(dataDirectory, image); }
        catch { throw Object.assign(new Error("The item's local image could not be resolved."), { status: 400 }); }
      };
      const garmentBytes = await readFile(libraryFile(record.image));
      const retained = [];
      const retainedFiles = [];
      for (const mode of expected) {
        const image = accepted.find((entry) => entry.mode === mode);
        if (!image) continue;
        const name = `modeled-retained-${mode}-${randomUUID()}.png`;
        retainedFiles.push({ name, bytes: await readFile(libraryFile(image.image)) });
        retained.push({ id: image.id, mode, image: `${ASSET_ROOT}/${jobId}/${name}` });
      }
      const directory = path.join(jobsDir, jobId);
      if (pending) await rm(directory, { recursive: true, force: true });
      await mkdir(directory, { recursive: true });
      const garmentName = `garment-existing-${randomUUID()}.png`;
      await writeFile(path.join(directory, garmentName), garmentBytes);
      await writeFile(path.join(directory, "original.png"), garmentBytes);
      for (const file of retainedFiles) await writeFile(path.join(directory, file.name), file.bytes);
      const now = new Date().toISOString();
      const garmentUrl = `${ASSET_ROOT}/${jobId}/${garmentName}`;
      const approvedStage = { ...stageState(), status: "approved", decision: "approved", assetUrl: garmentUrl, updatedAt: now };
      const job = {
        id: jobId, status: "active", metadata,
        stages: { crop: { ...approvedStage }, garment: { ...approvedStage }, modeled: { ...stageState(), status: "queued", runId: randomUUID() } },
        createdAt: now, updatedAt: now,
        originalAssetUrl: `${ASSET_ROOT}/${jobId}/original.png`,
        internal: { originalFile: "original.png", cropFile: "original.png", originalMime: "image/png", requiresExistingRecord: true, libraryGarmentImage: record.image, retainedModeledImages: retained },
      };
      await saveJob(job);
      return { job, reused: false };
    });
  }

  async function deleteImported(id, removeJob) {
    await queueLibraryWrite(async () => {
      const records = await loadImported();
      const record = records.find((item) => item.id === id);
      if (!record) throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
      const remaining = records.filter((item) => item.id !== id);
      const { outfits = [] } = await readJson(path.join(dataDirectory, "outfits.json"), {});
      const attachments = (item) => [item.image, item.thumbnail, ...getModeledImages(item).map((photo) => photo.image)];
      const assetName = (url) => url?.split("?")[0].toLowerCase();
      const shared = new Set([...remaining.flatMap(attachments), ...outfits.map((look) => look.image)].map(assetName));
      const owned = attachments(record).filter((url) => url?.startsWith(`${LIBRARY_ASSET_ROOT}/${id}-`) && !shared.has(assetName(url)));
      try {
        await history.archiveItem(record);
      } catch (cause) {
        throw Object.assign(new Error("Could not archive all images. The item is still in your wardrobe.", { cause }), { status: 409 });
      }
      // The handler holds this item's job lock before entering the library
      // transaction, so a pending approval cannot recreate the deleted item.
      const pendingJobId = record.importJobId || id.slice("import-".length);
      if (/^[a-f0-9-]{36}$/i.test(pendingJobId)) await removeJob(pendingJobId);
      await atomicJson(importedFile, remaining);
      // After publication a cleanup failure only leaves an extra local copy.
      for (const url of new Set(owned)) {
        try { await rm(resolvePhotoFile(dataDirectory, url), { force: true }); }
        catch (failure) { console.warn("Archived item copy retained:", failure.code || failure.name); }
      }
    });
  }

  async function initialize() {
    await mkdir(jobsDir, { recursive: true });
    await mkdir(libraryAssetDir, { recursive: true });
    await queueLibraryWrite(async () => {
      try {
        const records = JSON.parse(await readFile(importedFile, "utf8"));
        const normalized = records.map(normalizeWardrobeItem);
        if (JSON.stringify(records) !== JSON.stringify(normalized)) await atomicJson(importedFile, normalized);
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    });
  }

  return {
    jobsDir, libraryAssetDir, initialize, withJobLock, withJobIndex, loadJob, saveJob, listJobs,
    loadImported, patchImported, effectiveMetadata, persistImported, deleteImported, startExistingModeled,
    recordDecision, discardInterruptedLooks,
  };
}
