// Feedback #25: one definition of a person's workload, used by the assignment lists and every workload view.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { personWorkload, teamDirectory, workloadGroupLabel, workloadNearestDue, workloadText } from "../lib/team-directory";

const editor = { email: "ed@example.test", name: "Ed", access_group: "production", status: "active" };
const reviewer = { email: "qa@example.test", name: "Qa", access_group: "quality", status: "active" };
const statuses = ["待分配", "待补充资料", "待制作", "制作中", "待质检", "质检驳回", "待客户预览", "客户要求修改", "待最终确认", "待交付", "已暂停", "已交付", "已归档", "已终止"];
const tasks = statuses.map((status, index) => ({ id: `t${index}`, status, editor_email: editor.email, reviewer_email: reviewer.email, due_date: `2027-01-${String(30 - index).padStart(2, "0")}` }));
const states = (rows: Record<string, unknown>[]) => rows.map(row => row.status);
const grouped = (load: ReturnType<typeof personWorkload>) => Object.fromEntries(load.groups.map(group => [group.key, states(group.rows)]));

test("an editor: editing and rework to act on now; every not-delivered task is open, paused included", () => {
  const load = personWorkload(tasks, editor);
  assert.deepEqual(states(load.actionable), ["待制作", "制作中", "质检驳回", "客户要求修改"]);
  assert.equal(load.open.length, 11);
  assert.equal(workloadText(load, "zh"), "剪辑待办 4 · 未结项 11");
  assert.equal(workloadText(load, "en"), "To edit 4 · Open 11");
  assert.deepEqual(grouped(load), { action: ["待制作", "制作中", "质检驳回", "客户要求修改"], quality: ["待质检"], customer: ["待客户预览"], confirmation: ["待最终确认", "待交付"], setup: ["待分配", "待补充资料"], paused: ["已暂停"] });
});

test("a reviewer: their QA queue to act on now; the same open total, grouped from their side", () => {
  const load = personWorkload(tasks, reviewer);
  assert.deepEqual(states(load.actionable), ["待质检"]);
  assert.equal(workloadText(load, "zh"), "待质检 1 · 未结项 11");
  assert.equal(workloadText(load, "en"), "To review 1 · Open 11");
  assert.deepEqual(grouped(load).editing, ["待制作", "制作中", "质检驳回", "客户要求修改"]);
  assert.equal(load.groups[0].key, "action");
  assert.equal(load.groups.reduce((sum, group) => sum + group.rows.length, 0), load.open.length, "every open task sits in exactly one group");
  assert.equal(workloadGroupLabel("action", "zh"), "待本人处理");
});

test("a Deseret revision still waiting for the PM to assign it is not the editor's work yet", () => {
  const waiting = { status: "客户要求修改", source_system: "deseret_book", deseret_stage: "revision", editor_email: editor.email };
  const reworking = { status: "客户要求修改", source_system: "deseret_book", deseret_stage: "final_production", editor_email: editor.email };
  const load = personWorkload([waiting, reworking], editor);
  assert.deepEqual(load.actionable, [reworking]);
  assert.deepEqual(grouped(load).setup, ["客户要求修改"]);
  assert.equal(workloadText(load, "zh"), "剪辑待办 1 · 未结项 2");
});

test("only the person's own role counts, and an assignment list can ask for a role", () => {
  const other = { email: "other@example.test", access_group: "production" };
  const mixed = [{ status: "制作中", editor_email: other.email, reviewer_email: editor.email }, { status: "待质检", editor_email: other.email, reviewer_email: editor.email }];
  assert.equal(workloadText(personWorkload(mixed, editor), "zh"), "剪辑待办 0 · 未结项 0");
  assert.equal(workloadText(personWorkload(mixed, editor, "reviewer"), "zh"), "待质检 1 · 未结项 2");
  assert.equal(workloadText(personWorkload([], { email: "x", access_group: "client" }), "zh"), "剪辑待办 0 · 未结项 0");
});

test("the nearest due date is the earliest among the work to act on now", () => {
  assert.equal(workloadNearestDue(personWorkload(tasks, editor)), "2027-01-23");
  assert.equal(workloadNearestDue(personWorkload(tasks, reviewer)), "2027-01-26");
  assert.equal(workloadNearestDue(personWorkload([], editor)), "");
});

test("the workload directory sorts by work to act on now, then by open work", () => {
  const second = { email: "ed2@example.test", name: "Ann", access_group: "production", status: "active" };
  const rows = [...tasks, ...["制作中", "制作中", "质检驳回", "客户要求修改", "待制作", "待质检"].map(status => ({ status, editor_email: second.email }))];
  assert.deepEqual(teamDirectory([editor, second, reviewer], "", "", true, rows).map(person => person.email), [second.email, editor.email, reviewer.email]);
  assert.deepEqual(teamDirectory([reviewer, second, editor], "", "", false, rows).map(person => person.name), ["Ann", "Ed", "Qa"]);
});

test("no page keeps its own count of active work", () => {
  for (const file of ["app/ProjectManagementWorkspace.tsx", "app/TeamDirectory.tsx", "app/WorkbenchClient.tsx"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /项在办|editor_active_count|reviewer_active_count|nearest_due_date/, file);
  }
});
