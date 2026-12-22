#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const gh = require("./lib/github");
const state = require("./lib/state");
const settingsStore = require("./lib/settings");
const { createUpdatePR, miseRubyBundle } = require("./lib/updater");
const { packageChanges } = require("./lib/overlap");
const { outcome } = require("./lib/outcomes");
const { ledger, snapshot, compare } = require("./lib/remediation");
const Workflow = require("./lib/workflow");
const { fingerprint, waitForReview } = require("./lib/preflight");
const { buildClientEmail, buildNotice } = require("./lib/email");
const { run } = require("./lib/exec");
const ci = require("./lib/ci");
const dependabot = require("./lib/dependabot");
const { createFixSession } = require("./lib/fixer");
const { createConstraintBumpPR } = require("./lib/bumper");
const { createUnblockPR, createMajorUpgradePRs, dedupeMajors, majorsNeedingPR } = require("./lib/upgrader");
const { createRollupPR, createRebasePR } = require("./lib/rollup");
const { createStackPRs, createSequencePlan } = require("./lib/consolidate");
const reviews = require("./lib/reviews");
const eol = require("./lib/eol");
const protection = require("./lib/protection");
const stateSync = require("./lib/statesync");
const signoff = require("./lib/signoff");

// ---- Config -----------------------------------------------------------------
const ROOT = __dirname;
// Pull the state repo (if configured) first: config.json may live in it.
stateSync.start(ROOT);
const createdLocalFiles = bootstrapLocalFiles();
const config = loadConfig();
const remediation = ledger(stateSync.status().dir || ROOT, stateSync.touched);
function installedRubies() {
  const dir = path.join(require("node:os").homedir(),".local/share/mise/installs/ruby");
  try {
    return fs.readdirSync(dir).filter(v=>/^\d+\.\d+\.\d+$/.test(v) && miseRubyBundle(v))
      .sort((a,b)=>b.localeCompare(a,"en",{numeric:true}));
  } catch { return []; }
}
// Allow the local service to retain its runtime kill switches across restarts.
if (process.env.TRIAGE_PAUSE_AUTOFIX === "1") config.autoFixCI = false;
if (process.env.TRIAGE_PAUSE_EOL === "1") config.autoUpgradeEOL = false;
const HOST = process.env.HOST || config.host || "127.0.0.1";
const PORT = Number(process.env.PORT || config.port || 8787);

// First-run bootstrap: for every `*.example.*` template at the repo root, create the
// real (git-ignored) file if it doesn't exist yet — so a fresh clone starts with a
// working config + empty state files and no manual `cp` step. Existing files are
// never touched. Returns the list of filenames created (for the startup banner).
function bootstrapLocalFiles() {
  const created = [];
  let entries;
  try {
    entries = fs.readdirSync(ROOT);
  } catch {
    return created;
  }
  for (const name of entries) {
    const target = name.replace(/\.example\./, ".");
    if (target === name) continue; // not a *.example.* template
    const dest = path.join(ROOT, target);
    if (fs.existsSync(dest)) continue; // never overwrite the user's file
    try {
      fs.copyFileSync(path.join(ROOT, name), dest);
      created.push(target);
    } catch {
      /* best-effort: a read-only FS just falls back to in-memory defaults */
    }
  }
  return created;
}

function loadConfig() {
  const defaults = {
    org: "", // set your GitHub org/user in config.json (see config.example.json)
    host: "127.0.0.1",
    port: 8787,
    workDir: ".work",
    branchPrefix: "dependency-updates/soc2",
    draftPRs: true,
    closeObsoletePRs: true, // a no-change re-check closes any now-obsolete tool update PR
    nudgeDependabotOnClear: true, // ...and asks Dependabot to re-evaluate/close its superseded PRs
    minimizeMajorBumps: true, // hold back advisories whose only fix is a major bump (opt in manually)
    alertState: "open",
    includeRepos: [],
    excludeRepos: [],
    autoInstallRuby: true,
    autoInstallNode: true,
    autoInstallGo: true,
    autoInstallPhp: true,
    emailHourlyRate: 200,
    npm: { force: false },
    autoFixCI: false, // when true, auto-launch a headless Claude fix on a failing PR
    mergeMethod: "squash", // Merge button: squash | merge | rebase — falls back to whatever the repo allows
    deleteBranchOnMerge: true, // delete the PR's head branch after a dashboard merge
    ciPollSeconds: 10,
    maxConcurrentFixes: 1,
    claudeFix: { permissionMode: "auto", timeoutMinutes: 12, maxAttemptsPerSha: 2, maxAttemptsPerRepo: 4 },
    browserSignoff: false, // when true, run a repo's bin/signoff-browser on each tool PR head
    signoffPgPort: 55433, // private Postgres for signoff runs (Unix socket only, never TCP)
    autoUpgradeEOL: false, // when true, auto-open a runtime-upgrade PR for EOL runtimes
    eolPollHours: 12,
    autoFixGemConstraints: false, // when true, a blocked gem auto-opens a constraint-bump PR
    claudeBump: { permissionMode: "auto", timeoutMinutes: 20 },
    allowedHosts: [], // extra hostnames trusted like localhost, e.g. a `tailscale serve` name
    stateRepo: "", // optional git repo holding the (symlinked) state files; synced on startup + after saves
    stateSyncSeconds: 30, // wait this long after the last save before committing + pushing
    dismissToken: "", // optional dedicated token for the Dismiss-on-GitHub calls only
                      // (fine-grained PAT with "Dependabot alerts: Read and write").
                      // Falls back to env DISMISS_GH_TOKEN, then to gh's normal auth.
    // SOC 2 branch-protection ruleset applied via the Protect-branch action.
    protection: {
      rulesetName: "SOC 2 — protected default branch",
      requiredApprovals: 1,
      dismissStaleReviews: true,
      requireConversationResolution: true,
      blockForcePush: true,
      restrictDeletion: true,
      requireCodeOwnerReview: false,
      allowAdminBypass: false, // strict: even admins must open a reviewed PR
    },
  };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
    return {
      ...defaults,
      ...raw,
      npm: { ...defaults.npm, ...(raw.npm || {}) },
      claudeFix: { ...defaults.claudeFix, ...(raw.claudeFix || {}) },
      claudeBump: { ...defaults.claudeBump, ...(raw.claudeBump || {}) },
      protection: { ...defaults.protection, ...(raw.protection || {}) },
      // Exact hostnames only: a stray string here must not become a substring match.
      allowedHosts: Array.isArray(raw.allowedHosts) ? raw.allowedHosts.map((h) => String(h).toLowerCase()) : [],
    };
  } catch {
    return defaults;
  }
}

// Resolve the optional dedicated token for the Dismiss-on-GitHub calls, in order:
// env DISMISS_GH_TOKEN → gitignored `.dismiss-token` file → config.dismissToken.
// The env var and the untracked file keep the secret OUT of tracked config.json.
function resolveDismissToken() {
  if (process.env.DISMISS_GH_TOKEN) return process.env.DISMISS_GH_TOKEN.trim();
  try {
    const t = fs.readFileSync(path.join(ROOT, ".dismiss-token"), "utf8").trim();
    if (t) return t;
  } catch {
    /* no file */
  }
  return (config.dismissToken || "").trim() || null;
}

// Optional dedicated token for repo DELETION (env DELETE_GH_TOKEN → gitignored
// `.delete-token`). Deleting needs `delete_repo` (classic) / Administration:write
// (fine-grained), which the gh token usually lacks — so a separate, deliberate token,
// kept out of tracked config. Returns null to fall back to gh's normal auth.
function resolveDeleteToken() {
  if (process.env.DELETE_GH_TOKEN) return process.env.DELETE_GH_TOKEN.trim();
  try {
    const t = fs.readFileSync(path.join(ROOT, ".delete-token"), "utf8").trim();
    if (t) return t;
  } catch {
    /* no file */
  }
  return null;
}

// ---- Tiny state -------------------------------------------------------------
let modelCache = null; // last buildModel() result
let protectionCache = null; // { repoName: { protected, via, ourId } } — branch-protection status

// Check branch protection for a given list of {name, nameWithOwner, defaultBranch}
// (concurrency-capped), merging results into protectionCache by repo name. Incremental:
// only re-checks an entry when missing or `force`. Used for both the alert model and
// the (bounded) needs-compliance set, so we never check all 342 repos.
async function checkProtectionFor(repos, force) {
  protectionCache = protectionCache || {};
  const todo = repos.filter((r) => force || !(r.name in protectionCache));
  for (let i = 0; i < todo.length; i += 8) {
    await Promise.all(
      todo.slice(i, i + 8).map(async (r) => {
        try {
          protectionCache[r.name] = await protection.checkProtection(r.nameWithOwner, r.defaultBranch, config.protection.rulesetName);
        } catch {
          protectionCache[r.name] = { protected: null };
        }
      })
    );
  }
  return protectionCache;
}

// Branch-protection status for the alert model's repos (the existing per-card badges).
// Computed lazily (the client polls it), so the main scan stays fast.
async function pollProtection(force) {
  if (!modelCache) return protectionCache;
  await checkProtectionFor(modelCache.repos.filter(r => !r.archived && (r.pending || r.classification === "maintained")), force);
  for (const r of modelCache.repos) if (protectionCache[r.name]) r.protected = protectionCache[r.name].protected;
  return protectionCache;
}

// --- SOC 2 compliance inventory ---------------------------------------------
let orgReposCache = null;
let orgReposAt = 0;
async function getOrgRepos(force) {
  if (orgReposCache && !force && Date.now() - orgReposAt < 5 * 60 * 1000) return orgReposCache;
  orgReposCache = await gh.listOrgRepos(config.org);
  orgReposAt = Date.now();
  return orgReposCache;
}
let archivedReposCache = null;
let archivedReposAt = 0;
async function getArchivedOrgRepos(force) {
  if (archivedReposCache && !force && Date.now() - archivedReposAt < 5 * 60 * 1000) return archivedReposCache;
  archivedReposCache = await gh.listOrgRepos(config.org, { archived: true });
  archivedReposAt = Date.now();
  return archivedReposCache;
}

const TWO_YEARS_MS = 2 * 365 * 24 * 3600 * 1000;
function isDormant(pushedAt) {
  return pushedAt ? Date.parse(pushedAt) < Date.now() - TWO_YEARS_MS : false;
}

// Dependency-graph + gem/published enrichment for the inventory. Scoped to the repos
// worth assessing — active (non-dormant) OR in-scope — so it stays a ~60-repo scan,
// not all 342. Computed in the background and cached (1h); the client re-polls to fill
// in the columns. dependents are inverted from the scanned set, so a repo gets credit
// for any active depender even if the repo itself isn't in the scan.
let complianceEnrichCache = null;
let complianceEnrichAt = 0;
let complianceEnrichRunning = false;
async function enrichCompliance(orgRepos, force) {
  if (complianceEnrichCache && !force && Date.now() - complianceEnrichAt < 3600000) return complianceEnrichCache;
  if (complianceEnrichRunning) return complianceEnrichCache;
  complianceEnrichRunning = true;
  try {
    const cls = state.classificationMap();
    const overrides = state.scopeOverrideMap();
    const inScope = (n) => (overrides[n] ? overrides[n].scope === "in" : cls[n] === "maintained");
    const set = orgRepos.filter((r) => !isDormant(r.pushedAt) || inScope(r.name));
    const work = set.map((r) => ({ name: r.name }));
    await gh.enrichComplianceRepos(config.org, work);
    // Dependabot health: one org-level policy read, then a pure-local verdict per repo.
    // Visibility comes from the full org listing (not just the scanned subset), since the
    // git dep is usually a gem repo nobody would scan on its own.
    const access = await dependabot.fetchAccess(config.org);
    const visByName = new Map(orgRepos.map((r) => [r.name, r.visibility]));
    const dependents = {};
    for (const r of work) for (const dep of r.dependsOnOrg || []) (dependents[dep] = dependents[dep] || []).push(r.name);
    const out = {};
    const now = Date.now();
    for (const r of work) {
      out[r.name] = {
        isGem: r.isGem,
        published: r.published,
        dependsOnOrg: r.dependsOnOrg,
        dependabot: dependabot.verdict(
          dependabot.assess(r.gitDeps, access, (n) => visByName.get(n)),
          dependabot.staleEcosystems(r.dependabotConfig, r.dependabotRuns, now)
        ),
      };
    }
    // Only now, and only for the repos that came back stale, ask why. The staleness check
    // says an ecosystem went quiet but not what silenced it, and the commonest answer —
    // its open PRs are at `open-pull-requests-limit` — needs one extra listing per repo.
    // Scoping it to the flagged set keeps that proportional to the problem, not the org.
    for (const r of work) {
      const v = out[r.name].dependabot;
      if (!(v.stale || []).length) continue;
      const counts = await dependabot.fetchPrCounts(config.org, r.name);
      v.stale = dependabot.annotateStaleCause(v.stale, r.dependabotConfig, counts);
    }
    for (const name of Object.keys(dependents)) {
      out[name] = out[name] || {};
      out[name].dependents = dependents[name];
    }
    complianceEnrichCache = out;
    complianceEnrichAt = Date.now();
  } finally {
    complianceEnrichRunning = false;
  }
  return complianceEnrichCache;
}

// ---- Background update jobs -------------------------------------------------
// Each "open update PR" is a managed background job. createUpdatePR spawns
// gh/git/bundle/npm as CHILD PROCESSES (real OS-level parallelism — Node's
// single JS thread only orchestrates I/O and never blocks on the heavy work).
// A queue caps how many run at once, and a single global event stream
// (/api/events) fans progress out to the browser — so the UI survives reloads
// and isn't throttled by the browser's ~6-connections-per-host limit.
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_UPDATES || config.maxConcurrentUpdates || 3);
const jobs = new Map(); // jobId -> job
const eventClients = new Set(); // attached /api/events response streams
let jobSeq = 0;
let runningCount = 0;

function broadcast(evt) {
  const line = JSON.stringify(evt) + "\n";
  for (const res of eventClients) {
    try {
      res.write(line);
    } catch {
      /* client gone; req 'close' will prune it */
    }
  }
}

function jobEmit(job, type, data) {
  const evt = { jobId: job.id, repo: job.repo, type, ...data };
  job.log.push(evt);
  broadcast(evt);
}

// Merge one newly-opened PR into a repo's cached model so a reload (which reads the
// cache, not the live event stream) shows it in Pending with its title + head branch,
// independent of GitHub's PR-search index catching up. Idempotent on url.
function persistOpenPR(model, { url, title, branch }, draft) {
  if (!model || !url) return;
  model.pending = true;
  model.openPRs = model.openPRs || [];
  if (model.openPRs.some((p) => p.url === url)) return;
  const num = (url.match(/\/pull\/(\d+)/) || [])[1];
  model.openPRs.push({ number: num ? Number(num) : null, url, draft: !!draft, title: title || "", headRefName: branch || null });
}

function findActiveJob(repoName) {
  for (const j of jobs.values()) {
    if (j.repo === repoName && (j.status === "queued" || j.status === "running")) return j;
  }
  return null;
}

// Ignore suppresses new work. A PR that already exists stays visible so it
// can be closed or otherwise resolved deliberately. Never close it on a tracking change.
function ignored(repo) {
  const current = modelCache?.repos.find(r => r.name === repo.name);
  return (current || repo).classification === "ignored";
}

function requireTracked(repo) {
  if (ignored(repo)) fail(409, "This repository is ignored. Resume tracking in Inventory & compliance first.");
}

function stopQueuedWork(name) {
  for (const job of jobs.values()) {
    if (job.repo !== name) continue;
    if (job.review) job.decide(false, "Repository ignored. Nothing published.");
    if (job.status !== "queued") continue;
    job.status = "error";
    job.endedAt = Date.now();
    job.error = "Skipped because the repository is now ignored.";
    jobEmit(job, "error", { message: job.error, kind: job.kind });
  }
}

/** Start (or return the existing) background update job. `upgrade` (optional)
 *  turns it into a runtime-upgrade job that also bumps an EOL runtime pin. */
function startUpdateJob(repoModel, upgrade, planKey, fallbackRuby) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `${upgrade ? "upgrade" : "job"}-${++jobSeq}`,
    kind: upgrade ? "upgrade" : "update",
    repo: repoModel.name,
    model: repoModel,
    upgrade: upgrade || null,
    planKey, fallbackRuby, existingPR:!!repoModel.pending,
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null,
    endedAt: null,
    log: [],
    result: null,
    error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: job.kind });
  jobEmit(job, "log", {
    line: upgrade
      ? `⏳ Queued runtime upgrade — ${upgrade.id} ${upgrade.from} → ${upgrade.to}…`
      : "⏳ Queued — waiting for a free update slot…",
    level: upgrade ? "warn" : "info",
  });
  pumpQueue();
  return job;
}

/** Start a constraint-bump job: a headless Claude session that raises a gem's
 *  blocking gemspec constraints and opens a draft PR. */
function startBumpJob(repoModel, blocked) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `bump-${++jobSeq}`,
    kind: "bump",
    repo: repoModel.name,
    model: repoModel,
    blocked: blocked || [],
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null,
    endedAt: null,
    log: [],
    result: null,
    error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "bump" });
  jobEmit(job, "log", { line: `⏳ Queued constraint bump — raising ${(blocked || []).length} blocking constraint(s)…`, level: "warn" });
  pumpQueue();
  return job;
}

/** Start an UNBLOCK job: one high-effort headless Claude session that raises the
 *  manifest/parent constraints capping same-major security patches, then opens one PR. */
function startUnblockJob(repoModel, blocked) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `unblock-${++jobSeq}`,
    kind: "unblock",
    repo: repoModel.name,
    model: repoModel,
    blocked: blocked || [],
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null, endedAt: null, log: [], result: null, error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "unblock" });
  jobEmit(job, "log", { line: `⏳ Queued — unblocking ${(blocked || []).length} constraint-capped patch(es) (max effort)…`, level: "warn" });
  pumpQueue();
  return job;
}

/** Start a MAJOR-upgrade job: one high-effort headless session + PR PER package, so
 *  each breaking upgrade is isolated and independently reviewable. */
function startMajorUpgradeJob(repoModel, packages) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `major-${++jobSeq}`,
    kind: "major",
    repo: repoModel.name,
    model: repoModel,
    packages: packages || [],
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null, endedAt: null, log: [], result: null, error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "major" });
  jobEmit(job, "log", { line: `⏳ Queued — ${(packages || []).length} major upgrade(s), one PR each (max effort)…`, level: "warn" });
  pumpQueue();
  return job;
}

/** Start a ROLLUP job: one high-effort headless session that merges a stack of approved
 *  PRs onto a single release branch, regenerates the lockfiles, and tests — then the
 *  dashboard opens ONE release PR and closes the originals in favor of it. */
function startRollupJob(repoModel, prs) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `rollup-${++jobSeq}`,
    kind: "rollup",
    repo: repoModel.name,
    model: repoModel,
    prs: prs || [],
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null, endedAt: null, log: [], result: null, error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "rollup" });
  jobEmit(job, "log", { line: `⏳ Queued — consolidating ${(prs || []).length} PR(s) into one release PR (max effort)…`, level: "warn" });
  pumpQueue();
  return job;
}

/** Start a REBASE job: a headless Claude session that merges the base into one open PR
 *  branch, regenerates lockfiles, resolves conflicts, and pushes. Edits an existing PR. */
function startRebaseJob(repoModel, number, branch) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `rebase-${++jobSeq}`,
    kind: "rebase",
    repo: repoModel.name,
    model: repoModel,
    number,
    branch,
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null, endedAt: null, log: [], result: null, error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "rebase" });
  jobEmit(job, "log", { line: `⏳ Queued — rebasing PR #${number} onto its base…`, level: "warn" });
  pumpQueue();
  return job;
}

/** Start a CONSOLIDATE job (strategy "stack" | "sequence"): resolve a set of conflicting
 *  same-base dependency PRs into an ordered, non-colliding form. "stack" rewrites the
 *  branches + retargets PR bases (headless session); "sequence" only records the ordering
 *  and comments (fast, no session — the CI poller auto-rebases on blocker merge). */
function startConsolidateJob(repoModel, strategy, cluster) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const prs = cluster.prs || [];
  const job = {
    id: `${strategy}-${++jobSeq}`,
    kind: strategy, // "stack" | "sequence"
    repo: repoModel.name,
    model: repoModel,
    prs,
    base: cluster.base,
    lock: cluster.lock,
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null, endedAt: null, log: [], result: null, error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: strategy });
  const verb = strategy === "stack" ? "stacking" : "sequencing";
  jobEmit(job, "log", { line: `⏳ Queued — ${verb} ${prs.length} PR(s) that collide on ${cluster.lock || "the lockfile"}…`, level: "warn" });
  pumpQueue();
  return job;
}

/** Start a REVIEW job: a headless Claude session that addresses the selected review
 *  threads on one PR, pushes, then replies-to + resolves each. */
function startReviewJob(repoModel, number, threadIds) {
  const existing = findActiveJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `review-${++jobSeq}`,
    kind: "review",
    repo: repoModel.name,
    model: repoModel,
    number,
    threadIds: threadIds || [],
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null, endedAt: null, log: [], result: null, error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "review" });
  jobEmit(job, "log", { line: `⏳ Queued — addressing ${(threadIds || []).length} review comment(s) on PR #${number}…`, level: "warn" });
  pumpQueue();
  return job;
}

/** A blocked gem (a gemspec constraint caps a dep below its patch) auto-opens a
 *  constraint-bump PR when enabled — the actionable remediation chosen for blocked
 *  gems. Deduped by advisory signature so it never re-fires for the same set. */
function maybeAutoBump(model) {
  if (!config.autoFixGemConstraints || ignored(model)) return;
  const d = model.disposition;
  if (!d || d.state !== "blocked") return;
  if (model.pending || findActiveJob(model.name)) return;
  const sig = state.dispositionSig(model.packages);
  if (state.bumpAttempted(model.name, sig)) return;
  state.recordBump(model.name, sig);
  startBumpJob(model, d.blocked || []);
}

/** Promote queued jobs into running while there's free capacity. Fix and signoff jobs
 *  have dedicated workers and must never go through the update runner. */
function pumpQueue() {
  for (const job of jobs.values()) {
    if (runningCount >= MAX_CONCURRENT) break;
    if (job.status === "queued" && !["fix", "signoff"].includes(job.kind)) runJob(job);
  }
}

function runJob(job) {
  job.status = "running";
  job.startedAt = Date.now();
  runningCount++;
  jobEmit(job, "status", { status: "running", kind: job.kind });
  (async () => {
    try {
      const emit = (type, data) => {
        // Incremental PR (major fan-out streams one per major as it opens): persist it
        // into the cache now so a mid-run reload shows it without waiting for `done`.
        if (type === "pr" && data) persistOpenPR(job.model, { url: data.prUrl, title: data.title, branch: data.branch }, config.draftPRs);
        jobEmit(job, type, { ...data, kind: job.kind });
      };
      const result =
        job.kind === "bump"
          ? await createConstraintBumpPR({ config, repo: job.model, blocked: job.blocked, emit })
          : job.kind === "unblock"
            ? await createUnblockPR({ config, repo: job.model, blocked: job.blocked, emit })
            : job.kind === "major"
              ? await createMajorUpgradePRs({ config, repo: job.model, packages: job.packages, emit })
              : job.kind === "rollup"
                ? await createRollupPR({ config, repo: job.model, prs: job.prs, emit })
                : job.kind === "stack"
                  ? await createStackPRs({ config, repo: job.model, prs: job.prs, base: job.base, lock: job.lock, emit })
                  : job.kind === "sequence"
                    ? await createSequencePlan({ config, repo: job.model, prs: job.prs, base: job.base, lock: job.lock, emit })
                : job.kind === "rebase"
                  ? await createRebasePR({ config, repo: job.model, number: job.number, branch: job.branch, emit })
                  : job.kind === "review"
                    ? await reviews.createAddressReviewPR({ config, repo: job.model, number: job.number, threadIds: job.threadIds, emit })
                    : await createUpdatePR({
                        config, repo: job.model, emit, upgrade: job.upgrade, fallbackRuby: job.fallbackRuby,
                        review: job.planKey ? data => waitForReview(job, data, reviewId => {
                          jobEmit(job, "status", { status: "running", kind: job.kind, reviewId });
                        }) : null,
                      });
      job.result = result;
      job.status = "done";
      // Reflect newly-opened PR(s) in the cached model immediately so a reload
      // (which reads the cache) keeps the repo in Pending, independent of GitHub's
      // PR-search index catching up. Merge (don't clobber) so a runtime upgrade,
      // a major-upgrade fan-out (prUrls[]), and a dependency-update PR can coexist.
      // Reflect every newly-opened PR in the cached model — carrying title + head branch
      // so a reload shows them before the next full Refresh re-runs fetchToolPRs. Major
      // fan-outs already streamed each PR via "pr" events (persistOpenPR is idempotent on
      // url), so this also backfills a single-PR job and anything that slipped a reconnect.
      if (result && result.prUrl) persistOpenPR(job.model, { url: result.prUrl, title: result.title, branch: result.branch }, config.draftPRs);
      for (const p of (result && result.prs) || []) persistOpenPR(job.model, { url: p.url, title: p.title, branch: p.branch }, config.draftPRs);
      for (const url of (result && result.prUrls) || []) persistOpenPR(job.model, { url }, config.draftPRs);
      // A no-change re-check may have closed an obsolete update PR — drop it from the
      // cached model so the repo leaves Pending on the next reload (no full re-scan).
      if (result && result.closedPRs && result.closedPRs.length) {
        const closed = new Set(result.closedPRs);
        if (job.model.openPRs) job.model.openPRs = job.model.openPRs.filter((p) => !closed.has(p.url));
        job.model.pending = !!(job.model.openPRs && job.model.openPRs.length);
      }
      // Persist a gem's verdict (covered | blocked) so the card routes to the Covered
      // tab / constraint-bump flow on the next reload without re-running.
      if (result && result.disposition) {
        const sig = state.dispositionSig(job.model.packages);
        job.model.disposition = state.recordDisposition(job.model.name, { ...result.disposition, sig });
        if (!job.planKey) maybeAutoBump(job.model); // blocked gem → auto-open a constraint-bump PR (if enabled)
      }
      // Persist the run's blocked survivors (advisories a manifest constraint caps
      // below their patched floor) so the card surfaces them on the next reload.
      // An update job always reports `blocked` (possibly empty → clears any stale list).
      if (result && Array.isArray(result.blocked)) {
        const sig = state.blockedSig(job.model.packages);
        state.recordBlocked(job.model.name, result.blocked, sig);
        job.model.blocked = result.blocked.length ? result.blocked : null;
      }
      // A no-change run re-fetched this repo's alerts in place (result.refreshed). The
      // served model is alert-driven — a repo with 0 open alerts and no in-flight PR is
      // exactly what buildModel would exclude — so drop it from the cache to match a full
      // Refresh and keep a reload consistent with the live card update.
      if (result && result.refreshed && modelCache && job.model.counts && job.model.counts.total === 0 && !job.model.pending) {
        const i = modelCache.repos.indexOf(job.model);
        if (i >= 0) modelCache.repos.splice(i, 1);
      }
    } catch (e) {
      job.error = e.message;
      job.status = "error";
      jobEmit(job, "error", { message: e.message, kind: job.kind });
    } finally {
      job.endedAt = Date.now();
      runningCount--;
      jobEmit(job, "status", { status: job.status, kind: job.kind });
      archiveJob(job);
      pruneJobs();
      pumpQueue();
    }
  })();
}

// Archive a finished headless session's log so the dashboard can show what a run did AFTER
// it completes (the live job is pruned). Persisted to disk via state.js and retained until
// the associated PR merges/closes (see state.pruneSessions + pruneSessionHistory below).
function archiveJob(job) {
  if (!job || !job.repo) return;
  state.recordSession(job.repo, {
    id: job.id, outcome:outcome(job),
    kind: job.kind,
    number: job.number || (job.pr && job.pr.number) || null,
    prUrl: (job.result && (job.result.prUrl || (job.result.prs && job.result.prs[0] && job.result.prs[0].url))) || (job.pr && job.pr.url) || null,
    status: job.status,
    error: job.error || null,
    startedAt: job.startedAt || null,
    endedAt: job.endedAt || null,
    // Keep only the renderable events the client log understands; cap so one chatty run
    // can't balloon the store.
    lines: (job.log || []).filter((e) => ["log", "step", "error", "done"].includes(e.type)).slice(-400),
  });
}

// Drop session logs whose PR has merged/closed — derive the open-PR set per repo from the
// current model and hand it to state.pruneSessions. Guard on a populated model so a cold
// cache can't prune everything prematurely. Called after a full model rebuild.
function pruneSessionHistory() {
  if (!modelCache || !modelCache.repos) return;
  const openByRepo = {};
  for (const r of modelCache.repos) {
    openByRepo[r.name] = new Set((r.openPRs || []).map((p) => p.number).filter((n) => n != null));
  }
  state.pruneSessions(openByRepo);
}

/** Keep only the 50 most recent finished jobs so memory stays bounded. */
function pruneJobs() {
  const finished = [...jobs.values()]
    .filter((j) => j.status === "done" || j.status === "error")
    .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
  while (finished.length > 50) jobs.delete(finished.shift().id);
}

// Heartbeat so idle /api/events connections aren't dropped, and dead ones get pruned.
setInterval(() => broadcast({ type: "ping" }), 25000).unref();

// ---- CI status + autonomous fix jobs ----------------------------------------
// Poll each pending PR's CI. When one is failing (and we're under the per-commit
// attempt cap), launch a headless Claude session to fix it & push — a "fix" job
// that rides the same event stream as update jobs, gated by config.autoFixCI.
const ciStatus = new Map(); // repo -> { state, headSha, failing, checks, at }
let fixRunning = 0;

function activeFixJob(repoName) {
  for (const j of jobs.values()) {
    if (j.kind === "fix" && j.repo === repoName && (j.status === "queued" || j.status === "running")) return j;
  }
  return null;
}

function startFixJob(repoModel, pr, prStatus, failingLogs) {
  const existing = activeFixJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `fix-${++jobSeq}`,
    kind: "fix",
    repo: repoModel.name,
    model: repoModel,
    pr,
    branch: pr.headRefName,
    prStatus,
    failingLogs,
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null,
    endedAt: null,
    log: [],
    error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "fix" });
  jobEmit(job, "log", { line: `⏳ Queued CI-fix for PR #${pr.number} — ${prStatus.failing.length} failing check(s)…`, level: "warn" });
  pumpFixQueue();
  return job;
}

function pumpFixQueue() {
  const max = Number(config.maxConcurrentFixes || 1);
  for (const job of jobs.values()) {
    if (fixRunning >= max) break;
    if (job.kind === "fix" && job.status === "queued") runFixJob(job);
  }
}

function runFixJob(job) {
  job.status = "running";
  job.startedAt = Date.now();
  fixRunning++;
  // Record the attempt up front so a crash/loop can't re-fire on the same commit.
  state.recordFixAttempt(job.repo, job.prStatus.headSha);
  jobEmit(job, "status", { status: "running", kind: "fix" });
  (async () => {
    try {
      await createFixSession({
        config,
        repo: job.model,
        pr: job.pr,
        branch: job.branch,
        prStatus: job.prStatus,
        failingLogs: job.failingLogs,
        emit: (type, data) => jobEmit(job, type, { ...data, kind: "fix" }),
      });
      job.status = "done";
    } catch (e) {
      job.status = "error";
      jobEmit(job, "error", { message: e.message, kind: "fix" });
    } finally {
      job.endedAt = Date.now();
      fixRunning--;
      jobEmit(job, "status", { status: job.status, kind: "fix" });
      archiveJob(job);
      pruneJobs();
      pumpFixQueue();
    }
  })();
}

// ---- Browser signoff ----------------------------------------------------------
// For repos that gate merging on a signoff/browser status (they carry bin/signoff-browser),
// run the signoff on each tool PR's head commit so the PR the tool opened can actually
// merge. Started from pollCI; one run at a time. See lib/signoff.js.
let signoffRunning = 0;
const signoffCapability = new Map(); // nwo -> { capable, at }
const SIGNOFF_CAPABILITY_TTL = 3600 * 1000;

/** Whether the repo carries the signoff script on its default branch (cached for an hour). */
async function signoffCapable(nwo) {
  const hit = signoffCapability.get(nwo);
  if (hit && Date.now() - hit.at < SIGNOFF_CAPABILITY_TTL) return hit.capable;
  const res = await run("gh", ["api", `repos/${nwo}/contents/${signoff.SCRIPT}`, "--jq", ".type"]);
  const capable = res.code === 0 && res.stdout.trim() === "file";
  signoffCapability.set(nwo, { capable, at: Date.now() });
  return capable;
}

function activeSignoffJob(repoName) {
  for (const j of jobs.values()) {
    if (j.kind === "signoff" && j.repo === repoName && (j.status === "queued" || j.status === "running")) return j;
  }
  return null;
}

function startSignoffJob(repoModel, pr, sha, branch) {
  const existing = activeSignoffJob(repoModel.name);
  if (existing) return existing;
  const job = {
    id: `signoff-${++jobSeq}`,
    kind: "signoff",
    repo: repoModel.name,
    model: repoModel,
    pr,
    number: pr.number,
    sha,
    branch,
    status: "queued",
    queuedAt: Date.now(),
    startedAt: null,
    endedAt: null,
    log: [],
    error: null,
  };
  jobs.set(job.id, job);
  jobEmit(job, "status", { status: "queued", kind: "signoff" });
  jobEmit(job, "log", { line: `⏳ Queued browser signoff for PR #${pr.number} at ${sha.slice(0, 8)}…`, level: "info" });
  pumpSignoffQueue();
  return job;
}

function pumpSignoffQueue() {
  for (const job of jobs.values()) {
    if (signoffRunning >= 1) break;
    if (job.kind === "signoff" && job.status === "queued") runSignoffJob(job);
  }
}

function runSignoffJob(job) {
  job.status = "running";
  job.startedAt = Date.now();
  signoffRunning++;
  jobEmit(job, "status", { status: "running", kind: "signoff" });
  (async () => {
    try {
      const emit = (type, data) => jobEmit(job, type, { ...data, kind: "signoff" });
      await signoff.runSignoff({ config, repo: job.model, branch: job.branch, sha: job.sha, emit });
      state.recordSignoffAttempt(job.repo, job.sha, "signed");
      job.pr.signoff = "SUCCESS";
      job.status = "done";
      jobEmit(job, "done", { kind: "signoff", prUrl: job.pr.url });
    } catch (e) {
      // A moved branch or busy test ports isn't a failed signoff — the next poll retries.
      if (!e.retryLater) state.recordSignoffAttempt(job.repo, job.sha, "failed");
      job.status = "error";
      jobEmit(job, "error", { message: e.message, kind: "signoff" });
    } finally {
      job.endedAt = Date.now();
      signoffRunning--;
      jobEmit(job, "status", { status: job.status, kind: "signoff" });
      archiveJob(job);
      pruneJobs();
      pumpSignoffQueue();
    }
  })();
}

async function prBranch(nwo, number) {
  const res = await run("gh", ["pr", "view", String(number), "--repo", nwo, "--json", "headRefName", "--jq", ".headRefName"]);
  return res.code === 0 ? res.stdout.trim() : null;
}

// Re-fetch a repo's open tool PRs fresh and find the largest cluster that WILL collide on
// merge: ≥2 non-draft, not-changes-requested PRs sharing a base branch AND a lockfile
// basename. Authoritative (re-queried, not from the cache) since we're about to rewrite
// branches. Returns { base, lock, prs:[{number,url,title,headRefName,createdAt}] } or null.
async function computeConsolidationCluster(nwo) {
  const out = await run("gh", ["pr", "list", "--repo", nwo, "--state", "open",
    "--json", "number,url,title,headRefName,baseRefName,createdAt,isDraft,reviewDecision,files"]);
  let prs = [];
  try { prs = JSON.parse(out.stdout.trim() || "[]"); } catch { prs = []; }
  const cands = prs.filter((p) =>
    p.headRefName && gh.isToolBranch(p.headRefName, config.branchPrefix) &&
    !String(p.headRefName).startsWith("release/deps-") && // a release rollup isn't a consolidation input
    !p.isDraft && p.reviewDecision !== "CHANGES_REQUESTED");
  // Bucket by base + lockfile basename; the biggest bucket with ≥2 PRs is the cluster to fix.
  const buckets = new Map();
  for (const p of cands) {
    const base = p.baseRefName || "main";
    for (const lock of gh.prLockfiles(p.files)) {
      const key = `${base} ${lock}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(p);
    }
  }
  let best = null;
  for (const [key, list] of buckets) {
    const uniq = [...new Map(list.map((p) => [p.number, p])).values()];
    if (uniq.length >= 2 && (!best || uniq.length > best.prs.length)) {
      const [base, lock] = key.split(" ");
      best = { base, lock, prs: uniq.map((p) => ({ number: p.number, url: p.url, title: p.title, headRefName: p.headRefName, createdAt: p.createdAt })) };
    }
  }
  // Default merge order = FIFO (oldest first = bottom of stack / front of sequence), ties by
  // number. The consolidate endpoint overrides this with the user's drag-chosen order.
  if (best) best.prs.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || a.number - b.number);
  return best;
}

const STATE_RANK = { failing: 3, pending: 2, none: 1, unknown: 0, passing: 0 };

function shouldStartSignoffFor(r, st) {
  return signoff.shouldStartSignoff({
    enabled: config.browserSignoff,
    capable: true, // checked last (it can hit the API); see signoffCapable
    headSha: st.headSha,
    awaitingFix: !!(
      config.autoFixCI &&
      st.state === "failing" &&
      st.failing.some(f => f.name !== signoff.CONTEXT && f.conclusion !== "CANCELLED") &&
      state.fixAttemptCount(r.name, st.headSha) < (config.claudeFix.maxAttemptsPerSha || 2) &&
      state.fixTotalForRepo(r.name) < (config.claudeFix.maxAttemptsPerRepo || 4)
    ),
    checks: st.checks,
    attempted: !!state.signoffAttempt(r.name, st.headSha),
    busy: !!findActiveJob(r.name),
  });
}

let ciCheckedAt = null, ciProblem = "", pollingCI;
async function pollCI() {
  if (!modelCache) return;
  if (!pollingCI) pollingCI = checkCI().then(()=>{
    const pending = modelCache.repos.filter(r=>!r.archived && r.pending).flatMap(r=>r.openPRs || []);
    const incomplete = pending.filter(p=>!p.ci || p.ci.error);
    if (!incomplete.length) ciCheckedAt = Date.now();
    ciProblem = incomplete.length ? `Could not verify checks on ${incomplete.length} of ${pending.length} PRs.` : "";
  }).catch(err=>{ ciProblem="CI refresh failed. "+err.message; throw err; }).finally(()=>{pollingCI=null;});
  return pollingCI;
}
async function checkCI() {
  if (!modelCache) return;
  // Release the fix budget for any repo with no open tool PR left: the work either merged
  // or was closed, so the fix→new-SHA→fail chain the per-repo cap guards against has
  // ended. This is the COMMON success path and the all-green sweep below can't see it —
  // that one only walks repos with open PRs, so a fix whose PR merged leaves its attempts
  // on the books forever, and enough of those silently cap a repo for a reason that no
  // longer exists. Runs before the early return, since "nothing pending" is exactly the
  // case that needs it.
  for (const r of modelCache.repos) {
    if (r.archived || (r.pending && (r.openPRs || []).length)) continue;
    if (activeFixJob(r.name)) continue; // mid-flight — its attempt still counts
    const cleared = state.clearFixAttempts(r.name);
    if (cleared) console.log(`  ${r.name}: no open tool PR — released the fix budget (${cleared} record(s) cleared).`);
  }
  const pending = modelCache.repos.filter((r) => !r.archived && r.pending && (r.openPRs || []).length);
  if (!pending.length) return;
  // Fetch every pending PR's review + CI state in ONE GraphQL call so the poll cost is
  // one request per cycle, not one `gh pr view` per PR — what makes a fast cadence safe.
  const items = [];
  for (const r of pending) for (const pr of r.openPRs) if (pr && pr.number) items.push({ r, pr, nwo: `${config.org}/${r.name}`, number: pr.number });
  let statuses = await ci.fetchPRStatusBatch(items.map((x) => ({ nwo: x.nwo, number: x.number })));
  if (!statuses) {
    // Total GraphQL failure — fall back to per-PR so a transient error doesn't freeze
    // every badge for this cycle.
    statuses = new Map();
    for (const it of items) {
      try { statuses.set(`${it.nwo}#${it.number}`, await ci.fetchPRStatus(it.nwo, it.number)); } catch { /* skip this PR */ }
    }
  }
  const worstByRepo = new Map();
  const repoCI = new Map(); // repo -> per-state PR tally, for the green-releases-budget check
  const fixStarted = new Set(); // one fix session per repo per pass
  for (const it of items) {
    const { r, pr, nwo } = it;
    const st = statuses.get(`${nwo}#${it.number}`);
    if (!st || st.state === "unknown") {
      pr.ci = { state: "unknown", error: true };
      pr.signoff = null;
      continue;
    }
    // Keep each PR's draft / review / check state fresh on every poll (not just on a full
    // Refresh) so review requests, draft→ready flips, and CI results show up live.
    pr.draft = st.isDraft;
    pr.reviewDecision = st.reviewDecision;
    pr.reviewers = st.reviewers || [];
    pr.mergeable = st.mergeable || null;
    pr.mergeStateStatus = st.mergeStateStatus || null;
    if (st.baseRefName) pr.baseRefName = st.baseRefName; // keep fresh so a retargeted base (stack) shows promptly
    pr.reviewUnresolved = st.reviewUnresolved || 0;
    const attempts = state.fixAttemptCount(r.name, st.headSha);
    const repoAttempts = state.fixTotalForRepo(r.name);
    const maxAttempts = config.claudeFix.maxAttemptsPerSha || 2;
    const maxRepo = config.claudeFix.maxAttemptsPerRepo || 4;
    const capable = await signoffCapable(nwo);
    const signoffRequired = !!signoff.signoffConclusion(st.checks) || capable;
    pr.ci = {
      at: Date.now(), state: st.state, failing: (st.failing || []).map(f => f.name), checks: st.checks, headSha: st.headSha,
      capable, signoffRequired, attempts, maxAttempts, repoAttempts, maxRepo,
      capped: attempts >= maxAttempts || repoAttempts >= maxRepo,
    };
    // Signoff badge: GitHub's status when present, else what this tool is doing about it.
    const attempt = state.signoffAttempt(r.name, st.headSha);
    const signoffJob = activeSignoffJob(r.name);
    pr.ci.localSignoff = attempt?.result || null;
    pr.ci.publishedSignoff = signoff.signoffConclusion(st.checks);
    pr.signoff = (signoffJob && signoffJob.sha === st.headSha ? signoffJob.status.toUpperCase() : null) ||
      pr.ci.publishedSignoff ||
      (attempt && attempt.result === "failed" ? "FAILURE" : null);
    const w = worstByRepo.get(r.name);
    if (!w || (STATE_RANK[st.state] || 0) > (STATE_RANK[w.state] || 0)) worstByRepo.set(r.name, st);
    // Tally per state rather than reusing worstByRepo: passing and unknown share a rank
    // there, so "the worst is passing" can't distinguish green from no-data.
    const tally = repoCI.get(r.name) || { failing: 0, pending: 0, passing: 0 };
    if (st.state === "failing" || st.state === "pending" || st.state === "passing") tally[st.state] += 1;
    repoCI.set(r.name, tally);
    if (ignored(r)) continue;

    if (
      config.autoFixCI &&
      st.state === "failing" &&
      st.failing.some(f => f.name !== signoff.CONTEXT && f.conclusion !== "CANCELLED") &&
      st.headSha &&
      !fixStarted.has(r.name) &&
      !findActiveJob(r.name) &&
      state.fixAttemptCount(r.name, st.headSha) < (config.claudeFix.maxAttemptsPerSha || 2) &&
      state.fixTotalForRepo(r.name) < (config.claudeFix.maxAttemptsPerRepo || 4)
    ) {
      const branch = await prBranch(nwo, pr.number);
      if (!branch) continue;
      pr.headRefName = branch;
      const failingLogs = await ci.fetchFailingLogs(nwo, st.failing);
      if (ignored(r)) continue;
      startFixJob(r, pr, st, failingLogs);
      fixStarted.add(r.name);
    }

    // Sign off the head once nothing is about to move it. `busy` covers any job on the repo
    // (update, fix, rebase, an earlier signoff) — each may push a new head.
    if (
      config.browserSignoff &&
      shouldStartSignoffFor(r, st) &&
      capable
    ) {
      const branch = await prBranch(nwo, pr.number);
      if (branch && !ignored(r)) startSignoffJob(r, pr, st.headSha, branch);
    }
  }
  // A repo whose PRs have ALL settled green is fixed — release its per-repo fix budget so
  // the next, unrelated failure isn't met with an exhausted counter. Requires an actual
  // passing PR (not merely "nothing failing" — "none"/"unknown" means no data, not success)
  // and nothing still running, so a half-finished re-run can't bank an early reset.
  for (const [name, tally] of repoCI) {
    if (tally.failing || tally.pending || !tally.passing) continue;
    if (activeFixJob(name)) continue; // a session is mid-flight — let it finish and be counted
    const cleared = state.clearFixAttempts(name);
    if (cleared) console.log(`  ${name}: CI green — released the fix budget (${cleared} record(s) cleared).`);
  }
  for (const [name, worst] of worstByRepo) ciStatus.set(name, { ...worst, at: Date.now() });
}

// ---- Runtime end-of-life detection + auto-upgrade ---------------------------
const eolStatus = new Map(); // repo -> findings[]

async function pollEol() {
  if (!modelCache) return;
  const inScope = modelCache.repos.filter((r) => !r.archived && r.classification !== "ignored");
  for (const r of inScope) {
    let findings;
    try {
      findings = await eol.checkRepoEol(`${config.org}/${r.name}`, r.ecosystems);
    } catch {
      continue;
    }
    r.runtimeEol = findings;
    if (findings.length) eolStatus.set(r.name, findings);
    else eolStatus.delete(r.name);

    // Auto-open only for repos we actively MAINTAIN (the engagement model's "we
    // patch this"). Monitored/untriaged/ignored EOL repos still get the badge +
    // manual "Propose upgrade" button, just no automatic PR.
    if (config.autoUpgradeEOL && r.classification === "maintained") {
      for (const f of findings) {
        if (state.upgradeAttempted(r.name, f.id, f.target.version)) continue;
        if (findActiveJob(r.name)) break; // a job is already running for this repo
        state.recordUpgrade(r.name, f.id, f.target.version);
        startUpdateJob(r, { id: f.id, ecosystem: f.id, from: f.pinned, to: f.target.version, lts: f.target.lts });
        break; // one upgrade PR per repo per poll
      }
    }
  }
}

let eolPollTimer = null;
function startEolPoller() {
  const ms = Math.max(1, Number(config.eolPollHours || 12)) * 3600 * 1000;
  const tick = () => pollEol().catch(() => {}).finally(() => { eolPollTimer = setTimeout(tick, ms); });
  eolPollTimer = setTimeout(tick, 8000); // first scan shortly after boot
}

// ---- Sequence auto-rebase ---------------------------------------------------
// "Sequence" consolidation leaves each PR off the base and records a blocked-by ordering
// in pr-links.json. This watches for a blocker that's no longer open: if it MERGED, the
// dependent PR is auto-rebased (merge base + regenerate lockfile) and the link cleared;
// otherwise (blocker closed-unmerged, or a stale stack link whose parent GitHub already
// retargeted) the link is just dropped. Cheap: only repos with recorded links are touched,
// and an open blocker is skipped via the cached model without any GitHub call.
async function pollSequenceLinks() {
  // Need a built model to know which dependent PRs are still open — without it we'd drop
  // links (and lose the auto-rebase) for a blocker that merged while the model was cold
  // (e.g. just after a restart, before any client loaded /api/repos). Skip until it's ready.
  if (!modelCache) return;
  const linksMap = state.prLinksMap();
  for (const repoName of Object.keys(linksMap)) {
    const r = modelCache && modelCache.repos.find((x) => x.name === repoName);
    if (r && ignored(r)) continue;
    const nwo = `${config.org}/${repoName}`;
    const openNums = new Set(((r && r.openPRs) || []).map((p) => p.number));
    const links = linksMap[repoName];
    for (const numStr of Object.keys(links)) {
      const number = Number(numStr);
      const link = links[numStr];
      // The dependent PR itself is no longer open (it merged/closed) → the link is moot;
      // drop it so it can't later trigger a doomed rebase on an already-merged PR. Gated on
      // `r` so a repo missing from the model doesn't cause a false drop (openNums empty).
      if (r && !openNums.has(number)) { state.clearPrLink(repoName, number); continue; }
      const blocker = Number(link.blockedBy);
      if (openNums.has(blocker)) continue; // blocker still open — keep waiting
      // Not in the cached open set: ask GitHub whether it merged, closed, or is still open
      // (the cache can lag). Only a definite non-open answer acts.
      let st = "";
      try {
        const v = await run("gh", ["pr", "view", String(blocker), "--repo", nwo, "--json", "state", "--jq", ".state"]);
        st = v.code === 0 ? v.stdout.trim() : "";
      } catch { continue; } // transient — retry next cycle
      if (st === "" || st === "OPEN") continue;
      if (st === "MERGED" && link.strategy === "sequence" && r && openNums.has(number) && !findActiveJob(repoName)) {
        const branch = await prBranch(nwo, number);
        if (ignored(r)) continue;
        if (branch) {
          startRebaseJob(r, number, branch);
          state.clearPrLink(repoName, number);
          console.log(`  Sequence: #${blocker} merged → auto-rebasing #${number} in ${repoName}.`);
          continue;
        }
      }
      // Merged-but-dependent-gone, closed-unmerged, or a stale stack link → drop it.
      if (st === "MERGED" && link.strategy === "sequence" && r && openNums.has(number) && findActiveJob(repoName)) continue; // busy — retry
      state.clearPrLink(repoName, number);
    }
  }
}

let seqPollTimer = null;
function startSequencePoller() {
  const ms = Math.max(20, Number(config.sequencePollSeconds || 60)) * 1000;
  const tick = () => pollSequenceLinks().catch(() => {}).finally(() => { seqPollTimer = setTimeout(tick, ms); });
  seqPollTimer = setTimeout(tick, 12000); // first check shortly after boot
}

let ciPollTimer = null;
function startCIPoller() {
  // GraphQL batches all pending PRs into one request per cycle, so a fast cadence is cheap.
  const ms = Math.max(5, Number(config.ciPollSeconds || 10)) * 1000;
  const tick = () => pollCI().catch(() => {}).finally(() => { ciPollTimer = setTimeout(tick, ms); });
  ciPollTimer = setTimeout(tick, 5000); // first poll shortly after boot
}

// ---- Static files -----------------------------------------------------------
const STATIC = {
  "/": ["public/index.html", "text/html; charset=utf-8"],
  "/index.html": ["public/index.html", "text/html; charset=utf-8"],
  "/workflow.js": ["lib/workflow.js", "text/javascript; charset=utf-8"],
  "/desk.js": ["public/desk.js", "text/javascript; charset=utf-8"],
  "/workspaces.js": ["public/workspaces.js", "text/javascript; charset=utf-8"],
  "/workspace.css": ["public/workspace.css", "text/css; charset=utf-8"],
  "/app.js": ["public/app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["public/styles.css", "text/css; charset=utf-8"],
};

// ---- Helpers ----------------------------------------------------------------
function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error("body too large"));
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

/** Loopback, or a hostname config.allowedHosts opts in (e.g. a `tailscale serve` name). */
function isAllowedHostname(host) {
  const h = String(host || "").toLowerCase();
  return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(h) || config.allowedHosts.includes(h);
}

/** Guard mutating endpoints against DNS-rebinding: Host must be loopback or allowed. */
function isLocalHost(req) {
  return isAllowedHostname((req.headers.host || "").split(":")[0]);
}

/** Throw an Error carrying an HTTP status; the route catch sends it as JSON. */
function fail(status, msg) {
  const e = new Error(msg);
  e.status = status;
  throw e;
}

function assertLocal(req) {
  if (!isLocalHost(req)) fail(403, "non-local host");
  // The Host check stops DNS rebinding but not CSRF: a malicious page can still
  // POST to 127.0.0.1 directly. Browsers always attach Origin to cross-site
  // POSTs, so reject any Origin that isn't ours (same-origin fetches and
  // non-browser clients like curl send none).
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try { host = new URL(origin).hostname; } catch { /* malformed → reject */ }
    if (!isAllowedHostname(host)) fail(403, "cross-origin request rejected");
  }
}

/** The standard mutating-route preamble: local-only guard, JSON body, validated repo. */
async function repoBody(req) {
  assertLocal(req);
  const body = await readBody(req);
  gh.assertRepoName(body.repo);
  return body;
}

/** Resolve a repo from the (lazily built) alert model, or 404. */
async function repoFromModel(name) {
  if (!modelCache) modelCache = await gh.buildModel(config);
  return modelCache.repos.find((x) => x.name === name) || fail(404, `Unknown repo: ${name}`);
}

// ---- Request handling -------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const route = u.pathname;

  try {
    // Static
    if (req.method === "GET" && STATIC[route]) {
      const [file, type] = STATIC[route];
      const body = fs.readFileSync(path.join(ROOT, file));
      res.writeHead(200, { "Content-Type": type });
      return res.end(body);
    }

    // Health
    if (req.method === "GET" && route === "/api/state-sync") {
      return sendJSON(res, 200, stateSync.status());
    }

    if (req.method === "GET" && route === "/api/health") {
      try {
        const login = await gh.whoami();
        return sendJSON(res, 200, { ok: true, login, org: config.org, draftPRs: config.draftPRs });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, org: config.org });
      }
    }

    // Repos (cached; ?refresh=1 to rebuild)
    if (req.method === "GET" && route === "/api/repos") {
      if (!modelCache || u.searchParams.get("refresh") === "1") {
        modelCache = await gh.buildModel(config);
        pollEol().catch(() => {}); // scan EOL runtimes (+ auto-upgrade) once the model is ready
        pruneSessionHistory(); // a rebuild reflects merged/closed PRs → drop their session logs
      }
      return sendJSON(res, 200, modelCache);
    }

    // Global background-job event stream (NDJSON). On connect it replays the
    // buffered events of every still-active job, so a freshly-loaded or reloaded
    // browser re-syncs in-flight progress, then follows live updates.
    if (req.method === "GET" && route === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      res.write(JSON.stringify({ type: "hello", maxConcurrent: MAX_CONCURRENT }) + "\n");
      for (const job of jobs.values()) {
        if (job.status === "queued" || job.status === "running") {
          for (const evt of job.log) res.write(JSON.stringify(evt) + "\n");
        }
      }
      eventClients.add(res);
      req.on("close", () => eventClients.delete(res));
      return; // keep the connection open
    }

    // Keep the latest update result on a reload, even after an app restart.
    if (req.method === "GET" && route === "/api/recent-updates") {
      const recent = [];
      for (const [repo,sessions] of Object.entries(state.allSessions())) {
        const j = sessions.find(s=>s.kind==="update");
        if (j) recent.push({repo, endedAt:j.endedAt, outcome:j.outcome || outcome(j)});
      }
      return sendJSON(res, 200, { recent, rubies:installedRubies() });
    }

    // Snapshot of jobs (for debugging / non-streaming clients).
    if (req.method === "GET" && route === "/api/jobs") {
      return sendJSON(res, 200, {
        maxConcurrent: MAX_CONCURRENT,
        running: runningCount,
        jobs: [...jobs.values()].map((j) => ({
          id: j.id,
          repo: j.repo,
          status: j.status,
          startedAt: j.startedAt, queuedAt: j.queuedAt, endedAt: j.endedAt,
          kind: j.kind, number: j.number || j.pr?.number, sha: j.sha, error: j.error,
          outcome: outcome(j), reviewId: j.review?.id, last: j.log?.filter(e => e.type === "step").at(-1)?.name,
          prUrl: (j.result && j.result.prUrl) || null,
        })),
      });
    }

    // CI status for every pending PR (cached; ?refresh=1 forces a poll now).
    if (req.method === "GET" && route === "/api/pr-status") {
      if (u.searchParams.get("refresh") === "1") await pollCI();
      const statuses = {};
      for (const [repo, s] of ciStatus) {
        const perSha = state.fixAttemptCount(repo, s.headSha);
        const capped =
          perSha >= (config.claudeFix.maxAttemptsPerSha || 2) ||
          state.fixTotalForRepo(repo) >= (config.claudeFix.maxAttemptsPerRepo || 4);
        statuses[repo] = {
          state: s.state,
          failing: (s.failing || []).map((f) => f.name),
          headSha: s.headSha,
          attempts: perSha,
          capped,
          fixing: !!activeFixJob(repo),
          at: s.at,
        };
      }
      // Fresh per-PR draft/review state (kept current by pollCI) so the client can update
      // its badges live, without a full model rebuild.
      const prMeta = {};
      if (modelCache) {
        for (const r of modelCache.repos) {
          if (r.pending && (r.openPRs || []).length) {
            const links = state.prLinksFor(r.name); // { <prNumber>: { blockedBy, strategy } }
            prMeta[r.name] = r.openPRs.map((p) => ({ number: p.number, draft: !!p.draft, reviewDecision: p.reviewDecision || null, reviewers: p.reviewers || [], mergeable: p.mergeable || null, mergeStateStatus: p.mergeStateStatus || null, reviewUnresolved: p.reviewUnresolved || 0, ci: p.ci || null, signoff: p.signoff || null, baseRefName: p.baseRefName || null, lockfiles: p.lockfiles || [], lockPaths:p.lockPaths, link: links[p.number] || null }));
          }
        }
      }
      return sendJSON(res, 200, { autoFixCI: !!config.autoFixCI, browserSignoff: !!config.browserSignoff, autoFixGemConstraints: !!config.autoFixGemConstraints, ciCheckedAt, ciProblem, statuses, prMeta });
    }

    // Runtime kill-switch for auto-fix (no restart needed).
    if (req.method === "POST" && route === "/api/autofix") {
      assertLocal(req);
      const { enabled } = await readBody(req);
      config.autoFixCI = !!enabled;
      console.log(`  CI auto-fix toggled ${config.autoFixCI ? "ON" : "off"} at runtime.`);
      return sendJSON(res, 200, { autoFixCI: config.autoFixCI });
    }

    // Runtime kill-switch for auto-upgrade (no restart needed).
    if (req.method === "POST" && route === "/api/autoupgrade") {
      assertLocal(req);
      const { enabled } = await readBody(req);
      config.autoUpgradeEOL = !!enabled;
      console.log(`  EOL auto-upgrade toggled ${config.autoUpgradeEOL ? "ON" : "off"} at runtime.`);
      return sendJSON(res, 200, { autoUpgradeEOL: config.autoUpgradeEOL });
    }

    if (req.method === "POST" && route === "/api/notice") {
      assertLocal(req);
      const body = await readBody(req);
      const names = [...new Set(Array.isArray(body.repos) ? body.repos : [])];
      if (!names.length) fail(400, "Choose at least one repository.");
      names.forEach(name => gh.assertRepoName(name));
      const repos = await Promise.all(names.map(repoFromModel));
      if (repos.some(r => r.classification !== "monitored") || Workflow.clients(repos).length !== 1)
        fail(409, "Choose monitored repositories with the same saved recipient.");
      const snapshots = repos.map(r => ({ name: r.name, ghsas: Workflow.ghsaIds(r),
        last: r.notifiedAt, email: r.contact?.email || "", contact: r.contact?.name || "" }));
      const settings = settingsStore.load();
      const draft = buildNotice(repos, { estimate: settings.estimate, signature: settingsStore.selectedSignature(settings) });
      if (!body.record) return sendJSON(res, 200, { draft, snapshots });
      if (JSON.stringify(snapshots) !== JSON.stringify(body.snapshots))
        fail(409, "The recipient, notice history or advisories changed. Review a fresh draft.");
      const records = state.recordNotices(snapshots, { to: draft.to, method: body.manual ? "manual" : "draft" });
      for (const r of repos) {
        const rec = records[r.name];
        Object.assign(r, { notifiedAt: rec.notifiedAt, notifiedIds: rec.ghsas, newAdvisoryCount: 0,
          noticeHistory: state.noticeHistory(rec) });
      }
      return sendJSON(res, 200, { repos });
    }

    if (req.method === "POST" && route === "/api/plan-updates") {
      assertLocal(req);
      const body = await readBody(req);
      const names = [...new Set(Array.isArray(body.repos) ? body.repos : [])];
      if (!names.length) fail(400, "Choose a repository first.");
      const plans = [];
      for (const name of names) {
        gh.assertRepoName(name);
        const repo = await repoFromModel(name);
        if (findActiveJob(name)) { plans.push({ name, reason: "Job already active" }); continue; }
        if (ignored(repo)) { plans.push({ name, reason: "Ignored" }); continue; }
        const fresh = { ...repo };
        await gh.refreshRepoModel(config, fresh);
        if (!modelCache.repos.includes(repo) || repo.classification !== fresh.classification || repo.archived !== fresh.archived)
          fail(409, "Repository state changed. Refresh and prepare again.");
        if (findActiveJob(name)) { plans.push({ name, reason: "Job already active" }); continue; }
        for (const key of ["counts","ecosystems","packages","openPRs","pending","dependabotPRs","disposition","blocked","scannedAt"])
          repo[key] = fresh[key];
        const reason = Workflow.canStart(repo) ? null : repo.pending ? "Already has a PR"
          : !repo.packages.length ? "No remaining alerts" : "Requires a separate action";
        plans.push({ name, model: repo, key: fingerprint(repo), reason });
      }
      return sendJSON(res, 200, { plans, draft: !!config.draftPRs });
    }

    if (req.method === "POST" && route === "/api/review-update") {
      const { repo, jobId, reviewId, publish } = await repoBody(req);
      const job = jobs.get(jobId);
      if (!job?.review || job.repo !== repo || job.review.id !== reviewId)
        fail(409, "The diff is no longer awaiting review. Refresh the jobs list.");
      if (publish === undefined) return sendJSON(res, 200, job.review);
      if (typeof publish !== "boolean") fail(400, "Invalid review decision.");
      const cached = modelCache?.repos.find(r => r.name === repo);
      if (publish && (!cached || !Workflow.canStart(cached) || fingerprint(cached) !== job.planKey))
        fail(409, "The alert or PR list changed. Discard and prepare a new plan.");
      if (publish) job.model = cached;
      job.decide(publish);
      return sendJSON(res, 200, { publish });
    }

    if (req.method === "POST" && route === "/api/check-action") {
      const { repo, number, headSha, action, jobId } = await repoBody(req);
      const r = await repoFromModel(repo);
      const pr = r.openPRs?.find(p => p.number === Number(number));
      if (!pr) fail(404, "PR no longer tracked.");
      const nwo = config.org + "/" + repo;
      const st = await ci.fetchPRStatus(nwo, pr.number);
      if (!headSha || st.headSha !== headSha || st.closed) fail(409, "The PR changed or is unavailable. Refresh first.");
      if (action === "inspect") {
        const base = encodeURIComponent(st.baseRefName || r.defaultBranch);
        const runs = await run("gh", ["api", "repos/" + nwo + "/commits/" + base + "/check-runs?per_page=100"]);
        const baseChecks = runs.code === 0 ? JSON.parse(runs.stdout).check_runs || [] : [];
        const logs = await ci.fetchFailingLogs(nwo, st.failing.slice(0, 6), 24);
        return sendJSON(res, 200, { logs, base: st.baseRefName, checks: st.failing.map(f =>
          ({ ...f, baseResult: baseChecks.find(c => c.name === f.name)?.conclusion || "unavailable" })) });
      }
      if (findActiveJob(repo)) fail(409, "Another job is active for this repo.");
      if (action === "signoff") {
        if (!await signoffCapable(nwo)) fail(409, "Could not verify the browser signoff script.");
        const branch = await prBranch(nwo, pr.number);
        if (!branch || !gh.isToolBranch(branch, config.branchPrefix)) fail(409, "Unrecognized PR branch.");
        if (findActiveJob(repo)) fail(409, "A job is already active on this repository.");
        const job = startSignoffJob(r, pr, st.headSha, branch);
        return sendJSON(res, 200, { jobId: job.id });
      }
      if (action !== "retry" || !st.failing.some(f => f.jobId && f.jobId === jobId && /^\d+$/.test(jobId)))
        fail(409, "This GitHub job is no longer failing.");
      const retry = await run("gh", ["api", "-X", "POST", "repos/" + nwo + "/actions/jobs/" + jobId + "/rerun"]);
      if (retry.code) fail(502, retry.stderr || "GitHub could not retry this job.");
      return sendJSON(res, 200, { ok: true });
    }

    if (req.method === "POST" && route === "/api/pr-packages") {
      const {repo,number} = await repoBody(req);
      const r = modelCache?.repos.find(x=>x.name===repo);
      const pr = r?.openPRs?.flatMap(p=>[p,...(p.collidesWith || [])]).find(x=>x.number===number);
      if (!Number.isSafeInteger(number) || !pr) fail(404,"Refresh the list of open PRs.");
      const result = await run("gh",["api","--paginate","--jq",".[] | {filename,patch}",
        "repos/"+config.org+"/"+repo+"/pulls/"+number+"/files?per_page=100"]);
      if (result.code) fail(502,"GitHub could not load the PR diff.");
      const files = result.stdout.split("\n").filter(Boolean).map(line=>JSON.parse(line))
        .filter(f=>pr.lockPaths ? pr.lockPaths.includes(f.filename) : pr.lockfiles?.includes(f.filename.split("/").pop()));
      return sendJSON(res,200,packageChanges(files));
    }
    if (req.method === "GET" && route === "/api/remediations") {
      const records = remediation.list().map(x=>({...x,changes:x.after ? compare(x.before,x.after) : null}));
      return sendJSON(res,200,{records});
    }
    if (req.method === "POST" && route === "/api/remediations/dismiss") {
      const {repo,id} = await repoBody(req);
      const entry = remediation.list().find(x=>x.id===id && x.repo===repo);
      if (!entry?.after) fail(409, "Complete the scan before dismissing it.");
      remediation.update(id,repo,{dismissed:true});
      return sendJSON(res,200,{ok:true});
    }
    if (req.method === "POST" && route === "/api/rescan") {
      const { repo, id } = await repoBody(req);
      const entry = id && remediation.list().find(x=>x.id===id && x.repo===repo);
      if (id && !entry) fail(404,"Unknown remediation record.");
      if (!modelCache) modelCache = await gh.buildModel(config);
      const r = modelCache.repos.find(x=>x.name===repo);
      // A successful fix can remove this repo entirely from the alert feed.
      if (!r && !entry) fail(404,"Unknown repository.");
      const fresh = await gh.refreshRepoModel(config, r ? { ...r } : {
        name:repo, nameWithOwner:config.org+"/"+repo, defaultBranch:entry.base,
        url:"https://github.com/"+config.org+"/"+repo, classification:state.classificationMap()[repo] || "untriaged"
      });
      if (r) {
        for (const key of ["counts","ecosystems","packages","openPRs","pending","dependabotPRs","disposition","blocked","scannedAt"])
          r[key] = fresh[key];
      } else if (fresh.counts.total || fresh.pending) modelCache.repos.push(fresh);
      if (entry) remediation.update(id,repo,{after:snapshot(fresh),checkedAt:Date.now()});
      return sendJSON(res, 200, r || fresh);
    }

    // Manually launch a CI-fix session for one repo's PR (works regardless of autoFixCI).
    if (req.method === "POST" && route === "/api/fix-ci") {
      const { repo, number, headSha } = await repoBody(req);
      if (!modelCache) modelCache = await gh.buildModel(config);
      const r = modelCache.repos.find((x) => x.name === repo);
      if (!r || !r.pending || !(r.openPRs || []).length) return sendJSON(res, 404, { error: "No open PR for that repo." });
      const pr = number ? r.openPRs.find(p => p.number === Number(number)) : r.openPRs.length === 1 && r.openPRs[0];
      if (!pr) fail(409, "Choose the PR to repair.");
      if (findActiveJob(repo)) fail(409, "Another job is running for this repository.");
      const nwo = `${config.org}/${repo}`;
      const st = await ci.fetchPRStatus(nwo, pr.number);
      if (st.closed || !st.headSha || (headSha && headSha !== st.headSha)) fail(409, "The PR changed. Refresh first.");
      if (st.state !== "failing") return sendJSON(res, 409, { error: `PR checks are "${st.state}", not failing — nothing to fix.` });
      const branch = await prBranch(nwo, pr.number);
      if (!branch || !gh.isToolBranch(branch, config.branchPrefix)) fail(409, "Unrecognized PR branch.");
      pr.headRefName = branch;
      const failingLogs = await ci.fetchFailingLogs(nwo, st.failing);
      if (findActiveJob(repo)) fail(409, "Another job is running for this repository.");
      const job = startFixJob(r, pr, st, failingLogs);
      return sendJSON(res, 200, { jobId: job.id, repo, failing: st.failing.map((f) => f.name) });
    }

    // Add a reviewer to one PR (the dashboard's one-click "Request review from @who").
    if (req.method === "POST" && route === "/api/request-review") {
      // Takes a batch: `add`/`remove` handle arrays (the picker applies its whole diff in
      // one call when it closes), or a single `reviewer` for the one-click chip.
      const { repo, number, reviewer, add, remove } = await repoBody(req);
      const num = Number(number);
      if (!Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "Valid PR number required." });
      const clean = (v) => (Array.isArray(v) ? v : []).map((x) => String(x || "").trim()).filter(Boolean);
      const toAdd = add === undefined && reviewer ? [String(reviewer).trim()] : clean(add);
      const toRemove = clean(remove);
      if (!toAdd.length && !toRemove.length) return sendJSON(res, 400, { error: "Nothing to change." });
      const bad = [...toAdd, ...toRemove].find((h) => !/^[A-Za-z0-9._/-]+$/.test(h));
      if (bad) return sendJSON(res, 400, { error: `Invalid reviewer handle: ${bad}` });
      const nwo = `${config.org}/${repo}`;
      const args = ["pr", "edit", String(num), "--repo", nwo];
      for (const h of toAdd) args.push("--add-reviewer", h);
      for (const h of toRemove) args.push("--remove-reviewer", h);
      const out = await run("gh", args);
      if (out.code !== 0) return sendJSON(res, 502, { error: (out.stderr || "gh pr edit failed").trim() });
      // Reflect the change in the cache so the badge updates without a full Refresh.
      // `reviewers` holds display names (login, or a team's slug), so compare on those.
      let reviewers = null;
      if (modelCache) {
        const r = modelCache.repos.find((x) => x.name === repo);
        const pr = r && (r.openPRs || []).find((p) => p.number === num);
        if (pr) {
          const gone = new Set(toRemove.map((h) => h.split("/").pop()));
          const next = (pr.reviewers || []).filter((x) => !gone.has(x));
          pr.reviewers = Array.from(new Set([...next, ...toAdd.map((h) => h.split("/").pop())]));
          // Clear the decision when the last reviewer goes, not just set it when one
          // arrives — otherwise a stale REVIEW_REQUIRED outlives the request it described.
          if (!pr.reviewers.length) pr.reviewDecision = null;
          else if (!pr.reviewDecision) pr.reviewDecision = "REVIEW_REQUIRED";
          reviewers = pr.reviewers;
        }
      }
      return sendJSON(res, 200, { repo, number: num, added: toAdd, removed: toRemove, reviewers });
    }

    // Flip one draft PR to ready-for-review.
    if (req.method === "POST" && route === "/api/ready-for-review") {
      const { repo, number } = await repoBody(req);
      const num = Number(number);
      if (!Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "Valid PR number required." });
      const nwo = `${config.org}/${repo}`;
      const out = await run("gh", ["pr", "ready", String(num), "--repo", nwo]);
      if (out.code !== 0) return sendJSON(res, 502, { error: (out.stderr || "gh pr ready failed").trim() });
      if (modelCache) {
        const r = modelCache.repos.find((x) => x.name === repo);
        const pr = r && (r.openPRs || []).find((p) => p.number === num);
        if (pr) pr.draft = false;
      }
      return sendJSON(res, 200, { repo, number: num, draft: false });
    }

    // EOL runtime findings per repo (cached; ?refresh=1 scans now).
    if (req.method === "GET" && route === "/api/eol-status") {
      if (u.searchParams.get("refresh") === "1") await pollEol();
      const out = {};
      for (const [repo, findings] of eolStatus) out[repo] = findings;
      return sendJSON(res, 200, { autoUpgradeEOL: !!config.autoUpgradeEOL, eol: out });
    }

    // Manually open a runtime-upgrade PR for one repo (works regardless of autoUpgradeEOL).
    if (req.method === "POST" && route === "/api/upgrade-runtime") {
      const { repo, id } = await repoBody(req);
      const r = await repoFromModel(repo);
      requireTracked(r);
      const findings = eolStatus.get(repo) || r.runtimeEol || [];
      const f = id ? findings.find((x) => x.id === id) : findings[0];
      if (!f) return sendJSON(res, 409, { error: "No end-of-life runtime detected for that repo." });
      state.recordUpgrade(repo, f.id, f.target.version);
      const job = startUpdateJob(r, { id: f.id, ecosystem: f.id, from: f.pinned, to: f.target.version, lts: f.target.lts });
      return sendJSON(res, 200, { jobId: job.id, repo, upgrade: `${f.id} ${f.pinned} → ${f.target.version}` });
    }

    // Dismiss a covered-upstream gem's open Dependabot alerts on GitHub, with a
    // documented reason. The gem's constraints already permit the patches, so the
    // alerts aren't actionable here; this is the auditable SOC 2 close. Reversible.
    if (req.method === "POST" && route === "/api/dismiss-alerts") {
      const { repo, reason, comment } = await repoBody(req);
      const r = await repoFromModel(repo);
      const nwo = r.nameWithOwner;
      // Token lacks Dependabot-alerts scope — used for both the read (list) and write
      // (PATCH) failure paths; keep them in sync.
      const needsScopeRe = /security_events|Resource not accessible|HTTP 403|must have/i;
      // Dismissing needs a token with Dependabot-alerts WRITE (classic: security_events;
      // fine-grained: "Dependabot alerts: Read and write"). gh's normal OAuth token often
      // can't get that scope (org OAuth-app limits / keyring quirks), so allow a dedicated,
      // least-privilege token used ONLY for these dismiss calls. Everything else still uses
      // gh's normal auth. Set it in config.json as "dismissToken" or env DISMISS_GH_TOKEN.
      const dismissTok = resolveDismissToken();
      const ghOpts = dismissTok ? { env: { ...process.env, GH_TOKEN: dismissTok, GITHUB_TOKEN: dismissTok } } : undefined;
      const scopeHint = dismissTok
        ? "The configured dismissToken lacks Dependabot-alerts write. Create a fine-grained PAT with 'Dependabot alerts: Read and write' on the org's repos."
        : "Set a dedicated token: create a fine-grained PAT with 'Dependabot alerts: Read and write', then add it to config.json as \"dismissToken\" (or export DISMISS_GH_TOKEN) and restart. (Or get security_events onto your gh token.)";
      const dismissReason = reason || "not_used";
      const okList = ((r.disposition && r.disposition.ok) || []).join(", ");
      const consumers = (r.dependents || []).join(", ");
      // Full detail for OUR audit record (dismissals.json) — no length limit here.
      const auditNote =
        comment ||
        `Covered downstream: this gem's constraints already permit the patched versions` +
          (okList ? ` (${okList})` : "") +
          `, so any consuming app${consumers ? ` (e.g. ${consumers})` : ""} resolves to patched. ` +
          `Dismissed via the Dependency Dashboard for SOC 2 triage.`;
      // GitHub caps dismissed_comment at 280 chars (HTTP 422 otherwise), so send a
      // concise version — the patched-version list lives in our local record above.
      const ghComment = (
        comment ||
        `Covered downstream: this gem's constraints already permit the patched versions, so ` +
          `consuming apps${consumers ? ` (e.g. ${consumers})` : ""} resolve to patched. ` +
          `Dismissed via the Dependency Dashboard (SOC 2 triage).`
      );
      const dismissComment = ghComment.length > 280 ? ghComment.slice(0, 279) + "…" : ghComment;

      const listed = await run("gh", ["api", `repos/${nwo}/dependabot/alerts?state=open&per_page=100`], ghOpts);
      if (listed.code !== 0) {
        const err = (listed.stderr || listed.stdout || "").slice(0, 300);
        const needsScope = needsScopeRe.test(err);
        return sendJSON(res, needsScope ? 412 : 502, {
          error: needsScope ? "Token can't read this repo's Dependabot alerts." : "Couldn't list alerts: " + err,
          needsScope,
          hint: needsScope ? scopeHint : undefined,
        });
      }
      let alerts = [];
      try {
        alerts = JSON.parse(listed.stdout) || [];
      } catch {
        alerts = [];
      }
      const numbers = alerts.map((a) => a.number).filter((n) => Number.isInteger(n));
      let dismissed = 0;
      let failed = 0;
      let needsScope = false;
      let lastErr = "";
      for (const n of numbers) {
        const patch = await run("gh", [
          "api", "--method", "PATCH", `repos/${nwo}/dependabot/alerts/${n}`,
          "-f", "state=dismissed",
          "-f", `dismissed_reason=${dismissReason}`,
          "-f", `dismissed_comment=${dismissComment}`,
        ], ghOpts);
        if (patch.code === 0) dismissed++;
        else {
          failed++;
          lastErr = (patch.stderr || patch.stdout || "").slice(0, 300);
          if (needsScopeRe.test(lastErr)) needsScope = true;
        }
        // A permission failure is token-wide, not per-alert — stop after the first
        // so a read-only token returns a clear message fast (no 17 failing PATCHes).
        if (needsScope && dismissed === 0) break;
      }
      if (needsScope && dismissed === 0) {
        return sendJSON(res, 412, {
          needsScope: true,
          hint: scopeHint,
          error: "The token can read alerts but lacks Dependabot-alerts WRITE needed to dismiss them.",
        });
      }
      if (dismissed > 0) {
        state.recordDismissal(repo, { dismissed, total: numbers.length, reason: dismissReason, comment: auditNote, ghComment: dismissComment });
        if (failed === 0) {
          // No open alerts remain → drop the repo from the cache entirely (matches both
          // the client and what a fresh re-scan produces), so a page reload doesn't show
          // a 0-alert "covered" ghost. Also clears the on-disk verdict.
          state.clearDisposition(repo);
          const i = modelCache.repos.indexOf(r);
          if (i >= 0) modelCache.repos.splice(i, 1);
        }
      }
      return sendJSON(res, 200, { repo, dismissed, failed, total: numbers.length, error: failed ? lastErr : null });
    }

    // Manually open a constraint-bump PR for a blocked gem (same flow the auto-bump
    // uses). Re-runs the disposition first if we don't have a blocked verdict cached.
    if (req.method === "POST" && route === "/api/bump-constraints") {
      const { repo } = await repoBody(req);
      const r = await repoFromModel(repo);
      requireTracked(r);
      const d = r.disposition;
      if (!d || d.state !== "blocked") {
        return sendJSON(res, 409, { error: "No blocked-constraint verdict for this repo yet — run an update first so the gem is resolved." });
      }
      const sig = state.dispositionSig(r.packages);
      state.recordBump(repo, sig);
      const job = startBumpJob(r, d.blocked || []);
      return sendJSON(res, 200, { jobId: job.id, repo, blocked: (d.blocked || []).length });
    }

    // Unblock constraint-capped (same-major) security patches via a high-effort Claude
    // session — one PR raising the blocking manifest/parent constraints.
    if (req.method === "POST" && route === "/api/unblock-deps") {
      const { repo } = await repoBody(req);
      const r = await repoFromModel(repo);
      requireTracked(r);
      const blocked = r.blocked || [];
      if (!blocked.length) {
        return sendJSON(res, 409, { error: "No blocked advisories for this repo — run an update first so the survivors are detected." });
      }
      const job = startUnblockJob(r, blocked);
      return sendJSON(res, 200, { jobId: job.id, repo, blocked: blocked.length });
    }

    // Upgrade major-required advisories via high-effort Claude sessions — one PR per major.
    if (req.method === "POST" && route === "/api/upgrade-majors") {
      const { repo } = await repoBody(req);
      const r = await repoFromModel(repo);
      requireTracked(r);
      // One PR per distinct package — a package with several advisories is a single
      // upgrade — so the queued count + log match what actually gets opened.
      const allMajors = dedupeMajors((r.packages || []).filter((p) => p.majorRequired));
      if (!allMajors.length) {
        return sendJSON(res, 409, { error: "No major-required advisories for this repo." });
      }
      // Only open PRs for majors that don't already have one — so the queued count and
      // log match what actually gets opened (no duplicates for already-open majors).
      const majors = majorsNeedingPR(r, allMajors);
      if (!majors.length) {
        return sendJSON(res, 409, { error: "Every major upgrade for this repo already has an open PR." });
      }
      const job = startMajorUpgradeJob(r, majors);
      return sendJSON(res, 200, { jobId: job.id, repo, majors: majors.length });
    }

    // Roll a stack of ready open PRs up into one release PR. We re-fetch the repo's open PRs
    // from GitHub (authoritative — this closes PRs, so don't trust a possibly-stale cache),
    // keep the non-draft / not-changes-requested ones with a head branch, then consolidate
    // those whose CI isn't failing or in-flight — passing OR no-checks-at-all both qualify;
    // only red/running checks disqualify. Review isn't required — the rollup PR is
    // review-gated before merge — so unreviewed-but-ready work can be reviewed once together.
    if (req.method === "POST" && route === "/api/rollup") {
      const { repo, numbers } = await repoBody(req);
      const r = await repoFromModel(repo);
      const nwo = `${config.org}/${repo}`;
      const out = await run("gh", ["pr", "list", "--repo", nwo, "--state", "open", "--json", "number,url,title,headRefName,reviewDecision,isDraft"]);
      let openPrs = [];
      try { openPrs = JSON.parse(out.stdout.trim() || "[]"); } catch { openPrs = []; }
      // Scope to the PR numbers the client offered (the consolidation cluster it showed) so we
      // roll up exactly what the banner promised — not "every green PR on the repo". ALWAYS
      // restrict to OUR tool branches: a human PR (or a non-tool branch) must never be swept
      // into — and then CLOSED by — a rollup. When no numbers are sent (legacy/fallback), roll
      // up all eligible tool PRs.
      const orderIdx = Array.isArray(numbers) && numbers.length ? new Map(numbers.map((n, i) => [Number(n), i])) : null;
      const targets = openPrs.filter((p) =>
        p.headRefName &&
        gh.isToolBranch(p.headRefName, config.branchPrefix) &&
        !String(p.headRefName).startsWith("release/deps-") && // a release rollup isn't a rollup input
        !p.isDraft && p.reviewDecision !== "CHANGES_REQUESTED" &&
        (orderIdx ? orderIdx.has(p.number) : true));
      if (targets.length < 2) {
        return sendJSON(res, 409, { error: `Need at least two open tool PRs to roll up — found ${targets.length}.` });
      }
      // Merge the branches in the order the user chose (first = merged first onto the release
      // branch), so conflicts surface in that order. Falls back to gh's list order otherwise.
      if (orderIdx) targets.sort((a, b) => orderIdx.get(a.number) - orderIdx.get(b.number));
      const job = startRollupJob(r, targets.map((p) => ({ number: p.number, url: p.url, title: p.title, headRefName: p.headRefName })));
      return sendJSON(res, 200, { jobId: job.id, repo, prs: targets.length });
    }

    // Consolidate a cluster of conflicting same-base PRs WITHOUT collapsing them into one:
    // "stack" (retarget bases so they merge in order) or "sequence" (record ordering +
    // auto-rebase each on its blocker's merge). The server recomputes the cluster fresh so
    // the choice always acts on the current PRs. Rollup keeps its own /api/rollup endpoint.
    if (req.method === "POST" && route === "/api/consolidate") {
      const { repo, strategy, order } = await repoBody(req);
      if (strategy !== "stack" && strategy !== "sequence") {
        return sendJSON(res, 400, { error: "strategy must be 'stack' or 'sequence'." });
      }
      const r = await repoFromModel(repo);
      const nwo = `${config.org}/${repo}`;
      const cluster = await computeConsolidationCluster(nwo);
      if (!cluster || cluster.prs.length < 2) {
        return sendJSON(res, 409, { error: "Couldn't find 2+ open PRs sharing a base branch and lockfile to consolidate." });
      }
      // Honor the user's chosen order (PR numbers, first = merged first) if it covers the
      // cluster; otherwise the lib falls back to FIFO. Validate against the cluster so a stale
      // client order can't smuggle in a PR that isn't part of it.
      if (Array.isArray(order) && order.length) {
        const inCluster = new Map(cluster.prs.map((p) => [p.number, p]));
        const reordered = order.map(Number).map((n) => inCluster.get(n)).filter(Boolean);
        if (reordered.length === cluster.prs.length) cluster.prs = reordered;
      }
      const job = startConsolidateJob(r, strategy, cluster);
      return sendJSON(res, 200, { jobId: job.id, repo, strategy, prs: cluster.prs.length, base: cluster.base, lock: cluster.lock });
    }

    // Rebase one open PR branch onto its base (merge base + regenerate lockfiles + resolve).
    if (req.method === "POST" && route === "/api/rebase") {
      const { repo, number } = await repoBody(req);
      const num = Number(number);
      if (!Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "Valid PR number required." });
      const r = await repoFromModel(repo);
      const nwo = `${config.org}/${repo}`;
      const branch = await prBranch(nwo, num);
      if (!branch) return sendJSON(res, 404, { error: `Couldn't resolve the head branch for PR #${num}.` });
      const job = startRebaseJob(r, num, branch);
      return sendJSON(res, 200, { jobId: job.id, repo, number: num, branch });
    }

    // Merge one approved PR — the Approved tab's finishing action. Every input is re-read
    // from GitHub first: this is irreversible, so a possibly-stale cache must never be what
    // decides which PR gets merged. Branch protection still applies — we never pass --admin.
    if (req.method === "POST" && route === "/api/merge-pr") {
      const { repo, number, headSha } = await repoBody(req);
      const num = Number(number);
      if (!Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "Valid PR number required." });
      const r = await repoFromModel(repo);
      const nwo = `${config.org}/${repo}`;
      const view = await run("gh", ["pr", "view", String(num), "--repo", nwo, "--json",
        "number,state,isDraft,title,url,headRefName,baseRefName,reviewDecision"]);
      if (view.code !== 0) return sendJSON(res, 502, { error: (view.stderr || `gh pr view #${num} failed`).trim() });
      let pr = null;
      try { pr = JSON.parse(view.stdout.trim() || "null"); } catch { pr = null; }
      if (!pr) return sendJSON(res, 404, { error: `Couldn't read PR #${num} on ${nwo}.` });
      if (pr.state !== "OPEN") return sendJSON(res, 409, { error: `PR #${num} is ${String(pr.state).toLowerCase()}, not open.` });
      if (pr.isDraft) return sendJSON(res, 409, { error: `PR #${num} is still a draft — mark it ready for review first.` });
      // Only ever merge OUR branches. The dashboard shows nothing but tool PRs, so a number
      // that resolves to a human's PR means a stale client (or a typo) — refuse rather than
      // merge someone else's work on their behalf.
      if (!gh.isToolBranch(pr.headRefName, config.branchPrefix)) {
        return sendJSON(res, 409, { error: `PR #${num} (${pr.headRefName}) isn't a branch this tool opened — merge it on GitHub.` });
      }
      // An approval can be withdrawn between the render and the click. A definite "no" stops
      // us; anything else is left to branch protection, which is the real gate.
      if (pr.reviewDecision === "CHANGES_REQUESTED") {
        return sendJSON(res, 409, { error: `PR #${num} has changes requested — address the review first.` });
      }
      // Merge with a method the repo actually allows: `gh pr merge --squash` simply errors on
      // a squash-disabled repo, so ask rather than assume. Preference starts at the configured
      // method (default squash — a dependency bump reads best as one commit) and falls back
      // through the others. An unreadable capability answer (older gh, transient failure)
      // leaves every flag undefined; then just try the preferred method and let GitHub decide.
      if (headSha) {
        const live = await ci.fetchPRStatus(nwo, num);
        if (live.headSha !== headSha || live.state !== "passing" || live.reviewDecision !== "APPROVED" ||
            (await signoffCapable(nwo) && signoff.signoffConclusion(live.checks) !== "SUCCESS"))
          fail(409, "PR head, approval or checks changed. Refresh before merging.");
      }
      const FLAG = { squash: "--squash", merge: "--merge", rebase: "--rebase" };
      const caps = await run("gh", ["repo", "view", nwo, "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]);
      let allow = {};
      try { allow = JSON.parse(caps.stdout.trim() || "{}"); } catch { allow = {}; }
      const allowed = { squash: allow.squashMergeAllowed, merge: allow.mergeCommitAllowed, rebase: allow.rebaseMergeAllowed };
      // Is anything STACKED on this PR — another open PR whose base is this head branch?
      // Asked of GitHub, not the cached model: the cache holds only this tool's PRs, so a
      // human's PR (or a native GitHub stack) built on a dependency branch would be invisible
      // to it, and both are exactly what must not be broken here.
      const kidsOut = await run("gh", ["pr", "list", "--repo", nwo, "--state", "open", "--base", pr.headRefName, "--json", "number"]);
      let kids = [];
      try { kids = JSON.parse(kidsOut.stdout.trim() || "[]").filter((p) => p.number !== num); } catch { kids = []; }
      const child = kids.length > 0;
      // A stacked child's branch is built ON these commits. Squash and rebase both replace
      // them with new hashes, so the child is left carrying commits its base no longer has:
      // its diff balloons back to include this PR's changes and it conflicts on merge (the
      // same reason squash-merging strands any stack). A merge commit keeps them reachable,
      // so the child stays a clean delta. So a stack parent overrides the configured method.
      const prefer = child ? "merge" : FLAG[config.mergeMethod] ? config.mergeMethod : "squash";
      // "Did the capability call answer at all?" — NOT "is anything allowed?". A repo with
      // every method disabled must fall through to the 409 below, so testing for a `true`
      // here would read that as "unreadable" and merge with the preferred method anyway.
      const known = Object.values(allowed).some((v) => typeof v === "boolean");
      const method = known ? [prefer, "squash", "merge", "rebase"].find((m) => allowed[m] === true) : prefer;
      if (!method) return sendJSON(res, 409, { error: `${nwo} allows no merge method — enable one in the repo's settings.` });
      // Deleting the head branch is the tidy default, but NOT while something is stacked on it:
      // GitHub retargets the child onto this PR's base as part of the merge, and yanking the
      // branch in the same breath risks closing it.
      const deleteBranch = config.deleteBranchOnMerge !== false && !child;
      const args = ["pr", "merge", String(num), "--repo", nwo, FLAG[method]];
      if (headSha) args.push("--match-head-commit", headSha);
      if (deleteBranch) args.push("--delete-branch");
      const out = await run("gh", args);
      if (out.code !== 0) return sendJSON(res, 502, { error: (out.stderr || out.stdout || "gh pr merge failed").trim() });
      // Drop it from the cache: the repo leaves the PR-lifecycle tabs at once, the CI poll
      // stops polling a merged PR, and the sequence poller sees the blocker as gone — which
      // is what triggers the auto-rebase of whatever was waiting on it. Run that poll now so
      // the follower rebases immediately instead of up to a cycle later.
      r.openPRs = (r.openPRs || []).filter((p) => p.number !== num);
      r.pending = r.openPRs.length > 0;
      if (!r.openPRs.length) ciStatus.delete(repo);
      state.clearPrLink(repo, num);
      pollSequenceLinks().catch(() => {});
      let record, historyError;
      if ((pr.baseRefName || r.defaultBranch) === r.defaultBranch) {
        // Never report a failed merge if saving history failed after GitHub accepted it.
        try { record = remediation.begin(r,num,pr.title,r.defaultBranch,r.scannedAt || modelCache.generatedAt); }
        catch (err) { historyError = err.message; }
      }
      console.log(`  ${repo}: merged PR #${num} (${method})${deleteBranch ? " + deleted branch" : ""}.`);
      return sendJSON(res, 200, {
        repo, number: num, merged: true, method, branchDeleted: deleteBranch, record, historyError,
        stackedChildren: kids.map((p) => p.number),
        base: pr.baseRefName || null, title: pr.title || "", url: pr.url || "",
      });
    }

    // Past headless-session logs for one repo (newest first) — powers the card's
    // "Session log" viewer so a run's output is reviewable after it finishes.
    if (req.method === "GET" && route === "/api/session-history") {
      const repo = u.searchParams.get("repo");
      if (!repo) return sendJSON(res, 400, { error: "repo required." });
      return sendJSON(res, 200, { repo, sessions: state.sessionHistoryFor(repo).map(j=>({...j,outcome:j.outcome || outcome(j)})) });
    }

    // Review feedback for one PR — Copilot + human review threads (for the review panel).
    if (req.method === "GET" && route === "/api/review-threads") {
      const repo = u.searchParams.get("repo");
      const num = Number(u.searchParams.get("number"));
      if (!repo || !Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "repo and number required." });
      gh.assertRepoName(repo);
      const threads = await reviews.fetchReviewThreads(`${config.org}/${repo}`, num);
      return sendJSON(res, 200, { repo, number: num, threads });
    }

    // Advisory triage of the Copilot threads (proceed/skip suggestions). Synchronous — a
    // quick one-shot Claude pass; the panel shows a spinner while it runs.
    if (req.method === "POST" && route === "/api/review-investigate") {
      const { repo, number } = await repoBody(req);
      const num = Number(number);
      if (!repo || !Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "repo and number required." });
      gh.assertRepoName(repo);
      const nwo = `${config.org}/${repo}`;
      const threads = await reviews.fetchReviewThreads(nwo, num);
      const verdicts = await reviews.investigateThreads(nwo, threads);
      return sendJSON(res, 200, { repo, number: num, verdicts });
    }

    // Follow-up question about ONE thread's verdict. Stateless: the client owns the
    // transcript and posts it back; the thread is re-read here rather than trusted from the
    // request, so the answer always concerns the comment as it currently stands.
    if (req.method === "POST" && route === "/api/review-ask") {
      const { repo, number, threadId, verdict, messages } = await repoBody(req);
      const num = Number(number);
      if (!repo || !Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "repo and number required." });
      if (!threadId || typeof threadId !== "string") return sendJSON(res, 400, { error: "threadId required." });
      if (!Array.isArray(messages) || !messages.length) return sendJSON(res, 400, { error: "Ask a question first." });
      gh.assertRepoName(repo);
      const nwo = `${config.org}/${repo}`;
      const threads = await reviews.fetchReviewThreads(nwo, num);
      const thread = threads.find((t) => t.id === threadId);
      if (!thread) return sendJSON(res, 404, { error: "That review thread is no longer on the PR." });
      const reply = await reviews.askAboutThread(nwo, thread, verdict || null, messages);
      if (!reply) return sendJSON(res, 502, { error: "The assistant didn't answer — try again." });
      return sendJSON(res, 200, { repo, number: num, threadId, reply });
    }

    // Address the selected review threads on a PR via a headless Claude session, then
    // reply-to + resolve each. threadIds = the threads the user left selected (not skipped).
    if (req.method === "POST" && route === "/api/review-address") {
      const { repo, number, threadIds } = await repoBody(req);
      const num = Number(number);
      if (!repo || !Number.isInteger(num) || num <= 0) return sendJSON(res, 400, { error: "repo and number required." });
      if (!Array.isArray(threadIds) || !threadIds.length) return sendJSON(res, 400, { error: "Select at least one comment to address." });
      const r = await repoFromModel(repo);
      const job = startReviewJob(r, num, threadIds);
      return sendJSON(res, 200, { jobId: job.id, repo, number: num, threads: threadIds.length });
    }

    // Branch-protection status for every in-scope repo (cached; ?refresh=1 re-checks).
    if (req.method === "GET" && route === "/api/protection-status") {
      if (!modelCache) modelCache = await gh.buildModel(config);
      const data = await pollProtection(u.searchParams.get("refresh") === "1");
      return sendJSON(res, 200, { protection: data || {} });
    }

    // Apply (or update) the SOC 2 branch-protection ruleset to one repo's default branch.
    if (req.method === "POST" && route === "/api/protect-branch") {
      const { repo } = await repoBody(req);
      if (!modelCache) modelCache = await gh.buildModel(config);
      let r = modelCache.repos.find((x) => x.name === repo);
      if (!r) {
        // Not in the alert model (a maintained repo with no open alerts never enters it).
        // Branch protection applies to it all the same — resolve it from the full org
        // inventory, which still carries nameWithOwner + defaultBranch for the ruleset apply.
        const orgRepos = await getOrgRepos();
        r = orgRepos.find((x) => x.name === repo);
      }
      if (!r) return sendJSON(res, 404, { error: `Unknown repo: ${repo}` });
      try {
        const st = await protection.checkProtection(r.nameWithOwner, r.defaultBranch, config.protection.rulesetName);
        if (st.protected == null) fail(409, st.why || "Protection could not be verified.");
        if (st.existingId && !st.ourId) fail(409, "An existing ruleset with this name targets another ref or is inactive. Review it in GitHub.");
        const result = await protection.applyProtection(r.nameWithOwner, config, st.ourId);
        r.protected = true;
        if (protectionCache) protectionCache[repo] = { protected: true, via: "ruleset", ourId: result.id };
        return sendJSON(res, 200, { repo, branch: r.defaultBranch, updated: result.updated, rulesetId: result.id });
      } catch (e) {
        const msg = e.message || "ruleset apply failed";
        const needsAdmin = /Resource not accessible|admin|403|Not Found|404/i.test(msg);
        return sendJSON(res, needsAdmin ? 403 : 502, {
          error: needsAdmin ? `Couldn't apply the ruleset — needs admin on ${repo}. ${msg}` : msg,
        });
      }
    }

    // Remove OUR SOC 2 ruleset from one repo's default branch (rare; reversible by
    // re-protecting). Refuses to touch protection this tool didn't create.
    if (req.method === "POST" && route === "/api/unprotect-branch") {
      const { repo } = await repoBody(req);
      if (!modelCache) modelCache = await gh.buildModel(config);
      let r = modelCache.repos.find((x) => x.name === repo);
      if (!r) {
        // Mirror protect-branch: a repo with no open alerts never enters the alert
        // model — resolve it from the full org inventory instead.
        const orgRepos = await getOrgRepos();
        r = orgRepos.find((x) => x.name === repo);
      }
      if (!r) return sendJSON(res, 404, { error: `Unknown repo: ${repo}` });
      try {
        const result = await protection.removeProtection(r.nameWithOwner, r.defaultBranch, config.protection.rulesetName);
        r.protected = result.stillProtected;
        if (protectionCache) protectionCache[repo] = { protected: result.stillProtected, via: result.via, ourId: null };
        return sendJSON(res, 200, { repo, removed: result.removed, stillProtected: result.stillProtected, via: result.via });
      } catch (e) {
        if (e.foreign) return sendJSON(res, 409, { error: e.message });
        const msg = e.message || "ruleset removal failed";
        const needsAdmin = /Resource not accessible|admin|403|Not Found|404/i.test(msg);
        return sendJSON(res, needsAdmin ? 403 : 502, {
          error: needsAdmin ? `Couldn't remove the ruleset — needs admin on ${repo}. ${msg}` : msg,
        });
      }
    }

    // Full SOC 2 compliance inventory: every non-archived org repo, its scope DERIVED from
    // engagement (maintained/pending = in, else out) with any per-repo override applied,
    // and branch-protection status for the in-scope, controlled ones.
    if (req.method === "GET" && route === "/api/compliance") {
      const force = u.searchParams.get("refresh") === "1";
      const orgRepos = await getOrgRepos(force);
      const archivedRepos = await getArchivedOrgRepos(force); // listed separately for audit
      const cls = state.classificationMap();
      const overrides = state.scopeOverrideMap();
      const pendingSet = new Set((modelCache ? modelCache.repos : []).filter((r) => r.pending).map((r) => r.name));
      // SOC 2 scope is DERIVED from engagement: a repo we actively maintain (or have an open
      // tool PR for) is inside our audit boundary; everything else is out. A per-repo
      // override records the rare exception (e.g. an internal/OSS gem you maintain but that
      // sits outside the customer boundary), and takes precedence over the derived value.
      const derivedScope = (name) => (cls[name] === "maintained" || pendingSet.has(name) ? "in" : "out");
      const effectiveScope = (name) => (overrides[name] ? overrides[name].scope : derivedScope(name));
      // Branch protection is the SOC 2 change-management control — required only on repos
      // that are IN scope AND we control (maintained / pending). So overriding a maintained
      // repo to "out" removes its protection requirement; that's the override's real teeth.
      const inProtScope = (name) => effectiveScope(name) === "in" && (cls[name] === "maintained" || pendingSet.has(name));
      const needs = orgRepos.filter((r) => inProtScope(r.name));
      // Don't block the inventory on per-repo protection checks — kick them off in the
      // background; the client re-polls to fill the badges in.
      if (force && protectionCache) for (const r of needs) delete protectionCache[r.name];
      checkProtectionFor(needs, force).catch(() => {});
      const protectionPending = needs.some((r) => !(protectionCache && r.name in protectionCache));
      // Dependency-graph + gem/published enrichment (background; client re-polls).
      enrichCompliance(orgRepos, force).catch(() => {});
      const enrich = complianceEnrichCache || {};
      const enrichPending = !complianceEnrichCache;
      const engMap = state.latestEngagementMap();
      const contactMap = state.contactsMap();
      const notices = state.loadNotifications();
      const repos = orgRepos.map((r) => {
        const protScope = inProtScope(r.name);
        const prot = protScope && protectionCache && protectionCache[r.name] ? protectionCache[r.name].protected : null;
        const e = enrich[r.name] || {};
        return {
          name: r.name,
          url: r.url,
          defaultBranch: r.defaultBranch,
          pushedAt: r.pushedAt,
          visibility: r.visibility,
          scope: effectiveScope(r.name),
          scopeDerived: derivedScope(r.name),
          scopeOverride: overrides[r.name] || null,
          classification: cls[r.name] || "untriaged",
          ...(cls[r.name] === "monitored" ? {contact: contactMap[r.name] || null,
            noticeHistory: state.noticeHistory(notices[r.name]), notifiedAt: notices[r.name]?.notifiedAt || null} : {}),
          protectionScope: protScope,
          protected: prot,
          protection: protScope ? protectionCache?.[r.name] || null : null,
          isGem: !!e.isGem,
          published: e.published || null,
          dependents: e.dependents || [],
          engagement: engMap[r.name] || null,
          // "blocked" = an unreachable git dep is silently killing EVERY dependency
          // update here, so this repo's alert counts can't be trusted (lib/dependabot.js).
          dependabot: e.dependabot || null,
        };
      });
      const by = (f) => repos.filter(f).length;
      const summary = {
        total: repos.length,
        inScope: by((x) => x.scope === "in"),
        outScope: by((x) => x.scope === "out"),
        overridden: by((x) => x.scopeOverride),
        unprotected: by((x) => x.protectionScope && x.protected === false),
        // Two different silences, counted together for the banner: an unreachable git dep,
        // or a configured ecosystem that simply stopped running.
        dependabotBlocked: by((x) => x.dependabot && x.dependabot.state === "blocked"),
        dependabotStale: by((x) => x.dependabot && x.dependabot.state === "stale"),
      };
      const archived = archivedRepos.map((r) => ({ name: r.name, url: r.url, pushedAt: r.pushedAt, visibility: r.visibility }));
      return sendJSON(res, 200, { repos, summary, archived, protectionPending, enrichPending });
    }

    // Set one repo's compliance decision.
    // Override a repo's DERIVED SOC 2 scope (the rare exception). scope "in"/"out" forces
    // the value; null/"" clears it back to the engagement-derived default. Either way the
    // decision is recorded in the engagement audit trail (kind: "scope").
    if (req.method === "POST" && route === "/api/scope-override") {
      const { repo, scope, reason } = await repoBody(req);
      const cls = state.classificationMap();
      const pendingSet = new Set((modelCache ? modelCache.repos : []).filter((r) => r.pending).map((r) => r.name));
      const derived = cls[repo] === "maintained" || pendingSet.has(repo) ? "in" : "out";
      const entry = state.setScopeOverride(repo, scope || null, reason);
      const effective = entry ? entry.scope : derived;
      state.appendEngagement(repo, {
        at: new Date().toISOString(),
        kind: "scope",
        from: derived,
        to: effective,
        note: (reason || "").toString().trim() || (entry ? null : "cleared override — scope follows engagement"),
        sowEndDate: null,
      });
      return sendJSON(res, 200, { repo, scope: effective, override: entry, derived });
    }

    // Client email (fetches the repo's lockfile to classify major/minor/patch)
    if (req.method === "GET" && route === "/api/email") {
      const repo = u.searchParams.get("repo");
      gh.assertRepoName(repo); // GET — no body, so repoBody doesn't apply
      const repoModel = await repoFromModel(repo);
      requireTracked(repoModel);
      const installed = await gh.fetchInstalledVersions(config.org, repo);
      const settings = settingsStore.load();
      const mo = u.searchParams.get("mode"); // one-off override of the configured mode
      const emailCfg = mo === "mailto" || mo === "copy" ? { ...settings.email, mode: mo } : settings.email;
      const email = buildClientEmail(repoModel, installed, {
        estimate: settings.estimate,
        signature: settingsStore.selectedSignature(settings),
        contact: repoModel.contact,
        email: emailCfg,
      });
      return sendJSON(res, 200, email);
    }

    // Settings (TOML-backed): estimate knobs + email signatures
    if (req.method === "GET" && route === "/api/settings") {
      return sendJSON(res, 200, settingsStore.load());
    }
    if (req.method === "POST" && route === "/api/settings") {
      assertLocal(req);
      const body = await readBody(req);
      const saved = settingsStore.save(body);
      return sendJSON(res, 200, saved);
    }

    // Archive (mutating)
    if (req.method === "POST" && route === "/api/archive") {
      const { repo } = await repoBody(req);
      const result = await gh.archiveRepo(config.org, repo);
      // reflect in caches: alert model + the compliance inventory (archived repos
      // drop out of listOrgRepos, so prune them so a reload doesn't re-show them).
      if (modelCache) {
        const r = modelCache.repos.find((x) => x.name === repo);
        if (r) r.archived = true;
      }
      if (orgReposCache) orgReposCache = orgReposCache.filter((r) => r.name !== repo);
      if (complianceEnrichCache) delete complianceEnrichCache[repo];
      if (archivedReposCache) archivedReposCache.push({ name: repo, url: `https://github.com/${config.org}/${repo}`, pushedAt: new Date().toISOString(), visibility: "private" });
      return sendJSON(res, 200, result);
    }

    // Unarchive (mutating) — bring an archived repo back into the active inventory.
    if (req.method === "POST" && route === "/api/unarchive") {
      const { repo } = await repoBody(req);
      const result = await gh.unarchiveRepo(config.org, repo);
      if (archivedReposCache) archivedReposCache = archivedReposCache.filter((r) => r.name !== repo);
      orgReposAt = 0; // force the active inventory to re-fetch (the repo is active again)
      return sendJSON(res, 200, result);
    }

    // Permanently DELETE a repo on GitHub (irreversible). Guarded: requires a typed
    // confirmation matching the repo name, and a token with delete permission (your gh
    // token usually can't — that's a fail-safe, not a bug).
    if (req.method === "POST" && route === "/api/delete-repo") {
      const { repo, confirm } = await repoBody(req);
      if (confirm !== repo) return sendJSON(res, 400, { error: "Confirmation text must exactly match the repo name." });
      const tok = resolveDeleteToken();
      const opts = tok ? { env: { ...process.env, GH_TOKEN: tok, GITHUB_TOKEN: tok } } : undefined;
      const del = await run("gh", ["repo", "delete", `${config.org}/${repo}`, "--yes"], opts);
      if (del.code !== 0) {
        const err = (del.stderr || del.stdout || "").slice(0, 400);
        const needsScope = /delete_repo|must have admin|insufficient|HTTP 403|Resource not accessible|scope/i.test(err);
        return sendJSON(res, needsScope ? 412 : 502, {
          needsScope,
          error: needsScope
            ? "The token can't delete repos. Create a PAT with delete permission (classic: the `delete_repo` scope; fine-grained: Administration → Read and write) and drop it in a git-ignored `.delete-token` file (or set DELETE_GH_TOKEN). Your gh token lacks it by design."
            : "Delete failed: " + err,
        });
      }
      // Purge from every cache so it vanishes everywhere.
      if (orgReposCache) orgReposCache = orgReposCache.filter((r) => r.name !== repo);
      if (complianceEnrichCache) delete complianceEnrichCache[repo];
      if (protectionCache) delete protectionCache[repo];
      if (modelCache) modelCache.repos = modelCache.repos.filter((r) => r.name !== repo);
      state.setCompliance(repo, null);
      return sendJSON(res, 200, { repo, deleted: true });
    }

    // Classify a repo's engagement: maintained | monitored | ignored, or
    // null/omitted to clear back to untriaged. Persisted to classifications.json.
    if (req.method === "POST" && route === "/api/classify") {
      const { repo, state: want, note, sowEndDate } = await repoBody(req);
      const from = state.classificationMap()[repo] || "untriaged";
      const applied = state.setClassification(repo, want);
      const to = applied || "untriaged";
      if (to === "ignored") stopQueuedWork(repo);
      let entry = null;
      // Record the transition in the audit log on any actual change (every change is
      // noted — that's the SOC 2 trail of when/why our responsibility shifted).
      if (from !== to) {
        entry = state.appendEngagement(repo, {
          at: new Date().toISOString(),
          kind: "engagement",
          from,
          to,
          note: (note || "").toString().trim() || null,
          sowEndDate: sowEndDate || null,
        });
      }
      if (modelCache) {
        const r = modelCache.repos.find((x) => x.name === repo);
        if (r) { r.classification = to; r.engagement = entry || r.engagement; }
      }
      return sendJSON(res, 200, { repo, state: to, engagement: entry });
    }

    // Full engagement history for one repo (the audit trail of classification changes).
    if (req.method === "GET" && route === "/api/engagement-log") {
      const repo = u.searchParams.get("repo") || "";
      if (!repo) return sendJSON(res, 400, { error: "repo required" });
      return sendJSON(res, 200, { repo, log: state.engagementLogFor(repo) });
    }

    if (req.method==="GET" && route==="/api/contacts") return sendJSON(res,200,{contacts:state.contactsMap()});
    if (req.method === "POST" && route === "/api/contact") {
      const { repo, name, email, source, members } = await repoBody(req);
      if (source) gh.assertRepoName(source);
      let saved;
      try { saved=state.setContact(repo,{name,email},{source,members}); }
      catch(e) { return sendJSON(res,409,{error:e.message}); }
      const contacts=state.contactsMap();
      for (const r of modelCache?.repos || []) r.contact=contacts[r.name] || null;
      return sendJSON(res,200,{repo,contact:saved,contacts});
    }

    // Notify toggle: record (or clear) that we've emailed the client about this
    // repo, snapshotting the advisories we cited.
    if (req.method === "POST" && route === "/api/notify") {
      const { repo, clear } = await repoBody(req);
      const r = await repoFromModel(repo);
      requireTracked(r);
      if (clear) {
        state.clearNotified(repo);
        r.notifiedAt = null;
        r.noticeHistory = [];
        r.notifiedIds = [];
        r.newAdvisoryCount = 0;
        return sendJSON(res, 200, { repo, notifiedAt: null });
      }
      const ghsas = [...new Set((r.packages || []).map((p) => p.ghsa).filter(Boolean))];
      const rec = state.setNotified(repo, ghsas);
      r.notifiedAt = rec.notifiedAt;
      r.newAdvisoryCount = 0; // just snapshotted, nothing new yet
      return sendJSON(res, 200, { repo, notifiedAt: rec.notifiedAt });
    }

    // Start a background update-PR job for one repo. Returns immediately with a
    // job id; progress arrives over /api/events. (No long-lived request stream,
    // so kicking off many at once doesn't exhaust the browser's connection pool.)
    if (req.method === "POST" && route === "/api/update-pr") {
      const { repo } = await repoBody(req);
      const repoModel = await repoFromModel(repo);
      requireTracked(repoModel);
      // Re-check this repo against live GitHub before running: pick up new advisories
      // (so a re-run targets them) and reconcile externally merged/closed PRs out of
      // Pending. Best-effort — a refresh failure falls back to the cached model.
      try {
        await gh.refreshRepoModel(config, repoModel);
      } catch (e) {
        console.warn(`refreshRepoModel(${repo}) failed, using cached model:`, e.message);
      }
      requireTracked(repoModel);
      if (!repoModel.pending && !["covered","blocked"].includes(repoModel.disposition?.state))
        fail(409, "Preview a new update plan before preparing an update.");
      const job = startUpdateJob(repoModel);
      return sendJSON(res, 200, { jobId: job.id, repo, status: job.status, model: repoModel });
    }

    // Start background update-PR jobs for many repos at once ("Fix All"). The
    // queue caps how many actually run concurrently; the rest wait their turn.
    if (req.method === "POST" && route === "/api/update-all") {
      assertLocal(req);
      const body = await readBody(req);
      if (!modelCache) modelCache = await gh.buildModel(config);
      const names = [...new Set(Array.isArray(body.repos) ? body.repos : [])];
      if (!names.length || !body.plans) fail(409, "Preview the selected update plans first.");
      // Validate the entire selection before starting any jobs.
      const selected = names.map(name => {
        gh.assertRepoName(name);
        const repo = modelCache.repos.find(x => x.name === name);
        if (!repo || !Workflow.canStart(repo) || findActiveJob(name) || fingerprint(repo) !== body.plans[name])
          fail(409, "Selection changed. Preview again before starting " + name + ".");
        return repo;
      });
      const rubies = installedRubies();
      for (const {name} of selected) {
        const ruby = Object.hasOwn(body.ruby || {},name) ? body.ruby[name] : null;
        if (ruby && !rubies.includes(ruby)) fail(409, "Choose an installed Ruby for " + name + ".");
      }
      const started = selected.map(repo => {
        const ruby = Object.hasOwn(body.ruby || {},repo.name) && body.ruby[repo.name];
        const job = startUpdateJob(repo, null, body.plans[repo.name], ruby || undefined);
        return { repo: repo.name, jobId: job.id, status: job.status };
      });
      return sendJSON(res, 200, { started, skipped: [], maxConcurrent: MAX_CONCURRENT });
    }

    // Open a batch of GitHub URLs as new tabs in the OS default browser. Done
    // server-side (via `open`/`xdg-open`) because a browser would popup-block a
    // loop of window.open() calls. URLs are validated to github.com only.
    if (req.method === "POST" && route === "/api/open-urls") {
      assertLocal(req);
      const body = await readBody(req);
      const urls = (Array.isArray(body.urls) ? body.urls : []).filter(
        (u) => typeof u === "string" && /^https:\/\/github\.com\/[A-Za-z0-9._\-/]+$/.test(u)
      );
      if (!urls.length) return sendJSON(res, 400, { error: "no valid github.com URLs" });
      try {
        if (process.platform === "darwin") {
          await run("open", urls); // `open` takes multiple URLs → tabs in the default browser
        } else if (process.platform === "win32") {
          for (const u of urls) await run("cmd", ["/c", "start", "", u]);
        } else {
          for (const u of urls) await run("xdg-open", [u]);
        }
        return sendJSON(res, 200, { opened: urls.length });
      } catch (e) {
        return sendJSON(res, 500, { error: e.message });
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  } catch (e) {
    if (!res.headersSent) sendJSON(res, e.status || 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`\n  Dependency Dashboard`);
  console.log(`  ────────────────────────────`);
  if (createdLocalFiles.length) {
    console.log(`  First run: created ${createdLocalFiles.length} local file(s) from templates (config + state).`);
  }
  console.log(`  Org:    ${config.org || "(unset — edit config.json: \"org\": \"your-github-org\")"}`);
  console.log(`  Serving ${url}  (bound to ${HOST} only)`);
  if (config.allowedHosts.length) console.log(`  Also trusted: ${config.allowedHosts.join(", ")}`);
  console.log(`  PRs:    ${config.draftPRs ? "draft" : "ready"} by default\n`);
  console.log(`  Open ${url} in your browser. Ctrl+C to stop.\n`);
  console.log(`  CI auto-fix: ${config.autoFixCI ? "ON" : "off"} (poll ${config.ciPollSeconds}s, mode ${config.claudeFix.permissionMode})\n`);
  console.log(`  EOL auto-upgrade: ${config.autoUpgradeEOL ? "ON" : "off"} (scan every ${config.eolPollHours}h)\n`);
  console.log(`  Gem constraint auto-bump: ${config.autoFixGemConstraints ? "ON" : "off"} (blocked gems → constraint-bump PR)\n`);
  console.log(`  Browser signoff: ${config.browserSignoff ? "ON" : "off"} (repos with ${signoff.SCRIPT} → ${signoff.CONTEXT} on each tool PR head)\n`);
  const sync = stateSync.status();
  if (sync.enabled) {
    console.log(`  State sync: ${sync.paused ? "PAUSED" : "ON"} (${sync.dir}, ${config.stateSyncSeconds}s after the last save)\n`);
  }
  startCIPoller();
  startEolPoller();
  startSequencePoller();
});
