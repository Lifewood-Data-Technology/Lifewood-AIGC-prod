import { it } from "node:test";
import assert from "node:assert/strict";
import { currentSchemaVersion, migrationNames, readMigrations } from "../scripts/mysql/migrations.mjs";
import { schemaForVersion } from "../scripts/mysql/verify-schema.mjs";
import * as producer from "../lib/deseret-producer-brief.ts";
import { randomUUID } from "node:crypto";
import mysql, { type Connection, type RowDataPacket } from "mysql2/promise";

function frozen(value: unknown) {
  return { requirements: {
    definition: { groups: [{ id: "project", fields: [{ id: "size", kind: "text", binding: "project.distributionFormats" }] }] },
    answers: { size: value },
  }, project: { distributionFormats: "obsolete" } };
}

it("reads a single frozen aspect verbatim with only outer whitespace trimmed", () => {
  assert.equal(producer.producerAspectRatio(frozen(" 9:16, 16:9\n1080×1350   ")), "9:16, 16:9\n1080×1350");
  for (const empty of [null, undefined, " ", { malformed: true }]) assert.equal(producer.producerAspectRatio(frozen(empty)), "");
  assert.equal(producer.producerAspectRatio({ project: { distributionFormats: " 3:1 " } }), "3:1");
});

it("registers 0012 with one atomic ALTER and preserves all historical schema shapes", async () => {
  assert.ok(currentSchemaVersion >= "0012");
  assert.equal(migrationNames[11], "0012-deseret-video-provenance.sql");
  const migration = (await readMigrations()).find(row => row.version === "0012")!;
  assert.match(migration.digest, /^[a-f0-9]{64}$/);
  assert.equal(migration.statements.length, 1);
  assert.match(migration.statements[0], /^ALTER TABLE deseret_project_links\s+ADD COLUMN imported_video_ids LONGTEXT NULL,\s+ADD COLUMN pending_aspect_video_ids LONGTEXT NULL;$/);
  const current = schemaForVersion("0012");
  const previous = schemaForVersion("0011");
  assert.deepEqual(previous, schemaForVersion("0010"));
  for (const key of ["imported_video_ids", "pending_aspect_video_ids"]) {
    const columns = current.tables.deseret_project_links.columns as Record<string, unknown>;
    assert.equal(Object.hasOwn(previous.tables.deseret_project_links.columns, key), false);
    assert.deepEqual(columns[key], { name: key, type: "text", primaryKey: false, notNull: false, autoincrement: false });
    delete columns[key];
  }
  assert.deepEqual(current, previous);
});

const T0 = "2026-11-01T08:00:00.000Z";
const T1 = "2026-11-03T10:00:00.000Z";
const snapshot = (version: number, brief: unknown) => JSON.stringify({ submissionVersion: version, brief });
function evidence(ratio: unknown = " 1080×1350 ", stored = "16:9") {
  const initial = snapshot(7, frozen("9:16"));
  const latest = snapshot(9, frozen(ratio));
  const link = { id: "P", deseret_project_id: "publisher-P", source_revision: "r9", submission_version: 9,
    snapshot_json: latest, native_video_ids: '["B","A"]', created_at: T0 };
  const history = [
    { project_id: "P", source_revision: "r7", submission_version: 7, snapshot_json: initial, received_at: T0 },
    { project_id: "P", source_revision: "r9", submission_version: 9, snapshot_json: latest, received_at: T1 },
  ];
  const events = [
    { at: T0, rev: "r7", version: 7, ids: ["A"], state: "pending" },
    { at: T0, rev: "r7", version: 7, ids: ["A"], state: "accepted" },
    { at: T1, rev: "r9", version: 9, ids: ["B", "A"], state: "pending" },
  ].map(({at, rev, version, ids, state}, n) => ({
    id: "event-" + n, project_id: "P", source_revision: rev, event_type: "project.accepted", created_at: at,
    body_json: JSON.stringify({ eventId: "event-" + n, type: "project.accepted", projectId: "publisher-P", sourceRevision: rev,
      occurredAt: at, payload: { aigcProjectId: "P", submissionVersion: version, videoIds: ids, languageTaskIds: ["T"], intakeState: state } }),
  }));
  const videos = [
    { id: "B", project_id: "P", aspect_ratio: "1:1", revision: 3 },
    { id: "A", project_id: "P", aspect_ratio: stored, revision: 5 },
    { id: "D", project_id: "Q", aspect_ratio: "16:9", revision: 10 },
  ];
  return { link, history, events, videos, manual: new Set(["B"]), tasks: [{ id: "T", project_id: "P", video_id: "A" }] };
}
type Evidence = ReturnType<typeof evidence>;
async function decide(e: Evidence) {
  const { decideLegacyVideoAspect } = await import("../scripts/mysql/deseret-video-backfill.mjs");
  return decideLegacyVideoAspect(e.link, e.history, e.events, e.videos, e.manual, e.tasks);
}
const confirmed = { imported: ["A"], pending: [], correction: null };
const unknown = { imported: [], pending: ["A"], correction: null };
const held = { ...confirmed, pending: ["A"] };
it("corrects only the first mapped video using the latest proven source, including empty answers", async () => {
  for (const [raw, ratio] of [[" 1080×1350 ", "1080×1350"], ["9:16, 16:9\n3:1", "9:16, 16:9\n3:1"], ["  ", ""], [null, ""]]) {
    assert.deepEqual(await decide(evidence(raw)), { ...confirmed, correction: { id: "A", ratio, revision: 5 } });
  }
  const absent = evidence();
  absent.link.snapshot_json = absent.history[1].snapshot_json = snapshot(9, frozen(undefined));
  assert.deepEqual(await decide(absent), { ...confirmed, correction: { id: "A", ratio: "", revision: 5 } });
  assert.deepEqual(await decide(evidence("4:5", "4:5")), confirmed);
  assert.deepEqual(await decide(evidence("3:1", "4:5")), held);
  assert.deepEqual(await decide(evidence({ unknown: "4:5" })), held);
});
it("0012 reads the aspect the production brief shows, like the handoff (2026-11-28)", async () => {
  const field = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "text", binding: "project.distributionFormats", ...extra });
  const cases: [unknown, string][] = [
    // Of two bound fields only the second is shown.
    [{ requirements: { definition: { groups: [{ id: "project", fields: [{ id: "show", kind: "select" },
      field("a", { visibleWhen: { fieldId: "show", equalsValue: "a" } }), field("b", { visibleWhen: { fieldId: "show", equalsValue: "b" } })] }] },
      answers: { show: "b", a: "hidden", b: "9:16" } } }, "9:16"],
  ];
  for (const [brief, ratio] of cases) {
    const e = evidence();
    e.link.snapshot_json = e.history[1].snapshot_json = snapshot(9, brief);
    assert.deepEqual(await decide(e), { ...confirmed, correction: { id: "A", ratio, revision: 5 } });
  }
  // An older brief without a form: [null] cannot be read and keeps the old default; [] is a real empty answer.
  for (const [value, expected] of [[[null], held], [[], { ...confirmed, correction: { id: "A", ratio: "", revision: 5 } }]] as const) {
    const e = evidence();
    e.link.snapshot_json = e.history[1].snapshot_json = snapshot(9, { project: { distributionFormats: value } });
    assert.deepEqual(await decide(e), expected, JSON.stringify(value));
  }
  // An unreadable attachment answer and a choice id without its list keep the old default and wait for confirmation.
  for (const brief of [
    { requirements: { definition: { groups: [{ id: "project", fields: [field("f", { kind: "files" })] }] }, answers: { f: "file-1" } } },
    { requirements: { definition: { groups: [{ id: "project", fields: [field("s", { kind: "select" })] }] }, answers: { s: "portrait" } } },
    // Unreadable answers keep the old default too: a list field holding text, a media field's leftover.
    { requirements: { definition: { groups: [{ id: "project", fields: [field("r", { kind: "repeat", fields: [] })] }] }, answers: { r: "9:16" } } },
    { requirements: { definition: { groups: [{ id: "project", fields: [field("m", { kind: "media" })] }] }, answers: { m: "9:16" } } },
  ]) {
    const e = evidence();
    e.link.snapshot_json = e.history[1].snapshot_json = snapshot(9, brief);
    assert.deepEqual(await decide(e), held);
  }
});
it("holds an identified video when the latest snapshot cannot prove its aspect", async () => {
  const changes: ((e: Evidence) => void)[] = [
    e => { e.history.pop(); }, e => { e.history.push({ ...e.history[1] }); },
    e => { e.history[1].source_revision = "other"; }, e => { e.history[1].snapshot_json += " "; },
  ];
  for (const raw of ["{", "{}", snapshot(8, frozen("4:5")), snapshot(9, {}), snapshot(9, { requirements: {} }),
    snapshot(9, { requirements: { definition: { groups: ["broken"] }, answers: {} } })])
    changes.push(e => { e.link.snapshot_json = e.history[1].snapshot_json = raw; });
  for (const change of changes) { const e = evidence(); change(e); assert.deepEqual(await decide(e), held); }
});
it("requires an unambiguous creation-time history, matching pending receipt, owned video and task mapping", async () => {
  const changes: ((e: Evidence) => void)[] = [
    e => { e.history.shift(); }, e => { e.events.shift(); }, e => { e.events = []; },
    e => { e.history[1].received_at = T0; }, e => { e.history[1].submission_version = 6; },
    e => { e.tasks[0].video_id = "B"; }, e => { e.tasks[0].project_id = "Q"; },
    e => { e.events[0].body_json = "broken"; }, e => { e.events[0].source_revision = "other"; },
    e => { e.events[0].project_id = "Q"; }, e => { e.events[0].event_type = "intake.accept"; },
    e => { e.events.push({ ...e.events[0], body_json: e.events[0].body_json.replace('["A"]', '["B"]') }); },
  ];
  for (const [field, value] of Object.entries({ projectId: "foreign", occurredAt: T1, sourceRevision: "r9", type: "other" }))
    changes.push(e => { const body = JSON.parse(e.events[0].body_json); body[field] = value; e.events[0].body_json = JSON.stringify(body); });
  for (const [field, value] of Object.entries({ aigcProjectId: "Q", submissionVersion: 9, videoIds: ["D"], languageTaskIds: [] }))
    changes.push(e => { const body = JSON.parse(e.events[0].body_json); body.payload[field] = value; e.events[0].body_json = JSON.stringify(body); });
  for (const change of changes) { const e = evidence(); change(e); assert.deepEqual(await decide(e), unknown); }
  const deleted = evidence(); deleted.videos = deleted.videos.filter(v => v.id !== "A"); deleted.tasks = []; deleted.manual.clear();
  assert.deepEqual(await decide(deleted), { imported: [], pending: [], correction: null });
  const conflicting = evidence(); conflicting.manual.add("A");
  assert.deepEqual(await decide(conflicting), unknown);
});

const mysqlUrl = process.env.LIFEWOOD_MIGRATION_TEST_MYSQL_URL;
const mysqlOnly = { skip: mysqlUrl ? false : "set LIFEWOOD_MIGRATION_TEST_MYSQL_URL to a disposable MySQL 8 server" };
async function inDisposableDatabase(run: (c: Connection) => Promise<void>) {
  const id = "lifewood_m0012_" + randomUUID().replaceAll("-", "").slice(0, 12);
  const admin = await mysql.createConnection({ uri: mysqlUrl!, charset: "utf8mb4_bin", timezone: "Z" });
  try {
    await admin.query(`CREATE DATABASE \`${id}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
    try {
      const c = await mysql.createConnection({ uri: mysqlUrl!, database: id, charset: "utf8mb4_bin", timezone: "Z" });
      try {
        const [[identity]] = await c.query<RowDataPacket[]>("SELECT DATABASE() AS db, VERSION() AS version");
        assert.equal(identity.db, id);
        assert.match(identity.version, /^8\./);
        await run(c);
      } finally { await c.end(); }
    } finally { await admin.query(`DROP DATABASE \`${id}\``); }
  } finally { await admin.end(); }
}

it("upgrades an empty MySQL database, verifies every ledger row through the current schema and permits a second run", mysqlOnly, async () => {
  await inDisposableDatabase(async c => {
    const { runMigrations } = await import("../scripts/mysql-migrate.mjs");
    await runMigrations(c);
    await runMigrations(c);
    const [[ledger]] = await c.query<RowDataPacket[]>("SELECT COUNT(*) AS n, SUM(completed) AS complete FROM _lifewood_migrations");
    // One completed ledger row per shipped migration, ending at the current schema version.
    assert.deepEqual([Number(ledger.n), Number(ledger.complete)], [migrationNames.length, migrationNames.length]);
    const [[latest]] = await c.query<RowDataPacket[]>("SELECT MAX(version) AS version FROM _lifewood_migrations WHERE completed");
    assert.equal(latest.version, currentSchemaVersion);
  });
});

async function historicalDatabase(c: Connection) {
  const migrations = await readMigrations();
  await c.query("CREATE TABLE _lifewood_migrations (version VARCHAR(40) PRIMARY KEY,sha256 CHAR(64) NOT NULL,completed BOOLEAN NOT NULL DEFAULT FALSE) ENGINE=InnoDB");
  for (const m of migrations.filter(row => row.version < "0012")) {
    for (const sql of m.statements) await c.query(sql);
    await c.execute("INSERT INTO _lifewood_migrations VALUES (?,?,1)", [m.version, m.digest]);
  }
  const tables = schemaForVersion("0011").tables as Record<string, { columns: Record<string, { name: string; type: string; notNull: boolean; autoincrement: boolean; default?: unknown }> }>;
  async function insert(table: string, values: Record<string, unknown>) {
    const row: Record<string, unknown> = {};
    for (const column of Object.values(tables[table].columns)) {
      if (column.notNull && !column.autoincrement) row[column.name] = column.default ?? (column.type === "text" ? "" : 0);
    }
    Object.assign(row, values);
    const names = Object.keys(row);
    await c.query(`INSERT INTO \`${table}\` (${names.map(n => "\u0060" + n + "\u0060").join(",")}) VALUES (${names.map(() => "?").join(",")})`, Object.values(row));
  }
  const e = evidence();
  for (const id of ["P", "Q", "uncertain"]) await insert("projects", { id, client_id: "client", name: id });
  for (const row of [...e.videos, { id: "C", project_id: "uncertain", aspect_ratio: "4:5", revision: 2 }])
    await insert("project_videos", { ...row, video_code: row.id, name: row.id });
  await insert("language_projects", { ...e.tasks[0], language: "en", language_code: "en" });
  await insert("deseret_project_links", { ...e.link, state_json: '{"revision":11}', revision: 11, native_task_ids: '["T"]' });
  await insert("deseret_project_links", { ...e.link, id: "uncertain", deseret_project_id: "other", source_revision: "r7" });
  for (const [n, row] of e.history.entries()) await insert("deseret_handoff_history", { id: "history-" + n, ...row });
  for (const ev of e.events) await insert("deseret_outbox", { ...ev, state: "delivered" });
  await insert("audit_logs", { action: "project.video_added", subject: "B", actor_email: "pm@local.test", created_at: T1 });
  await insert("projects", { id: "R", client_id: "client", name: "Conflict" });
  await insert("project_videos", { id: "conflict", project_id: "R", video_code: "first", name: "Uncertain ratio", aspect_ratio: "4:5", revision: 8 });
  await insert("deseret_project_links", { ...e.link, id: "R", deseret_project_id: "publisher-R", native_video_ids: '["conflict"]' });
  for (const [n, row] of e.history.entries()) await insert("deseret_handoff_history", { ...row, id: "r-history-" + n, project_id: "R" });
  const event = JSON.parse(e.events[0].body_json);
  Object.assign(event, { eventId: "r-first", projectId: "publisher-R" });
  Object.assign(event.payload, { aigcProjectId: "R", videoIds: ["conflict"], languageTaskIds: ["r-task"] });
  await insert("deseret_outbox", { ...e.events[0], id: "r-first", project_id: "R", body_json: JSON.stringify(event) });
}

it("resumes 0012 after DDL, rolls back an interrupted project, and resumes after project commit before ledger completion", mysqlOnly, async t => {
  await inDisposableDatabase(async c => {
    const { runMigrations } = await import("../scripts/mysql-migrate.mjs");
    await historicalDatabase(c);
    const evidenceBytes = async () => Promise.all(["SELECT * FROM deseret_outbox ORDER BY `sequence`",
      "SELECT * FROM deseret_handoff_history ORDER BY id", "SELECT id,snapshot_json,state_json,revision,native_video_ids FROM deseret_project_links ORDER BY id"]
      .map(async sql => (await c.query(sql))[0]));
    const before = await evidenceBytes();
    const m = (await readMigrations()).find(row => row.version === "0012")!;
    await c.execute("INSERT INTO _lifewood_migrations VALUES (?,?,0)", [m.version,m.digest]);
    await c.query(m.statements[0]);

    // A database error between the project's two writes must roll back the video revision.
    await c.query("CREATE TRIGGER test_interrupt BEFORE UPDATE ON deseret_project_links FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='project interruption'");
    await assert.rejects(runMigrations(c, true), /project interruption/);
    await c.query("DROP TRIGGER test_interrupt");
    const [[original]] = await c.query<RowDataPacket[]>("SELECT aspect_ratio,revision FROM project_videos WHERE id='A'");
    assert.deepEqual(original, { aspect_ratio: "16:9", revision: 5 });
    const [[unmarked]] = await c.query<RowDataPacket[]>("SELECT imported_video_ids,pending_aspect_video_ids FROM deseret_project_links WHERE id='P'");
    assert.deepEqual(unmarked, { imported_video_ids: null, pending_aspect_video_ids: null });
    // Fail only ledger completion, after the normal project transactions committed.
    const originalExecute = c.execute.bind(c);
    const fault = t.mock.method(c, "execute", (sql: string, params: unknown[]) => {
      if (sql.includes("UPDATE _lifewood_migrations SET completed")) throw Error("ledger interruption");
      return originalExecute(sql, params as never);
    });
    await assert.rejects(runMigrations(c), /ledger interruption/);
    fault.mock.restore();
    const state = async () => (await c.query("SELECT id,aspect_ratio,revision,updated_at FROM project_videos ORDER BY id"))[0] as RowDataPacket[];
    const corrected = await state();
    assert.deepEqual(corrected.map(v => [v.id,v.aspect_ratio,v.revision]), [["A","1080×1350",6],["B","1:1",3],["C","4:5",2],["D","16:9",10],["conflict","4:5",8]]);
    await runMigrations(c, true);
    await runMigrations(c);
    assert.deepEqual(await state(), corrected);
    assert.deepEqual(await evidenceBytes(), before);
    const [links] = await c.query<RowDataPacket[]>("SELECT id,imported_video_ids,pending_aspect_video_ids FROM deseret_project_links ORDER BY id");
    assert.deepEqual(links.map(l => [l.id, JSON.parse(l.imported_video_ids), JSON.parse(l.pending_aspect_video_ids)]), [["P", ["A"], []],["R",["conflict"],["conflict"]],["uncertain",[],["C"]]]);
    const [[ledger]] = await c.query<RowDataPacket[]>("SELECT completed FROM _lifewood_migrations WHERE version='0012'");
    assert.equal(ledger.completed, 1);
  });
});

it("refuses a partial 0012 shape and incomplete provenance even under --verify-complete", mysqlOnly, async () => {
  await inDisposableDatabase(async c => {
    const { runMigrations } = await import("../scripts/mysql-migrate.mjs");
    await historicalDatabase(c);
    const m = (await readMigrations()).find(row => row.version === "0012")!;
    await c.execute("INSERT INTO _lifewood_migrations VALUES (?,?,0)", [m.version, m.digest]);
    await c.query("ALTER TABLE deseret_project_links ADD COLUMN imported_video_ids LONGTEXT NULL");
    await assert.rejects(runMigrations(c, true), /Invalid 0012 provenance columns.*imported_video_ids/);
    await c.query("ALTER TABLE deseret_project_links ADD COLUMN pending_aspect_video_ids LONGTEXT NULL");
    await c.execute("UPDATE deseret_project_links SET imported_video_ids='[]' WHERE id='P'");
    await assert.rejects(runMigrations(c, true), /Incomplete 0012 provenance rows: 1/);
    const [[ledger]] = await c.query<RowDataPacket[]>("SELECT completed FROM _lifewood_migrations WHERE version='0012'");
    assert.equal(ledger.completed, 0);
  });
});
