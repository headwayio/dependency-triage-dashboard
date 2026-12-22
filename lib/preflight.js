"use strict";
const { randomUUID, createHash } = require("node:crypto");
const { runOrThrow } = require("./exec");
const Workflow = require("./workflow");

function fingerprint(repo) {
  return createHash("sha256").update(Workflow.planKey(repo)).digest("hex");
}

// Keep the reviewed git tree local until the operator explicitly publishes it.
// A job id is reusable across restarts, so require a unique review id as well.
function waitForReview(job, data, notify, timeout = 30 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    job.review = { ...data, id, expiresAt: Date.now() + timeout };
    const timer = setTimeout(() => finish(false, "Review expired. No changes pushed."), timeout);
    function finish(publish, reason) {
      clearTimeout(timer);
      delete job.review;
      delete job.decide;
      if (publish) resolve();
      else reject(new Error(reason || "Local changes discarded. Nothing published."));
    }
    job.decide = finish;
    notify(id);
  });
}

async function checkStagedUpdate(dir, notes, review) {
  const git = async (...args) => (await runOrThrow("git", ["-C", dir, ...args])).stdout.trimEnd();
  const tree = await git("write-tree");
  const base = await git("rev-parse", "HEAD");
  const files = (await git("diff", "--cached", "--name-only")).split("\n");
  const diff = await git("diff", "--cached", "--no-ext-diff", "--no-color");
  const manifest = files.some(name => !/(?:\.lock|package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum)$/.test(name));
  const overrides = /^\+.*(?:overrides|resolutions|ignore[_-]?advisories|skip_checks)/mi.test(diff);
  await review({ base, files, manifest, overrides, notes, diff });
  if (tree !== await git("write-tree") || base !== await git("rev-parse", "HEAD"))
    throw new Error("The checkout changed during review. Prepare the update again.");
  const remote = await git("ls-remote", "origin", "HEAD");
  if (remote.split(/\s+/)[0] !== base)
    throw new Error("The default branch moved during review. Prepare the update again.");
}

module.exports = { fingerprint, waitForReview, checkStagedUpdate };
