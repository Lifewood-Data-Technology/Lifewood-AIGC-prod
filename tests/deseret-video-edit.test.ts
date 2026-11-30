import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { POST } from "../app/api/workflow/route";
import { GET } from "../app/api/platform/route";
import { runWorkflowAction } from "../db/backend";
import { env } from "../runtime/node-environment";
import { contractDatabase } from "./support/contract-database";

const lead = "pm@example.test", sales = "owner@example.test";
const imported = { imported_video_ids: '["A","U"]', pending_aspect_video_ids: '["C","U"]' };
const readOnly = { code: "DESERET_ASPECT_READ_ONLY", status: 409 };
const multiline = "9:16, 16:9\n3:1";

function setup(t: TestContext) {
  const db = contractDatabase();
  t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
  t.after(() => db.sqlite.close());
  for (const [email, access] of [[lead,"project"],[sales,"client"]])
    db.insert("accounts", { id: email, email, name: access, status: "active", access_group: access, must_change_password: 0 });
  db.insert("clients", { id: "client", name: "Client", owner_email: sales, status: "Active" });
  for (const id of ["P", "Q"])
    db.insert("projects", { id, client_id: "client", name: id, project_owner_email: lead, status: "待分配" });
  for (const [id, ratio] of [["A",""], ["B","16:9"], ["C","1080×1350"], ["D","1:1"], ["U",multiline]])
    db.insert("project_videos", { id, name: id, video_code: id, project_id: id === "D" ? "Q" : "P",
      duration_seconds: id === "A" ? null : 60, aspect_ratio: ratio, revision: 5 });
  db.insert("deseret_project_links", { id: "P", deseret_project_id: "external", native_video_ids:'["A","B","C","U"]', snapshot_json: "{}", state_json: "{}", ...imported });
  const row = (id: string) => ({...db.sqlite.prepare("SELECT name, aspect_ratio, duration_seconds, revision FROM project_videos WHERE id=?").get(id)});
  const update = (id: string, rev: number, fields: Record<string,string> = {}, email = lead) =>
    runWorkflowAction(email, "project.video.update", {videoId: id, expectedRevision: String(rev), name: "Edited "+id, ...fields});
  return { db, row, update };
}

test("source and unchanged-value rules use the video's own mapping", async () => {
  const { videoAspectSource, editedVideoAspect } = await import("../db/deseret-video-aspect");
  for (const [id, expected] of [["A","deseret"],["B","manual"],["C","pending"],["U","deseret_pending"]])
    assert.equal(videoAspectSource(id, imported), expected);
  assert.equal(videoAspectSource("D", null), "manual");
  for (const damaged of [null, "{}", '["A",null]', "broken"])
    assert.equal(videoAspectSource("A", { ...imported, imported_video_ids: damaged }), "pending");
  for (const source of ["deseret", "deseret_pending"] as const) {
    for (const stored of ["", "1080×1350", multiline, "16:9"]) {
      assert.equal(editedVideoAspect({}, stored, source), stored);
      assert.equal(editedVideoAspect({aspectRatio:stored}, stored, source), stored);
      assert.throws(() => editedVideoAspect({aspectRatio:stored ? "" : "1:1"}, stored, source), readOnly);
    }
  }
});

test("rename, duration editing and refused changes preserve the video and audit atomically", async t => {
  const { db, row, update } = setup(t);
  await update("A",5);
  assert.deepEqual(row("A"), {name:"Edited A", aspect_ratio:"", duration_seconds:null, revision:6});
  await update("A",6,{durationSeconds:"",aspectRatio:""});
  const invalidFields: Record<string,string>[] = [{aspectRatio:"16:9"}, {durationSeconds:"0"}, {durationSeconds:"7201"}, {durationSeconds:"1.5"}];
  for (const fields of invalidFields) {
    const before = row("A"), count = db.count("audit_logs");
    await assert.rejects(update("A",7,{name:"Denied", ...fields}), fields.aspectRatio ? readOnly : /valid duration/);
    assert.deepEqual(row("A"), before);
    assert.equal(db.count("audit_logs"), count);
  }
  await update("A",7,{durationSeconds:"42",aspect_source:"manual",videos:'[{"aspectRatio":"9:16"}]'});
  assert.equal(row("A").duration_seconds,42);
  await assert.rejects(update("A",8,{durationSeconds:""}),/valid duration/);
  await assert.rejects(update("A",7), {status:409});
  await assert.rejects(update("A",8,{aspectRatio:"1:1",aspect_source:"manual"}), readOnly);
  await assert.rejects(update("missing",1), {status:403});
  await assert.rejects(update("A",8,{},sales), {status:403});
  await update("U",5,{aspectRatio:multiline});
  assert.equal(row("U").duration_seconds,60);
  await assert.rejects(update("U",6,{aspectRatio:multiline.replace(" ", "  ")}), readOnly);
  await update("C",5);
  assert.equal(row("C").aspect_ratio,"1080×1350");
  await assert.rejects(update("C",6,{aspectRatio:"4:5"}),/valid duration and aspect/);
  await update("C",6,{aspectRatio:"9:16"});
  for (const id of ["B","D"]) {
    await assert.rejects(update(id,5,{durationSeconds:"60", aspectRatio:"4:5",aspect_source:"deseret"}),/valid duration and aspect/);
    await update(id,5,{durationSeconds:"60", aspectRatio:"1:1"});
  }
});

test("the workflow and platform routes return current revisions, row-level sources and the 409 code", async t => {
  setup(t);
  t.mock.getter(env, "WASABI_BUCKET", () => "test-bucket");
  t.mock.getter(env, "WASABI_REGION", () => "test-region");
  t.mock.getter(env, "WASABI_ENDPOINT", () => "https://storage.invalid");
  const headers = { "x-lifewood-actor-email":lead, "content-type":"application/json" };
  async function list() {
    const res = await GET(new Request("https://aigc.test/api/platform", {headers}));
    assert.equal(res.status,200);
    return (await res.json()).videos as { id:string; revision:number; aspect_source:string }[];
  }
  async function post(id: string, fields: Record<string,string> = {}) {
    const video = (await list()).find(item => item.id === id)!;
    return POST(new Request("https://aigc.test/api/workflow", { method:"POST", headers,
      body: JSON.stringify({action:"project.video.update",payload:{videoId:id,name:"Renamed "+id,expectedRevision:String(video.revision),...fields}}) }));
  }
  const listed = await list();
  assert.deepEqual(Object.fromEntries(listed.map(v => [v.id,v.aspect_source])),{A:"deseret",B:"manual",C:"pending",D:"manual",U:"deseret_pending"});
  assert.doesNotMatch(JSON.stringify(listed), /imported_video_ids|pending_aspect_video_ids/);
  assert.equal((await post("A")).status,200);
  assert.equal((await post("A",{aspectRatio:""})).status,200);
  const rejected = await post("A",{aspectRatio:"16:9"});
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).code, readOnly.code);
  assert.equal((await post("B",{aspectRatio:"1:1",durationSeconds:"60"})).status,200);
  assert.equal((await post("B",{aspectRatio:"21:9",durationSeconds:"60"})).status,400);
});

test("source changing to Deseret between lookup and commit prevents the former manual edit", async t => {
  const { db, row, update } = setup(t);
  const batch = db.batch.bind(db);
  t.mock.method(db, "batch", async (statements: Parameters<typeof batch>[0]) => {
    db.sqlite.prepare("UPDATE deseret_project_links SET imported_video_ids=? WHERE id='P'").run('["A","B","U"]');
    return batch(statements);
  });
  await assert.rejects(update("B",5,{durationSeconds:"60",aspectRatio:"1:1"}),{status:409});
  assert.equal(row("B").aspect_ratio,"16:9");
  assert.equal(db.count("audit_logs"),0);
});

test("a damaged registered source list preserves the stored ratio on every native save", async t => {
  const { db, row, update } = setup(t);
  for (const [column, id] of [["imported_video_ids","A"],["pending_aspect_video_ids","U"]]) {
    db.sqlite.prepare("UPDATE deseret_project_links SET imported_video_ids=?,pending_aspect_video_ids=? WHERE id='P'")
      .run(imported.imported_video_ids, imported.pending_aspect_video_ids);
    db.sqlite.exec(`UPDATE deseret_project_links SET ${column}='broken' WHERE id='P'`);
    const before = row(id);
    const audits = db.count("audit_logs");
    await assert.rejects(update(id,5,{aspectRatio:"1:1"}), {status:409,code:"DESERET_ASPECT_CONFIRMATION_REQUIRED"});
    assert.equal(db.count("audit_logs"),audits);
    assert.deepEqual(row(id),before);
    await update(id,5);
    await update(id,6,{aspectRatio:String(before.aspect_ratio)});
    assert.equal(row(id).aspect_ratio,before.aspect_ratio);
  }
});
