import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, finalReviewState, LEAD, MAKER, PROJECT, QC } from "./support/deseret-harness";
import { contractDatabase } from "./support/contract-database";
import { env } from "../runtime/node-environment";
import { GET as platform } from "../app/api/platform/route";
import { GET as workspace } from "../app/api/deseret-book/route";

const unwanted = /private\.invalid|SECRET-(?:OLD|CURRENT)|pick-(?:OLD|CURRENT)|malformed-(?:OLD|CURRENT)/;
function oldBrief(mark: "OLD" | "CURRENT") {
  const preview = JSON.stringify({ imageId: "pick-" + mark, url: "https://private.invalid/previews/" + mark, signature: "SECRET-" + mark });
  return { story: "Synopsis for " + mark, requirements: {
    definition: { groups: [{ fields: [
      { id: "chapters", kind: "repeat", fields: [
        { id: "cast", kind: "repeat", binding: "creative.characters", visibleWhen: { fieldId: "show", equalsValue: "yes" },
          fields: [{ id: "character_preview", kind: "text", required: true }, { id: "character_preview_notes", kind: "text" }] },
      ] },
      { id: "character_preview", kind: "text" },
    ] }] },
    answers: { character_preview: "ordinary signature in the text", chapters: ["yes", "no"].map(show => ({ show, cast: [
      { _rowId: "a", character_preview: preview, character_preview_notes: "Keep the hat" },
      { _rowId: "b", character_preview: "malformed-" + mark },
    ] })) },
  } };
}

test("the read projection removes historical character previews, including invisible rows, on a copy", async () => {
  const { projectDeseretBrief } = await import("../db/deseret-brief-projection");
  const input = oldBrief("OLD");
  const original = JSON.stringify(input);
  const clean = JSON.stringify(projectDeseretBrief(input));
  assert.doesNotMatch(clean, unwanted);
  assert.match(clean, /Keep the hat/);
  assert.match(clean, /ordinary signature in the text/);
  assert.doesNotMatch(clean, /"required":true/);
  assert.equal(JSON.stringify(input), original);
  const selected = { requirements: { definition: { groups: [{ fields: [{ id: "cast", kind: "repeat", binding: "creative.characters",
    fields: [{ id: "character_preview", kind: "files" }] }] }] },
    answers: { cast: [{ _rowId: "a", character_preview: ["native-id"] }, { _rowId: "b", character_preview: [] }] } } };
  assert.deepEqual(projectDeseretBrief(selected), selected);
});

test("the lead, maker and QC each receive the filtered current workspace and storage retains the original", async () => {
  const h = createHarness();
  const snapshot = JSON.stringify({ brief: oldBrief("CURRENT") });
  h.db.sqlite.prepare("UPDATE deseret_project_links SET snapshot_json=? WHERE id=?").run(snapshot, PROJECT);
  try {
    for (const email of [LEAD, MAKER, QC]) {
      const serialized = JSON.stringify(await h.service.workspace(email, PROJECT));
      assert.equal(unwanted.test(serialized), false, "workspace leaked preview to " + email);
      assert.match(serialized, /Keep the hat/);
    }
    assert.equal(h.db.sqlite.prepare("SELECT snapshot_json FROM deseret_project_links WHERE id=?").get(PROJECT)?.snapshot_json, snapshot);
  } finally { h.db.sqlite.close(); }
});

test("workspace GET filters legacy character defaults and presets and preserves file selections", async t => {
  const db = contractDatabase();
  t.after(() => db.sqlite.close());
  t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
  const originalEnv = process.env;
  process.env = { ...originalEnv,
    LIFEWOOD_DESERET_INTEGRATION_ENABLED: "true", LIFEWOOD_DESERET_INTEGRATION_PEER_BASE_URL: "https://publisher.invalid",
    LIFEWOOD_DESERET_INTEGRATION_INCOMING_KEY_ID: "in", LIFEWOOD_DESERET_INTEGRATION_INCOMING_SECRET: "i".repeat(32),
    LIFEWOOD_DESERET_INTEGRATION_OUTGOING_KEY_ID: "out", LIFEWOOD_DESERET_INTEGRATION_OUTGOING_SECRET: "o".repeat(32),
    LIFEWOOD_DESERET_INTEGRATION_CLIENT_ID: "client", LIFEWOOD_DESERET_INTEGRATION_INTAKE_OWNER_EMAIL: LEAD,
    LIFEWOOD_DESERET_INTEGRATION_INTAKE_DUE_DAYS: "14", LIFEWOOD_DESERET_INTEGRATION_ALLOW_LOOPBACK_HTTP: "false",
  };
  t.after(() => { process.env = originalEnv; });
  const actors = [[LEAD, "project", "lead"], [MAKER, "production", "producer"], [QC, "quality", "qc"]];
  for (const [email, access] of actors)
    db.insert("accounts", { id: email, email, name: access, status: "active", access_group: access, must_change_password: 0 });
  db.insert("clients", { id: "client", status: "Active" });
  db.insert("projects", { id: PROJECT, client_id: "client", project_owner_email: LEAD });
  db.insert("language_projects", { id: "task-1", project_id: PROJECT, editor_email: MAKER, reviewer_email: QC });
  db.insert("deseret_project_links", { id: PROJECT, deseret_project_id: "external", state_json: JSON.stringify(finalReviewState()) });

  for (const [kind, answers] of [
    ["text", { cast: [] }],
    ["text", undefined],
    ["files", { cast: [{ character_preview: ["answer-id"] }] }],
  ] as const) {
    const pick = (id: string) => kind === "files" ? [id] : JSON.stringify({ url: "/api/projects/test/" + id, signature: id + "-secret" });
    const defaultRow = { _rowId: "row-1", character_preview_notes: "Default note" };
    const preset = { id: "hero", values: { character_preview_notes: "Preset note" } };
    const cast = { id: "cast", kind: "repeat", binding: "creative.characters",
      fields: [{ id: "character_preview", kind }],
      defaultValue: [{ ...defaultRow, character_preview: pick("default-id") }],
      presets: [{ ...preset, values: { ...preset.values, character_preview: pick("preset-id") } }],
    };
    const snapshot = JSON.stringify({ brief: { requirements: { definition: { groups: [{ fields: [cast] }] }, answers } } }, null, 2);
    db.sqlite.prepare("UPDATE deseret_project_links SET snapshot_json=? WHERE id=?").run(snapshot, PROJECT);
    for (const [email, , role] of actors) {
      await t.test(`${kind}${answers ? "" : " without answers"} / ${role}`, async () => {
        const response = await workspace(new Request("https://studio.invalid/api/deseret-book?project=" + PROJECT, {
          headers: { "x-lifewood-actor-email": email },
        }));
        assert.equal(response.status, 200);
        const body = await response.text();
        const data = JSON.parse(body);
        assert.equal(data.role, role);
        const privateMarkers = ["/api/projects/", "signature", "default-id-secret", "preset-id-secret"];
        assert.deepEqual(privateMarkers.filter(marker => body.includes(marker)), []);
        const expected = kind === "files" ? cast : { ...cast, fields: [], defaultValue: [defaultRow], presets: [preset] };
        assert.deepEqual(data.brief.requirements.definition.groups[0].fields, [expected]);
        assert.deepEqual(data.brief.requirements.answers, answers);
      });
    }
    const stored = db.sqlite.prepare("SELECT CAST(snapshot_json AS BLOB) AS bytes FROM deseret_project_links WHERE id=?").get(PROJECT);
    assert.deepEqual(stored?.bytes, new Uint8Array(Buffer.from(snapshot, "utf8")));
  }
});

test("a damaged history snapshot does not prevent exact matches from a valid snapshot in the same project", async t => {
  const { projectReadableDeseretRequirements } = await import("../db/deseret-brief-projection");
  const db = contractDatabase();
  t.after(() => db.sqlite.close());
  const brief = oldBrief("CURRENT");
  db.insert("deseret_handoff_history", { id: "damaged", project_id: "P", snapshot_json: "{incomplete" });
  db.insert("deseret_project_links", { id: "P", deseret_project_id: "publisher", snapshot_json: JSON.stringify({ brief }) });
  const rows = [{ project: "P", requirements: JSON.stringify(brief) }, { project: "P", requirements: "{unmatched" }];
  await projectReadableDeseretRequirements(db, rows, "project", "requirements");
  assert.deepEqual(rows.map(row => row.requirements), [brief.story, "{unmatched"]);
});

test("the platform projects only this project's exact historical or current bytes across the native records", async t => {
  const db = contractDatabase();
  t.after(() => db.sqlite.close());
  t.mock.getter(env, "DB", () => db as unknown as typeof env.DB);
  t.mock.getter(env, "WASABI_BUCKET", () => "test-bucket");
  t.mock.getter(env, "WASABI_REGION", () => "test-region");
  t.mock.getter(env, "WASABI_ENDPOINT", () => "https://storage.invalid");
  const sales = "sales@example.test";
  for (const [email, access] of [[LEAD, "project"], [sales, "client"]]) {
    db.insert("accounts", { id: email, email, name: access, status: "active", access_group: access, must_change_password: 0 });
  }
  db.insert("clients", { id: "client", name: "Client", owner_email: sales, status: "Active" });
  const old = oldBrief("OLD"), current = oldBrief("CURRENT");
  const oldJson = JSON.stringify(old), currentJson = JSON.stringify(current);
  const oldSnapshot = JSON.stringify({ project: { title: "First" }, brief: old });
  const newSnapshot = JSON.stringify({ project: { title: "Second" }, brief: current });
  const untouchedVideos = ' [  { "brief": "{\\"manually written\\": true}" }  ] ';
  const manual = '{"story": "ordinary signature"}';
  for (const [id, specification] of [["P", oldJson], ["link-only", currentJson], ["unrelated", currentJson]]) {
    db.insert("projects", { id, specification, client_id: "client", project_owner_email: LEAD, sales_email: sales, name: id, status: "待分配" });
  }
  for (const id of ["P", "link-only"])
    db.insert("deseret_project_links", { id, deseret_project_id: "publisher-" + id, snapshot_json: newSnapshot, state_json: "{}" });
  for (const [i, snapshot_json] of [oldSnapshot, newSnapshot].entries())
    db.insert("deseret_handoff_history", { id: "h" + i, project_id: "P", submission_version: i + 1, source_revision: "v" + i, snapshot_json });
  db.insert("project_videos", { id: "A", project_id: "P", name: "A", video_code: "A", brief: oldJson });
  db.insert("language_projects", { id: "L", project_id: "P", video_id: "A", language: "English", language_code: "en", requirements: currentJson, status: "待分配" });
  for (const [id, project_id, requirements, videos_json] of [
    ["r", "P", currentJson, JSON.stringify([{ brief: oldJson, name: "Video" }, { brief: manual }])],
    ["nested", "link-only", "Keep the hat", JSON.stringify([{ brief: currentJson }])],
    ["manual", "P", manual, untouchedVideos], ["other", "unrelated", oldJson, "invalid JSON"],
  ]) {
    db.insert("project_requests", { id, client_id: "client", sales_email: sales, pm_email: LEAD, project_id, requirements, videos_json });
    db.insert("project_request_revisions", { id: "rev-" + id, request_id: id, revision_number: 1, requirements, videos_json });
  }
  for (const email of [LEAD, sales]) {
    const result = await platform(new Request("https://studio.invalid/api/platform", { headers: { "x-lifewood-actor-email": email } }));
    assert.equal(result.status, 200);
    const data = await result.json() as Record<string, Record<string, unknown>[]>;
    const row = (table: string, id: string) => {
      const entry = data[table].find(r => r.id === id);
      assert.ok(entry, table + " " + id);
      return entry;
    };
    assert.equal(row("projects", "P").specification, old.story);
    assert.equal(row("projects", "link-only").specification === current.story, true, "link-only project summary missing");
    assert.equal(row("projects", "unrelated").specification, currentJson);
    assert.equal(row("videos", "A").brief === old.story, true, "platform video included old JSON");
    assert.equal(row("languages", "L").requirements, current.story);
    for (const [table, prefix] of [["projectRequests", ""], ["projectRequestRevisions", "rev-"]]) {
      const first = row(table, prefix + "r");
      assert.equal(first.requirements, current.story);
      assert.deepEqual(JSON.parse(String(first.videos_json)), [{ brief: old.story, name: "Video" }, { brief: manual }]);
      assert.equal(row(table, prefix + "nested").requirements, "Keep the hat");
      assert.deepEqual(JSON.parse(String(row(table, prefix + "nested").videos_json)), [{ brief: current.story }]);
      assert.equal(row(table, prefix + "manual").videos_json, untouchedVideos);
      assert.equal(row(table, prefix + "other").requirements, oldJson);
      assert.equal(row(table, prefix + "other").videos_json, "invalid JSON");
    }
  }
  assert.deepEqual(db.sqlite.prepare("SELECT snapshot_json FROM deseret_handoff_history ORDER BY submission_version").all().map(row => row.snapshot_json),
    [oldSnapshot, newSnapshot]);
  assert.deepEqual(db.sqlite.prepare("SELECT snapshot_json FROM deseret_project_links ORDER BY id").all().map(row => row.snapshot_json), [newSnapshot, newSnapshot]);
  assert.equal(db.sqlite.prepare("SELECT brief FROM project_videos WHERE id='A'").get()?.brief, oldJson);
});
