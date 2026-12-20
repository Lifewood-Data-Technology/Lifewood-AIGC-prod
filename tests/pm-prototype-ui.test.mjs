import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import React,{act} from "react";
import {JSDOM} from "jsdom";
import {uiModule} from "./ui-module.mjs";
const dom=new JSDOM('<div id="root" class="app-shell"></div>',{url:"http://localhost:3102/"});
for(const key of ["window","document","Element","HTMLElement","HTMLInputElement","HTMLTextAreaElement","HTMLSelectElement","Event","CustomEvent","Node","FormData"])globalThis[key]=dom.window[key];
dom.window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};dom.window.HTMLDialogElement.prototype.close=function(){this.open=false;};
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const {createRoot}=await import("react-dom/client"),root=createRoot(document.getElementById("root"));
const {default:Workspace}=await import(await uiModule(new URL("../app/ProjectManagementWorkspace.tsx",import.meta.url)));
const project={id:"project-1",name:"Brand launch",project_code:"PRJ-HIDDEN",client_id:"client-1",client_name:"Fixture customer",sales_email:"sales@example.test",project_owner_email:"pm@example.test",workflow_status:"制作中",status:"制作中",due_date:"2099-09-30",specification:"Brand brief",revision:2};
const video={id:"video-1",project_id:project.id,name:"Launch film",duration_seconds:60,aspect_ratio:"16:9",revision:1};
const task={id:"task-1",project_id:project.id,video_id:video.id,video_name:video.name,project_name:project.name,language_code:"en-GB",status:"待分配",due_date:"2099-09-30",requirements:"Task brief",production_progress:0,revision:3};
const data={account:{email:"pm@example.test",name:"PM",access:"project"},permissions:{"projects.manage":true},projects:[project],clients:[{id:"client-1",name:"Fixture customer"}],videos:[video],languages:[task],team:[{name:"Sales A",email:"sales@example.test",access_group:"client"},{name:"Editor A",email:"editor@example.test",access_group:"production"},{name:"Reviewer A",email:"reviewer@example.test",access_group:"quality"}],checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],fileVersions:[],folders:[],audit:[],workflowStatuses:["待补充资料","待分配","制作中","待交付","已交付"]};
let mutations=[],opened="";
const base={platform:data,locale:"zh",refreshPlatform:async()=>data,onOpen:id=>{opened=id;},onBack(){},mutate:async(action,payload)=>{mutations.push({action,payload});return {ok:true};},toast(){},renderFile(){return React.createElement("button",{},"查看文件");}};
async function render(extra={}){await act(async()=>root.render(null));mutations=[];await act(async()=>root.render(React.createElement(Workspace,{...base,...extra})));}
const button=(text,scope=document)=>[...scope.querySelectorAll("button")].find(b=>b.textContent.trim()===text);
// 2026-12-18 (layout B): secondary row actions live in the 「更多」 menu; a button not on the row is looked for there.
async function menuButton(text,scope=document){
 for(const trigger of [...scope.querySelectorAll(".row-menu-trigger")]){
  await act(async()=>trigger.click());
  const found=button(text,document.querySelector(".floating-row-menu")??document);
  if(found)return found;
  await act(async()=>trigger.click());
 }
 return undefined;
}
async function click(text,scope=document){const target=button(text,scope)??await menuButton(text,scope);assert.ok(target,`Missing button: ${text}`);await act(async()=>target.click());}
const dialog=()=>[...document.querySelectorAll("dialog[open]")].at(-1);
async function moreFilters(){const toggle=document.querySelector(".pm-more-filters");assert.ok(toggle,"Missing more filters");if(toggle.getAttribute("aria-expanded")!=="true")await act(async()=>toggle.click());}
const pendingFeedback={id:"feedback-1",project_id:project.id,language_project_id:task.id,file_id:"final-v3",status:"Pending PM review",summary:"Shorten the ending",owner_name:"Sales A",created_at:"2026-10-24T01:00:00Z"};
async function changeDeadline(value) {
 const input=dialog().querySelector('input[type=date]');
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));});
}
for(const locale of ['zh','en']) test(`project date changes default to project only and preview explicit sync (${locale})`,async()=>{
 await render({locale});await click(locale==='zh'?'编辑项目':'Edit project');await changeDeadline('2099-10-20');
 const radios=dialog().querySelectorAll('input[type=radio]');assert.equal(radios.length,2);assert.equal(radios[0].checked,true);
 await click(locale==='zh'?'保存':'Save',dialog());assert.equal(mutations.at(-1).payload.dueDateSync,'project');assert.equal(mutations.at(-1).payload.dueDateReview,undefined);
 await render({locale});await click(locale==='zh'?'编辑项目':'Edit project');await changeDeadline('2099-10-20');
 await act(async()=>dialog().querySelectorAll('input[type=radio]')[1].click());
 assert.match(dialog().textContent,locale==='zh'?/会覆盖.*独立设置的日期/:/individual deadlines will be overwritten/);
 assert.match(dialog().textContent,/2099-09-30/);assert.match(dialog().textContent,/2099-10-20/);
 await click(locale==='zh'?'保存':'Save',dialog());assert.equal(mutations.at(-1).payload.dueDateSync,'unfinished');assert.match(mutations.at(-1).payload.dueDateReview,/^[a-f0-9]{64}$/);
});
test('date sync keeps its reviewed inventory until the user explicitly reviews changed targets',async()=>{
 const props={...base};await render();await click('编辑项目');await changeDeadline('2099-10-20');
 await act(async()=>dialog().querySelectorAll('input[type=radio]')[1].click());
 const updated={...data,languages:[{...task,status:'已交付',revision:4}]};
 await act(async()=>root.render(React.createElement(Workspace,{...props,platform:updated})));
 assert.equal(button('保存',dialog()).disabled,true);assert.match(dialog().textContent,/已变化/);
 await click('重新核对范围',dialog());assert.equal(button('保存',dialog()).disabled,false);assert.match(dialog().textContent,/0 个语言任务、0 个视频/);
 await click('保存',dialog());assert.equal(mutations.at(-1).payload.dueDateSync,'unfinished');
});
const feedbackData={...data,languages:[{...task,status:"待最终确认",rework_count:1,editor_email:"editor@example.test"}],customerFeedback:[pendingFeedback]};
for(const locale of ["zh","en"]) test(`pending customer revisions have a working project manager entry (${locale})`,async()=>{
 await render({locale,selectedProjectId:project.id,platform:feedbackData});
 await click(locale==="zh"?"审核客户修改":"Review customer revisions");
 assert.match(dialog().textContent,/Shorten the ending/);
 await click(locale==="zh"?"确认并下发修改":"Confirm and assign revision",dialog());
 assert.equal(mutations.length,0);
 assert.match(dialog().textContent,locale==="zh"?/这是第 2 次返修/:/Rework round 2/);
 assert.match(dialog().textContent,locale==="zh"?/返修 1 次/:/Rework rounds: 1/);
 assert.match(dialog().textContent,locale==="zh"?/至少选择一个/:/Select at least one/);
 const choices=dialog().querySelectorAll("fieldset input[type=checkbox]");
 assert.equal(choices.length,7);
 if(locale==="en") assert.doesNotMatch(choices[0].closest("fieldset").textContent,/[一-龥]|rework_reason/);
 await act(async()=>{choices[1].click();choices[6].click();});
 await click(locale==="zh"?"确认并下发修改":"Confirm and assign revision",dialog());
 assert.deepEqual(mutations,[{action:"project.customer_feedback.resolve",payload:{feedbackId:"feedback-1",outcome:"assign_revision",reworkReasons:"Quality Issue;Other",expectedRevision:"3"}}]);
 assert.equal(button(locale==="zh"?"确认并下发修改":"Confirm and assign revision",dialog()),undefined);
});
test("customer revision review returns details without an editor and preserves API errors",async()=>{
 await render({selectedProjectId:project.id,selectedLanguageId:task.id,platform:{...feedbackData,languages:[{...feedbackData.languages[0],editor_email:""}]},mutate:async()=>{throw Error("Feedback changed. Refresh to check.");}});
 assert.equal(button("确认并下发修改",dialog()).disabled,true);
 await click("退回销售补充",dialog());
 assert.match(dialog().querySelector('[role=alert]').textContent,/Feedback changed/);
 assert.match(dialog().textContent,/Shorten the ending/);
 assert.equal(button("退回销售补充",dialog()).disabled,false);
 await render({selectedProjectId:project.id,selectedLanguageId:task.id,platform:feedbackData});
 await click("退回销售补充",dialog());
 assert.equal(mutations[0].payload.outcome,"request_details");
});
for(const reason of ["owner","permission","role","status","resolved","missing"]) test(`customer revision actions are unavailable after ${reason} changes`,async()=>{
 const platform={...feedbackData,...(reason==="owner"?{projects:[{...project,project_owner_email:"other@example.test"}]}:reason==="permission"?{permissions:{}}:reason==="role"?{account:{...data.account,access:"client"}}:reason==="status"?{languages:[task]}:reason==="resolved"?{customerFeedback:[{...pendingFeedback,status:"Assigned for revision"}]}:{customerFeedback:[]})};
 await render({selectedProjectId:project.id,selectedLanguageId:task.id,platform});
 assert.equal(button("确认并下发修改"),undefined);assert.equal(button("退回销售补充"),undefined);assert.equal(mutations.length,0);
});
test("customer revision decisions serialize requests and keep rejected feedback retryable",async()=>{
 let release;const waiting=new Promise(resolve=>{release=resolve;});let count=0;
 await render({selectedProjectId:project.id,selectedLanguageId:task.id,platform:feedbackData,mutate:async()=>{count++;await waiting;return null;}});
 await act(async()=>dialog().querySelector("fieldset input").click());
 const assign=button("确认并下发修改",dialog()),details=button("退回销售补充",dialog());
 await act(async()=>{assign.click();details.click();assign.click();});assert.equal(count,1);assert.equal(details.disabled,true);
 await act(async()=>release());assert.equal(assign.disabled,false);assert.match(dialog().textContent,/Shorten the ending/);assert.ok(dialog().querySelector('[role=alert]'));
});
test("revocation removes an open review and a late response cannot affect another task",async()=>{
 let release;const waiting=new Promise(resolve=>{release=resolve;});let count=0;
 const props={...base,selectedProjectId:project.id,selectedLanguageId:task.id,platform:feedbackData,mutate:async()=>{count++;await waiting;return {ok:true};}};
 await render(props);await act(async()=>dialog().querySelector("fieldset input").click());const stale=button("确认并下发修改",dialog());await act(async()=>stale.click());
 await act(async()=>root.render(React.createElement(Workspace,{...props,platform:{...feedbackData,permissions:{}}})));
 assert.equal(button("确认并下发修改"),undefined);await act(async()=>stale.click());assert.equal(count,1);
 await act(async()=>root.render(React.createElement(Workspace,{...props,platform:{...feedbackData,languages:[{...feedbackData.languages[0],id:"task-2"}],customerFeedback:[{...pendingFeedback,id:"feedback-2",language_project_id:"task-2"}]},selectedLanguageId:"task-2"})));
 await act(async()=>release());assert.ok(button("确认并下发修改",dialog()));assert.doesNotMatch(dialog().textContent,/客户修改任务已下发剪辑师/);
});
test.after(async()=>{await act(async()=>root.unmount());dom.window.close();});
test("portfolio matches the prototype hierarchy and keeps sales, exports and statuses logically placed",async()=>{
 await render();assert.equal(document.querySelector(".pm-pulse"),null);assert.ok(document.querySelector(".data-list-toolbar"));assert.ok(document.querySelector('select[aria-label="项目范围"]'));assert.ok(document.querySelector(".pm-project-table"));assert.equal(document.querySelector(".project-summary"),null);assert.equal(document.querySelector(".project-prototype-drawer"),null);assert.equal(document.querySelector(".page-heading p"),null);assert.equal([...document.querySelectorAll("option")].some(option=>["待补充资料","待交付"].includes(option.value)),false);assert.match(document.querySelector(".pm-project-table tbody").textContent,/Fixture customer\s*Sales A/);assert.doesNotMatch(document.querySelector(".pm-project-table tbody").textContent,/PRJ-HIDDEN|PM/);assert.equal(button("导出所选"),undefined);assert.equal(button("取消选择"),undefined);const rowCheck=document.querySelector('.pm-project-table tbody input[type="checkbox"]');await act(async()=>rowCheck.click());assert.equal(button("导出所选").disabled,false);assert.ok(button("导出所选").closest(".data-list-result-actions"));await click("Brand launch");assert.equal(opened,project.id);
});
test("project list actions live in the page header", async () => {
 await render();
 const heading = document.querySelector(".page-heading");
 assert.ok(button("人员负载", heading)?.classList.contains("secondary-button"));
 assert.ok(button("新增项目", heading)?.classList.contains("primary-button"));
 const toolbar = document.querySelector(".data-list-toolbar");
 assert.equal(button("人员负载", toolbar), undefined);
 assert.equal(button("新增项目", toolbar), undefined);
 assert.equal(toolbar.querySelectorAll(".pm-list-filters-main > label").length, 4);
 await moreFilters();
 assert.equal(document.querySelectorAll(".pm-list-filters-more > label").length, 4, "Sales, priority and the two due dates; the HubSpot filter joins only when HubSpot is on");
});
test("project, video and language forms are distinct native dialogs",async()=>{
 await render();await click("新增项目");assert.equal(dialog().querySelector("h2").textContent,"新增项目");assert.deepEqual([...dialog().querySelectorAll(".project-form-steps li")].map(li=>li.textContent),["1基本信息","2需求与资料","3视频规划与确认"]);assert.equal(dialog().querySelectorAll("[data-form-step=\"0\"] select").length,2);await click("取消",dialog());assert.equal(dialog(),undefined);
 await render({selectedProjectId:project.id});assert.ok(document.querySelector(".pm-summary-band"));assert.ok(document.querySelector(".pm-task-table"));assert.equal(document.querySelector(".project-stage-map"),null);await click("编辑视频");assert.equal(dialog().querySelector("h2").textContent,"编辑视频");assert.ok(dialog().querySelector('input[type=number]'));assert.equal(dialog().querySelector('input[type=date]'),null,"Editing a video must not overwrite task deadlines");await click("取消",dialog());await click("添加语言版本");assert.equal(dialog().querySelector("h2").textContent,"新建语言版本");assert.equal(dialog().querySelectorAll('input[type=checkbox]').length,19,"Integrated language catalog retains R15 and Deseret options; R15 adds Cantonese, Spanish, Portuguese and Arabic; legacy region-less Arabic is not selectable");const languageNames=[...dialog().querySelectorAll('.pm-checks label')].map(label=>label.textContent);assert.deepEqual(languageNames.slice(0,2),["英语（美国）","英语（英国）"],"US English first, UK English explicitly labelled second");assert.equal(languageNames.includes("英语"),false);assert.equal(languageNames.some(name=>/未指定地区/.test(name)),false);assert.deepEqual(languageNames.filter(name=>["粤语","西班牙语","葡萄牙语","阿拉伯语"].includes(name)),["粤语","西班牙语","葡萄牙语","阿拉伯语"]);const languageChecks=dialog().querySelectorAll('.pm-checks input[type=checkbox]');assert.equal(languageChecks[1].disabled,true,"Existing languages (fixture task is en-GB) cannot be duplicated");assert.equal(languageChecks[0].disabled,false);
});
async function editField(field, value) {
 const prototype = Object.getPrototypeOf(field);
 await act(async () => {
   Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, value);
   field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
 });
}

async function prepareProject(files = []) {
 await click("新增项目");
 await click("下一步", dialog());
 assert.equal(dialog().querySelector("[aria-current=step]").textContent, "1基本信息");
 await editField(dialog().querySelector('[name=clientId]'), "client-1");
 await editField(dialog().querySelector('[name=name]'), "New film");
 await editField(dialog().querySelector('[name=dueDate]'), "2099-12-31");
 await editField(dialog().querySelector('[name=priority]'), "urgent");
 await click("下一步", dialog());
 await editField(dialog().querySelector('[name=requirements]'), "Customer brief");
 if (files.length) {
   const picker = dialog().querySelector('input[type=file]');
   Object.defineProperty(picker, "files", { configurable: true, value: files });
   await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
 }
 await click("下一步", dialog());
 assert.equal(dialog().querySelector("[aria-current=step]").textContent, "3视频规划与确认");
}

test("three-step creation requires an explicit language and persists project priority", async () => {
 await render();
 await prepareProject();
 const card = dialog().querySelector(".video-plan-card");
 const languages = [...card.querySelectorAll("input[type=checkbox]")];
 assert.ok(languages.length > 1 && languages.every(input => !input.checked));
 await click("确认创建项目", dialog());
 assert.equal(mutations.length, 0);
 await editField(card.querySelector("input"), "Launch video");
 await click("确认创建项目", dialog());
 assert.match(dialog().querySelector("[role=alert]").textContent, /至少一种语言/);
 assert.equal(mutations.length, 0);
 await act(async () => languages[0].click());
 await click("确认创建项目", dialog());
 assert.equal(dialog(), undefined);
 const [{action,payload}] = mutations;
 assert.equal(action, "project.create");
 assert.equal(payload.priority, "urgent");
 assert.equal(payload.requirements, "Customer brief");
 assert.equal(JSON.parse(payload.videos)[0].name, "Launch video");
 assert.deepEqual(JSON.parse(payload.languages), ["en-US"], "the first language choice is US English");});

test("step 1 shows the customer's sales owner in a read-only field aligned with the other inputs", async () => {
 await render({platform:{...data,clients:[{id:"client-1",name:"Fixture customer",owner_email:"sales@example.test"}]}});
 await click("新增项目");
 const owner = dialog().querySelector('[data-form-step="0"] label.project-form-owner > input');
 assert.ok(owner, "the sales owner is an input inside a label, like its neighbours");
 assert.equal(owner.closest("label").querySelector(":scope > span").textContent, "负责销售");
 assert.doesNotMatch(dialog().querySelector('[data-form-step="0"]').textContent, /只读/);
 assert.equal(owner.readOnly, true);
 assert.equal(owner.getAttribute("aria-readonly"), "true");
 assert.equal(owner.hasAttribute("name"), false);
 assert.equal(owner.required, false);
 assert.equal(owner.value, "");
 assert.equal(owner.placeholder, "选择客户后显示");
 assert.equal(owner.closest("label").querySelector("small").textContent, "沿用该客户已指定的负责销售。");
 await editField(dialog().querySelector('[name=clientId]'), "client-1");
 assert.equal(owner.value, "Sales A");
 assert.equal([...new FormData(dialog().querySelector("form")).values()].includes("Sales A"), false);
 assert.equal(dialog().querySelector('[name=clientId]').required, true, "customer stays required");
});

test("closing an unfinished creation keeps the draft until discard is confirmed", async () => {
 const originalConfirm = window.confirm;
 try {
   await render();
   await prepareProject();
   window.confirm = () => false;
   await click("取消", dialog());
   assert.equal(dialog().querySelector('[name=name]').value, "New film");
   window.confirm = () => true;
   await click("取消", dialog());
   assert.equal(dialog(), undefined);
   assert.equal(mutations.length, 0);
 } finally { window.confirm = originalConfirm; }
});

test("deferring video planning preserves the draft and creates a project without videos", async () => {
 await render({platform:{...data, videos:[], languages:[]}});
 assert.match(document.querySelector(".pm-project-table tbody").textContent, /待规划视频/);
 await prepareProject();
 const toggle = dialog().querySelector(".project-planning-toggle input");
 assert.equal(toggle.checked, false);
 await editField(dialog().querySelector(".video-plan-card input"), "Keep draft");
 await act(async () => toggle.click());
 assert.equal(dialog().querySelector(".video-plan-card"), null);
 await act(async () => toggle.click());
 assert.equal(dialog().querySelector(".video-plan-card input").value, "Keep draft");
 await act(async () => toggle.click());
 await click("确认创建项目", dialog());
 assert.equal(mutations.length, 1);
 const {payload} = mutations[0];
 assert.deepEqual([payload.planningOnly,payload.priority,payload.requirements,payload.videos,payload.languages], ["true","urgent","Customer brief","[]","[]"]);
 await render({platform:{...data,languages:[]}});
 assert.match(document.querySelector(".pm-project-table tbody").textContent, /待添加语言版本/);
});

test("document retries upload only failed files against the original request", async () => {
 const originalFetch = globalThis.fetch, uploads = [];
 let attempts = 0;
 globalThis.fetch = async (url, init) => {
   assert.equal(String(url), "/api/request-documents");
   const name = init.body.get("file").name;
   uploads.push([init.body.get("requestId"), name]);
   const failed = name === "two.txt" && attempts++ === 0;
   return Response.json(failed ? {error:"Temporary failure"} : {ok:true,id:name}, {status:failed ? 503 : 200});
 };
 try {
   await render({mutate:async(action,payload)=>{mutations.push({action,payload});return {requestId:"new-request"};}});
   await prepareProject(["one.txt","two.txt"].map(name=>new dom.window.File(["Brief"],name,{type:"text/plain"})));
   await act(async()=>dialog().querySelector(".project-planning-toggle input").click());
   await click("确认创建项目",dialog());
   assert.match(dialog().querySelector("[role=alert]").textContent,/已上传 1 份文档，1 份上传失败.*two.txt/);
   await click("重试失败文档",dialog());
   assert.deepEqual(uploads,[["new-request","one.txt"],["new-request","two.txt"],["new-request","two.txt"]]);
   assert.equal(mutations.length,1);
   assert.match(document.querySelector(".pm-feedback").textContent,/2 份文档已上传/);
 } finally { globalThis.fetch = originalFetch; }
});

test("legacy material status is normalized in the visible list and sales filter uses the sales account",async()=>{
 await render({platform:{...data,projects:[{...project,workflow_status:"待补充资料",status:"待补充资料"}]}});
 assert.equal(document.querySelector('.pm-status').textContent,"待分配");
 await moreFilters();const sales=document.querySelector('select[aria-label="销售负责人筛选"]');
 assert.ok(sales);assert.equal(sales.closest("label").querySelector(":scope > span").textContent,"销售负责人");assert.equal(sales.options[0].text,"全部");
 assert.equal(sales.options[1].value,"sales@example.test");
 await act(async()=>{sales.value="sales@example.test";sales.dispatchEvent(new Event("change",{bubbles:true}));});
 assert.equal(document.querySelectorAll('.pm-project-table tbody tr').length,1);
});
test("language save uses a compact in-page confirmation instead of the global result modal",async()=>{
 await render({selectedProjectId:project.id});await click("添加语言版本");const choices=dialog().querySelectorAll('input[type="checkbox"]');await act(async()=>choices[0].click());await act(async()=>dialog().querySelector("form").requestSubmit());assert.equal(dialog(),undefined);assert.match(document.querySelector(".pm-feedback").textContent,/配置已保存/);assert.equal(document.querySelector(".operation-dialog"),null);
});
test("project forms retain their input and display the exact API error inline",async()=>{
 await render({selectedProjectId:project.id,mutate:async()=>{throw new Error("请填写今天或之后的有效截止日期。");}});
 await click("添加语言版本");
 await act(async()=>dialog().querySelectorAll('input[type=checkbox]')[0].click());
 await act(async()=>dialog().querySelector('form').requestSubmit());
 assert.equal(document.querySelectorAll('dialog[open]').length,1);
 assert.match(dialog().querySelector('[role=alert]').textContent,/请填写今天或之后的有效截止日期/);
 assert.equal(dialog().querySelectorAll('input[type=checkbox]:checked').length,1);
});
test("sales display uses the project account name when sales is absent from the team directory",async()=>{
 await render({platform:{...data,team:[],projects:[{...project,sales_name:"Sofia Rahman"}]}});
 await moreFilters();assert.equal(document.querySelector('select[aria-label="销售负责人筛选"]').options[1].text,"Sofia Rahman");
 assert.match(document.querySelector('.pm-project-table').textContent,/Sofia Rahman/);
 assert.doesNotMatch(document.querySelector('.pm-project-table').textContent,/@example/);
});
test("language bulk controls appear with a selection in the same toolbar",async()=>{
 await render({selectedProjectId:project.id});
 const toolbar=document.querySelector('.pm-video-toolbar');
 assert.ok(toolbar);assert.equal(button("批量分配 / 调度"),undefined);
 await act(async()=>document.querySelector('.pm-task-table input[type=checkbox]').click());
 assert.equal(document.querySelector('.pm-video-toolbar'),toolbar);
 assert.equal(button("批量分配 / 调度").disabled,false);
 assert.equal(button("批量分配 / 调度").closest('.pm-video-toolbar'),toolbar);
 assert.equal(document.querySelector('.pm-selection'),null);
});
test("task detail exposes client review alongside all existing subviews and daily report revisions",async()=>{
 const reports=[{id:"r1",language_project_id:task.id,version_number:1,production_progress:10,completed_work:"Original work",created_at:"2026-09-19T01:00:00Z"},{id:"r2",language_project_id:task.id,version_number:2,production_progress:20,completed_work:"Updated work",created_at:"2026-09-19T02:00:00Z"}];
 await render({selectedProjectId:project.id,platform:{...data,checkpoints:reports}});await click("跟踪进度");assert.deepEqual([...dialog().querySelectorAll('[role=tab]')].map(node=>node.textContent),["概览","客户审片与讨论","制作流程","工作日报","任务文件","人员与交接记录"]);await click("工作日报",dialog());assert.match(dialog().textContent,/Updated work/);assert.match(dialog().querySelector("summary").textContent,/1 次历史修订/);await click("任务文件",dialog());assert.match(dialog().textContent,/日报与交接附件/);await click("人员与交接记录",dialog());assert.match(dialog().textContent,/暂无人员或交接记录/);await click("编辑版本信息",dialog());assert.equal(dialog().querySelector("h2").textContent,"编辑语言版本");assert.equal(dialog().querySelectorAll('input[type=checkbox]').length,0,"Task language identity is not editable");
});
test("initial assignment has no handover form and confirms role-specific atomic payload",async()=>{
 await render({selectedProjectId:project.id});await click("分配人员");assert.equal(dialog().querySelectorAll("textarea").length,0);const selects=dialog().querySelectorAll("select");await act(async()=>{selects[0].value="editor@example.test";selects[0].dispatchEvent(new Event("change",{bubbles:true}));});assert.equal(button("下一步：确认安排",dialog()),undefined,"a first assignment has no separate confirmation step");await click("确认分配并生效",dialog());assert.equal(mutations.length,1);assert.equal(mutations[0].action,"project.schedule");assert.equal(JSON.parse(mutations[0].payload.assignments)[0].role,"editor");assert.equal(JSON.parse(mutations[0].payload.assignments)[0].reason??"","");assert.deepEqual(JSON.parse(mutations[0].payload.targets),[{id:task.id,revision:3}]);
});
test("reassignment requires notes and shows immediate-effect confirmation",async()=>{
 await render({selectedProjectId:project.id,platform:{...data,languages:[{...task,editor_email:"former@example.test"}]}});await click("人员调度");await chooseRole(0,"editor@example.test");assert.equal(dialog().querySelectorAll("textarea[required]").length,2);assert.match(dialog().textContent,/确认后立即生效/);assert.match(dialog().textContent,/关联现有日报/);
});
test("team workload drills down to tasks; closed tasks cannot be assigned",async()=>{
 await render({platform:{...data,languages:[{...task,editor_email:"editor@example.test",status:"制作中"},{...task,id:"task-waiting",editor_email:"editor@example.test"}]}});await click("人员负载");const editorRow=[...dialog().querySelectorAll("tbody tr")].find(row=>/剪辑师/.test(row.textContent));assert.deepEqual([...editorRow.querySelectorAll("td")].slice(2,4).map(cell=>cell.textContent),["1","2"]);await click("查看明细",dialog());assert.deepEqual([...dialog().querySelectorAll(".pm-workload-group")].map(group=>[group.querySelector("summary").textContent,group.open]),[["待本人处理 1",true],["等待安排与资料 1",false]]);assert.equal(dialog().querySelectorAll(".pm-record").length,2);assert.match(dialog().textContent,/Launch film/);await click("查看语言版本",dialog());assert.deepEqual([...dialog().querySelectorAll('[role=tab]')].map(node=>node.textContent),["概览","客户审片与讨论","制作流程","工作日报","任务文件","人员与交接记录"]);
 await render({selectedProjectId:project.id,platform:{...data,languages:[{...task,status:"已交付"}]}});assert.equal((await menuButton("分配人员")).disabled,true);
});
test("route changes dismiss the old task dialogs without discarding list filters",async()=>{
 await render({selectedProjectId:project.id});await click("跟踪进度");assert.ok(dialog());
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:""})));
 assert.equal(dialog(),undefined);assert.ok(document.querySelector(".pm-project-table"));
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:project.id,selectedLanguageId:task.id})));
 assert.equal(dialog().querySelector("h2").textContent,"Launch film · 英语（英国）");
});
test("modal geometry and scroll reservation remain scoped to project management",async()=>{
 const css=await readFile(new URL("../app/pm-workspace.css",import.meta.url),"utf8");
 assert.match(css,/html:has\(\.pm-workspace\)\s*\{\s*scrollbar-gutter:stable/);
 assert.match(css,/dialog\.pm-modal\s*\{[^}]*position:fixed[^}]*height:min\(42.5rem,90dvh\)[^}]*max-height:90dvh/);
 assert.match(css,/\.pm-modal-body\s*\{[^}]*min-height:0[^}]*overflow:auto[^}]*scrollbar-gutter:stable/);
 for(const tone of ["warn","active","review","customer","confirm","ok","bad"])assert.match(css,new RegExp(`\\.pm-status-${tone}\\s*\\{`));
 assert.doesNotMatch(css,/(?:^|\n)(?:aside|\.sidebar|\.app-shell)\s*\{/);
});
test("English project controls preserve the same independent workflows",async()=>{
 await render({locale:"en"});assert.equal(document.querySelector("h1").textContent,"Project management");
 await click("Create project");assert.equal(dialog().querySelector("h2").textContent,"Create project");await click("Cancel",dialog());
 await render({locale:"en",selectedProjectId:project.id});await click("Track progress");
 assert.deepEqual([...dialog().querySelectorAll('[role=tab]')].map(node=>node.textContent),["Overview","Client review and discussion","Production workflow","Daily reports","Task files","Assignment & handovers"]);
});
test("role choice distinguishes unassigned editor from assigned reviewer without a default",async()=>{
 await render({selectedProjectId:project.id,platform:{...data,team:[...data.team,{name:"Replacement",email:"replacement@example.test",access_group:"quality"}],languages:[{...task,reviewer_email:"reviewer@example.test"}]}});
 await click("分配人员");
 assert.ok(dialog().querySelector("form"));
 assert.equal(dialog().querySelector("h2").textContent,"人员安排");
 assert.equal(dialog().querySelectorAll("select").length,2);
 assert.deepEqual([...dialog().querySelectorAll("select")].map(select=>select.value),["",""]);
 assert.match(dialog().querySelector(".pm-targets").textContent,/Reviewer A/);
 await chooseRole(0,"editor@example.test");
 assert.equal(dialog().querySelectorAll("textarea").length,0);
 await chooseRole(1,"replacement@example.test");
 assert.equal(dialog().querySelectorAll("textarea[required]").length,2);
 assert.match(dialog().querySelector("textarea").placeholder,/质检员/);
 assert.doesNotMatch(dialog().querySelector("textarea").placeholder,/剪辑师/);
 assert.equal(dialog().querySelector("h2").textContent,"人员安排");
});
test("mixed batch explicitly separates initial assignments and replacements",async()=>{
 await render({selectedProjectId:project.id,platform:{...data,languages:[task,{...task,id:"task-2",editor_email:"former@example.test"}]}});
 for(const checkbox of document.querySelectorAll(".pm-task-table input[type=checkbox]"))await act(async()=>checkbox.click());
 await click("批量分配 / 调度");
 assert.match(dialog().querySelector("fieldset").textContent,/首次分配 1 项 · 更换 1 项/);
 await chooseRole(0,"editor@example.test");
 assert.match(dialog().textContent,/原因和交接说明仅用于更换人员的任务/);
});
test("legacy ready-to-deliver projects display and filter as final confirmation without delivery",async()=>{
 await render({platform:{...data,workflowStatuses:[...data.workflowStatuses,"待最终确认"],projects:[{...project,workflow_status:"待交付"}]}});
 assert.equal(document.querySelector(".pm-status").textContent,"待最终确认");
 const filter=document.querySelector('select[aria-label="项目状态筛选"]');
 // The current vocabulary already offers final confirmation, never legacy ready.
 assert.equal([...filter.options].some(option=>option.value==="待交付"),false);
 await act(async()=>{filter.value="待最终确认";filter.dispatchEvent(new Event("change",{bubbles:true}));});
 assert.equal(document.querySelectorAll(".pm-project-table tbody tr").length,1);
});

for (const locale of ["zh", "en"]) test(`project scope replaces portfolio cards without adding list tabs (${locale})`, async () => {
 const projects=Array.from({length:11},(_,index)=>({...project,id:`project-${index}`,name:`Project ${index}`,due_date:index===0?'2000-01-01':'2099-09-30'}));
 const tasks=projects.map((p,index)=>({...task,id:`task-${index}`,project_id:p.id,status:index===1?'待质检':index===2?'制作中':'待分配'}));
 await render({locale,platform:{...data,projects,languages:tasks}});
 const scope=document.querySelector(`select[aria-label="${locale==='zh'?'项目范围':'Project scope'}"]`);
 assert.deepEqual([...scope.options].map(option=>option.value),['all','overdue','qc','week','making']);
 assert.equal(document.querySelector('.pm-pulse'),null);assert.equal(document.querySelector('[role=tablist]'),null);
 assert.equal(document.querySelectorAll('.pm-project-table tbody tr').length,8,'existing eight-per-page default must not change');
 for(const [value,title] of [['overdue','Project 0'],['qc','Project 1'],['making','Project 2']]) {
  await act(async()=>{scope.value=value;scope.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(document.querySelectorAll('.pm-project-table tbody tr').length,1);
  assert.match(document.querySelector('.pm-project-table tbody').textContent,new RegExp(title));
 }
 await click(locale==='zh'?'重置筛选':'Reset filters');assert.equal(scope.value,'all');assert.equal(document.querySelectorAll('.pm-project-table tbody tr').length,8);
});

test('project selection mounts only the bulk actions and preserves the toolbar',async()=>{
 await render();const container=document.querySelector('.data-list'),toolbar=document.querySelector('.data-list-toolbar'),table=document.querySelector('.pm-project-table');
 const exportAll=button('导出 CSV');const summary=container.querySelector('.data-list-summary');
 assert.equal(button('导出所选'),undefined);assert.equal(button('取消选择'),undefined);
 await act(async()=>document.querySelector('.pm-project-table tbody input[type=checkbox]').click());
 assert.equal(document.querySelector('.data-list'),container);assert.equal(document.querySelector('.data-list-toolbar'),toolbar);assert.equal(document.querySelector('.pm-project-table'),table);assert.equal(container.querySelector('.data-list-summary'),summary);
 assert.equal(button('导出 CSV'),exportAll);assert.ok(button('导出所选'));assert.ok(button('取消选择'));assert.match(summary.textContent,/已选 1 项/);
 await click('取消选择');assert.equal(button('导出所选'),undefined);assert.equal(button('取消选择'),undefined);assert.match(summary.textContent,/已选 0 项/);
 assert.equal(document.querySelector('.pm-selection'),null);
});

test('project refresh removes deleted or revoked selections without selecting them again on reappearance', async () => {
 const second={...project,id:'project-other',name:'Second project'};
 await render({platform:{...data,projects:[project,second]}});
 await act(async()=>document.querySelector('.pm-project-table thead input[type=checkbox]').click());
 assert.match(document.querySelector('.data-list-summary').textContent,/已选 2 项/);
 const toolbar=document.querySelector('.data-list-toolbar');
 await act(async()=>root.render(React.createElement(Workspace,{...base,platform:{...data,projects:[project]}})));
 assert.equal(document.querySelector('.data-list-toolbar'),toolbar);
 assert.match(document.querySelector('.data-list-summary').textContent,/已选 1 项/);
 assert.equal(document.querySelector('.pm-project-table tbody input[type=checkbox]').checked,true);
 await act(async()=>root.render(React.createElement(Workspace,{...base,platform:{...data,projects:[]}})));
 assert.match(document.querySelector('.data-list-summary').textContent,/已选 0 项/);
 assert.equal(button('导出所选'),undefined);assert.equal(button('取消选择'),undefined);
 assert.doesNotMatch(document.querySelector('.pm-project-table').textContent,/Brand launch|Second project/);
 await act(async()=>root.render(React.createElement(Workspace,{...base,platform:{...data,projects:[project,second]}})));
 assert.equal([...document.querySelectorAll('.pm-project-table input[type=checkbox]')].some(input=>input.checked),false);
 assert.equal(button('导出所选'),undefined);assert.equal(button('取消选择'),undefined);
});

for(const locale of ['zh','en'])test(`missing or invalid deadlines are not overdue and sort after dated projects (${locale})`,async()=>{
 const projects=[
  {...project,id:'missing',name:'Missing date',due_date:null},
  {...project,id:'future',name:'Future date',due_date:'2099-09-30'},
  {...project,id:'empty',name:'Empty date',due_date:''},
  {...project,id:'past',name:'Past date',due_date:'2000-01-01'},
  {...project,id:'invalid',name:'Invalid date',due_date:'2026-02-30'},
  {...project,id:'closed',name:'Closed date',due_date:'2000-01-02',workflow_status:'已交付'},
 ];
 await render({locale,platform:{...data,projects}});
 const rowNames=()=>[...document.querySelectorAll('.pm-project-table tbody .pm-project-name')].map(node=>node.textContent);
 assert.deepEqual(rowNames(),['Past date','Closed date','Future date','Missing date','Empty date','Invalid date']);
 assert.equal(document.querySelectorAll('.pm-overdue-row').length,1);
 for(const name of ['Missing date','Empty date','Invalid date']){
  const row=[...document.querySelectorAll('.pm-project-table tbody tr')].find(node=>node.textContent.includes(name));
  assert.equal(row.classList.contains('pm-overdue-row'),false);assert.equal(row.querySelector('td:nth-child(6)').classList.contains('pm-danger'),false);
  assert.match(row.querySelector('td:nth-child(6)').textContent,/—/);
 }
 const sort=document.querySelector(`select[aria-label="${locale==='zh'?'排序':'Sort'}"]`);
 await act(async()=>{sort.value='due-desc';sort.dispatchEvent(new Event('change',{bubbles:true}));});
 assert.deepEqual(rowNames(),['Future date','Closed date','Past date','Missing date','Empty date','Invalid date']);
 const scope=document.querySelector(`select[aria-label="${locale==='zh'?'项目范围':'Project scope'}"]`);
 await act(async()=>{scope.value='overdue';scope.dispatchEvent(new Event('change',{bubbles:true}));});
 assert.deepEqual(rowNames(),['Past date']);
 await click(locale==='zh'?'重置筛选':'Reset filters');
 await moreFilters();const to=document.querySelector(`input[aria-label="${locale==='zh'?'截止结束':'Due to'}"]`);
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(to,'2001-01-01');to.dispatchEvent(new Event('input',{bubbles:true}));});
 assert.deepEqual(rowNames(),['Past date','Closed date'],'A date range excludes entries without a real date');
 assert.equal(projects[0].due_date,null);assert.equal(projects[4].due_date,'2026-02-30','Display fixes do not rewrite history');
});

test('missing language deadline is displayed without a false overdue warning',async()=>{
 await render({selectedProjectId:project.id,platform:{...data,projects:[{...project,due_date:null}],languages:[{...task,due_date:null}]}});
 assert.match(document.querySelector('.pm-summary-band').textContent,/项目截止 —/);
 const cell=document.querySelector('.pm-task-table tbody td:nth-child(6)');assert.equal(cell.textContent,'—');assert.equal(cell.classList.contains('pm-danger'),false);
});

async function openMaintenance(kind) {
 if(kind==='config'){await click('编辑项目');return;}
 if(kind==='assignment'){
  await click('分配人员');
  const select=dialog().querySelector('select');await act(async()=>{select.value='editor@example.test';select.dispatchEvent(new Event('change',{bubbles:true}));});return;
 }
 await click('跟踪进度');await click('暂停 / 终止',dialog());
 const reason=dialog().querySelector('textarea');await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(reason,'Synthetic reason');reason.dispatchEvent(new Event('input',{bubbles:true}));});
}
async function submitMaintenance(kind) {
 if(kind==='assignment')await click('确认分配并生效',dialog());
 else await act(async()=>dialog().querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
}
for(const kind of ['config','assignment','lifecycle'])for(const failure of ['permission','project','account'])test(`${kind} dialog closes on ${failure} loss and cannot reappear or submit stale data`,async()=>{
 await render({selectedProjectId:project.id});await openMaintenance(kind);assert.ok(dialog());
 const revoked={...data,...(failure==='permission'?{permissions:{'projects.manage':false}}:failure==='project'?{projects:[]}:{account:{...data.account,email:'another@example.test'}})};
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:project.id,platform:revoked})));
 assert.equal(Boolean(dialog()),false);assert.equal(Boolean(document.querySelector('.pm-modal')),false);assert.equal(mutations.length,0);
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:project.id})));
 assert.equal(Boolean(dialog()),false,'Restored access must not resurrect the old maintenance form');assert.equal(mutations.length,0);
});
for(const kind of ['assignment','lifecycle'])test(`${kind} dialog closes when its language task disappears`,async()=>{
 await render({selectedProjectId:project.id});await openMaintenance(kind);
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:project.id,platform:{...data,languages:[]}})));
 assert.equal(Boolean(dialog()),false);assert.equal(mutations.length,0);
});
for(const kind of ['video','language'])test(`${kind} configuration closes when its target is removed`,async()=>{
 await render({selectedProjectId:project.id});
 if(kind==='video')await click('编辑视频');else{await click('跟踪进度');await click('编辑版本信息',dialog());}
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:project.id,platform:{...data,...(kind==='video'?{videos:[]}:{languages:[]})}})));
 assert.equal(Boolean(dialog()),false);assert.equal(mutations.length,0);
});
test('new project configuration closes when create capability is revoked',async()=>{
 await render();await click('新增项目');
 await act(async()=>root.render(React.createElement(Workspace,{...base,platform:{...data,permissions:{'projects.manage':false}}})));
 assert.equal(Boolean(dialog()),false);assert.equal(mutations.length,0);
});
for(const kind of ['config','assignment','lifecycle'])test(`${kind} late success cannot close another project form or show its saved notice`,async()=>{
 let resolve;const mutate=async(action,payload)=>{mutations.push({action,payload});return new Promise(done=>{resolve=done;});};
 await render({selectedProjectId:project.id,mutate});await openMaintenance(kind);await submitMaintenance(kind);assert.equal(mutations.length,1);
 const nextProject={...project,id:'next-project',name:'Next project'},nextVideo={...video,id:'next-video',project_id:nextProject.id},nextTask={...task,id:'next-task',project_id:nextProject.id,project_name:nextProject.name,video_id:nextVideo.id};
 const nextData={...data,projects:[nextProject],videos:[nextVideo],languages:[nextTask]};
 await act(async()=>root.render(React.createElement(Workspace,{...base,mutate,selectedProjectId:nextProject.id,platform:nextData})));
 await openMaintenance(kind);const nextDialog=dialog();assert.ok(nextDialog);
 await act(async()=>resolve({ok:true}));assert.equal(dialog()===nextDialog,true);assert.equal(document.querySelector('.pm-feedback'),null);assert.equal(mutations.length,1);
});
test('revocation during language creation stops the remaining batch and ignores the late success',async()=>{
 let resolve;const mutate=async(action,payload)=>{mutations.push({action,payload});return new Promise(done=>{resolve=done;});};
 await render({selectedProjectId:project.id,mutate});await click('添加语言版本');
 const choices=dialog().querySelectorAll('input[type=checkbox]');await act(async()=>{choices[1].click();choices[2].click();});
 await act(async()=>dialog().querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.equal(mutations.length,1);
 await act(async()=>root.render(React.createElement(Workspace,{...base,mutate,selectedProjectId:project.id,platform:{...data,permissions:{'projects.manage':false}}})));
 assert.equal(Boolean(dialog()),false);await act(async()=>resolve({ok:true}));assert.equal(mutations.length,1);assert.equal(document.querySelector('.pm-feedback'),null);
});
test('ordinary authorized data refresh keeps the open project input and original concurrency version',async()=>{
 await render({selectedProjectId:project.id});await click('编辑项目');const form=dialog().querySelector('form'),input=form.querySelector('input');
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'My unsaved project');input.dispatchEvent(new Event('input',{bubbles:true}));});
 await act(async()=>root.render(React.createElement(Workspace,{...base,selectedProjectId:project.id,platform:{...data,projects:[{...project,name:'New server name',revision:9}]}})));
 assert.equal(dialog().querySelector('form')===form,true);assert.equal(input.value,'My unsaved project');
 await act(async()=>form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.equal(mutations[0].payload.expectedRevision,String(project.revision));
});

test('permanent project deletion is offered only to its current authorized project manager', async () => {
 for(const patch of [
  {account:{...data.account,access:'client'}},
  {permissions:{'projects.manage':false}},
  {projects:[{...project,project_owner_email:'another@example.test'}]},
  {projects:[{...project,project_owner_email:''}]},
 ]) {
  await render({platform:{...data,...patch}});
  // 2026-12-18: 「编辑项目」 shares the 「更多」 menu now, so the menu may exist; deletion must still be absent.
  assert.equal(await menuButton('永久删除项目…')===undefined,true);
 }
 const previousFetch=globalThis.fetch; const requests=[];
 globalThis.fetch=async(url,init={})=>{requests.push({url,method:init.method||'GET'});return Response.json({code:'PROJECT_HISTORY_PROTECTED'},{status:409});};
 try {
  for(const selectedProjectId of ['',project.id]) {
   await render({selectedProjectId});
   await click('更多');await click('永久删除项目…');
   assert.ok(requests.at(-1).url.includes(`kind=project&id=${project.id}`));
   assert.equal(requests.at(-1).method,'GET');
   // Rule change 2026-10-29: protection now means delivered or archived; the old text said "formal history".
   assert.match(dialog().textContent,/项目已成功交付或已归档，正式历史受保护，不能永久删除/);
   assert.equal(button('确认永久删除',dialog()).disabled,true);
   assert.equal(requests.some(request=>request.method!=='GET'),false);
   await click('关闭',dialog());assert.equal(dialog(),undefined);
  }
 } finally {globalThis.fetch=previousFetch;}
});

test('confirmed project cleanup clears selection and calls refresh only after completed receipt', async () => {
 const previousFetch=globalThis.fetch;let refreshed=0,backed=0,posts=0;
 const summary={projects:1,tasks:1,files:0,objects:0,retainedObjects:0,reports:0,quality:0,deliveries:0,handovers:0,records:2};
 globalThis.fetch=async(url,init={})=>{
  if(init.method==='POST'){posts++;const payload=JSON.parse(init.body);return Response.json({id:payload.submissionId,target:{kind:'project',id:project.id},state:'complete',completedObjects:0,totalObjects:0,summary});}
  return Response.json({target:{kind:'project',id:project.id},name:project.name,revision:2,previewHash:'a'.repeat(64),summary,available:true});
 };
 try {
  await render({onProjectDeleted:()=>{refreshed++;},onBack:()=>{backed++;}});
  await act(async()=>document.querySelector('.pm-project-table tbody input[type=checkbox]').click());
  await click('更多');await click('永久删除项目…');
  assert.equal(button('确认永久删除',dialog()).disabled,true);assert.equal(refreshed,0);assert.equal(posts,0);
  const input=dialog().querySelector('input');
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,project.name);input.dispatchEvent(new Event('input',{bubbles:true}));});
  await click('确认永久删除',dialog());
  assert.equal(posts,1);assert.equal(refreshed,1);assert.equal(backed,0);assert.equal(dialog(),undefined);
  assert.equal(button('导出所选'),undefined);assert.equal(button('取消选择'),undefined);
 } finally {globalThis.fetch=previousFetch;}
});

test('returning from a file view restores the PM project filter and page', async () => {
 const projects=Array.from({length:12},(_,index)=>({...project,id:'pm-project-'+index,name:'Campaign '+index}));
 let location;
 const props={platform:{...data,projects},onListLocation:value=>{location=value;}};
 await render(props);
 const search=document.querySelector('input[aria-label="搜索项目"]');
 await act(async()=>{
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'Campaign');
  search.dispatchEvent(new Event('input',{bubbles:true}));
 });
 await click('下一页');
 assert.equal(location.page,2);
 const selected=document.querySelector('.pm-project-table tbody input[type=checkbox]');
 const label=selected.getAttribute('aria-label');
 await act(async()=>selected.click());
 assert.equal(location.projectsSelected.length,1);
 await render({...props,listLocation:location});
 assert.equal(document.querySelector('input[aria-label="搜索项目"]').value,'Campaign');
 assert.equal(document.querySelectorAll('.pm-project-table tbody tr').length,4);
 assert.ok([...document.querySelectorAll('.pm-project-table tbody input[type=checkbox]')].some(box=>box.checked && box.getAttribute('aria-label')===label));
 assert.equal(button('下一页').disabled,true);
});

test('project filtering remains immediate and CSV export retains filtered versus selected scope',async()=>{
 let exported;const originalCreate=URL.createObjectURL,originalRevoke=URL.revokeObjectURL;
 URL.createObjectURL=blob=>{exported=blob;return 'blob:isolated-project-export';};URL.revokeObjectURL=()=>{};
 const originalClick=dom.window.HTMLAnchorElement.prototype.click;dom.window.HTMLAnchorElement.prototype.click=()=>{};
 try {
  const second={...project,id:'project-other',name:'Different project'};
  await render({platform:{...data,projects:[project,second],languages:[task,{...task,id:'task-other',project_id:second.id}]}});
  const search=document.querySelector('input[aria-label="搜索项目"]');
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'Brand');search.dispatchEvent(new Event('input',{bubbles:true}));});
  assert.equal(document.querySelectorAll('.pm-project-table tbody tr').length,1);
  await click('导出 CSV');assert.match(await exported.text(),/Brand launch/);assert.doesNotMatch(await exported.text(),/Different project/);
  await click('重置筛选');await act(async()=>document.querySelector('.pm-project-table tbody input[type=checkbox]').click());
  await click('导出所选');assert.match(await exported.text(),/Brand launch/);assert.doesNotMatch(await exported.text(),/Different project/);
 } finally {URL.createObjectURL=originalCreate;URL.revokeObjectURL=originalRevoke;dom.window.HTMLAnchorElement.prototype.click=originalClick;}
});

test('active permanent deletion survives platform removal and refresh recovery denies revoked authority',async()=>{
 const {DraftOwner}=await import(await uiModule(new URL('../app/useLocalDraft.tsx',import.meta.url)));
 const previousFetch=globalThis.fetch,owner=data.account.email;window.localStorage.clear();let attempt,resumeResolve,refreshed=0;const calls=[];
 const summary={projects:1,tasks:1,files:0,objects:1,retainedObjects:0,reports:0,quality:0,deliveries:0,handovers:0,records:2};
 const job=state=>({id:attempt.submissionId,target:{kind:'project',id:project.id},state,completedObjects:0,totalObjects:1,summary});
 globalThis.fetch=async(url,init={})=>{const body=init.body?JSON.parse(init.body):null;calls.push({url,body});if(body?.operation==='start'){attempt=body;return Response.json(job('pending'));}if(body?.operation==='resume')return new Promise(resolve=>{resumeResolve=resolve;});if(url.includes('?job='))return Response.json(job('running'));return Response.json({target:{kind:'project',id:project.id},name:project.name,revision:2,previewHash:'a'.repeat(64),summary,available:true});};
 const show=async extra=>act(async()=>root.render(React.createElement(DraftOwner.Provider,{value:owner},React.createElement(Workspace,{...base,onProjectDeleted:()=>refreshed++,...extra}))));
 try {
  await act(async()=>root.render(null));await show({selectedProjectId:project.id});await click('更多');await click('永久删除项目…');
  const modal=dialog(),input=modal.querySelector('input');await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,project.name);input.dispatchEvent(new Event('input',{bubbles:true}));});await click('确认永久删除',modal);
  assert.ok(attempt);assert.equal(calls.filter(call=>call.body).length,2);
  const removed={...data,projects:[],videos:[],languages:[]};await show({platform:removed,selectedProjectId:''});
  assert.equal(dialog(),modal,'cleanup dialog must survive the locked project leaving platform data');assert.ok(calls.at(-1).url.includes('?job='),'visibility changes recheck current server authority using the original job');assert.equal(calls.filter(call=>call.body).length,2);assert.equal(document.querySelector('.pm-overview-strip'),null);assert.doesNotMatch(document.querySelector('.pm-project-table').textContent,/Brand launch/);assert.equal(refreshed,0);
  await act(async()=>resumeResolve(Response.json(job('running'))));assert.equal(dialog(),modal);assert.equal(refreshed,0);
  await show({platform:{...removed,permissions:{'projects.manage':false}}});assert.equal(dialog(),modal);assert.doesNotMatch(modal.textContent,/Brand launch/);assert.equal(modal.querySelector('.delete-impact-grid'),null);assert.equal(button('核对并继续清理',modal).disabled,true);
  await act(async()=>root.render(null));globalThis.fetch=async(url,init={})=>{calls.push({url,body:init.body?JSON.parse(init.body):null});return Response.json({code:'DELETION_AUTHORITY_CHANGED'},{status:403});};
  await show({platform:removed});assert.equal(dialog(),undefined);const recovery=button('核对删除任务');assert.equal(recovery.disabled,false);const writes=calls.filter(call=>call.body).length;
  await click('核对删除任务');assert.ok(calls.at(-1).url.includes('?job='));assert.equal(calls.filter(call=>call.body).length,writes);assert.doesNotMatch(dialog().textContent,/Brand launch/);assert.equal(button('核对并继续清理',dialog()).disabled,true);
 } finally {globalThis.fetch=previousFetch;window.localStorage.clear();}
});

async function chooseRole(index,value) {
 const select=dialog().querySelectorAll("select")[index];
 await act(async()=>{select.value=value;select.dispatchEvent(new Event("change",{bubbles:true}));});
}
test("review tab and dual-role assignment retain the same language task",async()=>{
 await render({selectedProjectId:project.id});await click("跟踪进度");
 assert.equal(dialog().querySelectorAll('[role=tab]').length,6);
 await click("客户审片与讨论",dialog());
 const assign=[...dialog().querySelectorAll("button")].find(b=>/分配人员|人员安排|人员调度/.test(b.textContent));
 assert.ok(assign);await act(async()=>assign.click());
 await chooseRole(0,"editor@example.test");await chooseRole(1,"reviewer@example.test");
 await click("确认分配并生效",dialog());
 assert.deepEqual(JSON.parse(mutations[0].payload.assignments).map(row=>row.role),["editor","reviewer"]);
 assert.deepEqual(JSON.parse(mutations[0].payload.targets),[{id:task.id,revision:3}]);
});

test("a 409 after choosing two roles refreshes once and confirms only the remaining role",async()=>{
 let reads=0;
 const latest={...data,languages:[{...task,revision:4,editor_email:"editor@example.test"}]};
 await render({selectedProjectId:project.id,refreshPlatform:async()=>{reads++;return latest;},mutate:async(action,payload)=>{
   mutations.push({action,payload});
   if(mutations.length===1)throw Object.assign(new Error("conflict"),{status:409,code:"ASSIGNMENT_TASK_CHANGED"});
   return {ok:true};
 }});
 await click("分配人员");await chooseRole(0,"editor@example.test");await chooseRole(1,"reviewer@example.test");
 await click("确认分配并生效",dialog());
 assert.equal(reads,1);assert.equal(mutations.length,1);assert.match(dialog().textContent,/已生效/);
 await click("确认分配并生效",dialog());
 assert.deepEqual(JSON.parse(mutations[1].payload.targets),[{id:task.id,revision:4}]);
 assert.deepEqual(JSON.parse(mutations[1].payload.assignments).map(row=>row.role),["reviewer"]);
});
