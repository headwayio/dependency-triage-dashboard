"use strict";

// Store navigation by repository and PR. A client group key may be an email,
// so it must never be serialized into a URL or browser history.
function rememberView(replace=false) {
  if (!DESK.started || DESK.restoring) return;
  const q=new URLSearchParams({space:DESK.space});
  const item=DESK.current;
  if (DESK.space==="inventory") {
    q.set("filter",STATE.complianceFilter);
    const r=STATE.compRows[STATE.compCursor];
    if (r) q.set("repo",r.name);
  } else {
    const filter=DESK.space==="notices"?DESK.noticeFilter:DESK.filter;
    if (filter!=="all") q.set("filter",filter);
    if (item) {
      q.set("repo",item.r.name);
      if (item.pr) q.set("pr",item.pr.number);
      if (item.scan) q.set("scan",item.scan.id);
      if (DESK.pane) q.set("tab",DESK.pane);
      if (DESK.inspected) q.set("detail","1");
    }
  }
  const hash="#"+q;
  if (location.hash!==hash) history[replace?"replaceState":"pushState"](null,"",hash);
  lsSet("desk.last",hash);
}

function openInventory(filter, name="") {
  goTo({space:"inventory",filter,repo:name});
}

function openRepo(name, number) {
  const inv=STATE.complianceData?.repos.find(r=>r.name===name);
  const r=STATE.model.repos.find(x=>x.name===name) || inv;
  if (!r) return openInventory("archived",name);
  if (r.classification==="monitored" && !number) return goTo({space:"notices",repo:name});
  if (r.pending || r.classification==="maintained") return goTo({space:"maintenance",repo:name,pr:number});
  openInventory(r.classification==="ignored"?"ignored":"untriaged",name);
}

function goTo(view,replace=false) {
  if (!STATE.model) return;
  DESK.restoring=true;
  try {
    const space=Object.hasOwn(SPACES,view.space)?view.space:"maintenance";
    STATE.compSelected.clear();
    STATE.alertSearch="";
    STATE.compCursor=0;
    STATE.tab=space==="inventory"?"compliance":space==="notices"?"monitored":"maintained";
    Object.assign(DESK,{space,key:"",pane:0,current:null,inspected:false});
    if (space==="inventory") {
      STATE.compSearch="";
      STATE.complianceFilter=Object.hasOwn(Object.prototype,view.filter)?"all":view.filter || "all";
      render();
      const i=STATE.compRows.findIndex(r=>r.name===view.repo);
      if (i>=0 && view.repo) setCursor(i);
    } else {
      const notices=space==="notices";
      if (notices) DESK.noticeFilter=["pending","contact","sent","quiet"].includes(view.filter)?view.filter:"all";
      else DESK.filter=Object.hasOwn(buckets,view.filter)?view.filter:"all";
      DESK.quiet=null;
      const all=notices?noticeRows():maintenanceRows();
      const matches=all.filter(x=>x.r.name===view.repo || x.client?.repos.some(r=>r.name===view.repo));
      let target=matches.find(x=>view.scan ? x.scan?.id===view.scan : view.pr ? x.pr?.number===Number(view.pr) : !x.scan && !x.pr) || matches[0];
      if (!target && !notices && view.repo) {
        const r=STATE.complianceData?.repos.find(x=>x.name===view.repo && x.classification==="maintained");
        if (r && !STATE.model.repos.some(x=>x.name===view.repo && x.counts.total)) {
          DESK.quiet=withoutAlerts(r);
          target=maintenanceRows().find(x=>x.r.name===view.repo);
        }
      }
      if (target) {
        DESK.folded.delete(target.group);
        if (!notices && DESK.filter!==target.bucket) DESK.filter="all";
        if (notices && DESK.noticeFilter!==target.group) DESK.noticeFilter="all";
        DESK.key=target.key;
        DESK.inspected=!replace || view.detail==="1" || !!view.pr || !!view.tab;
        if (/^[0-3]$/.test(view.tab)) DESK.pane=Number(view.tab);
      }
      render();
      $(".w-item.current")?.scrollIntoView({block:"nearest"});
      if ($(".w-detail")) $(".w-detail").scrollTop=0;
    }
  } finally { DESK.restoring=false; }
  rememberView(replace);
}

function restoreView() {
  const hash=location.hash || (!DESK.started && lsGet("desk.last","")) || "";
  DESK.started=true;
  if (!hash.startsWith("#space=")) { render(); rememberView(true); return; }
  goTo(Object.fromEntries(new URLSearchParams(hash.slice(1))),true);
}

function commands() {
  if (document.querySelector("dialog[open],.confirm-overlay,.modal-overlay")) return;
  const dialog=popupWork("Find a repository or action",
    `<label class="w-search">${icon("search")}<input class="command-search" type="search" placeholder="Repository, PR number or action" aria-label="Search commands"></label>
     <div class="command-list"></div><small>↑ ↓ to move · Enter to open · Esc to close</small>`);
  const input=$("input",dialog), list=$(".command-list",dialog);
  const options=[];
  const add=(label,hint,run)=>options.push({label,hint,run});
  for (const [space,label] of Object.entries(SPACES)) add(label,"Workspace",()=>goTo({space}));
  for (const [filter,label] of Object.entries(buckets).slice(1)) add(label,"Maintenance",()=>goTo({space:"maintenance",filter}));
  for (const [filter,label] of [["blocked","Dependabot issues"],["unknown","Enforcement unknown"],["monitored","Monitored"],["maintained","Maintained"],["ignored","Ignored"]])
    add(label,"Inventory",()=>openInventory(filter));
  for (const [id,label] of [["jobsBtn","Background jobs"],["settingsBtn","Settings"],["refreshBtn","Refresh dashboard"],["helpBtn","Keyboard shortcuts"]])
    add(label,"Action",()=>$("#"+id).click());
  add("Merge history","Maintenance",showResults);
  const repos=new Map([...(STATE.complianceData?.repos || []),...(STATE.model?.repos || [])].map(r=>[r.name,r]));
  for (const r of repos.values()) {
    add(r.name,r.classification || "Untriaged",()=>openRepo(r.name));
    for (const pr of r.openPRs || []) add(r.name+" #"+pr.number,pr.title,()=>openRepo(r.name,pr.number));
  }
  let index, shown;
  function highlight() {
    [...list.children].forEach((b,i)=>b.classList.toggle("chosen",i===index));
    list.children[index]?.scrollIntoView({block:"nearest"});
  }
  function paint() {
    const words=input.value.toLowerCase().trim().split(/\s+/);
    shown=options.filter(x=>words.every(w=>(x.label+" "+x.hint).toLowerCase().includes(w)));
    index=0;
    list.innerHTML=shown.map(x=>`<button><strong>${esc(x.label)}</strong><small>${esc(x.hint)}</small></button>`).join("") || "<p>No matches.</p>";
    list.querySelectorAll("button").forEach((b,i)=>b.onclick=()=>{
      dialog.close();
      Promise.resolve(shown[i].run()).catch(e=>toast(e.message));
    });
    highlight();
  }
  input.oninput=paint;
  input.onkeydown=e=>{
    if (!["ArrowUp","ArrowDown","Enter"].includes(e.key) || !shown.length) return;
    e.preventDefault();
    if (e.key==="Enter") return list.children[index].click();
    index=(index+shown.length+(e.key==="ArrowDown"?1:-1))%shown.length;
    highlight();
  };
  paint();
  input.focus();
}

function initDesk() {
  DESK.folded=new Set(lsGet("queue.folded","").split(",").filter(Boolean));
  $("#commandBtn").onclick=commands;
  $("#commandBtn kbd").textContent=/Mac/.test(navigator.platform)?"⌘ K":"Ctrl K";
  window.addEventListener("keydown",e=>{
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="k") {
      e.preventDefault(); e.stopPropagation(); commands();
    }
  },true);
  window.addEventListener("popstate",()=>restoreView());
  setInterval(paintFreshness,30000);
}

function paintFreshness() {
  const stamp=(name,at,busy,error,maxAge)=>{
    const age=at ? Math.max(0,Math.floor((Date.now()-new Date(at).getTime())/60000)) : null;
    const time=age===null?"not checked":age<1?"just now":age<60?age+"m ago":age<1440?Math.floor(age/60)+"h ago":Math.floor(age/1440)+"d ago";
    const stale=age!==null && age>maxAge;
    const title=[error,at && new Date(at).toLocaleString(),stale && "Refresh for current data"].filter(Boolean).join(" · ");
    return `<span class="${error || stale?"orange":""}" title="${esc(title)}">${busy?'<span class="spin"></span> ':""}${name} ${busy?"updating…":(error?"failed · ":stale?"stale · ":"")+time}</span>`;
  };
  $("#freshness").innerHTML=stamp("Alerts",STATE.model?.generatedAt,DESK.scanning,DESK.scanError,60)+stamp("CI",DESK.ciAt,DESK.checking,DESK.ciError,5);
}

function emptyWorkspace() {
  if (DESK.space==="notices" && !noticeRows().length) {
    if (DESK.inventoryError) return guidance("Could not check monitored repositories. "+DESK.inventoryError,"orange");
    if (!STATE.complianceData) return '<div class="w-blank">Checking monitored repositories…</div>';
    return `<div class="w-blank">${icon("mail")}<h2>No monitored repositories</h2>
      <p>Choose Monitor in Inventory to track a client’s alerts and prepare notices. Repositories with the same recipient share one draft.</p>
      ${flowButton("manage-monitored","Manage monitored repositories","primary")}</div>`;
  }
  if (STATE.alertSearch || DESK.filter!=="all" || DESK.noticeFilter!=="all" || DESK.folded.size)
    return `<div class="w-blank"><p>No items in this view.</p>${flowButton("reset","Show all")}</div>`;
  return '<div class="w-blank">No maintenance work in the current scan.</div>';
}

function withoutAlerts(r) { return {...r,historyOnly:true,counts:{critical:0,total:0},packages:[]}; }
function quietDetail(r) {
  const warning=["blocked","stale"].includes(r.dependabot?.state);
  return `<div class="w-title"><h2>${esc(r.name)}</h2>${external(r.url,"GitHub ↗")}</div>
    <h3>No open alerts reported</h3>${warning?guidance("Dependabot needs attention. Check its update history before relying on this result.","orange"):""}
    <div class="w-tools">${flowButton("inventory","Back to inventory")}${warning?flowButton("issues","Dependabot issues"):""}</div>`;
}

function nextLabel(o) {
  return {environment:"Fix setup & retry",blocked:"Resolve constraints",failed:"Inspect failure",covered:"Verify coverage",unchanged:"Check alerts"}[o.code] || "Open repository";
}
function outcomeTone(o) {
  return ["failed","environment","blocked","review"].includes(o.code)?"orange":["pr","covered"].includes(o.code)?"green":"sky";
}
function resultNote(r) {
  const last=DESK.recent.get(r.name);
  if (!last || activeJob(r)) return "";
  const o=last.outcome;
  return `<div class="w-box job-result"><div class="w-title"><strong>Last update ${pill(o.label,outcomeTone(o))}</strong>
    <small>${esc(new Date(last.endedAt).toLocaleString())}</small></div>${o.reason?`<p>${esc(o.reason)}</p>`:""}
    <div class="w-tools">${o.url?external(o.url,"Open PR ↗"):""}
      ${["environment","failed"].includes(o.code) && Workflow.canStart(r)?flowButton("retry",o.code==="environment"?"Fix setup & retry":"Preview again"):""}
      ${o.code==="covered"?flowButton("pane:2","Verify coverage"):""}
      ${flowButton("history","Session log","w-link")}</div></div>`;
}
function rubyChoice(plan) {
  const issue=DESK.recent.get(plan.name)?.outcome;
  if (issue?.tool!=="ruby") return "";
  if (!DESK.rubies.length) return guidance("No installed Ruby with Bundler found in mise. Install a project-compatible Ruby before retrying.","orange");
  return `<label class="run-ruby">Ruby for this run
    <select data-ruby="${esc(plan.name)}"><option value="">Project default</option>
    ${DESK.rubies.map(v=>`<option>${esc(v)}</option>`).join("")}</select></label>
    <p>Only used where a project has no pin. Your global Ruby stays unchanged.</p>`;
}

const packagesByPR=new Map();
const diffKey=(r,p)=>[r.name,p.number,p.ci?.headSha || p.headRefOid || STATE.model.generatedAt].join(":");
function overlapTable(r,pr,order) {
  const rows=order.map((p,i)=>{
    const data=packagesByPR.get(diffKey(r,p));
    const packages=data ? esc(data.error || data.packages.join(", ") || "Check diff")+(data.partial?" · partial":"") : "—";
    const parent=stackParentNumber(p,r) || p.link?.blockedBy;
    return [String(i+1),external(p.url,"#"+p.number+" "+p.title)+(p.number===pr.number?" "+pill("Selected","sky"):"")+
      (parent?`<small>After #${esc(parent)}</small>`:""),esc(p.shared.join(", ") || "Check diff"),packages];
  });
  return `<h3>Suggested merge order</h3><p>Review parents first, then ready PRs. Conflicting branches come last. Recheck each diff after merging a shared lockfile.</p>
    ${wTable(["Order","Pull request","Shared files","Package changes"],rows,"overlap")}
    <div class="w-tools">${flowButton("packages","Load package changes")}</div>
    ${guidance("Package names come from visible lockfile patches. Inspect the full diff for omissions. Only tool PRs can be consolidated.")}`;
}
async function loadPackages(r,pr,b) {
  const order=Workflow.overlap(pr,r.openPRs,p=>stackParentNumber(p,r));
  let done=0;
  for (const p of order) {
    if (DESK.current?.pr!==pr || DESK.pane!==1) return;
    b.textContent="Checking "+(++done)+" / "+order.length;
    const key=diffKey(r,p);
    try { packagesByPR.set(key,await postJSON("/api/pr-packages",{repo:r.name,number:p.number})); }
    catch { packagesByPR.set(key,{error:"Unavailable · check diff"}); }
  }
  if (DESK.current?.pr===pr && DESK.pane===1) chooseWork(STATE.compCursor,false);
}

function asScan(record) {
  const label=record.after ? record.after.alerts ? qty(record.after.alerts,"remaining alert"):"No open alerts" : "Awaiting rescan";
  return {...record,label};
}
async function loadResults() {
  const {records}=await getJSON("/api/remediations");
  DESK.records=records;
  const scans=new Map();
  for (const record of records) {
    if (record.dismissed) continue;
    const current=DESK.rescans.get(record.id);
    scans.set(record.id,current?.running?current:asScan(record));
  }
  DESK.rescans=scans;
}

function beginRescan(r,record) {
  const scan=asScan(record);
  DESK.rescans.set(scan.id,scan);
  DESK.filter="all"; DESK.folded.delete("rescan"); STATE.alertSearch="";
  DESK.key=r.name+"/scan-"+scan.id;
  runRescan(scan).catch(e=>toast(e.message));
  rememberView();
}
async function runRescan(scan) {
  if (scan.running) return;
  scan.running=true;
  scan.label="Scanning base…";
  render();
  try {
    const fresh=await postJSON("/api/rescan",{repo:scan.repo,id:scan.id});
    const original=STATE.model.repos.find(x=>x.name===scan.repo);
    if (original) Object.assign(original,fresh);
    else if (fresh.counts.total || fresh.pending) STATE.model.repos.push(fresh);
    scan.running=false;
    await loadResults();
  } catch(e) { scan.label="Scan unavailable · retry"; throw e; }
  finally { scan.running=false; render(); }
}
function scanDetail(scan,archived=false) {
  let html=`<h3>PR #${esc(scan.number)} · ${esc(scan.label)}</h3>
    <p>${esc(scan.title)} · ${esc(new Date(scan.at).toLocaleString())}</p>`;
  if (!scan.changes) return html+guidance("Waiting for a successful scan of "+scan.base+".");
  const {changes:c}=scan;
  html+=`<p>${scan.before.alerts} open alerts before → ${scan.after.alerts} after · ${esc(new Date(scan.checkedAt).toLocaleString())}</p>
    ${guidance("Compared with the "+new Date(scan.scannedAt || scan.at).toLocaleString()+" snapshot. GitHub reports can lag. Other changes to the branch may also affect these totals.")}`;
  for (const [key,label] of [["cleared","No longer reported"],["remaining","Remaining findings"],["added","New findings"],["majors","Outstanding major upgrades"]]) {
    const findings=c[key];
    html+=`<details class="w-box"><summary>${label} ${pill(findings.length)}</summary>${findings.length?wTable(["Package","Advisory","Manifest","Target"],findings.map(f=>[esc(f.pkg),esc(f.advisory),esc(f.file || "—"),esc(f.target || "—")])):"<p>None in this scan.</p>"}</details>`;
  }
  return html+(archived || scan.running?"":flowButton("dismiss-scan","Move to history"));
}
async function showResults() {
  await loadResults();
  popupWork("Merge history",DESK.records.map(rec=>`<div class="w-box"><div class="w-title">
    <strong>${esc(rec.repo)} #${rec.number}</strong>${flowButton("result:"+rec.id,"View result")}</div>
    <small>${esc(new Date(rec.at).toLocaleString())} · ${esc(asScan(rec).label)}</small></div>`).join("") ||
    guidance("Default-branch PRs merged from this dashboard will appear here with their before and after scans."));
}
function showResult(id) {
  const record=DESK.records.find(rec=>rec.id===id);
  if (record.dismissed) return popupWork(record.repo,scanDetail(asScan(record),true));
  goTo({space:"maintenance",repo:record.repo,scan:id});
}

function repoLinks(r) {
  return `<span class="repo-links">${flowButton("go:"+r.name,r.name,"w-link")}
    <a href="${esc(r.url)}" target="_blank" rel="noopener" aria-label="Open ${esc(r.name)} on GitHub" title="Open on GitHub">↗</a></span>`;
}
function protectionSummary(repos) {
  const byReason=new Map();
  for (const r of repos) {
    const reason=r.protection.why || "Access unavailable";
    byReason.set(reason,(byReason.get(reason) || 0)+1);
  }
  return [...byReason].map(([reason,n])=>`<div class="w-note access-note">${icon("info","orange")}
    <span>Enforcement unknown for ${qty(n,"repository","repositories")} in this view · ${esc(reason)}. Check access before changing branch protection.</span></div>`).join("");
}
function dependabotIssues(repos) {
  if (!repos.length) return "";
  const issues=[];
  for (const r of repos) {
    const db=r.dependabot;
    if (db.state==="blocked") issues.push({repo:r.name,r,ecosystem:"Repository",action:"Grant Dependabot read access to "+(db.blockedBy || []).join(", ")});
    for (const item of db.stale || []) issues.push({...item,r,repo:r.name,action:item.atLimit?"Review open PRs at the limit":"Check schedule and recent runs"});
  }
  const sort=DESK.issueSort || {key:"repo",dir:1};
  issues.sort((a,b)=>sort.dir*Workflow.newer(a[sort.key] ?? "",b[sort.key] ?? "") || a.repo.localeCompare(b.repo));
  const columns={repo:"Repository",ecosystem:"Ecosystem",interval:"Schedule",ageDays:"Last run",openPRs:"Open / limit",action:"Next step"};
  const th=Object.entries(columns).map(([key,label])=>{
    const dir=sort.key===key?sort.dir:0;
    return `<th scope="col" aria-sort="${dir===1?"ascending":dir?"descending":"none"}">${flowButton("sort-issues:"+key,label+(dir===1?" ↑":dir?" ↓":""),"w-link")}</th>`;
  }).join("");
  return `<div class="comp-warn issue-list"><div class="w-scroll"><table class="w-table">
    <thead><tr>${th}</tr></thead><tbody>${issues.map(x=>`<tr>
      <td>${repoLinks(x.r)}</td><td>${esc(x.ecosystem)}</td><td>${esc(x.interval || "—")}${x.staleAfterDays?`<small>Flag after ${x.staleAfterDays}d</small>`:""}</td>
      <td>${!x.interval?"—":x.ageDays==null?"No run found":x.ageDays+"d ago"}</td>
      <td>${x.openPRs==null?"—":x.openPRs+" / "+(x.prLimit ?? "—")}</td>
      <td>${external(x.r.url+(x.atLimit?"/pulls":"/network/updates"),x.action+" ↗")}</td></tr>`).join("")}</tbody>
    </table></div></div>`;
}
