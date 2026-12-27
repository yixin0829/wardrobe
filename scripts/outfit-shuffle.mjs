import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { atomicJson, readJson, withLibraryLock } from "./library-store.mjs";
import { planOutfits, SHUFFLE_COUNT } from "./outfit-planner.mjs";
import { archiveExistingOutfits, imageDigest, resolvePhotoFile } from "./photo-history.mjs";

const error = (message, status = 409) => Object.assign(new Error(message), { status });
const activeVersion = (entry) => entry.versions.find((version) => version.id === entry.activeVersionId);

export function outfitRatings(history) {
  const ratings = new Map();
  for (const entry of history.targets) {
    if (entry.kind === "outfit") ratings.set(entry.targetId, activeVersion(entry)?.feedback?.rating || null);
  }
  return ratings;
}

function planningContext(outfits, history) {
  const current = new Map(outfits.map((outfit) => [outfit.id, outfit]));
  const previous = [...outfits];
  const feedback = [];
  for (const entry of history.targets.toReversed()) {
    if (entry.kind !== "outfit") continue;
    const version = activeVersion(entry);
    const outfit = current.get(entry.targetId) || version?.context;
    for (const saved of entry.versions) {
      if (saved.status === "accepted" && saved.context?.garmentIds?.length) previous.push(saved.context);
    }
    // A cleared rating or a superseded photo must not reintroduce old preferences.
    if (!version?.feedback || !outfit?.garmentIds?.length) continue;
    const { name, garmentIds, garmentModes } = outfit;
    feedback.push({ name, garmentIds, garmentModes, ...version.feedback });
  }
  feedback.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  return { previous, feedback };
}

function publicStatus(job) {
  return {
    id: job?.id, status: job?.status || "idle", completed: job?.staged.length || 0,
    total: SHUFFLE_COUNT, error: job?.error || null,
  };
}

export function createOutfitShuffle({ root, dataDir, store, setting, renderOutfit }) {
  const libraryFile = path.join(dataDir, "library.json");
  const manifest = path.join(dataDir, "outfits.json");
  const collection = () => readJson(manifest, { version: 1, outfits: [] });
  const locked = (operation) => withLibraryLock(libraryFile, operation);

  async function availablePieces() {
    const library = await readJson(libraryFile, []);
    const usable = await Promise.all(library.map(async (piece) => {
      if (!piece.id || !piece.image) return false;
      let file;
      try { file = resolvePhotoFile(dataDir, piece.image); }
      catch { return false; }
      try { return (await stat(file)).isFile(); }
      catch (failure) { if (failure.code === "ENOENT") return false; throw failure; }
    }));
    return library.filter((_, index) => usable[index]);
  }

  // Each returned image is durable but inactive before the single manifest swap.
  // Its presence in that manifest also resolves a crash during publication.
  function settle(history, outfits, failure) {
    const job = history.shuffle;
    const staged = job.staged.map((id) => store.target(history, "outfit", id, "default", false));
    const published = staged.length === SHUFFLE_COUNT && staged.every((entry) =>
      outfits.some((look) => look.id === entry.targetId && look.image === entry.versions[0].image));
    for (const entry of staged) {
      const version = entry.versions[0];
      version.status = published ? "accepted" : "rejected";
      if (published) {
        entry.activeVersionId = version.id;
        entry.sourceSignature = `${version.image}:${version.sha256}`;
      }
    }
    job.status = published ? "complete" : "failed";
    job.error = published ? null : failure;
  }

  // Called on startup under the wardrobe lock, before capturing legacy photos.
  async function recover() {
    const job = (await store.read()).shuffle;
    if (job?.status !== "generating" || job.hostname !== hostname()) return;
    try { process.kill(job.pid, 0); return; }
    catch (failure) { if (failure.code !== "ESRCH") throw failure; }
    const { outfits } = await collection();
    await store.transaction((history) => settle(history, outfits, "Shuffle was interrupted. Try again."));
  }

  async function generate(job, outfit, library) {
    const { bytes, valid, pack } = await renderOutfit(outfit, library);
    const version = await store.transaction(async (history) => {
      const ownsJob = history.shuffle?.id === job.id && history.shuffle.status === "generating";
      const entry = store.target(history, "outfit", outfit.id, "default");
      const saved = await store.archive(entry, bytes, {
        source: "shuffle", status: !valid ? "invalid" : ownsJob ? "pending" : "rejected",
        prompt: pack.prompt, context: { ...pack.context, occasion: outfit.occasion, reason: outfit.reason, setting: outfit.setting },
      });
      if (valid && ownsJob) history.shuffle.staged.push(outfit.id);
      return saved;
    });
    if (!valid) throw error("An outfit photo was invalid. Try shuffling again.");
    if (version.status !== "pending") throw error("This shuffle was replaced.");
    return {
      outfit: { ...outfit, image: version.image, status: "accepted" },
      references: pack.context.references.filter((ref) => ref.garmentId),
    };
  }

  async function verifyGarments(library, generated) {
    const pieces = await readJson(libraryFile, []);
    const checked = new Map();
    for (const { garmentId, sha256 } of generated.flatMap((result) => result.references)) {
      if (!checked.has(garmentId)) {
        const piece = pieces.find((item) => item.id === garmentId);
        const original = library.find((item) => item.id === garmentId);
        if (!piece || piece.image !== original.image || piece.part !== original.part || piece.canLayer !== original.canLayer) {
          throw error("A selected garment changed during Shuffle. Try again.");
        }
        checked.set(garmentId, imageDigest(await readFile(resolvePhotoFile(dataDir, piece.image))));
      }
      if (checked.get(garmentId) !== sha256) throw error("A garment photo changed during Shuffle. Try again.");
    }
  }

  async function publish(job, original, library, generated) {
    await locked(async () => {
      const latest = await collection();
      if (JSON.stringify(latest) !== JSON.stringify(original)) throw error("Your outfits changed during Shuffle. Try again.");
      await verifyGarments(library, generated);
      await store.transaction(async (history) => {
        if (history.shuffle?.id !== job.id || history.shuffle.status !== "generating") return;
        const fresh = generated.map((result) => result.outfit);
        if (fresh.length !== SHUFFLE_COUNT || !fresh.every((look) => history.shuffle.staged.includes(look.id))) {
          throw error("The new collection is incomplete. Try again.");
        }
        // Include any likes saved on another device while the model was working.
        const ratings = outfitRatings(history);
        const liked = latest.outfits.filter((look) => ratings.get(look.id) === "up");
        const outfits = [...fresh, ...liked];
        await atomicJson(manifest, { ...latest, outfits });
        settle(history, outfits);
      });
    });
  }

  async function run(job, original, planning, key) {
    try {
      const library = await availablePieces();
      const plans = await planOutfits({
        ...planning, library, key, model: setting("OPENAI_VISION_MODEL", "gpt-5.4-mini"),
        baseUrl: setting("OPENAI_API_BASE_URL", "https://api.openai.com/v1").replace(/\/$/, ""),
      });
      const generated = [];
      // Limit concurrent image requests and finish archiving a pair before retry is possible.
      for (let i = 0; i < plans.length; i += 2) {
        const results = await Promise.allSettled(plans.slice(i, i + 2).map((plan, index) =>
          generate(job, { ...plan, source: "shuffle", id: `shuffle-${job.id}-${i + index + 1}` }, library)));
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        generated.push(...results.map((result) => result.value));
      }
      await publish(job, original, library, generated);
    } catch (failure) {
      const message = failure.code === "ENOENT" ? "A required model or garment reference is missing."
        : failure.status ? failure.message.replaceAll(key, "[redacted]") : "Could not generate all six outfits. Try again.";
      await locked(async () => {
        const { outfits } = await collection();
        await store.transaction((history) => {
          if (history.shuffle?.id === job.id && history.shuffle.status === "generating") settle(history, outfits, message);
        });
      });
    }
  }

  async function start() {
    const key = setting("OPENAI_API_KEY").trim();
    if (!key) throw error("Add an OpenAI API key before shuffling outfits.", 503);
    const reference = path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png"));
    if (!(await stat(reference).catch(() => null))?.isFile()) throw error("Add a model reference photo before shuffling outfits.", 503);
    return locked(async () => {
      const snapshot = await collection();
      const history = await store.read();
      if (history.shuffle?.status === "generating") throw error("A shuffle is already running.");
      // CLI deliveries can change between startup and Shuffle. Reconcile mutable
      // legacy paths while skipping immutable photos already recorded in history.
      const uncaptured = snapshot.outfits.filter((outfit) => {
        const entry = store.target(history, "outfit", outfit.id, "default", false);
        return !entry || entry.pendingActivation || activeVersion(entry)?.image !== outfit.image;
      });
      await archiveExistingOutfits({ dataDir, now: store.now, outfits: uncaptured });
      const job = { id: randomUUID(), status: "generating", staged: [], pid: process.pid, hostname: hostname(), startedAt: store.time() };
      const planning = await store.transaction((history) => {
        if (history.targets.some((entry) => entry.kind === "outfit" && entry.job?.status === "generating")) {
          throw error("Wait for outfit photo regeneration to finish, then shuffle.");
        }
        history.shuffle = job;
        return planningContext(snapshot.outfits, history);
      });
      void run(job, snapshot, planning, key).catch((failure) => console.error("Could not save Shuffle status:", failure.message));
      return publicStatus(job);
    });
  }

  return { start, recover, status: async () => publicStatus((await store.read()).shuffle) };
}
