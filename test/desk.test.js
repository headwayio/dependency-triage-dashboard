"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startServer } = require("./helpers/harness");
const { outcome, resolverIssue } = require("../lib/outcomes");
const { queueBucket, overlap, needsNotice } = require("../lib/workflow");
const { packageChanges } = require("../lib/overlap");
const { ledger, snapshot, compare } = require("../lib/remediation");

test("a completed legacy update that could not run Bundler is actionable", () => {
  const job={kind:"update", status:"done", lines:[
    {type:"log",line:"mise ERROR No version is set for shim: bundle"},
    {type:"step",name:"Refreshing advisories"},
    {type:"done",changed:false}
  ]};
  assert.equal(outcome(job).code,"environment");
  assert.equal(outcome(job).tool,"ruby");
  assert.equal(resolverIssue(["bundle lock exited 1"]).code,"failed");
  assert.equal(resolverIssue(["pnpm not found on PATH"]).code,"environment");
  assert.equal(resolverIssue(["✓ Already patched"]),null);
});

test("update outcomes distinguish reviews, publications, no changes, blocked and failed runs", () => {
  const job={kind:"update",status:"done"};
  const done=result=>outcome({...job,result});
  assert.equal(outcome({...job,status:"running",review:{expiresAt:123}}).expiresAt,123);
  assert.equal(done({prUrl:"https://example.com/pr"}).code,"pr");
  assert.equal(done({changed:false}).code,"unchanged");
  assert.equal(done({blocked:[{}]}).code,"blocked");
  assert.equal(done({disposition:{state:"covered"}}).code,"covered");
  assert.equal(outcome({...job,status:"error",error:"Failure"}).code,"failed");
  assert.equal(outcome({...job,status:"error",error:"Review expired"}).code,"discarded");
});

test("local approvals need a decision even when the worker is running", () => {
  assert.equal(queueBucket("publish",true),"mine");
  assert.equal(queueBucket("blocked",true),"running");
  assert.equal(queueBucket("waiting",false),"waiting");
  assert.equal(queueBucket("ready",false),"ready");
  assert.equal(queueBucket("blocked",false),"mine");
  assert.equal(needsNotice({historyOnly:true}),false);
});

test("suggested order deduplicates PRs, respects parents and moves conflicts last", () => {
  const common={baseRefName:"main",lockfiles:["Gemfile.lock"]};
  const p={...common,number:1,mergeable:"CONFLICTING",collidesWith:[{...common,number:3}]};
  const group=overlap(p,[p,{...common,number:3},{...common,number:2,link:{blockedBy:3}},
    {...common,number:4,lockfiles:["yarn.lock"]}],()=>null);
  assert.deepEqual(group.map(x=>x.number),[3,2,1]);
  assert.deepEqual(group[0].shared,common.lockfiles);
});

test("patch evidence is taken from changed lockfile rows and missing patches are explicit", () => {
  const result=packageChanges([
    {filename:"app/Gemfile.lock",patch:"-    rack (3.1)\n+    rack (3.2)\n       child (~> 1)\n+      not_a_gem (1)"},
    {filename:"package-lock.json",patch:'     "node_modules/@acme/lib": {\n-      "version": "1"\n+      "version": "2"'},
    {filename:"pnpm-lock.yaml",patch:"+  'pkg@3.1.2':"},
    {filename:"yarn.lock",patch:'+"@scope/node@^2":'},
    {filename:"go.sum",patch:"+example.com/widget v1.2.3 hash"},
    {filename:"mix.lock"}
  ]);
  assert.deepEqual(result.packages,["@acme/lib","@scope/node","example.com/widget","pkg","rack"]);
  assert.equal(result.partial,true);
});

test("a shared advisory in two manifests is counted per installation across restarts", t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"triage-ledger-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const p={pkg:"pkg",ecosystem:"npm",ghsa:"GHSA-1",manifests:["yarn.lock","ui/yarn.lock"]};
  const repo={name:"example",packages:[p],counts:{total:2}};
  const entry=ledger(dir).begin(repo,123,"Update","main",Date.now());
  const after=snapshot({...repo,packages:[{...p,manifests:["ui/yarn.lock"],majorRequired:true},
    {...p,manifests:["yarn.lock"],ghsa:"GHSA-2"}]});
  const store=ledger(dir);
  assert.throws(()=>store.update(entry.id,"wrong",{}));
  store.update(entry.id,repo.name,{after});
  const [saved]=ledger(dir).list();
  const changes=compare(saved.before,saved.after);
  assert.deepEqual(changes.cleared.map(x=>x.file),["yarn.lock"]);
  assert.deepEqual(changes.remaining.map(x=>x.file),["ui/yarn.lock"]);
  assert.deepEqual(changes.added.map(x=>x.advisory),["GHSA-2"]);
  assert.equal(changes.majors.length,1);
  assert.equal(compare(saved.before,snapshot({counts:{total:0}})).cleared.length,2);
});

test("only explicitly linked repos share edits, and changed membership requires another review",async t=>{
  const server=await startServer();
  t.after(()=>server.stop());
  const save=(repo,opts={})=>server.request("/api/contact",{method:"POST",body:{repo,name:"Client",email:"a@example.com",...opts}});
  await save("web");
  await save("separate");
  await save("mobile",{source:"web"});
  const {body}=await save("web",{members:["web","mobile"],name:"Updated"});
  assert.equal(body.contacts.mobile.name,"Updated");
  assert.equal(body.contacts.separate.name,"Client");
  await save("mobile",{name:"Independent"});
  assert.equal((await save("web",{members:["web","mobile"]})).status,409);
  assert.equal((await server.request("/api/contacts")).body.contacts.mobile.name,"Independent");
});

test("a dashboard merge records the pre-merge snapshot and restricts rescan and dismissal to that record",async t=>{
  const server=await startServer();
  t.after(()=>server.stop());
  const post=(route,body)=>server.request("/api/"+route,{method:"POST",body});
  const repo="data-pipeline";
  const merge=await post("merge-pr",{repo,number:57});
  assert.equal(merge.status,200);
  const {id}=merge.body.record;
  const list=async()=> (await server.request("/api/remediations")).body.records;
  assert.equal((await list())[0].id,id);
  assert.equal((await post("remediations/dismiss",{repo,id})).status,409);
  assert.equal((await post("rescan",{repo:"other",id})).status,404);
  const scan=await post("rescan",{repo,id});
  assert.equal(scan.status,200,JSON.stringify(scan.body.error));
  assert.ok((await list())[0].changes);
  assert.equal((await post("remediations/dismiss",{repo,id})).status,200);
  assert.equal((await list())[0].dismissed,true);
});

test("unrelated nested lockfiles with the same name do not overlap",()=>{
  const {annotateForeignCollisions}=require("../lib/github");
  const pr={number:1,baseRefName:"main",lockfiles:["Gemfile.lock"],lockPaths:["app/Gemfile.lock"]};
  const other={number:2,baseRefName:"main",lockfiles:["Gemfile.lock"],lockPaths:["tools/Gemfile.lock"]};
  annotateForeignCollisions([pr],[{...other,files:[{path:"tools/Gemfile.lock"}]}]);
  assert.deepEqual(overlap(pr,[pr,other],()=>null).map(p=>p.number),[1]);
  annotateForeignCollisions([pr],[{...other,files:[{path:"app/Gemfile.lock"}]}]);
  assert.deepEqual(pr.collidesWith[0].lockPaths,["app/Gemfile.lock"]);
});

test("a valid plan cannot start with an unavailable Ruby selection",async t=>{
  const server=await startServer({scenario:"only-dependabot"});
  t.after(()=>server.stop());
  const post=(route,body)=>server.request("/api/"+route,{method:"POST",body});
  await server.request("/api/repos");
  const repo="data-pipeline";
  await post("classify",{repo,state:"maintained"});
  const {key}=(await post("plan-updates",{repos:[repo]})).body.plans[0];
  const result=await post("update-all",{repos:[repo],plans:{[repo]:key},ruby:{[repo]:"not-an-installed-version"}});
  assert.equal(result.status,409);
  assert.match(result.body.error,/installed Ruby/);
  assert.deepEqual((await server.request("/api/jobs")).body.jobs,[]);
});
