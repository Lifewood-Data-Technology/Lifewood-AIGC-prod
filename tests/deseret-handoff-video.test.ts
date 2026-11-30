import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { deseretProjectContext, deseretServiceProjectContext, runWorkflowAction } from "../db/backend";
import { createDeseretIntegrationService, type NativeProjectCreated } from "../db/deseret-integration";
import { nativeIntegrationFiles } from "../db/deseret-native-files";
import { validateIntegrationEnvelope, type HandoffMaterial, type IntegrationEnvelope } from "../lib/deseret-integration-contract";
import { env } from "../runtime/node-environment";
import { contractDatabase } from "./support/contract-database";
import { EXTERNAL, LEAD, QC, OTHER_QC, holdFirstDatabaseRead } from "./support/deseret-harness";
import deseretPreviewPayload from "./fixtures/deseret-preview-payload.json" with { type: "json" };

const due = "2099-12-31";
const when = "2026-11-27T00:00:00Z";
const title = "Book trailer";
const synopsis = "The story behind the book";
const formats = [
  ["9:16", "9:16"], ["16:9", "16:9"], ["1:1", "1:1"], [" 3:1 ", "3:1"],
  [" 1080×1350 ", "1080×1350"], ["9:16, 16:9", "9:16, 16:9"],
  [" 9:16, 16:9\n1080×1350 ", "9:16, 16:9\n1080×1350"],
  [" \t\n", ""], ["", ""], [null, ""], [undefined, ""], ["W".repeat(1500), "W".repeat(1500)],
] as const;

function handoffCase(version: number, format: unknown, length?: string, files: HandoffMaterial[] = []) {
  const fields = [
    { id: "fmt", kind: "text", binding: "project.distributionFormats" },
    { id: "story", kind: "text", binding: "book.synopsis" },
    ...(length === undefined ? [] : [{ id: "len", kind: "select", binding: "book.videoDurationId" }]),
    { id: "cast", kind: "repeat", binding: "creative.characters", fields: [
      { id: "character_preview", kind: "files", limit: 1, upload: { purpose: "character-preview",
        accept: ["image/png", "image/jpeg", "image/webp"], maxBytes: 20971520 } },
    ] },
  ];
  return validateIntegrationEnvelope({
    schemaVersion: 1, type: "project.handoff", eventId: `handoff-${version}`, projectId: EXTERNAL,
    sourceRevision: `freeze-${version}`, occurredAt: when,
    payload: { submissionVersion: version, project: { title, languageCodes: ["en-GB"], dueDate: due },
      approval: { id: "approved-7", actorId: "qa-1", version, decidedAt: when },
      brief: { publisherProductionLanguage: "en-GB", project: { distributionFormats: "16:9" },
        requirements: { definition: { groups: [{ id: "book", fields }] },
          answers: { fmt: format, len: length, story: synopsis, cast: [
            { _rowId: "a", character_preview: files.slice(0, 1).map(f => f.id) },
            { _rowId: "b", character_preview: [] },
          ] } } }, files },
  });
}

function setup(t: TestContext, rewrite?: (input: NativeProjectCreated) => NativeProjectCreated) {
  const db = contractDatabase();
  t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
  t.after(() => db.sqlite.close());
  const sales = "sales@example.test";
  for (const [email, access] of [[LEAD, "project"], [sales, "client"], [QC, "quality"], [OTHER_QC, "quality"]])
    db.insert("accounts", { id: email, email, name: access, status: "active", access_group: access, must_change_password: 0 });
  db.insert("clients", { id: "client", name: "Test Client", owner_email: sales, status: "Active" });
  const received: Record<string, string>[] = [];
  const service = createDeseretIntegrationService({
    db, config: { enabled: true, peerBaseUrl: "https://publisher.invalid/", allowLoopbackHttp: false,
      incomingKeyId: "in", incomingSecret: "unused", outgoingKeyId: "out", outgoingSecret: "unused",
      clientId: "client", intakeOwnerEmail: LEAD, intakeDueDays: 14 },
    createNativeProject: (payload, commit) => {
      received.push(payload);
      return runWorkflowAction(LEAD, "project.create", payload, undefined, input => commit(rewrite ? rewrite(input) : input));
    },
    projectContext: (email, id, write) => deseretProjectContext(email, id, write ? "projects.manage" : undefined),
    serviceProjectContext: deseretServiceProjectContext, nativeFiles: nativeIntegrationFiles, verifyNativeFiles: async () => {},
  });
  const send = (envelope: IntegrationEnvelope) => service.handoff(envelope, JSON.stringify(envelope));
  const first = async (format: unknown, length: string, files: HandoffMaterial[] = []) =>
    String((await send(handoffCase(1, format, length, files))).aigcProjectId);
  const row = (table: string, id: string) => {
    const found = db.sqlite.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    assert.ok(found, `row ${id} in ${table}`);
    return found;
  };
  const importedId = (project: string): string => JSON.parse(String(row("deseret_project_links", project).imported_video_ids))[0];
  const ask = async (project: string, version: number) => service.command(LEAD, project, {
    action: "intake.requestSupplement", requestId: `ask-${version}`, expectedRevision: (await service.workspace(LEAD, project)).revision,
    payload: { note: "Update the format" },
  });
  const supplement = async (project: string, envelope: IntegrationEnvelope) => {
    await ask(project, Number(envelope.payload.submissionVersion));
    return send(envelope);
  };
  const addManual = async (project: string) => {
    await runWorkflowAction(LEAD, "project.video.add", { projectId: project, name: "Manual video", languages: '["en-GB"]',
      videos: JSON.stringify([{ name: "Manual video", languages: ["en-GB"], durationSeconds: 90, aspectRatio: "4:5" }]) });
    return String(db.sqlite.prepare("SELECT id FROM project_videos WHERE name='Manual video' AND project_id=?").get(project)!.id);
  };
  return { db, received, service, send, first, row, importedId, ask, supplement, addManual };
}

const durations = [["240s", null], ["custom", null], ["60s", 60], ["120s", 120], ["180s", 180]] as const;
for (const [index, [format, expected]] of formats.entries()) {
  const [length, seconds] = durations[index % durations.length];
  test(`first approved handoff persists one mapped video (format case ${index + 1}, ${length})`, async t => {
    const h = setup(t);
    const project = await h.first(format, length);
    assert.equal(typeof h.received[0].videos, "string", "handoff must explicitly create the video even for unknown durations");
    assert.deepEqual(JSON.parse(h.received[0].videos), [
      { name: title, brief: synopsis, languages: ["en-GB"], dueDate: due, aspectRatio: expected, durationSeconds: seconds },
    ]);
    assert.equal(h.db.count("project_videos"), 1);
    const [video] = h.db.sqlite.prepare("SELECT * FROM project_videos WHERE project_id=?").all(project);
    assert.deepEqual([video.name, video.brief, video.aspect_ratio, video.duration_seconds, video.due_date], [title, synopsis, expected, seconds, due]);
    const link = h.row("deseret_project_links", project);
    assert.deepEqual(JSON.parse(String(link.imported_video_ids)), [video.id]);
    assert.deepEqual(JSON.parse(String(link.pending_aspect_video_ids)), []);
    assert.deepEqual(h.db.sqlite.prepare("SELECT language_code FROM language_projects WHERE video_id=?").all(video.id).map(r => r.language_code), ["en-GB"]);
  });
}

// 2026-11-28: an older custom form may hold the formats as rows ({platform, dimensions, ratio}). The first handoff writes
// nothing from them (the brief shows the original) and marks the video for confirmation.
for (const [label, format] of [
  ["rows", [{ platform: "Instagram", dimensions: "1080×1350", ratio: "4:5" }, { platform: "YouTube", ratio: "16:9" }, " Website 1920×1080 "]],
  ["one row", { ratio: "9:16" }],
  ["unreadable rows", [{ note: "see brief" }]],
] as const) {
  test(`first handoff stores an older form's format ${label} as empty and waits for confirmation`, async t => {
    const h = setup(t);
    const project = await h.first(format, "60s");
    const id = h.importedId(project);
    assert.equal(h.row("project_videos", id).aspect_ratio, "");
    assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), [id]);
    // A later approved single value from Deseret settles it.
    await h.supplement(project, handoffCase(2, "9:16", "60s"));
    assert.equal(h.row("project_videos", id).aspect_ratio, "9:16");
    assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), []);
  });
}

test("a confirmed ratio keeps its value but waits for confirmation when a supplement cannot be read", async t => {
  const h = setup(t);
  const project = await h.first("9:16", "60s"), a = h.importedId(project);
  assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), []);
  const before = Number(h.row("project_videos", a).revision);
  await h.supplement(project, handoffCase(2, [{ ratio: "1:1" }, { ratio: "4:5" }], "60s"));
  assert.equal(h.row("project_videos", a).aspect_ratio, "9:16");
  assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), [a]);
  // The state change moves the video's revision by one, so an edit dialog opened before it cannot save.
  assert.equal(Number(h.row("project_videos", a).revision), before + 1);
  await assert.rejects(runWorkflowAction(LEAD, "project.video.update", { videoId: a, expectedRevision: String(before), name: "Stale edit" }), { status: 409 });
  // Another supplement in the same state with the same values leaves the revision alone.
  await h.supplement(project, handoffCase(3, [{ ratio: "1:1" }, { ratio: "4:5" }], "60s"));
  assert.equal(Number(h.row("project_videos", a).revision), before + 1);
});

test("a legacy brief supplies its project distribution format", async t => {
  const h = setup(t);
  const envelope = handoffCase(4, "", "custom");
  envelope.payload.brief = { project: { distributionFormats: " Legacy\nformat " } };
  await h.send(envelope);
  assert.equal(h.db.sqlite.prepare("SELECT aspect_ratio FROM project_videos").get()?.aspect_ratio, "Legacy\nformat");
});

test("manual project creation and adding to an imported project keep manual options even with spoofed provenance", async t => {
  const h = setup(t);
  const project = await h.first("3:1", "60s");
  const spoofed = { fromDeseretHandoff: "true", source_system: "deseret_book", imported_video_ids: '["A"]' };
  for (const [index, [format, expected]] of [["3:1", "16:9"], ["", "16:9"], ["4:5", "4:5"], ["21:9", "21:9"]].entries()) {
    for (const action of ["project.create", "project.video.add"]) {
      const name = `Manual ${action} ${index}`;
      const videos = [{ ...spoofed, fromDeseretHandoff: true, imported_video_ids: ["A"], name, aspectRatio: format, languages: ["en-GB"] }];
      await runWorkflowAction(LEAD, action, { ...spoofed, projectId: project, name, clientId: "client", requirements: synopsis,
        languages: '["en-GB"]', dueDate: due, videos: JSON.stringify(videos) });
      assert.equal(h.db.sqlite.prepare("SELECT aspect_ratio FROM project_videos WHERE name=?").get(name)?.aspect_ratio, expected);
    }
  }
});

for (const cause of ["incorrect native mapping", "history write failure"]) {
  test(`first handoff transaction rolls back on ${cause}`, async t => {
    const h = setup(t, cause === "incorrect native mapping" ? input => ({ ...input, videoIds: [] }) : undefined);
    if (cause === "history write failure") h.db.sqlite.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON deseret_handoff_history
      BEGIN SELECT RAISE(ABORT,'test history write failure'); END;`);
    await assert.rejects(h.first("3:1", "60s"));
    for (const table of ["projects", "project_videos", "language_projects", "deseret_project_links", "deseret_handoff_history", "deseret_inbox", "deseret_outbox"])
      assert.equal(h.db.count(table), 0, table);
  });
}

test("the unmodified Deseret-generated payload reaches a native US English task", async t => {
  const h = setup(t);
  const envelope = validateIntegrationEnvelope({ ...handoffCase(4, null), payload: deseretPreviewPayload });
  const project = String((await h.send(envelope)).aigcProjectId);
  const workspace = await h.service.workspace(LEAD, project);
  assert.deepEqual(workspace.tasks.map(task => task.languageCode), ["en-US"]);
  assert.deepEqual(workspace.materialManifest.map(file => [file.id, file.purpose]),
    deseretPreviewPayload.files.map(file => [file.id, file.purpose]));
});

for (const [index, [format, expected]] of formats.entries()) {
  test(`supplement updates the imported ratio and duration with one revision (format case ${index + 1})`, async t => {
    const h = setup(t);
    const project = await h.first("Before", "60s");
    const id = h.importedId(project);
    const revision = Number(h.row("project_videos", id).revision);
    await h.supplement(project, handoffCase(2, format, "180s"));
    const updated = h.row("project_videos", id);
    assert.deepEqual([updated.aspect_ratio, updated.duration_seconds, updated.revision], [expected, 180, revision + 1]);
  });
}

test("explicit custom duration clears SQL duration; absent duration binding retains the current value", async t => {
  const h = setup(t);
  const project = await h.first("1:1", "180s"), id = h.importedId(project);
  await h.supplement(project, handoffCase(2, "3:1", "custom"));
  assert.equal(h.row("project_videos", id).duration_seconds, null);
  h.db.sqlite.prepare("UPDATE project_videos SET duration_seconds=72,revision=revision+1 WHERE id=?").run(id);
  await h.supplement(project, handoffCase(3, "next", undefined));
  const video = h.row("project_videos", id);
  assert.deepEqual([video.aspect_ratio, video.duration_seconds], ["next", 72]);
});

test("multiple videos retain durations; only the imported video changes, and a same-value supplement leaves revisions alone", async t => {
  const h = setup(t);
  const project = await h.first("3:1", "60s"), a = h.importedId(project), b = await h.addManual(project);
  const initialA = h.row("project_videos", a), initialB = h.row("project_videos", b);
  await h.supplement(project, handoffCase(2, "3:2", "180s"));
  const updatedA = h.row("project_videos", a);
  assert.deepEqual([updatedA.aspect_ratio, updatedA.duration_seconds, updatedA.revision], ["3:2", 60, Number(initialA.revision) + 1]);
  const link = h.row("deseret_project_links", project);
  assert.deepEqual(JSON.parse(String(link.native_video_ids)).sort(), [a, b].sort());
  assert.deepEqual(JSON.parse(String(link.imported_video_ids)), [a]);
  await h.supplement(project, handoffCase(3, "3:2", "120s"));
  assert.deepEqual(h.row("project_videos", a), updatedA);
  assert.deepEqual(h.row("project_videos", b), initialB);
});

for (const mode of ["removed", "unconfirmed", "damaged mapping"]) {
  test(`a surviving manual video never substitutes for an imported video (${mode})`, async t => {
    const h = setup(t);
    const project = await h.first("3:1", "60s"), a = h.importedId(project), b = await h.addManual(project);
    h.db.sqlite.prepare("DELETE FROM language_projects WHERE video_id=?").run(a);
    h.db.sqlite.prepare("DELETE FROM project_videos WHERE id=?").run(a);
    if (mode !== "removed") h.db.sqlite.prepare("UPDATE deseret_project_links SET imported_video_ids=?,pending_aspect_video_ids=? WHERE id=?")
      .run(mode === "unconfirmed" ? "[]" : "invalid-json", JSON.stringify([b]), project);
    const before = h.row("project_videos", b);
    await h.supplement(project, handoffCase(2, "1:1", "180s"));
    assert.deepEqual(h.row("project_videos", b), before);
    if (mode !== "removed") assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), [b]);
  });
}

test("proven identity clears only its own pending flag even if the approved format is already stored", async t => {
  const h = setup(t);
  const project = await h.first("3:1", "60s"), a = h.importedId(project), b = await h.addManual(project);
  h.db.sqlite.prepare("UPDATE deseret_project_links SET pending_aspect_video_ids=? WHERE id=?").run(JSON.stringify([b, a]), project);
  const revision = Number(h.row("project_videos", a).revision);
  await h.supplement(project, handoffCase(2, "3:1", "60s"));
  assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), [b]);
  assert.equal(h.row("project_videos", a).revision, revision + 1);
});

test("a compound format keeps the old ratio and pending flag, while a valid duration can still change", async t => {
  const h = setup(t);
  const project = await h.first("3:1", "60s"), a = h.importedId(project);
  h.db.sqlite.prepare("UPDATE deseret_project_links SET pending_aspect_video_ids=? WHERE id=?").run(JSON.stringify([a]), project);
  const revision = Number(h.row("project_videos", a).revision);
  await h.supplement(project, handoffCase(2, ["9:16"], "180s"));
  const changed = h.row("project_videos", a);
  assert.deepEqual([changed.aspect_ratio, changed.duration_seconds, changed.revision], ["3:1", 180, revision + 1]);
  await h.supplement(project, handoffCase(3, { ratio: "9:16" }));
  assert.deepEqual(h.row("project_videos", a), changed);
  assert.deepEqual(JSON.parse(String(h.row("deseret_project_links", project).pending_aspect_video_ids)), [a]);
});

function preview(id: string, owner: string): HandoffMaterial {
  const sha256 = createHash("sha256").update(id).digest("hex");
  return { id, name: "Ada.webp", version: 1, size: 2048, sha256, mimeType: "image/webp", purpose: "character-preview",
    storageProfileId: "publisher-storage", objectKey: `project-files/${owner}/${id}/${sha256}` };
}

function checkpoint(h: ReturnType<typeof setup>, project: string) {
  return { link: h.row("deseret_project_links", project), video: h.row("project_videos", h.importedId(project)),
    counts: ["deseret_handoff_history", "deseret_inbox", "deseret_material_tasks", "deseret_outbox", "audit_logs"].map(table => h.db.count(table)) };
}

test("same raw handoff replays its original receipt; conflicting bytes, versions and manifests leave the handoff intact", async t => {
  const h = setup(t);
  const pick = preview("copy-pick-B", "copy"), unselected = preview("copy-pick-A", "copy"), parent = preview("parent-pick", "parent");
  const envelope = handoffCase(1, "3:1", "60s", [pick]);
  const raw = JSON.stringify(envelope);
  const accepted = await h.service.handoff(envelope, raw), project = String(accepted.aigcProjectId);
  const before = checkpoint(h, project);
  assert.deepEqual(await h.service.handoff(envelope, raw), accepted);
  await assert.rejects(h.service.handoff(envelope, raw + " "), { code: "DESERET_REPLAY_CONFLICT", status: 409 });
  await assert.rejects(h.send({ ...envelope, eventId: "older-event" }), { code: "DESERET_SOURCE_CONFLICT", status: 409 });
  for (const files of [[pick, unselected], [parent], [pick, { ...pick, version: 2 }]]) {
    const wrong = { ...envelope, eventId: "wrong-manifest", payload: { ...envelope.payload, files } };
    await assert.rejects(h.send(wrong), { code: "DESERET_BRIEF_FILES_MISMATCH", status: 422 });
  }
  assert.deepEqual(checkpoint(h, project), before);
});

test("two deliveries of the same supplement commit once and return the same original receipt", async t => {
  const h = setup(t);
  const project = await h.first("3:1", "60s");
  await h.ask(project, 2);
  const envelope = handoffCase(2, "9:16", "180s");
  const gate = holdFirstDatabaseRead(h.db, "SELECT * FROM deseret_project_links WHERE deseret_project_id=");
  const first = h.send(envelope);
  await gate.arrived;
  try {
    const accepted = await h.send(envelope);
    const after = checkpoint(h, project);
    gate.release();
    assert.deepEqual(await first, accepted);
    assert.deepEqual(checkpoint(h, project), after);
    assert.equal(h.db.count("deseret_handoff_history"), 2);
  } finally { gate.release(); }
});

for (const concurrent of ["add language", "replace task", "move task", "change language"]) {
  test(`supplement validates the active task mapping again at commit after concurrent ${concurrent}`, async t => {
    const h = setup(t);
    const project = await h.first("3:1", "60s");
    const a = h.importedId(project);
    const task = String(h.db.sqlite.prepare("SELECT id FROM language_projects WHERE video_id=?").get(a)!.id);
    const b = concurrent === "move task" ? await h.addManual(project) : undefined;
    await h.ask(project, 2);
    const gate = holdFirstDatabaseRead(h.db, "SELECT id,video_id,language_code,");
    const attempt = h.send(handoffCase(2, "9:16", "180s"));
    await gate.arrived;
    try {
      if (concurrent === "add language")
        await runWorkflowAction(LEAD, "project.language.add", { projectId: project, videoId: a, languageCode: "en-US", requirements: "Manually added task" });
      else if (concurrent === "replace task") h.db.sqlite.prepare("UPDATE language_projects SET id='replacement' WHERE id=?").run(task);
      else if (concurrent === "move task") {
        // Swap tasks between two existing same-language videos without changing either set of IDs.
        h.db.sqlite.prepare("UPDATE language_projects SET video_id='swapping' WHERE id=?").run(task);
        h.db.sqlite.prepare("UPDATE language_projects SET video_id=? WHERE video_id=?").run(a, b!);
        h.db.sqlite.prepare("UPDATE language_projects SET video_id=? WHERE id=?").run(b!, task);
      }
      else h.db.sqlite.prepare("UPDATE language_projects SET language_code='en-US' WHERE id=?").run(task);
      const snapshot = () => [
        "projects", "project_videos", "language_projects", "deseret_project_links", "deseret_handoff_history",
        "deseret_material_tasks", "deseret_outbox", "deseret_inbox", "audit_logs",
      ].map(table => h.db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
      const before = snapshot();
      gate.release();
      await assert.rejects(attempt, { status: 409, code: "STALE_RECORD" });
      assert.deepEqual(snapshot(), before);
    } finally { gate.release(); }
  });
}

for (const concurrent of ["rename", "add video"]) {
  test(`supplement rejects a stale video snapshot after concurrent ${concurrent}`, async t => {
    const h = setup(t);
    const project = await h.first("3:1", "60s"), a = h.importedId(project);
    await h.ask(project, 2);
    const envelope = handoffCase(2, "9:16", "180s");
    const batch = h.db.batch;
    // The actor changes state after the service reads but before its guarded transaction.
    h.db.batch = async statements => {
      h.db.batch = batch;
      if (concurrent === "rename")
        h.db.sqlite.prepare("UPDATE project_videos SET name='Renamed',duration_seconds=72,revision=revision+1 WHERE id=?").run(a);
      else await h.addManual(project);
      return batch(statements);
    };
    await assert.rejects(h.send(envelope), { status: 409, code: "STALE_RECORD" });
    assert.equal(h.db.count("deseret_handoff_history"), 1);
    assert.equal(h.row("project_videos", a).aspect_ratio, "3:1");
    await h.send(envelope);
    const updated = h.row("project_videos", a);
    assert.equal(updated.aspect_ratio, "9:16");
    if (concurrent === "rename") assert.equal(updated.name, "Renamed");
    else assert.equal(updated.duration_seconds, 60);
  });
}

test("after preview replacement QC sees only the current receipt; native historical versions retain task permissions", async t => {
  const h = setup(t);
  const old = preview("copy-pick-A", "copy"), current = preview("copy-pick-B", "copy");
  const project = await h.first("3:1", "60s", [old]);
  const a = h.importedId(project), b = await h.addManual(project);
  h.db.sqlite.prepare("UPDATE language_projects SET reviewer_email=? WHERE video_id=?").run(QC, a);
  h.db.sqlite.prepare("UPDATE language_projects SET reviewer_email=? WHERE video_id=?").run(OTHER_QC, b);
  const task = String(h.db.sqlite.prepare("SELECT id FROM language_projects WHERE video_id=?").get(a)!.id);
  const folder = h.db.sqlite.prepare("SELECT id FROM aigc_folders WHERE language_project_id=? AND folder_code='02'").get(task);
  assert.ok(folder);
  function register(file: HandoffMaterial, source: string, nativeId: string) {
    const material = h.db.sqlite.prepare("SELECT id FROM deseret_material_tasks WHERE project_id=? AND source_revision=? AND file_id=?").get(project, source, file.id);
    assert.ok(material);
    const hash = createHash("sha256").update(`${material.id}:${task}`).digest("hex");
    const id = `material:${hash.slice(0,8)}-${hash.slice(8,12)}-${hash.slice(12,16)}-${hash.slice(16,20)}-${hash.slice(20,32)}`;
    h.db.insert("deseret_inbox", { id, project_id: project, sender: "native-material", response_json: JSON.stringify({ id: nativeId }), state: "complete" });
    h.db.insert("project_files", { id: nativeId, project_id: project, language_project_id: task, directory: "02_客户素材", status: "available",
      object_key: nativeId, original_name: file.name, storage_name: nativeId, size_bytes: file.size, mime_type: file.mimeType });
    h.db.insert("aigc_files", { id: "logical-" + nativeId, folder_id: folder!.id, language_project_id: task, status: "available", current_version_id: nativeId });
    h.db.insert("aigc_storage_objects", { id: "object-" + nativeId, object_key: nativeId });
    h.db.insert("aigc_file_versions", { id: nativeId, file_id: "logical-" + nativeId, storage_object_id: "object-" + nativeId,
      original_name: file.name, size_bytes: file.size, version_number: 1, checksum_sha256: file.sha256 });
    h.db.sqlite.prepare("UPDATE deseret_material_tasks SET state='ready' WHERE id=?").run(material.id);
  }
  const visible = async () => (await h.service.workspace(QC, project)).materialManifest.map(f => [f.id, f.nativeVersionId]);
  register(old, "freeze-1", "native-old");
  assert.deepEqual(await visible(), [[old.id, "native-old"]]);
  await h.supplement(project, handoffCase(2, "9:16", "60s", [current]));
  assert.deepEqual(await visible(), [[current.id, undefined]]);
  register(current, "freeze-2", "native-new");
  assert.deepEqual(await visible(), [[current.id, "native-new"]]);
  for (const [email, expected] of [[QC, ["native-old"]], [OTHER_QC, []]] as const) {
    const context = await deseretProjectContext(email, project);
    assert.deepEqual((await nativeIntegrationFiles(context, ["native-old"], { incomingMaterials: true })).map(file => file.id), expected);
  }
});
