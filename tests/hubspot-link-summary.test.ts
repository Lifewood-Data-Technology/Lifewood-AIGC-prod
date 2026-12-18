// Many-to-one Spec, round 7A (T7A.2, design §11.5): what the workbench summary says about a HubSpot Project that several
// AIGC projects are linked to. Each account learns which of its own projects are linked; nobody is given Ticket IDs.
import test from "node:test";
import assert from "node:assert/strict";
import { hubSpotPlatformSummary } from "../db/hubspot-platform.ts";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql.ts";
import { hubspotSql as sql } from "../db/hubspot-sql.ts";
import { hubspotProjectPipelineId, hubspotProjectStageIds } from "../lib/hubspot-contract.ts";

type Row = Record<string, unknown>;
const snapshot = (name: string, extra: Row = {}) => JSON.stringify({ id: "5001", primaryCompanyId: "22", primaryCompanyName: "Clinic Ltd", ticketIds: ["9001", "9002", "9003"],
  properties: { hs_name: name, hs_pipeline: hubspotProjectPipelineId, hs_pipeline_stage: hubspotProjectStageIds.Execution }, ...extra });
const ledger = (extra: Row = {}): Row => ({ id: "L", connection_id: "conn", external_project_id: "5001", origin: "hubspot", binding_model: "shared", client_id: "client", request_id: null,
  project_id: null, sync_state: "synced", revision: 7, intake_flags_json: "[]", conflict_snapshot_json: null, op: null, planned_due_date: null, client_source: "mapping",
  confirmed_company_id: "22", released_ticket_ids: "[]", baseline_ticket_ids: '["9001"]', raw_snapshot_json: snapshot("Clinic package"), ...extra });
const bound = (projectId: string, owner: string, extra: Row = {}): Row => ({ project_id: projectId, auto_ticket: 1, project_owner_email: owner, sales_email: "sales@x", locked: 0, ...extra });

test("review material of shared projects is confined to their responsible PMs",async()=>{
  for(const flags of ['["ownership_changed"]','["external_stage_changed"]']){
    const held=ledger({intake_flags_json:flags,sync_state:"pending_review",conflict_snapshot_json:JSON.stringify({
      base:{properties:{hs_name:"Old"}},remote:{properties:{hs_name:"New"}}})});
    for(const user of [actor("other@x","project"),actor("sales@x","client")]){
      const [row]=(await summary(reader([held],[bound("p1","pm@x")]),user)).projectLinks!;
      assert.ok(row);
      assert.equal(row.companyReview,undefined);
      assert.equal(row.reviewChanges,undefined);
    }
  }
});

/** `extra`: `linked` the Ticket IDs of a project's own Tickets; `owned` what P112 answers (who owns a Ticket; a project linked
 * many-to-one unless `bound: 0` says otherwise); `creates` what P113 answers (the creates of projects linked many-to-one that
 * are still being confirmed); `aliased` the IDs each Ticket link answers to (P115); `tickets` Ticket links read for the customer. */
function reader(rows: Row[], bindings: Row[], projects: Row[] = [], waiting: Row[] = [], locks: string[] = [],
  extra: { linked?: Record<string, string[]>; owned?: Row[]; creates?: Row[]; aliased?: Row[]; linkOwners?: Record<string, string>; requests?: Row[]; tickets?: Row[] } = {}) {
  const asked: string[] = [];
  return { asked,
    async execute(statement: string, args: unknown[] = []) {
      asked.push(statement);
      if (statement === sql.C01.replace(/ FOR UPDATE$/, "")) return [[{ id: "conn", mode: "controlled_bidirectional", outbound_milestones: 1 }]];
      if (statement.startsWith("SELECT 1 AS ok")) return [[{ ok: 1 }]];
      if (statement === sql.L07.replace(/ FOR UPDATE$/, "")) return [(extra.tickets ?? []).map(row => ({ id: row.id }))];
      if (statement === sql.L02.replace(/ FOR UPDATE$/, "")) return [(extra.tickets ?? []).filter(row => row.id === args[0])];
      if (statement.startsWith("SELECT c.id FROM clients c")) return [[{ id: args[0] }]];
      if (statement === psql.P32) return [(extra.linked?.[String(args[0])] ?? []).map(id => ({ external_object_id: id }))];
      if (statement === psql.P49) return [[]];
      if (statement === psql.P112) { const asked = JSON.parse(String(args[0])) as string[]; return [(extra.owned ?? []).filter(row => asked.includes(String(row.external_object_id))).map(row => ({ request_id: null, bound: 1, ...row }))]; }
      if (statement === psql.P115) {
        const asked = JSON.parse(String(args[0])) as string[], all = extra.aliased ?? [];
        return [asked.flatMap(id => all.filter(row => row.external_object_id === id).flatMap(row => all.filter(other => other.link_id === row.link_id)
          .map(other => ({ claimed_id: id, link_id: row.link_id, external_object_id: null, alias_id: other.external_object_id,
            project_id: extra.linkOwners?.[String(row.link_id)] ?? (extra.tickets ?? []).find(link => link.id === row.link_id)?.project_id ?? null,
            request_id: (extra.tickets ?? []).find(link => link.id === row.link_id)?.request_id ?? null }))))];
      }
      if (statement === psql.P102) return [(extra.creates ?? []).filter(row => row.dispatched_ms != null && row.remote_object_id == null)];
      if (statement === psql.P113) return [extra.creates ?? []];
      if (statement.startsWith("SELECT sales_email,pm_email,client_id FROM project_requests")) return [(extra.requests ?? []).filter(row => row.id === args[0])];
      if (statement === psql.P10) return [rows.filter(row => row.client_id === args[1])];
      if (statement === psql.P11) return [waiting];
      if (statement === psql.P66) return [[]];
      if (statement === psql.P67) return [[{ waiting: 0, dismissed: 0 }]];
      if (statement === psql.P51) return [[]];
      if (statement === psql.P109) return [bindings.filter(b => (b.project_link_id ?? "L") === args[0])];
      if (statement.startsWith("SELECT 1 FROM business_deletion_locks")) return [args.some(scope => locks.includes(String(scope))) ? [{ 1: 1 }] : []];
      if (statement.startsWith("SELECT id,owner_email FROM clients")) return [[{ id: args[0], owner_email: "sales@x" }]];
      if (statement.startsWith("SELECT email FROM accounts")) return [[{ email: args[0] }]];
      if (statement.startsWith("SELECT sales_email,project_owner_email,client_id FROM projects")) return [projects.filter(p => p.id === args[0])];
      throw Error("Unexpected read: " + statement);
    },
  };
}
const actor = (email: string, role: "project" | "client") => ({ email, role, guards: [{ sql: "1=1", values: [] }] }) as never;
const config = { intakeUnit: "project" as const, projectIntakeMode: "ledger" as const, sharedBindingEnabled: true, companyClients: { "22": "client" }, ownerEmails: {} } as never;
const summary = (db: ReturnType<typeof reader>, who: ReturnType<typeof actor>, canBind = true, settings: unknown = config) =>
  hubSpotPlatformSummary(db as never, who, ["client"], canBind, settings as never, { intake: true });

test("manual ticket eligibility exposes scope and pending creation without the underlying settings or job", async () => {
  const pm = actor("pm@x", "project");
  const db = reader([ledger()], [bound("p1", "pm@x")], [], [], [], { creates: [{ dispatched_ms: 100, remote_object_id: null }] });
  const plain = await summary(db, pm);
  assert.equal(plain.requiresProjectLink, undefined);
  assert.equal(plain.sharedTicketsUnsettled, true);
  assert.equal((await summary(db, pm, false)).sharedTicketsUnsettled, undefined);
  for (const scope of [{ projectIntakeSince: 0 }, { intakeProjectAllowlist: ["5001"] }]) {
    const scoped = await summary(db, pm, true, { ...(config as Row), ...scope });
    assert.equal(scoped.requiresProjectLink, true);
    assert.doesNotMatch(JSON.stringify(scoped), /projectIntakeSince|intakeProjectAllowlist|dispatched_ms/);
  }
  assert.equal((await summary(db, pm, true, { intakeUnit: "ticket", projectIntakeSince: 0 })).requiresProjectLink, undefined);
});

test("a shared HubSpot Project names the account's own linked projects and gives no Ticket IDs", async () => {
  const db = reader([ledger()], [bound("p1", "pm@x"), bound("p2", "pm@x", { auto_ticket: 0 }), bound("p9", "other@x")]);
  const [link] = (await summary(db, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual({ id: link.id, model: link.bindingModel, project: link.projectId, name: link.name, stage: link.stage, count: link.ticketCount },
    { id: "L", model: "shared", project: null, name: "Clinic package", stage: "Execution", count: 3 });
  assert.deepEqual(link.boundProjects, [{ projectId: "p1", autoTicket: true }, { projectId: "p2", autoTicket: false }]);
  assert.equal(link.bindingCount, 3, "the other PM's project is counted");
  assert.deepEqual([link.ticketIds, link.pendingTicketIds], [[], []], "Ticket IDs of a shared Project never leave the server in the summary");
  assert.ok(!JSON.stringify(link).includes("9001") && !JSON.stringify(link).includes("p9"));
});

test("a PM who may link sees a shared Project without projects of their own; a PM who may not sees only their own", async () => {
  const rows = [ledger()], bindings = [bound("p9", "other@x")];
  const [seen] = (await summary(reader(rows, bindings), actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([seen.boundProjects, seen.ticketIds], [[], []]);
  assert.deepEqual((await summary(reader(rows, bindings), actor("pm@x", "project"), false)).projectLinks, []);
  const own = (await summary(reader(rows, [...bindings, bound("p1", "pm@x")]), actor("pm@x", "project"), false)).projectLinks!;
  assert.deepEqual(own.map(link => link.boundProjects), [[{ projectId: "p1", autoTicket: true }]]);
});

test("Sales sees the HubSpot Project of the projects they sign off, and nothing a PM would act on", async () => {
  const bindings = [bound("p1", "pm@x", { sales_email: "sales@x" }), bound("p2", "pm@x", { sales_email: "else@x" })];
  const [link] = (await summary(reader([ledger({ sync_state: "pending_review", conflict_snapshot_json: "{}" })], bindings), actor("sales@x", "client"))).projectLinks!;
  assert.deepEqual([link.boundProjects, link.name, link.ticketIds], [[{ projectId: "p1", autoTicket: true }], "Clinic package", []]);
  assert.equal(link.companyReview, undefined);
  assert.deepEqual((await summary(reader([ledger()], bindings), actor("nobody@x", "client"))).projectLinks, []);
});

test("a linked project under a deletion lock is not named; after a company change nobody reviewed the name stays hidden", async () => {
  const [locked] = (await summary(reader([ledger()], [bound("p1", "pm@x", { locked: 1 }), bound("p2", "pm@x")]), actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual(locked.boundProjects, [{ projectId: "p2", autoTicket: true }]);
  const [moved] = (await summary(reader([ledger({ intake_flags_json: '["ownership_changed"]', sync_state: "pending_review" })], [bound("p1", "pm@x")]), actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([moved.name, moved.companyId, moved.boundProjects], [null, null, [{ projectId: "p1", autoTicket: true }]]);
});

// Codex review 2, N13: the customer's own deletion lock, as in every business query.
test("a shared HubSpot Project of a customer under a deletion lock is in nobody's summary", async () => {
  const rows = [ledger()], bindings = [bound("p1", "pm@x", { sales_email: "sales@x" })];
  for (const who of [actor("pm@x", "project"), actor("sales@x", "client")]) {
    assert.equal((await summary(reader(rows, bindings), who)).projectLinks!.length, 1);
    assert.deepEqual((await summary(reader(rows, bindings, [], [], ["customer:client"]), who)).projectLinks, []);
  }
});

test("a one-to-one link is reported exactly as before: it carries none of the shared fields and asks for no linked projects", async () => {
  const db = reader([ledger({ id: "one", binding_model: "exclusive", project_id: "p1", raw_snapshot_json: snapshot("Book", { ticketIds: [] }) })], [],
    [{ id: "p1", sales_email: "sales@x", project_owner_email: "pm@x", client_id: "client" }]);
  const [link] = (await summary(db, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual({ project: link.projectId, name: link.name }, { project: "p1", name: "Book" });
  for (const field of ["bindingModel", "boundProjects", "bindingCount"]) assert.equal(field in link, false, `${field} is only sent for a shared Project`);
  assert.ok(!db.asked.includes(psql.P109));
});

test("the summary says whether projects may be linked from the forms: the switch, ledger mode and a PM who may link", async () => {
  const db = () => reader([], []);
  assert.equal((await summary(db(), actor("pm@x", "project"))).sharedBinding, true);
  assert.equal((await summary(db(), actor("pm@x", "project"), false)).sharedBinding, undefined);
  assert.equal((await summary(db(), actor("sales@x", "client"))).sharedBinding, undefined);
  assert.equal((await summary(db(), actor("pm@x", "project"), true, { ...(config as Row), sharedBindingEnabled: false })).sharedBinding, undefined);
  assert.equal((await summary(db(), actor("pm@x", "project"), true, { ...(config as Row), projectIntakeMode: "request" })).sharedBinding, undefined);
});

// Round 7A, Codex review 1 (F01, F11).
test("a HubSpot Project nobody is linked to yet: its Ticket IDs stay on the server while linking is on, and are sent as before while it is off", async () => {
  // 9002 may be the Ticket of another PM's AIGC project. The page never used these IDs; the first-link confirmation asks
  // the candidates for the ones that may be named.
  const waiting = [ledger({ id: "U", binding_model: "exclusive", client_id: null, client_source: null, confirmed_company_id: null, sync_state: "staging", baseline_ticket_ids: "[]" })];
  const read = async (settings: unknown) => (await summary(reader([], [], [], waiting), actor("pm@x", "project"), true, settings)).projectLinks!.map(link => [link.id, link.ticketCount, link.ticketIds]);
  assert.deepEqual(await read(config), [["U", 3, []]]);
  assert.deepEqual(await read({ ...(config as Row), sharedBindingEnabled: false }), [["U", 3, ["9001", "9002", "9003"]]]);
  assert.deepEqual(await read({ ...(config as Row), projectIntakeMode: "request" }), [["U", 3, ["9001", "9002", "9003"]]]);
});

// --- Round 7A, Codex review 3 (N02) ---
// A Ticket of a project that is linked many-to-one is named to that project's own people only. A HubSpot Project that is
// linked one-to-one, that waits for a request, or that nobody is linked to may list such a Ticket too (HubSpot allows one
// Ticket under several Projects): its row counts it and does not name it.
const oneToOne = (extra: Row = {}) => ledger({ id: "one", binding_model: "exclusive", project_id: "p1", baseline_ticket_ids: "[]", raw_snapshot_json: snapshot("Book", { ticketIds: ["9001", "9002", "9003", "9004"] }), ...extra });
const own = [{ id: "p1", sales_email: "sales@x", project_owner_email: "pm@x", client_id: "client" }];
/** 9001 is the Ticket of p1 itself. 9002 is the Ticket of p7, linked many-to-one. 9003 is known to a create of p8 (linked
 * many-to-one) that is still being confirmed. 9004 is nobody's. */
const others = { linked: { p1: ["9001"] }, owned: [{ external_object_id: "9002", project_id: "p7" }], creates: [{ remote_object_id: "9003", conflict_snapshot_json: null, project_id: "p8" }] };

test("N02: a one-to-one HubSpot Project counts the Tickets of projects linked many-to-one and does not name them", async () => {
  const db = reader([oneToOne()], [], own, [], [], others);
  const [link] = (await summary(db, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([link.ticketCount, link.ticketIds, link.ticketsElsewhere], [4, ["9001", "9004"], 2]);
  assert.deepEqual([link.pendingTicketIds, link.pendingElsewhere], [["9004"], 2], "what is waiting is still counted, so the PM is told why the project waits");
  const sent = JSON.stringify(link);
  for (const secret of ["9002", "9003", "p7", "p8"]) assert.ok(!sent.includes(secret), secret);
  // One read for the whole list, however many rows.
  const two = reader([oneToOne(), oneToOne({ id: "two", external_project_id: "5002", project_id: "p2", raw_snapshot_json: snapshot("Film", { ticketIds: ["9002", "9010"] }) })], [],
    [...own, { id: "p2", sales_email: "sales@x", project_owner_email: "pm@x", client_id: "client" }], [], [], others);
  const links = (await summary(two, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual(links.map(row => [row.id, row.ticketIds, row.ticketsElsewhere, row.pendingTicketIds, row.pendingElsewhere]),
    [["one", ["9001", "9004"], 2, ["9004"], 2], ["two", ["9010"], 1, ["9010"], 1]]);
  assert.deepEqual([two.asked.filter(statement => statement === psql.P112).length, two.asked.filter(statement => statement === psql.P113).length], [1, 1]);
  // Sales of the project is told the same, and no more.
  const [signedOff] = (await summary(reader([oneToOne()], [], own, [], [], others), actor("sales@x", "client"))).projectLinks!;
  assert.deepEqual([signedOff.ticketIds, signedOff.ticketsElsewhere, signedOff.pendingTicketIds, signedOff.pendingElsewhere], [["9001", "9004"], 2, ["9004"], 2]);
});

test("N02: where no Ticket is another project's the row is exactly as before, with neither count", async () => {
  const db = reader([oneToOne()], [], own, [], [], { linked: { p1: ["9001"] } });
  const [link] = (await summary(db, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([link.ticketIds, link.pendingTicketIds], [["9001", "9002", "9003", "9004"], ["9002", "9003", "9004"]]);
  for (const field of ["ticketsElsewhere", "pendingElsewhere"]) assert.equal(field in link, false, field);
  // A row without Tickets asks nothing about them.
  const none = reader([oneToOne({ raw_snapshot_json: snapshot("Book", { ticketIds: [] }) })], [], own);
  await summary(none, actor("pm@x", "project"));
  assert.ok(!none.asked.includes(psql.P112) && !none.asked.includes(psql.P113));
});

test("N02: a HubSpot Project that waits for a request, and one nobody is linked to with linking off, hide the same Tickets", async () => {
  const request = oneToOne({ id: "req", project_id: null, request_id: "r1" });
  const db = reader([request], [], [], [], [], { ...others, requests: [{ id: "r1", sales_email: "sales@x", pm_email: "pm@x", client_id: "client" }] });
  const [link] = (await summary(db, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([link.ticketIds, link.ticketsElsewhere, link.pendingTicketIds], [["9001", "9004"], 2, []]);
  assert.equal("pendingElsewhere" in link, false, "a row without a project has nothing waiting");
  // After the switch is turned off again, projects linked meanwhile are still linked: their Tickets stay unnamed.
  const waiting = [oneToOne({ id: "U", project_id: null, client_id: null, client_source: null, confirmed_company_id: null, sync_state: "staging" })];
  const off = { ...(config as Row), sharedBindingEnabled: false };
  const [unlinked] = (await summary(reader([], [], [], waiting, [], others), actor("pm@x", "project"), true, off)).projectLinks!;
  assert.deepEqual([unlinked.id, unlinked.ticketCount, unlinked.ticketIds, unlinked.ticketsElsewhere], ["U", 4, ["9001", "9004"], 2]);
});

test("N02: a Ticket that a create of a project linked many-to-one is being confirmed for is not offered as a Ticket nobody has taken", async () => {
  // Two Tickets were read from HubSpot under this customer and have no project yet. 9003 is the one p8's create made.
  const staged = (id: string, ticketId: string): Row => ({ id, connection_id: "conn", external_object_id: ticketId, client_id: "client", request_id: null, project_id: null, language_project_id: null,
    binding_mode: "hubspot_origin", sync_state: "staging", revision: 1, head_sequence_no: null, intake_flags_json: "[]", external_due_date: null, remote_modified_ms: 1, conflict_snapshot_json: null,
    raw_snapshot_json: JSON.stringify({ properties: { subject: "Subject of " + ticketId } }) });
  const tickets = [staged("t1", "9003"), staged("t2", "9005")];
  const seen = async (extra: Row) => (await summary(reader([], [], [], [], [], { tickets, ...extra }), actor("pm@x", "project"))).links.map(link => [link.ticketId, link.subject]);
  assert.deepEqual(await seen({}), [["9003", "Subject of 9003"], ["9005", "Subject of 9005"]]);
  assert.deepEqual(await seen({ creates: others.creates }), [["9005", "Subject of 9005"]]);
  assert.deepEqual(await seen({ creates: [unknownCreate] }), [], "an unsettled create hides unowned ticket numbers and subjects in links too");
  assert.deepEqual(await seen({ creates: [{...unknownCreate,dispatched_ms:null}] }), [["9003","Subject of 9003"],["9005","Subject of 9005"]]);
  // Known to the create by what was read back of it (the Ticket itself, or one merged into it).
  const readBack = (remote: Row) => ({ creates: [{ remote_object_id: null, conflict_snapshot_json: JSON.stringify({ remote }), project_id: "p8" }] });
  assert.deepEqual(await seen(readBack({ id: "9003" })), [["9005", "Subject of 9005"]]);
  assert.deepEqual(await seen(readBack({ id: "9900", properties: { hs_merged_object_ids: "9005; 9003" } })), []);
  // Without a staged Ticket nothing is asked.
  const quiet = reader([], [], [], [], [], { creates: others.creates });
  await summary(quiet, actor("pm@x", "project"));
  assert.ok(!quiet.asked.includes(psql.P113));
});

// --- Codex review 4 (N02) ---
// A create of a project linked many-to-one was sent and nothing of its Ticket is known yet (no ID came back, nothing was read
// back). A Ticket that nobody in AIGC owns may be that one: on a row that names Tickets it is counted as not settled, not
// named. A Ticket some AIGC project or request owns is told as before (named, or counted as another project's).
const unknownCreate = { remote_object_id: null, dispatched_ms: 5, conflict_snapshot_json: null, project_id: "p8" };
/** 9001 is p1's own Ticket, 9002 that of p7 (linked many-to-one), 9003 that of p6 (one-to-one elsewhere), 9004 nobody's. */
const owners = [{ external_object_id: "9001", project_id: "p1", bound: 0 }, { external_object_id: "9002", project_id: "p7" }, { external_object_id: "9003", project_id: "p6", bound: 0 }];

test("N02: while a create of a project linked many-to-one knows nothing of its Ticket, a Ticket nobody owns is counted as not settled, not named", async () => {
  const db = reader([oneToOne()], [], own, [], [], { linked: { p1: ["9001"] }, owned: owners, creates: [unknownCreate] });
  const [link] = (await summary(db, actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([link.ticketIds, link.ticketsElsewhere, link.ticketsUnsettled], [["9001", "9003"], 1, 1]);
  assert.deepEqual([link.pendingTicketIds, link.pendingElsewhere, link.pendingUnsettled], [["9003"], 1, 1], "it still waits, and the PM is told why");
  assert.ok(!JSON.stringify(link).includes("9004"));
  // A create that is not sent yet, or that has told its Ticket, leaves nothing unknown: 9004 is named again.
  for (const create of [{ ...unknownCreate, dispatched_ms: null }, { ...unknownCreate, remote_object_id: "9100" }, { ...unknownCreate, conflict_snapshot_json: JSON.stringify({ remote: { id: "9100" } }) }]) {
    const [again] = (await summary(reader([oneToOne()], [], own, [], [], { linked: { p1: ["9001"] }, owned: owners, creates: [create] }), actor("pm@x", "project"))).projectLinks!;
    assert.deepEqual([again.ticketIds, again.ticketsUnsettled, again.pendingTicketIds, again.pendingUnsettled], [["9001", "9003", "9004"], undefined, ["9003", "9004"], undefined], JSON.stringify(create));
  }
  // A row waiting for a request, and one nobody is linked to with linking off, are held to the same.
  const request = oneToOne({ id: "req", project_id: null, request_id: "r1" });
  const [byRequest] = (await summary(reader([request], [], [], [], [], { owned: owners, creates: [unknownCreate], requests: [{ id: "r1", sales_email: "sales@x", pm_email: "pm@x", client_id: "client" }] }),
    actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([byRequest.ticketIds, byRequest.ticketsElsewhere, byRequest.ticketsUnsettled], [["9001", "9003"], 1, 1]);
  const waiting = [oneToOne({ id: "U", project_id: null, client_id: null, client_source: null, confirmed_company_id: null, sync_state: "staging" })];
  const off = { ...(config as Row), sharedBindingEnabled: false };
  const [unlinked] = (await summary(reader([], [], [], waiting, [], { owned: owners, creates: [unknownCreate] }), actor("pm@x", "project"), true, off)).projectLinks!;
  assert.deepEqual([unlinked.ticketIds, unlinked.ticketsElsewhere, unlinked.ticketsUnsettled], [["9001", "9003"], 1, 1]);
});

test("N02: a staged Ticket is known by every ID it answers to: one merged into it that a create is being confirmed for holds it back too", async () => {
  const staged = (id: string, ticketId: string): Row => ({ id, connection_id: "conn", external_object_id: ticketId, client_id: "client", request_id: null, project_id: null, language_project_id: null,
    binding_mode: "hubspot_origin", sync_state: "staging", revision: 1, head_sequence_no: null, intake_flags_json: "[]", external_due_date: null, remote_modified_ms: 1, conflict_snapshot_json: null,
    raw_snapshot_json: JSON.stringify({ properties: { subject: "Subject of " + ticketId } }) });
  // t1 is 9010, with 9011 merged into it; t2 is 9012. A create of p8 was answered with 9011.
  const tickets = [staged("t1", "9010"), staged("t2", "9012")];
  const aliased = [{ link_id: "t1", external_object_id: "9010" }, { link_id: "t1", external_object_id: "9011" }, { link_id: "t2", external_object_id: "9012" }];
  const db = reader([], [], [], [], [], { tickets, aliased, creates: [{ remote_object_id: "9011", conflict_snapshot_json: null, project_id: "p8" }] });
  assert.deepEqual((await summary(db, actor("pm@x", "project"))).links.map(link => link.ticketId), ["9012"]);
  assert.equal(db.asked.filter(statement => statement === psql.P115).length, 1, "one read for all of them");
  // Nothing claimed: nothing to look up, and both are offered.
  const quiet = reader([], [], [], [], [], { tickets, aliased });
  assert.deepEqual((await summary(quiet, actor("pm@x", "project"))).links.map(link => link.ticketId), ["9010", "9012"]);
  assert.ok(!quiet.asked.includes(psql.P115));
});

test("N02 (review 5): a Ticket an open create knows by one ID is not named by another of its IDs, on a one-to-one row or an unlinked one", async () => {
  // t41 is a Ticket nobody has taken: 9041, with 9006 merged into it. A create of p8 (linked many-to-one) was answered with 9006.
  const aliased = [{ link_id: "t41", external_object_id: "9041" }, { link_id: "t41", external_object_id: "9006" }];
  const creates = [{ remote_object_id: "9006", conflict_snapshot_json: null, project_id: "p8" }];
  const listing = oneToOne({ raw_snapshot_json: snapshot("Book", { ticketIds: ["9001", "9041", "9006"] }) });
  const [link] = (await summary(reader([listing], [], own, [], [], { linked: { p1: ["9001"] }, creates, aliased }), actor("pm@x", "project"))).projectLinks!;
  assert.deepEqual([link.ticketIds, link.ticketsElsewhere, link.pendingTicketIds, link.pendingElsewhere], [["9001"], 2, [], 2]);
  // With linking off, a Project nobody is linked to that lists it: the same.
  const waiting = [oneToOne({ id: "U", project_id: null, client_id: null, client_source: null, confirmed_company_id: null, sync_state: "staging", raw_snapshot_json: snapshot("Book", { ticketIds: ["9041", "9030"] }) })];
  const off = { ...(config as Row), sharedBindingEnabled: false };
  const [unlinked] = (await summary(reader([], [], [], waiting, [], { creates, aliased }), actor("pm@x", "project"), true, off)).projectLinks!;
  assert.deepEqual([unlinked.ticketIds, unlinked.ticketsElsewhere], [["9030"], 1]);
});

test("N02 (review 6): a Ticket that is a project's own stays that project's, whatever a create still being confirmed says of it", async () => {
  // t41 is p1's own Ticket: 9041, with 9006 merged into it. A create of p8 (linked many-to-one) was answered with 9006.
  // (That its Ticket link is listed for its PM and its Sales alike is checked on real MySQL: tests/hubspot-mysql-isolated.mjs.)
  const aliased = [{ link_id: "t41", external_object_id: "9041" }, { link_id: "t41", external_object_id: "9006" }];
  const owned = [{ external_object_id: "9041", project_id: "p1", bound: 0 }, { external_object_id: "9006", project_id: "p1", bound: 0 }];
  const creates = [{ remote_object_id: "9006", conflict_snapshot_json: null, project_id: "p8" }];
  const listing = oneToOne({ raw_snapshot_json: snapshot("Book", { ticketIds: ["9001", "9041", "9006"] }) });
  const result = await summary(reader([listing], [], own, [], [], { linked: { p1: ["9041", "9006"] }, owned, creates, aliased, linkOwners: { t41: "p1" } }), actor("pm@x", "project"));
  const [link] = result.projectLinks!;
  assert.deepEqual([link.ticketIds, link.ticketsElsewhere, link.pendingTicketIds, link.pendingElsewhere], [["9001", "9041", "9006"], undefined, ["9001"], undefined]);
});
