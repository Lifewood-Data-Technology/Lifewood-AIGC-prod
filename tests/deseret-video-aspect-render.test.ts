import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire, register } from "node:module";
import { readFileSync } from "node:fs";
import type { ComponentProps, ReactElement } from "react";
import { producerBriefSections } from "../lib/deseret-producer-brief";

register("./support/tsx-load.mjs", import.meta.url);
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: {url: string; pretendToBeVisual: boolean}) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM("<!doctype html><html><body></body></html>", {url:"https://aigc.test/?project=P&projectTab=tasks",pretendToBeVisual:true});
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
let Brief: typeof import("../app/DeseretProducerBrief").default;
before(async () => {
  React = await import("react");
  ({createRoot} = await import("react-dom/client"));
  Workspace = (await import("../app/ProjectManagementWorkspace.tsx")).default;
  Brief = (await import("../app/DeseretProducerBrief.tsx")).default;
});
after(() => window.close());

test("published styles preserve line breaks and allow long values, notes and filenames to wrap", async () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = ["team-controls.css","pm-workspace.css","deseret-production.css"].map(file =>
    readFileSync(new URL("../app/"+file,import.meta.url),"utf8")).join("\n");
  const host = document.body.appendChild(document.createElement("div"));
  host.innerHTML = '<section class="pm-workspace"><div class="pm-video"><header><div><span class="video-aspect"><span class="video-aspect-value">9:16</span></span></div></header></div></section><dd class="deseret-production-script"></dd><span class="brief-file-name"></span><section class="pm-workspace"><div class="pm-form-grid"><div data-video-aspect=""><label><span class="select-control"><button class="select-trigger"><span class="select-value"></span></button></span></label></div></div></section>';
  try {
    for (const selector of [".video-aspect-value",".deseret-production-script",".brief-file-name"])
      assert.equal(window.getComputedStyle(host.querySelector(selector)!).overflowWrap,"anywhere",selector);
    assert.equal(window.getComputedStyle(host.querySelector(".video-aspect-value")!).whiteSpace,"pre-wrap");
    assert.equal(window.getComputedStyle(host.querySelector("header > div")!).minInlineSize,"0");
    // An older multi-line ratio stays whole in the closed select of the edit dialog (2026-11-28).
    const value = window.getComputedStyle(host.querySelector("[data-video-aspect] .select-value")!);
    assert.equal(value.whiteSpace,"pre-wrap");
    assert.equal(value.overflowWrap,"anywhere");
  } finally { style.remove(); host.remove(); }
});

const longValue = "9:16, 16:9\n1080×1350 " + "W".repeat(240);
const videos = [["A","deseret",""],["L","deseret",longValue],["U","deseret_pending","4:5"],["C","pending",""],["B","manual","9:16"]]
  .map(([id,aspect_source,aspect_ratio]) => ({id,name:id,project_id:"P",revision:5,aspect_source,aspect_ratio,duration_seconds:id==="B"?60:null}));
const platform: ComponentProps<typeof Workspace>["platform"] = {
  account:{email:"pm@example.test",name:"PM",access:"project"},permissions:{"projects.manage":true},
  projects:[{id:"P",name:"Project",source_system:"deseret_book",deseret_intake:"accepted",project_owner_email:"pm@example.test"}],
  videos,clients:[],languages:[],team:[],checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],
  fileVersions:[],folders:[],audit:[],workflowStatuses:[],
};
async function mount(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  // Row menus open inside the app shell.
  host.className = "app-shell";
  const root = createRoot(host);
  await React.act(async () => root.render(element));
  return {host, close:async () => {await React.act(async () => root.unmount()); host.remove();}};
}
async function click(button: Element | undefined | null) {
  assert.ok(button instanceof window.HTMLElement);
  await React.act(async () => button.click());
}
/** 2026-12-18 (layout B): 「编辑视频」 is in the video's 「更多」 menu. */
async function fromVideoMenu(card: Element, text: string) {
  await click(card.querySelector("header .row-menu-trigger"));
  return buttonIn(card.closest(".app-shell")!.querySelector(".floating-row-menu")!, text);
}
function buttonIn(container: Element, text: string) {
  return [...container.querySelectorAll("button")].find(b => b.textContent === text);
}
for (const locale of ["zh","en"] as const) {
  const zh = locale === "zh", blank = zh ? "未指定" : "Not specified";
  test(locale+" PM cards and actual edit requests preserve source, arbitrary text and optional durations", async () => {
    const saved: {action:string; payload:Record<string,string>}[] = [];
    const {host,close} = await mount(React.createElement(Workspace,{platform,refreshPlatform:async()=>platform,locale,selectedProjectId:"P",
      onOpen:()=>{},onBack:()=>{},toast:()=>{},renderFile:()=>null,
      mutate:async(action,payload) => { saved.push({action,payload}); return {ok:true}; }}));
    try {
      for (const video of videos) {
        const card = [...host.querySelectorAll(".pm-video")].find(c => c.querySelector("header b")?.textContent===video.id)!;
        assert.equal(card.querySelector(".video-aspect-value")?.textContent, video.aspect_ratio || blank);
        await click(await fromVideoMenu(card, zh?"编辑视频":"Edit video"));
        const dialog = host.querySelector("dialog[open]")!;
        const area = dialog.querySelector("[data-video-aspect]")!;
        const select = area.querySelector("select");
        if (video.aspect_source.startsWith("deseret")) {
          assert.ok(!select);
          assert.equal(area.querySelector(".video-aspect-value")?.textContent, video.aspect_ratio || blank);
          assert.ok(area.textContent?.includes(zh ? "来源：Deseret" : "Source: Deseret"));
          if (video.id==="U") assert.ok(area.textContent?.includes(zh ? "画幅待确认" : "Aspect ratio pending confirmation"));
        } else {
          assert.equal(select?.value,video.aspect_ratio);
          if (video.id==="C") {
            // 2026-11-28: the field reads title, select, then status. The select already shows the value, so it is not repeated.
            const [label, note] = [...area.children];
            assert.equal(label.tagName, "LABEL");
            assert.ok(label.textContent?.startsWith(zh ? "画幅" : "Aspect ratio"));
            assert.ok(label.contains(select));
            assert.equal(note?.textContent, zh ? "待确认" : "Pending confirmation");
            assert.equal(select?.getAttribute("aria-describedby"), note?.id);
            assert.equal(area.querySelector("[role=combobox]")?.getAttribute("aria-describedby"), note?.id);
            assert.equal(area.querySelector(".video-aspect-value"), null);
          }
          if (video.id==="B") assert.deepEqual([...select!.options].map(o=>o.value),["16:9","9:16","1:1","4:3","4:5","21:9"]);
        }
        const duration = dialog.querySelector<HTMLInputElement>("input[type=number]")!;
        assert.equal(duration.required,video.duration_seconds!==null);
        const name = dialog.querySelector<HTMLInputElement>("input[maxlength]")!;
        await React.act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value")!.set!.call(name,video.id+" new");
          name.dispatchEvent(new window.Event("input",{bubbles:true}));
        });
        await click(buttonIn(dialog,zh?"保存":"Save"));
        const request = saved.at(-1)!;
        assert.equal(request.action,"project.video.update");
        assert.deepEqual(request.payload, {videoId:video.id,expectedRevision:"5",name:video.id+" new",...(video.id==="B"?{aspectRatio:"9:16",durationSeconds:"60"}:{})});
      }
      await click(buttonIn(host,zh?"添加视频":"Add video"));
      const create = host.querySelector("dialog")!;
      // Iteration A (2026-12-10): a new video starts with one spec row (aspect ratio + duration → languages).
      assert.equal(create.querySelectorAll(".video-spec-row").length,1);
      assert.equal(create.querySelector<HTMLSelectElement>(".video-spec-row select")?.value,"16:9");
      assert.deepEqual([...create.querySelectorAll<HTMLOptionElement>(".video-spec-row select option")].map(o=>o.value),["16:9","9:16","1:1","4:3","4:5","21:9"]);
      assert.equal(create.querySelector<HTMLInputElement>(".video-spec-row input[type=number]")?.value,"60");
      await click(buttonIn(create,zh?"＋ 添加规格":"＋ Add spec"));
      assert.deepEqual([...create.querySelectorAll<HTMLSelectElement>(".video-spec-row select")].map(select=>select.value),["16:9","9:16"]);
    } finally { await close(); }
  });

  test(locale+" an older ratio of only spaces reads as not specified in the closed select", async () => {
    const video = {id:"W",name:"W",project_id:"P",revision:5,aspect_source:"pending",aspect_ratio:" \n ",duration_seconds:null};
    const {host,close} = await mount(React.createElement(Workspace,{refreshPlatform:async()=>platform,platform:{...platform,videos:[video]},locale,selectedProjectId:"P",
      onOpen:()=>{},onBack:()=>{},toast:()=>{},renderFile:()=>null,mutate:async()=>({ok:true})}));
    try {
      await click(await fromVideoMenu(host.querySelector(".pm-video")!, zh?"编辑视频":"Edit video"));
      const area = host.querySelector("dialog[open] [data-video-aspect]")!;
      assert.equal(area.querySelector(".select-value")?.textContent, blank);
      // The stored value is kept, so saving without a change sends no ratio.
      assert.equal(area.querySelector("select")?.value, " \n ");
    } finally { await close(); }
  });

  test(locale+" approved brief exposes visible blank formats, preserves literal text and required gaps",async () => {
    const fmt = {id:"fmt",kind:"text",binding:"project.distributionFormats",label:{enUS:"Formats",zhCN:"画幅"}};
    for (const [value, required, hidden] of [["",false,false],["",true,false],["private",false,true],[" <strong>Wide</strong>\n"+longValue,false,false]] as const) {
      const brief = {requirements:{definition:{groups:[{id:"requirements",fields:[{...fmt,required,...(hidden?{visibleWhen:{fieldId:"show",equalsValue:"yes"}}:{})}]}]}, answers:{fmt:value}}};
      const rows = producerBriefSections(brief,[],locale).flatMap(section=>section.rows);
      assert.equal(rows.length,hidden?0:1);
      if (hidden) continue;
      assert.equal(rows[0].value,value || blank);
      assert.equal(Boolean(rows[0].missingRequired),required);
      const {host,close} = await mount(React.createElement(Brief,{brief,files:[],locale,leadView:true}));
      try {
        assert.equal(host.querySelector("details dd")?.textContent,value || blank);
        assert.ok(!host.querySelector("details dd strong"));
      } finally { await close(); }
    }
  });

  test(locale+" AI deliverable displays an empty format without a publisher source",async () => {
    const { VideoAspect } = await import("../app/VideoAspect.tsx");
    const {host,close} = await mount(React.createElement(VideoAspect,{value:"",locale}));
    try { assert.equal(host.textContent,blank); } finally { await close(); }
  });
}
