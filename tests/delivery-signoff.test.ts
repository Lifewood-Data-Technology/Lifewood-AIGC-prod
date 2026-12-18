import assert from "node:assert/strict";
import {test, type TestContext} from "node:test";
import {initialDirectory} from "../db/admin-directory-store";
import {runWorkflowAction} from "../db/backend";
import {PublicError} from "../lib/security-controls";
import {env} from "../runtime/node-environment";
import type {DatabaseStatement} from "../db/database";
import {contractDatabase} from "./support/contract-database";

const operations = [
  {action: "sales.customer_feedback", decision: "confirmed", stage: "待客户预览", next: "已交付"},
  {action: "sales.customer_feedback", decision: "revision", stage: "待客户预览", next: "待最终确认"},
  {action: "project.deliver", decision: "", stage: "待交付", next: "已交付"},
] as const;

function fixture(t: TestContext, operation: typeof operations[number]) {
  const db = contractDatabase();
  t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
  t.after(() => db.sqlite.close());
  for (const [email, group] of [["pm","project"],["other","project"],["sales","client"],["foreign","client"],["system","system"]]) {
    db.insert("accounts", {id:email,email,name:email,status:"active",access_group:group,must_change_password:0});
  }
  const directory = initialDirectory();
  directory.roles.find(role => role.id === "project")!.permissions.push("delivery.confirm");
  directory.memberships = ["pm","other"].map(email => ({email,roleId:"project",departmentId:null,positionId:null}));
  db.insert("settings", {key:"admin.directory.v1",value:JSON.stringify(directory)});
  db.insert("clients", {id:"C", status:"Active"});
  db.insert("projects", {id:"P",client_id:"C",name:"Example",status:operation.stage,project_owner_email:"pm",sales_email:"sales"});
  db.insert("language_projects", {id:"T",project_id:"P",video_id:"V",status:operation.stage,revision:3});
  db.insert("aigc_folders", {id:"F",language_project_id:"T",project_id:"P",folder_code:"05.final",parent_folder_id:null});
  db.insert("aigc_files", {id:"cut",folder_id:"F",language_project_id:"T",current_version_id:"v2",file_kind:"video",status:"qc_approved"});
  db.insert("aigc_file_versions", {id:"v2",file_id:"cut",mime_type:"video/mp4",version_number:2});
  db.insert("project_files", {id:"v2",project_id:"P",language_project_id:"T",status:"qc_approved",mime_type:"video/mp4",version:2});
  const submit = (email: string, revision = "3") => runWorkflowAction(email, operation.action, {
    fileId:"v2", languageProjectId:"T", expectedRevision:revision, decision:operation.decision, comments:"Customer notes", notes:"Delivered",
  });
  return {db,submit};
}

const denied = (error: unknown) => error instanceof PublicError && error.status === 403;
test("Policy B keeps customer revision and project pause local for a bound Ticket", async t => {
  const {db,submit}=fixture(t,operations[1]);
  const config={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"71",HUBSPOT_PIPELINE_ID:"72"};
  for(const [key,value] of Object.entries(config)){
    const old=process.env[key];
    t.after(()=>{if(old===undefined) delete process.env[key]; else process.env[key]=old;});
    process.env[key]=value;
  }
  db.sqlite.prepare("INSERT INTO hubspot_connections(id,portal_id,pipeline_id,mode,cursor_json) VALUES(?,?,?,'controlled_bidirectional','{}')").run("conn","71","72");
  db.sqlite.prepare("INSERT INTO hubspot_object_links(id,connection_id,external_object_id,client_id,project_id,language_project_id,binding_mode,sync_state,raw_snapshot_json,intake_flags_json) VALUES('link','conn','73','C','P','T','manual_bind','synced','{}','[]')").run();
  assert.equal(db.count("hubspot_connections","outbound_milestones=1"),1);
  await submit("sales");
  assert.equal(db.count("feedback"),1);
  assert.equal(db.count("hubspot_sync_jobs"),0);
  db.sqlite.prepare("UPDATE language_projects SET status='制作中' WHERE id='T'").run();
  await runWorkflowAction("pm","project.pause",{languageProjectId:"T"});
  assert.equal(db.count("language_projects","status='已暂停'"),1);
  assert.equal(db.count("hubspot_sync_jobs"),0);
  db.sqlite.prepare("UPDATE hubspot_connections SET mode='off' WHERE singleton=1").run();
  await assert.rejects(runWorkflowAction("sales","sales.project_request.create",{
    clientId:"C",name:"Blocked Off",requirements:"Spec",dueDate:"2099-01-01",languages:'["en-US"]',source:"hubspot",
  }),denied);
  db.sqlite.prepare("UPDATE hubspot_connections SET mode='readonly_poll' WHERE singleton=1").run();
});

test("customer sign-off accepts HubSpot acceptance only as Accepted on approval and never on revision", async t => {
  const unprocessable = (code: string) => (error: unknown) => error instanceof PublicError && error.status === 422 && error.code === code;
  for (const [operation, extra, code] of [
    [operations[1], {acceptance_status:"Accepted"}, "HUBSPOT_ACCEPTANCE_NOT_APPLICABLE"],
    [operations[1], {acceptance_date:"2099-01-01"}, "HUBSPOT_ACCEPTANCE_NOT_APPLICABLE"],
    [operations[0], {acceptance_status:"Partially Accepted"}, "HUBSPOT_ACCEPTANCE_INVALID"],
    [operations[0], {acceptance_status:""}, "HUBSPOT_ACCEPTANCE_INVALID"],
  ] as const) await t.test(`${operation.decision} ${JSON.stringify(extra)}`, async sub => {
    const {db} = fixture(sub, operation);
    await assert.rejects(runWorkflowAction("sales", operation.action, {fileId:"v2", languageProjectId:"T", expectedRevision:"3",
      decision:operation.decision, comments:"Customer notes", ...extra}), unprocessable(code));
    assert.equal(db.count("language_projects", "status='待客户预览' AND revision=3"), 1);
    for (const table of ["feedback","deliveries","notifications","audit_logs"]) assert.equal(db.count(table), 0);
  });
  await t.test("approval with Accepted records the delivery under its receipt id", async sub => {
    const {db} = fixture(sub, operations[0]);
    await runWorkflowAction("sales", "sales.customer_feedback", {fileId:"v2", languageProjectId:"T", expectedRevision:"3",
      decision:"confirmed", comments:"Customer notes", acceptance_status:"Accepted"});
    assert.equal(db.count("language_projects", "status='已交付' AND revision=4"), 1);
    const [delivery] = db.sqlite.prepare("SELECT id FROM deliveries").all();
    assert.match(String(delivery.id), /^[0-9a-f-]{36}$/);
  });
});

for (const operation of operations) {
  const label = operation.action + " " + operation.decision;
  test(label + " records the assigned signer's role and advances exactly one task revision", async t => {
    for (const email of ["pm","sales"]) await t.test(email, async sub => {
      const {db,submit} = fixture(sub, operation);
      await submit(email);
      assert.equal(db.count("language_projects", "status=? AND revision=4", operation.next), 1);
      const role = email === "pm" ? "project" : "client";
      assert.equal(db.count("notifications", "actor_email=? AND actor_role=? AND event_action=?",email,role,operation.action), 1);
      const audits = db.sqlite.prepare("SELECT actor_email,details FROM audit_logs").all();
      assert.ok(audits.length > 0);
      for (const row of audits) {
        assert.equal(row.actor_email, email);
        assert.equal(JSON.parse(String(row.details)).actorRole, role);
      }
      assert.equal(db.count("deliveries","owner_email=?",email), operation.next === "已交付" ? 1 : 0);
      assert.equal(db.count("feedback","owner_email=?",email), operation.action === "sales.customer_feedback" ? 1 : 0);
    });
  });

  test(label + " enforces individual grants, project responsibility, lifecycle and stage revision", async t => {
    const {db,submit} = fixture(t, operation);
    for (const email of ["other","foreign","system"]) await assert.rejects(submit(email), denied);
    for (const key of ["delivery.manage","projects.manage"]) {
      db.insert("account_permissions", {account_email:"pm",permission_key:key,allowed:0});
      await assert.rejects(submit("pm"), denied);
      db.sqlite.prepare("DELETE FROM account_permissions WHERE account_email=? AND permission_key=?").run("pm",key);
    }
    await assert.rejects(submit("pm","2"), error => error instanceof PublicError && error.status === 409);
    db.sqlite.prepare("UPDATE projects SET deleted_at='removed' WHERE id='P'").run();
    await assert.rejects(submit("pm"), denied);
    assert.equal(db.count("language_projects", "revision=3"), 1);
    for (const table of ["feedback","deliveries","notifications","audit_logs"]) assert.equal(db.count(table), 0);
  });

  test(label + " retains the publisher review guard for the assigned manager", async t => {
    const {db,submit} = fixture(t, operation);
    const state = {revision:1,scenes:[],packages:[],feedback:[],authorFeedback:[],stage:"review"};
    db.insert("deseret_project_links", {id:"P",state_json:JSON.stringify(state)});
    const code = operation.action === "project.deliver" ? "DESERET_FINAL_APPROVAL_REQUIRED" : "DESERET_REVIEW_REQUIRED";
    await assert.rejects(submit("pm"), error => error instanceof PublicError && error.code === code);
    assert.equal(db.count("language_projects", "revision=3"), 1);
  });
}

test("PM counts a feedback once, preserves deliveries, validates reasons and serializes assignments",async t=>{
  const {db,submit}=fixture(t,operations[1]);
  db.sqlite.exec("UPDATE language_projects SET editor_email='editor'");
  db.insert("deliveries",{id:"original",project_id:"P",language_project_id:"T",notes:"old"});
  await submit("sales");
  const resolve=(reworkReasons:string,outcome="assign_revision")=>runWorkflowAction("pm","project.customer_feedback.resolve",{
    feedbackId:String(db.sqlite.prepare("SELECT id FROM feedback WHERE status='Pending PM review'").get()?.id),outcome,reworkReasons});
  for(const value of ["","Unknown","Other;Bad","Other;"]) await assert.rejects(resolve(value),{status:422});
  await resolve("","request_details");
  assert.equal(db.count("feedback","rework_number IS NOT NULL"),0);
  await submit("sales","5");
  // Match the MySQL adapter's per-batch lock on this single SQLite connection.
  const batch=db.batch.bind(db);
  let tail=Promise.resolve();
  db.batch=<T>(statements:DatabaseStatement[])=>{
    const pending=tail.then(()=>batch<T>(statements));
    tail=pending.then(()=>{},()=>{});
    return pending;
  };
  const attempts=await Promise.allSettled([resolve("Other;Quality Issue"),resolve("Other;Quality Issue")]);
  assert.equal(attempts.filter(x=>x.status==="fulfilled").length,1);
  assert.equal(attempts.find(x=>x.status==="rejected")?.reason.status,409);
  assert.match(attempts.find(x=>x.status==="rejected")?.reason.message,/feedback/i);
  assert.equal(db.count("feedback","rework_number=1 AND rework_reasons='Quality Issue;Other' AND rework_confirmed_email='pm' AND rework_confirmed_at IS NOT NULL AND rework_completed_at IS NULL AND summary='Customer notes'"),1);
  assert.equal(db.count("notifications","type='customer_revision'"),1);
  const {completePreviewRework,qualityReviewTransition}=await import("../db/deseret-quality-review");
  const rejected=await qualityReviewTransition(db,"P","T","v2",false);
  await db.batch(completePreviewRework(db,"T",rejected.nextStatus,"2026-12-18T00:00:00Z"));
  assert.equal(db.count("feedback","rework_number IS NOT NULL"),1);
  assert.equal(db.count("feedback","rework_completed_at IS NOT NULL"),0);
  for(const status of ["质检驳回","制作中","待客户预览"]) {
    await db.batch(completePreviewRework(db,"T",status,"2026-12-18T00:00:00Z"));
    assert.equal(db.count("feedback","rework_completed_at IS NOT NULL"),Number(status==="待客户预览"));
  }
  db.sqlite.exec("UPDATE language_projects SET status='待客户预览'; UPDATE project_files SET status='qc_approved'; UPDATE aigc_files SET status='qc_approved'");
  await submit("sales","7");
  await resolve("Other");
  assert.equal(db.count("feedback","rework_number=2 AND rework_completed_at IS NULL"),1);
  assert.equal(db.count("deliveries","id='original' AND notes='old'"),1);
});

test("PM resolution rejects stale displayed revision even if feedback is still pending",async t=>{
  const {db,submit}=fixture(t,operations[1]);
  await submit("sales");
  const feedbackId=String(db.sqlite.prepare("SELECT id FROM feedback").get()!.id);
  await assert.rejects(runWorkflowAction("pm","project.customer_feedback.resolve",{feedbackId,expectedRevision:"3",outcome:"request_details"}),{status:409,code:"STALE_RECORD"});
  assert.equal(db.count("feedback","status='Pending PM review'"),1);
});
