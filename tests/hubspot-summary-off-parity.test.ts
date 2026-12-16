// Many-to-one Spec, round 7A (Codex review 2: N12, 4.4). With linking switched off, a customer that has no shared link is
// told about HubSpot exactly what round 6 told it: the whole summary, field by field, for every kind of account.
// tests/support/hubspot-summary-round6.json was written by round 6's own code from these same rows (the business date is
// taken out: it is the day the test runs). A field added to, or dropped from, a one-to-one row shows here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hubSpotPlatformSummary } from "../db/hubspot-platform.ts";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql.ts";
import { hubspotSql as sql } from "../db/hubspot-sql.ts";
import { hubspotProjectPipelineId, hubspotProjectStageIds } from "../lib/hubspot-contract.ts";

type Row = Record<string, unknown>;
const snapshot = (name: string, extra: Row = {}) => JSON.stringify({ id: "5001", primaryCompanyId: "22", primaryCompanyName: "Clinic Ltd", ticketIds: ["9001", "9002", "9003"],
  properties: { hs_name: name, hs_pipeline: hubspotProjectPipelineId, hs_pipeline_stage: hubspotProjectStageIds.Execution, hs_target_due_date: "2027-01-20" }, ...extra });
const ledger = (extra: Row = {}): Row => ({ id: "L", connection_id: "conn", external_project_id: "5001", origin: "hubspot", binding_model: "exclusive", client_id: "client", request_id: null,
  project_id: null, sync_state: "synced", revision: 7, intake_flags_json: "[]", conflict_snapshot_json: null, op: null, planned_due_date: null, client_source: "mapping",
  confirmed_company_id: "22", released_ticket_ids: "[]", baseline_ticket_ids: "[]", raw_snapshot_json: snapshot("Clinic package"), ...extra });

function reader(rows: Row[], projects: Row[], waiting: Row[]) {
  const asked: string[] = [];
  return { asked,
    async execute(statement: string, args: unknown[] = []) {
      asked.push(statement);
      if (statement === sql.C01.replace(/ FOR UPDATE$/, "")) return [[{ id: "conn", mode: "controlled_bidirectional", outbound_milestones: 1 }]];
      if (statement.startsWith("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      if (statement === sql.L07.replace(/ FOR UPDATE$/, "")) return [[]];
      if (statement === psql.P10) return [rows.filter(row => row.client_id === args[1])];
      if (statement === psql.P11) return [waiting];
      if (statement === psql.P66) return [[]];
      if (statement === psql.P67) return [[{ waiting: 0, dismissed: 0 }]];
      if (statement === psql.P51) return [[]];
      // Round 7A review 3 (N02): no project here is linked many-to-one, so no Ticket is another project's.
      if (statement === psql.P112 || statement === psql.P113) return [[]];
      if (statement.startsWith("SELECT 1 FROM business_deletion_locks")) return [[]];
      if (statement.startsWith("SELECT id,owner_email FROM clients")) return [[{ id: args[0], owner_email: "sales@x" }]];
      if (statement.startsWith("SELECT email FROM accounts")) return [[{ email: args[0] }]];
      if (statement.startsWith("SELECT sales_email,project_owner_email,client_id FROM projects")) return [projects.filter(p => p.id === args[0])];
      if (statement.startsWith("SELECT a.external_object_id FROM hubspot_object_aliases")) return [args[0] === "p1" ? [{ external_object_id: "9000" }] : []];
      if (statement.startsWith("SELECT external_object_id FROM hubspot_object_links WHERE project_id=?")) return [args[0] === "p1" ? [{ external_object_id: "9001" }] : []];
      if (statement.startsWith("SELECT sales_email,pm_email,client_id FROM project_requests")) return [args[0] === "r1" ? [{ sales_email: "sales@x", pm_email: "pm@x", client_id: "client" }] : []];
      throw Error("Unexpected read: " + statement);
    },
  };
}
const actor = (email: string, role: "project" | "client") => ({ email, role, guards: [{ sql: "1=1", values: [] }] }) as never;
const base = { intakeUnit: "project", companyClients: { "22": "client" }, ownerEmails: {} };
const settings: Record<string, Row> = { "request mode": { ...base, projectIntakeMode: "request" }, "ledger mode, linking off": { ...base, projectIntakeMode: "ledger", sharedBindingEnabled: false } };

// The rows a customer without a shared link has: a one-to-one link as Deseret's (with Tickets, one released and one not
// taken in yet), another PM's, one made from a request, one waiting for a company review, and one nobody took in yet.
const projects = [{ id: "p1", sales_email: "sales@x", project_owner_email: "pm@x", client_id: "client" }, { id: "p2", sales_email: "sales@x", project_owner_email: "other@x", client_id: "client" }];
const rows = [
  ledger({ id: "one", project_id: "p1", raw_snapshot_json: snapshot("Book one"), released_ticket_ids: '["9003"]' }),
  ledger({ id: "theirs", external_project_id: "5002", project_id: "p2", raw_snapshot_json: snapshot("Book two", { id: "5002", ticketIds: ["9101"] }) }),
  ledger({ id: "asked", external_project_id: "5003", request_id: "r1", raw_snapshot_json: snapshot("Asked", { id: "5003", ticketIds: [] }) }),
  ledger({ id: "moved", external_project_id: "5004", project_id: "p1", sync_state: "pending_review", intake_flags_json: '["ownership_changed"]', conflict_snapshot_json: "{}", raw_snapshot_json: snapshot("Moved", { id: "5004" }) }),
];
const waiting = [ledger({ id: "U", external_project_id: "5005", client_id: null, client_source: null, confirmed_company_id: null, sync_state: "staging", raw_snapshot_json: snapshot("Unlinked", { id: "5005" }) })];
const actors: Record<string, [never, boolean]> = { "PM who may link": [actor("pm@x", "project"), true], "PM who may not link": [actor("pm@x", "project"), false],
  "another PM": [actor("other@x", "project"), true], sales: [actor("sales@x", "client"), false] };

const round6 = JSON.parse(readFileSync(new URL("./support/hubspot-summary-round6.json", import.meta.url), "utf8")) as Record<string, Row>;

test("with linking off, the HubSpot summary of a customer without a shared link is what round 6 gave, field by field", async () => {
  const seen: string[] = [];
  for (const [mode, config] of Object.entries(settings)) for (const [who, [account, canBind]] of Object.entries(actors)) {
    const key = `${mode} | no shared link | ${who}`, db = reader(rows, projects, waiting);
    const summary = JSON.parse(JSON.stringify(await hubSpotPlatformSummary(db as never, account, ["client"], canBind, config as never, { intake: true }))) as Row;
    assert.match(String(summary.serverBusinessDate), /^\d{4}-\d\d-\d\d$/);
    assert.deepEqual({ ...summary, serverBusinessDate: "the day of the run" }, round6[key], key);
    assert.ok(!db.asked.includes(psql.P109), "no linked projects are read for it");
    seen.push(key);
  }
  assert.deepEqual(seen.sort(), Object.keys(round6).sort(), "every case round 6 answered is compared");
  // The rows are not trivially empty: the PM is given their own one-to-one link with its Tickets, and the row nobody took in.
  const mine = round6["ledger mode, linking off | no shared link | PM who may link"].projectLinks as Row[];
  assert.deepEqual(mine.map(link => [link.id, link.ticketIds, link.pendingTicketIds]).slice(0, 1), [["one", ["9001", "9002", "9003"], ["9002"]]]);
  assert.ok(mine.some(link => link.id === "U"));
});
