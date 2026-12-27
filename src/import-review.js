export function isUntouchedCropReview(job) {
  return job?.stages?.crop?.status === "review"
    && job.stages.garment?.status === "pending"
    && job.stages.modeled?.status === "pending";
}

export function getUntouchedReviewBatch(jobs, selectedJob) {
  const batchId = selectedJob?.batchId;
  const memberIds = selectedJob?.batchJobIds;
  // Missing members may have been approved, rejected, or deleted already.
  // Legacy reviews lack enough provenance to safely rerun the entire photo.
  if (!batchId || !Array.isArray(memberIds) || !memberIds.length) return [];
  const batch = jobs.filter((job) => job.batchId === batchId);
  if (batch.length !== memberIds.length || new Set(memberIds).size !== memberIds.length
    || !memberIds.every((id) => batch.some((job) => job.id === id && isUntouchedCropReview(job)))) return [];
  return batch;
}

// The first unapproved stage owns the next action. Older jobs may have no crop
// stage, or a pending successor after an approval interrupted by a restart.
export function describeJob(job) {
  const stages = job?.stages || {};
  const result = {
    phase: "unknown", terminal: false, processing: false, cleanup: false,
    reviewStage: null, failedStage: null, workingStage: null,
  };
  if (Object.values(stages).some((stage) => stage?.status === "rejected")) {
    return { ...result, phase: "rejected", terminal: true };
  }
  if (job?.status === "complete") return { ...result, phase: "complete", terminal: true };
  for (const name of ["crop", "garment", "modeled"]) {
    const stage = stages[name];
    if (!stage || stage.status === "approved") continue;
    if (stage.status === "review") return { ...result, phase: `${name}-review`, reviewStage: name };
    if (stage.status === "failed") {
      const cleanup = name === "garment" && Boolean(stage.failedAssetUrl);
      return { ...result, phase: `${name}-failed`, failedStage: name, cleanup };
    }
    if (name !== "crop" && ["pending", "queued", "processing"].includes(stage.status)) {
      return { ...result, phase: `${name}-working`, processing: true, workingStage: name };
    }
    return result;
  }
  return result;
}

export function isProcessingImport(job) {
  return describeJob(job).processing;
}
