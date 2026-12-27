import { describeJob } from "../src/import-review.js";
import { getExpectedModeledModes, getModeledImages, normalizeLayering } from "../src/wardrobe-model.js";

export function stageState() {
  return { status: "pending", decision: null, attempts: 0, assetUrl: null, images: [], failedAssetUrl: null, cleanupPreviewUrl: null, cleanupTolerance: 46, cleanupDiagnostics: null, error: null, prompt: null, updatedAt: null };
}

export function requireRevision(job, expectedRevision) {
  if (!expectedRevision || job.revision !== expectedRevision) {
    throw conflict("This review changed. Check the latest version before trying again.");
  }
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

export function matchesGeneratedLayering(metadata, generation) {
  const current = normalizeLayering(metadata);
  return Boolean(generation) && current.canLayer === generation.canLayer;
}

function modeledStageImages(job) {
  const stage = job.stages.modeled;
  return getModeledImages({ modeledImages: stage.images, modeledImage: stage.assetUrl });
}

export function verifyModeledBatch(job, metadata) {
  const images = modeledStageImages(job);
  const expected = getExpectedModeledModes(metadata);
  if (job.stages.garment.status !== "approved" || (job.stages.modeled.generationGarmentUrl && job.stages.modeled.generationGarmentUrl !== job.stages.garment.assetUrl)) {
    throw Object.assign(new Error("The featured garment changed. Approve it and regenerate the modeled photos before approving."), { status: 409 });
  }
  if (!matchesGeneratedLayering(metadata, job.stages.modeled.generationLayering)) {
    // Old one-photo jobs remain reviewable unless a newly chosen wearing mode requires a new batch.
    if (job.stages.modeled.generationLayering || metadata.canLayer) {
      throw Object.assign(new Error("Layering settings changed. Regenerate the modeled photos before approving."), { status: 409 });
    }
  }
  if (images.length !== expected.length || images.some((image, index) => image.mode !== expected[index])) {
    throw Object.assign(new Error("Review a complete set of modeled photos for the current layering settings before approving."), { status: 409 });
  }
  return images;
}

function enqueue(stage, runId, now, prompt = null) {
  if (!runId) throw new Error("A queued stage needs a run ID");
  // Failed source, cleanup controls and generated images all belong to one attempt.
  return { ...stageState(), attempts: stage.attempts || 0, status: "queued", runId, updatedAt: now, prompt };
}

// No I/O here. Save the approval and the next runnable stage as one snapshot.
// The route holds the job lock from reading the revision through publication.
export function transitionJob(job, { stage, action, input, runId, now }) {
  requireRevision(job, input.expectedRevision);
  const { reviewStage, failedStage } = describeJob(job);
  const current = job.stages[stage];
  const stages = { ...job.stages };
  if (action === "regenerate") {
    if (stage === "crop") throw Object.assign(new Error("Upload the image again to create new crops"), { status: 400 });
    const predecessor = stage === "garment" ? stages.crop : stages.garment;
    if ((stage !== reviewStage && stage !== failedStage) || (predecessor && predecessor.status !== "approved")
      || (stage === "modeled" && !predecessor)) {
      throw conflict("Only the current review or failed stage can be regenerated.");
    }
    const prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, 1200) || null : null;
    stages[stage] = enqueue(current, runId, now, prompt);
    return { ...job, stages };
  }
  if (stage !== reviewStage || !["approve", "reject"].includes(action)) throw conflict("Stage is not ready for review");
  const status = action === "approve" ? "approved" : "rejected";
  stages[stage] = { ...current, status, decision: status, error: null, updatedAt: now };
  if (action === "reject") return { ...job, stages };
  if (stage === "modeled") {
    const images = verifyModeledBatch(job, job.metadata);
    if (images.length > 1 && (!Array.isArray(input.reviewedImageIds) || images.some((image) => !input.reviewedImageIds.includes(image.id)))) {
      throw conflict("View both modeled photos before approving this item.");
    }
    return { ...job, stages, status: "complete" };
  }
  const next = stage === "crop" ? "garment" : "modeled";
  if (stages[next].status !== "pending") throw conflict("This review has already advanced.");
  stages[next] = enqueue(stages[next], runId, now);
  return { ...job, stages };
}

export function recoverJob(job, { runId, now }) {
  const { workingStage } = describeJob(job);
  if (!workingStage) return job;
  const stage = job.stages[workingStage];
  // A provider may already have charged for an in-flight request. Only replay
  // work that had not started, including legacy pending successors.
  const recovered = stage.status === "processing"
    ? { ...stage, status: "failed", updatedAt: now, error: "Generation was interrupted. Retry when ready. The previous request may have been billed." }
    : enqueue(stage, runId, now, stage.prompt);
  return { ...job, stages: { ...job.stages, [workingStage]: recovered } };
}

export function ownsRun(job, name, runId, status) {
  const stage = job?.stages?.[name];
  return Boolean(runId) && stage?.runId === runId && stage.status === status
    && describeJob(job).workingStage === name;
}
