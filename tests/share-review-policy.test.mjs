import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const root = new URL("../",import.meta.url);
const read = name => readFileSync(new URL(name,root),"utf8");
// Use the real service and SQL against a fresh in-memory database. Adapt only
// connection control, MySQL locking syntax and the external account capability lookup.
function moduleWith(name,imports={}) {
  const {outputText} = ts.transpileModule(read(name),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
  const out={exports:{}};
  new Function("require","module","exports",outputText)(id=>Object.hasOwn(imports,id)?imports[id]:require(id),out,out.exports);
  return out.exports;
}
const validators=moduleWith("lib/share-review.ts",{"./security-controls":moduleWith("lib/security-controls.ts")});
const schema=JSON.parse(read("db/mysql/schema-contract.json")).tables;
const at="2026-01-01T00:00:00.000Z";
const pub={kind:"public",token:"share-one",sessionToken:"",visitorToken:"visitor-one"};
const internal=(email)=>({kind:"internal",email,taskId:"task"});

function fixture(t) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  for (const table of Object.values(schema)) {
    const fields=Object.values(table.columns).map(col=>`${col.name} ${col.type==="integer"?"INTEGER":"TEXT"}${col.primaryKey?" PRIMARY KEY":""}`);
    db.exec(`CREATE TABLE ${table.name} (${fields.join(",")})`);
  }
  const seed=(name,data)=>{
    const keys=Object.keys(data);
    db.prepare(`INSERT INTO ${name} (${keys.join(",")}) VALUES (${keys.map(()=>"?").join(",")})`).run(...Object.values(data));
  };
  const connection={
    async execute(sql,values=[]) {
      const stmt=db.prepare(sql.replaceAll(" FOR UPDATE","").replaceAll("<=>"," IS "));
      if (/^\s*(SELECT|WITH)\b/i.test(sql)) return [stmt.all(...values)];
      try { return [stmt.run(...values)]; } catch(error) {
        if (error.errcode===1555 || error.errcode===2067) error.code="ER_DUP_ENTRY";
        throw error;
      }
    },
    async query(sql){if (sql==="START TRANSACTION READ ONLY") db.exec("BEGIN");},
    async rollback(){db.exec("ROLLBACK");}, async commit(){db.exec("COMMIT");}, release(){}
  };
  const transactional={pool:{getConnection:async()=>connection},async transaction(work){
    db.exec("BEGIN");
    try {const result=await work(connection); db.exec("COMMIT"); return result;}
    catch(error){db.exec("ROLLBACK");throw error;}
  }};
  const backend={
    async getAccount(email){
      const row=db.prepare("SELECT email,name,access_group AS access FROM accounts WHERE email=? AND status='active'").get(email);
      return row;
    },
    async mutationAuthority(){return {sql:"1=1",values:[]};}
  };
  const service=moduleWith("db/share-review.ts",{"./backend":backend,"../runtime/node-environment":{env:{DB:transactional}},
    "./file-integrity":moduleWith("db/file-integrity.ts"),"../lib/request-security":moduleWith("lib/request-security.ts"),
    "../lib/share-review":validators});
  seed("clients",{id:"cl",status:"Active",name:"Company"});
  seed("client_profiles",{client_id:"cl",contact_name:"Contact",contact_email:"contact@example.test"});
  seed("projects",{id:"proj",name:"Project",client_id:"cl",sales_email:"sales",status:"制作中"});
  for(const task of ["task","other"]) seed("language_projects",{id:task,project_id:"proj",language:"English",status:"待客户预览"});
  seed("aigc_folders",{id:"folder",language_project_id:"task",project_id:"proj",folder_code:"03.render.video"});
  seed("aigc_folders",{id:"final",language_project_id:"task",project_id:"proj",folder_code:"05.final"});
  for(const [id,status,folder,kind,mime,number,proof] of [
    ["v1","delivered","final","video","video/mp4",1,"delivery"],
    ["v2","customer_revision_requested","folder","video","video/mp4",2,"submission"],
    ["v3","qc_approved","folder","video","video/mp4",3,"qc"],
    ["pending","pending_qc","folder","video","video/mp4",4,"submission"],
    ["audio","qc_approved","folder","audio","audio/mpeg",5,"submission"],
    ["unrelated","qc_approved","folder","video","video/mp4",6,"none"],
  ]){
    seed("aigc_files",{id:id+"-logical",language_project_id:"task",folder_id:folder,file_kind:kind,status:"available",current_version_id:"a-different-pointer"});
    seed("aigc_file_versions",{id,file_id:id+"-logical",mime_type:mime,version_number:number,original_name:"Title",created_at:at});
    seed("project_files",{id,project_id:"proj",language_project_id:"task",mime_type:mime,object_key:id+".mp4",status});
    if (proof==="submission") seed("production_final_submissions",{id:id+"-submission",language_project_id:"task",final_version_id:id});
    if (proof==="delivery") seed("deliveries",{id:id+"-delivery",project_id:"proj",language_project_id:"task",file_id:id});
    if (proof==="qc") seed("quality_rounds",{id:id+"-qc",project_id:"proj",language_project_id:"task",file_id:id,result:"approved"});
  }
  for(const [email,group] of [["sales","client"],["other-sales","client"],["pm","project"],["editor","production"],["qa","quality"],["admin","system"]])
    seed("accounts",{id:email,email,name:email,access_group:group,status:"active",must_change_password:0});
  for(const [id,kind,actualToken,pw,prefill] of [["s1","preview","share-one",null,0],["s2","delivery","share-two","protected",1]])
    seed("share_links",{id,project_id:"proj",language_project_id:"task",scope_type:"language_task",file_id:"v3",token:actualToken,enabled:1,
      kind,password_hash:pw,prefill_contact:prefill,expires_at:"2099-01-01T00:00:00.000Z"});
  return {service,db,seed};
}

test("protected prefill, file anchors, version evidence and signing stay scoped to the actual link",async t=>{
  const {service:s,db,seed}=fixture(t);
  const {versions,prefill}=await s.getReviewMetadata(pub);
  assert.equal(prefill,undefined);
  assert.deepEqual(versions.map(v=>v.versionId),["v3","v2","v1"]);
  assert.ok(versions.every(v=>!v.canDownload));
  assert.equal((await s.getReviewAsset(pub,"v1","video","play")).disposition,"inline");
  await assert.rejects(s.getReviewAsset(pub,"v1","video","download"),{status:403});
  const second={...pub,token:"share-two",sessionToken:"valid"};
  await assert.rejects(s.getReviewMetadata(second),{code:"PASSWORD_REQUIRED"});
  seed("share_access_sessions",{token_hash:createHash("sha256").update("valid").digest("hex"),share_id:"s2",expires_at:"2099-01-01"});
  assert.deepEqual((await s.getReviewMetadata(second)).prefill,{displayName:"Contact",contactEmail:"contact@example.test"});
  assert.equal((await s.getReviewAsset(second,"v1","video","download")).disposition,"attachment");
  await assert.rejects(s.getReviewAsset(second,"v2","video","download"),{status:403});
  await assert.rejects(s.getReviewAsset(second,"v2","thumbnail","play"),{status:404});
  db.exec("UPDATE aigc_file_versions SET mime_type='video/unknown' WHERE id='v2'");
  await assert.rejects(s.getReviewAsset(pub,"v2","video","play"),{status:404});
  db.exec("UPDATE aigc_files SET deleted_at='now' WHERE id='v2-logical'");
  assert.deepEqual((await s.getReviewMetadata(second)).versions.map(v=>v.versionId),["v3","v1"]);
  db.exec("UPDATE share_links SET enabled=0 WHERE id='s2'");
  await assert.rejects(s.getReviewMetadata(second),{status:410});
  assert.equal((await s.getReviewMetadata(pub)).versions.length,2);
  db.exec("UPDATE project_files SET deleted_at='now' WHERE id='v3'");
  await assert.rejects(s.getReviewMetadata(pub),{status:410});
});

test("receipts, notes CAS, audience privacy and thread containment use the authorized version",async t=>{
  const {service:s,db}=fixture(t),pm=internal("pm"),sales=internal("sales");
  for(const actor of ["editor","qa","admin"]) await assert.rejects(s.getReviewMetadata(internal(actor)),{status:403});
  await assert.rejects(s.getReviewMetadata(internal("other-sales")),{status:404});
  const input={submissionId:randomUUID(),versionId:"v2",displayName:" Reviewer ",contactEmail:"person@example.test",body:"Fix the cut",timecodeSeconds:7};
  const root=await s.createReviewComment(pub,input);
  assert.equal(root.displayName,"Reviewer");
  assert.equal(root.contactEmail,undefined);
  assert.equal((await s.createReviewComment(pub,input)).id,root.id);
  await assert.rejects(s.createReviewComment(pub,{...input,body:"Changed"}),{code:"SUBMISSION_CONFLICT"});
  assert.equal((await s.getReviewReceipt(pub,input.submissionId)).resultId,root.id);
  assert.equal((await s.getReviewReceipt({...pub,visitorToken:"another"},input.submissionId)).status,"pending");
  const post=(auth,versionId,visibility,parentId=null)=>s.createReviewComment(auth,{submissionId:randomUUID(),versionId,visibility,parentId,body:"Team reply"});
  const reply=await post(sales,"v2","public",root.id);
  const privateRoot=await post(pm,"v2","internal");
  await post(sales,"v2","internal",privateRoot.id);
  for(const [versionId,visibility,parent] of [["v1","public",root.id],["v2","internal",root.id],["v2","public",reply.id]])
    await assert.rejects(post(sales,versionId,visibility,parent),{status:404});
  const publicPage=await s.listReviewComments(pub,{scope:"all"});
  assert.equal(publicPage.total,2);
  assert.ok(publicPage.comments.every(x=>!Object.hasOwn(x,"visibility")&&!Object.hasOwn(x,"contactEmail")));
  assert.equal((await s.getReviewMetadata(pub)).versions.find(v=>v.versionId==="v2").commentCount,2);
  const internalPage=await s.listReviewComments(pm,{scope:"current",versionId:"v2"});
  assert.equal(internalPage.total,4);
  assert.equal(internalPage.comments.find(x=>x.id===root.id).contactEmail,"person@example.test");
  assert.equal((await s.listReviewComments(sales,{scope:"all",audience:"internal"})).total,2);
  const notes={expectedRevision:0,submissionId:randomUUID(),body:"Approved summary"};
  await assert.rejects(s.updateReviewNotes(sales,"v2",notes),{status:403});
  assert.equal((await s.updateReviewNotes(pm,"v2",notes)).revision,1);
  assert.equal((await s.updateReviewNotes(pm,"v2",notes)).revision,1);
  const stale={...notes,submissionId:randomUUID()};
  await assert.rejects(s.updateReviewNotes(pm,"v2",stale),{code:"REVISION_CHANGED"});
  assert.equal((await s.getReviewReceipt(pm,stale.submissionId)).status,"pending");
  assert.equal((await s.getReviewMetadata(pub)).versions.find(v=>v.versionId==="v2").releaseNotes,notes.body);
  db.prepare("UPDATE share_review_comments SET deleted_at=? WHERE id=?").run(at,root.id);
  assert.equal((await s.listReviewComments(pub,{scope:"all"})).total,0);
  await assert.rejects(s.getReviewReceipt(pub,input.submissionId),{status:404});
  assert.equal(db.prepare("SELECT status FROM language_projects WHERE id='task'").get().status,"待客户预览");
});

test("root and reply pagination include every visible item exactly once at a timestamp tie",async t=>{
  const {service:s,seed}=fixture(t);
  const add=(id,parent=null)=>seed("share_review_comments",{id,project_id:"proj",language_project_id:"task",file_version_id:"v1",
    parent_comment_id:parent,visibility:"public",author_type:"customer",author_display_name:"Visitor",body:"Comment",created_at:at});
  for(let i=1;i<=22;i++){add("root"+String(i).padStart(2,"0"));add("reply"+String(i).padStart(2,"0"),"root22");}
  const query={scope:"current",versionId:"v1"};
  const page=await s.listReviewComments(pub,query);
  assert.equal(page.total,44); assert.ok(page.nextCursor);
  const root=page.comments.find(c=>c.id==="root22");
  assert.ok(root.replyCursor);
  const next=await s.listReviewComments(pub,{...query,cursor:page.nextCursor});
  const replies=await s.listReviewComments(pub,{...query,rootId:root.id,replyCursor:root.replyCursor});
  assert.equal(next.nextCursor,null); assert.equal(replies.nextCursor,null);
  assert.deepEqual(replies.comments.map(c=>c.id),["reply21","reply22"]);
  assert.equal(new Set([...page.comments,...next.comments,...replies.comments].map(c=>c.id)).size,44);
});

test("validators enforce strict public fields, identity limits, normalized UUID and plain Unicode sizes",()=>{
  const input={versionId:"v",submissionId:randomUUID(),body:"😀".repeat(2000),displayName:"Guest"};
  assert.equal(validators.reviewCommentInput(pub,{...input,submissionId:input.submissionId.toUpperCase()}).submissionId,input.submissionId);
  for(const changes of [{visibility:"internal"},{fileId:"alias"},{body:"😀".repeat(2001)},{displayName:" "},{contactEmail:"invalid"},
    {timecodeSeconds:-1},{timecodeSeconds:0.5},{submissionId:"bad"},{tabId:"other"}])
    assert.throws(()=>validators.reviewCommentInput(pub,{...input,...changes}),{code:"INVALID_FIELD"});
  assert.throws(()=>validators.reviewListInput(pub,{scope:"all",audience:"internal"}),{code:"INVALID_FIELD"});
});

test("internal link receipts retain the target link and recheck its current state",async t=>{
  const {service:s,db,seed}=fixture(t);
  const sales=internal("sales");
  for(const [action,shareId] of [["share.create",null],["share.revoke","s1"]]){
    const id=randomUUID();
    seed("share_review_receipts",{id,project_id:"proj",language_project_id:"task",file_version_id:"v3",
      share_link_id:shareId,actor_hash:s.reviewActorHash(sales,null),request_hash:"intent",action,result_id:"s1"});
    assert.equal((await s.getReviewReceipt(sales,id)).resultId,"s1");
    assert.equal((await s.getReviewReceipt(pub,id)).status,"pending");
    if(action==="share.create"){
      db.exec("UPDATE share_links SET enabled=0 WHERE id='s1'");
      await assert.rejects(s.getReviewReceipt(sales,id),{code:"LINK_INVALID"});
      db.exec("UPDATE share_links SET enabled=1 WHERE id='s1'");
    }
  }
});
