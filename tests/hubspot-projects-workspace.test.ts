// Round 7B. Real PM workspace and dialogs, in-memory history and API.
import { after, before, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import type { ReactNode } from "react";

register("./support/tsx-load.mjs", import.meta.url);
type Row = Record<string, unknown>;
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM('<!doctype html><html><body><div id="root" class="app-shell"></div></body></html>', { url: "https://aigc.example.test/?view=projects", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "Node", "Element", "Event", "CustomEvent",
  "MouseEvent", "KeyboardEvent", "FocusEvent", "FormData", "File", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage"])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? window : (window as unknown as Row)[key] });
Object.assign(window.HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
  close(this: HTMLDialogElement) { this.removeAttribute("open"); },
});
(globalThis as Row).IS_REACT_ACT_ENVIRONMENT = true;

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");

let P: typeof import("../app/HubSpotPanels.tsx");

let Workspace: typeof import("../app/ProjectManagementWorkspace.tsx").default;

let root: import("react-dom/client").Root;
const realFetch = globalThis.fetch;
type Call = { url: string; query: string; method: string; body: Row | null };

let calls: Call[] = [];

before(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");

  P = await import("../app/HubSpotPanels.tsx");

  Workspace = (await import("../app/ProjectManagementWorkspace.tsx")).default;

  root = ReactDOM.createRoot(document.getElementById("root")!);
});
after(async () => { await React.act(async () => root.unmount()); globalThis.fetch = realFetch; window.close(); });
const flush = async (rounds = 4) => { for (let i = 0; i < rounds; i += 1) await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

async function render(node: ReactNode) { await React.act(async () => root.render(null)); await React.act(async () => root.render(node)); await flush(); }
const text = (scope: ParentNode = document.body) => scope.textContent ?? "";
const button = (label: string | RegExp, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find(item => typeof label === "string" ? item.textContent?.trim() === label : label.test(item.textContent ?? ""));
async function click(label: string | RegExp, scope: ParentNode = document) { const target = button(label, scope); assert.ok(target, `missing button ${label}`); await React.act(async () => target.click()); await flush(); }
async function setValue(element: Element | null, value: string) {
  assert.ok(element, "missing field");
  const proto = element instanceof window.HTMLSelectElement ? window.HTMLSelectElement.prototype : element instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event(element instanceof window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  await flush();
}
async function key(element: Element, name: string) { await React.act(async () => { element.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); }); await flush(); }
async function toggle(element: Element | null | undefined) { assert.ok(element, "missing checkbox"); await React.act(async () => (element as HTMLInputElement).click()); await flush(); }

const api = "/api/integrations/hubspot/project-links";
const candidate = (extra: Row = {}) => ({
  id: "link-1", externalProjectId: "501000001", name: "Spring Campaign", stage: "Execution", serviceType: "Video Localisation", dueDate: null, ownerEmail: "owner@example.test",
  companyId: "9001", companyName: "Acme Ltd", clientId: "c1", clientName: "Acme", binding: "shared", aigcCreated: false, bindingCount: 2, ownBindingCount: 1, ticketCount: 3,
  syncState: "synced", flags: [], revision: 7, remoteModifiedMs: null, needsCompanyConfirmation: false, blocked: null, ...extra,
});
type Summary = import("../lib/hubspot-contract.ts").HubSpotPlatformSummary;
const summary = (extra: Row = {}) => ({ mode: "controlled_bidirectional", completedWriteback: false, createEnabled: true, links: [], actions: ["bind"], projectLinks: [], sharedBinding: true, ...extra }) as unknown as Summary;

const pm = "pm@example.test";
const mine = (id:string,name:string,extra:Row={}) => ({id,name,client_id:"c1",project_owner_email:pm,status:"制作中",...extra});
const binding = (projectId:string,name:string,extra:Row={})=>({projectId,name,autoTicket:true,languageCount:2,deliveredCount:1,ticketCandidates:2,status:"制作中",unbindBlocked:null,...extra});
const linkedProjects=[mine("p1","One"),mine("p2","Two"),mine("p5","Private",{project_owner_email:"other"})];
const detail = () => {
  const visibleBindings=linkedProjects.filter(project=>project.project_owner_email===pm)
    .map(project=>binding(project.id,project.name,project.id==="p2"?{unbindBlocked:"HAS_TICKETS",remoteTicketsRemain:true,terminatedOpenTickets:1}:{}));
  return {
    project:candidate({bindingCount:linkedProjects.length,ownBindingCount:visibleBindings.length}), portalId:"1234", syncedThroughMs:1777000000000,
    bindingModel:"shared", bindingCount:linkedProjects.length, hiddenBindingCount:linkedProjects.length-visibleBindings.length,visibleBindings,
    tickets:[{ticketId:"11",projectId:"p2",languageProjectId:"l2",syncState:"synced"}],
    ticketSummary:{total:3,linked:1,added:1,baseline:1,elsewhere:0,released:0,unsettled:false,baselineTicketIds:["12"],addedTicketIds:["13"]},
    actions:["bind"],bindBlocked:null,
  };
};
const detailReads=()=>calls.filter(c=>c.url===api+"/link-1").length;
const unlinked=()=>candidate({binding:"unlinked",clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:0,ticketIds:[],baselineDigest:"a".repeat(64)});
const listLink={...candidate({name:"Aurora package B"}),bindingModel:"shared",boundProjects:[{projectId:"p1",autoTicket:true}],ticketIds:[],pendingTicketIds:[],outbound:null};
let current = detail(), mode = "", operationId = "", state = "", notices:string[] = [];
let releaseResponse:()=>void;
const writes = (end:string)=>calls.filter(c=>c.method!=="GET" && c.url.endsWith(end));
const reply = (data:unknown,status=200)=>new Response(JSON.stringify(data),{status});
beforeEach(async()=>{
  await React.act(async()=>root.render(null));
  calls=[];current=detail();mode="";operationId="";state="";notices=[];
  globalThis.fetch=async(input,init)=>{
    const {pathname:url,search:query,searchParams:q}=new URL(String(input),window.location.href);
    const method=init?.method??"GET",body=init?.body?JSON.parse(String(init.body)):null;
    calls.push({url,query,method,body});
    if(mode==="brokenWrite" && /\/(dismiss|restore|confirm)$/.test(url))return reply({});
    if(url.endsWith("/confirm"))return reply({linkId:"ticket-link",linkRevision:2,syncState:"synced",receiptId:"receipt"});
    if(url.endsWith("/dismiss"))return reply({linkId:"link-1",revision:8,syncState:"history_only"});
    if((mode==="slowList"&&url===api)||(mode==="slowRelease"&&url.endsWith("/release"))||(mode==="slowDetail"&&url===api+"/link-1"))
      await new Promise<void>(resolve=>{releaseResponse=resolve;});
    if(url===api) return mode==="offline"?reply({},503):reply({view:mode==="wrongList"?"linked":q.get("view"),page:Number(q.get("page")),pageSize:50,counts:{linked:51,unlinked:3,dismissed:2},
      hasMore:q.get("page")==="1",rows:mode==="empty"?[]:[{...current.project,closedTicketCount:mode==="cleanUnlinked"?0:1,knownTicketCount:mode==="cleanUnlinked"?1:2,nonAigcCount:mode==="cleanUnlinked"?0:2}],bindingEnabled:true,syncedThroughMs:1777000000000});
    if(url===api+"/ingest"){
      if(mode==="ingestFailed")return reply({},503);
      if(mode==="slowIngest")await new Promise<void>(resolve=>{releaseResponse=resolve;});
      return reply({linkId:"link-1",created:true,project:current.project});
    }
    if(url.endsWith("/restore") && mode==="closed")return reply({linkId:"link-1",revision:8,listed:false});
    if(url===api+"/link-1")return reply(mode==="partial"?{...current,ticketSummary:{},visibleBindings:[]}:current);
    if(url.endsWith("/operations") && method==="GET"){
      const projectId=q.get("projectId")!;
      if(mode.startsWith("held") && state!=="voided"){
        const mine=projectId==="p4";
        return reply({projectId,version:91,current:{status:"unlinked"},operation:{state:"open",mine,live:true,expiresMs:10000,endedMs:null,
          ...(mine?{operationId:"my-held-op",target:{linkId:"link-1",externalProjectId:"501000001",name:"Spring"}}:{})}});
      }
      if(mode==="superseded" && writes("/operations").length && projectId==="p4")
        return reply({projectId,version:92,current:{status:"unlinked"},operation:null});
      if(((mode==="newer" && state==="linked") || (mode==="companyNewer" && state==="refused")) && projectId==="p4") return reply({projectId,version:92,current:{status:"unlinked"},operation:null});
      return reply({projectId,version:state?91:projectId==="p3"?5:6,current:state==="linked"?{status:"linked",linkId:"link-1",autoTicket:true}:{status:"unlinked"},
        operation:state?{operationId,state,mine:true,live:state==="open",expiresMs:10000,endedMs:state==="open"?null:92,target:{linkId:"link-1",externalProjectId:"501000001",name:"Spring"}}:null});
    }
    if(url.endsWith("/operations")){
      if(mode==="open404")return reply({code:"HUBSPOT_NOT_FOUND"},404);
      if(mode==="superseded")return reply({code:"HUBSPOT_LINK_SUPERSEDED"},409);
      state="open";operationId=body.operationId;
      if(mode==="lostOpen")throw Error("lost");
      return reply({...body,openedMs:91,expiresMs:10000,state});
    }
    if(url.endsWith("/candidates")){
      if(mode==="login" && state)(await import("../lib/tab-session.ts")).beginTabSignIn();
      return reply({candidates:[mode==="wrong"&&state?candidate({externalProjectId:"99"}):current.project],truncated:false});
    }
    if(url.endsWith("/bindings")){
      if(mode==="unknownReason"){
        state="refused";return reply({code:"HUBSPOT_BIND_REFUSED",rejected:[{projectId:"p3",code:"FUTURE_REASON"},{projectId:"p4",code:"PROJECT_UNAVAILABLE"}]},409);
      }
      if(mode==="company"||mode==="companyNewer"){
        state="refused";return reply({code:"HUBSPOT_BIND_CONFIRM_COMPANY",company:{id:"9002",name:"New Co"}},409);
      }
      if(mode==="mismatch"){
        state="refused";return reply({code:"HUBSPOT_BIND_COMPANY_MISMATCH",rejected:[{projectId:"p3",code:"CUSTOMER_MISMATCH"},{projectId:"p4",code:"OPEN_WRITES"}]},409);
      }
      if(mode==="baselineChange"){
        state="refused";
        return reply({code:"HUBSPOT_BIND_FIRST_LINK_CHANGED",firstLink:{ticketCount:1,ticketIds:["18"],ticketsElsewhere:0,digest:"b".repeat(64)}},409);
      }
      if(mode==="reject"){
        state="refused";return reply({code:"HUBSPOT_BIND_REFUSED",rejected:[{projectId:"p3",code:"PROJECT_PAUSED"},{projectId:"p4",code:"FOREIGN_TICKETS"}]},409);
      }
      state="linked";
      if(mode==="delay" || mode==="lateSetting")await new Promise<void>(resolve=>{releaseResponse=resolve;});
      if(["lost","unknown","newer"].includes(mode))throw Error("lost");
      if(mode==="lateSetting")return reply({linkId:"link-1",bound:body.projectIds.map((projectId:string)=>({projectId,autoTicket:false}))});
      return reply({linkId:"link-1",bound:body.projectIds.map((projectId:string)=>({projectId,autoTicket:true})),revision:8,first:false,baselineTicketIds:[]});
    }
    if(url.endsWith("/settle")){
      const members=writes("/operations").at(-1)?.body?.projectIds;
      const expected=mode.startsWith("held")?"p4":Array.isArray(members)?members[0]:null;
      if(body.projectId!==expected)return reply({code:"HUBSPOT_NOT_FOUND"},404);
      if(mode==="heldDelay")await new Promise<void>(resolve=>{releaseResponse=resolve;});
      if(mode.startsWith("held")){operationId="my-held-op";state="open";}
      if(mode==="repeatLost"){await new Promise<void>(resolve=>{releaseResponse=resolve;});throw Error("lost");}
      if(mode==="unknown")throw Error("lost settlement");
      if(state==="open")state="voided";
      return reply({operationId,operationState:state,projectId:body.projectId,version:91,current:state==="linked"?{status:"linked",autoTicket:true}:{status:"unlinked"}});
    }
    if(method==="PATCH"){
      if(mode==="undoConflict" && body.autoTicket)return reply({code:"HUBSPOT_CONFLICT"},409);
      if(body.autoTicket&&body.confirmedCandidates===2)return reply({code:"HUBSPOT_TICKET_PREVIEW_CHANGED",candidates:4},409);
      current.visibleBindings[0].autoTicket=body.autoTicket;
      return reply({linkId:"link-1",revision:++current.project.revision,projectId:"p1",autoTicket:body.autoTicket,withdrawn:0,candidates:0});
    }
    if(method==="DELETE")return reply({linkId:"link-1",revision:8,unlinked:"p1"});
    if(url.endsWith("/lookup"))return reply({ticket:{id:"13",subject:"Film",stage:"In Progress",modifiedAt:1777000000000},confirmationTicket:"proof",expiresAt:Date.now()+60000});
    return reply({listed:true,linkId:"link-1",revision:8,released:["13"]});
  };
});
function Harness({locale,allowed}:{locale:"zh"|"en";allowed:boolean}){
  const [query,setQuery]=React.useState(window.location.search);
  const hubspot=summary({intakeUnit:"project",ledger:mode==="request"?undefined:true,sharedBinding:["request","linkingOff"].includes(mode)?undefined:true,stagedCounts:allowed?{waiting:3,dismissed:2}:undefined,
    projectLinks:["request","listLine","linkingOff"].includes(mode)?[listLink]:mode==="review"?[{...current.project,companyReview:{fromCompanyId:"1",toCompanyId:"2",sameCustomer:true,actions:["accept_new_company"]}}]:
      mode==="changes"?[{...current.project,reviewChanges:[{field:"hs_name",before:"Spring",after:"Summer"}]}]:[],
    links:mode==="noSnapshot"?[]:[{projectId:"p2",languageProjectId:"l2",ticketId:"11",startDate:"2026-05-05",stage:"In Progress",bindingMode:mode==="manual"?"manual_bind":"aigc_origin"}]});
  const platform={account:{email:pm,name:"PM",access:"project"},permissions:{"projects.manage":true},hubspot,clients:[{id:"c1",name:"Acme"}],
    projects:[...linkedProjects.map(project=>({...project})),mine("p3","Three"),mine("p4","Four"),mine("p6","Closed",{status:"已归档"}),mine("p7","Foreign",{client_id:"c2"}),
      ...Array.from({length:mode==="many"?19:0},(_,i)=>mine("m"+i,"Extra "+i))],
    languages:[{id:"l2",project_id:"p2",status:"已终止",production_start_date:"2026-05-04",language:"English"},{id:"l1",project_id:"p1",status:"制作中",language:mode==="translated"?"泰语":"Thai",language_code:"th-TH"}],
    videos:[],team:[],checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],fileVersions:[],folders:[],audit:[],workflowStatuses:[]};
  if(mode==="translated")Object.assign(platform.projects[0],{name:"春季推广",name_en:"Spring promotion"});
  function go(params:Record<string,string>){window.history.pushState({},"","/?"+new URLSearchParams({view:"projects",...params}));setQuery(window.location.search);}
  return React.createElement(Workspace,{platform,locale,refreshPlatform:async()=>platform,onOpen:()=>{},onBack:()=>{},mutate:async()=>null,renderFile:()=>null,toast:(s:string)=>notices.push(s),
    listSection:new URLSearchParams(query).get("section")==="hubspot"?"hubspot":"projects",onListSection:section=>go({section}),hubspotQuery:query,onHubSpotLocation:go,
    intakeQueue:{count:0,render:()=>null}});
}
async function show(params="&hsId=link-1",locale:"zh"|"en"="zh",allowed=true){
  window.history.replaceState({},"","/?view=projects&section=hubspot"+params);
  await render(React.createElement(Harness,{locale,allowed}));
}
const dialog=()=>document.querySelector<HTMLElement>('dialog[open],[role=dialog]')!;
it("keeps the toolbar and list during navigation and returns focus to the originating row",async()=>{
  await show("");
  const tab=button(/^未关联/)!;
  tab.focus();mode="slowList";await click(/^未关联/);
  assert.ok(tab.isConnected && document.activeElement===tab);
  assert.ok(button("Spring Campaign"));assert.ok(document.querySelector(".hs-ledger [role=status]"));
  assert.ok(button("Spring Campaign")!.closest("[inert]"));
  mode="";await React.act(async()=>releaseResponse());await flush();
  assert.ok(document.activeElement===tab);
  const search=document.querySelector<HTMLInputElement>("input[type=search]")!;
  search.focus();await setValue(search,"Acme");await click("搜索");assert.ok(document.activeElement===search);
  const deseret=document.querySelector<HTMLInputElement>("input[role=switch]")!;
  deseret.focus();await toggle(deseret);assert.ok(document.activeElement===deseret);
  button("下一页")!.focus();await click("下一页");assert.ok(document.activeElement===button("上一页"));
  mode="slowDetail";await click("查看");assert.ok(tab.isConnected);
  mode="";await React.act(async()=>releaseResponse());await flush();
  assert.ok(document.activeElement===document.querySelector(".hs-ledger h2"));
  await click("返回列表");assert.ok(document.activeElement===button("Spring Campaign"));
});
it("keeps the selected tab available on read failure and ignores an older response",async()=>{
  await show("");
  mode="slowList";await click(/^未关联/);
  const tab=button(/^已忽略/)!;
  tab.focus();mode="offline";await click(/^已忽略/);
  assert.ok(document.querySelector("[role=alert]"));assert.ok(!button("Spring Campaign"));
  assert.ok(document.activeElement===tab);
  mode="";await click("重新读取");await React.act(async()=>releaseResponse());await flush();
  assert.ok(button("恢复"));assert.ok(!button("忽略"));
});
it("returns to the current view tab if the original row has disappeared",async()=>{
  await show("");await click("Spring Campaign");mode="empty";await click("返回列表");
  assert.ok(document.activeElement===button(/^已关联/));
});
it("keeps the ledger line readable and navigable while new linking is off",async()=>{
  mode="linkingOff";await show("");await click("项目列表");
  await click("HubSpot：Aurora package B");assert.match(window.location.search,/hsId=link-1/);
  assert.equal(text(document.querySelector(".hs-ledger h2")!),"Spring Campaign");
});
it("groups row actions with responsive spacing and clips the project label inside its focus ring",async()=>{
  await show("&hsView=unlinked");
  assert.ok(button("查看")!.closest(".hs-ledger-actions")?.contains(button("忽略")!));
  await click("查看");
  assert.ok(button("无需关联")!.closest(".hs-ledger-actions")?.contains(button("关联到语言版本")!));
  const css=readFileSync(new URL("../app/hubspot-integration.css",import.meta.url),"utf8");
  assert.match(css,/\.hs-ledger-actions\s*\{[^}]*display:\s*flex;[^}]*gap:\s*8px/);
  assert.match(css,/@media \(max-width: 640px\)[^{]*\{[^@]*\.hs-ledger-actions\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css,/\.pm-hubspot-line[^{]*button\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis/);
  assert.match(css,/\.pm-hubspot-line[^{]*button:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
  assert.match(css,/\.pm-hubspot-line:has\(> button\)\s*\{[^}]*overflow:\s*visible/);
});
it("focuses and submits single fields, showing retry only after a failed request",async()=>{
  await show("&hsView=unlinked");await click("添加 HubSpot 项目");
  const input=dialog().querySelector("input")!;
  assert.ok(document.activeElement===input);assert.ok(input.form);
  await React.act(async()=>input.form!.requestSubmit());assert.ok(button("读取"));assert.ok(!button("重试"));
  mode="ingestFailed";await setValue(input,"501000001");await React.act(async()=>input.form!.requestSubmit());await flush();
  assert.ok(button("重试"));await click("取消");await click("忽略");
  const reason=dialog().querySelector("textarea")!;
  assert.ok(document.activeElement===reason);assert.ok(reason.form);
  await key(reason,"Enter");assert.ok(button("确认忽略"));assert.ok(!button("重试"));
  await setValue(reason,"duplicate");await key(reason,"Enter");
  assert.deepEqual(writes("/dismiss")[0]?.body,{revision:7,reason:"duplicate"});
});
it("requires explicit confirmation before irreversible release and blocks cancellation during the write",async()=>{
  await show();await click("无需关联");assert.equal(writes("/release").length,0);
  assert.match(text(dialog()),/#13.*AIGC.*不能撤回/);await click("取消");assert.equal(writes("/release").length,0);
  mode="slowRelease";await click("无需关联");await click("确认无需关联",dialog());
  assert.ok(button("取消",dialog())?.disabled);await key(dialog(),"Escape");assert.ok(dialog());
  await React.act(async()=>{dialog().dispatchEvent(new window.Event("cancel",{cancelable:true}));});
  assert.ok(dialog());await React.act(async()=>releaseResponse());await flush();
  assert.ok(!dialog());assert.equal(writes("/release").length,1);
});
it("warns before disabling automatic tickets when the switch cannot be turned back on",async()=>{
  mode="linkingOff";await show();await toggle(document.querySelector("[role=switch]"));
  assert.equal(writes("/p1").length,0);assert.match(text(dialog()),/关联开关恢复前不能重新开启/);
  await key(dialog(),"Escape");assert.ok(!dialog());await toggle(document.querySelector("[role=switch]"));
  await click("确认关闭自动创建工单");assert.deepEqual(writes("/p1")[0]?.body,{revision:7,autoTicket:false});
  assert.ok(!button("撤销"));
});
it("uses warning styling and names both sides before unlinking",async()=>{
  await show();assert.ok(button("解除关联")!.classList.contains("danger-text"));
  await click("解除关联");assert.match(text(dialog()),/One.*Spring Campaign/);
});
it("gates the third section and removes the old queue only for ledger intake",async()=>{
  await show("","zh",false);assert.ok(!button("HubSpot 项目"));assert.equal(calls.length,0);
  assert.ok(P.hubspotQueueView(summary({sharedBinding:undefined,intakeUnit:"project"})));
  assert.equal(P.hubspotQueueView(summary({ledger:true,intakeUnit:"project",sharedBinding:undefined})),null);
});
it("lists counts, search, paging, Deseret and detail in the address",async()=>{
  await show("");assert.ok(button("HubSpot 项目"));assert.match(text(),/已关联\s*51.*未关联\s*3.*已忽略\s*2/);
  assert.match(text(),/非 AIGC 创建 2 张/);assert.match(text(),/部分工单状态未获取/);
  await setValue(document.querySelector('input[type=search]'),"Acme");await click("搜索");await click("下一页");
  assert.match(window.location.search,/hsPage=2/);assert.match(window.location.search,/hsQ=Acme/);
  await toggle(document.querySelector('input[role=switch]'));assert.match(window.location.search,/deseret=1/);
  await click("Spring Campaign");assert.match(window.location.search,/hsId=link-1/);assert.match(window.location.search,/hsQ=Acme/);
  await click("返回列表");assert.match(calls.at(-1)!.query,/q=Acme/);
});
it("states what the ticket totals cover",async()=>{
  await show("");assert.match(text(),/AIGC 工单管道/);
  await click("Spring Campaign");assert.match(text(),/AIGC 工单管道/);
});
it("company review distinguishes my tickets from other managers' counts",()=>{
  const message=P.hubspotIntakeErrorText("zh",{status:409,code:"HUBSPOT_TICKETS_ON_OLD_COMPANY",
    message:"Move these HubSpot Tickets to the new company first: 9021, 9022. 3 Tickets of projects managed by other project managers must be moved to the new company first."});
  assert.match(message,/9021, 9022/);assert.match(message,/其他项目经理.*3 张/);
});
it("reads again after failure and adds by ID with validation and focus restoration",async()=>{
  mode="offline";await show("");assert.ok(document.querySelector('[role=alert]'));mode="";await click("重新读取");
  const trigger=button("添加 HubSpot 项目")!;trigger.focus();await click("添加 HubSpot 项目");assert.ok(dialog().contains(document.activeElement));
  await key(document.activeElement!,"Escape");assert.ok(document.activeElement===trigger);
  await click("添加 HubSpot 项目");await click("读取");assert.ok(dialog().querySelector('[role=alert]'));await setValue(dialog().querySelector("input"),"501000001");await click("读取");
  assert.deepEqual(writes("/ingest")[0].body,{externalProjectId:"501000001"});assert.match(window.location.search,/hsId=link-1/);
});
it("ignores with a reason and restores from the other view",async()=>{
  await show("");await click(/^未关联/);assert.match(window.location.search,/hsView=unlinked/);
  await click("忽略");await setValue(dialog().querySelector("textarea"),"duplicate");await click("确认忽略");
  assert.deepEqual(writes("/dismiss")[0].body,{revision:7,reason:"duplicate"});
  await click(/^已忽略/);await click("恢复");assert.deepEqual(writes("/restore")[0].body,{revision:7});
});
it("counts other managers, confirms unbinding and explains blockers",async()=>{
  await show("");await click("项目列表");assert.match(text(document.querySelector(".pm-project-list")!),/Private/);
  await show();assert.match(text(),/另有 1 个项目由其他项目经理负责/);assert.doesNotMatch(text(),/Private|结项/);
  assert.equal(document.querySelectorAll(".hs-ledger table:first-of-type tbody tr [role=switch]").length,2);
  assert.match(text(),/已有工单，无法解除关联/);await click("解除关联");assert.equal(writes("/p1").length,0);await click("确认解除关联");
  assert.equal(writes("/p1")[0].method,"DELETE");
});
it("turns off immediately, undo asks for a count, stale count requires another confirmation",async()=>{
  await show();await toggle(document.querySelector('[role=switch]'));assert.deepEqual(writes("/p1")[0].body,{revision:7,autoTicket:false});
  await click("撤销");assert.match(text(dialog()),/将为 2 个语言版本创建工单/);await click("确认开启");assert.match(text(dialog()),/将为 4 个语言版本创建工单/);
  await click("确认开启");assert.deepEqual(writes("/p1").map(c=>c.body?.confirmedCandidates),[undefined,2,4]);
  assert.deepEqual(writes("/p1").map(c=>c.body?.revision),[7,8,8]);
});
it("does not call a manually linked ticket AIGC-created",async()=>{
  mode="manual";await show();
  const row=[...document.querySelectorAll(".hs-ledger tr")].find(tr=>text(tr).includes("#11"))!;
  assert.match(text(row),/手动关联/);
  assert.doesNotMatch(text(row),/AIGC 创建/);
});
it("does not tell a PM to handle a terminated ticket when its stage is unknown",async()=>{
  mode="noSnapshot";await show();
  assert.doesNotMatch(text(),/对应任务已终止，工单待处理/);
  assert.match(text(),/已终止任务有 1 张工单尚未确认关闭/);
});
it("does not present a hidden project ticket total as a confirmed zero",async()=>{
  current.project=candidate({flags:["ownership_changed"],ticketCount:0});current.ticketSummary.total=0;
  await show();assert.doesNotMatch(text(),/工单 · 0/);
});
for(const action of ["dismiss","restore","confirm"])it("does not report success for a broken "+action+" response",async()=>{
  mode="brokenWrite";
  if(action==="confirm"){
    await show();await click("关联到语言版本");await toggle(dialog().querySelector('input[type=radio]'));
    await click("查询核对");await toggle(dialog().querySelector('input[type=checkbox]'));await click("确认关联");
  }else if(action==="dismiss"){
    await show("&hsView=unlinked");await click("忽略");await setValue(dialog().querySelector("textarea"),"duplicate");await click("确认忽略");
  }else{
    await show("&hsView=dismissed");await click("恢复");
  }
  assert.equal(writes("/"+action).length,1);
  assert.doesNotMatch(text(),/已关联语言版本。|已忽略，可在|已恢复到未关联列表/);
  assert.match(text(),/尚未确认结果|结果未确认/);
});
it("explains a global creation pause before saving the per-project switch",async()=>{
  current.project=candidate({sharedTicketsPaused:true});current.visibleBindings[0].autoTicket=false;
  await show();await toggle(document.querySelector('[role=switch]'));
  assert.match(text(dialog()),/暂停/);
  assert.doesNotMatch(text(dialog()),/将为 2 个语言版本创建工单/);
});
it("separates tickets, compares dates, preselects a manual link and releases just one ID",async()=>{
  await show();assert.equal(document.querySelectorAll(".hs-ledger details").length,3);
  for(const phrase of ["本期不处理","对应任务已终止，工单待处理","开始日期不一致","2026-05-04","2026-05-05","删除"])assert.ok(text().includes(phrase),phrase);
  await click("关联到语言版本");assert.equal(dialog().querySelector<HTMLInputElement>('input[inputmode=numeric]')?.value,"13");
  await toggle(dialog().querySelector('input[type=radio]'));await click("查询核对");assert.equal(writes("/lookup")[0].body?.languageProjectId,"l1");
  await click("取消");await click("无需关联");await click("确认无需关联",dialog());assert.deepEqual(writes("/release")[0].body,{revision:7,ticketIds:["13"]});
});
it("renders an English page without raw status or service codes and withholds unsettled actions",async()=>{
  current.ticketSummary.unsettled=true;current.project.serviceType="video_generation";await show("&hsId=link-1","en");
  assert.match(text(),/Link AIGC projects/);assert.doesNotMatch(text(),/[\u4e00-\u9fff]|video_generation|HAS_TICKETS|No link needed/);
  assert.match(text(),/being created/);
});
async function selectPair(){
  await show();await click("关联 AIGC 项目");assert.doesNotMatch(text(dialog()),/Private|Closed|Foreign/);
  for(const box of dialog().querySelectorAll("input[type=checkbox]"))await toggle(box);
  assert.match(text(dialog()),/已选 2 个/);await click(current.project.binding==="unlinked"?"下一步":"确认关联",dialog());
}
it("opens one versioned group, reads again, then binds both with server defaults",async()=>{
  await selectPair();
  const open=writes("/operations")[0];assert.deepEqual(open.body?.versions,{p3:5,p4:6});
  const write=writes("/bindings")[0];assert.deepEqual(write.body?.projectIds,["p3","p4"]);assert.equal(write.body?.operationId,open.body?.operationId);
  assert.equal(detailReads(),2);
  assert.ok(!Object.hasOwn(write.body!,"autoTicket"));assert.ok(calls.slice(calls.indexOf(open),calls.indexOf(write)).some(c=>c.url.endsWith("/candidates")));
});
it("requires first-link confirmation with the digest and ticket IDs",async()=>{
  current.project=candidate({binding:"unlinked",clientId:null,bindingCount:0,matchedClientId:"c1",ticketCount:1,ticketIds:["17"],baselineDigest:"a".repeat(64)});
  await selectPair();assert.equal(writes("/operations").length,0);
  const first=document.querySelector("dialog.hs-pl-confirm")!;assert.match(text(first),/#17/);await click("确认关联",first);
  assert.deepEqual(writes("/bindings")[0].body?.firstLink,{baselineCount:1,digest:"a".repeat(64)});
});
it("settles a refusal once and lists both reasons",async()=>{
  mode="reject";await selectPair();assert.equal(writes("/settle").length,1);
  assert.equal(dialog().querySelectorAll("input[type=checkbox]:disabled").length,2);
  assert.match(text(dialog()),/Three.*已暂停/);assert.match(text(dialog()),/Four.*另一个 HubSpot/);
});
for(const scenario of ["lost","lostOpen","wrong"])it("settles the group on "+scenario,async()=>{
  mode=scenario;await selectPair();assert.equal(writes("/settle").length,1);
  assert.equal(writes("/bindings").length,scenario==="lost"?1:0);
  if(scenario==="lostOpen")assert.deepEqual(writes("/operations").map(c=>c.body?.operationId),[operationId,operationId]);
  assert.equal(writes("/settle")[0].body?.projectId,"p3");
  if(scenario==="lost")assert.match(text(),/已关联 2 个项目。/);
});
it("does not send a group link or a settlement under a different login",async()=>{
  mode="login";await selectPair();
  assert.equal(writes("/operations").length,1);assert.equal(writes("/bindings").length+writes("/settle").length,0);
  assert.equal(notices.length,0);
  assert.match(text(),/登录已变化，请重新打开此页/);
});
it("checks the other members before inferring the whole group's current state from a settlement",async()=>{
  mode="newer";await selectPair();assert.equal(writes("/settle").length,1);
  assert.doesNotMatch(text(),/已关联 2 个项目/);
  assert.ok(detailReads()>1);assert.match(text(dialog()),/Four.*关联情况刚有变化/);
});
it("rechecks the same unknown operation and does not issue a second binding",async()=>{
  mode="unknown";await selectPair();assert.match(text(dialog()),/结果未确认/);
  assert.equal(dialog().querySelectorAll("input[type=checkbox]:disabled").length,2);
  mode="";await click("重新核对");assert.equal(writes("/bindings").length,1);assert.equal(writes("/settle").length,2);
  assert.match(text(),/已关联 2 个项目/);assert.equal(notices.length,0);
});
it("closing on an unknown result gives one local-only notice",async()=>{
  mode="unknown";await selectPair();await click("取消",dialog());
  assert.equal(notices.length,1);assert.match(notices[0],/Three.*Four/);assert.doesNotMatch(notices[0],/Spring Campaign/);
});
for(const scenario of ["delay","lateSetting"])it("verifies every late automatic ticket setting before a notice "+scenario,async()=>{
  mode=scenario;await selectPair();assert.ok(button("取消",dialog())?.disabled);await click("关闭窗口（已发请求不会取消）",dialog());
  assert.equal(detailReads(),2);
  current.visibleBindings.push(binding("p3","Three"));
  await React.act(async()=>releaseResponse());await flush();
  assert.equal(notices.length,scenario==="delay"?1:0);
  assert.ok(detailReads()>2);assert.match(text(),/Three/);
});
it("hides ticket actions for a manager with no member of their own",async()=>{
  current.visibleBindings=[];await show();
  assert.ok(!button("无需关联"));assert.ok(!button("关联到语言版本"));
});
it("shows the zero-count path without opening a confirmation dialog",async()=>{
  current.visibleBindings[0].autoTicket=false;current.visibleBindings[0].ticketCandidates=0;
  await show();await toggle(document.querySelector('[role=switch]'));
  assert.equal(writes("/p1")[0].body?.confirmedCandidates,0);assert.ok(!dialog());
});
it("a live baseline change asks again with the returned tickets and a new operation",async()=>{
  current.project=candidate({binding:"unlinked",clientId:null,matchedClientId:"c1",ticketCount:1,ticketIds:["17"],baselineDigest:"a".repeat(64)});
  mode="baselineChange";await selectPair();await click("确认关联",document.querySelector("dialog.hs-pl-confirm")!);
  const next=document.querySelector("dialog.hs-pl-confirm");assert.ok(next);assert.match(text(next),/#18/);
  assert.equal(writes("/settle").length,1);mode="";await click("确认关联",next);
  assert.equal(writes("/operations").length,2);
  assert.notEqual(writes("/operations")[0].body?.operationId,writes("/operations")[1].body?.operationId);
  assert.deepEqual(writes("/bindings")[1].body?.firstLink,{baselineCount:1,digest:"b".repeat(64)});
});
it("a pending review uses the ledger wording and lets the PM inspect the problem",async()=>{
  current.project=candidate({syncState:"pending_review",flags:["ownership_changed"]});
  await show("");assert.match(text(),/待复核/);await click("Spring Campaign");
  assert.match(text(),/主公司已变更，待复核/);await click("查看");assert.ok(button("重新读取"));
});
it("the PM project summary links to the HubSpot page when permitted",async()=>{
  const link={...candidate(),bindingModel:"shared",boundProjects:[{projectId:"p1",autoTicket:true}],ticketIds:[],pendingTicketIds:[],outbound:null};
  await render(React.createElement(P.HubSpotProjectLinks,{summary:summary({ledger:true,projectLinks:[link],stagedCounts:{waiting:0,dismissed:0}}),
    project:mine("p1","One"),languages:[],locale:"zh",refresh:()=>{},accountEmail:pm}));
  const anchor=document.querySelector<HTMLAnchorElement>("a[href*='hsId=link-1']");
  assert.ok(anchor);assert.match(anchor.href,/section=hubspot/);
});
it("rejects an incomplete detail and can reread it",async()=>{
  mode="partial";await show();assert.ok(document.querySelector("[role=alert]"));mode="";await click("重新读取");
  assert.ok(button("关联 AIGC 项目"));
});
it("a PM without stagedCounts never receives detail even with a forged URL",async()=>{
  await show("&hsId=link-1","en",false);assert.ok(!button("HubSpot projects"));assert.equal(calls.length,0);
});
it("the manual ticket lookup and confirmation keep the ticket and selected language",async()=>{
  await show();await click("关联到语言版本");await toggle(dialog().querySelector('input[type=radio]'));
  await click("查询核对");await toggle(dialog().querySelector('input[type=checkbox]'));await click("确认关联");
  assert.deepEqual(writes("/confirm")[0].body,{ticketId:"13",projectId:"p1",languageProjectId:"l1",confirmationTicket:"proof"});
});
it("opens existing company review and submits the reviewed revision",async()=>{
  mode="review";current.project=candidate({syncState:"pending_review",flags:["ownership_changed"]});await show();
  await click("查看");await click("已核对，继续同步");
  assert.deepEqual(writes("/review")[0].body,{revision:7,action:"accept_new_company"});
});
it("the intake strip cannot offer the retired queue when ledger mode has linking disabled",async()=>{
  await render(React.createElement(P.HubSpotIntakePanel,{summary:summary({ledger:true,sharedBinding:undefined,intakeUnit:"project"}),locale:"zh",refresh:()=>{},queue:{waiting:8,onOpen:()=>{}}}));
  assert.doesNotMatch(text(),/待补齐|去处理/);
});
it("an empty search page offers to clear the query and keeps list state on a direct visit",async()=>{
  mode="empty";await show("&hsView=dismissed&hsPage=2&hsQ=Missing&deseret=1");
  assert.match(calls[0].query,/view=dismissed&q=Missing&page=2&deseret=1/);
  assert.match(text(),/Project ID/);await click("清空搜索");assert.match(calls.at(-1)!.query,/view=dismissed&q=&page=1&deseret=1/);
});
it("uses translated project and language names through English lookup and confirmation",async()=>{
  mode="translated";current.visibleBindings[0].name="春季推广";current.project.serviceType="new_service_code";
  await show("&hsId=link-1","en");
  await click("Link to a language version");await toggle(dialog().querySelector('input[type=radio]'));await click("Look up");
  assert.doesNotMatch(text(),/[\u4e00-\u9fff]|new_service_code|th-TH/);
  assert.match(text(dialog()),/Spring promotion.*Thai/);
});
it("displays review changes once and confirms the current revision",async()=>{
  mode="changes";current.project=candidate({syncState:"pending_review",flags:["remote_changed_after_acceptance"]});
  await show();await click("查看");assert.equal(document.querySelectorAll(".hs-review-changes").length,1);
  await click("已核对，保留本地内容并继续同步");assert.deepEqual(writes("/acknowledge")[0].body,{revision:7});
});
it("explains why a restored closed project is absent from Unlinked",async()=>{
  mode="closed";await show("&hsView=dismissed");await click("恢复");assert.match(text(),/已恢复.*重新打开/);
});
it("a closed ID dialog cannot navigate away when a late read completes",async()=>{
  mode="slowIngest";await show("");await click("添加 HubSpot 项目");
  await setValue(dialog().querySelector("input"),"501000001");await click("读取");await click("取消",dialog());
  await click(/^已忽略/);await React.act(async()=>releaseResponse());await flush();
  assert.match(window.location.search,/hsView=dismissed/);assert.doesNotMatch(window.location.search,/hsId/);
});
it("a still-mounted detail cannot start a lookup after sign-in changes",async()=>{
  await show();(await import("../lib/tab-session.ts")).beginTabSignIn();
  await click("关联 AIGC 项目");assert.equal(calls.filter(c=>c.url.endsWith("/candidates")).length,0);
  assert.match(text(),/登录已变化，请重新打开此页/);
});
it("allows review outside the capped workspace summary using only the detail revision",async()=>{
  current.project=candidate({binding:"unlinked",syncState:"pending_review",flags:["legacy_ticket_intake"]});
  Object.assign(current,{reviewChanges:[],actions:[]});await show();await click("查看");
  await click("确认，仅保留为历史记录");assert.deepEqual(writes("/acknowledge")[0].body,{revision:7});
});
it("closing during a second lost settlement emits a single unknown notice",async()=>{
  mode="unknown";await selectPair();mode="repeatLost";await click("重新核对");await click("关闭窗口（已发请求不会取消）",dialog());
  await React.act(async()=>releaseResponse());await flush();assert.equal(notices.length,1);assert.doesNotMatch(notices[0],/Spring Campaign/);
});
it("rejects incomplete project metadata and mismatched list pages before rendering actions",async()=>{
  Object.assign(current.project,{flags:undefined});await show();
  assert.ok(document.querySelector("[role=alert]"));assert.ok(!button("关联 AIGC 项目"));
  mode="wrongList";current=detail();await show("&hsView=unlinked");
  assert.ok(document.querySelector("[role=alert]"));assert.ok(!button("忽略"));
});
it("does not remount a failed group selection under a new sign-in",async()=>{
  mode="reject";await selectPair();
  const before=calls.length;(await import("../lib/tab-session.ts")).beginTabSignIn();
  await click("重新读取",dialog());assert.equal(calls.length,before);
  assert.match(text(),/登录已变化，请重新打开此页/);
});
it("distinguishes an incomplete association snapshot from a review and suppresses unsafe releases",async()=>{
  current.project=candidate({flags:["remote_ticket_overflow"]});Object.assign(current,{actions:[],bindBlocked:"HUBSPOT_PROJECT_ON_HOLD"});
  await show("");assert.match(text(),/部分工单状态未获取/);await click("Spring Campaign");
  assert.match(text(),/工单清单不完整/);assert.ok(!button("无需关联"));assert.ok(!button("关联到语言版本"));
  current.project=candidate({syncState:"pending_review",flags:["external_stage_changed"]});await show();
  assert.ok(!button("无需关联"));
});
it("keeps the exact HubSpot project line clickable in ledger mode",async()=>{
  mode="listLine";await show("");
  await click("项目列表");
  const line=document.querySelector<HTMLElement>(".pm-hubspot-line[title]")!;
  assert.equal(text(line),"HubSpot：Aurora package B");assert.equal(line.title,text(line));
  await click("HubSpot：Aurora package B",line);assert.match(window.location.search,/hsId=link-1/);
});
it("request intake with counts cannot open the ledger even from its URL",async()=>{
  mode="request";await show();assert.ok(!button("HubSpot 项目"));assert.equal(calls.length,0);
  assert.ok(!document.querySelector(".pm-hubspot-line button"));
  assert.ok(P.hubspotQueueView(summary({intakeUnit:"project",stagedCounts:{waiting:3,dismissed:2}})));
});
it("request intake with counts has no ledger link in the PM project summary",async()=>{
  await render(React.createElement(P.HubSpotProjectLinks,{summary:summary({projectLinks:[listLink],stagedCounts:{waiting:3,dismissed:2}}),
    project:mine("p1","One"),languages:[],locale:"zh",refresh:()=>{},accountEmail:pm}));
  assert.ok(!document.querySelector("a[href*='section=hubspot']"));
});
it("updates the detail on refusal and reloads the new target before retry",async()=>{
  mode="reject";await selectPair();assert.equal(detailReads(),2);
  current.project=unlinked();current.visibleBindings=[];
  await click("重新读取",dialog());assert.equal(detailReads(),3);
  assert.match(text(dialog()),/One/);assert.equal(dialog().querySelectorAll("input[type=checkbox]").length,4);
  await toggle(dialog().querySelector("input"));await click("下一步",dialog());assert.ok(document.querySelector("dialog.hs-pl-confirm"));
});
it("reloads the detail even when only the customer picker was closed",async()=>{
  current.project=candidate({...unlinked(),matchedClientId:null});await show();await click("关联 AIGC 项目");await click("取消",dialog());
  assert.equal(detailReads(),2);
});
it("names just the superseded member and reloads before reselection",async()=>{
  mode="superseded";await selectPair();
  assert.equal(writes("/bindings").length+writes("/settle").length,0);
  const alert=text(dialog().querySelector("[role=alert]")!);
  assert.match(alert,/Four.*关联情况刚有变化，已重新读取。请重新选择。/);assert.doesNotMatch(alert,/Three/);
  assert.match(text(dialog()),/已选 0 个/);assert.equal(detailReads(),2);
});
it("does not bind or settle when opening was refused with 404",async()=>{
  mode="open404";await selectPair();assert.equal(writes("/operations").length,1);
  assert.equal(writes("/bindings").length+writes("/settle").length,0);assert.match(text(dialog()),/不可用|无法访问/);
});
it("shows pending operations and only rechecks the owned member",async()=>{
  mode="held";await show();await click("关联 AIGC 项目");
  assert.match(text(dialog()),/Three.*关联还没有结果.*Four.*重新核对/);
  assert.match(text(dialog()),/请在 .+ 后再试。/);
  assert.equal(dialog().querySelectorAll("input[type=checkbox]").length,0);
  await click("重新核对",dialog());assert.equal(writes("/settle")[0].body?.projectId,"p4");
  assert.match(writes("/settle")[0].url,/my-held-op\/settle/);assert.equal(writes("/bindings").length,0);
  assert.equal(detailReads(),2);assert.equal(dialog().querySelectorAll("input[type=checkbox]").length,2);
});
it("asks again about the new company and sends its ID on a fresh operation",async()=>{
  mode="company";current.project=unlinked();await selectPair();
  const confirm=()=>document.querySelector("dialog.hs-pl-confirm")!;
  await click("确认关联",confirm());assert.match(text(confirm()),/主公司已变化.*New Co/);
  assert.equal(writes("/settle").length,1);assert.equal(writes("/bindings").length,1);
  mode="";await toggle(confirm().querySelector("input[type=checkbox]"));await click("确认关联",confirm());
  assert.equal(writes("/bindings")[1].body?.confirmCompanyId,"9002");
  assert.notEqual(writes("/operations")[0].body?.operationId,writes("/operations")[1].body?.operationId);
});
it("refreshes again if an owned recheck settles after closing",async()=>{
  mode="heldDelay";await show();await click("关联 AIGC 项目");await click("重新核对",dialog());
  await click("关闭窗口（已发请求不会取消）",dialog());assert.equal(detailReads(),2);
  current.project.name="Updated after settlement";
  await React.act(async()=>releaseResponse());await flush();
  assert.equal(detailReads(),3);assert.match(text(),/Updated after settlement/);
});
it("shows company mismatch and pending writes on their respective rows",async()=>{
  mode="mismatch";await selectPair();const rows=dialog().querySelectorAll(".hs-ledger-option");
  assert.match(text(rows[0]),/Three.*客户.*不同/);assert.match(text(rows[1]),/Four.*工单正在创建/);
});
it("names the changed member instead of asking for company confirmation on stale versions",async()=>{
  mode="companyNewer";current.project=unlinked();await selectPair();
  await click("确认关联",document.querySelector("dialog.hs-pl-confirm")!);
  assert.ok(!document.querySelector("dialog.hs-pl-confirm"));
  assert.match(text(dialog().querySelector("[role=alert]")!),/Four.*关联情况刚有变化/);
  assert.equal(writes("/bindings").length,1);assert.equal(detailReads(),2);
});
it("does not speculate about an unknown per-project refusal",async()=>{
  mode="unknownReason";await selectPair();
  const rows=dialog().querySelectorAll(".hs-ledger-option");
  assert.match(text(rows[0]),/Three.*当前不能关联/);assert.doesNotMatch(text(rows[0]),/已归档|已终止|重新载入|FUTURE_REASON/);
  assert.match(text(rows[1]),/Four.*不可用/);
});
it("B07 selects the customer before looking up a project with ambiguous company mapping",async()=>{
  current.project=candidate({...unlinked(),matchedClientId:null,needsCompanyConfirmation:true});await show();await click("关联 AIGC 项目");
  assert.match(text(dialog()),/主公司未指定唯一客户/);assert.equal(calls.length,1);await click("Acme",dialog());
  assert.match(calls[1].query,/clientId=c1/);assert.match(text(dialog()),/Three/);assert.doesNotMatch(text(dialog()),/Foreign/);
});
it("opens no operation for zero or 21 projects",async()=>{
  mode="many";await show();await click("关联 AIGC 项目");await click("确认关联",dialog());
  assert.match(text(dialog()),/请选择 1 至 20 个项目/);
  for(const box of dialog().querySelectorAll("input[type=checkbox]"))await toggle(box);
  await click("确认关联",dialog());assert.match(text(dialog()),/已选 21 个/);assert.match(text(dialog()),/请选择 1 至 20 个项目/);
  assert.equal(writes("/operations").length,0);
});
it("explains undo conflicts and pending unbind writes",async()=>{
  mode="undoConflict";Object.assign(current.visibleBindings[0],{unbindBlocked:"OPEN_WRITES",ticketCandidates:0});
  await show();assert.match(text(),/有写入尚未完成，稍后再解除关联/);assert.ok(!button("解除关联"));
  await toggle(document.querySelector("[role=switch]"));await click("撤销");
  assert.equal(writes("/p1")[1].body?.revision,8);assert.match(text(),/项目或工单已变更，请重新读取后再操作/);
});
for(const [code,reason] of [["recycled",/回收/],["request_intake",/需求受理/],["linked_one_to_one",/一对一/],
  ["set_aside",/已忽略/],["FUTURE_REASON",/当前不能关联/]] as const)it("explains bindBlocked "+code+" without a useless reload",async()=>{
  Object.assign(current,{actions:[],bindBlocked:code});
  if(code==="request_intake"||code==="linked_one_to_one")current.project=candidate({binding:"exclusive"});
  await show();assert.doesNotMatch(text(),/请重新载入|FUTURE_REASON/);assert.match(text(document.querySelector(".hs-ledger")!),reason);
});
for(const action of ["retry","navigate","restore","switch","release"])it("stops and explains a changed login on "+action,async()=>{
  if(action==="retry")mode="offline";
  await show(action==="restore"?"&hsView=dismissed":action==="retry"||action==="navigate"?"":"&hsId=link-1");
  const before=calls.length;(await import("../lib/tab-session.ts")).beginTabSignIn();
  if(action==="switch")await toggle(document.querySelector("[role=switch]"));
  else await click(action==="retry"?"重新读取":action==="navigate"?"Spring Campaign":action==="restore"?"恢复":"无需关联");
  assert.equal(calls.length,before);assert.match(text(),/登录已变化，请重新打开此页/);assert.ok(!document.querySelector(".hs-spin"));
});
it("shows unlinked ticket guidance without contradictory empty groups or legacy missing-details badges",async()=>{
  mode="cleanUnlinked";
  current.project=candidate({binding:"unlinked",syncState:"staging",clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:1,nonAigcCount:0});
  current.visibleBindings=[];
  current.tickets=[];
  current.ticketSummary={total:1,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  await show("&hsView=unlinked");
  assert.doesNotMatch(text(),/资料待补齐/);
  const notesCell=document.querySelectorAll(".hs-ledger tbody tr:first-child td")[7];
  assert.equal(text(notesCell!),"—");
  const tipBtn=document.querySelector<HTMLButtonElement>(".hs-tip-btn")!;
  await React.act(async()=>{tipBtn.dispatchEvent(new window.MouseEvent("mouseover",{bubbles:true}));});
  await React.act(async()=>{tipBtn.click();});
  assert.equal(tipBtn.getAttribute("aria-expanded"),"true");
  await click("Spring Campaign");
  assert.doesNotMatch(text(),/资料待补齐/);
  assert.equal(document.querySelectorAll(".hs-ledger details").length,0);
  assert.match(text(),/HubSpot 名下当前已有 1 张工单/);
  assert.match(text(),/AIGC 工单管道/);
});
it("an unlinked Project whose company changed does not claim it has no tickets",async()=>{
  current.project=candidate({binding:"unlinked",syncState:"pending_review",flags:["ownership_changed"],clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:2});
  current.visibleBindings=[];current.tickets=[];
  current.ticketSummary={total:2,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  await show("&hsId=link-1");
  const tickets=document.querySelector(".hs-tickets-section")!;
  assert.match(text(tickets.querySelector("h3")!),/工单 · —/);
  assert.doesNotMatch(text(tickets),/暂无工单/);
  assert.match(text(tickets),/复核前不显示工单数量/);
});
it("only a Project a PM set aside is named ignored; an old history-only row keeps its own name",async()=>{
  current.project=candidate({binding:"unlinked",syncState:"history_only",flags:["dismissed_in_aigc"],clientId:null,bindingCount:0,ticketCount:0});
  await show("&hsView=dismissed");
  assert.match(text(document.querySelectorAll(".hs-ledger tbody tr:first-child td")[7]!),/已忽略/);
  current.project=candidate({binding:"unlinked",syncState:"history_only",flags:[],clientId:null,bindingCount:0,ticketCount:0});
  current.visibleBindings=[];current.tickets=[];
  current.ticketSummary={total:0,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  await show("&hsId=link-1");
  const badges=text(document.querySelector(".hs-detail-badges")!);
  assert.doesNotMatch(badges,/已忽略/);assert.match(badges,/仅历史记录/);
});
it("an unlinked Project offers linking once, from the header",async()=>{
  current.project=candidate({binding:"unlinked",syncState:"staging",clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:0});
  current.visibleBindings=[];current.tickets=[];
  await show("&hsId=link-1");
  assert.ok(button("关联 AIGC 项目"));assert.ok(!button("选择项目关联"));
});
it("hides empty-list pagination and names the target view in empty-state guidance",async()=>{
  mode="empty";
  await show("");
  assert.doesNotMatch(text(),/第 1 页 · 每页 50 行/);
  assert.doesNotMatch(text(),/切换视图/);
  assert.ok(button("查看未关联项目（3）"));
  await click("查看未关联项目（3）");
  assert.match(window.location.search,/hsView=unlinked/);
});
