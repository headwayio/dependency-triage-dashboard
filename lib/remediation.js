"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {plan} = require("./workflow");

// The same advisory can affect two packages, or two separate installations.
// Compare those findings individually, independently of GitHub's raw alert total.
function snapshot(repo) {
  const findings = new Map();
  for (const row of plan(repo).rows) {
    for (const p of row.advisories) {
      const paths = (p.manifests?.length ? p.manifests : [p.manifest || ""]).filter(f=>!f || row.paths.has(f));
      for (const file of paths) {
        const advisory = p.ghsa || p.url || p.summary;
        const id = JSON.stringify([p.ecosystem,p.pkg,file,advisory]);
        findings.set(id,{id,pkg:p.pkg,advisory,file,major:row.major,target:p.target || p.patched || null});
      }
    }
  }
  return {alerts:repo.counts.total, findings:[...findings.values()]};
}

function compare(before, after) {
  const old = new Set(before.findings.map(f=>f.id));
  const now = new Set(after.findings.map(f=>f.id));
  return {
    cleared:before.findings.filter(f=>!now.has(f.id)),
    remaining:after.findings.filter(f=>old.has(f.id)),
    added:after.findings.filter(f=>!old.has(f.id)),
    majors:after.findings.filter(f=>f.major)
  };
}

function ledger(dir, touched = ()=>{}) {
  const file = path.join(dir,"remediation-history.json");
  function list() {
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data.records)) throw new Error("Invalid remediation history");
    return data.records;
  }
  function save(records) {
    const temp = file+"."+randomUUID()+".tmp";
    fs.writeFileSync(temp, JSON.stringify({records},null,2)+"\n",{mode:0o600});
    fs.renameSync(temp,file);
    touched();
  }
  function begin(repo, number, title, base, scannedAt) {
    const records = list();
    const record = {id:randomUUID(),repo:repo.name,number,title,base,at:Date.now(),scannedAt,before:snapshot(repo)};
    save([record,...records]);
    return record;
  }
  function update(id, repo, changes) {
    const records = list();
    const i = records.findIndex(x=>x.id===id && x.repo===repo);
    if (i<0) throw new Error("No matching remediation record");
    Object.assign(records[i],changes);
    save(records);
    return records[i];
  }
  return {list,begin,update};
}
module.exports={ledger,snapshot,compare};
