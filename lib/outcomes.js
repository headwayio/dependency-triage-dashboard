"use strict";

// Classify what happened, independently of whether the worker finished. Also
// understand older saved sessions that have only log lines and a done event.
function resolverIssue(notes = [], lines = []) {
  const messages = [...lines.map(e=>e.line || e.message), ...notes].filter(Boolean);
  const first = pattern => messages.find(line => pattern.test(line));
  const ruby = first(/No version is set for shim:\s*(?:bundle|ruby)\b|No Ruby version is selected for Bundler/i);
  if (ruby) return { code:"environment", reason:"No Ruby version is selected for Bundler. Choose an installed Ruby for this run or configure the project’s Ruby version.", tool:"ruby" };
  const missing = first(/not (?:found on PATH|installed)|isn't installed|no .*toolchain was available|command not found|No version is set for shim|(?:PHP|toolchain|Elixir\/mix) is unavailable|Bundler degraded|(?:spawn \S+ )?ENOENT/i);
  if (missing) return {code:"environment", reason:String(missing).slice(0,450)};
  const failure = first(/exited (?:non-zero|[1-9]\d*)|(?:resolution|lockfile regeneration) failed|could not resolve dependencies/i);
  if (failure) return {code:"failed",reason:String(failure).slice(0,450)};
  return null;
}

function outcome(job) {
  const lines = job.lines || job.log || [];
  const result = job.result || lines.findLast(e=>e.type==="done") || {};
  const url = result.prUrl || result.prs?.[0]?.url || result.prUrls?.[0] || job.prUrl;
  const item = (code,label,reason="",extra={}) => ({code,label,reason,...extra});
  if (job.review) return item("review","Awaiting approval","",{expiresAt:job.review.expiresAt});
  if (job.status==="queued") return item("queued","Queued");
  if (job.status==="running") return item("running","Running");
  const issue = resolverIssue(result.notes, [...lines,{message:job.error}]);
  if (job.status==="error" && /review expired|local changes discarded|repository (?:is now )?ignored/i.test(job.error))
    return item("discarded","Unpublished",job.error);
  if (job.status==="done" && url && result.changed===false) return item("pr","PR unchanged",issue?.reason,{url});
  if (job.status==="done" && url && ["update","upgrade","bump","major","unblock","rollup"].includes(job.kind))
    return item("pr",job.existingPR ? "PR updated" : "PR created",issue?.reason,{url});
  if (job.status==="done" && !["update","upgrade","bump","major","unblock","rollup"].includes(job.kind)) return item("complete","Completed");
  if (issue?.code==="environment") return item("environment","Environment error",issue.reason,{tool:issue.tool});
  if (job.status==="error") return item("failed",job.kind==="update"?"Update failed":"Job failed",job.error);
  if (result.disposition?.state==="blocked" || result.blocked?.length)
    return item("blocked","Dependency blocked",result.notes?.at(-1) || "Review the constraints preventing this update.");
  if (issue) return item("failed","Update failed",issue.reason);
  if (result.disposition?.state==="covered") return item("covered","Already covered","The existing constraints allow the patched versions.");
  if (result.changed===false || job.kind==="update") return item("unchanged","No changes",result.notes?.at(-1) || "No PR was opened. Check remaining alerts.");
  return item("complete","Completed");
}
module.exports={outcome,resolverIssue};
