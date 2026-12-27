import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { publishImportReviews, recoverImportReviews } from "../scripts/import-review-transaction.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-review-transaction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = { jobsDir: path.join(root, "jobs"), stagingDir: path.join(root, "staging"), archiveDir: path.join(root, "archive") };
  for (const [directory, ids] of [[directories.jobsDir, ["old-a", "old-b"]], [directories.stagingDir, ["new-a", "new-b"]]]) {
    for (const id of ids) { await mkdir(path.join(directory, id), { recursive: true }); await writeFile(path.join(directory, id, "photo.png"), id); }
  }
  return { ...directories, jobs: [{ id: "new-a" }, { id: "new-b" }], replacementIds: ["old-a", "old-b"], checkReplacements: async () => {}, withJobLock: (_id, operation) => operation() };
}
const failure = () => Object.assign(new Error("Injected Windows rename failure"), { code: "EPERM" });

test("a publication failure restores every previous review", async (t) => {
  const f = await fixture(t);
  await assert.rejects(publishImportReviews({ ...f, move: async (from, to) => {
    if (from === path.join(f.stagingDir, "new-b")) throw failure();
    await rename(from, to);
  } }));
  assert.deepEqual((await readdir(f.jobsDir)).sort(), ["old-a", "old-b"]);
  assert.deepEqual((await readdir(f.stagingDir)).sort(), ["new-a", "new-b"]);
});

test("failed unpublication does not prevent restoring every old review", async (t) => {
  const f = await fixture(t);
  await assert.rejects(publishImportReviews({ ...f, move: async (from, to) => {
    if (from === path.join(f.stagingDir, "new-b") || from === path.join(f.jobsDir, "new-a")) throw failure();
    await rename(from, to);
  } }), (error) => error.status === 503 && error.preserveReviewStaging === true);
  assert.deepEqual((await readdir(f.jobsDir)).sort(), ["new-a", "old-a", "old-b"]);
  const journal = JSON.parse(await readFile(path.join(f.stagingDir, "recovery.json"), "utf8"));
  assert.deepEqual(journal.recoveryErrors, [{ action: "unpublish", id: "new-a", code: "EPERM" }]);
  assert.equal(await readFile(path.join(f.stagingDir, "new-b/photo.png"), "utf8"), "new-b");
});

test("one failed archive restoration does not skip the remaining reviews", async (t) => {
  const f = await fixture(t);
  await assert.rejects(publishImportReviews({ ...f, move: async (from, to) => {
    if (from === path.join(f.stagingDir, "new-b") || from === path.join(f.archiveDir, "old-a")) throw failure();
    await rename(from, to);
  } }), (error) => error.preserveReviewStaging === true);
  assert.equal(await readFile(path.join(f.jobsDir, "old-b/photo.png"), "utf8"), "old-b");
  assert.equal(await readFile(path.join(f.archiveDir, "old-a/photo.png"), "utf8"), "old-a");
  assert.equal(JSON.parse(await readFile(path.join(f.stagingDir, "recovery.json"), "utf8")).recoveryErrors[0].action, "restore");
});

// Capture the publisher's actual pre-move journal and reconstruct a process
// exit at any rename boundary without starting or killing a server.
async function interrupted(t, moves, replace = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wardrobe-swap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const batchId = randomUUID();
  const jobsDir = path.join(root, "jobs");
  const stagingDir = path.join(root, "import-staging", batchId);
  const archiveDir = path.join(root, "import-review-archive", batchId);
  const journal = path.join(stagingDir, "publication.json");
  const newIds = [randomUUID(), randomUUID()];
  const oldIds = replace ? [randomUUID(), randomUUID()] : [];
  await mkdir(jobsDir);
  for (const [dir, batch, ids] of [[stagingDir, batchId, newIds], [jobsDir, randomUUID(), oldIds]]) {
    for (const id of ids) {
      await mkdir(path.join(dir, id), { recursive: true });
      const stages = { crop: { status: "review" }, garment: { status: "pending" }, modeled: { status: "pending" } };
      await writeFile(path.join(dir, id, "job.json"), JSON.stringify({ id, batchId: batch, batchJobIds: ids, status: "active", stages }));
    }
  }
  let plan;
  await publishImportReviews({
    jobsDir, stagingDir, archiveDir, jobs: newIds.map((id) => ({ id })), replacementIds: oldIds,
    checkReplacements: async () => {}, withJobLock: (_id, run) => run(),
    move: async (from, to) => {
      plan ??= await readFile(journal, "utf8");
      if (moves-- > 0) await rename(from, to);
    },
  });
  await assert.rejects(readFile(journal), { code: "ENOENT" });
  await writeFile(journal, plan);
  return { root, jobsDir, stagingDir, archiveDir, journal, newIds, oldIds };
}

for (const moves of [0, 1, 2, 3, 4]) {
  test(`startup recovers a review swap after ${moves} of 4 directory moves`, async (t) => {
    const f = await interrupted(t, moves);
    await recoverImportReviews(f.root);
    await recoverImportReviews(f.root);
    const committed = moves === 4;
    assert.deepEqual((await readdir(f.jobsDir)).sort(), (committed ? f.newIds : f.oldIds).sort());
    assert.deepEqual((await readdir(f.archiveDir)).sort(), committed ? f.oldIds.sort() : []);
    assert.deepEqual((await readdir(f.stagingDir)).sort(), committed ? [] : f.newIds.sort());
  });
}

test("partial first publication returns to staging without touching unrelated or legacy files", async (t) => {
  const f = await interrupted(t, 1, false);
  const legacy = path.join(f.root, "import-staging", randomUUID());
  await mkdir(legacy);
  await writeFile(path.join(legacy, "recovery.json"), "legacy");
  await writeFile(path.join(legacy, "publication.json.tmp"), "partial");
  await writeFile(path.join(f.jobsDir, "unrelated"), "unchanged");
  await recoverImportReviews(f.root);
  assert.deepEqual(await readdir(f.jobsDir), ["unrelated"]);
  assert.deepEqual((await readdir(f.stagingDir)).sort(), f.newIds.sort());
  assert.equal(await readFile(path.join(legacy, "recovery.json"), "utf8"), "legacy");
  assert.equal(await readFile(path.join(legacy, "publication.json.tmp"), "utf8"), "partial");
});

for (const problem of ["duplicate", "missing", "changed", "invalid ID", "overlap"]) {
  test(`recovery preserves the entire interrupted swap on ${problem} input`, async (t) => {
    const f = await interrupted(t, 3);
    const archived = path.join(f.archiveDir, f.oldIds[1]);
    if (problem === "duplicate") await mkdir(path.join(f.jobsDir, f.oldIds[1]));
    if (problem === "missing") await rename(archived, path.join(f.root, "missing"));
    if (problem === "changed") {
      const job = JSON.parse(await readFile(path.join(archived, "job.json"), "utf8"));
      job.stages.crop.status = "approved";
      await writeFile(path.join(archived, "job.json"), JSON.stringify(job));
    }
    if (problem === "invalid ID" || problem === "overlap") {
      const plan = JSON.parse(await readFile(f.journal, "utf8"));
      plan.replacementIds[1] = problem === "invalid ID" ? "../jobs" : f.newIds[0];
      await writeFile(f.journal, JSON.stringify(plan));
    }
    const snapshot = () => Promise.all([f.stagingDir, f.jobsDir, f.archiveDir].map((dir) => readdir(dir)));
    const before = await snapshot();
    await assert.rejects(recoverImportReviews(f.root), { status: 503, preserveReviewStaging: true });
    assert.deepEqual(await snapshot(), before);
  });
}
