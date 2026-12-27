import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isUntouchedCropReview } from "../src/import-review.js";

const JOURNAL = "publication.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validId = (id) => typeof id === "string" && UUID.test(id);

async function present(file, directory = true) {
  try {
    const stat = await lstat(file);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`Unexpected entry: ${file}`);
    return true;
  } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

async function restoreBatch(dataDirectory, batchId, stagingDir, journal) {
  const plan = JSON.parse(await readFile(journal, "utf8"));
  const { newIds, replacementIds } = plan;
  if (plan.version !== 1 || plan.batchId !== batchId || !Array.isArray(newIds) || !newIds.length
    || ![newIds, replacementIds].every((ids) => Array.isArray(ids) && ids.length <= 64 && ids.every(validId))
    || new Set([...newIds, ...replacementIds]).size !== newIds.length + replacementIds.length) {
    throw new Error("Invalid batch publication journal");
  }
  // Derive paths only from validated IDs. Reject links, missing or duplicate
  // copies and modified reviews before moving anything in this batch.
  const jobsDir = path.join(dataDirectory, "jobs");
  const archiveDir = path.join(dataDirectory, "import-review-archive", batchId);
  await present(jobsDir);
  await present(path.dirname(archiveDir));
  await present(archiveDir);
  const rollback = [];
  for (const ids of [newIds, replacementIds]) {
    const incoming = ids === newIds;
    let expectedBatch = incoming ? batchId : null;
    for (const id of ids) {
      const active = path.join(jobsDir, id);
      const other = path.join(incoming ? stagingDir : archiveDir, id);
      const inQueue = await present(active);
      if (inQueue === await present(other)) throw new Error(`Ambiguous review location: ${id}`);
      const file = path.join(inQueue ? active : other, "job.json");
      if (!await present(file, false)) throw new Error(`Missing review: ${id}`);
      const job = JSON.parse(await readFile(file, "utf8"));
      expectedBatch ??= job.batchId;
      if (job.id !== id || job.status !== "active" || !validId(expectedBatch) || job.batchId !== expectedBatch
        || (!incoming && job.batchId === batchId) || !isUntouchedCropReview(job)
        || !Array.isArray(job.batchJobIds) || job.batchJobIds.length !== ids.length
        || !ids.every((member) => job.batchJobIds.includes(member))) throw new Error(`Review changed: ${id}`);
      if (incoming && inQueue) rollback.push([active, other]);
      if (!incoming && !inQueue) rollback.push([other, active]);
    }
  }
  // A crash after the last move already left a complete publication. Otherwise
  // undo only observed moves. Another interruption can resume this same plan.
  if (rollback.length !== newIds.length + replacementIds.length) {
    for (const [from, to] of rollback) await rename(from, to);
  }
  await unlink(journal);
}

// Called at startup under the publication lock. Legacy recovery notes and
// staging directories without our journal remain available for inspection.
export async function recoverImportReviews(dataDirectory) {
  const root = path.join(dataDirectory, "import-staging");
  if (!await present(root)) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    const stagingDir = path.join(root, entry.name);
    const journal = path.join(stagingDir, JOURNAL);
    try {
      if (await present(journal, false)) await restoreBatch(dataDirectory, entry.name, stagingDir, journal);
    } catch (cause) {
      throw Object.assign(new Error(`Could not recover import batch ${entry.name}. Staging was preserved. ${cause.message}`, { cause }), { status: 503, preserveReviewStaging: true });
    }
  }
}

// The caller prepares the new directories before replacing any active reviews.
// Keep all affected jobs locked through publication and recovery.
export async function publishImportReviews({ jobsDir, stagingDir, archiveDir, jobs, replacementIds, checkReplacements, withJobLock, move = rename }) {
  const published = [];
  const archived = [];
  const journal = path.join(stagingDir, JOURNAL);
  const commit = async () => {
    await checkReplacements();
    const plan = { version: 1, batchId: path.basename(stagingDir), newIds: jobs.map((job) => job.id), replacementIds };
    if (await present(journal, false)) {
      throw Object.assign(new Error("This import batch is awaiting recovery."), { status: 503, preserveReviewStaging: true });
    }
    // An interruption during the write must not expose a partial journal.
    await writeFile(`${journal}.tmp`, JSON.stringify(plan), { flag: "wx", flush: true });
    await rename(`${journal}.tmp`, journal);
    try {
      if (replacementIds.length) await mkdir(archiveDir, { recursive: true });
      for (const id of replacementIds) { await move(path.join(jobsDir, id), path.join(archiveDir, id)); archived.push(id); }
      for (const { id } of jobs) { await move(path.join(stagingDir, id), path.join(jobsDir, id)); published.push(id); }
      await unlink(journal);
    } catch (failure) {
      const recoveryErrors = [];
      for (const id of published) {
        try { await move(path.join(jobsDir, id), path.join(stagingDir, id)); }
        catch (error) { recoveryErrors.push({ action: "unpublish", id, code: error.code || error.name }); }
      }
      for (const id of archived) {
        try { await move(path.join(archiveDir, id), path.join(jobsDir, id)); }
        catch (error) { recoveryErrors.push({ action: "restore", id, code: error.code || error.name }); }
      }
      if (recoveryErrors.length) {
        const error = Object.assign(new Error("The review update could not be restored completely. Your photos are preserved; check the review queue before retrying."), { status: 503, preserveReviewStaging: true, cause: failure });
        try {
          await writeFile(path.join(stagingDir, "recovery.json"), JSON.stringify({ jobsDir, archiveDir, published, archived, recoveryErrors }, null, 2));
        } catch (journalError) { error.journalError = journalError; }
        throw error;
      }
      await unlink(journal);
      throw failure;
    }
  };
  const ids = [...new Set([...replacementIds, ...jobs.map((job) => job.id)])].sort();
  const lock = (index) => index === ids.length ? commit() : withJobLock(ids[index], () => lock(index + 1));
  await lock(0);
}
