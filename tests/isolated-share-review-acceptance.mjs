// Real HTTP + disposable MySQL + real Wasabi range/thumbnail/download verification.
// Run from a built feature checkout with the same dedicated storage source as isolated-real-storage-acceptance.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {parseEnv} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import mysql from "mysql2/promise";
import {S3Client,PutObjectCommand} from "@aws-sdk/client-s3";
import {createRun,verifyRun,startApp,stopApp,cleanupRun,runPaths,SHARED_TEST_BUCKET} from "./isolated/manager.mjs";
import {people,email,seedAcceptanceData,insertInto} from "./isolated/acceptance-data.mjs";
import {verifyStorageRunMarker} from "./storage-run-marker.mjs";
import {mysqlOptions} from "../db/mysql/config.ts";
import {uiModule} from "./ui-module.mjs";

const realBrowser=process.env.LIFEWOOD_REVIEW_REAL_BROWSER==="1";
if(realBrowser)assert.ok(process.env.LIFEWOOD_SMOKE_BROWSER && process.env.LIFEWOOD_SMOKE_PLAYWRIGHT,"Select Chrome and Playwright for the real review smoke test");
const storageSource=process.env.LIFEWOOD_ISOLATED_STORAGE_SOURCE;
assert.ok(storageSource,"Select the dedicated storage source used by the isolated real-storage suite");
assert.deepEqual(Object.keys(process.env).filter(k=>/^(MYSQL_|AIGC_TEST_|LIFEWOOD_ENV|DATABASE_URL|WASABI_|AWS_)/.test(k)),[],
  "Do not inherit business database or storage configuration");
const {derivePasswordHash}=await import(await uiModule(new URL("../db/password-kdf.ts",import.meta.url)));
const project="iso-p-files", task="iso-t-files", v1="review-v1", v2="review-v2", v3="review-v3";
const notesUrl=`/api/tasks/${task}/review/versions/${v3}/notes`, internal=`/api/tasks/${task}/review`;
const pass=()=>`Iso-${randomBytes(15).toString("base64url")}-7!`;
const newJar=()=>({cookies:new Map(),tab:null});
const timed=()=>AbortSignal.timeout(30000);
const thumbnail=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=","base64");

async function seedReview(db,storage,settings,run) {
  const put=async(name,bytes,mime)=>{
    await verifyStorageRunMarker(storage,{run:run.run},settings);
    await storage.send(new PutObjectCommand({Bucket:SHARED_TEST_BUCKET,Key:settings.WASABI_PREFIX+name,
      Body:bytes,ContentType:mime}),{abortSignal:timed()});
  };
  const insert=(table,fields)=>insertInto(db,table,fields);
  await db.execute("UPDATE language_projects SET status='待交付' WHERE id=? AND project_id=?",[task,project]);
  await insert("client_profiles",{client_id:"iso-client",contact_name:"Synthetic Contact",contact_email:"prefill@example.test"});
  const files=new Map();
  for (const [id,num,status,folder,taskId,mime,proof] of [
    [v1,1,"delivered","05.final",task,"video/mp4","delivery"],
    [v2,2,"customer_revision_requested","03.render.video",task,"video/mp4","submission"],
    [v3,3,"qc_approved","03.render.video",task,"video/mp4","submission"],
    ["review-pending",4,"pending_qc","03.render.video",task,"video/mp4","submission"],
    ["review-audio",5,"qc_approved","03.render.video",task,"audio/mpeg","submission"],
    ["review-unpublished",6,"qc_approved","03.render.video",task,"video/mp4",null],
    ["review-neighbor",7,"qc_approved","03.render.video","iso-t-files-2","video/mp4","submission"],
  ]) {
    const folderId=`review-folder-${taskId}-${folder}`;
    if (!(await db.execute("SELECT id FROM aigc_folders WHERE id=?",[folderId]))[0].length)
      await insert("aigc_folders",{id:folderId,language_project_id:taskId,project_id:project,client_id:"iso-client",
        video_id:project+"-video",node_type:"directory",folder_code:folder,name:folder,path_cache:"/Review/"+folder,parent_folder_id:null});
    const key=`review/${id}.mp4`;
    const bytes=[v1,v2,v3].includes(id)
      ? readFileSync(new URL(`../prototypes/phase1-review-20261204/media/v${num}.mp4`,import.meta.url))
      : Buffer.from("Synthetic ineligible metadata fixture");
    if ([v1,v2,v3].includes(id)) { await put(key,bytes,mime);files.set(id,bytes); }
    await insert("aigc_storage_objects",{id:"storage-"+id,provider:"wasabi",bucket_name:SHARED_TEST_BUCKET,
      endpoint_url:settings.WASABI_ENDPOINT,region_name:settings.WASABI_REGION,object_key:key});
    await insert("aigc_file_versions",{id,file_id:"logical-"+id,version_number:num,mime_type:mime,storage_object_id:"storage-"+id,
      original_name:"Synthetic review.mp4",created_by:email("editor"),size_bytes:bytes.length});
    await insert("project_files",{id,project_id:project,language_project_id:taskId,directory:"03_项目制作",
      original_name:"Synthetic review.mp4",mime_type:mime,object_key:key,uploader_email:email("editor"),status,source:"project",version:num,size_bytes:bytes.length});
    await insert("aigc_files",{id:"logical-"+id,language_project_id:taskId,folder_id:folderId,display_name:"Synthetic review.mp4",
      file_kind:mime.startsWith("video/")?"video":"audio",current_version_id:id,status,created_by:email("editor")});
    if (proof==="delivery") await insert("deliveries",{id:"delivery-"+id,project_id:project,language_project_id:taskId,file_id:id,
      owner_email:email("sales"),status:"Delivered",delivered_at:new Date().toISOString()});
    if (proof==="submission") await insert("production_final_submissions",{id:"submission-"+id,language_project_id:taskId,final_version_id:id,submitted_by:email("editor")});
  }
  await put("review/v3.png",thumbnail,"image/png");
  await insert("aigc_file_previews",{file_version_id:v3,object_key:"review/v3.png",mime_type:"image/png",size_bytes:thumbnail.length,
    width:1,height:1,created_by:email("editor")});
  return files;
}

function client(base) {
  async function request(jar,path,method="GET",body) {
    const headers={origin:base};
    if (jar?.tab) headers["x-lifewood-tab"]=jar.tab;
    if (jar?.cookies.size) headers.cookie=Array.from(jar.cookies,([k,v])=>k+"="+v).join("; ");
    if (body) headers["content-type"]="application/json";
    const res=await fetch(base+path,{method,headers,body:body?JSON.stringify(body):undefined,redirect:"manual",signal:timed()});
    for(const raw of res.headers.getSetCookie()){
      const pair=raw.split(";",1)[0], pos=pair.indexOf("=");
      if(jar&&pos>0)jar.cookies.set(pair.slice(0,pos),pair.slice(pos+1));
    }
    return res;
  }
  async function json(jar,path,method,body,status=200) {
    const res=await request(jar,path,method,body);
    // Never print tokens, signed URLs, visitor cookies or comment bodies on failure.
    assert.equal(res.status,status,`${method||"GET"} ${path.split("?")[0]} status`);
    return res.json();
  }
  async function login(user,password){
    const jar=newJar();jar.tab=randomBytes(32).toString("hex");
    const intent=await request(jar,"/api/session","PUT");assert.equal(intent.status,204);
    await json(jar,"/api/session","POST",{email:email(user),password});
    return jar;
  }
  return {json,login,request};
}
const linkPath=token=>"/api/shares?"+new URLSearchParams({token});
const comments=(token,query={})=>"/api/share-review/comments?"+new URLSearchParams({token,...query});
const receipt=(token,submissionId)=>"/api/share-review/receipt?"+new URLSearchParams({token,submissionId});
const media=(token,versionId,intent="play",asset="video")=>"/api/public-file?"+new URLSearchParams({token,versionId,asset,intent,access:"1"});

async function directRead(signed,kind,key,prefix,expected,range=false) {
  assert.equal(signed.disposition,kind);
  assert.ok(Number.isFinite(signed.expiresAt));
  const url=new URL(signed.url);
  assert.ok(url.protocol==="https:" && ["s3.ap-southeast-1.wasabisys.com",SHARED_TEST_BUCKET+".s3.ap-southeast-1.wasabisys.com"].includes(url.hostname),
    "The application must sign a direct Wasabi GET");
  const wantPath="/"+(url.hostname.startsWith(SHARED_TEST_BUCKET+".")?"":SHARED_TEST_BUCKET+"/")+prefix+key;
  assert.equal(decodeURIComponent(url.pathname),wantPath);
  assert.equal(url.searchParams.get("X-Amz-Expires"),"60");
  const res=await fetch(url,{headers:range?{range:"bytes=0-7"}:{},redirect:"error",signal:timed()});
  assert.equal(res.status,range?206:200);
  if(range) assert.equal(res.headers.get("content-range"),`bytes 0-7/${expected.length}`);
  assert.ok(res.headers.get("content-disposition")?.startsWith(kind+";"));
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),range?expected.subarray(0,8):expected);
}

test("customer review through real sessions, storage transfers and concurrent transactions",async t=>{
  const run=await createRun({storage:SHARED_TEST_BUCKET,storageSource});
  let db,storage;
  // cleanupRun stops only the recorded listener and verifies ownership of both resources before removal.
  t.after(async()=>{
    try { await db?.end(); } finally {
      storage?.destroy();
      try { await stopApp({run:run.run}); } finally {
        const cleanup=await cleanupRun({run:run.run});
        assert.ok(cleanup.steps.includes("run-dir:removed"));
        t.diagnostic("Disposed the owned database, storage prefix and run directory");
      }
    }
  });
  const verified=await verifyRun({run:run.run}),app=await startApp({run:run.run});
  const settings=parseEnv(readFileSync(runPaths(undefined,run.run).env,"utf8"));
  assert.equal(settings.WASABI_BUCKET,SHARED_TEST_BUCKET);
  assert.equal(settings.WASABI_PREFIX,`lifewood-audit/runs/${run.run}/`);
  assert.ok(["claimed","verified"].includes(app.storage.marker));
  assert.equal(app.url,`http://localhost:${app.port}`);
  storage=new S3Client({region:settings.WASABI_REGION,endpoint:settings.WASABI_ENDPOINT,maxAttempts:1,
    credentials:{accessKeyId:settings.WASABI_ACCESS_KEY_ID,secretAccessKey:settings.WASABI_SECRET_ACCESS_KEY}});
  db=await mysql.createConnection(mysqlOptions(settings));
  const [[bound]]=await db.query("SELECT DATABASE() db,CURRENT_USER() account,@@hostname host");
  assert.deepEqual([bound.db,bound.account,bound.host],[verified.database,verified.account,verified.hostname]);
  const [ids]=await db.query("SELECT id FROM _lifewood_test_run");
  assert.deepEqual(ids.map(r=>r.id),[run.run]);
  await verifyStorageRunMarker(storage,{run:run.run},settings);
  t.diagnostic("Verified dedicated run "+run.run);
  const password=pass(),linkPassword=pass();
  people.system=["iso-review-system@lifewood-aigc.demo","system"];
  people.otherSales=["iso-review-other-sales@lifewood-aigc.demo","client"];
  await seedAcceptanceData(db,password,derivePasswordHash,{bucket:SHARED_TEST_BUCKET});
  const files=await seedReview(db,storage,settings,run);
  const {json,login}=client(app.url);
  const sales=await login("sales",password),pm=await login("pm",password);
  const otherSessions=[];
  for(const role of ["system","editor","qc","otherSales"]){
    const jar=await login(role,password);
    otherSessions.push(jar);
    const denied=await json(jar,internal,"GET",undefined,role==="otherSales"?404:403);
    assert.ok(!Object.hasOwn(denied,"versions"));
  }
  const expectedVersions=[v3,v2,v1];
  assert.deepEqual((await json(sales,internal)).versions.map(v=>v.versionId),expectedVersions);
  assert.deepEqual((await json(pm,internal)).versions.map(v=>v.versionId),expectedVersions);
  t.diagnostic("Five role classes and cross-sales project isolation passed");

  const create={scopeType:"language_task",taskId:task,fileId:v3,kind:"preview",expiresInDays:2,
    prefillContact:false,password:linkPassword,submissionId:randomUUID()};
  const createLink=(body)=>json(sales,"/api/shares","POST",body);
  const [preview,duplicate]=await Promise.all([createLink(create),createLink(create)]);
  assert.equal(preview.id,duplicate.id);
  assert.ok(preview.token===duplicate.token);
  const delivery=await createLink({...create,kind:"delivery",prefillContact:true,submissionId:randomUUID()});
  assert.notEqual(preview.id,delivery.id);
  for (const session of otherSessions) {
    const {shares} = await json(session, "/api/platform");
    assert.ok(!(shares ?? []).some(link => link.scope_type === "language_task"), "Task links stay within the managing role and project");
  }
  const platform = await json(sales, "/api/platform");
  const listEntry = platform.shares.find(link => link.id === preview.id);
  assert.equal(Number(listEntry.has_password), 1);
  assert.ok(!Object.hasOwn(listEntry,"password_hash"));
  const plain = await createLink({...create, password:"", submissionId:randomUUID()});
  const links = (await json(sales, "/api/platform")).shares;
  assert.equal(Number(links.find(link => link.id === plain.id).has_password), 0);
  await json(sales,"/api/shares","DELETE",{shareId:plain.id,submissionId:randomUUID()});
  const publicJar=newJar(),locked=await json(publicJar,linkPath(preview.token));
  assert.deepEqual(locked,{locked:true});
  await json(publicJar,"/api/shares/unlock","POST",{token:preview.token,password:linkPassword});
  const meta=await json(publicJar,linkPath(preview.token));
  assert.equal(meta.prefill,undefined);
  assert.deepEqual(meta.versions.map(v=>v.versionId),expectedVersions);
  assert.equal(meta.versions[0].hasThumbnail,true);
  assert.ok(meta.versions.every(v=>!v.canDownload));
  assert.deepEqual(await json(publicJar,linkPath(delivery.token)),{locked:true});
  await json(publicJar,"/api/shares/unlock","POST",{token:delivery.token,password:linkPassword});
  const unsealed=await json(publicJar,linkPath(delivery.token));
  assert.equal([...publicJar.cookies.keys()].filter(name => name.startsWith("lifewood_review_visitor_")).length, 2, "Each opened link owns its visitor credential");
  assert.deepEqual(unsealed.prefill,{displayName:"Synthetic Contact",contactEmail:"prefill@example.test"});
  assert.deepEqual(unsealed.versions.filter(v=>v.canDownload).map(v=>v.versionId),[v1]);
  assert.equal((await json(publicJar,linkPath(preview.token))).prefill,undefined);
  const urlProps=["url","objectKey","video_key","storage_object_id","password_hash"];
  for(const version of meta.versions)assert.ok(urlProps.every(k=>!Object.hasOwn(version,k)));
  t.diagnostic("Independent same-task protected links, password-only metadata, unlocked prefill and management replay passed");

  const message={token:preview.token,versionId:v2,displayName:"Synthetic Reviewer",contactEmail:"author@example.test",
    body:"Please shorten this transition",timecodeSeconds:8,submissionId:randomUUID()};
  const post=(body,jar=publicJar,status=201)=>json(jar,"/api/share-review/comments","POST",body,status);
  const [a,b]=await Promise.all([post(message),post(message)]);
  assert.equal(a.id,b.id);assert.equal(a.timecodeSeconds,8);assert.ok(!Object.hasOwn(a,"contactEmail"));
  assert.equal((await post({...message,body:"Changed intent"},publicJar,409)).code,"SUBMISSION_CONFLICT");
  assert.equal((await json(publicJar,receipt(preview.token,message.submissionId))).resultId,a.id);
  assert.equal((await json(publicJar,receipt(delivery.token,message.submissionId))).status,"pending");
  const stranger=newJar();
  await json(stranger,"/api/shares/unlock","POST",{token:preview.token,password:linkPassword});
  await json(stranger,linkPath(preview.token));
  assert.equal((await json(stranger,receipt(preview.token,message.submissionId))).status,"pending");

  const internalComment=(jar,changes,status=201)=>json(jar,internal+"/comments","POST",
    {versionId:v2,body:"Visible to the reviewing team",visibility:"internal",submissionId:randomUUID(),...changes},status);
  const staffOnly=await internalComment(pm,{});
  await internalComment(sales,{parentId:staffOnly.id});
  await internalComment(sales,{parentId:a.id,visibility:"public",body:"We can shorten it"});
  await post({...message,parentId:staffOnly.id,submissionId:randomUUID()},publicJar,404);
  await post({...message,parentId:a.id,versionId:v3,submissionId:randomUUID()},publicJar,404);
  await post({...message,versionId:"review-neighbor",submissionId:randomUUID()},publicJar,404);
  const external=await json(publicJar,comments(delivery.token,{scope:"all"}));
  assert.equal(external.total,2);assert.equal(external.comments.length,2);
  for(const comment of external.comments)for(const k of ["visibility","contactEmail","author_contact_email","author_account_email"])
    assert.ok(!Object.hasOwn(comment,k));
  assert.ok(!JSON.stringify(external).includes(staffOnly.body));
  assert.equal((await json(publicJar,linkPath(preview.token))).versions.find(v=>v.versionId===v2).commentCount,2);
  const team=await json(pm,internal+"/comments?scope=current&versionId="+v2);
  assert.equal(team.total,4);assert.equal(team.comments.find(c=>c.id===a.id).contactEmail,"author@example.test");
  assert.equal((await json(sales,internal+"/comments?scope=all&audience=internal")).total,2);
  const confirmed=await json(pm,internal+"/receipt?submissionId="+message.submissionId);
  assert.equal(confirmed.status,"pending");
  const [[workflow]]=await db.execute("SELECT status,(SELECT COUNT(*) FROM feedback WHERE language_project_id=?) AS feedback_count FROM language_projects WHERE id=?",[task,task]);
  assert.equal(workflow.status,"待交付");assert.equal(Number(workflow.feedback_count),0);
  t.diagnostic("Concurrent retries, different visitors, shared public discussion, private threads, parent scope and unchanged business state passed");

  const edit=(id,body)=>({submissionId:id,body,expectedRevision:0});
  const edits=[edit(randomUUID(),"Updated cut A"),edit(randomUUID(),"Updated cut B")];
  await json(sales,notesUrl,"PUT",edits[0],403);
  const agent=client(app.url);
  const results=await Promise.all(edits.map(async body=>{
    const response=await agent.request(pm,notesUrl,"PUT",body);
    return {status:response.status,data:await response.json(),body};
  }));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const winner=results.find(r=>r.status===200),loser=results.find(r=>r.status===409);
  assert.equal(loser.data.code,"REVISION_CHANGED");
  assert.equal((await json(pm,internal+"/receipt?submissionId="+loser.body.submissionId)).status,"pending");
  assert.equal((await json(pm,notesUrl,"PUT",{submissionId:randomUUID(),expectedRevision:1,body:"Final published notes"})).revision,2);
  assert.equal((await json(pm,notesUrl,"PUT",winner.body)).revision,1);
  assert.equal((await json(publicJar,linkPath(preview.token))).versions[0].releaseNotes,"Final published notes");
  t.diagnostic("PM release notes use a serial CAS, replay the original result and roll back failed receipts");

  const play=await json(publicJar,media(preview.token,v3));
  await directRead(play,"inline","review/"+v3+".mp4",settings.WASABI_PREFIX,files.get(v3),true);
  const cover=await json(publicJar,media(preview.token,v3,"play","thumbnail"));
  await directRead(cover,"inline","review/v3.png",settings.WASABI_PREFIX,thumbnail);
  await json(publicJar,media(preview.token,v1,"download"),"GET",undefined,403);
  await json(publicJar,media(delivery.token,v2,"download"),"GET",undefined,403);
  await json(publicJar,media(preview.token,v1,"play","thumbnail"),"GET",undefined,404);
  await json(publicJar,media(preview.token,"review-pending"),"GET",undefined,404);
  const download=await json(publicJar,media(delivery.token,v1,"download"));
  await directRead(download,"attachment","review/"+v1+".mp4",settings.WASABI_PREFIX,files.get(v1));
  const internalPlay=await json(sales,internal+"/media?access=1&versionId="+v2);
  await directRead(internalPlay,"inline","review/"+v2+".mp4",settings.WASABI_PREFIX,files.get(v2),true);
  t.diagnostic("Verified real Wasabi bytes, HTTP 206 ranges, object-key binding, thumbnails and delivery-only attachments");

  if(realBrowser){
    const {checkReviewInChrome}=await import("./isolated/share-review-chrome.mjs");
    const report=await checkReviewInChrome({base:app.url,prefix:settings.WASABI_PREFIX,bucket:SHARED_TEST_BUCKET,
      preview:preview.token,delivery:delivery.token,password:linkPassword,oldestBytes:files.get(v1)});
    t.diagnostic("Real Chrome review "+JSON.stringify(report));
  }
  const stale=await json(publicJar,media(preview.token,v1));
  const revoke={shareId:preview.id,submissionId:randomUUID()};
  await json(sales,"/api/shares","DELETE",revoke);
  await json(sales,"/api/shares","DELETE",revoke);
  assert.equal((await json(sales,internal+"/receipt?submissionId="+revoke.submissionId)).resultId,preview.id);
  await json(publicJar,linkPath(preview.token),"GET",undefined,410);
  await json(publicJar,receipt(preview.token,message.submissionId),"GET",undefined,410);
  await json(publicJar,media(preview.token,v1),"GET",undefined,410);
  await post({...message,submissionId:randomUUID()},publicJar,410);
  assert.equal((await json(publicJar,comments(delivery.token,{scope:"all"}))).total,realBrowser?3:2);
  await directRead(stale,"inline","review/"+v1+".mp4",settings.WASABI_PREFIX,files.get(v1),true);
  // This authorized sales final predates a publication row. The legacy selector
  // intentionally accepts it although it is absent from the external review timeline.
  const legacyFinal = "review-unpublished";
  const formalRequest = (action, fileId) => agent.request(sales, "/api/workflow", "POST", {
    action, payload: {fileId, languageProjectId: task, decision: "confirmed", comments: "Synthetic approved final"},
  });
  async function counts() {
    const [[row]] = await db.execute(`SELECT
      (SELECT COUNT(*) FROM feedback WHERE language_project_id=? AND file_id=?) AS feedbackCount,
      (SELECT COUNT(*) FROM deliveries WHERE language_project_id=? AND file_id=?) AS deliveryCount`,
      [task, legacyFinal, task, legacyFinal]);
    return [Number(row.feedbackCount), Number(row.deliveryCount)];
  }
  for (const [action, stage, expectedCounts] of [
    ["sales.customer_feedback", "待客户预览", [1, 1]],
    ["project.deliver", "待交付", [1, 2]],
  ]) {
    await db.execute("UPDATE language_projects SET status=?, revision=revision+1 WHERE id=?", [stage, task]);
    await db.execute("UPDATE project_files SET status='qc_approved' WHERE id=?", [legacyFinal]);
    await db.execute("UPDATE aigc_files SET status='qc_approved' WHERE current_version_id=?", [legacyFinal]);
    const before = await counts();
    for (const fileId of [v3, "review-audio"]) {
      const response = await formalRequest(action, fileId);
      assert.equal(response.status, 409, action + " rejects an older approved video or independent audio");
      assert.equal((await response.json()).code, "STALE_RECORD");
    }
    assert.deepEqual(await counts(), before);
    const concurrent = await Promise.all([formalRequest(action, legacyFinal), formalRequest(action, legacyFinal)]);
    const statuses = concurrent.map(r => r.status).sort((a, b) => a-b);
    assert.equal(statuses[0], 200);
    // A request arriving after commit can also fail the existing stage preflight.
    assert.ok([400,409].includes(statuses[1]), action + " accepted at most one confirmation: " + statuses);
    for (const res of concurrent) await res.body?.cancel();
    assert.deepEqual(await counts(), expectedCounts);
    const [[after]] = await db.execute("SELECT status FROM language_projects WHERE id=?", [task]);
    assert.equal(after.status, "已交付");
  }
  t.diagnostic("Sales feedback and delivery reject stale/video-mismatched targets and record each formal confirmation once");
  // Use the same run-owned project with delegated accounts and independently authenticated requests.
  const otherPm = await login("otherPm", password);
  const pmRequest = (session, action, decision, expectedRevision) => agent.request(session, "/api/workflow", "POST", {
    action, payload: {fileId:legacyFinal, languageProjectId:task, expectedRevision:String(expectedRevision),
      decision, comments:"Synthetic customer decision", notes:"Synthetic delivery confirmation"},
  });
  const grant = async (who, key, allowed) => insertInto(db, "account_permissions", {
    id:randomUUID(),account_email:email(who),permission_key:key,allowed,updated_by:email("system"),
  });
  const ungranted = await pmRequest(pm, "project.deliver", "", 1);
  assert.equal(ungranted.status, 403);
  await ungranted.body?.cancel();
  for (const who of ["pm","otherPm"]) await grant(who, "delivery.manage", 1);
  for (const [action, decision, stage, nextStatus] of [
    ["sales.customer_feedback","revision","待客户预览","待最终确认"],
    ["sales.customer_feedback","confirmed","待客户预览","已交付"],
    ["project.deliver","","待交付","已交付"],
  ]) {
    await db.execute("UPDATE language_projects SET status=?,revision=revision+1 WHERE id=?", [stage,task]);
    await db.execute("UPDATE project_files SET status='qc_approved' WHERE id=?", [legacyFinal]);
    await db.execute("UPDATE aigc_files SET status='qc_approved' WHERE current_version_id=?", [legacyFinal]);
    const [[current]] = await db.execute("SELECT revision FROM language_projects WHERE id=?", [task]);
    const rev = Number(current.revision);
    assert.equal((await pmRequest(otherPm,action,decision,rev)).status, 403);
    await grant("pm", "projects.manage", 0);
    assert.equal((await pmRequest(pm,action,decision,rev)).status, 403);
    await db.execute("DELETE FROM account_permissions WHERE account_email=? AND permission_key='projects.manage'", [email("pm")]);
    assert.equal((await pmRequest(pm,action,decision,rev-1)).status, 409);
    const responses = await Promise.all([pmRequest(pm,action,decision,rev), pmRequest(pm,action,decision,rev)]);
    assert.deepEqual(responses.map(res=>res.status).sort(), [200,409]);
    for (const response of responses) await response.body?.cancel();
    const [[after]] = await db.execute("SELECT revision,status FROM language_projects WHERE id=?", [task]);
    assert.deepEqual([Number(after.revision),after.status], [rev+1,nextStatus]);
    const [audits] = await db.execute("SELECT details FROM audit_logs WHERE actor_email=? AND action=?", [email("pm"),action==="project.deliver"?"project.delivered":"customer.feedback_recorded"]);
    assert.ok(audits.some(row=>JSON.parse(row.details).actorRole==="project"));
    const [[notification]] = await db.execute("SELECT COUNT(*) n FROM notifications WHERE actor_email=? AND actor_role='project' AND event_action=?", [email("pm"),action]);
    assert.ok(Number(notification.n) > 0);
  }
  t.diagnostic("Delegated manager signed three decisions with assigned scope, revision conflict, audit and notification checks");
  await delay(Math.max(0,stale.expiresAt-Date.now()+2000));
  const expired=await fetch(stale.url,{redirect:"error",signal:timed(),cache:"no-store"});
  assert.equal(expired.status,403,"Wasabi must reject the old signed URL after expiry");
  await expired.body?.cancel();
  t.diagnostic("Revocation blocks new access, preserves other links and existing short signatures expire at Wasabi");
});
