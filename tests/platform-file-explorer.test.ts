import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFileExplorer } from "../db/platform-file-explorer";
import { contractDatabase } from "./support/contract-database";

function setup(t: TestContext) {
  const db = contractDatabase();
  t.after(() => db.sqlite.close());
  db.insert("accounts", {id:"pm",email:"pm@test",access_group:"project",status:"active"});
  db.insert("accounts", {id:"editor",email:"editor@test",access_group:"production",status:"active"});
  db.insert("clients",{id:"c",name:"Client"});
  db.insert("projects",{id:"p",name:"Launch",client_id:"c"});
  db.insert("language_projects",{id:"en",project_id:"p",language:"English"});
  function folder(id:string,parent:string|null,type:string,code="",language="",project:string|null="p") {
    db.insert("aigc_folders",{id,parent_folder_id:parent,node_type:type,folder_code:code,name:id,language_project_id:language,project_id:project});
  }
  folder("client",null,"client","","",null);
  folder("root","client","project");
  folder("hidden","root","videos");
  folder("film","hidden","video");
  folder("english","film","language","","en");
  folder("sources","english","directory","02","en");
  folder("production","english","directory","03","en");
  folder("preview","production","directory","03.preview","en");
  folder("custom","preview","custom","","en");
  folder("lib",null,"library_root","","",null);
  function file(id:string,dir:string,version=1) {
    db.insert("aigc_files",{id,folder_id:dir,language_project_id:dir==="lib"?"":"en",display_name:id,current_version_id:id+version,status:"draft",source:dir==="lib"?"internal":"project"});
    for (let n=1;n<=version;n++) db.insert("aigc_file_versions",{id:id+n,file_id:id,version_number:n,original_name:id+"-v"+n,db_file_name:id+"-v"+n,mime_type:"video/mp4"});
  }
  file("intro.mp4","custom",26);
  db.insert("project_files",{id:"intro.mp41",language_project_id:"en",project_id:"p",status:"delivered",original_name:"original-cut.mp4",storage_name:"pinned-intro.mp4"});
  file("library.txt","lib");
  const run = (q:string,email="pm@test")=>readFileExplorer(db,email,new URLSearchParams(q));
  const page = async(q:string) => {const result=await run("view=children&"+q);assert.ok(result && "folders" in result);return result;};
  return {db,run,page,file,folder};
}
test("PM file pages preserve fixed templates, flattened containers, logical categories, and pinned versions",async t=>{
  const {page}=setup(t);
  const root=await page("project=p");
  assert.deepEqual(root.folders.map(row=>row.id),["film"]);
  assert.deepEqual(root.prefetched.find(row=>row.folderId==="film")?.page.folders.map(row=>row.id),["english"]);
  const languages=await page("folder=english");
  assert.deepEqual(languages.folders.map(row=>row.id),["category:en:inputs","category:en:production","category:en:delivery"]);
  const production=await page("project=p&language=en&code=03.preview");
  assert.deepEqual(production.breadcrumbs.map(row=>row.id),["root","film","english","category:en:production"]);
  assert.deepEqual(production.fileRecords.map(row=>[row.id,row.version_number]).sort(),[["intro.mp4",26],["production-delivered:intro.mp41",1]]);
  assert.deepEqual(production.uploadFolders.map(row=>[row.id,row.upload_purpose,row.root_code]),[["custom","video","03"]]);
  const delivery=await page("folder=category:en:delivery");
  assert.equal(delivery.fileRecords[0].id,"delivered:intro.mp41");
  assert.equal(delivery.fileRecords[0].file_id,"intro.mp4");
  assert.equal((await page("project=p&code=VIEW_PRODUCTION")).breadcrumbs.at(-1)?.id,"category:en:production");
});
test("search, children and file history have stable bounded pages and current-version metadata",async t=>{
  const {page,run,file}=setup(t);
  for(let i=0;i<30;i++)file("item-"+String(i).padStart(2,"0")+".mp4","custom");
  const first=await page("folder=category:en:production&q=ITEM-");
  assert.equal(first.fileRecords.length,24);
  const second=await page("folder=category:en:production&q=item-&offset="+first.nextOffset);
  assert.equal(second.fileRecords.length,6);
  assert.equal(second.nextOffset,null);
  assert.equal(new Set([...first.fileRecords,...second.fileRecords].map(f=>f.id)).size,30);
  const versions=await run("view=versions&file=intro.mp4");
  assert.ok(versions && "fileVersions" in versions);
  assert.deepEqual([versions.fileVersions.length,versions.fileVersions[0].version_number,versions.nextOffset],[24,26,24]);
  assert.equal((await page("library=1")).fileRecords[0].id,"library.txt");
});
test("a folder search follows presentation descendants, literal names and accepted request revisions only", async t=>{
  const {db,page,folder,file}=setup(t);
  file("shared_100%.mp4","sources");
  file("other%footage.mp4","custom");
  folder("info","root","project_info","PROJECT_INFO");
  db.insert("project_requests",{id:"req",project_id:"p",client_id:"c",status:"accepted",revision:2});
  for(const [id,revision] of [["current",2],["old",1]] as const) {
    db.insert("project_request_documents",{id,request_id:"req",request_revision:revision,original_name:id+".pdf"});
  }
  const inputs=await page("folder=category:en:inputs&q=%25");
  assert.deepEqual(inputs.fileRecords.map(row=>row.display_name),["shared_100%.mp4"]);
  assert.deepEqual((await page("project=p&q=%25&filter=other")).fileRecords.map(row=>row.display_name),["other%footage.mp4"]);
  assert.deepEqual(inputs.prefetched,[]);
  assert.deepEqual((await page("project=p&q=library.txt")).fileRecords,[]);
  assert.deepEqual((await page("folder=info")).fileRecords.map(row=>[row.id,row.source,row.folder_name]),[["request-document:current","request_document","info"]]);
  assert.deepEqual((await page("folder=info&q=old")).fileRecords,[]);
  await assert.rejects(page("project=other&folder=custom"),/unavailable/);
  await assert.rejects(page("client=other&project=p"),/unavailable/);
  await assert.rejects(page("library=1&folder=custom"),/unavailable/);
});
test("project lookahead stays bounded for wide projects and includes accurate first-page continuations",async t=>{
  const {db,page,folder,file}=setup(t);
  for (let n=0;n<32;n++) folder("extra-"+n,"root","custom");
  for (let n=0;n<30;n++) file("wide-"+n,"sources");
  const first=await page("project=p");
  assert.equal(first.folders.length,24);
  assert.equal(first.nextOffset,24);
  const second=await page("project=p&offset=24");
  assert.equal(new Set([...first.folders,...second.folders].map(row=>row.id)).size,33);
  assert.ok(first.prefetched.length<=16);
  assert.ok(Buffer.byteLength(JSON.stringify(first.prefetched))<101000);
  assert.ok(!JSON.stringify(first).includes("fileVersions"));
  db.sqlite.prepare("UPDATE aigc_folders SET sort_order=-1 WHERE id='film'").run();
  const again=await page("project=p");
  const inputs=again.prefetched.find(row=>row.folderId==="category:en:inputs");
  assert.ok(inputs);
  assert.equal(inputs.page.fileRecords.length,24);
  assert.equal(inputs.page.nextOffset,24);
});
test("new upload destinations inherit their physical rules, follow moves and paginate large category sets",async t=>{
  const {db,page,folder}=setup(t);
  for(let i=0;i<70;i++) folder("leaf-"+i,"preview","custom","","en");
  const start=await page("folder=category:en:production");
  assert.equal(start.uploadFolders.length,64);
  assert.equal(start.nextUploadOffset,64);
  const end=await page("folder=category:en:production&uploadOffset=64");
  assert.equal(end.uploadFolders.length,7);
  assert.ok([...start.uploadFolders,...end.uploadFolders].every(row=>row.upload_purpose==="video"));
  db.sqlite.prepare("UPDATE aigc_folders SET parent_folder_id='sources' WHERE id='custom'").run();
  const inputs=await page("folder=category:en:inputs");
  assert.ok(inputs.fileRecords.some(file=>file.id==="intro.mp4"));
  assert.deepEqual(inputs.uploadFolders.map(row=>[row.id,row.upload_purpose,row.root_code]),[["custom","mixed","02"]]);
});
test("one, 24 and growth-sized metadata batches reuse identical prepared SQL",async t=>{
  const {db,file}=setup(t);
  const fingerprints=new Set<string>();
  const batches:number[]=[];
  const prepare=db.prepare.bind(db);
  db.prepare=sql=>{
    const statement=prepare(sql);
    if (sql.includes("v.id IN (SELECT value FROM json_each(?))")) {
      fingerprints.add(sql);
      const bind=statement.bind.bind(statement);
      statement.bind=(...v)=>{ batches.push(JSON.parse(String(v[0])).length);return bind(...v); };
    }
    return statement;
  };
  for(const [start,stop] of [[0,1],[1,24],[24,72]]) {
    for(let i=start;i<stop;i++)file("shape-"+i,"sources");
    await readFileExplorer(db,"pm@test",new URLSearchParams("view=children&folder=category:en:inputs&q=shape"));
  }
  assert.deepEqual(batches,[1,24,24]);
  assert.equal(fingerprints.size,1);
});
test("all routes exclude missing, deleted, locked, orphaned and unauthorized data",async t=>{
  const {db,run,page}=setup(t);
  await assert.rejects(run("view=children","editor@test"),error=>(error as {status:number}).status===403);
  assert.equal(await run("view=children","unknown@test"),null);
  await assert.rejects(page("folder=absent"),/unavailable/);
  await assert.rejects(page("folder=category:en:quality"),/unavailable/);
  await assert.rejects(page("offset=-1"),/offset/);
  db.sqlite.prepare("UPDATE aigc_folders SET deleted_at='gone' WHERE id='hidden'").run();
  await assert.rejects(page("folder=custom"),/unavailable/);
  await assert.rejects(run("view=versions&file=intro.mp4"),/unavailable/);
  assert.deepEqual((await page("q=intro")).fileRecords,[]);
  db.sqlite.prepare("UPDATE aigc_folders SET deleted_at=NULL WHERE id='hidden'").run();
  db.insert("business_deletion_locks",{scope_id:"project:p"});
  await assert.rejects(page("project=p"),/unavailable/);
  assert.equal((await page("q=library.txt")).fileRecords.length,1);
  assert.deepEqual((await page("q=intro")).fileRecords,[]);
});

test("individual language, video, file and revision deletion locks hide only the affected branch",async t=>{
  const {db,page,run}=setup(t);
  db.sqlite.exec("UPDATE language_projects SET video_id='v' WHERE id='en'; UPDATE aigc_folders SET video_id='v' WHERE id='film'");
  const lock=(scope:string)=>db.insert("business_deletion_locks",{scope_id:scope});
  const unlock=()=>db.sqlite.exec("DELETE FROM business_deletion_locks");
  for (const scope of ["video:v","language:en"]) {
    lock(scope);
    const root=await page("project=p");
    assert.equal(root.folders.length,scope.startsWith("video") ? 0 : 1);
    assert.ok(!JSON.stringify(root).includes("intro.mp4"));
    assert.deepEqual((await page("q=intro")).fileRecords,[]);
    assert.equal((await page("q=library.txt")).fileRecords.length,1);
    await assert.rejects(page("folder=category:en:production"),/unavailable/);
    await assert.rejects(run("view=versions&file=intro.mp4"),/unavailable/);
    unlock();
  }
  lock("version:intro.mp41");
  assert.deepEqual((await page("folder=category:en:production")).fileRecords.map(row=>row.id),["intro.mp4"]);
  const history=await run("view=versions&file=intro.mp4&offset=24");
  assert.ok(history && "fileVersions" in history);
  assert.deepEqual(history.fileVersions.map(row=>row.version_number),[2]);
  lock("file:intro.mp4");
  assert.deepEqual((await page("q=intro")).fileRecords,[]);
  await assert.rejects(run("view=versions&file=intro.mp4"),/unavailable/);
});
