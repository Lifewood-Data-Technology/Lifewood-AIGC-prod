// TECH_SPEC §7.1 D-IA-2: Deseret Book intake merges into the PM request-intake queue.
import assert from "node:assert/strict";
import { test } from "node:test";
import { editableDirectRequest, isDeseretIntakeRow, pmIntakeQueue } from "../lib/intake-queue.ts";

const deseret = (id: string, intake: string, extra: Record<string, unknown> = {}) => ({
  id, name: `DB ${id}`, source_system: "deseret_book", deseret_intake: intake, status: "待分配",
  client_id: "c1", client_name: "Deseret", project_owner_email: "owner@example.test",
  updated_at: "2026-12-01T00:00:00Z", deseret_updated_at: "2026-12-05T00:00:00Z", ...extra,
});
const direct = (projectId: string) => ({ id: `req-${projectId}`, status: "accepted", creation_mode: "pm_direct", project_id: projectId });

test("leaves out every pm_direct row and maps Deseret intake state to queue tabs", () => {
  const requests = [
    { id: "hs", status: "submitted", creation_mode: "hubspot_intake", project_id: null },
    { id: "local", status: "accepted", creation_mode: "pm_direct", project_id: "native" },
    direct("d1"), direct("d2"), direct("d3"),
  ];
  const projects = [deseret("d1", "pending"), deseret("d2", "needsSupplement"), deseret("d3", "accepted"), { id: "native", name: "Native" }];
  const languages = [{ project_id: "d1", language_code: "en-US" }, { project_id: "d1", language_code: "en-US" }, { project_id: "d1", language_code: "es-ES" }];
  const queue = pmIntakeQueue(requests, projects, languages);
  assert.deepEqual(queue.map(row => [row.id, row.status]), [
    ["hs", "submitted"],
    ["deseret:d1", "submitted"], ["deseret:d2", "needs_supplement"], ["deseret:d3", "accepted"],
  ], "D-IA-3: a PM-created project's pm_direct row never went through intake");
  const d1 = queue.find(row => row.id === "deseret:d1")!;
  assert.ok(isDeseretIntakeRow(d1));
  assert.equal(d1.project_id, "d1");
  assert.equal(d1.title, "DB d1");
  assert.deepEqual(JSON.parse(String(d1.language_codes)), ["en-US", "es-ES"]);
  assert.equal(d1.updated_at, "2026-12-05T00:00:00Z", "intake changes, not project edits, order the queue");
  assert.equal(queue.filter(row => row.project_id === "d1").length, 1, "one queue row per Deseret project");
});

test("a pending Deseret project is never counted as accepted, and inactive projects leave the actionable count", () => {
  const queue = pmIntakeQueue([direct("d1"), direct("p"), direct("x")], [
    deseret("d1", "pending"),
    deseret("p", "pending", { status: "已暂停" }),
    deseret("x", "needsSupplement", { workflow_status: "已终止" }),
    deseret("done", "accepted", { status: "已归档" }),
  ]);
  const by = (status: string) => queue.filter(row => row.status === status).map(row => row.id);
  assert.deepEqual(by("submitted"), ["deseret:d1"]);
  assert.deepEqual(by("accepted"), ["deseret:done"]);
  assert.deepEqual(by("inactive"), ["deseret:p", "deseret:x"]);
  assert.equal(queue.find(row => row.id === "deseret:p")!.project_status, "已暂停");
});

test("other PMs, who do not receive the pm_direct row, still see a Deseret project once", () => {
  const queue = pmIntakeQueue([], [deseret("d1", "pending")]);
  assert.deepEqual(queue.map(row => [row.id, row.status]), [["deseret:d1", "submitted"]]);
});

test("re-submission after a supplement request returns the same row to pending without duplicates", () => {
  const before = pmIntakeQueue([direct("d1")], [deseret("d1", "needsSupplement")]);
  const after = pmIntakeQueue([direct("d1")], [deseret("d1", "pending")]);
  assert.deepEqual(before.map(row => [row.id, row.status]), [["deseret:d1", "needs_supplement"]]);
  assert.deepEqual(after.map(row => [row.id, row.status]), [["deseret:d1", "submitted"]]);
});

test("D-IA-3: sales and HubSpot requests stay; the editable pm_direct brief is found for its project only", () => {
  const requests = [
    { id: "brief", status: "submitted", creation_mode: "sales_brief", project_id: null },
    { id: "direct-open", status: "accepted", creation_mode: "pm_direct", project_id: "p1", direct_editable: 1 },
    { id: "direct-closed", status: "accepted", creation_mode: "pm_direct", project_id: "p2", direct_editable: 0 },
  ];
  assert.deepEqual(pmIntakeQueue(requests, []).map(row => row.id), ["brief"]);
  assert.equal(editableDirectRequest(requests, "p1")?.id, "direct-open");
  assert.equal(editableDirectRequest(requests, "p2"), undefined, "assigned projects no longer offer the brief");
  assert.equal(editableDirectRequest(requests, "p3"), undefined);
});
