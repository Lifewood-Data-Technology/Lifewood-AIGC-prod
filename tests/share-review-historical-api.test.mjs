// Runs under run-mysql-group.mjs on the leased historical fixture. Business reads only.
import assert from "node:assert/strict";
import {DatabaseSync} from "./database-fixture.mjs";
import {assertLocal,loginSeed} from "./local-fixtures.mjs";

const base=process.env.AIGC_TEST_BASE_URL;
assertLocal(base);
assert.equal(process.env.AIGC_TEST_DATABASE,"mysql");
const db=new DatabaseSync(process.env.AIGC_TEST_DB,{readOnly:true}),sessions=[];
const route="/api/tasks/lang-hero-en/review";
async function get(path,status,cookie) {
  const response=await fetch(base+path,{headers:cookie?{cookie}:{},redirect:"manual"});
  assert.equal(response.status,status,path.split("?")[0]);
  return response.json();
}
try {
  const migration=db.prepare("SELECT completed FROM _lifewood_migrations WHERE version='0013'").get();
  assert.equal(Number(migration?.completed),1);
  const old=db.prepare("SELECT scope_type,language_project_id,prefill_contact,token FROM share_links WHERE id='share-hero-en'").get();
  assert.ok(old,"Historical single-file share missing");
  assert.deepEqual([old.scope_type,old.language_project_id,Number(old.prefill_contact)],["file",null,0]);
  const token=new URLSearchParams({token:old.token});
  assert.equal((await get("/api/shares?"+token,410)).code,"LINK_INVALID");
  assert.equal((await get("/api/share-review/comments?scope=all&"+token,410)).code,"LINK_INVALID");

  const cookies={};
  for(const [role,local] of Object.entries({sales:"amelia.tan",pm:"maya.chen",editor:"noah.lee",quality:"ethan.wong",admin:"admin"})){
    cookies[role]=await loginSeed(base,local+"@lifewood-aigc.demo");
    sessions.push(cookies[role]);
  }
  // The imported project_files ID matches the logical file ID. The immutable v4 has a different ID.
  // Refuse to guess a match by title, latest pointer or the neighboring language's QC decision.
  for(const role of ["sales","pm"]){
    const metadata=await get(route,200,cookies[role]);
    assert.deepEqual([metadata.scopeType,metadata.taskId,metadata.role,metadata.latestVersionId],
      ["language_task","lang-hero-en",role,null]);
    assert.deepEqual(metadata.versions,[]);
    const page=await get(route+"/comments?scope=all",200,cookies[role]);
    assert.deepEqual([page.comments,page.total,page.nextCursor],[[],0,null]);
    await get(route+"/media?versionId=file-hero-en-v4&asset=video&intent=play&access=1",404,cookies[role]);
  }
  for(const role of ["editor","quality","admin"])await get(route,403,cookies[role]);
  await get("/api/tasks/lang-orchid-en/review",404,cookies.sales);
  await get(route,401);
} finally {
  try {
    for(const cookie of sessions)assert.equal((await fetch(base+"/api/session",{method:"DELETE",headers:{cookie}})).status,204);
  } finally {db.close();}
}
console.log("SHARE_REVIEW_HISTORICAL passed: 0013, preserved file share, exact version membership and five-role review scope");
