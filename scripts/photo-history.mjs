import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { atomicJson, readJson, withLibraryLock } from "./library-store.mjs";
import { getModeledImages, MODES } from "../src/wardrobe-model.js";

export const PHOTO_ASSET_ROOT = "/api/import/photo-history";
export const UNDO_MS = 60000;
export const EMPTY_PHOTO_HISTORY = { version: 1, targets: [] };
export const photoKey = (kind, targetId, mode) => `${kind}:${targetId}:${mode}`;
export const imageDigest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function assertPhotoTarget({ kind, targetId, mode }) {
  if (!["item", "outfit"].includes(kind) || typeof targetId !== "string" || !targetId || !MODES.has(mode)) throw new Error("Invalid photo target");
}

export function resolvePhotoFile(dataDir, image) {
  if (typeof image !== "string") throw new Error("A local photo is required");
  const normalized = image.replaceAll("\\", "/");
  const routes = [["/api/import/library/", "imported"], ["/api/import/outfits/", "outfit-images"], ["outfit-images/", "outfit-images"], [`${PHOTO_ASSET_ROOT}/`, "photo-history/assets"]];
  for (const [prefix, directory] of routes) {
    if (!normalized.startsWith(prefix)) continue;
    const name = normalized.slice(prefix.length).split("?")[0];
    if (!/^[\w-]+\.png$/i.test(name)) throw new Error("Invalid local photo path");
    return path.join(dataDir, directory, name);
  }
  throw new Error("Unsupported local photo path");
}

async function readSource(dataDir, image) {
  const bytes = await readFile(resolvePhotoFile(dataDir, image));
  const sha256 = imageDigest(bytes);
  return { image, bytes, sha256, signature: `${image}:${sha256}` };
}

export function createPhotoHistoryStore(dataDir, now = Date.now) {
  const directory = path.join(dataDir, "photo-history");
  const file = path.join(directory, "index.json");
  const assets = path.join(directory, "assets");
  const time = () => new Date(now()).toISOString();
  const read = () => readJson(file, EMPTY_PHOTO_HISTORY);
  async function transaction(operation) {
    return withLibraryLock(file, async () => {
      const history = await read();
      const checkpoint = () => atomicJson(file, history);
      const result = await operation(history, checkpoint);
      await checkpoint();
      return result;
    });
  }
  function target(history, kind, targetId, mode, create = true) {
    let entry = history.targets.find((entry) => photoKey(entry.kind, entry.targetId, entry.mode) === photoKey(kind, targetId, mode));
    if (!entry && create) {
      entry = { kind, targetId, mode, activeVersionId: null, versions: [], events: [], job: null, undo: null, sourceSignature: null };
      history.targets.push(entry);
    }
    return entry;
  }
  async function saveAsset(bytes) {
    const sha256 = imageDigest(bytes);
    await mkdir(assets, { recursive: true });
    const destination = path.join(assets, `${sha256}.png`);
    try { await writeFile(destination, bytes, { flag: "wx" }); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      // An interrupted write must never be mistaken for a safe backup.
      if (!(await readFile(destination)).equals(bytes)) throw new Error("The archived image is incomplete.");
    }
    return { image: `${PHOTO_ASSET_ROOT}/${sha256}.png`, sha256 };
  }
  async function archive(entry, bytes, metadata = {}) {
    const asset = await saveAsset(bytes);
    const fields = Object.fromEntries(["status", "source", "prompt", "context"].filter((key) => Object.hasOwn(metadata, key)).map((key) => [key, metadata[key]]));
    const version = {
      id: randomUUID(), ...asset,
      createdAt: time(), status: "accepted", source: "legacy", prompt: null,
      context: {}, feedback: null, ...fields,
    };
    entry.versions.push(version);
    return version;
  }
  function event(entry, type, fields) {
    const value = { id: randomUUID(), type, at: time(), ...fields };
    entry.events.push(value);
    return value;
  }
  // Publication writes its intent to history before the catalog swap. On a
  // restart the catalog proves whether the swap happened, including for Undo.
  function resolveActivation(entry, signature) {
    const pending = entry.pendingActivation;
    if (!pending) return;
    const version = entry.versions.find((candidate) => candidate.id === pending.versionId);
    const published = version && signature === `${version.image}:${version.sha256}`;
    if (published) {
      entry.activeVersionId = version.id;
      entry.sourceSignature = signature;
      if (pending.action === "undo") {
        entry.undo = null;
        event(entry, "undo", { versionId: pending.fromVersionId, fromVersionId: pending.fromVersionId, toVersionId: version.id });
      } else {
        entry.undo = { previousVersionId: pending.fromVersionId, newVersionId: version.id, expiresAt: pending.expiresAt };
        entry.job = { ...entry.job, status: "complete", completedAt: time(), error: null };
      }
    } else if (pending.action === "regenerate" && entry.job?.id === pending.jobId) {
      entry.job = { ...entry.job, status: "failed", error: "Photo publication was interrupted. The wardrobe photo was kept." };
    }
    delete entry.pendingActivation;
  }
  // Called inside a history transaction. Before dropping a catalog source,
  // verify its bytes even if the version was indexed on an earlier visit.
  async function capture(entry, source, context, preserve = false) {
    const { image, bytes, sha256, signature } = source;
    resolveActivation(entry, signature);
    const known = entry.sourceSignature === signature
      ? entry.versions.find((version) => version.id === entry.activeVersionId)
      : entry.versions.find((version) => version.image === image && version.status === "accepted")
        || entry.versions.findLast((version) => version.sha256 === sha256 && version.status === "accepted");
    if (preserve && known) {
      if (known.sha256 !== sha256) throw new Error("The image differs from its archived version.");
      await saveAsset(bytes);
    }
    const version = known || await archive(entry, bytes, { context });
    if (entry.sourceSignature !== signature || entry.activeVersionId !== version.id) {
      entry.activeVersionId = version.id;
      entry.sourceSignature = signature;
      entry.undo = null;
    }
    return version;
  }
  async function preservePhoto(entry, image, context) {
    return capture(entry, await readSource(dataDir, image), context, true);
  }
  // Hold the wardrobe lock before taking this single history snapshot. Job
  // uploads and temporary review files still follow the import lifecycle.
  async function archiveItem(item) {
    return transaction(async (history) => {
      const copy = async (url) => {
        const bytes = await readFile(resolvePhotoFile(dataDir, url));
        return (await saveAsset(bytes)).image;
      };
      const image = await copy(item.image);
      const thumbnail = item.thumbnail && item.thumbnail !== item.image ? await copy(item.thumbnail) : image;
      const modeledImages = [];
      for (const source of getModeledImages(item)) {
        const entry = target(history, "item", item.id, source.mode);
        const context = { name: item.name, part: item.part, canLayer: item.canLayer };
        const version = await preservePhoto(entry, source.image, context);
        modeledImages.push({ ...source, image: version.image, versionId: version.id });
      }
      (history.archivedItems ??= []).push({
        ...item, image, thumbnail, modeledImages, modeledImage: modeledImages[0]?.image || null, archivedAt: time(),
      });
    });
  }
  function publicPhoto(entry) {
    const active = entry.versions.find((version) => version.id === entry.activeVersionId);
    if (!active) return null;
    return {
      kind: entry.kind, targetId: entry.targetId, mode: entry.mode,
      versionId: active.id, image: active.image, feedback: active.feedback,
      generating: entry.job?.status === "generating", error: entry.job?.error || null,
      undo: entry.undo && entry.undo.expiresAt > time() && entry.undo.newVersionId === active.id
        ? { expiresAt: entry.undo.expiresAt, previousVersionId: entry.undo.previousVersionId } : null,
      versions: entry.versions.map((version) => ({ ...version })),
    };
  }
  return { directory, file, assets, now, time, read, transaction, target, archive, archiveItem, capture, preservePhoto, event, resolveActivation, publicPhoto };
}

export async function captureCurrentPhoto({ dataDir, kind, targetId, mode = "default", image, context = {}, now = Date.now }) {
  const source = await readSource(dataDir, image);
  const store = createPhotoHistoryStore(dataDir, now);
  // Most reads find the photo already captured; skip the locked index rewrite.
  const captured = store.target(await store.read(), kind, targetId, mode, false);
  if (captured?.sourceSignature === source.signature && !captured.pendingActivation) return store.publicPhoto(captured);
  return store.transaction(async (history) => {
    const entry = store.target(history, kind, targetId, mode);
    await store.capture(entry, source, context);
    return store.publicPhoto(entry);
  });
}

// Call before replacing an agent-generated collection or deleting source assets.
export async function archiveExistingPhotos({ dataDir, now = Date.now }) {
  const items = await readJson(path.join(dataDir, "library.json"), []);
  for (const item of items) {
    for (const photo of getModeledImages(item)) {
      try { await captureCurrentPhoto({ dataDir, now, kind: "item", targetId: item.id, mode: photo.mode, image: photo.image, context: { name: item.name, part: item.part, canLayer: item.canLayer } }); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  const collection = await readJson(path.join(dataDir, "outfits.json"), { outfits: [] });
  await archiveExistingOutfits({ dataDir, now, outfits: collection.outfits || [] });
}

export async function archiveExistingOutfits({ dataDir, now = Date.now, outfits }) {
  for (const outfit of outfits) {
    if (!outfit.image) continue;
    try { await captureCurrentPhoto({ dataDir, now, kind: "outfit", targetId: outfit.id, image: outfit.image, context: { name: outfit.name, garmentIds: outfit.garmentIds, garmentModes: outfit.garmentModes, occasion: outfit.occasion } }); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

// Agent generation and the web API share the same immutable image ledger.
// This lock is in photo-history/, independent of the wardrobe library lock.
export async function archiveGeneratedPhoto({ dataDir, kind, targetId, mode = "default", bytes, activate = false, ...metadata }) {
  assertPhotoTarget({ kind, targetId, mode });
  if (activate && metadata.status && metadata.status !== "accepted") throw new Error("Only accepted photos can be activated");
  const store = createPhotoHistoryStore(path.resolve(dataDir));
  return store.transaction(async (history) => {
    const entry = store.target(history, kind, targetId, mode);
    const version = await store.archive(entry, bytes, { source: "agent", ...metadata });
    if (activate) {
      entry.activeVersionId = version.id;
      entry.sourceSignature = `${version.image}:${version.sha256}`;
      entry.undo = null;
      delete entry.pendingActivation;
    }
    return version;
  });
}
