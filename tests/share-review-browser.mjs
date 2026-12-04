// Opt-in browser coverage of the actual components, using only synthetic metadata and local media.
import assert from "node:assert/strict";
import {mkdir,mkdtemp,readFile} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {createServer} from "vite";
import react from "@vitejs/plugin-react";
import { verifyReviewWorkflow } from "./share-review-workflow-browser.mjs";

const { LIFEWOOD_SMOKE_BROWSER:executablePath,LIFEWOOD_SMOKE_PLAYWRIGHT:modulePath }=process.env;
assert.ok(executablePath&&modulePath,"Set local Chrome and Playwright paths for the component browser suite.");
const {chromium}=await import(pathToFileURL(modulePath).href);
const root=fileURLToPath(new URL("../",import.meta.url));
const styles=[...(await readFile(join(root,"app/layout.tsx"),"utf8")).matchAll(/import "\.\/([^"]+\.css)"/g)].map(m=>'<link rel="stylesheet" href="/app/'+m[1]+'">').join("");
const clip=await readFile(join(root,"prototypes/phase1-review-20261204/media/v2.mp4"));
const png=await readFile(join(root,"prototypes/phase1-review-20261204/media/v2.jpg"));
const workbenchPages={name:"expose-review-pages-in-component-test",enforce:"pre",transform(source,id){
  if(id.endsWith("/app/WorkbenchClient.tsx"))return source+"\nexport { SharesPage, DeliveriesPage };";
}};
const server=await createServer({configFile:false,root,envDir:false,envPrefix:"SYNTHETIC_REVIEW_",plugins:[workbenchPages,react()],appType:"custom",server:{host:"127.0.0.1",port:0,strictPort:true,hmr:false}});
server.middlewares.use(async(req,res,next)=>{
  if(req.url?.split("?")[0]!=="/")return next();
  res.setHeader("content-type","text/html");
  res.end(await server.transformIndexHtml("/","<!doctype html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"+styles+"</head><body><div id=root></div><script type=module src='/tests/fixtures/share-review-browser.tsx'></script></body></html>"));
});
const baseVersions=[3,2,1].map(n=>({versionId:"v"+n,number:n,title:["Opening sequence","Material studies and movement · 材质与动态","Spring campaign film"][n-1],status:n===3?"delivered":"customer_revision_requested",releaseNotes:n===3?"Shorter opening, warmer lighting and revised end titles.":"Updated transitions and sound mix.",revision:1,hasThumbnail:n>1,publishedAt:"2026-12-01T00:00:00Z"}));
const comments=[{id:"root2",versionId:"v2",parentId:null,displayName:"Guest",authorType:"customer",visibility:"public",body:"Shorten the opening shot.",timecodeSeconds:12,createdAt:"2026-01-01T00:00:00Z"}];
comments.push({...comments[0],id:"root3",versionId:"v3",displayName:"Mina Lee",body:"Keep the wider shot of the spring collection.",timecodeSeconds:1});
const signOrigin="https://fixture.s3.ap-southeast-1.wasabisys.com";
let browser;
try{
  await server.listen();const origin="http://127.0.0.1:"+server.httpServer.address().port;
  browser=await chromium.launch({executablePath,headless:true});
  const context=await browser.newContext({serviceWorkers:"block"}),page=await context.newPage();
  let unlocked=false,brokenVideo=false;const errors=[],external=[],created=[];
  page.on("pageerror",error=>errors.push(error.message));
  await context.route("**/*",async route=>{
    const req=route.request(),url=new URL(req.url()),q=url.searchParams;
    if(url.origin===signOrigin){
      const image=url.pathname.endsWith("/thumbnail"),bytes=image?png:clip;
      if(!image&&brokenVideo)return route.fulfill({status:200,contentType:"video/mp4",headers:{"access-control-allow-origin":"*","cache-control":"no-store"},body:"Unreadable movie data"});
      const range=req.headers().range?.match(/^bytes=(\d+)-(\d*)$/);
      const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),bytes.length-1):bytes.length-1;
      return route.fulfill({status:range?206:200,contentType:image?"image/jpeg":"video/mp4",headers:{"access-control-allow-origin":"*","accept-ranges":"bytes",...(range?{"content-range":"bytes "+start+"-"+end+"/"+bytes.length}:{})},body:bytes.subarray(start,end+1)});
    }
    if(url.origin!==origin){external.push(url.origin);return route.abort();}
    if(!url.pathname.startsWith("/api/"))return route.continue();
    const body=req.method()==="GET"?{}:req.postDataJSON(),token=body.token||q.get("token");
    const reply=(data,status=200)=>route.fulfill({status,json:data,headers:{"cache-control":"no-store"}});
    if(url.pathname==="/api/shares/unlock"){unlocked=body.password==="synthetic-password";return reply(unlocked?{ok:true}:{error:"Invalid"},unlocked?200:400);}
    if(token==="expired")return reply({error:"Expired"},410);
    if(token==="private"&&!unlocked)return reply({locked:true});
    if(url.pathname==="/api/shares"&&req.method()==="POST"){created.push(body);return reply({token:"spring-approval"},201);}
    const publicRead=Boolean(token),rows=comments.filter(r=>!publicRead||r.visibility==="public");
    if(url.pathname==="/api/shares"||url.pathname.endsWith("/review"))return reply({scopeType:"language_task",taskId:"fixture-task",language:"English",clientName:"North Studio",kind:token==="delivery"?"delivery":"preview",projectName:"Spring collection",
      ...(token==="private"?{prefill:{displayName:"Fixture guest",contactEmail:"guest@example.test"}}:{}),versions:baseVersions.map(v=>({...v,commentCount:rows.filter(r=>r.versionId===v.versionId).length,canDownload:token==="delivery"&&v.status==="delivered"}))});
    if(url.pathname==="/api/public-file"||url.pathname.endsWith("/media")){
      assert.equal(q.get("access"),"1");return reply({url:signOrigin+"/"+q.get("versionId")+"/"+q.get("asset"),expiresAt:Date.now()+60000});
    }
    if(url.pathname.endsWith("/comments")){
      if(req.method()==="POST"){
        const entry={id:"c"+comments.length,parentId:body.parentId||null,versionId:body.versionId,displayName:body.displayName||"Project team",authorType:publicRead?"customer":"pm",visibility:body.visibility||"public",body:body.body,timecodeSeconds:body.timecodeSeconds??null,createdAt:new Date().toISOString()};
        comments.push(entry);return reply(entry,201);
      }
      const items=rows.filter(r=>(q.get("scope")==="all"||r.versionId===q.get("versionId"))&&(!q.has("audience")||q.get("audience")==="all"||q.get("audience")===r.visibility));
      return reply({comments:items,total:items.length,nextCursor:null});
    }
    if(url.pathname.endsWith("/notes")){
      const version=baseVersions.find(v=>url.pathname.includes("/"+v.versionId+"/"));assert.ok(version);assert.equal(body.expectedRevision,version.revision);
      version.releaseNotes=body.body;version.revision++;return reply(version);
    }
    return reply({error:"Unexpected route"},404);
  });
  const directory=join(root,"output","share-review-browser");await mkdir(directory,{recursive:true});const run=await mkdtemp(join(directory,"run-"));
  await verifyReviewWorkflow({page,origin,run,created,setBrokenVideo:value=>{brokenVideo=value;}});
  for(const [width,height] of [[1440,900],[1366,768],[820,1000],[390,844]])for(const locale of ["zh","en"])for(const theme of ["light","dark"]){
    await page.setViewportSize({width,height});await page.goto(origin);await page.locator(".review-versions").waitFor();
    if(locale==="en")await page.getByRole("button",{name:"EN",exact:true}).click();
    if(theme==="dark")await page.getByRole("button",{name:locale==="en"?"Dark":"深色",exact:true}).click();
    await page.waitForFunction(()=>document.querySelector("video")?.readyState>=1);
    const geometry=await page.evaluate(()=>{const rect=s=>document.querySelector(s).getBoundingClientRect();return {overflow:document.documentElement.scrollWidth>innerWidth+1,side:rect(".review-versions").left>=rect(".review-player").right-1,below:rect(".review-versions").top>=rect(".review-notes").bottom-1};});
    assert.equal(geometry.overflow,false);assert.equal(width>820?geometry.side:geometry.below,true);
    await page.screenshot({path:join(run,[width,locale,theme].join("-")+".png")});
  }
  await page.goto(origin+"/?link=private");await page.locator("input[type=password]").fill("incorrect");await page.getByRole("button",{name:"继续"}).click();
  await page.getByRole("alert").waitFor();assert.equal(await page.locator("video,.review-title").count(),0);
  await page.locator("input[type=password]").fill("synthetic-password");await page.getByRole("button",{name:"继续"}).click();await page.locator(".review-versions").waitFor();await page.getByRole("button",{name:"EN",exact:true}).click();
  await page.getByLabel("Versions",{exact:true}).selectOption("all");await page.getByRole("button",{name:"00:12"}).click();
  await page.waitForFunction(()=>document.querySelector(".review-versions [aria-pressed=true]")?.textContent.startsWith("v2")&&document.querySelector("video").currentTime>=12);
  await page.locator(".review-thread").filter({hasText:"Shorten the opening shot."}).getByRole("button",{name:"Reply",exact:true}).click();await page.locator(".review-byline summary").click();
  await page.getByLabel("Name",{exact:true}).fill("Revised signature");await page.getByLabel("Reply",{exact:true}).fill("Timing looks right");
  await page.getByRole("button",{name:"Attach current time"}).click();await page.getByRole("button",{name:"Post",exact:true}).click();
  await page.locator(".review-reply").getByText("Timing looks right").waitFor();assert.ok(comments.at(-1).timecodeSeconds>=12);
  await page.setViewportSize({width:1440,height:900});await page.goto(origin+"/?role=pm&embed=640&locale=en&theme=dark");
  await page.locator(".review-notes").getByRole("button",{name:"Edit",exact:true}).click();await page.locator(".review-notes textarea").fill("Updated release notes");
  await page.getByRole("button",{name:"Publish notes"}).click();await page.locator(".review-notes").getByText("Updated release notes").waitFor();
  await page.locator(".review-compose textarea").focus();await page.getByRole("button",{name:"Internal note",exact:true}).click();await page.locator(".review-compose textarea").fill("Internal team note");await page.getByRole("button",{name:"Post",exact:true}).click();
  await page.getByLabel("Audience",{exact:true}).selectOption("internal");await page.locator(".review-thread").getByText("Internal team note").waitFor();
  const embedded = await page.evaluate(() => {
    const panel = document.querySelector(".task-review").getBoundingClientRect();
    const versions = document.querySelector(".review-versions").getBoundingClientRect();
    const notes = document.querySelector(".review-notes").getBoundingClientRect();
    return { width: panel.width, stacked: versions.top >= notes.bottom - 1 };
  });
  assert.ok(embedded.width <= 640 && embedded.stacked, "The narrow dialog must stack inside a wide viewport");
  await page.screenshot({path:join(run,"pm-embedded.png")});
  await page.goto(origin+"/?link=delivery");await page.getByRole("button",{name:"下载此版本"}).waitFor();assert.equal(await page.getByText("Internal team note").count(),0);
  await page.locator(".review-versions button").nth(1).click();assert.equal(await page.getByRole("button",{name:"下载此版本"}).count(),0);
  await page.goto(origin+"/?link=expired");await page.getByRole("heading",{name:"链接或密码无效"}).waitFor();assert.equal(await page.locator("video,.review-title").count(),0);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);console.log("Synthetic component browser checks passed. Screenshots:",run);
}finally{await browser?.close();await server.close();}
