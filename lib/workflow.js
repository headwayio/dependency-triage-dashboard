"use strict";

// Shared by the queue, its browser shortcuts and the server's update preflight.
const Workflow = (() => {
  const ghsaIds = r => [...new Set((r.packages || []).map(p => p.ghsa).filter(Boolean))].sort();
  const files = p => p.manifests?.length ? p.manifests : [p.manifest || ""];
  const folder = path => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
  const newer = (a, b) => String(a || "").localeCompare(String(b || ""), "en", { numeric: true });
  const severity = ["critical", "high", "medium", "low"];
  const rank = level => severity.indexOf(level) < 0 ? severity.length : severity.indexOf(level);
  const packageKey = (dir, ecosystem, name) => JSON.stringify([dir, ecosystem, name]);

  function plan(r) {
    const groups = new Map();
    const pairs = new Set();
    const bot = r.dependabotPRs?.prs || [];
    for (const p of r.packages || []) {
      for (const dir of new Set(files(p).map(folder))) {
        const key = packageKey(dir, p.ecosystem, p.pkg);
        pairs.add(key);
        const local = p.byDirectory?.[dir] ? { ...p, ...p.byDirectory[dir] } : p;
        const id = key + (local.majorRequired ? "major" : "regular");
        if (!groups.has(id)) groups.set(id, {
          dir, ecosystem: p.ecosystem, name: p.pkg, major: !!local.majorRequired, advisories: [],
          paths: new Set(), level: local.severity, from: local.installed, to: null,
          matches: bot.filter(pr => pr.pkg === p.pkg),
        });
        const g = groups.get(id);
        for (const f of files(p)) if (f && folder(f) === dir) g.paths.add(f);
        if (rank(local.severity) < rank(g.level)) g.level = local.severity;
        const target = local.target || local.patched;
        if (target && (!g.to || newer(target, g.to) > 0)) g.to = target;
        g.advisories.push(local);
      }
    }
    const rows = [...groups.values()].sort((a,b) => rank(a.level) - rank(b.level));
    return {
      rows, packages: pairs.size, paths: [...new Set(rows.flatMap(g => [...g.paths]))],
      same: rows.filter(g => !g.major), major: rows.filter(g => g.major),
      matches: bot.filter(pr => rows.some(g => g.matches.includes(pr))),
    };
  }

  // The plan splits major upgrades out. The dependency list shows both paths
  // together, keeping separate installations and their version targets distinct.
  function dependencyGroups(r) {
    const packages = new Map();
    for (const row of plan(r).rows) {
      const { dir, ecosystem, name, level, from } = row;
      const key = packageKey(dir, ecosystem, name);
      // Rows are severity ordered, so the first match has the highest severity.
      if (!packages.has(key)) packages.set(key, { dir, ecosystem, name, level, from, paths: new Set(), advisories: [] });
      const group = packages.get(key);
      for (const path of row.paths) group.paths.add(path);
      group.advisories.push(...row.advisories);
    }
    for (const group of packages.values()) {
      group.advisories.sort((a,b) => rank(a.severity) - rank(b.severity));
    }
    return [...packages.values()].sort((a,b) => rank(a.level) - rank(b.level) || a.name.localeCompare(b.name));
  }

  // A status names the next decision. A green build alone never means "ready".
  function readiness(p) {
    const ci = p.ci || {};
    const checks = ci.checks || [];
    const block = label => ({ group: "blocked", label });
    const wait = label => ({ group: "waiting", label });
    if (p.mergeable === "CONFLICTING" || p.mergeStateStatus === "DIRTY") return block("Resolve merge conflict");
    if (p.mergeStateStatus === "BEHIND") return block("Update branch");
    if (p.reviewDecision === "CHANGES_REQUESTED") return block("Changes requested");
    if (p.reviewUnresolved) return block("Address review threads");
    if (p.signoff === "FAILURE") return block("Browser signoff failed");
    if (ci.state === "failing") {
      const failed = checks.filter(c => (ci.failing || []).includes(c.name));
      return block(failed.length && failed.every(c => c.conclusion === "CANCELLED") ? "Checks canceled" : "Checks failing");
    }
    if (["QUEUED", "RUNNING", "PENDING"].includes(p.signoff))
      return wait(p.signoff === "QUEUED" ? "Browser signoff queued" : "Browser signoff running");
    if (ci.state === "pending") {
      if (checks.some(c => c.status === "IN_PROGRESS")) return wait("Checks running");
      return wait(checks.some(c => ["QUEUED", "WAITING"].includes(c.status)) ? "Checks queued" : "Checks pending");
    }
    if (ci.state === "none") return block("No checks reported");
    if (ci.state !== "passing") return ci.error ? block("Checks unavailable") : wait("Checking status");
    if (ci.signoffRequired && p.signoff !== "SUCCESS") return block("Browser signoff missing");
    if (p.draft) return { group: "draft", label: "Draft · CI passed" };
    if (p.reviewDecision !== "APPROVED") return p.reviewers?.length
      ? { group: "review", label: "Review requested" } : { group: "request", label: "Choose reviewer" };
    if (p.link?.blockedBy) return wait("Waiting on another PR");
    if (["BLOCKED", "UNKNOWN"].includes(p.mergeStateStatus) || p.mergeable !== "MERGEABLE")
      return block("Verify merge requirements");
    return { group: "ready", label: "Approved · CI passed" };
  }

  function clients(repos) {
    const m = new Map();
    for (const r of repos) {
      const email = r.contact?.email?.trim().toLowerCase();
      const key = email && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) ? "mail:" + email : "repo:" + r.name;
      if (!m.has(key)) m.set(key, { key, email: key.startsWith("mail:") ? email : "", repos: [] });
      m.get(key).repos.push(r);
    }
    return [...m.values()];
  }
  const needsNotice = r => !r.historyOnly && (!r.notifiedAt || r.newAdvisoryCount > 0);

  function queueBucket(group, active) {
    if (group === "publish") return "mine";
    if (active || group === "running") return "running";
    if (group === "review" || group === "waiting") return "waiting";
    if (group === "ready") return "ready";
    if (group === "quiet" || group === "covered") return "other";
    return "mine";
  }

  // Use known dependencies first, then mergeable work, then PR number as
  // a stable tie breaker. Unverified external PRs still need human review.
  function overlap(pr, open, parentOf) {
    const locks = p=>p.lockPaths || p.lockfiles || [];
    const byNumber = new Map((pr.collidesWith || []).map(p=>[p.number,p]));
    for (const p of open) {
      if (p === pr || byNumber.has(p.number) ||
          (p.baseRefName === pr.baseRefName && locks(p).some(f=>locks(pr).includes(f)))) byNumber.set(p.number,p);
    }
    byNumber.set(pr.number,pr);
    const rank = p => readiness(p).group === "ready" ? 0 : p.mergeable==="CONFLICTING" || p.mergeStateStatus==="DIRTY" ? 2 : 1;
    const sorted = [...byNumber.values()].sort((a,b)=>rank(a)-rank(b) || a.number-b.number);
    const seen = new Set(), result = [];
    function visit(p) {
      if (!p || seen.has(p.number)) return;
      seen.add(p.number);
      const parent = parentOf(p) || p.link?.blockedBy;
      visit(byNumber.get(Number(parent?.number || parent)));
      result.push({ ...p, shared:locks(p).filter(f=>locks(pr).includes(f) && (p!==pr || sorted.some(x=>x!==pr && locks(x).includes(f)))) });
    }
    sorted.forEach(visit);
    return result;
  }
  const canStart = r => r.classification === "maintained" && !r.pending && !r.archived &&
    !r.openPRs?.length && !["covered","blocked"].includes(r.disposition?.state) && !!r.packages?.length;
  const selectedPlans = (rows, selected) => rows.filter(x => x.group === "plan" && canStart(x.r) && selected.has(x.r.name)).map(x => x.r);
  const planKey = r => JSON.stringify([r.defaultBranch, r.classification, r.archived, r.counts?.total, r.disposition?.state,
    (r.packages || []).map(p => JSON.stringify([p.ecosystem,p.pkg,p.ghsa,files(p).slice().sort(),p.installed,p.target,p.majorRequired])).sort(),
    (r.openPRs || []).map(p=>p.number).sort(), (r.dependabotPRs?.prs || []).map(p=>p.number).sort()]);
  return { queueBucket, overlap, plan, dependencyGroups, readiness, clients, needsNotice, ghsaIds, selectedPlans, canStart, planKey, newer };
})();
if (typeof module !== "undefined") module.exports = Workflow;
