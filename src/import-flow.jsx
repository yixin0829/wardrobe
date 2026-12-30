import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowCounterClockwise, Check, Plus, SpinnerGap, Trash, UploadSimple, WarningCircle, X } from "@phosphor-icons/react";
import { ModeledCarousel } from "./ModeledCarousel.jsx";
import { LayeringControls } from "./LayeringControls.jsx";
import { getModeledImages, normalizeLayering } from "./wardrobe-model.js";
import { describeJob, getUntouchedReviewBatch } from "./import-review.js";
import { prepareUploadImages, TOO_LARGE_MESSAGE } from "./upload-images.js";
import "./import-flow.css";

const API = "/api/import/jobs";
const CONFIG_API = "/api/import/config";
const PARTS = [
  ["upperbody", "Tops"],
  ["wholebody_up", "Jackets"],
  ["lowerbody", "Bottoms"],
  ["accessories_up", "Accessories"],
  ["shoes", "Shoes"],
];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function describeUpload(upload) {
  if (upload.status === "failed") return { label: "Upload needs attention", detail: upload.error };
  if (upload.status === "queued") return { label: "Waiting to upload", detail: "Waiting to upload" };
  if (upload.status === "reading") return { label: "Reading image", detail: "Reading image…" };
  return { label: "Finding clothing", detail: "Finding clothing and matching views… This can take a little while." };
}

async function api(path, options) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(value.error || "The import job could not be updated."), { status: response.status });
  return value;
}

function describeEntry(entry) {
  const { job, pollError } = entry;
  const state = describeJob(job);
  const failure = pollError || job.error || job.stages?.[state.failedStage]?.error;
  if (failure || state.failedStage) return { ...state, tone: "error", text: "Import needs attention", detail: failure };
  switch (state.phase) {
    case "crop-review": return { ...state, tone: "ready", text: "Crop ready for review" };
    case "garment-review": return { ...state, tone: "ready", text: "Ready for review" };
    case "modeled-review": return { ...state, tone: "ready", text: "Modeled photos ready for review" };
    case "garment-working": return { ...state, tone: "processing", text: "Creating garment image" };
    case "modeled-working": return { ...state, tone: "processing", text: job.stages.modeled?.status === "processing" ? "Styling modeled photos" : "Creating modeled photos" };
    default: return { ...state, tone: "processing", text: "Extracting clothing from image" };
  }
}

function defaultDraft(job) {
  const metadata = job.metadata || {};
  return {
    name: metadata.name || "New piece",
    part: metadata.part || "upperbody",
    color: metadata.color || "#d8d0c2",
    secondaryColor: metadata.secondaryColor || "",
    tags: Array.isArray(metadata.tags) ? metadata.tags.join(", ") : (metadata.tags || ""),
    ...normalizeLayering(metadata),
  };
}

function SourcePhotoReview({ sources, selectedId, onSelect, isPair }) {
  const selected = sources.find((source) => source.id === selectedId) || sources[0];
  return <div className="import-source-review">
    <img className="import-editor__preview" src={selected.assetUrl} alt={`Detected item in ${selected.name}`} />
    <div className="import-source-photos" aria-label="Source photos">
      {sources.map((source, index) => <button key={source.id} type="button" aria-label={`View source photo ${index + 1}: ${source.name}`} aria-pressed={source.id === selected.id} onClick={() => onSelect(source.id)}>
        <img src={source.assetUrl} alt="" /><span>{index + 1}</span>
      </button>)}
    </div>
    <p className="import-card__detail">{sources.length} photos of the same {isPair ? "pair" : "item"}</p>
  </div>;
}

function ReviewEditor({ job, stage, draft, setDraft, regenPrompt, setRegenPrompt, busy, onAction }) {
  const [viewedBatches, setViewedBatches] = useState({});
  const [sourceSelection, setSourceSelection] = useState(null);
  const asset = job.stages[stage]?.assetUrl;
  const isCrop = stage === "crop";
  const isGarment = stage === "garment";
  const sources = job.sourceImages || [];
  const modeledImages = getModeledImages({
    modeledImages: job.stages.modeled?.images,
    modeledImage: job.stages.modeled?.assetUrl,
  });
  const reviewBatch = `${job.id}:${job.revision}:${modeledImages.map((entry) => `${entry.id}:${entry.image}`).join("|")}`;
  const reviewedImageIds = viewedBatches[reviewBatch] || [];
  const needsMoreReview = stage === "modeled" && modeledImages.length > 1 && modeledImages.some((entry) => !reviewedImageIds.includes(entry.id));
  const markImageViewed = (id) => setViewedBatches((current) => {
    const ids = current[reviewBatch] || [];
    return ids.includes(id) ? current : { ...current, [reviewBatch]: [...ids, id] };
  });
  const primaryValid = HEX_COLOR.test(draft.color);
  const secondaryValid = !draft.secondaryColor || HEX_COLOR.test(draft.secondaryColor);
  return (
    <div className="import-editor">
      {stage === "modeled"
        ? <ModeledCarousel key={reviewBatch} images={modeledImages} label={draft.name} className="modeled-carousel--review" imageClassName="import-editor__preview" imageProps={{ sizes: "(max-width: 640px) 100vw, 230px", breakpoints: [240, 480, 640] }} onImageViewed={markImageViewed} />
        : isCrop && sources.length > 1
          ? <SourcePhotoReview sources={sources} selectedId={sourceSelection} onSelect={setSourceSelection} isPair={job.metadata?.part === "shoes"} />
          : <img className="import-editor__preview" src={asset} alt={isCrop ? "Detected item crop" : "Extracted garment"} />}
      <fieldset className="import-fields item-edit-fields" disabled={busy}>
        <p className="import-editor__stage">{isCrop ? "Detected item" : isGarment ? "Garment image" : "Modeled image"}</p>
        {isCrop ? <p className="import-card__detail">{sources.length > 1 ? "Check every photo shows this item or matching pair. We’ll use all views to create its garment image." : "Check that this crop contains the complete intended item. Approving it starts the clean garment-image generation."}</p> : isGarment ? (
          <>
            <div className="import-field"><label htmlFor={`name-${job.id}`}>Name</label><input id={`name-${job.id}`} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></div>
            <div className="import-field"><label htmlFor={`part-${job.id}`}>Category</label><select id={`part-${job.id}`} value={draft.part} disabled={busy} onChange={(event) => setDraft({ ...draft, part: event.target.value })}>{PARTS.map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></div>
            <LayeringControls value={draft} onChange={setDraft} disabled={busy} />
            <div className="import-field"><label htmlFor={`primary-${job.id}`}>Primary color</label><div className="import-color-row"><input id={`primary-${job.id}`} type="color" value={primaryValid ? draft.color : "#000000"} onChange={(event) => setDraft({ ...draft, color: event.target.value })} /><input aria-label="Primary color hex" aria-invalid={!primaryValid} value={draft.color} onChange={(event) => setDraft({ ...draft, color: event.target.value })} /></div>{!primaryValid && <small className="import-field-error">Use a six-digit hex color, such as #d8d0c2.</small>}</div>
            <div className="import-field"><label htmlFor={`secondary-${job.id}`}>Secondary color <span>optional</span></label><input id={`secondary-${job.id}`} type="text" aria-invalid={!secondaryValid} placeholder="#hex or leave blank" value={draft.secondaryColor} onChange={(event) => setDraft({ ...draft, secondaryColor: event.target.value })} />{!secondaryValid && <small className="import-field-error">Use a six-digit hex color or leave this empty.</small>}</div>
            <div className="import-field"><label htmlFor={`tags-${job.id}`}>Details</label><input id={`tags-${job.id}`} value={draft.tags} placeholder="casual, cotton, striped" onChange={(event) => setDraft({ ...draft, tags: event.target.value })} /></div>
          </>
        ) : <p className="import-card__detail">{modeledImages.length > 1 ? "Review each look, then approve these photos to attach them to this piece. Regenerate with a more specific direction if needed." : "Approve this editorial photo to attach it to the new wardrobe piece, or regenerate it with a more specific direction."}</p>}
        {!isCrop && <div className="import-field import-regenerate-field">
          <label htmlFor={`regenerate-${job.id}-${stage}`}>Regeneration direction <span>optional</span></label>
          <textarea id={`regenerate-${job.id}-${stage}`} rows="3" value={regenPrompt} onChange={(event) => setRegenPrompt(event.target.value)} placeholder={isGarment ? "Example: preserve the original zipper and remove the retail tag" : "Example: use a quiet evening street and show the full garment"} />
        </div>}
        {needsMoreReview && <p className="import-card__detail" role="status">View both photos with the arrows before approving.</p>}
        <div className="import-actions">
          <button className="import-button" disabled={busy} onClick={() => onAction("reject")}><Trash size={14} /> Reject</button>
          {!isCrop && <button className="import-button" disabled={busy} onClick={() => onAction("regenerate", regenPrompt)}><ArrowCounterClockwise size={14} /> Regenerate</button>}
          <button className="import-button import-button--primary" disabled={busy || needsMoreReview || (isGarment && (!draft.name.trim() || !primaryValid || !secondaryValid))} onClick={() => onAction("approve", "", reviewedImageIds)}><Check size={14} weight="bold" /> {isCrop ? sources.length > 1 ? "Use these photos" : "Use crop" : "Approve"}</button>
        </div>
      </fieldset>
    </div>
  );
}

function CleanupEditor({ job, tolerance, setTolerance, busy, onPreview, onAccept }) {
  const stage = job.stages.garment;
  const contaminated = stage.cleanupDiagnostics?.contaminatedPixels;
  const previewTimer = useRef(null);
  useEffect(() => () => clearTimeout(previewTimer.current), [job.id, job.revision, busy]);
  const runNow = (action) => {
    clearTimeout(previewTimer.current);
    return action(tolerance);
  };
  const updateTolerance = (next) => {
    setTolerance(next);
    clearTimeout(previewTimer.current);
    previewTimer.current = setTimeout(() => onPreview(next), 300);
  };
  return (
    <div className="import-cleanup-editor">
      <p className="import-editor__stage">Background cleanup</p>
      <p className="import-card__detail">The generated garment is preserved below. Adjust the cleanup locally—this does not call the image model again.</p>
      <div className="import-cleanup-comparison">
        <figure><img src={stage.failedAssetUrl} alt="Generated garment on its chroma background" /><figcaption>Generated source</figcaption></figure>
        <figure><img src={stage.cleanupPreviewUrl || stage.failedAssetUrl} alt="Transparent garment cleanup preview" /><figcaption>{stage.cleanupPreviewUrl ? "Cleanup preview" : "Preview appears here"}</figcaption></figure>
      </div>
      <div className="import-field import-cleanup-strength">
        <label htmlFor={`cleanup-${job.id}`}>Cleanup strength <strong>{tolerance}</strong></label>
        <input id={`cleanup-${job.id}`} type="range" disabled={busy} min="18" max="110" step="2" value={tolerance} onChange={(event) => updateTolerance(Number(event.target.value))} />
        <div className="import-cleanup-scale"><span>Preserve more edge detail</span><span>Remove more background</span></div>
      </div>
      {Number.isFinite(contaminated) && <p className="import-card__detail">The automated check sees {contaminated.toLocaleString()} tinted edge {contaminated === 1 ? "pixel" : "pixels"}. If the preview looks clean, you can still use it.</p>}
      <div className="import-actions">
        <button className="import-button" disabled={busy} onClick={() => runNow(onPreview)}><ArrowCounterClockwise size={14} /> Preview cleanup</button>
        <button className="import-button import-button--primary" disabled={busy} onClick={() => runNow(onAccept)}><Check size={14} weight="bold" /> Use this cleanup</button>
      </div>
    </div>
  );
}

// Each job has at most one outstanding read. Slow responses can finish before
// the next timer starts. A mutation or removal disposes the timer and the read.
function watchJob(id, readJob, patchEntry) {
  const controller = new AbortController();
  const { signal } = controller;
  let delay = 900;
  let timer;
  async function poll() {
    if (signal.aborted) return;
    try {
      if (!await readJob(id, signal)) return;
      delay = 900;
    } catch (error) {
      if (signal.aborted) return;
      patchEntry(id, { pollError: error.message });
      delay = Math.min(15000, delay * 2);
    }
    if (!signal.aborted) timer = setTimeout(poll, delay);
  }
  timer = setTimeout(poll, delay);
  return () => { controller.abort(); clearTimeout(timer); };
}

function entryDraft({ job, edits }) {
  return { ...defaultDraft(job), ...edits };
}

// Store only fields the user changed, so a refreshed review can supply the rest.
function draftEdits(job, draft) {
  const saved = defaultDraft(job);
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== saved[key]));
}

export function WardrobeImportFlow({ onGarmentApproved, onModeledApproved, requestedJob, onRequestedJobConsumed, removedJobId }) {
  const inputRef = useRef(null);
  const [entries, setEntries] = useState([]);
  const [dragging, setDragging] = useState(false);
  const [open, setOpen] = useState(false);
  const [selectedReviewId, setSelectedReviewId] = useState(null);
  const [regrouping, setRegrouping] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(null);
  const [setup, setSetup] = useState(null);
  const [uploads, setUploads] = useState([]);
  const uploadSequence = useRef(0);
  const retryingUploads = useRef(new Set());
  const pending = useRef(new Map());
  const polls = useRef(new Map());
  const initialChanges = useRef(null);
  const previousCount = useRef(0);

  const stopPoll = useCallback((id) => {
    polls.current.get(id)?.();
    polls.current.delete(id);
  }, []);

  const patchEntry = useCallback((id, changes) => {
    setEntries((current) => current.map((entry) => entry.job.id === id ? { ...entry, ...changes } : entry));
  }, []);

  // Removing an entry also discards its draft, prompt, tolerance and pending work.
  const replaceJobs = useCallback((removed, additions = []) => {
    const affected = new Set([...removed, ...additions.map((job) => job.id)]);
    for (const id of affected) {
      initialChanges.current?.add(id);
      stopPoll(id);
      pending.current.get(id)?.abort();
      pending.current.delete(id);
    }
    setEntries((current) => [
      ...current.filter(({ job }) => !affected.has(job.id)),
      ...additions.map((job) => ({ job })),
    ]);
    setSelectedReviewId((id) => affected.has(id) ? null : id);
  }, [stopPoll]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const changed = new Set();
    initialChanges.current = changed;
    api(CONFIG_API, { signal })
      .then((config) => { if (!signal.aborted) setSetup(config); })
      .catch((failure) => { if (!signal.aborted) setSetup({ ready: false, error: failure.message }); });
    api(API, { signal }).then((storedJobs) => {
      if (signal.aborted) return;
      const initial = storedJobs.filter((job) => !changed.has(job.id) && !describeJob(job).terminal);
      setEntries((current) => [...initial.map((job) => ({ job })), ...current]);
    }).catch((failure) => { if (!signal.aborted) setError(failure.message); })
      .finally(() => { if (!signal.aborted) initialChanges.current = null; });
    return () => {
      controller.abort();
      for (const stop of polls.current.values()) stop();
      polls.current.clear();
      for (const request of pending.current.values()) request.abort();
      pending.current.clear();
    };
  }, []);

  useEffect(() => {
    if (removedJobId) replaceJobs([removedJobId]);
  }, [removedJobId, replaceJobs]);

  useEffect(() => {
    if (!requestedJob?.id) return;
    replaceJobs([], [requestedJob]);
    setSelectedReviewId(requestedJob.id);
    setError("");
    setNotice(null);
    setOpen(true);
    onRequestedJobConsumed?.();
  }, [requestedJob, onRequestedJobConsumed, replaceJobs]);

  useEffect(() => {
    if (previousCount.current && !entries.length && !uploads.length && !notice && !error) setOpen(false);
    previousCount.current = entries.length;
  }, [entries.length, uploads.length, notice, error]);

  const readJob = useCallback(async (id, signal) => {
    let job;
    try { job = await api(`${API}/${id}`, { signal }); }
    catch (failure) {
      if (signal.aborted) return false;
      if (failure.status !== 404) throw failure;
    }
    if (signal.aborted) return false;
    if (!job || describeJob(job).terminal) {
      replaceJobs([id]);
      return false;
    }
    patchEntry(id, { job, pollError: "" });
    return describeJob(job).processing;
  }, [patchEntry, replaceJobs]);

  useEffect(() => {
    const processing = new Set(entries.filter(({ job, busy }) => !busy && describeJob(job).processing).map(({ job }) => job.id));
    for (const id of polls.current.keys()) {
      if (!processing.has(id)) stopPoll(id);
    }
    for (const id of processing) {
      if (!polls.current.has(id)) polls.current.set(id, watchJob(id, readJob, patchEntry));
    }
  }, [entries, readJob, patchEntry, stopPoll]);

  const uploadBatch = useCallback(async (batch) => {
    const ids = new Set(batch.map((upload) => upload.id));
    const update = (status, error = "") => setUploads((current) => current.map((entry) => ids.has(entry.id) ? { ...entry, status, error } : entry));
    let sending = false;
    update("reading");
    try {
      const images = await prepareUploadImages(batch.map((upload) => upload.file));
      update("detecting");
      sending = true;
      const result = await api(API, { method: "POST", body: JSON.stringify({ images }) });
      const createdJobs = result.jobs || [result];
      if (!createdJobs.length && result.noClothingDetected) {
        setNotice({ tone: "complete", text: "No clothing detected", detail: `We couldn’t find a distinct wearable item in ${batch.map((upload) => upload.file.name).join(", ")}. Try a clearer or more tightly framed image.` });
      }
      if (createdJobs.length) replaceJobs([], createdJobs);
      setUploads((current) => current.filter((entry) => !ids.has(entry.id)));
    } catch (requestError) {
      // Browsers report a dropped connection as "Load failed" or "Failed to fetch", with no status.
      const dropped = sending && requestError.name === "TypeError";
      update("failed", requestError.status === 413 ? TOO_LARGE_MESSAGE
        : dropped ? "The connection to Wardrobe dropped before it finished. Check that you’re online, keep this page open, and retry."
        : requestError.message);
    }
  }, [replaceJobs]);

  const retryUpload = async (upload) => {
    if (retryingUploads.current.has(upload.batchId)) return;
    retryingUploads.current.add(upload.batchId);
    try { await uploadBatch(uploads.filter((entry) => entry.batchId === upload.batchId)); }
    finally { retryingUploads.current.delete(upload.batchId); }
  };

  const submitFiles = useCallback(async (files) => {
    if (!setup?.ready) { setOpen(true); return; }
    const images = [...files].filter((file) => file.type.startsWith("image/"));
    setDragging(false); setError(""); setNotice(null); setOpen(true);
    if (!images.length) { setError("Choose an image file to add clothes."); return; }
    if (images.length > 12) { setError("Choose up to 12 images together so we can match their views."); return; }
    const batchId = ++uploadSequence.current;
    const queued = images.map((file) => ({ id: ++uploadSequence.current, batchId, file, status: "queued", error: "" }));
    setUploads((current) => [...current, ...queued]);
    await uploadBatch(queued);
  }, [setup, uploadBatch]);

  useEffect(() => {
    let depth = 0;
    const onDragEnter = (event) => { if (![...event.dataTransfer.types].includes("Files")) return; event.preventDefault(); depth += 1; setDragging(true); };
    const onDragOver = (event) => { if ([...event.dataTransfer.types].includes("Files")) event.preventDefault(); };
    const onDragLeave = (event) => { event.preventDefault(); depth = Math.max(0, depth - 1); if (!depth) setDragging(false); };
    const onDrop = (event) => { event.preventDefault(); depth = 0; setDragging(false); submitFiles(event.dataTransfer.files); };
    const onPaste = (event) => { const files = [...event.clipboardData.files]; if (files.some((file) => file.type.startsWith("image/"))) { event.preventDefault(); submitFiles(files); } };
    window.addEventListener("dragenter", onDragEnter); window.addEventListener("dragover", onDragOver); window.addEventListener("dragleave", onDragLeave); window.addEventListener("drop", onDrop); window.addEventListener("paste", onPaste);
    return () => { window.removeEventListener("dragenter", onDragEnter); window.removeEventListener("dragover", onDragOver); window.removeEventListener("dragleave", onDragLeave); window.removeEventListener("drop", onDrop); window.removeEventListener("paste", onPaste); };
  }, [submitFiles]);

  const perform = async (entry, stage, action, data = {}) => {
    const { job } = entry;
    const { id } = job;
    if (pending.current.has(id) || pending.current.has("regroup")) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current.set(id, controller);
    stopPoll(id);
    patchEntry(id, { busy: true, pollError: "" });
    setError("");
    try {
      const body = { expectedRevision: job.revision, ...data };
      if (stage === "garment" && action === "approve") {
        const draft = entryDraft(entry);
        body.metadata = { ...draft, secondaryColor: draft.secondaryColor || null, tags: draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean) };
      }
      const deleting = action === "delete";
      const url = deleting ? `${API}/${id}` : `${API}/${id}/stages/${stage}/${action}`;
      const { storedItem, ...updated } = await api(url, { method: deleting ? "DELETE" : "POST", body: JSON.stringify(body), signal });
      if (signal.aborted) return;
      if (action === "approve" && stage !== "crop") {
        const notify = stage === "garment" ? onGarmentApproved : onModeledApproved;
        const item = storedItem || await api("/api/import/wardrobe", { signal })
          .then((records) => records.find((record) => record.id === `import-${id}`))
          .catch(() => null);
        if (signal.aborted) return;
        if (item) notify?.(item);
        else setError("The item was saved. Reload the wardrobe to see it.");
      }
      if (deleting || action === "reject" || (action === "approve" && stage === "modeled") || describeJob(updated).terminal) {
        replaceJobs([id]);
      } else {
        patchEntry(id, { job: updated, prompt: "", tolerance: undefined, ...(action === "approve" ? { edits: undefined } : {}) });
      }
    } catch (failure) {
      if (signal.aborted) return;
      if (action === "delete" && failure.status === 404) {
        replaceJobs([id]);
        return;
      }
      setError(failure.message);
      if (failure.status === 409 || failure.status === 404) {
        // Show the current review. Never replay an earlier decision on a new image.
        try { await readJob(id, signal); }
        catch (refreshError) { if (!signal.aborted) setError(refreshError.message); }
      }
    } finally {
      if (pending.current.get(id) === controller) {
        pending.current.delete(id);
        patchEntry(id, { busy: false });
      }
    }
  };

  const regroupReviews = async () => {
    if (pending.current.size || !regroupableJobs.length) return;
    const jobIds = regroupableJobs.map((job) => job.id);
    const controller = new AbortController();
    const { signal } = controller;
    pending.current.set("regroup", controller);
    setRegrouping(true);
    setError("");
    setNotice({ tone: "processing", text: "Matching source photos" });
    try {
      const result = await api(`${API}/regroup`, { method: "POST", body: JSON.stringify({ jobIds }), signal });
      if (signal.aborted) return;
      if (result.noClothingDetected) throw new Error("No clothing found. Your current reviews have been kept.");
      replaceJobs(result.replacedJobIds, result.jobs);
      setSelectedReviewId(result.jobs[0]?.id || null);
    } catch (failure) {
      if (signal.aborted) return;
      setError(failure.message);
      if (failure.status === 409) await Promise.allSettled(jobIds.map((id) => readJob(id, signal)));
    } finally {
      pending.current.delete("regroup");
      setRegrouping(false);
      setNotice(null);
    }
  };

  const jobs = entries.map(({ job }) => job);
  const cards = entries.map((entry) => ({ ...entry, status: describeEntry(entry) }));
  const latest = cards.at(-1);
  const active = latest?.job;
  const setupRequired = setup?.ready === false;
  const pendingUploads = uploads.filter((upload) => upload.status !== "failed");
  const activeUpload = pendingUploads.find((upload) => upload.status !== "queued") || pendingUploads[0];
  const uploadText = activeUpload ? describeUpload(activeUpload).label : "";
  const activeStatus = setupRequired ? { tone: "error", text: "Setup required" }
    : notice?.tone === "processing" ? notice
    : activeUpload ? { tone: "processing", text: `${uploadText}${pendingUploads.length > 1 ? ` · ${pendingUploads.length} images remaining` : ""}` }
    : uploads.length ? { tone: "error", text: "Upload needs attention" }
    : error ? { tone: "error", text: "Import needs attention" }
    : latest?.status || notice;
  const readyCount = cards.filter(({ status }) => status.reviewStage).length;
  const review = cards.find(({ job, status }) => job.id === selectedReviewId && (status.reviewStage || status.cleanup))
    || cards.find(({ status }) => status.reviewStage)
    || cards.find(({ status }) => status.cleanup)
    || latest;
  const reviewJob = review?.job;
  const reviewStage = review?.status.reviewStage;
  const regroupableJobs = getUntouchedReviewBatch(jobs, reviewJob);
  const busy = regrouping || entries.some((entry) => entry.busy);
  const hasImportActivity = Boolean(uploads.length || jobs.length || notice || error || setupRequired);

  return (
    <>
      <input ref={inputRef} type="file" accept="image/*" multiple hidden disabled={!setup?.ready} onChange={(event) => { submitFiles(event.target.files); event.target.value = ""; }} />
      <div className="import-drop-overlay" data-active={dragging && !setupRequired} aria-hidden={!dragging || setupRequired}><div className="import-drop-target is-over"><UploadSimple size={34} weight="light" /><h2>Drop clothing images</h2><p>A single garment or a photo of a full outfit works. Your wardrobe stays exactly where you left it.</p></div></div>
      <aside className={`import-tray${hasImportActivity ? " is-expanded" : ""}`} aria-label="Wardrobe imports">
        <button className="import-tray__button" type="button" onClick={() => setupRequired || hasImportActivity ? setOpen(true) : inputRef.current?.click()} aria-label={setupRequired ? "Open setup instructions" : hasImportActivity ? "Open import progress" : "Add clothes"}>{activeStatus?.tone === "processing" ? <SpinnerGap size={19} className="import-spinner" /> : activeStatus?.tone === "error" ? <WarningCircle size={19} /> : readyCount ? <span>{readyCount}</span> : notice ? <X size={18} /> : <Plus size={19} />}</button>
        <div className="import-tray__actions">{active && <img className="import-tray__preview" src={active.stages?.garment?.assetUrl || active.stages?.garment?.failedAssetUrl || active.stages?.crop?.assetUrl || active.originalAssetUrl} alt="" />}<span className="import-tray__label" role="status">{activeStatus?.text || "Add clothes"}</span>{!setupRequired && <button className="import-icon-button" type="button" onClick={() => inputRef.current?.click()} aria-label="Choose images"><UploadSimple size={17} /></button>}</div>
      </aside>
      <div className="import-popover-backdrop" data-open={open} onMouseDown={(event) => event.target === event.currentTarget && setOpen(false)}>
        <section className="import-popover" role="dialog" aria-modal="true" aria-labelledby="import-title">
          <header className="import-popover__header"><div><p className="import-popover__eyebrow">Wardrobe import</p><h2 className="import-popover__title" id="import-title">{regrouping ? "Matching source photos" : activeUpload ? "Finding clothing" : readyCount ? `${readyCount} ready for review` : activeStatus?.tone === "error" ? "Import needs attention" : jobs.length ? "Preparing new pieces" : notice?.text || "Add to your wardrobe"}</h2></div><button className="import-icon-button" type="button" onClick={() => setOpen(false)} aria-label="Close import progress"><X size={20} /></button></header>
          {uploads.length > 0 && <div className="import-upload-list" aria-label="Image uploads">
            {uploads.map((upload) => <article className="import-upload" key={upload.id}>
              {upload.status === "failed" ? <WarningCircle size={22} /> : <SpinnerGap size={22} className="import-spinner" />}
              <div className="import-card__body"><h3 className="import-card__title">{upload.file.name}</h3>
                <p className="import-card__detail" role={upload.status === "failed" ? "alert" : "status"}>{describeUpload(upload).detail}</p>
              </div>
              {upload.status === "failed" && <div className="import-card__actions"><button className="import-button" onClick={() => retryUpload(upload)}><ArrowCounterClockwise size={14} /> Retry upload</button><button className="import-icon-button" aria-label={`Dismiss failed upload ${upload.file.name}`} onClick={() => setUploads((current) => current.filter((entry) => entry.id !== upload.id))}><X size={16} /></button></div>}
            </article>)}
          </div>}
          {!jobs.length && !uploads.length ? setupRequired ? <div className="import-drop-target import-setup-warning"><WarningCircle size={30} /><h2>Setup required</h2><p>Add your OpenAI API key to <code>.env</code> and a PNG reference photo of yourself at <code>{setup.modelReference || "data/model-reference.png"}</code>, then restart the app.</p></div> : <div className="import-drop-target"><UploadSimple size={28} /><h2>{notice ? "Try another image" : "Choose or paste an image"}</h2><p>{notice?.detail || "We’ll isolate each clothing item, suggest its details, and hold everything for your approval."}</p><button className="import-button import-button--primary" disabled={!setup?.ready} onClick={() => { setNotice(null); inputRef.current?.click(); }}>Choose images</button></div> : jobs.length > 0 ? (
            <>
              <div className={`import-progress${activeStatus?.tone === "processing" ? " is-indeterminate" : " is-reviewing"}`}>
                <div className="import-progress__meta"><span>{activeStatus?.text}</span><span>{jobs.length} {jobs.length === 1 ? "item" : "items"}</span></div>
                {activeStatus?.tone === "processing" && <div className="import-progress__track"><div className="import-progress__bar" /></div>}
              </div>
              {reviewStage ? <ReviewEditor
                key={`${reviewJob.id}:${reviewJob.revision}`}
                job={reviewJob} stage={reviewStage} draft={entryDraft(review)}
                setDraft={(draft) => patchEntry(reviewJob.id, { edits: draftEdits(reviewJob, draft) })}
                regenPrompt={review.prompt || ""} setRegenPrompt={(prompt) => patchEntry(reviewJob.id, { prompt })}
                busy={review.busy || regrouping}
                onAction={(action, prompt, reviewedImageIds) => perform(review, reviewStage, action, action === "regenerate" ? { prompt }
                  : action === "approve" && reviewStage === "modeled" ? { reviewedImageIds } : {})}
              /> : review?.status.cleanup ? <CleanupEditor
                key={reviewJob.id}
                job={reviewJob} tolerance={review.tolerance ?? reviewJob.stages.garment.cleanupTolerance ?? 46}
                setTolerance={(tolerance) => patchEntry(reviewJob.id, { tolerance })}
                busy={review.busy || regrouping}
                onPreview={(tolerance) => perform(review, "garment", "cleanup-preview", { tolerance })}
                onAccept={(tolerance) => perform(review, "garment", "cleanup-accept", { tolerance })}
              /> : null}
              <div className="import-card-list">{cards.map((entry) => {
                const { job, status } = entry;
                const itemName = entry.edits?.name || job.metadata?.name || "New piece";
                return <article className={`import-card is-${status.tone}${reviewJob?.id === job.id ? " is-selected" : ""}`} key={job.id}>
                  <img className="import-card__image" src={job.stages?.garment?.assetUrl || job.stages?.garment?.failedAssetUrl || job.stages?.crop?.assetUrl || job.originalAssetUrl} alt="" />
                  <div className="import-card__body">
                    <h3 className="import-card__title">{itemName}</h3>
                    <p className="import-card__detail import-card__detail--status" data-tone={status.tone}>{status.detail || status.text}</p>
                    {job.sourceImages?.length > 1 && <p className="import-card__detail">{job.sourceImages.length} source photos</p>}
                  </div>
                  <div className="import-card__actions">
                    {status.reviewStage && <button className="import-icon-button" onClick={() => { setSelectedReviewId(job.id); setOpen(true); }} aria-label={`Review ${itemName}`}><Check size={17} /></button>}
                    {status.failedStage && status.failedStage !== "crop" && <button className="import-button import-card__retry" disabled={entry.busy || regrouping} onClick={() => perform(entry, status.failedStage, "regenerate", { prompt: "" })}><ArrowCounterClockwise size={14} /> Retry</button>}
                    <button className="import-icon-button import-card__delete" disabled={entry.busy || regrouping} onClick={() => perform(entry, null, "delete")} aria-label={`Delete ${itemName} from import queue`}><Trash size={16} /></button>
                  </div>
                </article>;
              })}</div>
              <div className="import-actions">{regroupableJobs.length > 0 && <button className="import-button" disabled={busy || pendingUploads.length > 0} onClick={regroupReviews}>{regrouping ? <SpinnerGap size={14} className="import-spinner" /> : <ArrowCounterClockwise size={14} />} Review this upload again</button>}<button className="import-button" onClick={() => inputRef.current?.click()}><Plus size={14} /> Add another</button></div>
            </>
          ) : null}
          {notice && (jobs.length > 0 || uploads.length > 0) && <p className="import-status" role="status">{notice.detail || notice.text}</p>}
          {error && <p className="import-status is-error" role="alert">{error}</p>}
        </section>
      </div>
    </>
  );
}
