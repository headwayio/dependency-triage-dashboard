"use strict";

// A queue entry is a decision, keyed separately from the underlying repo. Keep
// the selected PR stable when a background poll moves it between groups.
const DESK = {
  space: "maintenance", rows: [], key: "", current: null, pane: 0, jobs: [],
  filter:"all", folded:new Set(), recent:new Map(), rubies:[], records:[],
  noticeFilter: "all", noticeSelections: new Map(), rescans: new Map(), positions: new Map(), inspected: false,
};
const SPACES = { maintenance: "Maintenance", notices: "Client notices", inventory: "Inventory & compliance" };
const QUEUES = {
  publish:"Review local changes", blocked:"Resolve blockers", ready:"Ready to merge",
  rescan:"Post-merge verification", draft:"Prepare for review", request:"Request review",
  plan:"Plan updates", follow:"Remaining upgrades", running:"Running locally",
  review:"Awaiting review", waiting:"Checks & dependencies", covered:"Covered", quiet:"No open alerts",
};
const shapes = {
  layers: "M2 7 12 2 22 7 12 12Z M2 12 12 17 22 12 M2 17 12 22 22 17",
  pr: "M6 8v8M3 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0M18 16V9Q18 5 14 5h-2M15 2l-3 3 3 3",
  file: "M5 2h9l5 5v15H5ZM14 2v6h5M8 12h8M8 16h6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15 21 21",
  branch: "M6 3v13M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0M18 9q0 7-10 8M21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  mail: "M2 4h20v16H2ZM2 5l10 8L22 5",
  copy: "M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h1",
  refresh: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5",
  monitor: "M4 3h16a2 2 0 0 1 2 2v11H2V5a2 2 0 0 1 2-2ZM12 16v5M8 21h8",
  comment: "M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 2-2Z",
  right: "m9 6 6 6-6 6", info:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 11v5M12 7v.5",
  ok: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7",
  wait:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v6l4 2",
};
const icon = (name, tone = "") => `<svg class="wi ${tone}" viewBox="0 0 24 24" aria-hidden="true"><path d="${shapes[name]}"/></svg>`;
const pill = (s, tone = "") => `<span class="w-pill ${tone}">${esc(s)}</span>`;
const qty = (n, unit, plural = unit + "s") => `${n} ${n === 1 ? unit : plural}`;
const flowButton = (action, label, cls = "") => `<button data-work="${esc(action)}" class="${cls}">${esc(label)}</button>`;
const external = (url, label, cls = "") => /^https:\/\//i.test(url || "")
  ? `<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
const guidance = (s, tone = "") => `<div class="w-note ${tone}">${icon("info")}<span>${esc(s)}</span></div>`;
const checkLine = (title, value, tone = "") => `<div class="w-check">${icon(tone === "green" ? "ok" : tone === "orange" ? "info" : "wait", tone)}<b>${esc(title)}</b><span>${esc(value)}</span></div>`;
const wTable = (titles, rows, cls = "") => `<div class="w-panel w-scroll"><table class="w-table ${cls}"><thead><tr>${titles.map(t=>`<th scope="col">${esc(t)}</th>`).join("")}</tr></thead><tbody>${rows.map(cols=>`<tr>${cols.map(c=>`<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const activeJob = r => ["queued", "running"].includes(JOBS.get(r.name)?.status) ||
  DESK.jobs.some(j=>j.repo===r.name && ["queued","running"].includes(j.status));
const buckets = {all:"All",mine:"Needs me",running:"Running",waiting:"Waiting on others",ready:"Ready to merge"};
const focusPR = r => DESK.current?.r === r ? DESK.current.pr : null;
const workspaceNarrow = () => matchMedia("(max-width: 850px)").matches;

function renderSummary() {
  const repos = STATE.model?.repos.filter(r => !r.archived && (r.pending || r.classification === "maintained")) || [];
  const totals = summaryOf(repos);
  $("#summary").innerHTML = DESK.space === "maintenance"
    ? `<strong>${totals.total}</strong> open alerts ${pill(totals.critical + " critical", "red")}` : "";
}

function renderTabs() {
  $("#tabs").innerHTML = Object.entries(SPACES).map(([key,label]) =>
    `<button data-tab="${key}" class="tab ${DESK.space === key ? "active" : ""}" aria-label="${label}" aria-pressed="${DESK.space === key}">${key==="inventory"?"Inventory<span> &amp; compliance</span>":label}</button>`).join("");
  $("#tabs").querySelectorAll("button").forEach(b => b.onclick = () => changeSpace(b.dataset.tab));
}

function changeSpace(key) {
  if (!SPACES[key]) return;
  DESK.positions.set(DESK.space, { key: DESK.key, pane: DESK.pane, term: STATE.alertSearch, scroll: $(".w-list")?.scrollTop || 0 });
  const saved = DESK.positions.get(key);
  Object.assign(DESK, { space:key, key:saved?.key || "", pane:saved?.pane || 0, current:null, inspected:false });
  STATE.alertSearch = saved?.term || "";
  STATE.tab = key === "inventory" ? "compliance" : key === "notices" ? "monitored" : "maintained";
  STATE.compCursor = 0;
  STATE.compSelected.clear();
  STATE.compRows = [];
  render();
  if ($(".w-list")) $(".w-list").scrollTop = saved?.scroll || 0;
  if (key === "inventory") loadComplianceData();
  if (key === "maintenance") pollPRStatus();
  rememberView();
}

function maintenanceRows() {
  const groups = Object.fromEntries(Object.keys(QUEUES).map(k => [k, []]));
  const pending = new Set(partition().maintained);
  const add = (r,group,label,pr=null,id="",scan=null) => {
    const key = r.name + "/" + (pr ? "#" + pr.number : id || group);
    const running = activeJob(r) || scan?.running;
    if (group==="plan" && running) group="running";
    const checking = group==="waiting" && (pr?.signoff==="RUNNING" || pr?.ci?.checks?.some(c=>c.status==="IN_PROGRESS"));
    const bucket=Workflow.queueBucket(group, running || checking);
    groups[group].push({r,pr,group,key,label,scan,bucket});
  };
  for (const r of STATE.model.repos) {
    if (r.archived || (!r.pending && r.classification !== "maintained")) continue;
    const j = JOBS.get(r.name) || DESK.jobs.find(job=>job.repo===r.name && ["queued","running"].includes(job.status));
    const review = j?.reviewId || DESK.jobs.find(job => job.repo === r.name && job.reviewId)?.reviewId;
    if (review) add(r,"publish","Approve or discard diff",null,"update");
    else if (pending.has(r) && !r.pending && r.counts.total) {
      const plan = Workflow.plan(r);
      const last=DESK.recent.get(r.name)?.outcome;
      const label = activeJob(r) ? (j?.status === "queued" ? "Queued locally" : "Preparing update…") :
        ["environment","failed","blocked","unchanged"].includes(last?.code) ? last.label+" · "+qty(r.counts.total,"alert") :
        r.disposition?.state === "blocked" ? "Resolve constraints" : qty(plan.packages,"package") + " · " + qty(r.counts.total,"alert");
      add(r,"plan",label,null,"update");
    } else if (!r.pending && r.disposition?.state === "covered") add(r,"covered","Review coverage");
    else if (pending.has(r) && r.pending) add(r,"follow","Review excluded upgrades");
    for (const pr of r.openPRs || []) {
      let {group,label} = Workflow.readiness(pr);
      const parent = stackParentNumber(pr,r);
      if (parent && group === "ready") { group="waiting"; label="Waiting on #" + parent; }
      add(r, group, label, pr);
    }
  }
  if (DESK.quiet && !Object.values(groups).flat().some(x=>x.r.name===DESK.quiet.name))
    add(DESK.quiet,"quiet","No open alerts");
  for (const scan of DESK.rescans.values()) {
    const r=STATE.model.repos.find(r=>r.name===scan.repo) || withoutAlerts({
      name:scan.repo,defaultBranch:scan.base,url:"https://github.com/"+STATE.model.org+"/"+scan.repo
    });
    add(r, "rescan", "#"+scan.number+" · "+scan.label,null,"scan-"+scan.id,scan);
  }
  return Object.values(groups).flatMap(group => group.sort((a,b) => b.r.counts.critical - a.r.counts.critical));
}

function noticeRows() {
  const repos = STATE.model.repos.filter(r=> !r.archived && r.classification === "monitored");
  for (const r of STATE.complianceData?.repos || []) {
    if (r.classification !== "monitored" || STATE.model.repos.some(x=>x.name===r.name)) continue;
    repos.push(withoutAlerts(r));
  }
  return Workflow.clients(repos).map(client => {
    const needs = client.repos.filter(Workflow.needsNotice);
    const r = needs[0] || client.repos.find(r=>!r.historyOnly) || client.repos[0];
    const group = needs.length ? (client.email ? "pending" : "contact") : client.repos.some(x=>x.notifiedAt) ? "sent" : "quiet";
    return { key: client.key, group, client, r, title: client.email ? r.contact?.name || client.email : r.name,
      label: group === "contact" ? "Add a contact" : group === "sent" ? "Notice recorded" : group==="quiet" ? "No open alerts" : qty(needs.length,"repo") + " to notify",
      critical: needs.reduce((a,x)=>a+x.counts.critical,0) };
  }).sort((a,b)=>{
    const order = { pending:0, contact:1, sent:2, quiet:3 };
    return order[a.group]-order[b.group] || b.critical-a.critical;
  });
}

function renderCards() {
  if (DESK.space === "inventory") return renderCompliance();
  if (!STATE.model) return;
  const notices = DESK.space === "notices";
  const all = notices ? noticeRows() : maintenanceRows();
  const q = STATE.alertSearch.trim().toLowerCase();
  const folded = group => !notices && !q && DESK.folded.has(group);
  const matched = all.filter(x => {
    if (!notices && DESK.filter !== "all" && DESK.filter !== x.bucket) return false;
    if (notices && DESK.noticeFilter !== "all" && DESK.noticeFilter !== x.group) return false;
    if (!q) return true;
    const {r, pr, client} = x;
    return [r.name, x.title, x.label, client?.email, ...(client?.repos || []).map(v=>v.name),
      pr ? "#" + pr.number : "", pr?.title, ...(r.packages || []).flatMap(p=>[p.pkg,p.ghsa]),
      ...(r.dependabotPRs?.prs || []).map(p=>"#"+p.number)].join(" ").toLowerCase().includes(q);
  });
  const rows=DESK.rows=matched.filter(x=>!folded(x.group));
  const index = rows.findIndex(x=>x.key === DESK.key);
  STATE.compRows = rows.map(x=>x.r);
  STATE.compCursor = index < 0 ? 0 : index;
  const visible = new Set(rows.filter(x => x.group === "plan" && Workflow.canStart(x.r) && !activeJob(x.r)).map(x=>x.r.name));
  STATE.compSelected = new Set([...STATE.compSelected].filter(name=>visible.has(name)));
  const oldTop = $(".w-list")?.scrollTop || 0;
  const paneTop = $(".w-detail")?.scrollTop || 0;
  const wasSearch = document.activeElement === $(".comp-search");
  const opened = [...document.querySelectorAll(".w-detail details")].map(el=>el.open);
  const total = qty(new Set(matched.map(x=>x.r.name)).size,"repo");
  const count = group => all.filter(x=>x.group===group).length;
  const prCount = matched.filter(x=>x.pr).length;
  const intro = notices ? qty(rows.length,"contact group") + " · " + qty(rows.reduce((n,x)=>n+x.client.repos.length,0),"repo")
    : total + " · " + qty(matched.length,"item") + " · " + qty(prCount,"PR");
  const groups = notices ? { pending:"Needs a notice", contact:"Missing contact", sent:"Notified", ...(count("quiet")?{quiet:"No open alerts"}:{}) } : QUEUES;
  const filters = notices ? `<div class="w-filter">${Object.entries({all:"All",...groups}).map(([k,v])=>
    flowButton("filter:"+k,v+" "+(k==="all"?all.length:count(k)),DESK.noticeFilter===k?"chosen":"")).join("")}</div>` :
    `<div class="w-filter" aria-label="Filter maintenance">${Object.entries(buckets).map(([key,label])=>
      `<button data-work="bucket:${key}" aria-pressed="${DESK.filter===key}" class="${DESK.filter===key?"chosen":""}">${label} ${key==="all"?all.length:all.filter(x=>x.bucket===key).length}</button>`).join("")}</div>`;
  const queue = Object.entries(groups).map(([key, label])=>{
    const items = matched.filter(x=>x.group===key);
    if (!items.length) return "";
    const select = key==="plan" && visible.size ? flowButton("select",visible.size===STATE.compSelected.size?"Clear plans":"Select "+visible.size,"w-link") : "";
    const heading=`<b>${label} ${pill(items.length)}</b>`;
    const toggle=notices || q ? heading : `<button class="w-link fold" data-work="fold:${key}" aria-expanded="${!folded(key)}">${icon("right")}${heading}</button>`;
    return `<div class="w-group">${toggle}${select}</div>`+(folded(key)?[]:items).map(x=>{
      const i=rows.indexOf(x), {r,pr} = x;
      const critical = x.critical ?? r.counts.critical;
      const tag=pr ? pill("#"+pr.number,key==="blocked"?"orange":"") : critical ? pill(critical+" critical","red") : "";
      const lead = key==="plan" && visible.has(r.name)
        ? `<label><input type="checkbox" class="nav-check" aria-label="Include ${esc(r.name)} in batch" ${STATE.compSelected.has(r.name)?"checked":""}></label>`
        : icon(pr?"pr":notices?"mail":"layers",key==="blocked"?"orange":"sky");
      const single = x.client?.repos.length === 1;
      const action = !notices ? "" : single
        ? `<button type="button" class="notice-quick" aria-label="Ignore ${esc(r.name)}" title="Stop tracking ${esc(r.name)}">Ignore</button>`
        : `<button type="button" class="notice-quick" aria-label="Manage repositories for ${esc(x.title)}">Manage</button>`;
      return `<div class="nav-row w-item${notices?" notice-item":""}" data-idx="${i}" data-repo="${esc(r.name)}">${lead}
        <button type="button" class="work-open"><span><b>${esc(x.title || r.name)}</b>${tag}</span><small>${esc(x.label)}</small></button>${action}</div>`;
    }).join("");
  }).join("");
  const content = $("#content");
  content.className = "workspace" + (DESK.inspected && rows.length ? " inspected" : "");
  content.innerHTML=`<aside class="w-side"><div class="w-top"><h2>${notices?"Client notices":"Maintenance queue"}</h2>
    <small aria-live="polite">${intro}</small>
    <label class="w-search">${icon("search")}<input type="search" class="comp-search" aria-label="Search work" placeholder="${notices?"Client, email or repository":"Find repo, PR or package"}" value="${esc(STATE.alertSearch)}"><kbd>/</kbd></label>${filters}</div>
    <div class="w-list">${queue || (workspaceNarrow()?emptyWorkspace():'<div class="w-blank">No matching work.</div>')}</div>
    ${notices?(all.length?flowButton("manage-monitored","Manage monitored repositories","w-link side-link"):""):flowButton("results","Merge history","w-link side-link")}
    <div id="batch"></div></aside><section class="w-detail" aria-label="Selected work"></section>`;
  $(".w-list").scrollTop=oldTop;
  content.querySelectorAll(".w-item").forEach(el=>{
    const n=Number(el.dataset.idx);
    $(".work-open",el).onclick=()=>chooseWork(n,true);
    const quick = $(".notice-quick",el);
    if (quick) quick.onclick=()=>runButton(quick,async()=>{
      // Use the clicked row even when another contact is open in the details pane.
      const repos = rows[n].client.repos;
      if (repos.length === 1) return ignoreNoticeRepo(repos[0],el);
      DESK.pane=0;
      chooseWork(n,true);
      $(".w-detail [data-work^='ignore:']")?.focus();
    });
    const cb=$("input",el);
    if (cb) cb.onchange=()=>togglePlan(rows[n].r.name);
  });
  if (wasSearch) STATE._refocusSearch = true;
  wireSearch(content, term=>{STATE.alertSearch=term; DESK.key=""; DESK.inspected=false;},renderCards);
  paintBatch();
  chooseWork(STATE.compCursor,false);
  if (index>=0) {
    document.querySelectorAll(".w-detail details").forEach((el,i)=>{ if (opened[i] != null) el.open=opened[i]; });
    $(".w-detail").scrollTop=paneTop;
  }
}

function togglePlan(name) {
  const set=STATE.compSelected;
  const plans=DESK.rows.filter(x=>x.group==="plan" && Workflow.canStart(x.r) && !activeJob(x.r)).map(x=>x.r.name);
  if (name && !plans.includes(name)) return toast("Select a plan to include it in a batch.");
  if (name) set.has(name)?set.delete(name):set.add(name);
  else if (set.size===plans.length) set.clear();
  else STATE.compSelected=new Set(plans);
  renderCards();
}

function paintBatch() {
  const batch=$("#batch");
  if (!batch) return;
  const selected=STATE.compSelected.size;
  const entries=DESK.rows.filter(x=>x.pr).map(x=>({repo:x.r,pr:x.pr}));
  if (selected) batch.innerHTML=flowButton("clear","Clear "+selected,"w-link")+flowButton("preview", "Preview "+qty(selected,"plan"),"primary");
  else if (entries.length) batch.append(prEntryToolbar(entries));
  else batch.innerHTML='<span><kbd>J</kbd> <kbd>K</kbd> Move</span><span><kbd>/</kbd> Search</span>';
}

function chooseWork(idx, inspect) {
  const item=DESK.rows[idx];
  const root=$(".w-detail");
  if (!root) return;
  if (item?.key!==DESK.key) { DESK.pane=0; root.scrollTop=0; }
  DESK.current=item;
  DESK.key=item?.key || "";
  STATE.compCursor=idx;
  if (!item) {
    root.innerHTML=emptyWorkspace();
    return;
  }
  STATE.tab = item.client ? (item.group === "sent" ? "notified":"monitored") :
    item.pr ? prLifecycleState(item.pr,item.r) : "maintained";
  document.querySelectorAll(".w-item").forEach((el,i)=>{
    el.classList.toggle("current",i===idx);
    $(".work-open",el).setAttribute("aria-current",String(i===idx));
  });
  if (inspect) {
    DESK.inspected=true;
    rememberView();
    $("#content").classList.add("inspected");
    $(".w-item.current")?.scrollIntoView({block:"nearest"});
  }
  root.replaceChildren(card(item.r));
  if (item.client) {
    const boxes = root.querySelectorAll(".notice-target");
    const selection = DESK.noticeSelections.get(item.key);
    for (const box of boxes) {
      if (selection) box.checked = !box.disabled && selection.has(box.value);
      box.onchange = () => {
        const chosen = [...boxes].filter(b => b.checked).map(b => b.value);
        DESK.noticeSelections.set(item.key, new Set(chosen));
      };
    }
  }
  reattachJobs();
}


function workTabs(labels) {
  if (DESK.pane >= labels.length) DESK.pane=0;
  return `<nav class="w-tabs" aria-label="Details">${labels.map((label,i)=>
    `<button data-work="pane:${i}" aria-pressed="${DESK.pane===i}">${esc(label)}</button>`).join("")}</nav>`;
}
function packageTable(rows, plan, clientIndex = "") {
  if (!rows.length) return '<div class="w-blank">No package changes in this group.</div>';
  return wTable(["Package","Advisories","Installed → target","Dependabot"], rows.map(g=>{
    const n=g.advisories.length;
    const matches=g.matches.map(p=>external(p.url,"#"+p.number)+(p.failing?" "+pill("Failing","orange"):"")).join(" ");
    return [
      `<code>${esc(g.name)}</code> ${g.level==="critical" ? pill("Critical","red") : ""}
        ${plan.paths.length>1?`<small>${esc(g.dir)} · ${esc(g.ecosystem)}</small>`:""}`,
      flowButton("advisories:"+plan.rows.indexOf(g)+":"+clientIndex,qty(n,"advisory","advisories"),"w-link"),
      `<code>${esc(g.from || "?")}</code> → <code>${esc(g.to || "Unknown")}</code>`,
      matches || "—",
    ];
  }),"pkg-grid");
}
function showAdvisories(r, idx, fresh=false) {
  const seen=new Set(r.notifiedIds || []);
  const group=Workflow.plan(fresh ? {...r,packages:r.packages.filter(p=>!seen.has(p.ghsa))} : r).rows[idx];
  if (!group) return;
  confirmModal({title:group.name+" · "+group.dir,html:`<p>${esc([...group.paths].join(", "))}</p>`+
    group.advisories.map(p=>`<div class="w-advisory">${pill(p.severity,p.severity==="critical"?"red":"")}
      ${external(p.url,p.ghsa || "View advisory")} → ${esc(p.target || p.patched || "Unknown")}
      <p>${esc(p.summary)}</p></div>`).join(""),cancelLabel:null,confirmLabel:"Done"});
}
function botComparison(r, plan) {
  const remaining=(r.dependabotPRs?.prs || []).filter(p=>!plan.matches.includes(p));
  return `<h3>Compare existing PRs</h3><p>${qty(plan.matches.length,"possible match","possible matches")} by package name. Verify the project path and resolved versions in each diff before relying on coverage.</p>`+
    (plan.matches.length?wTable(["Dependabot","Package","Proposed","Advisory targets","Checks"], plan.matches.map(p=>[
      external(p.url,"#"+p.number+" ↗"),esc(p.pkg),esc(p.to || "Unknown"),
      plan.rows.filter(g=>g.matches.includes(p)).map(g=>`${esc(g.dir)} · ${esc(g.to || "?")}${g.major?" (major)":""}`).join("<br>"),
      p.failing?pill("Failing","orange"):external(p.url+"/checks","Verify checks")
    ])):"")+
    guidance("A grouped update resolves packages together in a new branch. It leaves Dependabot PRs open. After merge, rescan the base before retiring duplicates.")+
    (remaining.length?`<details class="w-box"><summary>${qty(remaining.length,"other Dependabot PR")}</summary>${remaining.map(p=>`<p>${external(p.url,"#"+p.number+" "+p.title)}</p>`).join("")}</details>`:"");
}
function workPlan(r, plan, client=false) {
  const n = rows => rows.reduce((a,g)=>a+g.advisories.length,0);
  const known = plan.same.filter(g=>g.from && g.to);
  const unknown = plan.same.filter(g=>!g.from || !g.to);
  const majors = plan.major;
  const majorControls=!client && majorsNeedingPR(r,dedupeMajors(r.packages.filter(p=>p.majorRequired))).length && canRemediate(r)
    ? '<button class="act-upgrade-majors">Review major upgrades</button>' : "";
  return `<h3>${client?"Affected packages":"Same-major updates"}</h3>
    <p>${client?"Check the installed version and target for each project.":qty(known.length,"package target")+" to try in one draft. Verify the resolved diff before publishing."}</p>
    ${known.length?packageTable(known,plan):""}
    ${unknown.length?`<details class="w-box" ${!known.length?"open":""}><summary>Verify versions ${pill(unknown.length,"orange")}</summary>${packageTable(unknown,plan)}</details>`:""}
    ${majors.length?`<details class="w-box" ${DESK.current.group==="follow"?"open":""}><summary>Separate major upgrades ${pill(qty(majors.length,"package"),"orange")} <small>${esc(majors.slice(0,4).map(g=>g.name).join(" · "))}</small></summary>
      ${packageTable(majors,plan)}${majorControls}</details>`:""}
    ${guidance(n(known)+" advisory targets in the first group · "+n(majors)+" require a major upgrade"+(unknown.length?" · "+n(unknown)+" need verification":"")+". A package can have different fixes for different advisories.")}
    ${!client && plan.matches.length?flowButton("pane:1","Compare "+qty(plan.matches.length,"existing Dependabot PR")+" →","w-link w-gap"):""}`;
}
function protectionHint(r) {
  const prot=STATE.protection[r.name];
  if (!prot || prot.protected == null) return guidance("Branch enforcement unknown. "+(prot?.why || "Waiting for GitHub verification").replace(/[.]+$/, "")+". Keep review and signoff visible.","orange");
  return guidance(prot.protected?"GitHub reports branch protection. Check the applicable review requirements before merging.":"No protection reported for the default branch. Review policy in Inventory & compliance.");
}
function verification(r) {
  return `<h3>Verification plan</h3><p>Results apply to the exact commit under review.</p><div class="w-panel">
    ${checkLine("Local resolution","Compare the staged diff with the affected manifests and target versions.")}
    ${checkLine("GitHub CI","Track each check on the pushed branch.")}
    ${checkLine("Browser signoff", STATE.browserSignoff ? "Run locally when the repo has bin/signoff-browser. Confirm the published status." : "Automatic signoff is off. Check for a required local run.")}
    ${checkLine("Human review","Request review after the draft and required checks are ready.")}
    ${checkLine("After merge","Rescan the default branch and compare outstanding advisories.")}
    </div>${protectionHint(r)}`;
}
function prDetail(r, p, plan) {
  const ci=p.ci || {};
  const order=Workflow.overlap(p,r.openPRs,x=>stackParentNumber(x,r));
  const others=order.filter(x=>x.number!==p.number);
  const tabs=workTabs(["Readiness","Files & overlap"+(others.length?" · "+others.length:""),"Alerts on base","Dependabot"]);
  const checks=ci.checks || [];
  const local=ci.localSignoff === "signed" ? "Passed locally" : ci.localSignoff==="failed" ? "Local run failed" :
    p.signoff==="QUEUED" ? "Queued on the local worker" : p.signoff==="RUNNING" ? "Running locally" : "No local result";
  const ciText = ci.state==="pending" ? Workflow.readiness({ci}).label : ci.state==="passing" ? "Passed" : ci.state==="unknown" ? "Unavailable" : "Checking";
  const mergeText = { DIRTY:"Conflict with the base branch", CLEAN:"No conflicts", BEHIND:"Behind the base branch",
    BLOCKED:"Blocked by GitHub", UNSTABLE:"Checks need attention", DRAFT:"Draft" };
  const detail=DESK.pane===1 ? `<h3>Files touched by this PR</h3><p>${esc((p.lockPaths || p.lockfiles)?.join(" · ") || "No tracked lockfiles reported")}</p>
    ${others.length?overlapTable(r,p,order):guidance("No other open PRs reported on these lockfiles.")}
    ${external(p.url+"/files","Inspect PR diff ↗")}` :
    DESK.pane===2 ? guidance("These alerts are on the default branch. Confirm coverage in the PR diff and the post-merge scan.")+workPlan(r,plan,true) :
    DESK.pane===3 ? botComparison(r,plan) :
    `<p class="pr-title">${esc(p.title)}</p>
    <div class="w-panel">
      ${checkLine("Dependency coverage","Verify the lockfile diff against "+qty(r.counts.total,"open alert")+" on the base branch.")}
      ${checkLine("Merge status",mergeText[p.mergeStateStatus] || "Waiting for GitHub",p.mergeable==="CONFLICTING"?"orange":p.mergeable==="MERGEABLE"?"green":"")}
      ${checkLine("GitHub CI",ci.state==="none"?"No checks reported":ci.state==="failing"?ci.failing?.join(", ") || "Failed":ciText,ci.state==="passing"?"green":ci.state==="failing"?"orange":"")}
      ${checkLine("Browser signoff",local+" · "+(ci.publishedSignoff?"GitHub "+ci.publishedSignoff:ci.signoffRequired?"Status required":"No published status"),p.signoff==="SUCCESS"?"green":p.signoff==="FAILURE"?"orange":"")}
      ${checkLine("Human review",p.reviewDecision || (p.draft?"Draft":p.reviewers?.length?"Requested from "+p.reviewers.join(", "):"Request a reviewer"),p.reviewDecision==="APPROVED"?"green":"")}
    </div>
    <div class="w-tools">
     ${external(p.url+"/files","Inspect diff ↗")} ${external(p.url+"/checks","GitHub checks ↗")}
     ${ci.state==="failing"?flowButton("inspect","Compare with base"):""}
     ${ci.capable && !["RUNNING","QUEUED","SUCCESS","PENDING"].includes(p.signoff) ? flowButton("signoff","Run browser signoff"):""}
     ${flowButton("history","Session log")}
     ${flowButton("poll","Recheck status")} ${ci.at?`<small class="ci-time">Checked ${esc(new Date(ci.at).toLocaleTimeString())}</small>`:""}
    </div>
    ${ci.state==="failing"?guidance((ci.capped?"Auto-fix paused. ":"")+(ci.attempts || 0)+" attempts on this commit, "+(ci.repoAttempts || 0)+" on this repo. Compare failures with the base before making more changes.","orange"):""}
    ${checks.length?`<details class="w-box" ${["failing","pending"].includes(ci.state)?"open":""}><summary>${qty(checks.length,"check")} on ${esc(ci.headSha?.slice(0,8))}</summary>
      ${wTable(["Check","Result"],checks.map(c=>[external(c.url,c.name),esc(c.conclusion || c.status || "Unknown")]))}</details>`:""}
    ${others.length?flowButton("pane:1",qty(others.length,"other PR")+" touching the same lockfile →","w-link w-gap"):""}
    ${protectionHint(r)}`;
  return `<div class="ar-status">${consolidationBanner(r)}</div>${tabs}${detail}`;
}

function dependencySummary(r, plan, pr) {
  const link = `<span class="dep-action">View dependencies <kbd aria-hidden="true">D</kbd>${icon("right")}</span>`;
  const attrs = 'type="button" data-work="deps" aria-haspopup="dialog" aria-keyshortcuts="D"';
  if (pr) {
    const status = Workflow.readiness(pr);
    const attention=["blocked","request"].includes(status.group) && !["Checks failing","Browser signoff failed"].includes(status.label);
    return `<div class="w-metrics">${pill(pr.draft?"Draft":pr.reviewDecision==="APPROVED"?"Approved":status.group==="review"?"Review requested":"Open","sky")}
      ${attention?pill(status.label,"orange"):""}${ciLabel(pr.ci)}${signoffLabel(pr)}${linkBadge(pr,r)}
      <button ${attrs} class="w-link">${link}</button></div>`;
  }
  return `<button ${attrs} class="dep-summary">
    <span class="dep-counts">${r.counts.critical ? pill(r.counts.critical+" critical","red") : ""}
      <span>${qty(r.counts.total,"alert")}</span><span>${qty(plan.packages,"package")}</span></span>
    ${link}</button>`;
}

function dependencyGroup(group, showDir) {
  const {name, ecosystem, from, dir, paths, advisories, level} = group;
  const meta = [ecosystem, from, showDir && dir].filter(Boolean).map(esc).join(" · ");
  const severity = value => `<span class="badge ${esc(value)}">${esc(value || "unknown")}</span>`;
  return `<details class="dep-group">
    <summary>${icon("right")}<span class="dep-name"><code>${esc(name)}</code><small>${meta}</small></span>
      ${severity(level)}<span class="dep-total">${qty(advisories.length,"advisory","advisories")}</span></summary>
    <div class="dep-list">
      ${paths.size ? `<code class="dep-path">${esc([...paths].join(" · "))}</code>` : ""}
      ${advisories.map(p=>`<div class="w-advisory">
        <div class="dep-meta">${severity(p.severity)} ${external(p.url,p.ghsa || "View alert")}
          <span>${p.target || p.patched ? "Fix "+esc(p.target || p.patched) : "No fix listed"}${p.majorRequired ? " · Major upgrade" : ""}</span>
        </div>${p.summary ? `<p>${esc(p.summary)}</p>` : ""}
      </div>`).join("")}
    </div>
  </details>`;
}

function showDependencies(repo) {
  if (!repo) return;
  // Inventory supplies the org graph and the alert model supplies advisory details.
  const r = STATE.model?.repos.find(item=>item.name===repo.name) || repo;
  const inventory = STATE.complianceData?.repos.find(item=>item.name===repo.name);
  const graph = (key, label) => {
    const names = new Set([...(r[key] || []), ...(inventory?.[key] || [])]);
    if (!names.size) return "";
    return `<h3 class="dep-modal-sec">${label} (${names.size})</h3><div class="dep-modal-chips">${
      [...names].map(name=>`<span class="dep-tag">${esc(name)}</span>`).join("")
    }</div>`;
  };
  const groups = Workflow.dependencyGroups(r);
  const showDir = new Set(groups.map(g=>g.dir)).size > 1;
  const relationships = graph("dependsOnOrg","Depends on") + graph("dependents","Used by");
  const packages = groups.length ? `<p class="dep-stats">${qty(groups.length,"package")} · ${qty(r.packages.length,"advisory row")}</p>
    <div class="dep-groups">${groups.map(g=>dependencyGroup(g,showDir)).join("")}</div>` : "";
  const title = "Dependencies · "+(r.nameWithOwner || r.name);
  const dialog = popupWork(title, relationships + packages || "<p>No dependency data available for this repository.</p>");
  dialog.classList.add("dependency-dialog");
  dialog.setAttribute("aria-label", title);
}

function workDetail(r) {
  const {pr,group,client}=DESK.current;
  const plan=Workflow.plan(r);
  const back=flowButton("back","← Back to list","w-link w-back");
  if (client) return back+noticeDetail(client);
  if (group==="quiet") return back+quietDetail(r);
  const controls=pr || group==="follow" ? `<div class="action-row">${pr?prActions(r):""}${moreMenu(r,r.classification,STATE.emailMode)}</div>` :
    group==="running"?flowButton("activity","View activity") :
    group==="publish"?flowButton("diff","Review diff →","primary") :
    group==="rescan"?(DESK.current.scan.running ? pill("Scanning…","sky") : flowButton("rescan","Rescan branch","primary")): actionsFor(r);
  const files=pr?(pr.lockPaths || pr.lockfiles):group==="rescan"?[]:plan.paths;
  const header=`${pr?"":`<div class="w-eyebrow">${icon("layers")} ${group==="rescan"?"Post-merge verification":"Security update"}</div>`}
    <div class="w-title"><h2>${external(pr?.url||r.url,r.name+(pr?" #"+pr.number+" ↗":""))}</h2><div class="ar-actions">${controls}</div></div>
    <div class="w-path">${icon("branch")} ${esc(pr?.baseRefName || r.defaultBranch)} ${files?.length?icon("file")+esc(files.slice(0,4).join(" · ")+(files.length>4?" +"+(files.length-4):"")):""} ${pr?.ci?.headSha?pill(pr.ci.headSha.slice(0,8)):""}</div>
    ${group==="rescan"?"":dependencySummary(r,plan,pr)}`;
  const extra=`<div class="ar-status">${eolBadge(r)}${dispoBlockedAlert(r)}${blockedAdvisories(r)}${dispoBumpNote(r)}${dispoCovered(r)}</div>`;
  const body=pr?prDetail(r,pr,plan):group==="rescan"?scanDetail(DESK.current.scan):group==="publish"?guidance("The local update is waiting for your review. No changes have been published.") :
    extra+workTabs(["Update plan","Dependabot · "+plan.matches.length,"Verification"])+
      (DESK.pane===1?botComparison(r,plan):DESK.pane===2?verification(r):workPlan(r,plan));
  const ignored = r.classification === "ignored" ? guidance("Ignored repository. Automatic PR jobs are paused. Existing PRs remain available for manual review.", "orange") : "";
  return back+header+ignored+(["plan","follow","covered"].includes(group)?resultNote(r):"")+body+`<div class="runlog" id="log-${esc(r.name)}"></div>`;
}

async function ignoreNoticeRepo(repo, container) {
  if (repo.classification !== "monitored") throw new Error("Tracking changed. Refresh Client notices.");
  await onClassify(repo, container, "ignored");
}

function noticeDetail(client) {
  const r = DESK.current.r;
  const due = client.repos.filter(Workflow.needsNotice);
  const contact = r.contact || {};
  const rows = client.repos.map((repo,i)=>{
    const known=new Set(repo.notifiedIds || []);
    const fresh=repo.packages.filter(p=>p.ghsa && !known.has(p.ghsa));
    const delta = repo.historyOnly ? "No open alerts" : repo.notifiedAt ? qty(repo.newAdvisoryCount || 0,"new advisory","new advisories") : "First notice";
    const critical = repo.notifiedAt ? fresh.filter(p=>p.severity==="critical").length : repo.counts.critical;
    return [`<label class="w-row"><input type="checkbox" class="notice-target" ${repo.historyOnly?"disabled":""} value="${esc(repo.name)}" ${Workflow.needsNotice(repo)?"checked":""}>${esc(repo.name)}</label>`,
      qty(repo.counts.total,"alert"),esc(delta)+(critical?" "+pill(critical+" critical","red"):""),
      esc(repo.notifiedAt?engDate(repo.notifiedAt):"Never"),
      `<div class="notice-actions">${flowButton("contact:"+i,repo.contact?.email?"Edit contact":"Add contact","w-link")}
        <button data-work="ignore:${i}" class="w-link" aria-label="Ignore ${esc(repo.name)}">Ignore repo</button></div>`];
  });
  const history=client.repos.flatMap(repo=>(repo.noticeHistory || (repo.notifiedAt?[{at:repo.notifiedAt}]:[])).map(n=>({...n,name:repo.name})))
    .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  const main=`<h3>Repositories to include</h3><p>Review the recipient and selection before preparing a message.</p>
    ${wTable(["Repository","Open","Since last notice","Last notice","Actions"],rows)}
    ${client.repos.every(repo=>repo.historyOnly)?guidance("No open alerts to send. You can still manage the recipient and review past notices."):`<div class="w-tools">${flowButton("notice","Preview email →","primary")}${flowButton("manual","Record a manual notice")}</div>
    ${client.email?"":guidance("No valid email on file. This repository stays separate until you save a contact.","orange")}
    ${guidance("Copying text or opening a draft leaves the notice pending. Record it only after sending.")}`}`;
  const older=history.length?wTable(["Recorded","Repository","Recipient","Advisories"],history.map(h=>[
    esc(new Date(h.at).toLocaleString()),esc(h.name),esc(h.to || "Not recorded"),esc(h.count ?? "—")])):'<p>No notices recorded yet.</p>';
  const details = DESK.pane===1 ? client.repos.map((repo,i)=>{
    const seen=new Set(repo.notifiedIds || []);
    const plan=Workflow.plan({...repo,packages:repo.packages.filter(p=>!seen.has(p.ghsa))});
    return "<h3>"+esc(repo.name)+"</h3>"+(plan.rows.length ? packageTable(plan.rows,plan,i) : "<p>No new advisories.</p>");
  }) : [];
  return `<div class="w-eyebrow">${icon("mail")} ${qty(due.length,"pending notice")}</div>
    <div class="w-title"><h2>${esc(contact.name || client.email || r.name)}</h2></div>
    <div class="w-path">${esc(client.email || "Recipient missing")} </div>
    ${contactFormHtml(r)}${workTabs(["Prepare notice","New advisories","History · "+history.length])}
    ${[main,details.join(""),older][DESK.pane]}`;
}

function popupWork(title, html) {
  const dialog=document.createElement("dialog");
  dialog.className="work-dialog";
  dialog.innerHTML=`<div class="w-title"><h2>${esc(title)}</h2><button aria-label="Close" class="x-close">×</button></div>
    <section>${html}</section><div class="w-feedback" role="status"></div>`;
  document.body.appendChild(dialog);
  $(".x-close",dialog).onclick=()=>dialog.close();
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();
  return dialog;
}
async function runButton(b, task) {
  b.disabled=true;
  try { await task(); }
  catch(e) {
    const feedback=b.closest("dialog")?.querySelector(".w-feedback");
    if (feedback) feedback.textContent=e.message;
    else alert(e.message);
  } finally { b.disabled=false; }
}
async function editContact(r) {
  const dialog=popupWork("Contact for "+r.name,"<p>Loading contacts…</p>");
  try {
    const {contacts}=await getJSON("/api/contacts");
    if (!dialog.open) return;
    const own=contacts[r.name];
    const members=own?.contactId?Object.keys(contacts).filter(repo=>contacts[repo].contactId===own.contactId):[];
    dialog.members=members;
    const saved=new Map();
    for (const [repo,c] of Object.entries(contacts)) {
      if (c.email && repo!==r.name && !members.includes(repo)) saved.set(c.contactId || repo,[repo,c]);
    }
    $("section",dialog).innerHTML=`<label>Reuse an existing contact
      <select class="contact-source"><option value="">Edit contact details</option>
        ${[...saved.values()].map(([repo,c])=>`<option value="${esc(repo)}">${esc(c.name)} · ${esc(c.email)} (${esc(repo)})</option>`).join("")}
      </select></label>
      <div class="contact-scope">${members.length>1?`<label><input type="checkbox" class="share-edits"> Apply edits to all ${members.length} linked repositories</label>
        <p>${esc(members.join(", "))}. Leave unchecked to save a separate contact for ${esc(r.name)}.</p>`:""}</div>
      <p class="reuse-hint" hidden>This links the repository to the saved contact. You can edit linked repositories together later.</p>
      ${contactFormHtml({...r,contact:own})}`;
    const form=$(".contact-form",dialog), picker=$(".contact-source",dialog);
    form.hidden=false;
    picker.onchange=()=>{
      const linked=!!picker.value, c=linked?contacts[picker.value]:own;
      for (const field of ["name","email"]) {
        const input=$(".c"+field,form);
        input.value=c?.[field] || "";
        input.readOnly=linked;
      }
      if ($(".share-edits",dialog)) $(".share-edits",dialog).checked=false;
      $(".contact-scope",dialog).hidden=linked;
      $(".reuse-hint",dialog).hidden=!linked;
    };
    wireContactForm(r,dialog);
    $(".contact-cancel",dialog).onclick=()=>dialog.close();
    (saved.size?picker:$(".cname",form)).focus();
  } catch(e) { $("section",dialog).textContent=e.message; }
}
async function prepareNotice(manual) {
  const client=DESK.current.client;
  const repos=[...document.querySelectorAll(".notice-target:checked")].map(cb=>cb.value);
  if (!repos.length) throw new Error("Choose at least one repository.");
  const { draft, snapshots }=await postJSON("/api/notice",{repos});
  const dialog=popupWork(manual?"Record a manual notice":"Review email",
    `<p><b>To</b> ${esc(draft.to || "No saved address")}</p><p><b>Subject</b> ${esc(draft.subject)}</p>
     <p>${esc(repos.join(" · "))}</p>${manual?guidance("Confirm that you already sent a notice covering these repositories and their current advisories."):
      `<pre>${esc(draft.text)}</pre><div class="w-tools"><button id="copyNotice">Copy email</button><button id="openNotice" ${client.email?"":"disabled"}>Open mail draft</button></div>`}
     <div class="w-tools"><button id="sentNotice" class="primary">I sent this · Record notice</button></div>`);
  if (!manual) {
    $("#copyNotice",dialog).onclick=()=>runButton($("#copyNotice",dialog),async()=>{
      await copyRich(draft.html,draft.text);
      $(".w-feedback",dialog).textContent="Copied the email body. Delivery is still pending.";
    });
    $("#openNotice",dialog).onclick=()=>runButton($("#openNotice",dialog),async()=>{
      await copyRich(draft.bodyHtml,draft.body);
      $(".w-feedback",dialog).textContent="Paste the copied body between the greeting and signature.";
      window.location.href="mailto:"+encodeURIComponent(draft.to)+"?subject="+encodeURIComponent(draft.subject)+"&body="+encodeURIComponent(draft.mailtoBody);
    });
  }
  $("#sentNotice",dialog).onclick=e=>runButton(e.currentTarget,async()=>{
    const result=await postJSON("/api/notice",{repos,record:true,manual,snapshots});
    for (const repo of result.repos) Object.assign(STATE.model.repos.find(x=>x.name===repo.name) || {},repo);
    dialog.close();
    DESK.noticeSelections.delete(client.key);
    DESK.pane=2;
    DESK.noticeFilter="all";
    renderCards();
    toast("Notice recorded for "+qty(repos.length,"repository","repositories")+".");
  });
}

async function previewUpdates(repos) {
  if (!repos.length) return;
  const dialog=popupWork("Preparing update preview",'<p><span class="spin"></span> Checking alerts, open PRs and dependency versions…</p>');
  try {
    const data=await postJSON("/api/plan-updates",{repos:repos.map(r=>r.name)});
    const plans=data.plans.filter(p=>!p.reason);
    for (const p of data.plans) if (p.model) Object.assign(repos.find(r=>r.name===p.name),p.model);
    render();
    if (!dialog.open) return;
    $("h2",dialog).textContent="Preview "+qty(plans.length,"update plan");
    $("section",dialog).innerHTML=data.plans.map(p=>{
      const plan=p.model && Workflow.plan(p.model);
      return `<div class="w-box"><b>${esc(p.name)} ${p.reason?pill("Skipped","orange"):pill(p.model.defaultBranch,"sky")}</b>
        ${p.reason?`<p>${esc(p.reason)}</p>`:`<p><code>${esc(plan.paths.join(", ") || "Manifest path unavailable")}</code></p>
        ${rubyChoice(p)}${qty(plan.same.length,"candidate package")} · ${qty(plan.matches.length,"possible PR match","possible PR matches")}
        ${plan.major.length?`<p class="orange">Held for separate review · ${esc(plan.major.map(g=>g.name).join(", "))}</p>`:""}`}</div>`;
    }).join("")+(plans.length?guidance("Resolve locally and review each staged diff in Jobs before publishing "+(data.draft?"a draft":"a ready PR")+". Empty diffs are skipped. Reviews expire after 30 minutes.")+
      `<div class="w-tools"><button class="primary" id="preparePlans">Prepare ${qty(plans.length,"local update")}</button></div>`:"");
    if (!plans.length) return;
    $("#preparePlans",dialog).onclick=e=>runButton(e.currentTarget,async()=>{
      const payload={repos:plans.map(p=>p.name),plans:Object.fromEntries(plans.map(p=>[p.name,p.key]))};
      const versions=[...dialog.querySelectorAll("select[data-ruby]")].filter(x=>x.value);
      if (versions.length) payload.ruby=Object.fromEntries(versions.map(x=>[x.dataset.ruby,x.value]));
      const result=await postJSON("/api/update-all",payload);
      dialog.close();
      STATE.compSelected.clear();
      await updateJobs();
      render();
      toast(qty(result.started.length,"update")+" queued locally.");
    });
  } catch(e) { dialog.close(); throw e; }
}

async function updateJobs() {
  const [data,saved]=await Promise.all([getJSON("/api/jobs"),getJSON("/api/recent-updates").catch(()=>null)]);
  if (saved) {
    DESK.recent=new Map(saved.recent.map(x=>[x.repo,x]));
    DESK.rubies=saved.rubies;
  }
  DESK.jobs=data.jobs;
  const active=data.jobs.filter(j=>["queued","running"].includes(j.status));
  const approvals=active.filter(j=>j.reviewId);
  $("#jobsBtn").textContent=approvals.length?qty(approvals.length,"diff")+" to review":"Jobs · "+active.length;
  $("#jobsBtn").classList.toggle("primary",!!approvals.length);
  for (const job of active) {
    const live = JOBS.get(job.repo);
    if (live?.jobId === job.id) live.reviewId=job.reviewId;
  }
  const panel=$("#jobsList");
  if (!panel) return;
  const previous=[...DESK.recent.values()].filter(x=>!data.jobs.some(j=>j.repo===x.repo && j.endedAt===x.endedAt))
    .sort((a,b)=>b.endedAt-a.endedAt);
  panel.innerHTML=data.jobs.slice().reverse().map(j=>{
    const o=j.outcome || {};
    const status=o.label || j.status;
    const expiry=o.expiresAt?" · "+Math.max(0,Math.ceil((o.expiresAt-Date.now())/60000))+" min left":"";
    const since=j.startedAt || j.queuedAt;
    const place=j.kind==="signoff"?"Local browser worker":"Local "+(j.kind || "update")+" queue";
    return `<div class="w-box"><div class="w-title"><strong>${esc(j.repo)} ${j.number?"#"+esc(j.number):""}</strong>${pill(status+expiry,outcomeTone(o))}</div>
      <p>${esc(place)} ${since?"· "+esc(new Date(since).toLocaleTimeString()):""} ${esc(o.reason || j.error || (!j.endedAt && j.last) || "")}</p>
      <div class="w-tools">${j.reviewId?flowButton("jobdiff:"+j.id,"Review diff","primary"):""}${flowButton("log:"+j.id,"View activity")}
      ${o.url || j.prUrl ? external(o.url || j.prUrl,"Open PR ↗"):flowButton("go:"+j.repo,nextLabel(o))}</div></div>`;
  }).join("") || "<p>No jobs in this session.</p>";
  if (previous.length) panel.insertAdjacentHTML("beforeend","<h3>Last saved updates</h3>"+previous.map(({repo,endedAt,outcome:o})=>
    `<div class="w-box"><div class="w-title"><strong>${esc(repo)}</strong>${pill(o.label,outcomeTone(o))}</div>
     <p>${esc(new Date(endedAt).toLocaleString())} · ${esc(o.reason || o.label)}</p>
     <div class="w-tools">${o.url?external(o.url,"Open PR ↗"):flowButton("go:"+repo,nextLabel(o))}
       ${flowButton("session:"+repo,"Session log","w-link")}</div></div>`).join(""));

}
async function showJobs() {
  const switches = [["CI auto-fix",STATE.autoFixCI],["Runtime upgrades",STATE.autoUpgradeEOL],["Browser signoff",STATE.browserSignoff],["Gem constraints",STATE.autoFixGemConstraints]];
  const dialog=popupWork("Background jobs",
    '<div class="w-tools">'+switches.map(([label,on])=>pill(label+" · "+(on===undefined?"Checking":on?"On":"Off"),on?"sky":"")).join("")+'</div>'+'<div id="jobsList">Loading…</div>');
  await updateJobs();
  if (!dialog.open) return;
  const timer=setInterval(()=>updateJobs().catch(()=>{}),4000);
  dialog.addEventListener("close",()=>clearInterval(timer));
}
async function showDiff(j) {
  if (!j?.reviewId) throw new Error("Open Jobs to refresh the review status.");
  const payload={repo:j.repo,jobId:j.id,reviewId:j.reviewId};
  const data=await postJSON("/api/review-update",payload);
  const dialog=popupWork("Review changes · "+j.repo,
    `<p>${esc(data.files.join(" · "))}</p>
    ${data.manifest?guidance("This update changes a manifest or version constraint.","orange"):""}
    ${data.overrides?guidance("An override, resolution or scanner exception changed. Check each addition.","orange"):""}
    ${data.notes.length?`<details class="w-box"><summary>Resolver notes</summary><pre>${esc(data.notes.join("\n"))}</pre></details>`:""}
    <pre>${esc(data.diff)}</pre>
    <div class="w-tools"><button id="discardDiff">Discard</button><button class="primary" id="publishDiff">Publish ${STATE.draftPRs?"draft ":""}PR</button></div>`);
  for (const publish of [true,false]) $(publish?"#publishDiff":"#discardDiff",dialog).onclick=e=>runButton(e.currentTarget,async()=>{
    await postJSON("/api/review-update",{...payload,publish});
    dialog.close();
    const job=JOBS.get(j.repo);
    if(job) delete job.reviewId;
    await updateJobs();
    scheduleRender();
  });
}

async function inspectChecks(r, p) {
  const payload={repo:r.name,number:p.number,headSha:p.ci.headSha};
  const data=await postJSON("/api/check-action",{...payload,action:"inspect"});
  const dialog=popupWork("Compare checks · #"+p.number,
    guidance("Latest matching check on "+data.base+" compared by name. Check the logs to confirm whether the cause is shared.")+
    data.checks.map((c,i)=>`<div class="w-box"><strong>${external(c.url,c.name)}</strong>
      <p>PR · ${esc(c.conclusion)} / Base · ${esc(c.baseResult)}</p>
      ${data.logs[i]?`<pre>${esc(data.logs[i].log)}</pre>`:""}
      ${c.jobId?`<button data-retry="${esc(c.jobId)}">Retry this GitHub job</button>`:""}</div>`).join(""));
  dialog.querySelectorAll("[data-retry]").forEach(b=>b.onclick=()=>runButton(b, async()=>{
    await postJSON("/api/check-action",{...payload,action:"retry",jobId:b.dataset.retry});
    b.replaceWith("Re-run requested.");
    pollPRStatus(true);
  }));
}

function decorateInventory(content, issuesOpen) {
  content.className="inventory";
  const sidebar=document.createElement("aside");
  sidebar.className="w-side";
  const main=document.createElement("section");
  main.className="inventory-body";
  const bar=$(".comp-toolbar-row",content);
  const filters=$(".comp-tabs",bar);
  sidebar.innerHTML=`<div class="w-top"><h2>Inventory</h2><small>${qty(STATE.complianceData.repos.length,"active repository","active repositories")}</small></div>`;
  sidebar.append(filters);
  const title=document.createElement("h2");
  title.textContent=($(".comp-tab.active",sidebar)?.textContent || "").trim().replace(/\s+\d+$/,"");
  bar.prepend(title);
  const search=$(".comp-search",bar);
  search.setAttribute("aria-label","Search inventory");
  const table=$(".comp-table",content);
  const wrap=document.createElement("div");
  wrap.className="inventory-table";
  table.replaceWith(wrap);
  wrap.append(table);
  const warnings=[...content.querySelectorAll(".comp-warn")];
  if(warnings.length) {
    const summary=document.createElement("details");
    summary.className="w-box w-alert";
    const showingIssues=STATE.complianceFilter==="blocked";
    summary.open=issuesOpen ?? showingIssues;
    summary.innerHTML=`<summary>Dependabot needs attention · ${qty(STATE.complianceData.summary.dependabotBlocked+STATE.complianceData.summary.dependabotStale,"repo")}</summary>`;
    warnings[0].before(summary);
    summary.append(...warnings);
    if (!showingIssues) {
      summary.insertAdjacentHTML("beforeend", '<button class="comp-warn-link" data-filter="blocked">Show the affected repos</button>');
    }
  }
  main.append(...content.childNodes);
  content.append(sidebar,main);
  content.querySelectorAll(".prune-cell").forEach(td=>{
    const menu=document.createElement("details");
    menu.className="manage-actions";
    menu.innerHTML="<summary>Manage</summary>";
    menu.append(...td.childNodes);
    td.append(menu);
  });
  content.querySelectorAll("th.sortable").forEach(th=>{
    th.tabIndex=0;
    th.setAttribute("aria-sort",th.dataset.sort!==STATE.compSort.key?"none":STATE.compSort.dir===1?"ascending":"descending");
    th.onkeydown=e=>{ if(["Enter"," "].includes(e.key)){e.preventDefault();e.stopPropagation();th.click();} };
  });
}

document.addEventListener("click",e=>{
  const b=e.target.closest("button[data-work]");
  if (!b) return;
  const [act,arg,repoIdx]=b.dataset.work.split(":");
  const {r,pr,client}=DESK.current || {};
  if (act==="deps") return showDependencies(r);
  runButton(b,async()=>{
    switch(act) {
      case "bucket": DESK.filter=arg; renderCards(); rememberView(); break;
      case "fold":
        if (DESK.folded.has(arg)) DESK.folded.delete(arg); else DESK.folded.add(arg);
        lsSet("queue.folded",[...DESK.folded].join(","));
        renderCards(); rememberView(true);
        $(".fold[data-work='fold:"+arg+"']")?.focus({preventScroll:true});
        break;
      case "activity": await showJobs(); break;
      case "retry": await previewUpdates([r]); break;
      case "inventory": openInventory("all",r.name); break;
      case "all-inventory": openInventory("all"); break;
      case "issues": openInventory("blocked"); break;
      case "sort-issues":
        DESK.issueSort={key:arg,dir:DESK.issueSort?.key===arg?-DESK.issueSort.dir:1};
        drawCompliance(); $("[data-work='sort-issues:"+arg+"']")?.focus({preventScroll:true});
        break;
      case "packages": await loadPackages(r,pr,b); break;
      case "manage-monitored": openInventory("monitored"); break;
      case "session": b.closest("dialog").close(); openSessionHistory({name:arg}); break;
      case "go": b.closest("dialog")?.close(); openRepo(arg); break;
      case "reset": DESK.filter=DESK.noticeFilter="all"; STATE.alertSearch=""; DESK.folded.clear(); lsSet("queue.folded",""); renderCards(); rememberView(); break;
      case "results": await showResults(); break;
      case "result": b.closest("dialog").close(); showResult(arg); break;
      case "back": DESK.inspected=false; rememberView(); $("#content").classList.remove("inspected"); $(".w-item.current button")?.focus(); break;
      case "select": togglePlan(); break;
      case "clear": STATE.compSelected.clear(); renderCards(); break;
      case "preview": await previewUpdates(Workflow.selectedPlans(DESK.rows,STATE.compSelected)); break;
      case "pane": DESK.pane=Number(arg); chooseWork(STATE.compCursor,false); rememberView(); $(".w-tabs [aria-pressed=true]")?.focus({preventScroll:true}); break;
      case "advisories": showAdvisories(client && repoIdx ? client.repos[Number(repoIdx)] : r, Number(arg), !!(client && repoIdx)); break;
      case "filter": DESK.noticeFilter=arg; DESK.key=""; renderCards(); rememberView(); break;
      case "notice": case "manual": await prepareNotice(act==="manual"); break;
      case "contact": editContact(client.repos[Number(arg)]); break;
      case "ignore": await ignoreNoticeRepo(client.repos[Number(arg)], b.closest(".card")); break;
      case "poll": if (await pollPRStatus(true)) toast("Checked PR status."); break;
      case "inspect": await inspectChecks(r,pr); break;
      case "signoff":
        if (await confirmModal({title:"Run browser signoff for #"+pr.number+"?",message:"Runs locally and publishes the result on "+pr.ci.headSha.slice(0,8)+".",confirmLabel:"Run signoff"})) {
          await postJSON("/api/check-action",{repo:r.name,number:pr.number,headSha:pr.ci.headSha,action:"signoff"});
          await updateJobs();
        }
        break;
      case "history": openSessionHistory(r); break;
      case "diff": await updateJobs(); await showDiff(DESK.jobs.find(j=>j.repo===r.name && j.reviewId)); break;
      case "jobdiff": await showDiff(DESK.jobs.find(x=>x.id===arg)); break;
      case "log": {
        const job=DESK.jobs.find(x=>x.id===arg);
        const recent=JOBS.get(job.repo);
        if (recent?.jobId===job.id) popupWork("Live activity · "+job.repo,`<pre>${esc(recent.events.map(ev=>ev.line || ev.message || ev.label).filter(Boolean).join("\n") || "Waiting for output…")}</pre>`);
        else { b.closest("dialog").close(); openSessionHistory({name:job.repo,nameWithOwner:job.repo}); }
        break;
      }
      case "rescan": await runRescan(DESK.current.scan); break;
      case "dismiss-scan": {
        const {id}=DESK.current.scan;
        await postJSON("/api/remediations/dismiss",{id,repo:r.name});
        await loadResults(); render(); rememberView(true); break;
      }
    }
  });
});
document.getElementById("jobsBtn").onclick=e=>runButton(e.currentTarget,showJobs);
