// Plan v2 §6 (2026-12-09): the staged list tells each person why a HubSpot Project waits and which button applies.
import test from "node:test";
import assert from "node:assert/strict";
import { hubSpotPlatformSummary } from "../db/hubspot-platform.ts";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql.ts";
import { hubspotSql as sql } from "../db/hubspot-sql.ts";
import { schemaForVersion } from "../scripts/mysql/verify-schema.mjs";
import { currentSchemaVersion, readMigrations } from "../scripts/mysql/migrations.mjs";
import { hubspotProjectPipelineId, hubspotProjectStageIds } from "../lib/hubspot-contract.ts";

type Row = Record<string, unknown>;
const stagedRow = (id: string, company: string | null, flags: string[], extra: Row = {}, props: Row = {}): Row => ({
  id, connection_id: "conn", external_project_id: "50" + id, client_id: null, request_id: null, project_id: null, sync_state: "staging", revision: 3,
  intake_flags_json: JSON.stringify(flags), conflict_snapshot_json: null, op: null, planned_due_date: null, client_source: null,
  raw_snapshot_json: JSON.stringify({ id: "50" + id, primaryCompanyId: company, primaryCompanyName: company ? "Company " + company : null, ticketIds: [],
    properties: { hs_name: "Project " + id, hs_pipeline: hubspotProjectPipelineId, hs_pipeline_stage: hubspotProjectStageIds.Planning, hubspot_owner_id: "91", ...props } }), ...extra,
});
function reader(rows: Row[], opts: { stored?: Row[]; salesActive?: boolean } = {}) {
  return {
    async execute(statement: string, args: unknown[] = []) {
      if (statement === sql.C01.replace(/ FOR UPDATE$/, "")) return [[{ id: "conn", mode: "controlled_bidirectional", outbound_milestones: 1 }]];
      if (statement.startsWith("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      if (statement === psql.P11) return [rows];
      // 2026-12-11: the ignored list and the full counts are read on their own.
      if (statement === psql.P66) return [[]];
      if (statement === psql.P67) return [[{ waiting: rows.length, dismissed: 0 }]];
      if (statement === psql.P51) return [opts.stored ?? []];
      if (statement.startsWith("SELECT 1 FROM business_deletion_locks")) return [[]];
      if (statement.startsWith("SELECT id,owner_email FROM clients")) return [args[0] === "client" ? [{ id: "client", owner_email: "sales@x" }] : []];
      if (statement.startsWith("SELECT email FROM accounts")) return [opts.salesActive === false ? [] : [{ email: args[0] }]];
      throw Error("Unexpected read: " + statement);
    },
  };
}
const pm = { email: "pm@x", role: "project" as const, guards: [{ sql: "1=1", values: [] }] } as never;
const config = { intakeUnit: "project" as const, companyClients: { "22": "client" }, sharedCompanies: ["341576835801"], ownerEmails: { "91": "sales@x" } } as never;
async function intakes(rows: Row[], opts: Parameters<typeof reader>[1] = {}, canBind = true, manageCustomers = true) {
  const view = await hubSpotPlatformSummary(reader(rows, opts) as never, pm, [], canBind, config, { intake: true, manageCustomers });
  return Object.fromEntries((view.projectLinks ?? []).map(link => [link.id, { ...link.intake, company: link.companyId, name: link.companyName }]));
}

test("each staged Project gets the situation that names its button", async () => {
  const view = await intakes([
    stagedRow("1", "22", ["missing_due_date", "missing_language"]),
    stagedRow("2", "77", ["missing_company"]),
    stagedRow("3", "77", ["missing_company", "missing_due_date"]),
    stagedRow("4", null, ["missing_company"]),
    stagedRow("5", "77", ["missing_company", "external_hold"], {}, { hs_pipeline_stage: hubspotProjectStageIds["On Hold"] }),
    stagedRow("6", "341576835801", ["missing_company"]),
  ]);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(i => [view[i].situation, view[i].canComplete]),
    [["due", true], ["client", true], ["both", true], ["other", false], ["other", false], ["client", true]]);
  assert.deepEqual({ client: view[1].knownClientId, sales: view[1].salesEmail, remember: view[1].canRemember }, { client: "client", sales: "sales@x", remember: false });
  assert.deepEqual({ remember: view[2].canRemember, hint: view[2].suggestedSalesEmail, name: view[2].name }, { remember: true, hint: "sales@x", name: "Company 77" });
  assert.deepEqual({ shared: view[6].shared, remember: view[6].canRemember }, { shared: true, remember: false });
});

test("a Project made by hand under the Deseret company always offers the Deseret confirmation, with or without a due date", async () => {
  const deseretConfig = { intakeUnit: "project" as const, companyClients: {}, ownerEmails: {}, deseretCompanyId: "338487480054", deseretClientId: "client" } as never;
  for (const flags of [["deseret_confirm_required"], ["deseret_confirm_required", "missing_due_date"]]) {
    const view = await hubSpotPlatformSummary(reader([stagedRow("9", "338487480054", flags)]) as never, pm, [], true, deseretConfig, { intake: true, manageCustomers: true });
    const intake = view.projectLinks![0].intake!;
    assert.deepEqual({ situation: intake.situation, client: intake.knownClientId, complete: intake.canComplete, remember: intake.canRemember, due: intake.needsDue },
      { situation: "deseret", client: "client", complete: true, remember: false, due: flags.includes("missing_due_date") });
  }
});

test("a known customer without a live sales owner waits for a customer manager; permissions limit the buttons", async () => {
  assert.equal((await intakes([stagedRow("1", "22", ["missing_owner"])], { salesActive: false }))[1].situation, "sales");
  assert.equal((await intakes([stagedRow("1", "22", ["missing_owner"])], { salesActive: false }))[1].canComplete, false);
  const noManage = await intakes([stagedRow("2", "77", ["missing_company"])], {}, true, false);
  assert.deepEqual({ complete: noManage[2].canComplete, remember: noManage[2].canRemember }, { complete: true, remember: false });
  const stored = await intakes([stagedRow("2", "77", ["missing_company"])], { stored: [{ company_id: "77", kind: "customer", client_id: "client" }] });
  assert.equal(stored[2].canRemember, false, "already remembered");
  assert.equal(stored[2].situation, "other", "a stored company is matched like the environment mapping");
  const sharedRow = await intakes([stagedRow("3", "88", ["missing_company"])], { stored: [{ company_id: "88", kind: "shared", client_id: null }] });
  assert.deepEqual({ shared: sharedRow[3].shared, remember: sharedRow[3].canRemember, situation: sharedRow[3].situation }, { shared: true, remember: false, situation: "client" });
});

test("migration 0018 adds the company table and the link confirmation columns, absent from older schema versions", async () => {
  type Schema = { tables: Record<string, { columns: Record<string, unknown>; checkConstraints: Record<string, unknown> }> };
  const before: Schema = schemaForVersion("0017"), after: Schema = schemaForVersion("0018");
  assert.equal(before.tables.hubspot_company_clients, undefined);
  for (const column of ["client_source", "confirmed_company_id", "planned_due_date"]) {
    assert.equal(before.tables.hubspot_project_links.columns[column], undefined, column);
    assert.ok(after.tables.hubspot_project_links.columns[column], column);
  }
  assert.ok(after.tables.hubspot_project_links.checkConstraints.ck_hs_project_confirmation);
  assert.deepEqual(Object.keys(after.tables.hubspot_company_clients.columns),
    ["company_id", "connection_id", "kind", "client_id", "outbound_primary", "company_name", "source", "created_by", "created_at", "updated_by", "updated_at", "revision"]);
  const migration = (await readMigrations()).find(row => row.version === "0018")!;
  assert.equal(migration.statements.length, 2);
  assert.match(migration.statements[0], /^CREATE TABLE hubspot_company_clients/);
  assert.match(migration.statements[1], /^ALTER TABLE hubspot_project_links ADD COLUMN client_source/);
});

// Iteration A (2026-12-10): 0019 adds the nullable production start day to language tasks.
test("migration 0019 adds the production start day to language tasks, absent from 0018", async () => {
  assert.equal(currentSchemaVersion, "0019");
  type Schema = { tables: Record<string, { columns: Record<string, { notNull?: boolean }> }> };
  const before: Schema = schemaForVersion("0018"), after: Schema = schemaForVersion("0019");
  assert.equal(before.tables.language_projects.columns.production_start_date, undefined);
  assert.equal(after.tables.language_projects.columns.production_start_date.notNull, false);
  const migration = (await readMigrations()).find(row => row.version === "0019")!;
  assert.equal(migration.statements.length, 1);
  assert.match(migration.statements[0], /ALTER TABLE language_projects ADD COLUMN production_start_date VARCHAR\(255\) NULL;?$/);
});
