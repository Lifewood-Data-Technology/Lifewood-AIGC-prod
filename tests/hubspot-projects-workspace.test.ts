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
const binding = (projectId:string,name:string,extra:Row={})=>({projectId,name,autoTicket:true,languageCount:2,deliveredCount:1,ticketCount:0,ticketCandidates:2,status:"制作中",unbindBlocked:null,...extra});
const linkedProjects=[mine("p1","One"),mine("p2","Two"),mine("p5","Private",{project_owner_email:"other"})];
const detail = () => {
  const visibleBindings=linkedProjects.filter(project=>project.project_owner_email===pm)
    .map(project=>binding(project.id,project.name,project.id==="p2"?{unbindBlocked:"HAS_TICKETS",ticketCount:1,remoteTicketsRemain:true,terminatedOpenTickets:1}:{}));
  return {
    project:candidate({bindingCount:linkedProjects.length,ownBindingCount:visibleBindings.length}), portalId:"1234", syncedThroughMs:1777000000000,
    bindingModel:"shared", bindingCount:linkedProjects.length, hiddenBindingCount:linkedProjects.length-visibleBindings.length,visibleBindings,
    tickets:[{ticketId:"11",projectId:"p2",languageProjectId:"l2",syncState:"synced"}],
    ticketSummary:{total:3,linked:1,added:1,baseline:1,elsewhere:0,released:0,unsettled:false,baselineTicketIds:["12"],addedTicketIds:["13"]},
    actions:["bind"],bindBlocked:null,
  };
};
const detailReads=()=>calls.filter(c=>c.url===api+"/link-1").length;
// Round 10 (design §11.12.3): what the expanded row of link-1 reads.
const card=(projectId:string,name:string,extra:Row={})=>({projectId,name,status:"制作中",videoCount:2,languageCount:4,deliveredCount:1,...extra});
const cards={linkId:"link-1",mine:[card("p1","One")],others:[card("p5","Private",{ownerName:"Olivia"})],lockedCount:1,total:2,truncated:false};
const unlinked=()=>candidate({binding:"unlinked",clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:0,ticketIds:[],baselineDigest:"a".repeat(64)});
const listLink={...candidate({name:"Aurora package B"}),bindingModel:"shared",boundProjects:[{projectId:"p1",autoTicket:true}],ticketIds:[],pendingTicketIds:[],outbound:null};
let current = detail(), mode = "", operationId = "", state = "", notices:string[] = [], opened:string[] = [];
let releaseResponse:()=>void;
const writes = (end:string)=>calls.filter(c=>c.method!=="GET" && c.url.endsWith(end));
const reply = (data:unknown,status=200)=>new Response(JSON.stringify(data),{status});
beforeEach(async()=>{
  await React.act(async()=>root.render(null));
  calls=[];current=detail();mode="";operationId="";state="";notices=[];opened=[];
  globalThis.fetch=async(input,init)=>{
    const {pathname:url,search:query,searchParams:q}=new URL(String(input),window.location.href);
    const method=init?.method??"GET",body=init?.body?JSON.parse(String(init.body)):null;
    calls.push({url,query,method,body});
    if(url.endsWith("/close")){
      const preview={today:"2026-12-17",revision:7,projects:3,languages:6,delivered:4,linked:1,other:2,linkedOpen:1,otherOpen:1,dueDate:"2026-12-25",
        warnings:["linked:1","other:1","undelivered:2","due:2026-12-25"],blocked:mode==="closeHold"?"REMOTE_STAGE_CHANGED":null};
      if(mode==="closeReady")Object.assign(preview,{warnings:[],linkedOpen:0,otherOpen:0,dueDate:null,delivered:6});
      if(mode==="closeNoVersions")Object.assign(preview,{projects:1,languages:0,delivered:0,linked:0,other:0,linkedOpen:0,otherOpen:0,warnings:["due:2026-12-25"]});
      if(mode==="closeSlow")await new Promise<void>(resolve=>{releaseResponse=resolve});
      if(body.mode==="preview")return reply(preview);
      if(mode==="closeChanged")return reply({code:"HUBSPOT_CLOSE_PREVIEW_CHANGED",preview:{...preview,delivered:3,warnings:["undelivered:3"]}},409);
      Object.assign(current,{manualClose:{state:"processing"}});
      return reply({linkId:"link-1",revision:8,queued:true});
    }
    if(url==="/api/integrations/hubspot/sync")return mode==="syncFailed"?reply({},503):reply({runId:"run-1"},202);
    if(mode==="brokenWrite" && /\/(dismiss|restore|confirm)$/.test(url))return reply({});
    if(url.endsWith("/confirm"))return reply({linkId:"ticket-link",linkRevision:2,syncState:"synced",receiptId:"receipt"});
    if(url.endsWith("/dismiss"))return reply({linkId:"link-1",revision:8,syncState:"history_only"});
    if((mode==="slowList"&&url===api)||(mode==="slowRelease"&&url.endsWith("/release"))||(mode==="slowDetail"&&url===api+"/link-1"))
      await new Promise<void>(resolve=>{releaseResponse=resolve;});
    if(/^\/api\/integrations\/hubspot\/project-links\/link-\d\/summary-bindings$/.test(url)){
      const linkId=url.split("/").at(-2);
      if(mode==="slowCards")await new Promise<void>(resolve=>{releaseResponse=resolve;});
      if(mode==="cardsGone")return reply({code:"HUBSPOT_NOT_FOUND"},404);
      if(mode==="cardsForbidden")return reply({code:"HUBSPOT_FORBIDDEN"},403);
      if(mode==="cardsMissing")return new Response("Not found",{status:404});
      if(mode==="cardsOld")return reply({},422);
      if(mode==="cardsWrong")return reply({...cards,linkId:"different"});
      if(mode==="cardsIncomplete")return reply({...cards,mine:[{...cards.mine[0],projectId:undefined}]});
      if(mode==="translated")return reply({...cards,mine:[...cards.mine,...Array.from({length:9},(_,i)=>card("extra"+i,"Extra "+i))],total:11});
      return mode==="cardsFailed"?reply({},503):reply({...cards,linkId});
    }
    if(url===api) return mode==="offline"?reply({},503):mode==="oldServer"?reply({error:"Invalid field."},422):reply({view:mode==="wrongList"?"linked":q.get("view"),stage:q.get("stage"),ready:q.get("ready")==="1",
      page:Number(q.get("page")),pageSize:50,counts:{linked:51,unlinked:3,dismissed:2,views:{all:54,linked:51,unlinked:3,dismissed:2},stages:{all:54,active:50,completed:4},ready:mode==="ready"?2:0},
      hasMore:q.get("page")==="1",rows:mode==="empty"?[]:[{...current.project,closedTicketCount:mode==="cleanUnlinked"?0:1,knownTicketCount:mode==="cleanUnlinked"?1:2,nonAigcCount:mode==="cleanUnlinked"?0:2},
        ...(mode==="twoRows"?[{...current.project,id:"link-2",externalProjectId:"501000002",name:"Second package",closedTicketCount:0,knownTicketCount:0,nonAigcCount:0}]:[])],bindingEnabled:true,syncedThroughMs:1777000000000});
    if(url===api+"/ingest"){
      if(mode==="ingestFailed")return reply({},503);
      if(mode==="slowIngest")await new Promise<void>(resolve=>{releaseResponse=resolve;});
      return reply({linkId:"link-1",created:true,project:current.project});
    }
    if(url.endsWith("/restore") && mode==="closed")return reply({linkId:"link-1",revision:8,listed:false});
    if(url===api+"/link-1"&&mode==="detailFailed")return reply({},503);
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
      if(mode==="patchFailed")return reply({},503);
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
  const hubspot=summary({...(["sync","syncFailed"].includes(mode)?{actions:["sync","bind"]}:{}),intakeUnit:"project",ledger:mode==="request"?undefined:true,sharedBinding:["request","linkingOff"].includes(mode)?undefined:true,stagedCounts:allowed?{waiting:3,dismissed:2}:undefined,
    projectLinks:["request","listLine","linkingOff"].includes(mode)?[listLink]:mode==="review"?[{...current.project,companyReview:{fromCompanyId:"1",toCompanyId:"2",sameCustomer:true,actions:["accept_new_company"]}}]:
      mode==="changes"?[{...current.project,reviewChanges:[{field:"hs_name",before:"Spring",after:"Summer"}]}]:[],
    links:mode==="noSnapshot"?[]:[{projectId:"p2",languageProjectId:"l2",ticketId:"11",startDate:"2026-05-05",stage:"In Progress",bindingMode:mode==="manual"?"manual_bind":"aigc_origin"}]});
  const platform={account:{email:pm,name:"PM",access:"project"},permissions:{"projects.manage":true},hubspot,clients:[{id:"c1",name:"Acme"},...(mode==="twoClients"?[{id:"c2",name:"Spring"}]:[])],
    projects:[...linkedProjects.map(project=>({...project})),mine("p3","Three"),mine("p4","Four"),mine("p6","Closed",{status:"已归档"}),mine("p7","Foreign",{client_id:"c2"}),
      ...Array.from({length:mode==="many"?19:0},(_,i)=>mine("m"+i,"Extra "+i))],
    languages:[...(mode==="many"?[{id:"l9",project_id:"m0",status:"制作中",language:"English"}]:[]),{id:"l2",project_id:"p2",status:"已终止",production_start_date:"2026-05-04",language:"English"},{id:"l1",project_id:"p1",video_id:"v1",status:"制作中",language:mode==="translated"?"泰语":"Thai",language_code:"th-TH"}],
    videos:mode==="layers"?[{id:"v1",project_id:"p1",name:"Episode 1"}]:[],team:[],checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],fileVersions:[],folders:[],audit:[],workflowStatuses:[]};
  if(mode==="translated")Object.assign(platform.projects[0],{name:"春季推广",name_en:"Spring promotion"});
  function go(params:Record<string,string>){window.history.pushState({},"","/?"+new URLSearchParams({view:"projects",...params}));setQuery(window.location.search);}
  return React.createElement(Workspace,{platform,locale,refreshPlatform:async()=>platform,onOpen:(id:string)=>opened.push(id),onBack:()=>{},mutate:async()=>null,renderFile:()=>null,toast:(s:string)=>notices.push(s),
    listSection:new URLSearchParams(query).get("section")==="hubspot"?"hubspot":"projects",onListSection:section=>go({section}),hubspotQuery:query,onHubSpotLocation:go,
    intakeQueue:{count:0,render:()=>null}});
}
async function show(params="&hsId=link-1&hsTab=projects",locale:"zh"|"en"="zh",allowed=true){
  window.history.replaceState({},"","/?view=projects&section=hubspot"+params);
  await render(React.createElement(Harness,{locale,allowed}));
}
const dialog=()=>document.querySelector<HTMLElement>('dialog[open],[role=dialog]')!;
const showTickets=(locale:"zh"|"en"="zh")=>show("&hsId=link-1&hsTab=tickets",locale);
const rowOf=(name:string)=>[...document.querySelectorAll<HTMLElement>(".hs-ledger tbody tr")].find(tr=>text(tr).includes(name))!;
/** Opens the "More" menu of a row (design §11.13), then picks an item when asked. */
async function openMenu(scope:ParentNode=document){
  const trigger=scope.querySelector<HTMLButtonElement>(".row-menu-trigger");assert.ok(trigger,"missing menu");
  await React.act(async()=>trigger.click());await flush();
}
async function fromMenu(label:string,scope:ParentNode=document){await openMenu(scope);await click(label,document.querySelector("[role=menu]")!);}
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
  button("下一页")!.focus();await click("下一页");assert.ok(document.activeElement===button("上一页"));
  mode="slowDetail";await click("Spring Campaign");assert.ok(tab.isConnected);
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
  // Round 10: the default view is "All".
  assert.ok(document.activeElement===button(/^全部/));
});
it("keeps the ledger line readable and navigable while new linking is off",async()=>{
  mode="linkingOff";await show("");await click("项目列表");
  await click("HubSpot：Aurora package B");assert.match(window.location.search,/hsId=link-1/);
  assert.equal(text(document.querySelector(".hs-ledger h2")!),"Spring Campaign");
});
it("groups row actions with responsive spacing and clips the project label inside its focus ring",async()=>{
  await show("&hsView=unlinked");
  // Round 10 (Codex review F11): a row opens by its name or anywhere on it; there is no separate View button.
  assert.ok(button("忽略")!.closest(".hs-ledger-actions"));assert.ok(!button("查看"));
  await click("Spring Campaign");await click(/^工单/);
  assert.ok(button("关联")!.closest(".hs-ledger-actions")?.querySelector(".row-menu-trigger"));
  const css=readFileSync(new URL("../app/hubspot-integration.css",import.meta.url),"utf8");
  assert.match(css,/\.hs-ledger-actions\s*\{[^}]*display:\s*flex;[^}]*gap:\s*8px/);
  assert.match(css,/@media \(max-width: 640px\)[^{]*\{[^@]*\.hs-ledger-actions\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css,/\.pm-hubspot-line[^{]*button\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis/);
  assert.match(css,/\.pm-hubspot-line[^{]*button:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
  assert.match(css,/\.pm-hubspot-line:has\(> button\)\s*\{[^}]*overflow:\s*visible/);
});
it("focuses and submits single fields, showing retry only after a failed request",async()=>{
  await show("&hsView=unlinked");await click("读取历史项目");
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
  await showTickets();await fromMenu("无需关联");assert.equal(writes("/release").length,0);
  assert.match(text(dialog()),/#13.*AIGC.*不能撤回/);await click("取消");assert.equal(writes("/release").length,0);
  mode="slowRelease";await fromMenu("无需关联");await click("确认无需关联",dialog());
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
  await show();await openMenu(rowOf("One"));assert.ok(button("解除关联")!.classList.contains("danger"));
  await click("解除关联");assert.match(text(dialog()),/One.*Spring Campaign/);
});
it("gates the third section and removes the old queue only for ledger intake",async()=>{
  await show("","zh",false);assert.ok(!button("HubSpot 项目"));assert.equal(calls.length,0);
  assert.ok(P.hubspotQueueView(summary({sharedBinding:undefined,intakeUnit:"project"})));
  assert.equal(P.hubspotQueueView(summary({ledger:true,intakeUnit:"project",sharedBinding:undefined})),null);
});
it("lists counts, search, paging and detail in the address, always with the Projects AIGC made for Deseret",async()=>{
  await show("");assert.ok(button("HubSpot 项目"));assert.match(text(),/已关联\s*51.*未关联\s*3.*已忽略\s*2/);
  assert.match(text(),/非 AIGC 创建 2 张/);assert.match(text(),/部分工单状态未获取/);
  await setValue(document.querySelector('input[type=search]'),"Acme");await click("搜索");await click("下一页");
  assert.match(window.location.search,/hsPage=2/);assert.match(window.location.search,/hsQ=Acme/);
  // Louie 2026-12-17: no switch; every read includes them, and the address does not carry it.
  assert.equal(document.querySelector('.hs-ledger-head input[role=switch]'),null);assert.match(calls.at(-1)!.query,/deseret=1/);assert.doesNotMatch(window.location.search,/deseret/);
  await click("Spring Campaign");assert.match(window.location.search,/hsId=link-1/);assert.match(window.location.search,/hsQ=Acme/);
  await click("返回列表");assert.match(calls.at(-1)!.query,/q=Acme/);
});
it("states what the ticket totals cover",async()=>{
  // 2026-12-18: on the list the scope is the tip of the ticket column; the detail says nothing more (Louie: no count line).
  await show("");assert.ok(document.querySelector('.hs-tip-btn[aria-label="工单统计口径说明"]'));
  await click("Spring Campaign");await click(/^工单/);assert.doesNotMatch(text(),/工单管道|张工单/);
});
it("company review distinguishes my tickets from other managers' counts",()=>{
  const message=P.hubspotIntakeErrorText("zh",{status:409,code:"HUBSPOT_TICKETS_ON_OLD_COMPANY",
    message:"Move these HubSpot Tickets to the new company first: 9021, 9022. 3 Tickets of projects managed by other project managers must be moved to the new company first."});
  assert.match(message,/9021, 9022/);assert.match(message,/其他项目经理.*3 张/);
});
it("reads again after failure and adds by ID with validation and focus restoration",async()=>{
  mode="offline";await show("");assert.ok(document.querySelector('[role=alert]'));mode="";await click("重新读取");
  const trigger=button("读取历史项目")!;trigger.focus();await click("读取历史项目");assert.ok(dialog().contains(document.activeElement));
  await key(document.activeElement!,"Escape");assert.ok(document.activeElement===trigger);
  await click("读取历史项目");await click("读取");assert.ok(dialog().querySelector('[role=alert]'));await setValue(dialog().querySelector("input"),"501000001");await click("读取");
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
  // Design §11.13: the Ticket count of each own project, and why one cannot be unlinked, in its menu.
  assert.match(text(rowOf("Two")),/工单 1/);assert.match(text(rowOf("One")),/工单 0/);
  await openMenu(rowOf("Two"));const blocked=document.querySelector<HTMLButtonElement>("[role=menu] .hs-menu-blocked")!;
  assert.match(text(blocked),/解除关联.*已有工单，不能解除/);assert.equal(blocked.getAttribute("aria-disabled"),"true");
  await React.act(async()=>blocked.click());await flush();assert.ok(!dialog());
  await fromMenu("解除关联",rowOf("One"));assert.equal(writes("/p1").length,0);await click("确认解除关联");
  assert.equal(writes("/p1")[0].method,"DELETE");
});
it("turns off immediately, undo asks for a count, stale count requires another confirmation",async()=>{
  await show();await toggle(document.querySelector('[role=switch]'));assert.deepEqual(writes("/p1")[0].body,{revision:7,autoTicket:false});
  await click("撤销");assert.match(text(dialog()),/将为 2 个语言版本创建工单/);await click("确认开启");assert.match(text(dialog()),/将为 4 个语言版本创建工单/);
  await click("确认开启");assert.deepEqual(writes("/p1").map(c=>c.body?.confirmedCandidates),[undefined,2,4]);
  assert.deepEqual(writes("/p1").map(c=>c.body?.revision),[7,8,8]);
});
it("finds the project of a Ticket by its number instead of listing linked Tickets again (R6.13)",async()=>{
  await showTickets();assert.doesNotMatch(text(),/#11/);
  await setValue(document.querySelector('input[aria-label="搜索工单"]'),"#11");
  const row=rowOf("#11");assert.match(text(row),/#11.*已处理.*Two · English/i);
  await click(/Two · English/i,row);assert.deepEqual(opened,["p2"]);
  await setValue(document.querySelector('input[aria-label="搜索工单"]'),"12");assert.match(text(rowOf("#12")),/关联前已有/);
  await setValue(document.querySelector('input[aria-label="搜索工单"]'),"999");assert.match(text(),/没有匹配的工单/);
  // Codex final review F03: the own linked Tickets are found by the whole number only, so a short search does not list them.
  await setValue(document.querySelector('input[aria-label="搜索工单"]'),"1");assert.doesNotMatch(text(),/Two · English/i);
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
    await showTickets();await click("关联");await toggle(dialog().querySelector('input[type=radio]'));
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
// Louie 2026-12-18: a row says which Ticket it is and where it goes, not only its number.
it("says what each ticket is and suggests the language version it belongs to",async()=>{
  Object.assign(current,{ticketMeta:{"13":{subject:"Thai cut",stage:"In Progress",language:"Thai",dueDate:"2027-01-07"},"12":{subject:"French cut",stage:"Not Started",language:"French"}}});
  Object.assign(current,{tickets:[{ticketId:"11",projectId:"p2",languageProjectId:"l2",syncState:"synced",subject:"Launch film",stage:"Client Review",language:"English",dueDate:"2027-01-05"}]});
  await showTickets();
  assert.deepEqual([...document.querySelectorAll(".hs-ticket-table thead th")].map(th=>text(th)),["工单","语言","截止日期","HubSpot 阶段","关联至","操作"]);
  const row=rowOf("#13");
  assert.match(text(row),/#13 ↗\s*Thai cut.*泰语.*2027-01-07.*进行中.*建议\s*One · 泰语/);
  assert.match(row.querySelector<HTMLAnchorElement>("a")!.href,/record\/0-5\/13$/);
  await click("关联",row);
  assert.equal(dialog().querySelector<HTMLInputElement>('input[type=radio]:checked')?.closest("label")?.textContent?.includes("泰语"),true,"the suggested version is chosen");
  await click("取消");
  await click(/^关联前已有/);assert.match(text(rowOf("#12")),/French cut.*暂无对应语言的语言版本/);
  await click(/^已处理/);assert.match(text(rowOf("#11")),/Launch film.*英语.*2027-01-05.*Two/);
});
it("a completed ticket is suggested only a delivered language version",async()=>{
  Object.assign(current,{ticketMeta:{"13":{subject:"Thai cut",stage:"Completed",language:"Thai"}}});
  await showTickets();assert.match(text(rowOf("#13")),/对应语言版本尚未交付/);
});
it("separates tickets, compares dates, preselects a manual link and releases just one ID",async()=>{
  await showTickets();
  const groups=document.querySelector(".hs-ticket-tools .hs-ledger-seg")!;
  assert.deepEqual([...groups.querySelectorAll("button")].map(b=>b.textContent),["待处理1","关联前已有1","已处理1"]);
  assert.match(text(),/#13/);assert.doesNotMatch(text(),/#12|#11/);
  // Louie 2026-12-18: a Ticket of before the first link is linked by hand like a new one, unless HubSpot completed it.
  await click(/^关联前已有/);assert.match(text(),/可关联到对应的语言版本.*#12/);assert.ok(button("关联"));
  await click("待处理1");
  await click("关联");assert.equal(dialog().querySelector<HTMLInputElement>('input[inputmode=numeric]')?.value,"13");
  await toggle(dialog().querySelector('input[type=radio]'));await click("查询核对");assert.equal(writes("/lookup")[0].body?.languageProjectId,"l1");
  await click("取消");await fromMenu("无需关联");await click("确认无需关联",dialog());assert.deepEqual(writes("/release")[0].body,{revision:7,ticketIds:["13"]});
});
it("offers a completed baseline ticket for linking; the dialog checks the language version",async()=>{
  Object.assign(current,{ticketMeta:{"12":{subject:"Kickoff",stage:"Completed"}}});
  await showTickets();await click("关联前已有1");
  assert.ok(button("关联",rowOf("#12")));
  assert.doesNotMatch(text(rowOf("#12")),/不能关联/);
});
it("keeps the project selector when a fixed ticket has no free target",async()=>{
  await showTickets();await click("关联");
  await setValue(dialog().querySelector("select"),"p2");
  assert.match(text(dialog()),/该项目暂无可关联的范围。/);
  assert.equal(button("查询核对",dialog()),undefined);
  assert.equal(button("确认关联",dialog()),undefined);
  await setValue(dialog().querySelector("select"),"p1");
  assert.ok(button("查询核对",dialog()) && button("确认关联",dialog()));
  assert.equal(dialog().querySelector<HTMLInputElement>("input[inputmode=numeric]")?.value,"13");
});
it("renders an English page without raw status or service codes and withholds unsettled actions",async()=>{
  current.ticketSummary.unsettled=true;current.project.serviceType="video_generation";await showTickets("en");
  assert.match(text(),/Link AIGC projects/);assert.doesNotMatch(text(),/[\u4e00-\u9fff]|video_generation|HAS_TICKETS|No link needed/);
  assert.match(text(),/Tickets are being created. Linking is temporarily unavailable./);
  await click("Before linking1");
  assert.ok(rowOf("#12"));assert.equal(button("Link to a language version"),undefined);
  await setValue(document.querySelector('input[aria-label="Search tickets"]'),"12");
  assert.ok(rowOf("#12"));assert.equal(button("Link to a language version"),undefined);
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
  assert.match(text(dialog()),/Three.*已暂停/);assert.match(text(dialog()),/Four.*本项目的工单已属于其他 HubSpot 项目/);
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
  assert.ok(detailReads()>1);assert.match(text(dialog()),/Four.*关联状态已变更/);
});
it("rechecks the same unknown operation and does not issue a second binding",async()=>{
  mode="unknown";await selectPair();assert.match(text(dialog()),/结果尚未确认/);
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
  current.visibleBindings=[];await showTickets();
  assert.ok(!button("关联"));assert.ok(!document.querySelector(".hs-tab-panel .row-menu-trigger"));
  assert.match(text(),/需由关联项目的负责人处理/);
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
it("the PM project summary opens the HubSpot page inside the workbench when permitted",async()=>{
  const opened:string[]=[];
  const link={...candidate(),bindingModel:"shared",boundProjects:[{projectId:"p1",autoTicket:true}],ticketIds:[],pendingTicketIds:[],outbound:null};
  await render(React.createElement(P.HubSpotProjectLinks,{summary:summary({ledger:true,projectLinks:[link],stagedCounts:{waiting:0,dismissed:0}}),
    project:mine("p1","One"),languages:[],locale:"zh",refresh:()=>{},accountEmail:pm,openHubSpot:(id:string)=>opened.push(id)}));
  // A link would load a new page, and a tab keeps its sign-in through a reload only: the page is opened inside the workbench.
  assert.ok(!document.querySelector("a[href*='section=hubspot']"));
  await click("查看 HubSpot 项目");assert.deepEqual(opened,["link-1"]);
});
it("the PM project summary opens the Project number in HubSpot and keeps no settled intake notes",async()=>{
  const link={...candidate(),bindingModel:"shared",boundProjects:[{projectId:"p1",autoTicket:true}],ticketIds:[],pendingTicketIds:[],
    flags:["deseret_confirm_required","past_due_date","missing_due_date","legacy_ticket_intake"],outbound:{op:"project_create",state:"applied"}};
  await render(React.createElement(P.HubSpotProjectLinks,{summary:summary({ledger:true,portalId:"4711",projectLinks:[link],stagedCounts:{waiting:0,dismissed:0}}),
    project:mine("p1","One"),languages:[],locale:"zh",refresh:()=>{},accountEmail:pm,openHubSpot:()=>{}}));
  const number=document.querySelector<HTMLAnchorElement>(".hs-summary a.hs-ext-num")!;
  assert.match(number.href,/^https:\/\/app\.hubspot\.com\/contacts\/4711\/record\/0-970\//);assert.equal(number.target,"_blank");
  assert.doesNotMatch(text(),/非系统推送|历史交期|缺少交期|建项目/);
  assert.match(text(),/工单已按原流程受理/,"a note a PM can still act on stays");
});
it("rejects an incomplete detail and can reread it",async()=>{
  mode="partial";await show();assert.ok(document.querySelector("[role=alert]"));mode="";await click("重新读取");
  assert.ok(button("关联 AIGC 项目"));
});
it("a PM without stagedCounts never receives detail even with a forged URL",async()=>{
  await show("&hsId=link-1","en",false);assert.ok(!button("HubSpot projects"));assert.equal(calls.length,0);
});
it("the manual ticket lookup and confirmation keep the ticket and selected language",async()=>{
  await showTickets();await click("关联");await toggle(dialog().querySelector('input[type=radio]'));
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
  assert.equal(document.querySelector(".hs-queue-link"),null);
});
it("an empty search page offers to clear the query and keeps list state on a direct visit",async()=>{
  mode="empty";await show("&hsView=dismissed&hsPage=2&hsQ=Missing&deseret=1");
  assert.match(calls[0].query,/view=dismissed&stage=all&q=Missing&page=2&deseret=1/);
  assert.match(text(),/Project ID/);const before=calls.length;await click("清空搜索");
  // The other views are read ahead after it, so the read asked for is among the calls since the click.
  assert.ok(calls.slice(before).some(call=>/view=dismissed&stage=all&q=&page=1&deseret=1/.test(call.query)));
});
// Louie 2026-12-17: a view read before shows at once while it is read again; the others are read ahead; a write forgets them.
const listCalls=(from=0)=>calls.slice(from).filter(call=>call.url===api && call.method==="GET").map(call=>new URLSearchParams(call.query).get("view"));
it("reads the other views ahead, once each, after the first page is shown",async()=>{
  await show("");
  assert.deepEqual(listCalls(),["all","linked","unlinked","dismissed"]);
  const before=calls.length;await show("&hsView=unlinked&hsReady=1");assert.deepEqual(listCalls(before),["unlinked"],"not with the ready filter");
});
it("shows a view read ahead at once, marked as updating and inert, until it is read again",async()=>{
  await show("");mode="slowList";
  await click(/^已关联/);
  assert.match(text(),/正在更新…/);assert.doesNotMatch(text(),/正在读取…/);
  assert.ok(document.querySelector(".hs-ledger-scroll")!.hasAttribute("inert"));
  assert.equal(document.querySelector(".hs-ledger-seg [aria-pressed=true]")?.textContent,"已关联51");
  await React.act(async()=>releaseResponse());await flush();
  assert.doesNotMatch(text(),/正在更新…/);assert.ok(!document.querySelector(".hs-ledger-scroll")!.hasAttribute("inert"));
});
it("forgets the views read ahead after a write and reads them again",async()=>{
  await show("&hsView=dismissed");const before=calls.length;
  await click("恢复");
  assert.ok(writes("/restore").length===1);
  assert.deepEqual([...new Set(listCalls(before))].sort(),["all","dismissed","linked","unlinked"]);
});
it("uses translated project and language names through English lookup and confirmation",async()=>{
  mode="translated";current.visibleBindings[0].name="春季推广";current.project.serviceType="new_service_code";
  await showTickets("en");
  await click("Link");await toggle(dialog().querySelector('input[type=radio]'));await click("Look up");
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
  mode="slowIngest";await show("");await click("读取历史项目");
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
  assert.match(text(),/工单清单不完整/);assert.ok(!button("无需关联"));assert.ok(!button("关联"));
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
    project:mine("p1","One"),languages:[],locale:"zh",refresh:()=>{},accountEmail:pm,openHubSpot:()=>{}}));
  assert.ok(!button("查看 HubSpot 项目"));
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
  assert.match(alert,/Four.*关联状态已变更，列表已刷新。请重新选择。/);assert.doesNotMatch(alert,/Three/);
  assert.match(text(dialog()),/已选 0 个/);assert.equal(detailReads(),2);
});
it("does not bind or settle when opening was refused with 404",async()=>{
  mode="open404";await selectPair();assert.equal(writes("/operations").length,1);
  assert.equal(writes("/bindings").length+writes("/settle").length,0);assert.match(text(dialog()),/不可用|无法访问/);
});
it("shows pending operations and only rechecks the owned member",async()=>{
  mode="held";await show();await click("关联 AIGC 项目");
  assert.match(text(dialog()),/Three.*关联尚未返回结果.*Four.*重新核对/);
  assert.match(text(dialog()),/请于 .+ 后重试。/);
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
  assert.match(text(dialog().querySelector("[role=alert]")!),/Four.*关联状态已变更/);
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
  assert.match(text(dialog()),/未对应固定客户/);assert.equal(calls.length,1);await click(/^Acme/,dialog());
  assert.match(calls[1].query,/clientId=c1/);assert.match(text(dialog()),/Three/);assert.doesNotMatch(text(dialog()),/Foreign/);
  // Louie 2026-12-17: the customer is named and can be changed while the company fixes none; each project says its status
  // and what linking does to its automatic tickets; the old rule text is gone.
  assert.match(text(dialog()),/客户：Acme · 更换客户/);
  assert.match(text(dialog()),/Three制作中 · 关联后自动建工单/);
  assert.doesNotMatch(text(dialog()),/未终止语言版本/);assert.match(text(dialog()),/已终止、已归档、已暂停或已关联的项目不在此列出/);
  await click("更换客户",dialog());assert.match(text(dialog()),/请选择待关联 AIGC 项目所属的客户/);
});
it("offers first the customer whose name is in the HubSpot Project's name",async()=>{
  mode="twoClients";current.project=candidate({...unlinked(),matchedClientId:null,needsCompanyConfirmation:true,companyName:"Individual"});await show();await click("关联 AIGC 项目");
  const choices=[...dialog().querySelectorAll(".hs-client-choices button")].map(b=>text(b));
  assert.deepEqual(choices,["Spring名称匹配","Acme"]);
});
it("a customer the company fixes cannot be changed in the dialog",async()=>{
  current.project=candidate(unlinked());await show();await click("关联 AIGC 项目");
  assert.match(text(dialog()),/客户：Acme/);assert.ok(!button("更换客户",dialog()));
});
it("filters and searches a long list of projects to link, and says which start without automatic tickets",async()=>{
  mode="many";await show();await click("关联 AIGC 项目");
  const seg=dialog().querySelector(".hs-ledger-seg")!;
  assert.deepEqual([...seg.querySelectorAll("button")].map(b=>b.textContent),["全部21","制作中1","未开始20"]);
  await click(/^制作中/,seg);
  assert.deepEqual([...dialog().querySelectorAll(".hs-ledger-option")].map(o=>text(o)),["Extra 0制作中 · 关联后不自动建工单"]);
  await click(/^全部/,seg);await setValue(dialog().querySelector('input[aria-label="搜索项目"]'),"extra 1");
  assert.equal(dialog().querySelectorAll(".hs-ledger-option").length,10,"Extra 1 and Extra 10-18");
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
  await show();await openMenu(rowOf("One"));assert.match(text(document.querySelector("[role=menu]")!),/有写入未完成，请稍后/);
  await key(document.querySelector("[role=menu]")!,"Escape");assert.equal(document.activeElement,rowOf("One").querySelector(".row-menu-trigger"));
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
  await show(action==="restore"?"&hsView=dismissed":action==="retry"||action==="navigate"?"":action==="release"?"&hsId=link-1&hsTab=tickets":undefined);
  const before=calls.length;(await import("../lib/tab-session.ts")).beginTabSignIn();
  if(action==="switch")await toggle(document.querySelector("[role=switch]"));
  else if(action==="release")await React.act(async()=>document.querySelector<HTMLButtonElement>(".row-menu-trigger")!.click());
  else await click(action==="retry"?"重新读取":action==="navigate"?"Spring Campaign":"恢复");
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
  // Design §11.13: an unlinked Project has no tabs, only how to link it and what the first link does with its Tickets.
  assert.equal(document.querySelector(".hs-ledger [role=tablist]"),null);
  assert.match(text(),/已有 1 张工单。/);assert.equal(document.querySelector(".hs-prelink"),null);
});
// 2026-12-18 (Louie, Codex + Gemini review): before the first link the PM sees what the Tickets are, read only.
it("lists the tickets of an unlinked Project read only, nearest due date first, and counts the others",async()=>{
  mode="cleanUnlinked";
  current.project=candidate({binding:"unlinked",syncState:"staging",clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:4,nonAigcCount:0});
  current.visibleBindings=[];current.tickets=[];
  current.ticketSummary={total:4,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  Object.assign(current,{preLink:{ticketIds:["71","72","73"],elsewhere:1,unsettled:false,incomplete:false},
    ticketMeta:{"71":{subject:"Late cut",stage:"Not Started",language:"French"},"72":{subject:"Thai cut",stage:"In Progress",language:"Thai",dueDate:"2027-01-07"},"73":{hidden:true}}});
  await show("&hsView=unlinked");
  await click("Spring Campaign");
  const card=document.querySelector(".hs-prelink")!;
  assert.match(text(card),/工单3.*首次关联时，以下工单归入「关联前已有」，不会自动关联到语言版本。另有 1 张已属于其他 AIGC 项目或需求，不在此列出。/);
  assert.deepEqual([...card.querySelectorAll("thead th")].map(th=>text(th)),["工单","语言","截止日期","HubSpot 阶段"]);
  const rows=[...card.querySelectorAll("tbody tr")].map(row=>text(row));
  assert.match(rows[0],/^#72 ↗\s*Thai cut.*泰语.*2027-01-07.*进行中/);
  assert.match(rows[1],/^#71 ↗\s*Late cut.*法语.*—.*未开始/);
  assert.match(rows[2],/^#73 ↗\s*—/);
  assert.equal(card.querySelectorAll("button:not(.hs-tip-btn),input").length,0,"read only");
  assert.doesNotMatch(text(),/首次关联时，现有工单将归入/);
});
it("an unlinked Project whose company changed does not claim it has no tickets",async()=>{
  current.project=candidate({binding:"unlinked",syncState:"pending_review",flags:["ownership_changed"],clientId:null,matchedClientId:"c1",bindingCount:0,ticketCount:2});
  current.visibleBindings=[];current.tickets=[];
  current.ticketSummary={total:2,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  await show("&hsId=link-1");
  assert.doesNotMatch(text(),/暂无工单|已有 2 张/);
  assert.match(text(),/复核前不显示工单数量/);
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
  await show("&hsView=linked");
  assert.doesNotMatch(text(),/第 1 页 · 每页 50 行/);
  assert.doesNotMatch(text(),/切换视图/);
  assert.ok(button("查看未关联项目（3）"));
  await click("查看未关联项目（3）");
  assert.match(window.location.search,/hsView=unlinked/);
});

// Round 10 (design §11.12.6): the "All" view, the stage filter, the ready hint, the expanded rows and the detail additions.
it("opens on All, counts stages within the view, and leads from the ready hint to the rows that could be linked",async()=>{
  mode="ready";await show("");
  assert.match(calls[0].query,/view=all&stage=all&q=&page=1&deseret=1/);
  const viewGroup=document.querySelector<HTMLElement>(".hs-ledger-seg")!;
  assert.equal(viewGroup.getAttribute("aria-label"),"关联状态");
  assert.equal(viewGroup.querySelector("[aria-pressed=true]")!.textContent,"全部54");
  // 2026-12-18 (layout A): the stage is a select, so it no longer reads as a second row of view tabs.
  const stage=()=>document.querySelector<HTMLSelectElement>('select[aria-label="阶段筛选"]')!;
  assert.deepEqual([...stage().options].map(o=>o.text),["全部（54）","进行中（50）","已完结（4）"]);
  // Only 「未关联」 is said on a row; the All view has no banner, and there is no View button.
  assert.doesNotMatch(text(document.querySelector(".hs-ledger tbody tr")!),/已关联/);assert.ok(!document.querySelector(".hs-ledger-actions"));
  assert.doesNotMatch(text(),/有 2 个 HubSpot 项目待关联/);assert.ok(!button(/^只看待关联/));
  await click(/^未关联/,viewGroup);
  await click("只看待关联（2）");
  assert.match(window.location.search,/hsView=unlinked/);assert.match(window.location.search,/hsReady=1/);
  assert.match(calls.at(-1)!.query,/view=unlinked&stage=all&q=&page=1&deseret=1&ready=1/);
  assert.ok(button("忽略"));
  const remove=document.querySelector<HTMLButtonElement>(".hs-filter-chip button")!;
  remove.focus();await toggle(remove);
  assert.equal(document.activeElement,document.querySelector(".hs-ledger-seg [aria-pressed=true]"));
  assert.doesNotMatch(window.location.search,/hsReady=1/);
  await setValue(stage(),"active");
  assert.match(window.location.search,/hsStage=active/);assert.match(calls.at(-1)!.query,/stage=active/);
});
it("a page newer than its server asks to be refreshed instead of listing unfiltered rows",async()=>{
  mode="oldServer";await show("");
  assert.match(text(),/页面已更新，请刷新后再试/);assert.ok(!button("Spring Campaign"));
});
it("a row lists its AIGC projects in place, read once on demand, own first and other PMs' read only",async()=>{
  await show("");
  assert.equal(calls.filter(c=>c.url.endsWith("/summary-bindings")).length,0);
  const toggle=document.querySelector<HTMLButtonElement>(".hs-expand-btn")!;
  assert.equal(toggle.hasAttribute("aria-controls"),false);
  assert.equal(toggle.getAttribute("aria-label"),"「Spring Campaign」的 AIGC 项目（3）");
  await React.act(async()=>toggle.click());await flush();
  assert.equal(toggle.getAttribute("aria-expanded"),"true");assert.doesNotMatch(window.location.search,/hsId/);
  const panel=document.getElementById(toggle.getAttribute("aria-controls")!)!;
  const [own,other]=[...panel.querySelectorAll(".hs-bind-card")];
  assert.match(text(own),/One.*我负责.*视频 2 · 语言 4 · 已交付 1/);
  assert.match(text(other),/Private.*只读.*Olivia/);
  // Louie 2026-12-17 (R6.5, 1.2): another PM's project is text only; one's own opens in the workspace.
  assert.equal(other.querySelectorAll("button,a").length,0);
  await click("One",own);assert.deepEqual(opened,["p1"]);
  assert.match(text(panel),/另有 1 个项目暂不可见/);assert.match(text(panel.querySelector("[role=status]")!),/共 2 个 AIGC 项目/);
  assert.ok(!button(/查看全部/,panel));
  // Read once: closing and opening again asks nothing more; another stage collapses the rows.
  await React.act(async()=>toggle.click());await React.act(async()=>toggle.click());await flush();
  assert.equal(calls.filter(c=>c.url.endsWith("/summary-bindings")).length,1);
  await setValue(document.querySelector('select[aria-label="阶段筛选"]'),"completed");
  assert.equal(document.querySelector(".hs-expand-btn")!.getAttribute("aria-expanded"),"false");
  // A failed read says so inside the row and can be tried again.
  mode="cardsFailed";await React.act(async()=>document.querySelector<HTMLButtonElement>(".hs-expand-btn")!.click());await flush();
  assert.match(text(document.querySelector(".hs-expand-row")!),/未能读取关联的 AIGC 项目/);
  mode="";await click("重试");
  assert.match(text(document.querySelector(".hs-expand-row")!),/Olivia/);
});
it("summary errors distinguish business refusals from missing routes and incompatible replies",async()=>{
  for(const scenario of ["cardsGone","cardsForbidden","cardsMissing","cardsOld","cardsWrong","cardsIncomplete"]){
    mode=scenario;await show("");await toggle(document.querySelector(".hs-expand-btn"));
    const panel=document.querySelector(".hs-expand-panel")!;
    assert.match(text(panel),["cardsGone","cardsForbidden"].includes(mode)?/已无权查看/:/页面已更新，请刷新后再试。/,mode);
    assert.ok(!button("重试",panel));
  }
  mode="cardsMissing";await show("","en");await toggle(document.querySelector(".hs-expand-btn"));
  assert.match(text(),/This page was updated. Refresh it and try again./);
});
it("a same-path search immediately drops cached cards and a late answer during the new read",async()=>{
  for(const slow of [false,true]){
    mode=slow?"slowCards":"";await show("");await toggle(document.querySelector(".hs-expand-btn"));
    const releaseCards=releaseResponse;
    if(!slow)assert.match(text(),/Olivia/);
    mode="slowList";await click("搜索");
    assert.equal(document.querySelector(".hs-expand-row"),null);
    if(slow){await React.act(async()=>releaseCards());await flush();}
    assert.doesNotMatch(text(),/Olivia/);
    mode="";await React.act(async()=>releaseResponse());await flush();
    assert.equal(document.querySelector(".hs-expand-row"),null);
    const before=calls.length;await toggle(document.querySelector(".hs-expand-btn"));
    assert.equal(calls.length,before+1);assert.match(text(),/Olivia/);
  }
});
it("the preview shows three projects in local names and leads to the rest on the detail",async()=>{
  mode="translated";await show("","en");await toggle(document.querySelector(".hs-expand-btn"));
  assert.ok(button("Spring promotion"));assert.equal(document.querySelectorAll(".hs-bind-card").length,3);
  assert.doesNotMatch(text(document.querySelector(".hs-expand-panel")!),/Private/);
  await click(/^View all 11/);
  assert.match(window.location.search,/hsId=link-1/);assert.match(window.location.search,/hsTab=projects/);
  assert.equal(document.querySelector(".hs-ledger [role=tab][aria-selected=true]")?.textContent,"Linked projects3");
});
it("opens one row at a time",async()=>{
  mode="twoRows";await show("");
  const [first,second]=[...document.querySelectorAll<HTMLButtonElement>(".hs-expand-btn")];
  await toggle(first);assert.equal(first.getAttribute("aria-expanded"),"true");
  await toggle(second);
  assert.deepEqual([first,second].map(b=>b.getAttribute("aria-expanded")),["false","true"]);
  assert.equal(document.querySelectorAll(".hs-expand-row").length,1);
});
it("the detail splits linked projects and Tickets into tabs, mine and other managers' apart, with titles where they may be shown",async()=>{
  Object.assign(current,{otherBindings:[card("p5","Private",{ownerName:"Olivia"})],otherBindingTotal:1,videoCounts:{p1:1,p2:0},
    ticketMeta:{"12":{subject:"Kickoff",stage:"In Progress"},"13":{hidden:true}}});
  await show();
  assert.doesNotMatch(text(),/另有 1 个项目由其他项目经理负责|Private/);
  const scope=document.querySelector(".hs-scope-seg")!;
  assert.deepEqual([...scope.querySelectorAll("button")].map(b=>b.textContent),["我负责2","其他负责人1"]);
  assert.match(text(rowOf("One")),/视频 1 · 语言 2 · 已交付 1 · 工单 0/);
  // No third layer: the project's own page has its videos, versions and Tickets.
  assert.equal(document.querySelector(".hs-tab-panel .hs-expand-btn"),null);
  await click("One",rowOf("One"));assert.deepEqual(opened,["p1"]);
  await click(/^其他负责人/);
  const other=rowOf("Private");
  assert.match(text(other),/Private.*只读.*Olivia.*视频 2 · 语言 4 · 已交付 1/);assert.doesNotMatch(text(other),/工单/);
  assert.equal(other.querySelectorAll("button,input,a").length,0);
  await click(/^工单/);assert.match(window.location.search,/hsTab=tickets/);
  assert.match(text(rowOf("#13")),/#13 ↗\s*—/);
  await click(/^关联前已有/);assert.match(text(rowOf("#12")),/#12.*Kickoff.*进行中/);
});
it("opens on the linked projects, counts what waits on the Tickets tab, and moves between tabs by keyboard",async()=>{
  await show("&hsId=link-1");
  const selected=()=>document.querySelector<HTMLButtonElement>(".hs-ledger [role=tab][aria-selected=true]")!;
  // 2026-12-18 (layout A): the detail always opens on the linked projects; the Tickets tab says how many wait.
  assert.equal(selected().textContent,"关联项目3");
  assert.match(text(document.querySelector(".hs-ledger [role=tab][aria-selected=false]")!),/^工单3待处理 1$/);
  // Codex final review F08: only the selected tab names a panel, the one that is there.
  assert.equal(selected().getAttribute("aria-controls"),document.querySelector("[role=tabpanel]")!.id);
  assert.equal(document.querySelector(".hs-ledger [role=tab][aria-selected=false]")!.getAttribute("aria-controls"),null);
  selected().focus();await key(selected(),"ArrowRight");
  assert.match(selected().textContent!,/^工单3/);assert.equal(document.activeElement,selected());assert.match(window.location.search,/hsTab=tickets/);
  assert.match(text(document.querySelector("[role=tabpanel]")!),/#13/);
  current=detail();current.ticketSummary.addedTicketIds=[];current.ticketSummary.added=0;await show("&hsId=link-1");
  assert.equal(selected().textContent,"关联项目3");assert.doesNotMatch(text(document.querySelector(".hs-ledger [role=tab][aria-selected=false]")!),/待处理/);
});
it("searches and pages the linked projects and the Tickets only once they are long",async()=>{
  current.visibleBindings.push(...Array.from({length:10},(_,i)=>binding("x"+i,"Extra "+i)));
  current.ticketSummary.addedTicketIds=Array.from({length:25},(_,i)=>String(3000+i));current.ticketSummary.added=25;
  await show();
  assert.equal(document.querySelectorAll(".hs-tab-panel tbody tr").length,10);assert.match(text(),/第 1 \/ 2 页/);
  await click("下一页");assert.equal(document.querySelectorAll(".hs-tab-panel tbody tr").length,2);
  await setValue(document.querySelector('input[aria-label="搜索关联项目"]'),"extra 9");
  assert.deepEqual([...document.querySelectorAll(".hs-tab-panel tbody tr")].map(tr=>text(tr).split("视频")[0]),["Extra 9"]);
  assert.doesNotMatch(text(),/第 1 \/ 2 页/);
  await showTickets();assert.equal(document.querySelectorAll(".hs-tab-panel tbody tr").length,20);
  await click("下一页");assert.equal(document.querySelectorAll(".hs-tab-panel tbody tr").length,5);
  current=detail();await show();assert.equal(document.querySelector('input[aria-label="搜索关联项目"]'),null);
});
it("the automatic ticket switch is a real switch that says why it cannot be turned on",async()=>{
  mode="linkingOff";current.visibleBindings[0].autoTicket=false;await show();
  const off=rowOf("One").querySelector<HTMLInputElement>("input[role=switch]")!;
  assert.equal(off.getAttribute("aria-label"),"One · 自动创建工单");assert.equal(off.checked,false);assert.equal(off.disabled,true);
  assert.match(text(rowOf("One")),/关/);assert.ok(rowOf("One").querySelector(".hs-tip-btn"));
  const on=rowOf("Two").querySelector<HTMLInputElement>("input[role=switch]")!;assert.equal(on.checked,true);assert.equal(on.disabled,false);
});
it("the HubSpot projects section leaves out the project list's own header actions",async()=>{
  await show("");assert.ok(!button("人员负载"));assert.ok(!button("新增项目"));
  await click("项目列表");assert.ok(button("人员负载"));assert.ok(button("新增项目"));
});
it("the AIGC project page opens on a Ticket whose start date differs from HubSpot's and says both dates",async()=>{
  const ticket={id:"t-11",projectId:"p2",languageProjectId:"l2",ticketId:"11",startDate:"2026-05-05",stage:"In Progress",bindingMode:"aigc_origin",
    syncState:"synced",flags:[],actions:[],subject:"Film"};
  const page=(start:string)=>React.createElement(P.HubSpotProjectLinks,{summary:summary({links:[ticket]}),project:mine("p2","Two"),
    languages:[{id:"l2",project_id:"p2",status:"制作中",production_start_date:start,language:"English"}],locale:"zh",refresh:()=>{},accountEmail:pm});
  // Codex final review F07: the note opens the section by itself, as the other notes do.
  await render(page("2026-05-04"));
  assert.match(text(),/开始日期不一致 · AIGC 2026-05-04 · HubSpot 2026-05-05/);
  // F02: no note for a terminated task here (the summary never carries such a Ticket; the HubSpot detail counts them).
  assert.doesNotMatch(text(),/对应任务已终止/);
  await render(page("2026-05-05"));assert.doesNotMatch(text(),/开始日期不一致/);
});
it("counts listed tickets even when the remote total differs and counts other PMs beyond the cap",async()=>{
  Object.assign(current,{otherBindings:[],otherBindingTotal:3});
  await show();await click(/^其他负责人3/);
  assert.match(text(document.querySelector("[role=tabpanel]")!),/另有 3 个未列出/);
  current.ticketSummary.total=8;await showTickets();
  assert.doesNotMatch(text(),/共 8 张工单|工单管道/);
  await click("已处理1");
  assert.equal(document.querySelectorAll(".hs-tab-panel tbody tr").length,1);
  assert.match(text(rowOf("#11")),/^#11 ↗.*Two · English/i);assert.doesNotMatch(text(rowOf("#11")),/已关联到/);
  assert.equal(text(document.querySelector(".hs-tab-panel thead")!),"工单语言截止日期HubSpot 阶段关联至");
  assert.doesNotMatch(text(),/另有 5 张|已标为无需关联/);
});
it("a one-to-one HubSpot project has no tickets tab",async()=>{
  current.project=candidate({binding:"exclusive",ticketCount:8});
  current.bindingModel="exclusive";current.visibleBindings=[];current.tickets=[];
  current.ticketSummary={total:8,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  await showTickets();
  assert.deepEqual([...document.querySelectorAll("[role=tab]")].map(tab=>text(tab).replace(/\d+/g,"")),["关联项目"]);
  assert.equal(document.querySelector("[role=tab]")!.getAttribute("aria-selected"),"true");
  assert.doesNotMatch(text(document.querySelector("[role=tabpanel]")!),/张工单/);
});
it("a server before round 10 still says how many projects other PMs have",async()=>{
  await show();
  assert.match(text(),/另有 1 个项目由其他项目经理负责/);assert.ok(!document.querySelector(".hs-scope-seg"));
});

// T10.0 (Codex review F13): the 5-second message timer, held here so the tests need not wait for it.
function messageTimers(){
  const real=window.setTimeout,clear=window.clearTimeout,held:(()=>void)[]=[];
  window.clearTimeout=((id?:number)=>{if(id===-1)held.pop();else clear(id);}) as typeof window.clearTimeout;
  window.setTimeout=((fn:()=>void,ms?:number,...rest:unknown[])=>ms===5000?(held.push(fn),-1):real(fn,ms,...rest)) as typeof window.setTimeout;
  return {held,restore:()=>{window.setTimeout=real;window.clearTimeout=clear;}};
}
it("the Undo stays five seconds from when the detail has been read again, however long the read takes",async()=>{
  const timers=messageTimers();
  try{
    await show();
    mode="slowDetail";await toggle(document.querySelector("[role=switch]"));
    assert.equal(timers.held.length,0,"no countdown while the detail is still being read");
    mode="";await React.act(async()=>releaseResponse());await flush();
    assert.ok(button("撤销"));assert.equal(timers.held.length,1);
    await React.act(async()=>timers.held[0]());assert.ok(!button("撤销"));
  }finally{timers.restore();}
});
it("locale re-reads suspend Undo until the latest response, even when the locale switches back",async()=>{
  const timers=messageTimers();
  try{
    await show();await toggle(document.querySelector("[role=switch]"));
    assert.equal(timers.held.length,1);
    mode="slowDetail";
    const change=async(locale:"zh"|"en")=>{await React.act(async()=>root.render(React.createElement(Harness,{locale,allowed:true})));await flush();};
    await change("en");const earlier=releaseResponse;
    assert.equal(timers.held.length,0);
    await change("zh");const latest=releaseResponse;
    assert.notEqual(earlier,latest);assert.equal(timers.held.length,0);
    await React.act(async()=>earlier());await flush();assert.equal(timers.held.length,0);
    mode="";await React.act(async()=>latest());await flush();
    assert.ok(button("撤销"));assert.equal(timers.held.length,1);
    await React.act(async()=>timers.held[0]());assert.ok(!button("撤销"));
  }finally{timers.restore();}
});
it("a failed read again keeps the Undo until the detail is back",async()=>{
  const timers=messageTimers();
  try{
    await show();
    mode="detailFailed";await toggle(document.querySelector("[role=switch]"));
    assert.ok(document.querySelector("[role=alert]"));assert.equal(timers.held.length,0);
    mode="";await click("重新读取");
    assert.ok(button("撤销"));assert.equal(timers.held.length,1);
  }finally{timers.restore();}
});
it("a failed switch offers no Undo and starts no countdown",async()=>{
  const timers=messageTimers();
  try{
    await show();
    mode="patchFailed";await toggle(document.querySelector("[role=switch]"));
    assert.ok(!button("撤销"));assert.equal(timers.held.length,0);
    assert.equal(current.visibleBindings[0].autoTicket,true);
  }finally{timers.restore();}
});it("a read again of the same detail keeps it usable, so focus stays on the switch just used",async()=>{
  await show();
  const content=document.querySelector(".hs-ledger-content")!;
  mode="slowDetail";await toggle(document.querySelector("[role=switch]"));
  assert.equal(content.hasAttribute("inert"),false);assert.equal(document.querySelector(".hs-ledger-progress"),null);
  mode="";await React.act(async()=>releaseResponse());await flush();
  assert.ok(button("撤销"));
});

it("the AIGC project panel also explains blocked Project completions in English",async()=>{
  const link={...listLink,outbound:{op:"project_complete",state:"blocked",resultCode:"REMOTE_STAGE_CHANGED"}};
  await render(React.createElement(P.HubSpotAcknowledge,{locale:"en",link:link as never,refresh:()=>{}}));
  assert.match(text(),/stage changed/i);assert.doesNotMatch(text(),/REMOTE_STAGE_CHANGED/);
});

it("review: close messages identify the action and avoid technical language in both locales",async()=>{
  const {hubspotCloseReason}=await import("../lib/business-locale");
  assert.match(hubspotCloseReason("zh","CLOSE_OPEN_WRITES"),/系统正在核对/);
  for(const reason of ["CLOSE_OPEN_WRITES","CLOSE_WRITES_DISABLED","LOCAL_SCOPE_CHANGED","WRITE_SCOPE_EXCLUDED","HTTP_403"])
    assert.doesNotMatch(hubspotCloseReason("en",reason),/reconciliation|\bwrites?\b|\bsync\b/i);
  Object.assign(current,{manualClose:{state:"ready"}});
  await show(undefined,"en");await click("Close project");
  const dialog=document.querySelector("dialog")!;
  assert.match(text(dialog),/AIGC-linked tickets.*Eligible tickets close automatically upon delivery/);
  assert.ok(button("Proceed with closure",dialog));
  await click("Cancel",dialog);
});
it("a clean close checks the date and suppresses double clicks",async()=>{
  Object.assign(current,{manualClose:{state:"ready"}});mode="closeReady";
  await show(undefined,"en");await click("Close project");
  const dialog=document.querySelector("dialog")!,confirm=button("Confirm close",dialog)!,date=dialog.querySelector("input");
  await setValue(date,"2026-12-18");
  assert.equal(confirm.disabled,true);assert.ok(date?.getAttribute("aria-describedby"));
  await setValue(date,"2026-12-17");
  await React.act(async()=>{confirm.click();confirm.click()});await flush();
  assert.equal(writes("/close").filter(call=>call.body?.mode==="submit").length,1);
  assert.match(text(),/Closing project/);
});

it("manual close waits for the preview, cancels without a submit, and sends edited values once",async()=>{
  await show();assert.equal(button("结项"),undefined);
  Object.assign(current,{manualClose:{state:"ready"}});await show();
  mode="closeSlow";await click("结项");assert.match(text(),/正在读取 HubSpot/);
  assert.equal(document.activeElement,button("取消",document.querySelector("dialog")!));
  await React.act(async()=>releaseResponse());await flush();
  await key(document.activeElement!,"Escape");assert.equal(document.activeElement,button("结项"));
  assert.deepEqual(writes("/close").map(c=>c.body),[{mode:"preview"}]);
  mode="";await click("结项");
  const dialog=document.querySelector("dialog")!;
  // Louie 2026-12-18 (dialogs B): the tickets are one table, by kind, total, open and what closing does to them; the
  // delivered versions and the due date are one line under it. The table says what the old advisory lines said.
  assert.deepEqual([...dialog.querySelectorAll(".hs-close-table tbody tr")].map(tr=>[...tr.querySelectorAll("td")].map(td=>text(td))),
    [["AIGC 关联的工单","1","1","满足自动关闭条件的，随交付关闭"],["非 AIGC 创建的工单","2","1","不由 AIGC 关闭，需在 HubSpot 中处理"]]);
  assert.match(text(dialog.querySelector(".hs-close-line")!),/已交付语言版本 4 \/ 6（3 个关联项目） · 目标截止 \S+（未到期）/);
  assert.equal(dialog.querySelectorAll("li").length,0,"no advisory line repeats the table");
  const date=dialog.querySelector("input");
  assert.equal(date?.value,"2026-12-17");assert.equal(date?.max,"2026-12-17");
  await setValue(date,"2026-12-15");await setValue(dialog.querySelector("textarea"),"Delivered early");
  mode="closeChanged";await click("仍然结项");
  // The changed preview is shown: the count in the table, the advisory line without repeating it.
  assert.match(text(dialog),/已交付语言版本 3 \/ 6/);
  assert.equal(dialog.querySelectorAll("li").length,0,"the delivered count is in the line under the table");
  assert.equal(document.activeElement,button("取消",dialog));
  mode="";await click("仍然结项");
  const submitted=writes("/close").at(-1)!.body!;
  assert.deepEqual(submitted.acknowledgedWarnings,["undelivered:3"]);
  assert.equal(submitted.actualCompletionDate,"2026-12-15");assert.equal(submitted.note,"Delivered early");
  assert.equal(submitted.revision,7);assert.ok(submitted.requestId);assert.match(text(),/结项处理中/);
});
it("manual close explains a blocked retry in English without a submit action",async()=>{
  Object.assign(current,{manualClose:{state:"blocked",reason:"CLOSE_PERMISSION_CHANGED"}});
  mode="closeHold";await show(undefined,"en");await click("Retry");
  const dialog=document.querySelector("dialog")!;
  assert.match(text(dialog),/stage/i);assert.doesNotMatch(text(dialog),/[\u3400-\u9fff]|REMOTE_|CLOSE_/);
  assert.ok(!button("Proceed with closure",dialog));
  assert.ok(button("Reload",dialog));assert.ok(!button("Close anyway",dialog));await click("Cancel",dialog);
});
it("a close preview of a project without language versions says so instead of 0/0",async()=>{
  Object.assign(current,{manualClose:{state:"ready"}});mode="closeNoVersions";
  await show();await click("结项");
  const dialog=document.querySelector("dialog")!;
  assert.match(text(dialog),/1 个关联项目 · 暂无语言版本/);assert.doesNotMatch(text(dialog),/0\/0/);
  assert.match(text(dialog),/结项后：HubSpot 中该项目的阶段改为「已完成」/);
  await click("取消",dialog);
});
// Louie 2026-12-18: the manual sync moved from the request intake strip to the HubSpot projects page.
it("the HubSpot projects list offers the manual sync to an account allowed to sync",async()=>{
  await show("");assert.equal(button("立即同步"),undefined,"no sync without the action");
  mode="sync";await show("");
  await click("立即同步");
  assert.equal(writes("/api/integrations/hubspot/sync").length,1);
  assert.ok(notices.includes("已请求同步，列表将自动更新。"));
  mode="syncFailed";await click("立即同步");
  assert.equal(writes("/api/integrations/hubspot/sync").length,2);
  assert.ok(notices.some(notice=>notice!=="已请求同步，列表将自动更新。"),"a failed request is reported");
});
it("keeps manual sync for a PM without ledger access and hides the retired queue",async()=>{
  await render(React.createElement(P.HubSpotIntakePanel,{summary:summary({ledger:true,intakeUnit:"project",actions:["sync"]}),locale:"zh",refresh:()=>{},queue:{waiting:2,onOpen:()=>{}}}));
  assert.ok(button("同步 HubSpot"));assert.equal(document.querySelector(".hs-queue-link"),null);
});
it("hides the intake strip when the PM can sync in the ledger",async()=>{
  await render(React.createElement(P.HubSpotIntakePanel,{summary:summary({ledger:true,intakeUnit:"project",actions:["sync","bind"],stagedCounts:{waiting:0,dismissed:0}}),locale:"zh",refresh:()=>{},queue:{waiting:0,onOpen:()=>{}}}));
  assert.equal(document.querySelector(".hs-panel"),null);assert.equal(button("同步 HubSpot"),undefined);
});
// Louie 2026-12-18: no line about tickets when there are none, and the ID read is named for what it does.
it("an unlinked Project without tickets says nothing about tickets",async()=>{
  current.project=candidate({binding:"unlinked",clientId:"c1",bindingCount:0,ticketCount:0});
  current.visibleBindings=[];current.tickets=[];
  current.ticketSummary={total:0,linked:0,added:0,baseline:0,elsewhere:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]};
  await show("&hsId=link-1");
  assert.match(text(),/尚未关联 AIGC 项目/);
  assert.doesNotMatch(text(),/暂无工单|工单管道/);
  assert.equal(document.querySelector(".hs-section-empty .hs-bind-foot"),null);
});
it("the ID read is offered as finding an earlier project, never as adding one",async()=>{
  await show("");
  assert.doesNotMatch(text(),/添加 HubSpot 项目/);
  await click("读取历史项目");
  assert.match(text(dialog()),/读取 HubSpot 历史项目/);
  assert.match(text(dialog()),/上线前创建的项目，请输入其 Project ID 读取到列表中。此操作不会修改 HubSpot。/);
  await click("取消",dialog());
});
