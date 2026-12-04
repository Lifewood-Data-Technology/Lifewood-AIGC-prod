import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {uiModule} from './ui-module.mjs';
import {customerDetailsFixture} from './customer-details-fixture.mjs';
const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost:3003/',pretendToBeVisual:true});
for(const key of ['window','document','HTMLElement','HTMLInputElement','HTMLTextAreaElement','Event','MouseEvent','Node','localStorage','sessionStorage'])globalThis[key]=dom.window[key];
Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true});
globalThis.IS_REACT_ACT_ENVIRONMENT=true;window.confirm=()=>true;
window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
window.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
const {createRoot}=await import('react-dom/client');
const {SalesProjectWorkflow,SalesProjectBrief,ProjectDetailPage,CustomerWorkflowDialog,SharesPage,DeliveriesPage}=await import(await uiModule(new URL('../app/WorkbenchClient.tsx',import.meta.url),['SalesProjectWorkflow','SalesProjectBrief','ProjectDetailPage','CustomerWorkflowDialog','SharesPage','DeliveriesPage']));
const {mayLeaveDrafts}=await import(await uiModule(new URL('../app/useLocalDraft.tsx',import.meta.url)));
const {salesFinalFile,salesPreviewStatuses,salesDeliveryStatuses}=await import(await uiModule(new URL('../lib/sales-final-file.ts',import.meta.url)));
const root=createRoot(document.getElementById('root'));const h=React.createElement,noop=()=>{};
const platform=customerDetailsFixture();platform.permissions.canDeliver=true;platform.permissions.canUpload=true;
const statuses=['待分配','制作中','待客户预览','客户要求修改','待最终确认','待交付','已交付'];
const languages=statuses.map((status,i)=>({id:`l${i}`,video_id:`v${Math.floor(i/2)}`,video_name:`Video ${Math.floor(i/2)}`,language:i%2?'English':'中文',status}));
platform.files=languages.map(l=>({id:`f${l.id}`,language_project_id:l.id,mime_type:'video/mp4',status:'qc_approved',version:1,original_name:'Synthetic.mp4'}));
const props={platform,project:platform.projects[0],languages,locale:'zh',act:async()=>true,toast:noop,refresh:noop,openFiles:noop,uploadFile:noop,compact:true};
const render=async node=>act(async()=>{try {root.render(node);} catch(error){throw new Error(error.message);}});
const click=async el=>{assert.ok(el);await act(async()=>el.click());};
test.beforeEach(()=>{globalThis.fetch=async()=>{throw Error('No real requests');};});
test.afterEach(async()=>render(null));test.after(async()=>{await act(async()=>root.unmount());dom.window.close();});
for(const locale of ['zh','en'])test(`compact stages and on-demand expansion (${locale})`,async()=>{
 await render(h(SalesProjectWorkflow,{...props,locale}));
 assert.equal(document.querySelectorAll('.sales-language-row').length,7);assert.equal(document.querySelectorAll('.sales-language-expanded').length,0);assert.equal(document.querySelectorAll('video').length,0);
 const cards=[...document.querySelectorAll('.sales-compact-language')];assert.equal(cards[0].querySelector('.sales-language-actions > .link-button[aria-expanded]'),null);assert.equal(cards[1].querySelector('.sales-language-actions > .link-button[aria-expanded]'),null);
 await click(cards[2].querySelector('.sales-language-actions > .link-button[aria-expanded]'));assert.equal(document.querySelectorAll('.sales-language-expanded').length,1);assert.ok(document.querySelector('textarea'));
 await click(cards[4].querySelector('.sales-language-actions > .link-button[aria-expanded]'));assert.equal(document.querySelectorAll('.sales-language-expanded').length,1);assert.match(cards[4].textContent,locale==='zh'?/已提交项目负责人/:/Sent to project manager/);
 await click(cards[5].querySelector('.sales-language-actions > .link-button[aria-expanded]'));assert.match(cards[5].textContent,locale==='zh'?/确认已交付客户/:/Confirm customer delivery/);
 await click(cards[6].querySelector('.sales-language-actions > .link-button[aria-expanded]'));assert.match(cards[6].textContent,locale==='zh'?/交付已完成/:/Delivery complete/);
});
test('a historical-only review row expands only after the scoped projection confirms a version',async()=>{
 const task=languages[3],calls=[];
 const meta={taskId:task.id,scopeType:'language_task',projectName:'Synthetic',language:'English',versions:[{versionId:'old-cut',number:1,title:'Prior approved cut',status:'customer_revision_requested',publishedAt:'2026-01-01T00:00:00Z',releaseNotes:'Earlier notes',revision:1,commentCount:0,hasThumbnail:false,canDownload:false}]};
 globalThis.fetch=async input=>{
   const url=new URL(String(input),window.location.origin);calls.push(url.pathname);
   if(url.pathname.endsWith('/comments'))return Response.json({comments:[],total:0});
   if(url.pathname.endsWith('/media'))return Response.json({error:'No fixture bytes'},{status:404});
   return Response.json(url.pathname==='/api/tasks/'+task.id+'/review'?meta:{versions:[]});
 };
 await render(h(SalesProjectWorkflow,{...props,platform:{...platform,files:[]}}));
 const actions=document.querySelectorAll('.sales-language-actions > .link-button[aria-expanded]');
 assert.equal(actions.length,1);
 assert.ok(calls.includes('/api/tasks/'+task.id+'/review'));
 assert.equal(calls.some(url=>url.endsWith('/media')),false,'discovery reads metadata only');
 await click(actions[0]);assert.match(document.querySelector('.sales-language-expanded').textContent,/Prior approved cut/);
 assert.equal(document.querySelector('.sales-final-actions'),null,'a historical-only view cannot submit a formal decision');
});
test('unapproved files never offer preview and revoked capability disables expanded writes',async()=>{
 await render(h(SalesProjectWorkflow,{...props,platform:{...platform,files:platform.files.map(f=>({...f,status:'submitted'}))}}));assert.equal(document.querySelectorAll('.sales-language-actions > .link-button[aria-expanded]').length,0);
 await render(h(SalesProjectWorkflow,props));await click(document.querySelectorAll('.sales-language-actions > .link-button[aria-expanded]')[0]);
 await render(h(SalesProjectWorkflow,{...props,platform:{...platform,permissions:{canDeliver:false,canUpload:false}}}));assert.equal(document.querySelector('fieldset').disabled,true);
 assert.equal(document.querySelectorAll('.sales-language-expanded').length,1);
});
test('notes survive switching and draft cancellation keeps active language',async()=>{
 await render(h(SalesProjectWorkflow,props));await click(document.querySelectorAll('.sales-language-actions > .link-button[aria-expanded]')[0]);
 const area=document.querySelector('textarea');await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(area,'Synthetic feedback');area.dispatchEvent(new Event('input',{bubbles:true}));});
 window.confirm=()=>false;await click(document.querySelectorAll('.sales-language-actions > .link-button[aria-expanded]')[1]);assert.equal(document.querySelector('textarea').value,'Synthetic feedback');window.confirm=()=>true;
});
test('empty language list and long readonly brief',async()=>{
 await render(h(SalesProjectWorkflow,{...props,languages:[]}));assert.match(document.body.textContent,/暂无语言版本/);
 await render(h(SalesProjectBrief,{value:'line\n'.repeat(10),locale:'zh'}));assert.ok(document.querySelector('.is-collapsed'));await click(document.querySelector('button'));assert.equal(document.querySelector('.is-collapsed'),null);assert.equal(document.querySelector('textarea'),null);
});

test('locale changes keep exactly one brief and one compact workflow',async()=>{
 const data={...platform,languages:languages.map(l=>({...l,project_id:platform.projects[0].id}))};
 for(const locale of ['zh','en','zh','en']) {
  await render(h(ProjectDetailPage,{platform:data,projectId:platform.projects[0].id,locale,act:props.act,toast:noop,navigate:noop,openClientProjects:noop,openFiles:noop,refresh:noop,uploadFile:noop}));
  assert.equal(document.querySelectorAll('.sales-project-brief').length,1);
  assert.equal(document.querySelectorAll('.sales-compact-workflow').length,1);
  assert.equal(document.querySelectorAll('.project-summary').length,0);
 }
});

const fillNotes=async value=>act(async()=>{
 const area=document.querySelector('textarea');assert.ok(area);
 Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(area,value);
 area.dispatchEvent(new Event('input',{bubbles:true}));
});
const exactButton=label=>[...document.querySelectorAll('button')].find(el=>el.textContent===label);
function dialogProps(mode='preview',locale='zh') {
 const language={...languages[mode==='preview'?2:5],project_id:platform.projects[0].id};
 return {...props,platform:{...platform,languages:[language]},languageId:language.id,mode,locale,close:noop};
}
for(const locale of ['zh','en'])for(const mode of ['preview','delivery'])test(`menu ${mode} protects text on close, Escape and navigation (${locale})`,async()=>{
 let closed=0,prompted=0;const parameters={...dialogProps(mode,locale),close:()=>closed++};
 window.confirm=()=>{prompted++;return false;};
 await render(h(CustomerWorkflowDialog,parameters));await fillNotes('Synthetic unsaved notes');
 await click(exactButton(locale==='zh'?'关闭':'Close'));assert.equal(closed,0);assert.equal(prompted,1);
 await act(async()=>document.querySelector('dialog').dispatchEvent(new Event('cancel',{bubbles:false,cancelable:true})));
 assert.equal(closed,0);assert.equal(prompted,2);assert.equal(document.querySelector('textarea').value,'Synthetic unsaved notes');
 assert.equal(mayLeaveDrafts(locale),false);assert.equal(prompted,3);
 const unload=new Event('beforeunload',{cancelable:true});window.dispatchEvent(unload);assert.equal(unload.defaultPrevented,true);
 window.confirm=()=>true;await click(exactButton(locale==='zh'?'关闭':'Close'));assert.equal(closed,1);
});
for(const mode of ['preview','delivery'])test(`menu ${mode} blocks writes after capability revocation and clears removed task data`,async()=>{
 let submissions=0;const parameters={...dialogProps(mode),act:async()=>{submissions++;return true;}};
 await render(h(CustomerWorkflowDialog,parameters));await fillNotes('Synthetic notes');
 await render(h(CustomerWorkflowDialog,{...parameters,platform:{...parameters.platform,permissions:{...platform.permissions,canDeliver:false,canUpload:false}}}));
 const area=document.querySelector('fieldset.sales-final-actions');assert.equal(area.disabled,true);
 const writeButton=exactButton(mode==='preview'?'客户要求修改':'确认已交付客户');assert.equal(writeButton.matches(':disabled'),true);await click(writeButton);assert.equal(submissions,0);
 await render(h(CustomerWorkflowDialog,{...parameters,platform:{...parameters.platform,languages:[],files:[]}}));
 assert.equal(document.querySelector('textarea'),null);assert.equal(document.querySelector('.sales-file-meta'),null);assert.match(document.body.textContent,/任务已不可用/);
});
for(const accepted of [true,false])test(`menu preview serializes submission and ${accepted?'clears confirmed':'preserves rejected'} feedback`,async()=>{
 let resolve,calls=0;const parameters={...dialogProps(),act:async()=>{calls++;return new Promise(done=>resolve=done);}};
 await render(h(CustomerWorkflowDialog,parameters));await fillNotes('Synthetic feedback');
 const submit=exactButton('客户要求修改');await act(async()=>{submit.click();submit.click();});assert.equal(calls,1);assert.equal(submit.matches(':disabled'),true);
 window.confirm=()=>false;assert.equal(mayLeaveDrafts('zh'),false);
 await act(async()=>resolve(accepted));assert.equal(document.querySelector('textarea').value,accepted?'':'Synthetic feedback');
 assert.equal(mayLeaveDrafts('zh'),accepted);window.confirm=()=>true;
});
test('menu delivery protects an in-flight submission even without optional notes',async()=>{
 let resolve,calls=0;const parameters={...dialogProps('delivery'),act:async()=>{calls++;return new Promise(done=>resolve=done);}};
 window.confirm=()=>true;await render(h(CustomerWorkflowDialog,parameters));await click(exactButton('确认已交付客户'));assert.equal(calls,1);
 window.confirm=()=>false;assert.equal(mayLeaveDrafts('zh'),false);await act(async()=>resolve(false));assert.equal(mayLeaveDrafts('zh'),true);window.confirm=()=>true;
});
test('preview and delivery summaries choose a video final, matching the dialog despite a newer audio version',async()=>{
 for(const mode of ['preview','delivery']) {
  await render(null);const parameters=dialogProps(mode);const language=parameters.platform.languages[0];
  const video={id:'video-final',language_project_id:language.id,mime_type:'video/mp4',status:'qc_approved',version:1,original_name:'Synthetic-video.mp4'};
  const audio={...video,id:'audio-final',mime_type:'audio/wav',version:9,original_name:'Synthetic-audio.wav'};
  const data={...parameters.platform,files:[video,audio]};
  await render(h(mode==='preview'?SharesPage:DeliveriesPage,{...parameters,platform:data}));
  assert.match(document.querySelector('tbody').textContent,/Synthetic-video.mp4/);assert.doesNotMatch(document.querySelector('tbody').textContent,/Synthetic-audio.wav/);
  await click(exactButton(mode==='preview'?'处理客户预览':'办理交付'));assert.match(document.querySelector('.sales-file-meta').textContent,/Synthetic-video.mp4/);
 }
});
test('shared final selection keeps language, MIME and previous per-entry status restrictions',()=>{
 const video={id:'video',language_project_id:'task',mime_type:'video/mp4',status:'qc_approved',version:1};
 const files=[video,{...video,id:'audio',mime_type:'audio/wav',version:8},{...video,id:'foreign',language_project_id:'other',version:9},{...video,id:'submitted',status:'submitted',version:10}];
 assert.equal(salesFinalFile([...files,{...video,id:'removed',version:11,sales_final_live:0},
    {...video,id:'deleted',version:12,deleted_at:'2026-01-01'}],'task').id,'video');
 assert.equal(salesFinalFile(files,'task').id,'video');assert.equal(salesFinalFile(files,'missing'),undefined);
 const revision={...video,id:'revision',status:'customer_revision_requested',version:2};
 const delivered={...video,id:'delivered',status:'delivered',version:3};
 assert.equal(salesFinalFile([...files,revision,delivered],'task',salesPreviewStatuses).id,'revision');
 assert.equal(salesFinalFile([...files,revision,delivered],'task',salesDeliveryStatuses).id,'delivered');
 assert.equal(salesFinalFile([{...video,mime_type:'audio/wav'}],'task'),undefined);
});
