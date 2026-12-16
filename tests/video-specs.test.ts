// Iteration A (2026-12-10): one video in several specs (aspect ratio / duration → languages), and accepting a request
// before its videos are split ("plan videos later").
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { register } from "node:module";
import { productionBusinessDay,runWorkflowAction } from "../db/backend";
import { HUBSPOT_WAKE_DELAY_MS,setHubSpotOutboundWaker } from "../db/hubspot-integration";
import { editedVideoAspect } from "../db/deseret-video-aspect";
import { env } from "../runtime/node-environment";
import { contractDatabase } from "./support/contract-database";
import { duplicateVideoSpecs, expandVideoSpecs, videoAspectRatios, videoSpecSuffixes } from "../lib/video-specs";
import { hubspotTicketSubject } from "../lib/hubspot-ticket-subject";

register("./support/tsx-load.mjs", import.meta.url);
const PM = "pm@example.test", SALES = "sales@example.test", DUE = "2099-12-31";
const spec = (aspectRatio: string, durationSeconds: string | number, languages: string[] = ["en-US"]) => ({ aspectRatio, durationSeconds, languages });

test("the aspect ratio list is shared by planning, project videos and manual edits", () => {
  assert.deepEqual([...videoAspectRatios], ["16:9", "9:16", "1:1", "4:3", "4:5", "21:9"]);
  for (const ratio of videoAspectRatios) assert.equal(editedVideoAspect({ aspectRatio: ratio }, "16:9", "manual"), ratio);
  assert.throws(() => editedVideoAspect({ aspectRatio: "3:2" }, "16:9", "manual"), /valid duration and aspect/);
  // Deseret-managed ratios stay read-only whatever the list holds.
  assert.throws(() => editedVideoAspect({ aspectRatio: "4:3" }, "16:9", "deseret"), /managed by Deseret/);
  assert.equal(editedVideoAspect({ aspectRatio: "16:9" }, "16:9", "deseret"), "16:9");
});

test("specs of one video are told apart by what differs, and a single spec keeps the name", () => {
  assert.deepEqual(videoSpecSuffixes([spec("16:9", 60)]), [""]);
  assert.deepEqual(videoSpecSuffixes([spec("16:9", 60), spec("4:3", 60)]), ["16:9", "4:3"]);
  assert.deepEqual(videoSpecSuffixes([spec("16:9", 45), spec("16:9", "180")]), ["45s", "180s"]);
  assert.deepEqual(videoSpecSuffixes([spec("16:9", 45), spec("4:3", 180), spec("4:3", 45)]), ["45s 16:9", "180s 4:3", "45s 4:3"]);
  assert.deepEqual(videoSpecSuffixes([spec("16:9", ""), spec("16:9", 30)]), ["", "30s"], "a spec without a length keeps the plain name");
  assert.deepEqual(duplicateVideoSpecs([spec("16:9", 60), spec("4:3", 60), spec("16:9", "60"), spec("16:9", 60.2)]), [2, 3]);
  assert.deepEqual(duplicateVideoSpecs([spec("16:9", 60), spec("16:9", 61)]), []);
  const expanded = expandVideoSpecs({ name: " 主片 ", nameZh: "主片", nameEn: "", brief: "Brief" }, [spec("16:9", 60, ["zh-CN", "en-US"]), spec("4:3", 60, ["en-US"])]);
  assert.deepEqual(expanded.map(video => [video.name, video.nameZh, video.nameEn, video.aspectRatio, video.languages.join()]),
    [["主片 16:9", "主片 16:9", "", "16:9", "zh-CN,en-US"], ["主片 4:3", "主片 4:3", "", "4:3", "en-US"]]);
  assert.equal(expandVideoSpecs({ name: "主片" }, [spec("9:16", 30)])[0].name, "主片");
});

test("a Ticket subject never repeats the aspect ratio or length a spec already put in the video name", () => {
  const subject = (videoName: string, aspectRatio: string, durationSeconds: number) =>
    hubspotTicketSubject({ projectName: "项目", videoName, durationSeconds, aspectRatio, language: "English (US)" });
  assert.equal(subject("主片 16:9", "16:9", 60), "项目 · 主片 16:9 · 60s · English (US)");
  assert.equal(subject("主片 45s", "16:9", 45), "项目 · 主片 45s · 16:9 · English (US)");
  assert.equal(subject("主片 45s 4:3", "4:3", 45), "项目 · 主片 45s 4:3 · English (US)");
  assert.equal(subject("主片", "9:16", 30), "项目 · 主片 · 30s · 9:16 · English (US)");
});

test("the planning editor submits one video per spec and keeps spec rows in its draft", async () => {
  const { flattenVideoPlans, newVideoPlan, serializeVideoPlanDrafts, serializeVideoPlans, videoPlanIssue } = await import("../app/VideoPlanEditor.tsx");
  const video = { ...newVideoPlan(0, ["zh-CN", "en-US"]), id: "v", name: "主片", durationSeconds: "60",
    extraSpecs: [{ id: "s2", durationSeconds: "60", aspectRatio: "4:3", languages: ["en-US"] }] };
  const single = { ...newVideoPlan(1, ["en-US"]), id: "w", name: "花絮" };
  assert.deepEqual(flattenVideoPlans([video, single]).map(item => [item.id, item.name, item.aspectRatio, item.languages.join()]),
    [["v:0", "主片 16:9", "16:9", "zh-CN,en-US"], ["v:1", "主片 4:3", "4:3", "en-US"], ["w", "花絮", "16:9", "en-US"]]);
  assert.deepEqual(serializeVideoPlans([video, single]).map(item => item.name), ["主片 16:9", "主片 4:3", "花絮"]);
  assert.equal(Object.hasOwn(serializeVideoPlans([video])[0], "extraSpecs"), false);
  const draft = serializeVideoPlanDrafts([video, single]);
  assert.deepEqual([draft[0].name, draft[0].extraSpecs, Object.hasOwn(draft[1], "extraSpecs")],
    ["主片", [{ durationSeconds: "60", aspectRatio: "4:3", languages: ["en-US"] }], false]);
  assert.equal(videoPlanIssue([video, single]), "");
  assert.equal(videoPlanIssue([{ ...video, extraSpecs: [{ ...video.extraSpecs[0], languages: [] }] }]), "incomplete");
  assert.equal(videoPlanIssue([{ ...video, name: " " }]), "incomplete");
  assert.equal(videoPlanIssue([{ ...video, extraSpecs: [{ ...video.extraSpecs[0], aspectRatio: "16:9" }] }]), "duplicate");
});

function setup(t: TestContext) {
  const db = contractDatabase();
  t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
  t.after(() => db.sqlite.close());
  for (const [email, access] of [[PM, "project"], [SALES, "client"], ["editor@example.test", "production"], ["qa@example.test", "quality"]])
    db.insert("accounts", { id: email, email, name: access, status: "active", access_group: access, must_change_password: 0 });
  db.insert("clients", { id: "client", name: "Test Client", owner_email: SALES, status: "Active" });
  const request = (id: string, mode: string) => db.insert("project_requests", { id, client_id: "client", sales_email: SALES, title: `Request ${id}`,
    requirements: "Brief", due_date: DUE, status: "submitted", language_codes: "[]", videos_json: "[]", planning_json: "{}", creation_mode: mode });
  const accept = (id: string, extra: Record<string, string> = {}) => {
    const row = db.sqlite.prepare("SELECT revision,plan_version FROM project_requests WHERE id=?").get(id)!;
    return runWorkflowAction(PM, "project.request.accept", { requestId: id, expectedRevision: String(row.revision), expectedPlanVersion: String(row.plan_version || 0),
      projectDueDate: DUE, priority: "standard", videos: "[]", ...extra });
  };
  const videos = (project: string) => db.sqlite.prepare("SELECT v.name,v.aspect_ratio a,v.duration_seconds d,v.video_code c,(SELECT group_concat(language_code) FROM (SELECT language_code FROM language_projects WHERE video_id=v.id ORDER BY language_code)) l FROM project_videos v WHERE v.project_id=? ORDER BY v.sort_order").all(project)
    .map(row => [row.name, row.a, row.d, row.c, row.l]);
  return { db, request, accept, videos };
}

test("materials confirmation sets the production business day once, only when both roles are assigned",async t=>{
  const {db}=setup(t);
  const {languageIds}=await runWorkflowAction(PM,"project.create",{clientId:"client",name:"Film",requirements:"Brief",dueDate:DUE,
    languages:'["en-US","zh-CN","fr-FR"]'}) as {languageIds:string[]};
  assert.equal(languageIds.length,3);
  for(const [i,id] of languageIds.entries()){
    db.insert("project_files",{id,language_project_id:id,directory:"01_inputs",object_key:id});
    db.sqlite.prepare("UPDATE language_projects SET editor_email=?,reviewer_email=?,production_start_date=? WHERE id=?")
      .run("editor@example.test",i===2?null:"qa@example.test",i===1?"2026-11-02":null,id);
    await runWorkflowAction(PM,"project.materials.confirm",{languageProjectId:id});
    const row=db.sqlite.prepare("SELECT status,production_start_date FROM language_projects WHERE id=?").get(id)!;
    assert.deepEqual([row.status,row.production_start_date],i===2?["待分配",null]:["制作中",i===1?"2026-11-02":productionBusinessDay()]);
  }
});

test("new language versions wake the worker only after commit for auto-ticket projects",async t=>{
  const {db,request,accept}=setup(t);
  // Model a binding already visible at the post-commit read for either new-project path.
  db.sqlite.exec("CREATE TRIGGER bind_project AFTER INSERT ON projects BEGIN INSERT INTO hubspot_project_bindings(project_id,project_link_id,connection_id,client_id,auto_ticket,bound_by,bound_at) VALUES(new.id,'L','conn','client',1,'pm','now'); END");
  t.mock.timers.enable({apis:["setTimeout"]});
  let wakes=0;
  setHubSpotOutboundWaker(()=>{wakes++});
  t.after(()=>setHubSpotOutboundWaker(null));
  const check=(n:number)=>{t.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS);assert.equal(wakes,n)};
  const {projectId}=await runWorkflowAction(PM,"project.create",{clientId:"client",name:"Film",requirements:"Brief",dueDate:DUE,languages:'["en-US"]'}) as {projectId:string};
  check(1);
  const {videoId}=await runWorkflowAction(PM,"project.video.add",{projectId,name:"Second",languages:'["en-US"]',dueDate:DUE}) as {videoId:string};
  check(2);
  const add=(languageCode:string)=>runWorkflowAction(PM,"project.language.add",{projectId,videoId,languageCode});
  await add("zh-CN");check(3);
  db.sqlite.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON language_projects BEGIN SELECT RAISE(ABORT,'rollback'); END");
  await assert.rejects(add("ja-JP"));check(3);
  db.sqlite.exec("DROP TRIGGER fail_insert; UPDATE hubspot_project_bindings SET auto_ticket=0");
  await add("ja-JP");check(3);
  request("hs","hubspot_intake");
  await accept("hs",{videos:JSON.stringify([{name:"Third",dueDate:DUE,languages:["en-US"]}])});check(4);
});

test("a request is accepted as an empty project, then gets its videos, specs and start date inside the project", async t => {
  const { db, request, accept, videos } = setup(t);
  request("hs", "hubspot_intake");
  // Without "plan videos later" a HubSpot Project request still needs its videos confirmed.
  await assert.rejects(accept("hs"), /Confirm the number of videos/);
  const accepted = await accept("hs", { planningOnly: "true" }) as { projectId: string };
  const project = accepted.projectId;
  assert.deepEqual({ ...db.sqlite.prepare("SELECT status,project_id FROM project_requests WHERE id='hs'").get() }, { status: "accepted", project_id: project });
  assert.equal(db.sqlite.prepare("SELECT status FROM projects WHERE id=?").get(project)!.status, "待分配");
  assert.deepEqual([db.count("project_videos"), db.count("language_projects")], [0, 0]);

  // Inside the project: one video in two specs is stored as two videos, created together.
  const main = expandVideoSpecs({ name: "主片", dueDate: DUE, brief: "Main", priority: "standard" },
    [{ aspectRatio: "16:9", durationSeconds: 60, languages: ["zh-CN", "en-US"] }, { aspectRatio: "4:3", durationSeconds: 60, languages: ["en-US"] }]);
  const added = await runWorkflowAction(PM, "project.video.add", { projectId: project, name: "主片", videos: JSON.stringify(main) }) as { videoIds: string[]; languageIds: string[] };
  assert.deepEqual([added.videoIds.length, added.languageIds.length], [2, 3]);
  assert.deepEqual(videos(project), [["主片 16:9", "16:9", 60, "VID-001", "en-US,zh-CN"], ["主片 4:3", "4:3", 60, "VID-002", "en-US"]]);
  assert.equal(db.count("language_projects", "status='待分配' AND production_start_date IS NULL"), 3);
  assert.equal(db.count("audit_logs", "action='project.video_added'"), 2);

  // All or nothing: the second spec collides with an existing video, so the first is not created either.
  const clash = expandVideoSpecs({ name: "主片", dueDate: DUE, brief: "Main", priority: "standard" },
    [{ aspectRatio: "9:16", durationSeconds: 60, languages: ["en-US"] }, { aspectRatio: "4:3", durationSeconds: 60, languages: ["en-US"] }]);
  await assert.rejects(runWorkflowAction(PM, "project.video.add", { projectId: project, name: "主片", videos: JSON.stringify(clash) }), /already exists/);
  assert.deepEqual([db.count("project_videos"), db.count("language_projects")], [2, 3]);
  // A repeated spec would repeat the name, which the server refuses as well.
  await assert.rejects(runWorkflowAction(PM, "project.video.add", { projectId: project, name: "花絮",
    videos: JSON.stringify([{ name: "花絮", languages: ["en-US"], dueDate: DUE }, { name: "花絮", languages: ["en-US"], dueDate: DUE }]) }), /unique within the project/);

  // Assigning one task starts production and records its start date; the others stay unassigned (no Ticket yet).
  const task = db.sqlite.prepare("SELECT lp.id,lp.revision FROM language_projects lp JOIN project_videos v ON v.id=lp.video_id WHERE v.name='主片 4:3'").get()!;
  await runWorkflowAction(PM, "project.schedule", { targets: JSON.stringify([{ id: task.id, revision: Number(task.revision) }]),
    assignments: JSON.stringify([{ role: "editor", assigneeEmail: "editor@example.test" }, { role: "reviewer", assigneeEmail: "qa@example.test" }]), productionStartDate: "2026-12-10" });
  assert.deepEqual(db.sqlite.prepare("SELECT status,COUNT(*) n,MAX(production_start_date) d FROM language_projects GROUP BY status ORDER BY status").all().map(row => [row.status, row.n, row.d]),
    [["制作中", 1, "2026-12-10"], ["待分配", 2, null]]);
});

test("\"plan videos later\" is refused for a Ticket-bound request and for one that updates an existing project", async t => {
  const { db, request, accept } = setup(t);
  request("ticket", "hubspot_intake");
  db.insert("hubspot_object_links", { id: "link", connection_id: "conn", external_object_type: "ticket", external_object_id: "900", client_id: "client",
    request_id: "ticket", binding_mode: "manual_bind", sync_state: "synced", raw_snapshot_json: "{}", intake_flags_json: "[]", hs_merged_object_ids: "[]", revision: 1 });
  await assert.rejects(accept("ticket", { planningOnly: "true" }), /Plan at least one video/);
  assert.equal(db.sqlite.prepare("SELECT status FROM project_requests WHERE id='ticket'").get()!.status, "submitted");
  // An ordinary request may be accepted empty; one linked to an existing project may not.
  request("plain", "sales");
  const { projectId } = await accept("plain", { planningOnly: "true" }) as { projectId: string };
  assert.deepEqual([db.count("projects"), db.count("project_videos")], [1, 0]);
  request("linked", "sales");
  db.sqlite.prepare("UPDATE project_requests SET project_id=? WHERE id='linked'").run(projectId);
  await assert.rejects(accept("linked", { planningOnly: "true" }), /Plan at least one video/);
});
