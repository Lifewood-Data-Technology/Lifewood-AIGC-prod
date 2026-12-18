import assert from "node:assert/strict";
import test from "node:test";
import contract from "../db/mysql/schema-contract.json" with { type: "json" };
import { currentSchemaVersion, migrationNames, readMigrations } from "../scripts/mysql/migrations.mjs";
import * as verifier from "../scripts/mysql/verify-hubspot-schema.mjs";
import { schemaForVersion, verifyProjectIndex } from "../scripts/mysql/verify-schema.mjs";
import { contractDatabase } from "./support/contract-database.ts";

type Check = { name: string; value: string };
type Schema = { tables: Record<string, { columns: Record<string, unknown>; checkConstraints: Record<string, Check> }> };
const linkColumns = ["binding_model", "baseline_ticket_ids", "complete_requested_by", "complete_request_json"];
const linkChecks = ["ck_hs_project_baseline", "ck_hs_project_close_req", "ck_hs_project_model"];
const oldOperation = { name: "hubspot_sync_jobs_chk_6", value: "operation IN ('create','patch','note')" };

// Round 7A (2026-12-16, design §3.6): 0022 records link attempts and follows 0020 and 0021. Round 10 (Codex R08): 0023
// indexes language versions by project. 0024 adds nullable feedback fields.
test("0024 is current and follows 0020 shared projects, 0021 Ticket updates and 0022 link attempts", () => {
  assert.equal(currentSchemaVersion, "0024");
  assert.deepEqual(migrationNames.slice(-5), ["0020-hubspot-shared-projects.sql", "0021-hubspot-ticket-update.sql", "0022-hubspot-link-operations.sql",
    "0023-language-project-index.sql","0024-feedback-rework.sql"]);
  const next=schemaForVersion("0024") as Schema;
  for(const key of ["number","reasons","confirmed_email","confirmed_at","completed_at"]) {
    const name="rework_"+key;
    assert.equal((next.tables.feedback.columns[name] as {notNull:boolean}).notNull,false);
    delete next.tables.feedback.columns[name];
  }
  assert.deepEqual(next,schemaForVersion("0023"));
});

test("0024 only extends feedback with nullable columns",async()=>{
  const sql=(await readMigrations()).at(-1)!.statements;
  assert.equal(sql.length,1);
  assert.match(sql[0],/^ALTER TABLE feedback(?:\s*ADD COLUMN rework_\w+ (?:LONGTEXT|BIGINT|VARCHAR\(25[45]\)) NULL,?){5};$/);
});

test("0023 adds only an index of language versions by project, built online", async () => {
  type Indexed = { tables: Record<string, { indexes: Record<string, { name: string; columns: string[]; isUnique: boolean }> }> };
  const after = schemaForVersion("0023") as unknown as Indexed;
  assert.deepEqual(after.tables.language_projects.indexes.idx_language_projects_project,
    { name: "idx_language_projects_project", columns: ["project_id"], isUnique: false });
  const rest = structuredClone(after); delete rest.tables.language_projects.indexes.idx_language_projects_project;
  assert.deepEqual(rest, schemaForVersion("0022"));
  const [migration] = (await readMigrations()).filter(m => m.version === "0023");
  assert.deepEqual(migration.statements.map(sql => sql.trim()),
    ["ALTER TABLE language_projects ADD INDEX idx_language_projects_project (project_id), ALGORITHM=INPLACE, LOCK=NONE;"]);
});

test("0019 retains the complete pre-sharing contract", () => {
  const before: Schema = schemaForVersion("0019");
  const links = before.tables.hubspot_project_links;
  assert.equal(before.tables.hubspot_project_bindings, undefined);
  assert.equal(before.tables.hubspot_link_operations, undefined);
  for (const name of linkColumns) assert.equal(links.columns[name], undefined, name);
  for (const name of linkChecks) assert.equal(links.checkConstraints[name], undefined, name);
  const jobs = before.tables.hubspot_sync_jobs.checkConstraints;
  assert.deepEqual(jobs[oldOperation.name], oldOperation);
  assert.equal(jobs.ck_hs_job_operation, undefined);

  // Compare every table with the raw contract minus only the later migrations' changes (0023 index, 0024 feedback fields).
  const expected: Schema = structuredClone(contract);
  for (const key of ["number","reasons","confirmed_email","confirmed_at","completed_at"]) delete expected.tables.feedback.columns["rework_"+key];
  delete (expected.tables.language_projects as unknown as { indexes: Record<string, unknown> }).indexes.idx_language_projects_project;
  delete expected.tables.hubspot_project_bindings;
  delete expected.tables.hubspot_link_operations;
  for (const name of linkColumns) delete expected.tables.hubspot_project_links.columns[name];
  for (const name of linkChecks) delete expected.tables.hubspot_project_links.checkConstraints[name];
  delete expected.tables.hubspot_sync_jobs.checkConstraints.ck_hs_job_operation;
  expected.tables.hubspot_sync_jobs.checkConstraints[oldOperation.name] = oldOperation;
  assert.deepEqual(before, expected);
});

test("0020 adds shared bindings and retains the old job check", () => {
  const { tables }: Schema = schemaForVersion("0020");
  assert.deepEqual(Object.keys(tables.hubspot_project_bindings.columns),
    ["project_id", "project_link_id", "connection_id", "client_id", "auto_ticket", "bound_by", "bound_at", "revision"]);
  for (const name of linkColumns) assert.ok(tables.hubspot_project_links.columns[name], name);
  for (const name of linkChecks) assert.ok(tables.hubspot_project_links.checkConstraints[name], name);
  assert.deepEqual(tables.hubspot_sync_jobs.checkConstraints[oldOperation.name], oldOperation);
  assert.equal(tables.hubspot_sync_jobs.checkConstraints.ck_hs_job_operation, undefined);
  assert.equal(tables.hubspot_link_operations, undefined);
});

test("0021 replaces the job check to allow update", () => {
  const { tables }: Schema = schemaForVersion("0021");
  const checks = tables.hubspot_sync_jobs.checkConstraints;
  assert.deepEqual(checks.ck_hs_job_operation, { name: "ck_hs_job_operation", value: "operation IN ('create','patch','note','update')" });
  assert.equal(checks[oldOperation.name], undefined);
  assert.equal(tables.hubspot_link_operations, undefined);
});

test("0022 adds link attempts: one row per project of an attempt, at most one open per project, nothing else changed", () => {
  const after = schemaForVersion("0022") as unknown as { tables: Record<string, { columns: Record<string, { mysqlType: string; notNull: boolean; default?: unknown }>;
    indexes: Record<string, { columns: string[]; isUnique: boolean }>; compositePrimaryKeys: Record<string, { columns: string[] }>; checkConstraints: Record<string, Check>;
    mysqlGenerated: Record<string, string> }> };
  const table = after.tables.hubspot_link_operations;
  assert.deepEqual(Object.entries(table.columns).map(([name, column]) => [name, column.mysqlType, column.notNull]), [
    ["operation_id", "varchar(64)", true], ["project_id", "varchar(255)", true], ["project_link_id", "varchar(255)", true], ["connection_id", "varchar(255)", true],
    ["actor_email", "varchar(255)", true], ["project_count", "bigint", true], ["projects_digest", "varchar(64)", true], ["request_digest", "varchar(64)", false],
    ["state", "varchar(16)", true], ["opened_ms", "bigint", true], ["expires_ms", "bigint", true], ["ended_ms", "bigint", false]]);
  assert.equal(table.columns.state.default, "'open'");
  assert.deepEqual(table.compositePrimaryKeys.PRIMARY.columns, ["operation_id", "project_id"]);
  assert.deepEqual(table.indexes, { uq_hs_link_op_open: { name: "uq_hs_link_op_open", columns: ["__uq_open"], isUnique: true },
    ix_hs_link_op_project: { name: "ix_hs_link_op_project", columns: ["project_id", "opened_ms"], isUnique: false } });
  assert.equal(table.mysqlGenerated.__uq_open, "IF(state='open',UNHEX(SHA2(CAST(JSON_ARRAY(project_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)");
  assert.match(table.checkConstraints.ck_hs_link_op.value, /\(state='open'\)=\(ended_ms IS NULL\)/);
  // The rest of 0022 is 0021.
  const rest = structuredClone(after); delete rest.tables.hubspot_link_operations;
  assert.deepEqual(rest, schemaForVersion("0021"));
});

test("0023's index is verified by its shape, not its name only (Codex final review F05)", async () => {
  const good = { seq: 1, col: "project_id", nonUnique: 1, part: null, coll: "A", kind: "BTREE", visible: "YES" };
  const verify = (rows: object[]) => verifyProjectIndex({ execute: async (sql: string) => {
    assert.match(sql, /INDEX_NAME='idx_language_projects_project'/);
    return [rows];
  } });
  await verify([good]);
  for (const rows of [[], [{ ...good, col: "video_id" }], [good, { ...good, seq: 2, col: "status" }], [{ ...good, nonUnique: 0 }],
    [{ ...good, part: 10 }], [{ ...good, visible: "NO" }]])
    await assert.rejects(verify(rows), /Unexpected index shape/);
});

test("0020 to 0023 contain their DDL statements without triggers", async () => {
  const migrations = await readMigrations();
  const statements = (version: string) => migrations.find(m => m.version === version)?.statements.map(sql => {
    assert.doesNotMatch(sql, /\bTRIGGER\b/i);
    return sql.replace(/^--.*$/gm, "").trim().split(/\s+/).slice(0, 3).join(" ");
  });
  assert.deepEqual(statements("0020"), ["ALTER TABLE hubspot_project_links", "CREATE TABLE hubspot_project_bindings"]);
  assert.deepEqual(statements("0021"), ["ALTER TABLE hubspot_sync_jobs"]);
  assert.deepEqual(statements("0022"), ["CREATE TABLE hubspot_link_operations"]);
  assert.deepEqual(statements("0023"), ["ALTER TABLE language_projects"]);
});

test("SQLite contract enforces array baselines and object close requests", t => {
  const db = contractDatabase();
  t.after(() => db.sqlite.close());
  const row = { id: "shared", connection_id: "conn", external_project_id: "123", origin: "hubspot",
    binding_model: "shared", client_id: "client", confirmed_company_id: "456", sync_state: "synced",
    raw_snapshot_json: "{}", intake_flags_json: "[]", complete_requested_by: "pm", complete_request_json: "{}" };
  db.insert("hubspot_project_links", row);
  assert.throws(() => db.sqlite.exec("UPDATE hubspot_project_links SET baseline_ticket_ids='{}'"), /ck_hs_project_baseline/);
  assert.throws(() => db.sqlite.exec("UPDATE hubspot_project_links SET complete_request_json='[]'"), /ck_hs_project_close_req/);
});

// MySQL 8.4.13 CHECK_CLAUSE includes literal backslashes around charset-prefixed strings.
const printed = [
  ["hubspot_sync_jobs", "ck_hs_job_operation",
    "(`operation` in (_utf8mb4\\'create\\',_utf8mb4\\'patch\\',_utf8mb4\\'note\\',_utf8mb4\\'update\\'))"],
  ["hubspot_project_links", "ck_hs_project_baseline",
    "(json_valid(`baseline_ticket_ids`) and (json_type(`baseline_ticket_ids`) = _utf8mb4\\'ARRAY\\'))"],
  ["hubspot_project_links", "ck_hs_project_close_req",
    "(((`complete_requested_by` is null) = (`complete_request_json` is null)) and ((`complete_requested_by` is null) or ((char_length(`complete_requested_by`) > 0) and json_valid(`complete_request_json`) and (json_type(`complete_request_json`) = _utf8mb4\\'OBJECT\\'))))"],
  ["hubspot_project_links", "ck_hs_project_model",
    "((`binding_model` in (_utf8mb4\\'exclusive\\',_utf8mb4\\'shared\\')) and ((`binding_model` = _utf8mb4\\'exclusive\\') or ((`origin` = _utf8mb4\\'hubspot\\') and (`external_project_id` is not null) and (`request_id` is null) and (`project_id` is null) and (`client_id` is not null) and (`confirmed_company_id` is not null) and (`sync_state` in (_utf8mb4\\'synced\\',_utf8mb4\\'pending_review\\',_utf8mb4\\'paused_recycled\\')) and ((`op` is null) or ((`op` = _utf8mb4\\'project_complete\\') and (`complete_requested_by` is not null))))))"],
  // Derived from the same printing rules, not captured from MySQL.
  ["hubspot_project_bindings", "ck_hs_binding",
    "((`auto_ticket` in (0,1)) and (`revision` > 0) and (char_length(`project_id`) > 0) and (char_length(`bound_by`) > 0))"],
];
for (const [table, name, expression] of printed) {
  test(name + " matches MySQL CHECK_CLAUSE", () => {
    const { tables }: Schema = contract;
    const check = tables[table]?.checkConstraints[name];
    assert.ok(check, name);
    assert.equal(verifier.normalizedExpression(check.value), verifier.normalizedExpression(expression));
  });
}
