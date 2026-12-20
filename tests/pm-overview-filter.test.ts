// 2026-12-20: a PM dashboard card opens the project list on exactly that card's projects, with a clearable
// 「来自概览」 tag; filters left from an earlier visit do not apply, and the list count equals the card.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire, register } from "node:module";
import type { ComponentProps, ReactElement } from "react";

register("./support/tsx-load.mjs", import.meta.url);
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: {url: string; pretendToBeVisual: boolean}) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM("<!doctype html><html><body></body></html>", {url:"https://aigc.test/?view=projects&overview=under-half&asof=2026-12-20",pretendToBeVisual:true});
for (const key of ["window","document","navigator","HTMLElement","HTMLInputElement","HTMLSelectElement","Node","Element","Event","CustomEvent","MouseEvent","getComputedStyle","localStorage","sessionStorage"])
  Object.defineProperty(globalThis,key,{ configurable:true,writable:true,value:key==="window"?window:Reflect.get(window,key) });
Object.assign(window.HTMLDialogElement.prototype,{
  showModal(this: HTMLDialogElement) { this.setAttribute("open",""); },
  close(this: HTMLDialogElement) { this.removeAttribute("open"); },
});
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let Workspace: typeof import("../app/ProjectManagementWorkspace").default;
let progress: typeof import("../lib/project-progress");
before(async () => {
  React = await import("react");
  ({createRoot} = await import("react-dom/client"));
  Workspace = (await import("../app/ProjectManagementWorkspace.tsx")).default;
  progress = await import("../lib/project-progress.ts");
});
after(() => window.close());

const task = (id: string, project: string, status: string) => ({id,project_id:project,video_id:`V-${project}`,status,due_date:"2026-12-30",language:"中文",language_code:"zh"});
const project = (id: string, name: string, status = "制作中") => ({id,name,client_name:"Client",status,workflow_status:status,due_date:"2026-12-30",project_owner_email:"pm@example.test"});
const platform = {
  account:{email:"pm@example.test",name:"PM",access:"project"},permissions:{"projects.manage":true},
  projects:[project("A","Aurora"),project("B","Borealis"),project("C","Cirrus","待分配"),project("D","Delta","已归档")],
  languages:[
    task("a1","A","制作中"),task("a2","A","待质检"),task("a3","A","待交付"),task("a4","A","制作中"),   // 25 % -> under half
    task("b1","B","待交付"),task("b2","B","制作中"),                                              // 50 % -> half or more
    task("c1","C","待分配"),                                                                       // not started
    task("d1","D","已归档"),                                                                       // archived: never counted
  ],
  videos:[],clients:[],team:[],checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],
  fileVersions:[],folders:[],audit:[],workflowStatuses:[],quality:[],customerFeedback:[],
} as unknown as ComponentProps<typeof Workspace>["platform"];

async function mount(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await React.act(async () => root.render(element));
  return {host, close:async () => {await React.act(async () => root.unmount()); host.remove();}};
}
function workspace(extra: Partial<ComponentProps<typeof Workspace>>) {
  return React.createElement(Workspace,{platform,refreshPlatform:async()=>platform,locale:"zh",
    onOpen:()=>{},onBack:()=>{},toast:()=>{},renderFile:()=>null,mutate:async()=>({ok:true}),...extra});
}
const names = (host: Element) => [...host.querySelectorAll(".pm-project-name")].map(b => b.textContent);
const tag = (host: Element) => [...host.querySelectorAll(".pm-filter-tag")].find(b => /来自概览/.test(b.textContent ?? "")) as HTMLElement | undefined;
const summary = (host: Element) => host.querySelector(".pm-project-list strong")?.textContent;
const card = (kind: string) => {
  const data = progress.portfolioOverview(platform.projects, platform.languages, [], [], "2026-12-20");
  return kind === "all" ? data.total : data.buckets.find(bucket => bucket.id === kind)!.count;
};

test("a progress band opens the list on that band's projects only, and the count equals the card", async () => {
  const {host,close} = await mount(workspace({overviewQuery:"overview=under-half&asof=2026-12-20"}));
  try {
    assert.deepEqual(names(host),["Aurora"]);
    assert.equal(summary(host),`${card("under-half")} / 4`);
    assert.equal(tag(host)?.textContent,"来自概览：制作中 · 不足 50% ×");
  } finally { await close(); }
});

test("filters left from an earlier visit do not narrow a list opened from a card", async () => {
  const stale = {initialClientId:"",search:"",query:"Borealis",owner:"",client:"",status:"",priority:"",from:"",to:"",sort:"due",signal:"overdue",page:1,projectsSelected:[]};
  const {host,close} = await mount(workspace({overviewQuery:"overview=over-half&asof=2026-12-20",listLocation:stale}));
  try {
    assert.deepEqual(names(host),["Borealis"]);
    assert.equal((host.querySelector(".pm-search input") as HTMLInputElement).value,"");
  } finally { await close(); }
});

test("「当前项目」 lists the unarchived projects, the same number as the card", async () => {
  const {host,close} = await mount(workspace({overviewQuery:"overview=all&asof=2026-12-20"}));
  try {
    assert.deepEqual(names(host).sort(),["Aurora","Borealis","Cirrus"]);
    assert.equal(summary(host),`${card("all")} / 4`);
  } finally { await close(); }
});

test("clearing the tag shows every project and forgets the card; reopening a project keeps the card", async () => {
  const locations: unknown[] = [];
  const {host,close} = await mount(workspace({overviewQuery:"overview=under-half&asof=2026-12-20",onListLocation:location => locations.push(location)}));
  try {
    const last = () => locations.at(-1) as {overview?: {kind: string} | null};
    assert.equal(last().overview?.kind,"under-half","kept for the way back from a project");
    await React.act(async () => tag(host)!.click());
    assert.equal(names(host).length,4);
    assert.equal(tag(host),undefined);
    assert.equal(last().overview,null);
    assert.equal(new URL(window.location.href).searchParams.has("overview"),false);
  } finally { await close(); }
  const back = {initialClientId:"",search:"",query:"",owner:"",client:"",status:"",priority:"",from:"",to:"",sort:"due",signal:"all",page:1,projectsSelected:[],
    overview:{kind:"complete",date:"",asOf:"2026-12-20"}};
  const again = await mount(workspace({listLocation:back}));
  try {
    assert.deepEqual(names(again.host),[]);
    assert.equal(tag(again.host)?.textContent,"来自概览：制作完成 ×");
  } finally { await again.close(); }
});

test("「重置筛选」 also clears the card", async () => {
  const {host,close} = await mount(workspace({overviewQuery:"overview=not-started&asof=2026-12-20"}));
  try {
    assert.deepEqual(names(host),["Cirrus"]);
    const reset = [...host.querySelectorAll("button")].find(b => b.textContent === "重置筛选") as HTMLElement;
    await React.act(async () => reset.click());
    assert.equal(names(host).length,4);
    assert.equal(tag(host),undefined);
  } finally { await close(); }
});

test("a deadline card counts tasks: the list shows their project and the tag states the task count", async () => {
  const due = {...platform, languages:platform.languages.map(row => row.project_id === "A" ? {...row,due_date:"2026-12-21"} : row)} as typeof platform;
  const card = progress.portfolioOverview(due.projects, due.languages, [], [], "2026-12-20").due.find(day => day.day === "2026-12-21")!;
  const {host,close} = await mount(workspace({platform:due,overviewQuery:"overview=due&period=2026-12-21&asof=2026-12-20"}));
  try {
    assert.deepEqual(names(host),["Aurora"]);
    assert.equal(card.total,4);
    assert.equal(tag(host)?.textContent,"来自概览：2026-12-21 有任务到期 · 4 项任务 ×");
  } finally { await close(); }
});

test("a card link that returns through browser history applies again while the workspace stays mounted", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(workspace({overviewQuery:"overview=under-half&asof=2026-12-20"})));
    await React.act(async () => tag(host)!.click());
    await React.act(async () => root.render(workspace({overviewQuery:"section=intake"})));
    await React.act(async () => root.render(workspace({overviewQuery:""})));
    assert.equal(names(host).length,4);
    await React.act(async () => root.render(workspace({overviewQuery:"overview=under-half&asof=2026-12-20"})));
    assert.deepEqual(names(host),["Aurora"]);
  } finally { await React.act(async () => root.unmount()); host.remove(); }
});

test("「重置筛选」 without a card leaves the address alone", async () => {
  window.history.replaceState(null, "", "/?view=projects#keep");
  const {host,close} = await mount(workspace({}));
  try {
    const reset = [...host.querySelectorAll("button")].find(b => b.textContent === "重置筛选") as HTMLElement;
    await React.act(async () => reset.click());
    assert.equal(window.location.pathname + window.location.search + window.location.hash, "/?view=projects#keep");
  } finally { await close(); }
});

test("the list counts a language version as done once it passes quality review, like the dashboard; terminated ones are left out", async () => {
  const withStopped = {...platform, languages:[...platform.languages, task("b3","B","已终止")]} as typeof platform;
  const {host,close} = await mount(workspace({platform:withStopped,overviewQuery:"overview=over-half&asof=2026-12-20"}));
  try {
    assert.deepEqual(names(host),["Borealis"]);
    const cell = host.querySelector(".pm-progress-line");
    assert.equal(cell?.querySelector("b")?.textContent,"1 / 2");
    assert.equal(cell?.getAttribute("title"),"质检通过 1 / 2 个语言版本");
  } finally { await close(); }
});
