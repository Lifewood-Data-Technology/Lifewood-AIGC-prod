// TECH_SPEC §7.1 (D-IA-1): the PM request intake queue is a section of project management,
// not a separate top-level menu, and project management keeps a single "Create project" entry.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire, register } from "node:module";
import { readFileSync } from "node:fs";
import type { ComponentProps, ReactElement } from "react";

register("./support/tsx-load.mjs", import.meta.url);
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: {url: string; pretendToBeVisual: boolean}) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM("<!doctype html><html><body></body></html>", {url:"https://aigc.test/?view=projects",pretendToBeVisual:true});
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
before(async () => {
  React = await import("react");
  ({createRoot} = await import("react-dom/client"));
  Workspace = (await import("../app/ProjectManagementWorkspace.tsx")).default;
});
after(() => window.close());

const platform = {
  account:{email:"pm@example.test",name:"PM",access:"project"},permissions:{"projects.manage":true},
  projects:[{id:"P",name:"Aurora",client_name:"Client",status:"制作中",project_owner_email:"pm@example.test"}],
  videos:[],clients:[],languages:[],team:[],checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],
  fileVersions:[],folders:[],audit:[],workflowStatuses:[],
} as unknown as ComponentProps<typeof Workspace>["platform"];

async function mount(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await React.act(async () => root.render(element));
  return {host, rerender:async (next: ReactElement) => React.act(async () => root.render(next)),
    close:async () => {await React.act(async () => root.unmount()); host.remove();}};
}
const buttons = (host: Element, label: RegExp) => [...host.querySelectorAll("button")].filter(b => label.test(b.textContent ?? ""));
const sectionButtons = (host: Element) => [...host.querySelectorAll(".pm-list-sections button")];

function workspace(extra: Partial<ComponentProps<typeof Workspace>>) {
  return React.createElement(Workspace,{platform,refreshPlatform:async()=>platform,locale:"zh",
    onOpen:()=>{},onBack:()=>{},toast:()=>{},renderFile:()=>null,mutate:async()=>({ok:true}),...extra});
}

test("PM list shows project list and request intake as sections with one create entry", async () => {
  const switched: string[] = [];
  const intakeQueue = {count:3,render:() => React.createElement("div",{className:"fake-intake"},"intake queue")};
  const {host,rerender,close} = await mount(workspace({intakeQueue,listSection:"projects",onListSection:section => switched.push(section)}));
  try {
    assert.equal(host.querySelector("h1")?.textContent,"项目管理");
    assert.deepEqual(sectionButtons(host).map(b => [b.textContent,b.getAttribute("aria-pressed")]),[["项目列表","true"],["需求受理3","false"]]);
    assert.ok(host.querySelector(".pm-project-list"));
    assert.equal(host.querySelector(".fake-intake"),null);
    assert.equal(buttons(host,/^新增项目$/).length,1);
    await React.act(async () => (sectionButtons(host)[1] as HTMLElement).click());
    assert.deepEqual(switched,["intake"]);

    await rerender(workspace({intakeQueue,listSection:"intake",onListSection:section => switched.push(section)}));
    assert.deepEqual(sectionButtons(host).map(b => b.getAttribute("aria-pressed")),["false","true"]);
    assert.ok(host.querySelector(".pm-intake-section .fake-intake"));
    assert.equal(host.querySelector(".pm-project-list"),null);
    assert.equal(buttons(host,/^新增项目$/).length,1,"the intake section shares the page-level create entry");
    await React.act(async () => (sectionButtons(host)[0] as HTMLElement).click());
    assert.deepEqual(switched,["intake","projects"]);
  } finally { await close(); }
});

test("no intake capability or a project detail hides the sections", async () => {
  for (const extra of [{listSection:"intake" as const},{listSection:"intake" as const,selectedProjectId:"P",intakeQueue:{count:1,render:() => "queue"}}]) {
    const {host,close} = await mount(workspace(extra));
    try {
      assert.equal(host.querySelector(".pm-list-sections"),null);
      assert.equal(host.querySelector(".pm-intake-section"),null);
    } finally { await close(); }
  }
});

test("the workbench routes PM requests links and notifications into the intake section", () => {
  const source = readFileSync(new URL("../app/WorkbenchClient.tsx",import.meta.url),"utf8");
  // Legacy ?view=requests for PM is replaced in place with the intake section.
  assert.match(source,/resolved\.view === "requests" && account\.access === "project"\) \{[\s\S]{0,200}params\.set\("view", "projects"\);\s*params\.set\("section", "intake"\);\s*window\.history\.replaceState/);
  assert.match(source,/if \(account\.access === "project"\) return navigate\("projects", platform\.permissions\["projects\.manage"\] \? \{ section: "intake" \} : \{\}\);/);
  assert.match(source,/intakeQueue=\{platform\.permissions\["projects\.manage"\] \? \{/);
  assert.match(source,/<ProjectRequestsPage embedded /);
  // D-IA-2: the badge counts the merged queue, and Deseret rows return to the intake section.
  assert.match(source,/count: pmIntakeQueue\(platform\.projectRequests, platform\.projects, platform\.languages\)\.filter\(row => row\.status === "submitted"\)\.length/);
  assert.match(source,/openProject\(projectId, "", "", "", \{ projectTab: "publisher", returnSection: "intake" \}\)/);
  assert.match(source,/get\("returnSection"\) === "intake" \? \{ section: "intake" \} : \{\}/);
  assert.doesNotMatch(source,/项目立项/,"menus and titles no longer use 项目立项");
  assert.match(source,/requests: "我的制作需求"/);
});

test("Deseret statuses in the project list use the shared tones and say who acts next", async () => {
  const { projectStatusTone } = await import("../lib/project-status.ts");
  assert.deepEqual(["待受理","待出版社补充","待出版社审核","待分派返修","返修中","待销售交付"].map(projectStatusTone),
    ["warn","customer","customer","bad","active","confirm"]);
  const deseret = (id: string, deseret_intake: string) => ({id,name:id,client_name:"Deseret Book",status:"待分配",source_system:"deseret_book",deseret_intake,project_owner_email:"pm@example.test"});
  const data = {...platform,team:[{email:"pm@example.test",name:"Aurora pm"}],projects:[deseret("D1","pending"),deseret("D2","needsSupplement")]} as unknown as ComponentProps<typeof Workspace>["platform"];
  const {host,close} = await mount(React.createElement(Workspace,{platform:data,refreshPlatform:async()=>data,locale:"zh",
    onOpen:()=>{},onBack:()=>{},toast:()=>{},renderFile:()=>null,mutate:async()=>({ok:true})}));
  try {
    const cells = [...host.querySelectorAll(".pm-project-table tbody tr")].map(row => {
      const cell = [...row.querySelectorAll("td")].find(td => td.querySelector(".pm-status"))!;
      return [cell.querySelector(".pm-status")!.className, cell.querySelector("small")!.textContent];
    });
    assert.deepEqual(cells, [["pm-status pm-status-warn","待 Aurora pm 受理"],["pm-status pm-status-customer","等待出版社补充资料"]]);
  } finally { await close(); }
});

test("D-IA-3: a PM-created project offers its brief from the project page only before assignment", async () => {
  const opened: string[] = [];
  const project = {id:"P",name:"Aurora",client_name:"Client",status:"待分配",project_owner_email:"pm@example.test"};
  for (const [direct_editable, expected] of [[1, true], [0, false]] as const) {
    const data = {...platform,projects:[project],projectRequests:[{id:"direct-P",creation_mode:"pm_direct",status:"accepted",project_id:"P",direct_editable}]} as unknown as ComponentProps<typeof Workspace>["platform"];
    const {host,close} = await mount(workspace({platform:data,refreshPlatform:async()=>data,selectedProjectId:"P",onOpenDirectBrief:id => opened.push(id)}));
    try {
      const button = buttons(host,/^原始需求与 AI 提炼$/)[0];
      assert.equal(Boolean(button), expected);
      if (button) await React.act(async () => (button as HTMLElement).click());
    } finally { await close(); }
  }
  assert.deepEqual(opened, ["direct-P"]);
  // A Deseret Book project also gets a pm_direct row on arrival, but its brief belongs to the publisher tab.
  const deseret = {...project,source_system:"deseret_book",deseret_intake:"pending"};
  const data = {...platform,projects:[deseret],projectRequests:[{id:"direct-P",creation_mode:"pm_direct",status:"accepted",project_id:"P",direct_editable:1}]} as unknown as ComponentProps<typeof Workspace>["platform"];
  const {host,close} = await mount(workspace({platform:data,refreshPlatform:async()=>data,selectedProjectId:"P",onOpenDirectBrief:id => opened.push(id)}));
  try { assert.equal(buttons(host,/^原始需求与 AI 提炼$/).length,0); } finally { await close(); }
  const source = readFileSync(new URL("../app/WorkbenchClient.tsx",import.meta.url),"utf8");
  assert.match(source,/onOpenDirectBrief=\{requestId => navigate\("projects", \{ section: "intake", request: requestId \}\)\}/);
  assert.match(source,/initialRequestId=\{new URLSearchParams\(projectOverviewQuery\)\.get\("request"\) \|\| ""\}/);
});
