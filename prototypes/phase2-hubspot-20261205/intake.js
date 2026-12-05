/* HubSpot ticket intake · Policy B · 2026-12-05 */
"use strict";
const options = {
  acceptance_status: ["Not Submitted", "Under Review", "Revision Required", "Partially Accepted", "Accepted"],
  aigc_language: ["English", "Chinese - Mandarin", "Chinese - Cantonese", "Japanese", "Korean", "Malay", "Indonesian", "Thai", "Vietnamese", "Filipino / Tagalog", "Burmese", "Khmer", "Lao", "Spanish", "French", "German", "Portuguese", "Italian", "Dutch", "Polish", "Russian", "Arabic", "Hindi", "Turkish", "Other"],
  aigc_video_duration: ["5s", "10s", "15s", "30s", "45s", "60s", "90s", "120s", "180s", "Custom"],
  aigc_video_style: ["Corporate", "Lifestyle", "Medical", "UGC", "Social Media", "Promotional", "Educational", "Other", "Custom"],
  hs_ticket_priority: ["LOW", "MEDIUM", "HIGH", "URGENT"],
  service_type: ["video_generation", "website_development", "hosting_and_website_care", "seo_aeo_geo", "other"]
};

const $ = id => document.getElementById(id);
const q = new URLSearchParams(location.search);
let en = q.get("lang") === "en", dark = q.get("theme") === "dark";
const t = (zh, english) => en ? english : zh;
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const TODAY = "2026-12-05";
const isoDate = v => { if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false; const d = new Date(v + "T00:00:00Z"); return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v; };

/* ---------- vocabulary ---------- */
const sceneNames = () => ({
  queue: t("PM · 需求受理", "PM · Request intake"),
  create: t("销售 · 新建需求", "Sales · New request"),
  brief: t("销售 · 修订需求", "Sales · Revise brief"),
  deliver: t("销售 · 确认交付", "Sales · Confirm delivery"),
  diff: t("PM · 核对差异", "PM · Review changes"),
  bind: t("项目管理 · 历史补绑", "Project admin · Link history")
});
const map = {English:"en-US","Chinese - Mandarin":"zh-CN","Chinese - Cantonese":"yue-HK",Japanese:"ja-JP",Korean:"ko-KR",Malay:"ms-MY",Indonesian:"id-ID",Thai:"th-TH",Vietnamese:"vi-VN",Spanish:"es-ES",French:"fr-FR",German:"de-DE",Portuguese:"pt-BR",Italian:"it-IT",Arabic:"ar",Hindi:"hi-IN"};
const regionDefault = ["English", "Spanish", "Arabic", "Portuguese"];
const serviceNames = {video_generation:["视频制作","Video Generation"],website_development:["网站开发","Website Development"],hosting_and_website_care:["托管与网站维护","Hosting and Website Care"],seo_aeo_geo:["SEO/AEO/GEO","SEO/AEO/GEO"],other:["其他","Other"]};
const zhNames = {
  "English":"英语","Chinese - Mandarin":"中文（普通话）","Chinese - Cantonese":"中文（粤语）","Japanese":"日语","Korean":"韩语","Malay":"马来语","Indonesian":"印度尼西亚语","Thai":"泰语","Vietnamese":"越南语",
  "Filipino / Tagalog":"菲律宾语 / 他加禄语","Burmese":"缅甸语","Khmer":"高棉语","Lao":"老挝语","Spanish":"西班牙语","French":"法语","German":"德语","Portuguese":"葡萄牙语","Italian":"意大利语","Dutch":"荷兰语","Polish":"波兰语",
  "Russian":"俄语","Arabic":"阿拉伯语","Hindi":"印地语","Turkish":"土耳其语",
  "LOW":"低","MEDIUM":"中","HIGH":"高","URGENT":"紧急","Accepted":"已验收（Accepted）",
  "Educational":"教育","Corporate":"企业","Lifestyle":"生活方式","Medical":"医疗","UGC":"用户原创","Social Media":"社交媒体","Promotional":"推广","Custom":"自定义","Other":"其他"
};
const display = v => serviceNames[v] ? t(...serviceNames[v]) : t(zhNames[v] ?? v, v);
const STAGES = {
  "Draft":["草稿","Draft",""],
  "Not Started":["未开始","Not Started",""],
  "In Progress":["进行中","In Progress",""],
  "Internal Review":["内部审核","Internal Review",""],
  "Ready for Delivery":["待交付","Ready for Delivery",""],
  "Client Review":["客户审核","Client Review",""],
  "Rework":["外部返修 · 待核对","External rework · To review","warn"],
  "On Hold":["HubSpot 外部挂起","On hold in HubSpot","warn"],
  "Completed":["已完成","Completed","done"]
};
const CLOSE_SOURCES = ["Not Started", "In Progress", "Ready for Delivery", "Client Review"];
const stageName = s => t(STAGES[s][0], STAGES[s][1]);
const stage = (s, extra = "") => `<span class="stage ${STAGES[s][2]}"><span class="sr">${t("HubSpot 阶段（只读）：","HubSpot stage (read only): ")}</span>${esc(stageName(s))}${extra}</span>`;
const stageFull = s => stage(s, en ? "" : `<span class="en">${esc(s)}</span>`);
const intakeName = s => ({intake:t("待受理","Awaiting intake"),staging:t("资料待补齐","Details missing"),review:t("待核对","Needs review"),paused:t("范围外已暂停","Paused · Out of scope")}[s]);
const flagName = f => ({
  unmapped:t("未映射语种 · 只读","Unmapped language · Read only"), quantity:t("片数待核定","Quantity to confirm"), pastDue:t("历史交期已保留","Historical due date kept"),
  fieldDiff:t("交付规格有变更","Delivery specs changed"), reworkHold:t("自动结单已暂停","Auto-close paused"), region:t("默认地区待核实","Confirm default locale"),
  outboundPaused:t("出站写入已暂停","Outbound writes paused"), reworkAck:t("外部返修已核对 · 结单仍暂停","Rework reviewed · Close still paused"), decided:t("裁决已记录","Decision recorded")
}[f]);
const btn = (id, label, cls = "", attr = "") => `<button type="button" data-action="${esc(id)}" class="${cls}" ${attr}>${label}</button>`;
const pill = (s, tone = "") => `<span class="pill ${tone}">${esc(s)}</span>`;
const langLabel = l => map[l] ? `${esc(display(l))} <span class="num">${map[l]}</span>` : esc(display(l));

/* ---------- state ---------- */
const records = [
  {id:"970000101",zh:"纸艺工坊 · 折页指南",en:"Paper studio · Folding guide",lang:"Filipino / Tagalog",state:"staging",remote:"Not Started",flags:["unmapped","quantity","pastDue"],raw:null},
  {id:"970000102",zh:"色谱实验室 · 色卡短片",en:"Colour lab · Swatch film",lang:"Indonesian",state:"review",remote:"In Progress",flags:["fieldDiff"],raw:["保留色卡顺序，片尾加工作室署名。","Keep the swatch order and add the studio credit at the end."]},
  {id:"970000106",zh:"折纸工作室 · 节庆短片",en:"Origami studio · Festival reel",lang:"Vietnamese",state:"review",remote:"Rework",flags:["reworkHold"],raw:["三支竖版短片，突出手作过程。","Three vertical cuts that feature the handmade process."]},
  {id:"970000105",zh:"墨线工作室 · 品牌片头",en:"Inkline studio · Brand opener",lang:"English",state:"intake",remote:"On Hold",flags:["region","outboundPaused"],raw:["10 秒片头，保留墨线动画。","A 10-second opener that keeps the ink-line animation."]},
  {id:"970000104",zh:"纸艺工坊 · 装订教程",en:"Paper studio · Binding guide",lang:"English",state:"intake",remote:"Not Started",flags:["region"],raw:["说明穿线与收尾步骤。","Show how to thread and finish the binding."]},
  {id:"970000103",zh:"方格工坊 · 网站栏目",en:"Grid studio · Site sections",lang:"Vietnamese",state:"paused",remote:"In Progress",flags:[],raw:["整理网站栏目和页面层级。","Organise site sections and page hierarchy."]}
];
if (q.get("resolved") === "1") records.forEach(r => { if (r.state === "review") { r.state = "intake"; r.flags = r.remote === "Rework" ? ["reworkAck"] : ["decided"]; } });
const title = r => t(r.zh, r.en);
const FILTERS = ["all", "intake", "review", "staging"];
let filter = FILTERS.includes(q.get("filter")) ? q.get("filter") : "all";
let selected = Math.min(records.length - 1, Math.max(0, Number(q.get("row")) || 0));
const readonlyMode = q.get("mode") === "readonly";
let sync = {state: ["loading", "error"].includes(q.get("sync")) ? q.get("sync") : "idle", page: 2, hold: q.get("sync") === "loading", last: "14:32", done: false};

const startScene = q.get("scene");
let scene = ["queue", "create", "brief", "deliver", "diff", "bind"].includes(startScene) ? startScene : "queue";
let creating = scene === "create";
if (creating) scene = "brief";
let step = ["about", "delivery", "files"].includes(q.get("step")) ? q.get("step") : "about";

const importedBrief = {subject:"",content:"",service_type:"video_generation",hs_ticket_priority:"MEDIUM",aigc_language:"Filipino / Tagalog",aigc_video_duration:"45s",aigc_video_style:"Educational",planned_video_quantity:"",aigc_start_date:"2026-11-18",target_completion_date:"2026-11-28"};
const brief = {...importedBrief};
if (creating) Object.assign(brief, {aigc_language:"", aigc_start_date:"", target_completion_date:""});
let subjectEdited = creating, filename = "", submittedNew = "", briefBusy = false;
const draftKey = () => ["folio-intake","S-07","Folio-Atelier",creating?"new":"970000111",creating?"0":"3"].join("/");

const REMOTE = {ns:"Not Started",progress:"In Progress",ready:"Ready for Delivery",review:"Client Review",internal:"Internal Review",rework:"Rework",hold:"On Hold",done:"Completed",draft:"Draft"};
const deliver = {
  remote: REMOTE[q.get("remote")] || "Not Started",
  total: 3, signed: Math.min(3, Math.max(0, q.has("signed") ? Number(q.get("signed")) || 0 : 3)),
  syncClose: true, status: "", date: "", note: "", busy: false, done: false, closeQueued: false
};
const episodes = [["第 1 集 · 纸鹤","Ep. 1 · Paper crane"],["第 2 集 · 纸船","Ep. 2 · Paper boat"],["第 3 集 · 纸灯笼","Ep. 3 · Paper lantern"]];

let diffTicket = q.get("ticket") === "970000106" ? "970000106" : "970000102", choice = "";

const tasks = [{id:"lp-201",zh:"冬季目录 · 英语",en:"Winter catalogue · English",code:"en-US"},{id:"lp-202",zh:"冬季目录 · 日语",en:"Winter catalogue · Japanese",code:"ja-JP"},{id:"lp-203",zh:"冬季目录 · 印度尼西亚语",en:"Winter catalogue · Indonesian",code:"id-ID"}];
const bind = {scope: q.get("bindScope") === "project" ? "project" : q.get("bindScope") === "task" ? "task" : "", task: "lp-201", ticket: "970009901", fetch: "idle", ack: false, stale: false, bound: null};
let timer, fieldErrors = {};

/* ---------- shared pieces ---------- */
function notice(msg) { clearTimeout(timer); $("message").textContent = msg; timer = setTimeout(() => $("message").textContent = "", 4200); }
function role() { return ["brief","deliver","sales"].includes(scene) ? t("销售","Sales") : ["bind","admin"].includes(scene) ? t("项目管理 · 补绑授权","Project admin · Linking access") : t("项目负责人","Project lead"); }
function field(name, label, value, kind = "text", attrs = "", values = options[name], hint = "") {
  const hintId = hint || fieldErrors[name] ? ` aria-describedby="${name}-hint"` : "";
  const invalid = fieldErrors[name] ? ' aria-invalid="true"' : "";
  const control = kind === "select"
    ? `<select id="f-${name}" name="${name}" ${attrs}${hintId}${invalid}><option value="">${t("请选择","Select…")}</option>${values.map(v => `<option value="${esc(v)}" ${v === value ? "selected" : ""}>${esc(display(v))}</option>`).join("")}</select>`
    : kind === "textarea" ? `<textarea id="f-${name}" name="${name}" ${attrs}${hintId}>${esc(value)}</textarea>`
    : `<input id="f-${name}" name="${name}" type="${kind}" value="${esc(value)}" ${attrs}${hintId}${invalid}>`;
  const msg = fieldErrors[name] || hint;
  return `<div class="field"><label for="f-${name}">${label}</label>${control}${msg ? `<small id="${name}-hint" class="${fieldErrors[name] ? "bad" : ""}">${esc(msg)}</small>` : ""}</div>`;
}
const dateField = (name, label, value, attrs = "", hint = "") => field(name, label, value, "text", `placeholder="YYYY-MM-DD" inputmode="numeric" maxlength="10" autocomplete="off" ${attrs}`, undefined, hint);
function sheet({heading, sub, body, foot, steps = "", size = ""}) {
  return `<section class="sheet ${size}" role="dialog" aria-modal="true" aria-labelledby="sheet-title" aria-describedby="sheet-sub">
  <header class="sheetHead"><div><h2 id="sheet-title">${heading}</h2><p id="sheet-sub">${sub}</p></div>${btn("close", t("关闭","Close"), "secondary")}</header>
  ${steps}<div class="body">${body}<div id="error" class="err" role="alert"></div></div><footer class="foot">${foot}</footer></section>`;
}
const crumb = (...parts) => `<nav class="crumb" aria-label="${t("位置","Breadcrumb")}">AIGC${parts.map(p => `<b aria-hidden="true">/</b>${p}`).join("")}</nav>`;
const policyText = () => readonlyMode ? t("当前写回策略：只读同步，写回已停用","Writeback policy: read-only sync, writeback off") : t("当前写回策略：仅最终交付写回 Completed（内部工序与返修零写入）","Writeback policy: only final delivery writes Completed (no writes for internal stages or rework)");

/* ---------- PM queue ---------- */
function queue() {
  const count = k => k === "all" ? records.length : records.filter(r => r.state === k).length;
  const cats = [["all",t("全部记录","All records")],["intake",t("待受理","Awaiting intake")],["review",t("待核对","Needs review")],["staging",t("资料待补齐","Details missing")]];
  const visible = records.map((r, i) => [r, i]).filter(([r]) => filter === "all" || r.state === filter);
  if (!visible.some(([, i]) => i === selected) && visible.length) selected = visible[0][1];
  const loading = sync.state === "loading";
  const rows = visible.map(([r, i]) => `<tr class="${i === selected ? "active" : ""}">
    <td>${btn("row-" + i, esc(title(r)), "rowbtn", `aria-pressed="${i === selected}"`)}<small class="num">HubSpot #${r.id}</small></td>
    <td>${pill(intakeName(r.state), r.state === "intake" ? "" : r.state === "paused" ? "mute" : "warm")}${r.state === "paused" ? `<small>${t("此前已关联 · 已变更范围","Previously linked · Scope changed")}</small>` : ""}</td>
    <td>${stage(r.remote)}</td>
    <td class="meta">${langLabel(r.lang)}${r.flags.length ? `<div class="chips">${r.flags.map(f => pill(flagName(f), "warm")).join("")}</div>` : ""}</td></tr>`).join("");
  const emptyCopy = {
    review: [t("没有待核对的工单","No tickets need review"), t("外部字段变更和 HubSpot 外部返修会出现在这里。当前全部已核对。","Incoming field changes and HubSpot rework appear here. Everything has been reviewed.")],
    intake: [t("没有待受理的工单","No tickets awaiting intake"), t("新同步的视频工单资料齐全后会出现在这里。","Synced video tickets appear here once their details are complete.")],
    staging: [t("没有资料待补齐的工单","No tickets missing details"), t("缺少语种、交期、客户或销售归属的工单会暂存在这里。","Tickets missing a language, due date, customer or sales owner are held here.")],
    all: [t("队列为空","The queue is empty"), t("运行增量同步以获取 HubSpot 工单。","Run a sync to fetch HubSpot tickets.")]
  }[filter];
  const empty = `<tr class="emptyRow"><td colspan="4"><div class="empty"><strong>${emptyCopy[0]}</strong><p>${emptyCopy[1]}</p>${filter !== "all" ? btn("filter-all", t("查看全部记录","Show all records"), "secondary") : btn("sync", t("增量同步","Sync changes"), "secondary")}</div></td></tr>`;
  const syncLabel = loading ? `<span class="spin" aria-hidden="true"></span>${t("正在同步…","Syncing…")}` : t("增量同步","Sync changes");
  const banner = sync.state === "error" ? `<div class="alert danger" role="alert"><div><strong>${t("同步暂缓：HubSpot 暂时限制了请求频率","Sync paused: HubSpot is limiting request rate")}</strong><p>${t("系统将在 14:40 自动重试。下表为 14:32 成功同步的数据，可继续受理。","An automatic retry runs at 14:40. The table shows data from the 14:32 sync and is safe to work from.")}</p></div>${btn("sync", t("立即重试","Retry now"), "secondary")}</div>` : "";
  const progress = loading ? `<div class="progress" role="status"><div class="bar-track" role="progressbar" aria-label="${t("同步进度","Sync progress")}" aria-valuemin="0" aria-valuemax="3" aria-valuenow="${sync.page}"><i data-p="${sync.page / 3}"></i></div><span class="num">${t(`正在核对第 ${sync.page} / 3 页 · 已处理 ${sync.page * 20 - 3} 条`, `Checking page ${sync.page} of 3 · ${sync.page * 20 - 3} processed`)}</span></div>` : "";
  return `${crumb(t("项目管理","Projects"), t("待受理需求","Request intake"))}
  <div class="heading"><div><h1>${t("需求受理","Request intake")}</h1><p class="meta">${t("接收销售提报与 HubSpot 视频制作工单","Sales briefs and incoming HubSpot video tickets")}</p></div>${btn("sync", syncLabel, "primary", loading ? 'aria-disabled="true" aria-busy="true"' : "")}</div>
  <div class="policy" aria-label="${t("HubSpot 连接状态","HubSpot connection")}"><span class="conn ${readonlyMode ? "off" : ""}">${readonlyMode ? t("HubSpot · 只读同步","HubSpot · Read-only sync") : t("HubSpot · 受控双向","HubSpot · Controlled two-way")}</span><strong>${policyText()}</strong><span class="meta num">${sync.done ? t("刚刚同步 · 无新增变更","Synced just now · No new changes") : t("上次同步 ","Last sync ") + TODAY + " " + sync.last}</span></div>
  ${banner}${progress}
  <div class="metrics" role="group" aria-label="${t("按受理状态筛选","Filter by intake status")}">${cats.map(([k, n]) => `<button type="button" class="metric ${filter === k ? "selected" : ""} ${k}" data-action="filter-${k}" aria-pressed="${filter === k}"><span>${n}</span><strong class="num">${count(k)}</strong></button>`).join("")}</div>
  <section class="panel" aria-labelledby="queue-title"><div class="listhead"><h2 id="queue-title">${t("工单队列","Ticket queue")}</h2><small>${t("仅同步 AIGC 管线内的非草稿工单 · HubSpot 阶段只读","Non-draft tickets in the AIGC pipeline · HubSpot stages are read only")}</small></div>
  <table class="list queue" aria-busy="${loading}"><thead><tr><th scope="col">${t("项目 / 来源","Project / Source")}</th><th scope="col">${t("受理状态","Intake status")}</th><th scope="col">${t("HubSpot 阶段（只读）","HubSpot stage (read only)")}</th><th scope="col">${t("语种与核查项","Language and checks")}</th></tr></thead><tbody>${rows || empty}</tbody></table></section>
  ${rows ? detail(records[selected]) : ""}`;
}
function detail(r) {
  const raw = r.raw ? t(...r.raw) : "";
  const assembled = r.raw ? t("已有工单原文，无需拼装。","Original description available. Nothing assembled.")
    : [display(r.lang), "45s", display("Educational"), t("片数待核定","Quantity to confirm"), t("目标 ","Due ") + "2026-11-28"].join(" · ");
  const notes = {
    staging: `<div class="note"><strong>${t("暂存中，资料补齐前不可受理","Held until details are complete")}</strong><p>${t("缺少受支持的制作语种（Filipino / Tagalog 未映射）与计划片数。历史交期 2026-11-28 已保留。","Missing a supported production language (Filipino / Tagalog is unmapped) and planned quantity. The historical due date 2026-11-28 is kept.")}</p></div>`,
    paused: `<div class="note mute"><strong>${t("范围外 · 只读留痕","Out of scope · Read-only record")}</strong><p>${t("此前关联的工单已在 HubSpot 改为网站开发。出站写入已停止，仅保留暂停历史。","This previously linked ticket was changed to Website Development in HubSpot. Outbound writes stopped; only the pause history is kept.")}</p></div>`
  };
  let note = notes[r.state] || "";
  if (r.remote === "Rework" && r.state === "review") note = `<div class="note"><strong>${t("HubSpot 阶段变为外部返修","HubSpot moved this ticket to Rework")}</strong><p>${t("本地规划、质检与签批不变；自动结单已暂停，请核对后记录。","Local planning, QC and sign-off are unchanged. Auto-close is paused until you review it.")}</p></div>`;
  if (r.remote === "On Hold") note = `<div class="note"><strong>${t("HubSpot 外部挂起","On hold in HubSpot")}</strong><p>${t("此工单的出站写入与自动结单已暂停。远端解除挂起后，系统重新核对范围与版本。","Outbound writes and auto-close are paused for this ticket. When HubSpot releases the hold, scope and version are checked again.")}</p></div>`;
  const action = r.state === "review" ? btn("diff-" + r.id, t("核对差异","Review changes"), "primary") : "";
  return `<section class="detail" aria-labelledby="detail-title"><div class="infoHead"><div><small class="num">HubSpot #${r.id}</small><h3 id="detail-title">${esc(title(r))}</h3><div class="chips">${pill(intakeName(r.state), r.state === "intake" ? "" : r.state === "paused" ? "mute" : "warm")}${stage(r.remote)}</div></div>${action}</div>
  <div class="split"><div class="source"><small>${t("工单原始说明","Original ticket description")}</small><p>${raw ? esc(raw) : `<span class="meta">${t("原字段为空","Source field is empty")}</span>`}</p></div><div class="source derived"><small>${t("[系统按结构化字段拼装]","[Assembled from structured fields]")}</small><p>${esc(assembled)}</p></div></div>${note ? `<div class="detailNote">${note}</div>` : ""}</section>`;
}

/* ---------- sales home ---------- */
function salesHome() {
  const submitted = t("已提交 · 待受理","Submitted · Awaiting intake");
  const delivered = deliver.done;
  const deliverState = delivered
    ? `${pill(t("已交付","Delivered"))}${deliver.closeQueued ? pill(t("HubSpot 结单已排队","HubSpot close queued"), "warm") : pill(t("未发送 HubSpot 结单","No HubSpot close sent"), "mute")}`
    : pill(t("待交付","Ready to deliver"));
  return `${crumb(t("销售","Sales"), t("我的制作需求","My project requests"))}
  <div class="heading"><h1>${t("我的制作需求","My project requests")}</h1>${btn("create", t("新建需求","New request"), "primary")}</div>
  <p class="policy slim"><span class="conn">${t("HubSpot · 受控双向","HubSpot · Controlled two-way")}</span><strong>${policyText()}</strong></p>
  <section class="detail"><div class="infoHead"><div><small class="num">HubSpot #970000111</small><h2>${esc(!creating && subjectEdited && brief.subject ? brief.subject : t("纸艺工坊 · 折页教程","Paper studio · Folding tutorial"))}</h2><div class="chips">${pill(submitted)}</div></div>${btn("brief", t("修订需求","Revise brief"), "secondary")}</div></section>
  <section class="detail"><div class="infoHead"><div><small class="num">HubSpot #970000115</small><h2>${t("折纸工作室 · 成片交付","Origami studio · Final delivery")}</h2><p class="meta">${t(episodes[2][0], episodes[2][1])} · ${langLabel("Indonesian")}</p><div class="chips">${deliverState}${stage(deliver.remote)}</div></div>${btn("deliver", delivered ? t("已交付","Delivered") : t("确认交付","Confirm delivery"), delivered ? "secondary" : "primary", delivered ? "disabled" : "")}</div>
  <p class="hint inset">${t("退回修改请在审片中提交客户反馈：修改意见只保存在 AIGC，不写回 HubSpot。","To request changes, submit customer feedback in review. Revision comments stay in AIGC and are not written to HubSpot.")}</p></section>
  ${submittedNew ? `<section class="detail"><div class="infoHead"><div><small>${t("本地新建","Created locally")}</small><h2>${esc(submittedNew)}</h2><div class="chips">${pill(submitted)}</div></div></div></section>` : ""}`;
}

/* ---------- admin home ---------- */
function adminHome() {
  const linkFor = id => bind.bound && (bind.bound.scope === "project" || bind.bound.task === id) ? `<span class="num">↔ HubSpot #${esc(bind.bound.ticket)}</span>` : `<span class="meta">${t("未关联","Not linked")}</span>`;
  return `${crumb(t("项目管理","Projects"), t("历史关联","Historical links"))}
  <div class="heading"><div><h1>${t("历史关联","Historical links")}</h1><p class="meta">${t("把已关闭的 HubSpot 工单关联到本地项目，仅供追溯","Link closed HubSpot tickets to local projects for reference only")}</p></div>${btn("bind", t("绑定历史工单","Link historical ticket"), "primary")}</div>
  <section class="panel"><div class="listhead"><h2>LW-P-041 · Folio Archive</h2><small>Folio Atelier · ${t("整项目","Whole project")}：${bind.bound?.scope === "project" ? `<span class="num">HubSpot #${esc(bind.bound.ticket)}</span>` : t("未占位","No placeholder")}</small></div>
  <table class="list"><thead><tr><th scope="col">${t("语言任务","Language task")}</th><th scope="col">${t("制作代码","Code")}</th><th scope="col">${t("HubSpot 关联","HubSpot link")}</th></tr></thead><tbody>${tasks.map(k => `<tr><td>${esc(t(k.zh, k.en))}</td><td class="num">${k.code}</td><td>${linkFor(k.id)}</td></tr>`).join("")}</tbody></table></section>`;
}

/* ---------- brief / create ---------- */
function briefSheet() {
  const f = (n, l, kind = "text", attrs = "", hint = "") => field(n, l, brief[n], kind, attrs, undefined, hint);
  const isVideo = brief.service_type === "video_generation";
  const dueHint = !brief.target_completion_date ? "" : !isoDate(brief.target_completion_date) ? t("请按 YYYY-MM-DD 填写","Use YYYY-MM-DD") : brief.target_completion_date < TODAY ? flagName("pastDue") : "";
  const qty = Number(brief.planned_video_quantity) > 0 ? "" : flagName("quantity");
  const langPills = brief.aigc_language ? `<div class="chips">${map[brief.aigc_language] ? pill(map[brief.aigc_language]) : pill(creating ? t("不支持自动映射，请改选","No automatic mapping. Choose another") : flagName("unmapped"), "warm")}${regionDefault.includes(brief.aigc_language) ? pill(flagName("region"), "warm") : ""}</div>` : "";
  const about = `<section aria-labelledby="sec-about"><h3 id="sec-about">${t("工单信息","About this ticket")}</h3><div class="fields">
   ${field("subject", t("工单 / 项目名称 *","Ticket / project name *"), subjectEdited ? brief.subject : t("纸艺工坊 · 折页教程","Paper studio · Folding tutorial"), "text", 'autocomplete="off"')}
   <div class="field"><span class="lbl">${t("关联公司","Associated company")}</span><div class="readout">Folio Atelier ${pill(t("主关联公司","Primary"))}</div></div>
   <div class="full">${f("content", t("原始需求说明","Ticket description") + (creating ? " *" : ""), "textarea", 'rows="3"')}</div>
   ${field("hubspot_owner_id", t("工单负责人","Ticket owner"), "Studio Sales · S-07", "text", "readonly")}
   ${f("hs_ticket_priority", t("优先级","Priority"), "select")}
   ${creating ? f("service_type", t("AIGC 服务类型 *","AIGC service type *"), "select") : field("service_type", t("AIGC 服务类型 · 已关联只读","AIGC service type · Linked, read only"), display(brief.service_type), "text", "readonly")}
  </div>${isVideo ? "" : `<p class="note space" role="status">${t("此服务不进入视频制作队列，无法以视频需求提交。","This service is outside the video queue and cannot be submitted as a video request.")}</p>`}</section>`;
  const delivery = `<section aria-labelledby="sec-delivery"><h3 id="sec-delivery">${t("AIGC 交付规格","AIGC Delivery Overview")}</h3><div class="fields">
   <div>${creating ? f("aigc_language", t("制作语种 *","AIGC language *"), "select") : f("aigc_language", t("原始制作语种 · 只读","Source language · Read only"), "text", "readonly")}${langPills}</div>
   ${f("aigc_video_duration", t("视频时长","Video duration"), "select")}${f("aigc_video_style", t("视频风格","Video style"), "select")}
   ${f("planned_video_quantity", t("计划片数","Planned quantity"), "number", 'min="0" step="1" inputmode="numeric"', qty)}
   ${dateField("aigc_start_date", t("开始日期","Start date"), brief.aigc_start_date)}${dateField("target_completion_date", t("目标完成日期" + (creating ? " *" : ""),"Target completion date" + (creating ? " *" : "")), brief.target_completion_date, "", dueHint)}
  </div><p class="hint space">${creating ? t("请主动选择制作语种。Indonesian、Vietnamese 等可直接映射；Filipino / Tagalog 等未映射语种需 PM 核定。","Choose a production language. Indonesian and Vietnamese map directly; unmapped options such as Filipino / Tagalog need a project lead to confirm.") : t("外部原始语种保持只读。PM 在受理时核定制作语种与排期。","The source language stays read only. A project lead confirms the production language and schedule at intake.")}</p></section>`;
  const files = `<section aria-labelledby="sec-files"><h3 id="sec-files">${t("制作参考资料","Production references")}</h3><div class="cardline space"><span class="lbl" id="upload-lbl">${t("需求文档 · 单文件不超过 25 MB","Reference document · up to 25 MB")}</span><div class="filepick"><input id="upload" type="file" class="sr" aria-labelledby="upload-lbl upload-btn"><label for="upload" id="upload-btn" class="btnlike">${t("选择文件","Choose file")}</label><small aria-live="polite">${esc(filename) || t("当前未选择文档","No document selected")}</small></div></div>
   <ul class="facts space"><li>${t("浏览器直传 Wasabi，文件正文零中转：应用服务器不读取、不转存，也不上传 HubSpot Files。","The browser uploads straight to Wasabi. File contents never pass through the app server and are never sent to HubSpot Files.")}</li><li>${t("默认仅留本地时间线。","By default, uploads appear only on the local timeline.")}</li><li>${t("开启外部 Note 后，只附受控深链与回执 ID，不含文件名、人名或正文。","With external notes turned on, only a controlled deep link and receipt ID are attached — no file names, people or contents.")}</li></ul></section>`;
  const names = {about:t("工单信息","About this ticket"),delivery:t("交付规格","Delivery overview"),files:t("参考资料","References")};
  const steps = `<nav class="steps" aria-label="${t("需求分段","Brief sections")}">${Object.entries(names).map(([k, v]) => btn("step-" + k, esc(v), step === k ? "active" : "", step === k ? 'aria-current="step"' : "")).join("")}</nav>`;
  const submitAttrs = !isVideo ? "disabled" : briefBusy ? 'aria-disabled="true" aria-busy="true"' : "";
  return sheet({
    heading: creating ? t("新建制作需求","New project brief") : t("修订制作需求","Revise project brief"),
    sub: creating ? t("销售工作台 · 本地草稿，提交后进入 PM 受理","Sales workspace · Local draft until submitted") : `<span class="num">HubSpot #970000111</span> · ${t("已提交 · 修订版本 3","Submitted · Revision 3")}`,
    body: ({about, delivery, files})[step], steps,
    foot: `<small>${t("草稿只存于本标签页，按账号、客户、单号和版本隔离。提交不改变 HubSpot 阶段。","Drafts stay in this tab, scoped by account, customer, request and revision. Submitting does not change the HubSpot stage.")}</small>${btn("save", t("暂存草稿","Save draft"), "secondary")}${btn("submitBrief", briefBusy ? `<span class="spin" aria-hidden="true"></span>${t("正在提交…","Submitting…")}` : creating ? t("提交需求","Submit request") : t("提交修订","Submit revision"), "primary", submitAttrs)}`
  });
}

/* ---------- final delivery (project.deliver) ---------- */
function deliverBlock() {
  const r = deliver.remote;
  if (readonlyMode) return {kind: "info", top: false, title: t("HubSpot 连接为只读，写回已停用","HubSpot is connected read-only. Writeback is off"), body: t("本次只记录本地交付，不发送结单。","Only the local delivery is recorded. No close request is sent.")};
  if (r === "On Hold" || r === "Rework") return {kind: "warn", top: true, title: t("外部状态暂停自动关单，请转人工核对","External status pauses auto-close. Hand off for manual review"),
    body: r === "On Hold" ? t("HubSpot 已将此工单外部挂起（On Hold）。本地交付仍可确认；结单请求不会发出，PM 会在核对事项中看到这笔关单冲突。","HubSpot has this ticket On Hold. You can still confirm the local delivery; no close request is sent, and the conflict appears in the project lead's review list.")
      : t("HubSpot 已将此工单标记为外部返修（Rework）。本地交付仍可确认；结单请求不会发出，PM 会在核对事项中处理。","HubSpot has this ticket in Rework. You can still confirm the local delivery; no close request is sent, and the project lead reviews it.")};
  if (r === "Completed") return {kind: "ok", top: false, title: t("HubSpot 已是已完成，回执一致","HubSpot already shows Completed with matching receipt"), body: t("确认交付不会重复写入。","Confirming delivery will not write again.")};
  if (!CLOSE_SOURCES.includes(r)) return {kind: "warn", top: true, title: t("远端阶段不在自动结单范围内，请转人工核对","The HubSpot stage is outside auto-close. Hand off for manual review"), body: t(`HubSpot 当前为${stageName(r)}（${r}）。本地交付仍可确认，结单交由 PM 核对。`, `HubSpot shows ${r}. You can still confirm the local delivery; the project lead handles the close.`)};
  if (deliver.signed < deliver.total) { const gap = deliver.total - deliver.signed; return {kind: "warn", top: false, title: t(`本工单范围还差 ${gap} 部成片未签批`, `${gap} required final${gap > 1 ? "s" : ""} in this ticket's scope still need${gap > 1 ? "" : "s"} sign-off`), body: t(`已签批 ${deliver.signed} / 共 ${deliver.total}。全部签批并交付后才可同步结单。`, `${deliver.signed} of ${deliver.total} signed off. Every required final must be signed off and delivered before closing.`)}; }
  return null;
}
function deliverSheet() {
  const block = deliverBlock();
  const canClose = !block;
  const closing = canClose && deliver.syncClose;
  const already = deliver.remote === "Completed" && !readonlyMode;
  const alertTop = block?.top ? `<div class="alert ${block.kind}" role="alert"><div><strong>${block.title}</strong><p>${block.body}</p></div></div>` : "";
  const inline = block && !block.top ? `<div class="note ${block.kind === "ok" ? "ok" : block.kind === "info" ? "mute" : ""}" ${block.kind === "warn" ? 'role="alert"' : ""}><strong>${block.title}</strong><p>${block.body}</p></div>` : "";
  const routeState = already ? "same" : canClose ? "" : "blocked";
  const routeLabel = already ? t("已一致 · 不再写入","Already matches · No write") : canClose ? t("直接写入，不补写中间阶段","Direct write, no intermediate stages") : t("已暂停 · 转人工核对","Paused · Manual review");
  const scopeList = episodes.map((e, i) => { const ok = i !== 1 || deliver.signed >= deliver.total; const self = i === 2; return `<li class="${ok ? "ok" : "gap"}"><span>${esc(t(e[0], e[1]))}${self ? `<small>${t("本次交付","This delivery")}</small>` : ""}</span><span>${ok ? (self ? t("已签批 · 待交付","Signed off · Ready to deliver") : t("已签批 · 已交付","Signed off · Delivered")) : t("客户审核中 · 未签批","In client review · Not signed off")}</span></li>`; }).join("");
  const off = !closing ? "disabled" : "";
  const body = `${alertTop}
   <div class="filemeta"><div><strong>origami-final-id-ID-v3.mp4</strong><small class="num">v3 · 182.4 MB · ${t("质检通过","QC approved")} 2026-12-04</small></div>${pill(t("待交付","Ready to deliver"))}</div>
   ${field("deliver_note", t("交付备注（选填）","Delivery note (optional)"), deliver.note, "textarea", 'rows="2"')}
   <section class="hs ${canClose ? "" : "is-blocked"}" aria-labelledby="hs-title">
    <div class="hsHead"><h3 id="hs-title">${t("同步结单至 HubSpot（Completed）","Close the ticket in HubSpot (Completed)")}</h3>
     <label class="switch"><input type="checkbox" name="syncClose" ${closing ? "checked" : ""} ${canClose ? "" : "disabled"} aria-describedby="hs-route"><span>${t("同时结单","Close with delivery")}</span></label></div>
    <div class="route ${routeState}" id="hs-route"><span class="routeEnd"><small>${t("远端当前阶段","Current HubSpot stage")}</small>${stageFull(deliver.remote)}</span><span class="track" aria-hidden="true"></span><span class="routeLabel">${routeLabel}</span><span class="track arrow" aria-hidden="true"></span><span class="routeEnd"><small>${t("写入目标","Target")}</small>${stageFull("Completed")}</span></div>
    ${inline}
    <dl class="facts2"><div><dt>${t("关联工单","Linked ticket")}</dt><dd class="num">HubSpot #970000115</dd></div><div><dt>${t("本工单范围","Ticket scope")}</dt><dd>${t("印度尼西亚语任务","Indonesian task")} <span class="num">id-ID</span></dd></div><div><dt>${t("必需成片签批","Required finals signed off")}</dt><dd class="num ${deliver.signed < deliver.total ? "bad" : ""}">${deliver.signed} / ${deliver.total}</dd></div></dl>
    <ul class="scope" aria-label="${t("本工单范围内的必需成片","Required finals in this ticket's scope")}">${scopeList}</ul>
    <fieldset class="fields" ${off}><legend class="sr">${t("结单字段","Close fields")}</legend>
     <div class="field"><span class="lbl">${t("实际完成日期","Actual Completion Date")}</span><div class="readout num"><strong>${TODAY}</strong><small>${t("来自交付回执 · 只读","From the delivery receipt · Read only")}</small></div></div>
     ${field("acceptance_status", t("验收状态 *","Acceptance Status *"), deliver.status, "select", "", ["Accepted"], t("仅「已验收」可结单；部分验收请关闭结单，由 PM 核对。","Only Accepted can close. For partial acceptance, turn off closing and let the project lead review."))}
     ${dateField("acceptance_date", t("验收日期（选填）","Acceptance Date (YYYY-MM-DD)"), deliver.date, "", t(`YYYY-MM-DD，不早于 ${TODAY}`, `Optional. Not earlier than the receipt date ${TODAY}`))}
    </fieldset>
   </section>`;
  const label = deliver.busy ? `<span class="spin" aria-hidden="true"></span>${t("正在提交…","Submitting…")}` : closing ? t("确认交付并同步结单","Confirm delivery and close") : t("确认已交付客户","Confirm customer delivery");
  return sheet({
    heading: t("确认交付","Confirm delivery"),
    sub: `${t("折纸工作室 · 成片交付","Origami studio · Final delivery")} · ${esc(t(episodes[2][0], episodes[2][1]))} · ${langLabel("Indonesian")}`,
    body, size: "mid",
    foot: `<small>${t("外部结果不回滚已完成的本地交付。","HubSpot results never roll back a completed local delivery.")}</small>${btn("close", t("取消","Cancel"), "secondary")}${btn("confirmDeliver", label, "primary", deliver.busy ? 'aria-disabled="true" aria-busy="true"' : "")}`
  });
}

/* ---------- diff ---------- */
function diffSheet() {
  const r = records.find(x => x.id === diffTicket), rework = r.remote === "Rework" || diffTicket === "970000106";
  const rows = rework
    ? [[t("HubSpot 阶段","HubSpot stage"), stage("In Progress"), stage("In Progress"), stage("Rework"), true],
       [t("返修原因","Rework reason"), "—", "—", t("风格不符；客户需求变更","Style Mismatch; Client Requirement Change"), true],
       [t("返修说明","Rework notes"), "—", "—", t("片尾色调偏冷，客户希望改为暖色。","The closing shot feels cold; the client wants a warmer grade."), true]]
    : [[t("计划片数","Planned quantity"), "3", "3", "4", true],
       [t("视频时长","Video duration"), "45s", "45s", "60s", true],
       [t("目标完成日期","Target completion date"), "2026-12-18", "2026-12-18", "2026-12-21", true]];
  const head = [t("字段","Field"), t("基线","Baseline"), t("AIGC 本地","AIGC local"), t("HubSpot 远端","HubSpot remote")];
  const table = `<table class="diffTable"><caption class="sr">${t("字段差异","Field differences")}</caption><thead><tr>${head.map(h => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows.map(([name, b, l, rm, changed]) => `<tr><th scope="row">${name}</th><td data-label="${head[1]}" class="num">${b}</td><td data-label="${head[2]}" class="num">${l}</td><td data-label="${head[3]}" class="num ${changed ? "changed" : ""}">${rm}${changed ? `<span class="sr">${t("（已变更）","(changed)")}</span>` : ""}</td></tr>`).join("")}</tbody></table>`;
  const same = rework ? t("交付规格（片数、时长、风格、交期、语种）与本地一致。","Delivery specs (quantity, duration, style, due date, language) match local.") : t("其余 5 个字段一致；HubSpot 阶段未变（进行中）。","The other 5 fields match. The HubSpot stage is unchanged (In Progress).");
  const explain = rework ? `<div class="note space"><strong>${t("外部返修只进入核对","HubSpot rework only enters review")}</strong><p>${t("不改变本地规划、质检或签批，也不写回 HubSpot。需要返修时，由销售在客户反馈中提交修改意见。远端解除返修前，自动结单保持暂停。","It does not change local planning, QC or sign-off, and nothing is written to HubSpot. If rework is needed, sales submits revision comments as customer feedback. Auto-close stays paused until HubSpot leaves Rework.")}</p></div>` : "";
  const opts = [["local", rework ? t("保留本地规划，记录已核对","Keep local plan and mark reviewed") : t("保留本地提交","Keep local submission"), rework ? t("自动结单仍暂停，直至远端解除返修。","Auto-close stays paused until HubSpot leaves Rework.") : t("远端变更留作记录，规划版本不变。","The remote change is kept on record; the plan version stays the same."), false],
    ["remote", t("采纳远端规格","Use remote specifications"), rework ? t("远端交付规格无变化，无需采纳。","Remote delivery specs did not change. Nothing to adopt.") : t("片数、时长与交期按远端更新，规划版本 +1。","Quantity, duration and due date follow HubSpot; plan version +1."), rework]];
  return sheet({
    heading: rework ? t("核对外部返修","Review HubSpot rework") : t("核对外部变更","Review external changes"),
    sub: `<span class="num">HubSpot #${r.id}</span> · ${esc(title(r))}`,
    size: "wide",
    body: `<div class="chips">${pill(intakeName("review"), "warm")}${stage(r.remote === "Rework" || rework ? "Rework" : r.remote)}</div><p class="meta space">${rework ? t("HubSpot 阶段从进行中变为外部返修，系统已把此单转入待核对。","The HubSpot stage moved from In Progress to Rework, so this ticket is waiting for review.") : t("销售提报已进入规划，HubSpot 侧随后修改了交付规格。","Planning had started when the delivery specs changed in HubSpot.")}</p>
    <div class="space scrollx">${table}</div><p class="meta space">${same}</p>${explain}
    <fieldset class="choices space"><legend>${t("裁决 *","Decision *")}</legend>${opts.map(([v, l, d, dis]) => `<label class="choice ${dis ? "is-off" : ""}"><input type="radio" name="choice" value="${v}" ${choice === v ? "checked" : ""} ${dis ? "disabled" : ""} aria-describedby="c-${v}"><span><strong>${l}</strong><small id="c-${v}">${d}</small></span></label>`).join("")}</fieldset>`,
    foot: `<small class="num">${t("需求版本 3 · 规划版本 2","Revision 3 · Plan 2")}</small>${btn("close", t("取消","Cancel"), "secondary")}${btn("resolve", t("确认裁决","Confirm decision"), "primary")}`
  });
}

/* ---------- historical bind ---------- */
function bindSheet() {
  const task = tasks.find(k => k.id === bind.task);
  const scopeText = bind.scope === "project" ? t("整项目占位","Whole-project placeholder") : bind.scope === "task" ? `${esc(t(task.zh, task.en))} <span class="num">${task.code}</span>` : "";
  const idOk = /^\d{6,12}$/.test(bind.ticket);
  const canFetch = bind.scope && idOk && bind.fetch !== "loading";
  const found = bind.fetch === "found";
  const result = bind.fetch === "loading" ? `<div class="cardline loadingCard" role="status"><span class="spin" aria-hidden="true"></span>${t("正在只读查询 HubSpot…","Looking up the ticket in HubSpot (read only)…")}</div>`
    : found ? `<div class="cardline"><div class="infoHead flat"><div><small class="num">HubSpot #${esc(bind.ticket)}</small><h4>${t("装帧工艺 · 冬季目录","Bookbinding · Winter catalogue")}</h4></div>${stage("Completed")}</div>
       <dl class="facts2"><div><dt>${t("主关联公司","Primary company")}</dt><dd>Folio Atelier</dd></div><div><dt>${t("管线","Pipeline")}</dt><dd>AIGC / AEO-GEO Service</dd></div><div><dt>${t("服务类型","Service type")}</dt><dd>${display("video_generation")}</dd></div><div><dt>${t("关闭日期","Closed on")}</dt><dd class="num">2026-10-14</dd></div></dl>
       <p class="hint">${t("将关联到","Will link to")}：<strong>LW-P-041 · ${scopeText}</strong></p></div>
       <label class="check"><input type="checkbox" name="ack" ${bind.ack ? "checked" : ""}><span>${t("我已核对公司、管线、阶段与绑定范围。仅建立历史关联，不进入待受理，不写回阶段。","I checked the company, pipeline, stage and scope. This creates a historical link only — no intake, no stage writeback.")}</span></label>`
    : bind.fetch === "missing" ? `<div class="alert danger" role="alert"><div><strong>${t(`未找到 HubSpot #${esc(bind.ticket)}`, `HubSpot #${esc(bind.ticket)} was not found`)}</strong><p>${t("该编号不存在，或不在 AIGC 管线内。核对编号后重新查询。","The ID does not exist or is outside the AIGC pipeline. Check the ID and look it up again.")}</p></div></div>`
    : `<p class="hint">${bind.stale ? t("范围或编号已变更，之前的核对已失效，请重新查询。","The scope or ID changed, so the earlier check no longer applies. Look it up again.") : t("先选择范围并只读查询，核对无误后才能确认。历史工单不会进入待受理。","Choose a scope and look up the ticket first. Historical tickets never enter intake.")}</p>`;
  const taskSelect = `<select name="bindTask" aria-label="${t("语言任务","Language task")}" ${bind.scope === "task" ? "" : "disabled"}>${tasks.map(k => `<option value="${k.id}" ${bind.task === k.id ? "selected" : ""}>${esc(t(k.zh, k.en))} · ${k.code}</option>`).join("")}</select>`;
  return sheet({
    heading: t("绑定历史工单","Link historical ticket"),
    sub: `${t("本地项目","Local project")} <strong>LW-P-041 · Folio Archive</strong> · Folio Atelier`,
    size: "mid",
    body: `<ol class="flow">
     <li class="${bind.scope ? "done" : "now"}"><h3>${t("选择绑定范围","Choose the scope")}</h3><fieldset class="choices"><legend class="sr">${t("绑定范围","Scope")}</legend>
      <label class="choice"><input type="radio" name="bindScope" value="task" ${bind.scope === "task" ? "checked" : ""}><span><strong>${t("具体语言任务","A language task")}</strong><small>${t("一张工单对应一个语言任务；同一项目可有多张单语工单。","One ticket per language task; a project can have several.")}</small>${taskSelect}</span></label>
      <label class="choice"><input type="radio" name="bindScope" value="project" ${bind.scope === "project" ? "checked" : ""}><span><strong>${t("整项目占位","Whole-project placeholder")}</strong><small>${t("覆盖项目内全部语言任务。与语种级关联互斥，同一项目最多一条。","Covers every language task. Cannot coexist with language-level links; one per project.")}</small></span></label></fieldset></li>
     <li class="${found ? "done" : bind.scope ? "now" : ""}"><h3>${t("输入工单号并只读查询","Enter the ticket ID and look it up")}</h3><div class="inline">${field("ticketId", t("HubSpot 工单编号","HubSpot ticket ID"), bind.ticket, "text", 'inputmode="numeric" autocomplete="off" maxlength="12"')}${btn("fetch", t("只读查询","Look up"), "secondary", canFetch ? "" : "disabled")}</div></li>
     <li class="${found ? "now" : ""}"><h3>${t("核对详情并确认","Check details and confirm")}</h3><div aria-live="polite">${result}</div></li></ol>`,
    foot: `<small>${t("需 projects.manage 与专项补绑授权 · 仅历史追溯","Requires projects.manage and linking access · Reference only")}</small>${btn("close", t("取消","Cancel"), "secondary")}${btn("confirmBind", t("确认绑定","Confirm link"), "primary", found && bind.ack ? "" : "disabled")}`
  });
}

/* ---------- render ---------- */
function focusKey(el) {
  if (!el || el === document.body || !el.closest) return null;
  if (el.dataset?.action) return `[data-action="${el.dataset.action}"]`;
  if (el.name) return el.type === "radio" ? `[name="${el.name}"][value="${el.value}"]` : `[name="${el.name}"]`;
  if (el.id) return "#" + el.id;
  return null;
}
function render() {
  const active = document.activeElement, key = focusKey(active), caret = active && "selectionStart" in active ? (() => { try { return active.selectionStart; } catch { return null; } })() : null;
  const modal = ["brief","deliver","diff","bind"].includes(scene);
  document.documentElement.lang = en ? "en" : "zh-CN"; document.documentElement.classList.toggle("dark", dark);
  document.title = "Lifewood · AIGC " + t("工作台","Workbench");
  $("tools").innerHTML = q.get("clean") === "1" ? "" : `<div class="wrap gallery"><label for="scene">${t("场景","View")}</label><select id="scene">${Object.entries(sceneNames()).map(([k, v]) => `<option value="${k}" ${(scene === "brief" && creating ? k === "create" : scene === k) ? "selected" : ""}>${v}</option>`).join("")}</select></div>`;
  $("header").innerHTML = `<div class="wrap bar"><div class="brand"><img src="media/lifewood-logo${dark ? "-dark" : ""}.png" alt="Lifewood" width="129" height="38"><span>AIGC ${t("工作台","Workbench")}</span></div><div class="actions">${btn("lang", en ? "中文" : "EN", "secondary small", `aria-label="${en ? "切换为中文" : "Switch to English"}"`)}${btn("theme", dark ? t("浅色","Light") : t("深色","Dark"), "secondary small", `aria-label="${dark ? t("切换为浅色主题","Switch to light theme") : t("切换为深色主题","Switch to dark theme")}"`)}<b class="role">${role()}</b></div></div>`;
  const sales = ["sales","brief","deliver"].includes(scene), admin = ["admin","bind"].includes(scene);
  $("workspace").innerHTML = `<div class="wrap">${sales ? salesHome() : admin ? adminHome() : queue()}</div>`;
  $("workspace").inert = modal; $("header").inert = modal; $("tools").inert = false;
  $("layer").innerHTML = ({brief: briefSheet, deliver: deliverSheet, diff: diffSheet, bind: bindSheet})[scene]?.() || "";
  document.body.style.overflow = modal ? "hidden" : "";
  positionSheet(); document.querySelectorAll("[data-p]").forEach(i => i.style.setProperty("--p", i.dataset.p));
  if (key) { const n = document.querySelector(key); if (n && !n.disabled) { n.focus({preventScroll: true}); if (caret != null && n.setSelectionRange && n.type === "text") try { n.setSelectionRange(caret, caret); } catch { /* storage or selection unavailable: keep the in-memory state */ } } }
}
function positionSheet() { document.documentElement.style.setProperty("--top", $("tools").getBoundingClientRect().bottom + "px"); }

const workingCopies = new Map();
function switchBrief(next) {
  workingCopies.set(creating, {brief: {...brief}, subjectEdited, filename});
  creating = next === "create";
  const prior = workingCopies.get(creating);
  Object.assign(brief, prior?.brief || importedBrief);
  if (creating && !prior) Object.assign(brief, {subject:"",content:"",aigc_language:"",aigc_start_date:"",target_completion_date:""});
  subjectEdited = prior?.subjectEdited ?? creating; filename = prior?.filename || ""; if (!prior) restoreDraft(); step = "about";
}
let opener = null;
function openScene(next) {
  if (["create","brief","deliver","diff","bind"].includes(next)) opener = focusKey(document.activeElement);
  window.scrollTo(0, 0); fieldErrors = {};
  if (next === "create" || next === "brief") { switchBrief(next); scene = "brief"; } else scene = next;
  choice = ""; Object.assign(bind, {fetch: "idle", ack: false, stale: false});
  render();
  const heading = $("layer").firstChild ? document.querySelector(".sheet h2") : null;
  if (heading) { heading.setAttribute("tabindex", "-1"); heading.focus({preventScroll: true}); }
}
function closeSheet() {
  openScene(scene === "bind" ? "admin" : ["deliver","brief"].includes(scene) ? "sales" : "queue");
  const back = opener && document.querySelector(opener); (back || document.querySelector("main h1"))?.focus?.({preventScroll: true}); opener = null;
}
function error(msg) { $("error").textContent = msg; $("error").scrollIntoView({block: "nearest"}); }
function showFieldErrors(msg) { const kept = {...fieldErrors}; render(); fieldErrors = kept; error(msg); const first = Object.keys(kept)[0]; if (first) document.querySelector(`[name="${first}"]`)?.focus(); }

function runSync() {
  if (sync.state === "loading") return;
  sync.state = "loading"; sync.page = 1; sync.hold = false; render();
  const tick = () => { if (sync.page < 3) { sync.page++; render(); setTimeout(tick, 420); } else { sync.state = "idle"; sync.done = true; render(); notice(t("增量同步完成，没有新的变更。","Sync complete. No new changes.")); } };
  setTimeout(tick, 420);
}

document.addEventListener("input", e => {
  const el = e.target, n = el.name;
  if (n === "subject") subjectEdited = true;
  if (Object.prototype.hasOwnProperty.call(brief, n) && (creating || !["service_type","aigc_language"].includes(n))) {
    brief[n] = el.value;
    if (["planned_video_quantity","target_completion_date"].includes(n)) { render(); return; }
  }
  if (n === "deliver_note") deliver.note = el.value;
  if (n === "acceptance_date") { deliver.date = el.value; if (fieldErrors.acceptance_date) { delete fieldErrors.acceptance_date; render(); } }
  if (n === "ticketId") {
    bind.ticket = el.value.trim();
    if (bind.fetch !== "idle" || bind.ack) { bind.fetch = "idle"; bind.ack = false; bind.stale = true; render(); }
    else { const b = document.querySelector('[data-action="fetch"]'); b.disabled = !(bind.scope && /^\d{6,12}$/.test(bind.ticket)); }
  }
});
document.addEventListener("change", e => {
  const el = e.target, n = el.name;
  if (el.id === "scene") { openScene(el.value); return; }
  if (el.id === "upload") { const f = el.files[0]; if (!f) return; if (f.size > 25 * 1024 * 1024) { el.value = ""; error(t("文档超出 25 MB，请压缩或拆分后重新选择。","The document exceeds 25 MB. Compress or split it, then choose again.")); return; } filename = f.name; render(); return; }
  if (n === "service_type" || n === "aigc_language") { if (creating) brief[n] = el.value; render(); return; }
  if (n === "syncClose") { deliver.syncClose = el.checked; fieldErrors = {}; render(); return; }
  if (n === "acceptance_status") { deliver.status = el.value; delete fieldErrors.acceptance_status; render(); return; }
  if (n === "choice") { choice = el.value; $("error").textContent = ""; return; }
  if (n === "bindScope" || n === "bindTask") {
    if (n === "bindScope") bind.scope = el.value; else bind.task = el.value;
    const had = bind.fetch !== "idle" || bind.ack; bind.fetch = "idle"; bind.ack = false; bind.stale = had; render(); return;
  }
  if (n === "ack") { bind.ack = el.checked; document.querySelector('[data-action="confirmBind"]').disabled = !(bind.fetch === "found" && bind.ack); }
});
document.addEventListener("click", e => {
  const node = e.target.closest("[data-action]"); const a = node?.dataset.action; if (!a) return;
  if (node.getAttribute("aria-disabled") === "true") return;
  if (a === "theme") { dark = !dark; render(); return; } if (a === "lang") { en = !en; render(); return; }
  if (a === "close") { closeSheet(); return; }
  if (["create","brief","deliver","bind"].includes(a)) { openScene(a); return; }
  if (a.startsWith("diff-")) { diffTicket = a.slice(5); openScene("diff"); return; }
  if (a.startsWith("step-")) { step = a.slice(5); render(); return; }
  if (a.startsWith("row-")) { selected = Number(a.slice(4)); render(); return; }
  if (a.startsWith("filter-")) { filter = a.slice(7); render(); return; }
  if (a === "sync") { runSync(); return; }
  if (a === "save") { let saved = false; try { sessionStorage.setItem(draftKey(), JSON.stringify({brief, subjectEdited})); saved = true; } catch { /* storage or selection unavailable: keep the in-memory state */ } notice(saved ? t("草稿已保存在本标签页。","Draft saved in this tab.") : t("此浏览器无法暂存草稿，请保持当前窗口打开。","This browser cannot store drafts. Keep this window open.")); return; }
  if (a === "submitBrief") {
    if (brief.service_type !== "video_generation") return;
    if (creating && (!brief.content.trim() || !map[brief.aigc_language] || !isoDate(brief.target_completion_date) || brief.target_completion_date < TODAY)) { error(t("请填写原始需求说明、可映射的制作语种，以及今天或之后的目标完成日期（YYYY-MM-DD）。","Enter a description, a mappable production language and a target date of today or later (YYYY-MM-DD).")); return; }
    if ((subjectEdited && !brief.subject.trim()) || (brief.planned_video_quantity !== "" && (+brief.planned_video_quantity < 0 || !Number.isSafeInteger(+brief.planned_video_quantity)))) { error(t("请核对项目名称与计划片数（非负整数）。","Check the project name and quantity (a whole number, 0 or more).")); return; }
    if ((brief.aigc_start_date && !isoDate(brief.aigc_start_date)) || (brief.target_completion_date && !isoDate(brief.target_completion_date))) { error(t("日期请按 YYYY-MM-DD 填写。","Enter dates as YYYY-MM-DD.")); return; }
    briefBusy = true; render();
    setTimeout(() => { briefBusy = false; try { sessionStorage.removeItem(draftKey()); } catch { /* storage or selection unavailable: keep the in-memory state */ } if (creating) submittedNew = brief.subject || t("未命名需求","Untitled request"); closeSheet(); notice(creating ? t("需求已提交，等待 PM 受理。","Request submitted for intake.") : t("修订已提交，等待 PM 受理。","Revision submitted for intake.")); }, 500);
    return;
  }
  if (a === "confirmDeliver") {
    const closing = !deliverBlock() && deliver.syncClose;
    fieldErrors = {};
    if (closing) {
      if (deliver.status !== "Accepted") fieldErrors.acceptance_status = t("请选择「已验收」，或关闭「同时结单」后仅确认交付。","Choose Accepted, or turn off closing to confirm delivery only.");
      if (deliver.date) {
        if (!isoDate(deliver.date)) fieldErrors.acceptance_date = t("请输入有效日期（YYYY-MM-DD）。","Enter a valid date (YYYY-MM-DD).");
        else if (deliver.date < TODAY) fieldErrors.acceptance_date = t(`验收日期不能早于交付回执日期（${TODAY}）。`, `Acceptance date cannot precede the delivery receipt date (${TODAY}).`);
      }
      if (Object.keys(fieldErrors).length) { showFieldErrors(Object.values(fieldErrors)[0]); return; }
    }
    deliver.busy = true; render();
    setTimeout(() => { deliver.busy = false; deliver.done = true; deliver.closeQueued = closing; closeSheet();
      notice(closing ? t("已确认交付。HubSpot 结单（Completed）已排队。","Delivery confirmed. The HubSpot close (Completed) is queued.") : t("已确认交付。本次未发送 HubSpot 结单。","Delivery confirmed. No HubSpot close was sent.")); }, 600);
    return;
  }
  if (a === "resolve") {
    if (!choice) { error(t("请选择一项裁决。","Choose a decision.")); document.querySelector('[name="choice"]')?.focus(); return; }
    const r = records.find(x => x.id === diffTicket); r.state = "intake"; r.flags = r.remote === "Rework" ? ["reworkAck"] : ["decided"];
    selected = records.indexOf(r); filter = "all"; closeSheet();
    notice(t("裁决已记录","Decision recorded") + " · " + (choice === "remote" ? t("采纳远端 4 片 / 60s","Remote kept · 4 / 60s") : t("保留本地","Local kept"))); return;
  }
  if (a === "fetch") {
    if (!bind.scope || !/^\d{6,12}$/.test(bind.ticket)) return;
    bind.fetch = "loading"; bind.ack = false; bind.stale = false; render();
    setTimeout(() => { if (bind.fetch !== "loading") return; bind.fetch = bind.ticket === "970009901" ? "found" : "missing"; render(); }, 450); return;
  }
  if (a === "confirmBind" && bind.fetch === "found" && bind.ack) { bind.bound = {scope: bind.scope, task: bind.task, ticket: bind.ticket}; closeSheet(); notice(t("历史关联已保存。","Historical link saved.")); }
});
document.addEventListener("keydown", e => {
  if (!$("layer").firstChild) return;
  if (e.key === "Escape") { closeSheet(); return; }
  if (e.key === "Tab") {
    const items = [...$("layer").querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]')].filter(x => x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !$("layer").contains(document.activeElement))) { last.focus(); e.preventDefault(); }
    else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
  }
});
window.addEventListener("resize", positionSheet);
function restoreDraft() { try { const draft = JSON.parse(sessionStorage.getItem(draftKey())); if (draft) { for (const k of Object.keys(brief)) if (typeof draft.brief[k] === "string" && (creating || !["aigc_language","service_type"].includes(k))) brief[k] = draft.brief[k]; subjectEdited = draft.subjectEdited === true; } } catch { /* storage or selection unavailable: keep the in-memory state */ } }
restoreDraft();
render();
