"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { startServer } = require("./helpers/harness");
const Workflow = require("../lib/workflow");
const { waitForReview, checkStagedUpdate, fingerprint } = require("../lib/preflight");
const { annotatePackages } = require("../lib/github");
const { buildNotice } = require("../lib/email");
const { checkProtection } = require("../lib/protection");

const repo = "data-pipeline";
const sample = { name: repo, classification:"maintained", defaultBranch:"main", packages:[
  { pkg:"dep", ecosystem:"npm", ghsa:"GHSA-1", installed:"1.0", target:"1.2", severity:"high" },
] };
const post = (server, endpoint, body) => server.request("/api/"+endpoint, { method:"POST", body });
async function boot(t, scenario="only-dependabot") {
  const server = await startServer({ scenario });
  t.after(()=>server.stop());
  await server.request("/api/repos");
  return server;
}

test("a package can need a major in one project and a patch in another", () => {
  const packages=[{ ...sample.packages[0], patched:"2.1.0", manifests:["yarn.lock","ui/package-lock.json"] }];
  annotatePackages(packages, null, { ".":{dep:"2.0.0"},ui:{dep:"1.0.0"} });
  const plan=Workflow.plan({packages});
  assert.equal(plan.packages,2);
  assert.equal(plan.same[0].dir,".");
  assert.equal(plan.major[0].dir,"ui");
  assert.equal(plan.major[0].from,"1.0.0");
});

test("mixed advisory floors and Dependabot matches do not double-count package names", () => {
  const p=sample.packages[0];
  const plan=Workflow.plan({ packages:[p,{...p,target:"1.10"},{...p,target:"2",majorRequired:true}],
    dependabotPRs:{prs:[{pkg:"dep",number:12},{pkg:"other",number:13}]} });
  assert.equal(plan.packages,1);
  assert.equal(plan.same[0].to,"1.10");
  assert.equal(plan.major.length,1);
  assert.equal(plan.matches.length,1);
});

test("dependency details combine upgrade paths by installation and put critical findings first", () => {
  const p = { ...sample.packages[0], manifests: ["package-lock.json","ui/package-lock.json"],
    byDirectory: {".":{installed:"1.0"},ui:{installed:"1.1"}} };
  const major = { ...p, manifests:["ui/package-lock.json"], severity:"critical",
    target:"2.0", majorRequired:true, ghsa:"GHSA-2" };
  const other = { ...p, ecosystem:"rubygems", manifests:["Gemfile.lock"], ghsa:"GHSA-3" };
  const r = { packages:[p, major, other] };
  const groups = Workflow.dependencyGroups(r);
  assert.equal(groups.length, Workflow.plan(r).packages);
  assert.equal(groups.length, 3);
  const ui = groups[0];
  assert.equal(ui.dir, "ui");
  assert.equal(ui.level, "critical");
  assert.deepEqual([...ui.paths], ["ui/package-lock.json"]);
  assert.deepEqual(ui.advisories.map(a=>[a.ghsa,a.installed,a.target]),
    [["GHSA-2","1.1","2.0"],["GHSA-1","1.1","1.2"]]);
  assert.equal(groups.find(g=>g.ecosystem==="npm" && g.dir===".").from, "1.0");
  assert.equal(Workflow.dependencyGroups({}).length, 0);
});

test("approval never hides failed CI, missing signoff, drafts or conflicts", () => {
  const good={reviewDecision:"APPROVED",ci:{state:"passing"},mergeable:"MERGEABLE"};
  assert.equal(Workflow.readiness(good).group,"ready");
  for(const change of [{mergeable:"CONFLICTING"},{draft:true},{ci:{state:"failing"}},{ci:{state:"none"}},
    {ci:{state:"passing",signoffRequired:true}},{signoff:"RUNNING"},{reviewUnresolved:1}])
    assert.notEqual(Workflow.readiness({...good,...change}).group,"ready");
  const label=(state,status,conclusion)=>Workflow.readiness({ci:{state,checks:[{name:"test",status,conclusion}],failing:["test"]}}).label;
  assert.equal(label("pending","QUEUED"),"Checks queued");
  assert.equal(label("pending","IN_PROGRESS"),"Checks running");
  assert.equal(label("failing","COMPLETED","CANCELLED"),"Checks canceled");
});

test("a filtered batch cannot include hidden, blocked or already-open repos",()=>{
  const rows=[sample,{...sample,name:"pending",pending:true},{...sample,name:"blocked",disposition:{state:"blocked"}}]
    .map(r=>({r,group:"plan"}));
  assert.deepEqual(Workflow.selectedPlans(rows,new Set([repo,"hidden","pending","blocked"])),[sample]);
  assert.deepEqual(Workflow.selectedPlans(rows,new Set()),[]);
  assert.notEqual(fingerprint(sample),fingerprint({...sample,defaultBranch:"release"}));
});

test("clients group only on a shared email and use one greeting",()=>{
  const contacts=["A@example.com","a@example.com","",""].map((email,i)=>({...sample,name:"app-"+i,contact:{name:"Casey",email}}));
  const groups=Workflow.clients(contacts);
  assert.equal(groups.length,3);
  assert.equal(groups[0].repos.length,2);
  const notice=buildNotice(groups[0].repos,{});
  assert.equal(notice.text.split("Hi Casey,").length,2);
  assert.ok(notice.text.includes("Thanks,"));
});

test("notifying requires an unchanged preview, keeps history and rejects duplicate submissions",async t=>{
  const server=await boot(t);
  await post(server,"classify",{repo,state:"monitored"});
  const names={repos:[repo]};
  const first=await post(server,"notice",names);
  assert.equal(first.status,200);
  await post(server,"contact",{repo,name:"Test",email:"test@example.com"});
  assert.equal((await post(server,"notice",{...names,record:true,snapshots:first.body.snapshots})).status,409);
  const second=await post(server,"notice",names);
  const confirm={...names,record:true,snapshots:second.body.snapshots};
  assert.equal((await post(server,"notice",confirm)).status,200);
  assert.equal((await post(server,"notice",confirm)).status,409);
  const third=await post(server,"notice",names);
  const recorded=await post(server,"notice",{...names,record:true,manual:true,snapshots:third.body.snapshots});
  assert.equal(recorded.body.repos[0].noticeHistory.length,2);
  assert.equal(recorded.body.repos[0].noticeHistory[1].to,"test@example.com");
});

test("ignoring a previously monitored repo prevents new notices and update work and keeps its history",async t=>{
  const server=await boot(t);
  const names={repos:[repo]};
  await post(server,"classify",{repo,state:"monitored"});
  const draft=await post(server,"notice",names);
  assert.equal(draft.status,200);
  const change=await post(server,"classify",{repo,state:"ignored",note:"App retired"});
  assert.equal(change.body.engagement.note,"App retired");
  assert.equal((await post(server,"notice",{...names,record:true,snapshots:draft.body.snapshots})).status,409);
  assert.equal((await post(server,"notify",{repo})).status,409);
  assert.equal((await post(server,"update-pr",{repo})).status,409);
  assert.equal((await post(server,"update-all",names)).status,409);
  assert.equal((await post(server,"plan-updates",names)).body.plans[0].reason,"Ignored");
  assert.deepEqual((await server.request("/api/jobs")).body.jobs,[]);
  await post(server,"classify",{repo,state:"monitored",note:"Re-engaged"});
  assert.equal((await post(server,"notice",names)).status,200);
  const history=(await server.request("/api/engagement-log?repo="+repo)).body.log;
  assert.ok(history.some(e=>e.to==="ignored" && e.note==="App retired"));
});

test("stale update previews and stale review ids never start publication",async t=>{
  const server=await boot(t);
  await post(server,"classify",{repo,state:"maintained"});
  const preview=await post(server,"plan-updates",{repos:[repo]});
  assert.equal(preview.status,200);
  const plan=preview.body.plans[0];
  assert.ok(plan.key);
  await post(server,"classify",{repo,state:"monitored"});
  assert.equal((await post(server,"update-all",{repos:[repo],plans:{[repo]:plan.key}})).status,409);
  assert.equal((await post(server,"review-update",{repo,jobId:"job-1",reviewId:"old",publish:true})).status,409);
  assert.deepEqual((await server.request("/api/jobs")).body.jobs,[]);
});

test("manual fixes never fall through to a sibling PR",async t=>{
  const server=await boot(t,"rollup-mix");
  assert.equal((await post(server,"fix-ci",{repo})).status,409);
  assert.equal((await post(server,"fix-ci",{repo,number:90,headSha:"outdated"})).status,409);
  assert.ok(server.ghArgs().some(args=>args.includes("pr view 90 ")));
});

test("paused updates require a positive decision and expire closed",async()=>{
  const job={};
  const review=waitForReview(job,{diff:"..."},()=>{});
  assert.ok(job.review.id);
  job.decide(true);
  await review;
  assert.equal(job.review,undefined);
  const cancel=waitForReview(job,{},()=>{});
  job.decide(false);
  await assert.rejects(cancel,/discarded/);
  await assert.rejects(waitForReview(job,{},()=>{},10),/expired/);
});

test("a different staged tree cannot be published under an earlier approval",async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"triage-tree-"));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>execFileSync("git",args,{cwd,stdio:"pipe"});
  git("init","-b","main");
  git("-c","user.name=Fixture","-c","user.email=test@example.com","commit","--allow-empty","-m","fixture");
  git("remote","add","origin",cwd);
  const write=text=>{fs.writeFileSync(path.join(cwd,"package.json"),text);git("add","package.json");};
  write('{"overrides":{}}');
  await checkStagedUpdate(cwd,[],async data=>{assert.equal(data.manifest,true);assert.equal(data.overrides,true);});
  await assert.rejects(checkStagedUpdate(cwd,[],async()=>write("{}")),/checkout changed/);
});

test("permission denial and unrelated branch rules cannot prove protection",async()=>{
  const read=async(_,args)=>{
    if(args[1].includes("/rules/branches/"))return {code:0,stdout:"[]"};
    if(args[1].includes("/branches/"))return {code:0,stdout:'{"protected":false}'};
    return {code:0,stdout:'[{"name":"release only","enforcement":"active","target":"branch"}]'};
  };
  const result=await checkProtection("org/repo","main",null,read);
  assert.equal(result.protected,false);
  const denied=await checkProtection("org/repo","main",null,async()=>({code:1,stderr:"HTTP 403"}));
  assert.equal(denied.protected,null);
  assert.match(denied.why,/restricted/);
});

test("a new batch pauses for diff review and publishes only the approved tree to a local git remote",async t=>{
  const server=await boot(t,"local-review");
  await post(server,"classify",{repo,state:"maintained"});
  const repos=[repo];
  const plan=(await post(server,"plan-updates",{repos})).body.plans[0];
  assert.equal(plan.reason,null);
  const result=await post(server,"update-all",{repos,plans:{[repo]:plan.key}});
  const jobId=result.body.started[0].jobId;
  let job;
  for(let i=0;i<120;i++){
    job=(await server.request("/api/jobs")).body.jobs.find(j=>j.id===jobId);
    if(job.reviewId||job.status!=="running")break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(job.reviewId,JSON.stringify(job));
  const payload={repo,jobId,reviewId:job.reviewId};
  const changes=await post(server,"review-update",payload);
  assert.match(changes.body.diff,/fixture v1.0.1/);
  assert.ok(!server.ghArgs().some(s=>s.startsWith("pr create ")));
  assert.equal((await post(server,"review-update",{...payload,publish:true})).status,200);
  const done=await server.waitForJob(jobId);
  assert.equal(done.status,"done",done.error);
  assert.equal(done.prUrl,"https://github.com/acme-corp/data-pipeline/pull/1024");
  assert.equal((await post(server,"review-update",{...payload,publish:true})).status,409);
});
