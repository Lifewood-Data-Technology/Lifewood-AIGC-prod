import assert from "node:assert/strict";
import {test, type TestContext} from "node:test";
import mysql from "mysql2/promise";
import {MySqlDatabase} from "../db/mysql/driver";
import {POST} from "../app/api/workflow/route";
import {auditMutationResponse} from "../runtime/audit-request";
import {businessLifecycleResponse} from "../runtime/business-lifecycle-request";
import {env} from "../runtime/node-environment";
import {contractDatabase} from "./support/contract-database";
import {confirmPlatformToken} from "../lib/platform-sync";

function setup(t:TestContext) {
  const db=contractDatabase(), pm="pm@example.test", task=crypto.randomUUID();
  t.mock.getter(env,"DB",()=>db as unknown as typeof env.DB);
  t.after(()=>db.sqlite.close());
  for(const [email,group] of [[pm,"project"],["e","production"],["q","quality"],["old","quality"]])
    db.insert("accounts",{id:email,email,name:email.toUpperCase(),status:"active",access_group:group,must_change_password:0});
  db.insert("clients",{id:"client",status:"Active"});
  db.insert("projects",{id:"P",project_owner_email:pm,client_id:"client",status:"待分配"});
  for(const id of [task,"sibling"])db.insert("language_projects",{id,video_id:id,project_id:"P",status:"待分配",revision:1});
  const targets=JSON.stringify([{id:task,revision:1}]);
  const send=async(payload:Record<string,string>,actor=pm)=>{
    const req=new Request("https://synthetic.invalid/api/workflow",{method:"POST",headers:{"content-type":"application/json","x-lifewood-actor-email":actor,"x-lifewood-submission":crypto.randomUUID()},body:JSON.stringify({action:"project.schedule",payload:{targets,...payload}})});
    const res=await auditMutationResponse(req,db,r=>businessLifecycleResponse(r,db,POST));
    return {body:await res.json(),status:res.status};
  };
  return {db,send,task};
}
const editor={role:"editor",assigneeEmail:"e"}, reviewer={role:"reviewer",assigneeEmail:"q"};

test("dual assignment, mixed handover, snapshot and redacted conflict audit",async t=>{
  const {db,send,task}=setup(t);
  db.sqlite.prepare("UPDATE language_projects SET reviewer_email='old' WHERE id=?").run(task);
  const assignments=JSON.stringify([editor,{...reviewer,reason:"private-reason",notes:"private-notes"}]);
  const result=await send({assignments});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(result.body.tasks,[{id:task,revision:2,editor_email:"e",editor_name:"E",reviewer_email:"q",reviewer_name:"Q",updated_at:result.body.tasks[0].updated_at,status:"制作中"}]);
  assert.equal(db.count("language_assignment_history"),1);
  assert.equal(db.count("handover_records"),1);
  assert.equal(db.count("notifications"),3);
  const stale=await send({assignments});
  assert.equal(stale.status,409);assert.equal(stale.body.code,"ASSIGNMENT_TASK_CHANGED");
  const row=db.sqlite.prepare("SELECT details FROM audit_logs WHERE action='request.workflow.failure'").get()!;
  const details=JSON.parse(String(row.details));
  assert.deepEqual(details.targets,[{id:task,revision:1,currentRevision:2}]);
  assert.deepEqual(details.roles,["editor","reviewer"]);
  assert.deepEqual(Object.keys(details).sort(),["action","code","method","roles","status","targets"]);
  assert.doesNotMatch(String(row.details),/private|assigneeEmail|cookie/i);
});

test("legacy protocol and whole-batch rejection preserve previous assignments",async t=>{
  const {db,send,task}=setup(t);
  const batch=JSON.stringify([{id:task,revision:1},{id:"sibling",revision:0}]);
  assert.equal((await send({targets:batch,assignments:JSON.stringify([editor,reviewer])})).body.code,"ASSIGNMENT_TASK_CHANGED");
  for(const table of ["language_assignment_history","handover_records","notifications"])assert.equal(db.count(table),0);
  assert.equal(db.count("language_projects","revision=1"),2);
  assert.equal((await send(editor,"e")).status,403);
  assert.equal((await send(editor)).body.tasks[0].revision,2);
  const targets=JSON.stringify([{id:task,revision:2}]);
  assert.equal((await send({...editor,targets})).body.code,"ASSIGNEE_ALREADY_ASSIGNED");
  db.sqlite.prepare("UPDATE language_projects SET reviewer_email='old' WHERE id=?").run(task);
  assert.equal((await send({...reviewer,targets})).body.code,"REASSIGNMENT_REQUIRES_HANDOVER");
  db.insert("handover_records",{id:"pending",status:"pending",language_project_id:task});
  assert.equal((await send({...reviewer,targets})).body.code,"HANDOVER_PENDING");
  db.sqlite.prepare("UPDATE language_projects SET status='已终止' WHERE id=?").run(task);
  assert.equal((await send({...reviewer,targets})).body.code,"TASK_CLOSED");
});
test("failed and cancelled platform reads leave the token available for another poll",async()=>{
  const confirmed={current:"old"};
  await assert.rejects(confirmPlatformToken("new",confirmed,async()=>{throw Error("timeout");},()=>true));
  assert.equal(confirmed.current,"old");
  await confirmPlatformToken("new",confirmed,async()=>{},()=>false);
  assert.equal(confirmed.current,"old");
  await confirmPlatformToken("new",confirmed,async()=>{},()=>true);
  assert.equal(confirmed.current,"new");
});

test("attachments of either role acquire the version deletion lock before any assignment",async t=>{
  const {db,send}=setup(t);
  db.insert("business_deletion_locks",{scope_id:"version:locked-version",job_id:"other"});
  const assignments="  "+JSON.stringify([editor,{...reviewer,attachmentIds:["locked-version"]}]);
  const result=await send({assignments});
  assert.equal(result.body.code,"BUSINESS_DELETED");
  assert.equal(db.count("language_assignment_history"),0);
  const details=JSON.parse(String(db.sqlite.prepare("SELECT details FROM audit_logs WHERE action='request.workflow.failure'").get()?.details));
  assert.deepEqual(details.roles,["editor","reviewer"]);
});

test("Deseret editor replacement freezes only the outgoing checkpoint and records the archive verification",async t=>{
  const {db,send,task}=setup(t);
  db.insert("deseret_project_links",{id:"P",deseret_project_id:"external",state_json:JSON.stringify({intake:"accepted"})});
  db.sqlite.prepare("UPDATE language_projects SET editor_email='outgoing' WHERE id=?").run(task);
  for(const [id,owner,version] of [["own","outgoing",1],["newer","another",2]]) {
    db.insert("production_checkpoints",{id,language_project_id:task,editor_email:owner,version_number:version,checkpoint_number:version,status:"ready",updated_at:"now"});
  }
  const result=await send({assignments:JSON.stringify([{...editor,reason:"handover",notes:"cut"},reviewer])});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(db.count("production_checkpoints","id='own' AND status='frozen'"),1);
  assert.equal(db.count("production_checkpoints","id='newer' AND status='ready'"),1);
  assert.equal(db.count("deseret_task_handovers","verification='pending' AND to_editor_email='e'"),1);
  assert.equal(db.count("handover_records"),1);
});

test("a failure on the second task rolls back earlier writes in the same transaction",async t=>{
  const {db,send,task}=setup(t);
  db.sqlite.exec("CREATE TRIGGER synthetic_failure BEFORE UPDATE ON language_projects WHEN OLD.id='sibling' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  const result=await send({targets:JSON.stringify([{id:task,revision:1},{id:"sibling",revision:1}]),assignments:JSON.stringify([editor,reviewer])});
  assert.equal(result.body.code,"SUBMISSION_UNCONFIRMED");
  assert.equal(db.count("language_projects","revision=1"),2);
  assert.equal(db.count("language_assignment_history"),0);
  assert.equal(db.count("audit_logs","action='project.schedule'"),0);
  assert.equal(db.count("notifications"),0);
});

test("reviewed batch can omit a role already effective on one task",async t=>{
  const {db,send,task}=setup(t);
  db.sqlite.prepare("UPDATE language_projects SET editor_email='e' WHERE id=?").run(task);
  const result=await send({targets:JSON.stringify([{id:task,revision:1},{id:"sibling",revision:1}]),assignments:JSON.stringify([{...editor,targetIds:["sibling"]},reviewer])});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(db.count("language_projects","revision=2 AND editor_email='e' AND reviewer_email='q'"),2);
  assert.equal(db.count("notifications","recipient_email='e'"),1);
});

const disposableMysql = process.env.LIFEWOOD_MIGRATION_TEST_MYSQL_URL;
test("concurrent MySQL assignment confirmations return one snapshot and one explicit version conflict", {skip:!disposableMysql}, async t=>{
  const {db:fixture,task}=setup(t);
  const admin = await mysql.createConnection(disposableMysql!);
  const database = "lw_assign_"+crypto.randomUUID().replaceAll("-","").slice(0,16);
  try {
    await admin.query("CREATE DATABASE "+database+" CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin");
    await admin.changeUser({database});
    const {runMigrations}=await import("../scripts/mysql-migrate.mjs");
    await runMigrations(admin);
    for (const id of [task,"sibling"]) fixture.insert("project_videos",{id,project_id:"P",name:id,video_code:id});
    for (const table of ["accounts","clients","projects","project_videos","language_projects"]) {
      for (const row of fixture.sqlite.prepare("SELECT * FROM "+table).all()) {
        const entries = Object.entries(row).filter(([key])=>!key.startsWith("__"));
        await admin.query("INSERT INTO "+table+" ("+entries.map(([key])=>"`"+key+"`").join(",")+") VALUES ("+entries.map(()=>"?").join(",")+")",entries.map(([,value])=>value));
      }
    }
    const db = new MySqlDatabase({uri:disposableMysql,database,charset:"utf8mb4_bin",timezone:"Z"});
    try {
      t.mock.getter(env,"DB",()=>db);
      const request=()=>new Request("http://localhost/api/workflow",{method:"POST",headers:{"content-type":"application/json","x-lifewood-submission":crypto.randomUUID(),"x-lifewood-actor-email":"pm@example.test"},
        body:JSON.stringify({action:"project.schedule",payload:{targets:JSON.stringify([{id:task,revision:1}]),assignments:JSON.stringify([editor,reviewer])}})});
      const results=await Promise.all([POST(request()),POST(request())]);
      const rows=await Promise.all(results.map(async response=>({status:response.status,body:await response.json()})));
      assert.deepEqual(rows.map(row=>row.status).sort(),[200,409],JSON.stringify(rows));
      assert.equal(rows.find(row=>row.status===409)?.body.code,"ASSIGNMENT_TASK_CHANGED");
      assert.equal(rows.find(row=>row.status===200)?.body.tasks[0].revision,2);
      assert.equal(Number((await db.prepare("SELECT COUNT(*) n FROM language_assignment_history").first())?.n),1);
    } finally {await db.close();}
  } finally {
    try {await admin.query("DROP DATABASE IF EXISTS "+database);} finally {await admin.end();}
  }
});

// Iteration A (2026-12-10): the day production starts is chosen at assignment (default today) and recorded once.
const businessDay=(offset=0)=>new Date(Date.parse(new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Singapore",year:"numeric",month:"2-digit",day:"2-digit"}).format(Date.now())+"T00:00:00Z")+offset*86400000).toISOString().slice(0,10);
const startOf=(db:ReturnType<typeof contractDatabase>,id:string)=>({...db.sqlite.prepare("SELECT production_start_date d,status s FROM language_projects WHERE id=?").get(id)} as {d:string|null;s:string});

test("assignment into production records the chosen start day once; reassignment and partial assignment keep it",async t=>{
  const {db,send,task}=setup(t);
  db.insert("accounts",{id:"e2",email:"e2",name:"E2",status:"active",access_group:"production",must_change_password:0});
  const chosen=businessDay(-2);
  const first=await send({assignments:JSON.stringify([editor,reviewer]),productionStartDate:chosen});
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.deepEqual(startOf(db,task),{d:chosen,s:"制作中"});
  // A later reassignment (still in production) never moves the recorded day, whatever date is sent.
  const again=await send({targets:JSON.stringify([{id:task,revision:2}]),assignments:JSON.stringify([{role:"editor",assigneeEmail:"e2",reason:"leave",notes:"handover"}]),productionStartDate:businessDay()});
  assert.equal(again.status,200,JSON.stringify(again.body));
  assert.deepEqual(startOf(db,task),{d:chosen,s:"制作中"});
  // Only one role filled: the task stays unassigned and no day is recorded.
  const partial=await send({targets:JSON.stringify([{id:"sibling",revision:1}]),assignments:JSON.stringify([editor])});
  assert.equal(partial.status,200,JSON.stringify(partial.body));
  assert.deepEqual(startOf(db,"sibling"),{d:null,s:"待分配"});
  // Completing it without a chosen day records today's business date.
  const rest=await send({targets:JSON.stringify([{id:"sibling",revision:2}]),assignments:JSON.stringify([reviewer])});
  assert.equal(rest.status,200,JSON.stringify(rest.body));
  assert.deepEqual(startOf(db,"sibling"),{d:businessDay(),s:"制作中"});
});

test("an invalid production start day is refused before anything changes",async t=>{
  const {db,send,task}=setup(t);
  for(const bad of ["2026-02-30","10/12/2026",businessDay(400)]) {
    const res=await send({assignments:JSON.stringify([editor,reviewer]),productionStartDate:bad});
    assert.equal(res.status,422,bad);assert.equal(res.body.code,"INVALID_PRODUCTION_START_DATE",bad);
  }
  assert.deepEqual(startOf(db,task),{d:null,s:"待分配"});
});

test("an editor's first progress report on a waiting task records the start day only when none is recorded",async t=>{
  const {PROGRESS_ENTERS_PRODUCTION_SQL}=await import("../db/backend");
  const {db}=setup(t);
  db.insert("language_projects",{id:"waiting",video_id:"waiting",project_id:"P",status:"待制作",revision:1});
  db.insert("language_projects",{id:"dated",video_id:"dated",project_id:"P",status:"待制作",revision:1,production_start_date:"2026-12-01"});
  db.insert("language_projects",{id:"running",video_id:"running",project_id:"P",status:"制作中",revision:1});
  for(const id of ["waiting","dated","running"]) db.sqlite.prepare(PROGRESS_ENTERS_PRODUCTION_SQL).run("2026-12-10","2026-12-10T08:00:00Z",id);
  assert.deepEqual(startOf(db,"waiting"),{d:"2026-12-10",s:"制作中"});
  assert.deepEqual(startOf(db,"dated"),{d:"2026-12-01",s:"制作中"});
  assert.deepEqual(startOf(db,"running"),{d:null,s:"制作中"},"a task already in production is not given a day by a later report");
});
