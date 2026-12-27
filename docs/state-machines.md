# Wardrobe state machines

**Approving a cutout adds the piece to the wardrobe.** Modeled photos arrive later. A piece can have a saved catalog entry, an active generation job and unsaved changes in the editor at the same time. Rejecting the modeled photos leaves the saved piece intact.

## Which ID to use

| Action | Identity | Owner |
| --- | --- | --- |
| Retry an upload | Browser batch and file IDs, kept in memory | [Import tray](../src/import-flow.jsx) |
| Review the same upload again | Server `batchId` and complete `batchJobIds` | [Batch preparation](../scripts/import-batch.mjs) |
| Approve, reject, regenerate, clean up, edit or delete a review | Job ID and displayed `revision` | [HTTP handlers](../scripts/import-job-api.mjs) and [transitions](../scripts/import-transitions.mjs) |
| Commit a worker result | Job ID, stage and `runId` | [Generation worker](../scripts/import-generation.mjs) |
| Change a catalog entry | Item or outfit ID, under the wardrobe lock | [Import store](../scripts/import-store.mjs) and [photo API](../scripts/photo-feedback-api.mjs) |
| Rate, regenerate or undo a photo | Kind, target ID, wearing mode and version ID | [Photo history](../scripts/photo-history.mjs) |

Job IDs can recur. For example, deleting a pending layer look and requesting another uses the same garment ID twice. A job revision protects a human decision. A run ID protects a worker write. A photo version identifies the exact image receiving feedback.

## 1. Upload and batch replacement

The tray moves each file through `queued → reading → detecting`. A request contains 1 to 12 images. A failed upload stays available for retry until dismissed or the page reloads. Retry sends the remaining members of that batch together. Success clears the files and returns a no-clothing notice or up to 64 jobs, one per detected piece.

**Review this upload again** is available while every original member remains in crop review with both later stages pending. [The tray](../src/import-review.js) checks eligibility. The server checks the complete batch before analysis and again under sorted job locks before moving directories.

```mermaid
flowchart TD
  A["Untouched reviews"] --> B["Analyze saved photos"]
  B -->|"Empty or failed"| A
  B -->|"Detections"| C["Stage new reviews"]
  C -->|"Batch changed"| K["Keep current jobs"]
  C -->|"Still untouched"| D["Journal plan and archive old jobs"]
  D --> E["Publish new jobs"]
  D -->|"Move fails"| R["Attempt rollback"]
  E -->|"Move fails"| R
  R -->|"Restored"| A
  R -->|"Incomplete"| J["Preserve staging for recovery"]
```

The first job holds any unmatched normalized PNGs privately alongside the detected views. Regroup uses the original photo indices, so shared views are read once and a completely missed photo gets another chance. Older batches can only supply the sources they saved. Batches without membership records need a new upload.

[Publication](../scripts/import-review-transaction.mjs) and job listing share an index lock. Listing never deletes jobs. A journal records the planned moves in `import-staging/<batch>/publication.json`. On startup a completed swap stands. An incomplete swap restores the old reviews and preserves staged inputs. If a review is missing, duplicated or changed, recovery stops startup and names the batch. Inspect staging, jobs and the matching archive before trying to resolve it.

## 2. Import stages

[describeJob](../src/import-review.js) derives the current phase from the first unapproved stage. The job stays `active` until modeled approval. [transitionJob](../scripts/import-transitions.mjs) checks the requested action and returns the next snapshot. The API persists that snapshot before scheduling work.

```mermaid
flowchart TD
  C["Crop review"] -->|"Approve"| G["Generate cutout"]
  G -->|"Success"| R["Garment review"]
  G -->|"Failure"| F["Garment failed"]
  F -->|"Retry"| G
  F -->|"Accept local cleanup"| R
  R -->|"Regenerate"| G
  R -->|"Approve"| S["Save cutout in library"]
  S --> M["Generate modeled looks"]
  X["Existing piece"] -->|"Missing looks"| M
  M -->|"Failure"| E["Modeled failed"]
  E -->|"Retry"| M
  M -->|"Success"| V["Modeled review"]
  V -->|"Regenerate"| M
  V -->|"Approve"| P["Attach looks and remove job"]
```

| Event | Guard and effect |
| --- | --- |
| Review action | Send the displayed `revision` as `expectedRevision`. A stale or missing revision returns 409. The tray fetches the latest state, preserves edited fields and requires another explicit decision. |
| Approve garment | Submit `metadata` with approval in one request. The response includes `storedItem` after the cutout is saved. A caught publication error restores review. |
| Regenerate | Only the current garment or modeled stage in review or failure can retry. A new attempt clears stale source, cleanup and preview fields. |
| Preview or accept cleanup | Requires a failed garment with a saved source. [Local cleanup](../scripts/import-images.mjs) leaves preview in failure and returns an accepted cleanup to review without a model call. |
| Approve modeled photos | Check the approved garment, generation source, current layering and exact ordered modes. A pair also requires both `reviewedImageIds`. Store the looks, return `storedItem` and remove the job. |
| Reject or remove from queue | Remove the job, request cancellation of active work and retain the catalog entry. An already submitted provider request may still incur a charge. |
| Delete the wardrobe item | Archive the garment and its images before removing the job and catalog entry. Keep shared files and all affected outfits. |

### Restart policy

| Persisted snapshot | Recovery |
| --- | --- |
| Awaiting review or already failed | Keep it available. Old jobs receive a revision. |
| Approved predecessor with pending successor | Recover the older format as queued work. If the cutout was approved before the catalog write, finish publication first. |
| `queued` | Assign a fresh run ID and start work. |
| `processing` | Mark the attempt failed and show Retry. The previous provider request may have been billed. |
| `complete` | Finish catalog publication or recognize the saved approval marker, then remove the job. A failed publication returns to review. |
| Rejected | Finish removal. |

The worker verifies its run ID under the job lock before starting, publishing files or recording a failure. An old worker cannot fill a recreated job. Individual job locks are in memory. Run one Wardrobe API process against a data directory. The web app and command-line importer share a separate [filesystem lock](../scripts/library-store.mjs) for the catalog.

## 3. Catalog and wearing modes

The web flow uses `import-<job ID>`. The [command-line importer](../.agents/skills/import-clothes/scripts/import-to-wardrobe.mjs) derives a stable ID from cutout bytes. Reimporting the same cutout updates that entry. Metadata-only imports keep its images. Browser-local deletion markers apply only to local pieces, so imported IDs can be reused.

[Layering](../src/wardrobe-model.js) is independent of category. Manual choices survive AI reclassification. Category changes can hide [the toggle](../src/LayeringControls.jsx) without clearing its value. The gallery shows the expected modes that have saved images.

- A non-layerable piece expects `default`. Legacy `modeledImage` supplies that mode.
- A layerable piece expects `default` followed by `layer`. Turning layering off can hide a saved layer without deleting it.
- Creating missing looks reuses an active import or starts with crop and garment approved. The worker skips retained modes. Approval keeps their latest catalog versions.

## 4. Regeneration, feedback and Undo

Generating a missing look uses import review. [Regenerating an existing photo](../scripts/photo-feedback-api.mjs) replaces one mode automatically after validation. An outfit uses only `default`.

```mermaid
flowchart TD
  A["Active version A"] -->|"Expected version matches"| G["Generating from A"]
  G -->|"Provider error or interrupted owner"| F["Job failed"]
  G -->|"Invalid or stale output"| H["Archive inactive result"]
  H --> F
  F -->|"Retry from current version"| G
  G -->|"Valid and current"| B["Activate B with Undo"]
  B -->|"Undo within 60 seconds"| A
  B -->|"Deadline passes"| K["B stays active"]
```

The wardrobe lock precedes the history lock. Model requests run outside these locks. Publication checks the current catalog source for the selected mode, the history base version and the generation job. A newer CLI replacement wins. Changes to a sibling mode alone do not invalidate the result.

[History](../scripts/photo-history.mjs) records a pending activation before swapping the catalog URL. On refresh or startup the catalog resolves whether the swap completed. Undo requires the expected active version, no ongoing regeneration and a deadline strictly in the future. Both files survive Undo. Feedback belongs to a specific version. Selecting the current rating clears the rating and comment.

Web import previews are archived as pending until review. Rejected, replaced and abandoned results stay inactive. A failed cleanup after publication can leave a duplicate local file. See [image history for agents](image-history-for-agents.md) for the CLI archive contract.

### Deleted items and archived outfits

Under the job and wardrobe locks, [the import store](../scripts/import-store.mjs) saves a snapshot in `photo-history/index.json` under `archivedItems`. The cutout, thumbnail and every saved modeled mode use immutable history URLs. An unsuccessful backup leaves the catalog entry in place. Only unshared imported copies are cleaned up after removal.

The [outfit API](../scripts/photo-feedback-api.mjs) compares unique garment IDs with the active library each time it lists outfits. A missing ID uses its latest snapshot, falling back to legacy photo metadata or the ID alone. Reimporting that ID clears its warning. An incomplete outfit can receive feedback but cannot regenerate.

`POST /api/import/outfits/:id/archive` rechecks that pieces are missing and that neither Shuffle nor regeneration is running. It saves the full look and immutable version in an archive event before removing the outfit from the active manifest. The manifest determines visibility even after interruption. [Archive tests](../tests/outfit-archive.test.mjs) cover multiple deletions, shared files, reimport, restart and failure recovery.

## 5. Outfit shuffling

The gallery posts to `/api/import/outfits/shuffle` and polls the same URL for progress. [Shuffle](../scripts/outfit-shuffle.mjs) records one batch in photo history. A second request while it is generating returns 409. Outfit regeneration and Shuffle cannot run together.

The [planner](../scripts/outfit-planner.mjs) uses up to 24 recent reviews of each rating from the active versions of current and archived looks. Unrated looks only count toward previous combinations. The first prompt includes up to 120 prior combinations. Local validation checks every known accepted set of garment IDs, regardless of order or name, before any image request. When six unseen combinations of tops, bottoms and optional outer layers are available, changing only shoes or accessories cannot qualify a look. A second planning request can replace invalid or repeated suggestions.

Each returned photo is archived while the old gallery stays visible. Before publication, the worker rechecks the collection, selected garment records and cutout bytes under the wardrobe lock. It reads the latest likes and publishes the six new outfits followed by those likes in one manifest write. If interrupted, startup checks that all six staged IDs and image URLs are present in the manifest. A completed swap stands. An incomplete batch stays inactive and needs an explicit retry.

## 6. Browser state and regression tests

| Owner | Behavior | Coverage |
| --- | --- | --- |
| [Import tray](../src/import-flow.jsx) | Each entry owns its draft edits, prompt, tolerance and pending command. One poll per processing job, with backoff on transient failures. A 404 or wardrobe deletion removes the entry and cancels outstanding reads. | [Queue and conflict tests](../tests/import-upload-feedback.test.mjs) |
| [Item editor](../src/App.jsx) | Local edits survive a photo-only refresh. Saving adopts normalized metadata. Closing while dirty requires Save or Cancel. Escape cancels sampling first. | [Editor tests](../tests/item-editor.test.mjs) |
| [Carousel](../src/ModeledCarousel.jsx) | A successful image load records the view for the displayed revision. A pair requires both views. | [Approval and recovery tests](../tests/import-lifecycle.test.mjs) |
| [Photo controls](../src/PhotoActions.jsx) | Slow reads finish before another poll begins. A version change closes the dialog. The timer stops at Undo expiry. | [Control tests](../tests/photo-actions.test.mjs) and [publication tests](../tests/photo-regeneration.test.mjs) |
| [Outfit gallery](../src/OutfitGallery.jsx) | Reopening resumes Shuffle progress. Successful publication refreshes the list. Closing the viewer stops photo polling. | [Gallery tests](../tests/outfit-gallery.test.mjs), [planning tests](../tests/outfit-planner.test.mjs) and [shuffle tests](../tests/outfit-shuffle.test.mjs) |

Run `npm run check` for the Node suite and production build. The [grouping tests](../tests/import-grouping.test.mjs) cover missed inputs and sibling eligibility. [Transaction tests](../tests/import-review-transaction.test.mjs) simulate interruption at each directory move. Fixtures use temporary data and mocked providers.
