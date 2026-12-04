import test from "node:test";
import assert from "node:assert/strict";
import {JSDOM} from "jsdom";
import React,{act} from "react";
import {uiModule} from "./ui-module.mjs";

const dom=new JSDOM('<html><body><div id="root"></div></body></html>',{url:"https://example.test/"});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,
  HTMLMediaElement:dom.window.HTMLMediaElement,IS_REACT_ACT_ENVIRONMENT:true});
const {createRoot}=await import("react-dom/client");
const {default:Review,quoteReviewComment}=await import(await uiModule(new URL("../app/TaskReviewPanel.tsx",import.meta.url)));
const {default:Links}=await import(await uiModule(new URL("../app/TaskReviewLinks.tsx",import.meta.url)));
const versions=[3,2,1].map(number=>({versionId:"id"+number,number,title:"Cut "+number,status:number===3?"delivered":"customer_revision_requested",publishedAt:"2026-01-01T00:00:00Z",commentCount:1,canDownload:number===3,hasThumbnail:false,releaseNotes:"Notes "+number,revision:1}));
const data={scopeType:"language_task",taskId:"one",projectName:"Synthetic",language:"EN",clientName:"Example company",kind:"delivery",versions};
const note=(number)=>({id:"n"+number,versionId:"id"+number,parentId:null,displayName:"Guest",authorType:"customer",body:"Opinion "+number,createdAt:"2026-01-01T00:00:00Z",timecodeSeconds:12});
const click=async el=>{assert.ok(el);await act(async()=>el.click());};
const button=label=>[...document.querySelectorAll("button")].find(el=>el.textContent===label);
const focusComposer=()=>act(async()=>document.querySelector(".review-compose textarea").focus());
async function input(el,value){
  const type=el.tagName==="TEXTAREA"?"HTMLTextAreaElement":"HTMLInputElement";
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window[type].prototype,"value").set.call(el,value);el.dispatchEvent(new dom.window.Event("input",{bubbles:true}));});
}
async function withRoot(fetcher,fn){
  const original=globalThis.fetch;globalThis.fetch=fetcher;const root=createRoot(document.getElementById("root"));
  try{await fn(async(component,props)=>act(async()=>root.render(React.createElement(component,props))));}
  finally{await act(async()=>root.unmount());globalThis.fetch=original;}
}
test("rapid version changes drop old reads and expose download only on the entitled cut",async()=>{
  let resolveOld;const requests=[];
  await withRoot(async path=>{
    const url=new URL(path,dom.window.location.origin);requests.push(url);
    if(url.pathname.endsWith("comments")){
      const number=Number(url.searchParams.get("versionId").slice(2));
      const result=Response.json({comments:[note(number)],total:1,nextCursor:null});
      if(number===1)return new Promise(resolve=>{resolveOld=()=>resolve(result);});
      return result;
    }
    assert.equal(url.pathname,"/api/public-file");assert.equal(url.searchParams.get("access"),"1");
    return Response.json({url:"https://local-aigc.s3.ap-southeast-1.wasabisys.com/test",expiresAt:Date.now()+60000});
  },async render=>{
    await render(Review,{reviewRole:"customer",locale:"en",token:"a",initial:data});
    assert.ok(button("Download this version"));assert.match(document.body.textContent,/Opinion 3/);
    const versionsList=[...document.querySelectorAll(".review-versions button")];
    await click(versionsList[2]);await click(versionsList[1]);await act(async()=>resolveOld());
    assert.equal(versionsList[1].getAttribute("aria-pressed"),"true");
    assert.match(document.body.textContent,/Notes 2/);assert.match(document.body.textContent,/Opinion 2/);
    assert.doesNotMatch(document.body.textContent,/Opinion 1|Opinion 3/);assert.equal(button("Download this version"),undefined);
    assert.ok(requests.every(url=>url.searchParams.get("token")==="a"));assert.equal(button("Internal note"),undefined);
  });
});
test("a lost public comment response preserves the exact request ID and the version-bound draft",async()=>{
  const writes=[];
  await withRoot(async(path,init={})=>{
    const url=new URL(path,dom.window.location.origin);
    if(init.method==="POST"){writes.push(JSON.parse(init.body));if(writes.length===1)throw Error("connection lost");return Response.json(note(3),{status:201});}
    if(url.pathname.endsWith("comments"))return Response.json({comments:[],total:0,nextCursor:null});
    if(url.pathname==="/api/shares")return Response.json(data);
    return Response.json({url:"https://local-aigc.s3.ap-southeast-1.wasabisys.com/test",expiresAt:Date.now()+60000});
  },async render=>{
    await render(Review,{reviewRole:"customer",locale:"en",token:"a",initial:data});
    assert.equal(button("Post"),undefined);
    await focusComposer();await input(document.querySelector("textarea"),"Keep this exact cut");
    await click(button("Post"));assert.match(document.body.textContent,/Submission unconfirmed/);
    await click(document.querySelectorAll(".review-versions button")[1]);
    assert.equal(document.querySelector("textarea").value,"Keep this exact cut");
    await click(button("Post"));assert.equal(writes.length,2);assert.deepEqual(writes[0],writes[1]);
    assert.equal(writes[0].versionId,"id3");assert.equal(writes[0].visibility,undefined);
    assert.equal(writes[0].displayName,"Example company");
    assert.match(quoteReviewComment(note(2),versions[1]),/v2 · Guest · 00:12\nOpinion 2/);
  });
});
test("an earlier receipt confirms its own byline and leaves a newer draft and its input intact",async()=>{
  const writes=[],receipts=[],previousConfirm=window.confirm;
  let prompts=0,approve=false;
  window.confirm=()=>{prompts++;return approve;};
  try {
    await withRoot(async(path,init={})=>{
      const url=new URL(path,dom.window.location.origin);
      if(init.method==="POST"){writes.push(JSON.parse(init.body));throw Error("response lost");}
      if(url.pathname.endsWith("receipt")){receipts.push(url.searchParams.get("submissionId"));return Response.json({status:"confirmed",resultId:"first"});}
      if(url.pathname.endsWith("comments"))return Response.json({comments:[],total:0});
      if(url.pathname==="/api/shares")return Response.json(data);
      return Response.json({url:"https://local-aigc.s3.ap-southeast-1.wasabisys.com/test",expiresAt:Date.now()+60000});
    },async render=>{
      await render(Review,{reviewRole:"customer",locale:"en",token:"snapshot-a",initial:data});
      await focusComposer();
      const area=document.querySelector("textarea"),name=document.querySelector(".review-byline input"),email=document.querySelector('input[type="email"]');
      await input(name,"First guest");await input(email,"first@example.test");await input(area,"First comment");await click(button("Post"));
      await input(name,"Changed guest");await input(email,"changed@example.test");await input(area,"Unsent changes");
      await click(button("Post"));assert.equal(prompts,1);assert.equal(writes.length,1);
      await act(async()=>area.focus());
      await click(button("Check receipt"));assert.deepEqual(receipts,[writes[0].submissionId]);
      assert.equal(document.querySelector("textarea"),area);assert.equal(area.value,"Unsent changes");
      assert.equal(document.activeElement,area);assert.equal(name.value,"Changed guest");assert.equal(email.value,"changed@example.test");
      assert.match(document.body.textContent,/edits remain a draft/);
      approve=true;await click(button("Cancel"));await focusComposer();
      assert.equal(document.querySelector(".review-byline input").value,"First guest");
      assert.equal(document.querySelector('input[type="email"]').value,"first@example.test");
      const next=document.querySelector("textarea");await input(next,"Second");await click(button("Post"));await input(next,"Third");
      const before=prompts;await click(button("Post"));assert.equal(prompts,before+1);
      assert.equal(writes.at(-1).body,"Third");assert.notEqual(writes.at(-1).submissionId,writes.at(-2).submissionId);
    });
  } finally {window.confirm=previousConfirm;}
});
test("task link creation gates prefill on a valid password and sends a fresh ID per link",async()=>{
  const writes=[];
  await withRoot(async(path,init)=>{assert.equal(path,"/api/shares");writes.push(JSON.parse(init.body));return Response.json({token:"synthetic"});},async render=>{
    await render(Links,{taskId:"one",fileId:"id3",locale:"en",status:"待交付",links:[],refresh(){},copyLink:async()=>{},canManage:true});
    const pwd=document.querySelector('input[type="password"]'),prefill=document.querySelector('input[type="checkbox"]');
    assert.equal(prefill.disabled,true);await input(pwd,"example-secret");assert.equal(prefill.disabled,false);await click(prefill);
    await click(button("Generate preview link"));assert.equal(writes[0].prefillContact,true);assert.equal(writes[0].scopeType,"language_task");
    assert.equal(prefill.disabled,true);
    const type=document.querySelector("select");
    await act(async()=>{type.value="delivery";type.dispatchEvent(new dom.window.Event("change",{bubbles:true}));});
    await click(button("Generate delivery link"));assert.equal(writes[1].kind,"delivery");assert.notEqual(writes[1].submissionId,writes[0].submissionId);assert.equal(writes[1].prefillContact,false);
  });
});
test("a signed media failure alone offers retry and reauthorizes just the selected video",async()=>{
  let attempts=0;
  await withRoot(async path=>{
    const url=new URL(path,dom.window.location.origin);
    if(url.pathname.endsWith("comments"))return Response.json({comments:[],total:0});
    assert.equal(url.searchParams.get("versionId"),"id3");
    if(++attempts===1)return new Response(null,{status:503});
    return Response.json({url:"https://local-aigc.s3.ap-southeast-1.wasabisys.com/test",expiresAt:Date.now()+60000});
  },async render=>{
    await render(Review,{reviewRole:"customer",locale:"en",token:"retry",initial:data});
    assert.equal(document.querySelectorAll(".review-video-error button").length,1);
    assert.ok(document.querySelector(".review-notes").textContent.includes("Notes 3"));
    await click(button("Retry"));
    assert.equal(attempts,2);
    assert.equal(document.querySelector(".review-video-error"),null);
    assert.equal(button("Retry"),undefined);
    assert.equal(button("Edit"),undefined);
  });
});
