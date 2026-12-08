import test from "node:test";
import assert from "node:assert/strict";
import { withoutDeletedProjects } from "../lib/confirmed-project-deletion";

const snapshot = {
  projects: [{id:"gone", client_id:"c", workflow_status:"制作中"}, {id:"keep", client_id:"c", workflow_status:"待质检"}],
  clients: [{id:"c", project_count:2}],
  videos: [{project_id:"gone"}, {project_id:"keep"}],
  languages: [{id:"t1", project_id:"gone", status:"待交付"}, {id:"t2", project_id:"keep", status:"制作中"}],
  pendingQuality: [{project_id:"keep"}],
  checkpoints: [{language_project_id:"t1"}, {language_project_id:"t2"}],
  metrics: {activeProjects:2, pendingQuality:1, awaitingCustomerPreview:0, readyToDeliver:1},
};
test("completed project disappears even when the pre-deletion read arrives late", () => {
  const ids = new Set(["gone"]);
  for (const data of [snapshot, structuredClone(snapshot)]) {
    const visible = withoutDeletedProjects(data, ids);
    assert.deepEqual(visible.projects.map(project => project.id), ["keep"]);
    assert.equal(visible.clients[0].project_count, 1);
    assert.equal(visible.metrics.activeProjects, 1);
    assert.equal(visible.metrics.readyToDeliver, 0);
    assert.deepEqual(visible.checkpoints, [{language_project_id:"t2"}]);
    assert.deepEqual(withoutDeletedProjects(visible, ids), visible);
  }
  assert.equal(withoutDeletedProjects(snapshot, new Set()), snapshot);
});
test("late file data stays hidden after core data has already dropped the project", () => {
  const data = {...snapshot, projects: [], fileRecords:[{project_id:"gone"}, {project_id:"keep"}]};
  assert.deepEqual(withoutDeletedProjects(data, new Set(["gone"])).fileRecords, [{project_id:"keep"}]);
});
test("related inbox and intake entries follow the authoritative project deletion", () => {
  const data = {
    ...snapshot, projectRequests:[{id:"r1", project_id:"gone"}],
    projectRequestDocuments:[{request_id:"r1"}],
    notifications:[{target_id:"r1",is_read:0}, {target_id:"t1",is_read:0}, {target_id:"keep",is_read:0}],
    handovers:[{language_project_id:"t1",status:"pending"}],
    metrics:{...snapshot.metrics, unreadNotifications:3, pendingHandovers:1},
  };
  const visible = withoutDeletedProjects(data,new Set(["gone"]));
  assert.deepEqual(visible.projectRequestDocuments, []);
  assert.deepEqual(visible.projectRequests, []);
  assert.equal(visible.metrics.unreadNotifications, 1);
  assert.equal(visible.metrics.pendingHandovers, 0);
});
