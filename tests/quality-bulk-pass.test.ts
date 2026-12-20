// Feedback #24: bulk pass in the quality centre. Each item is the same quality.review submission as a manual pass,
// items are submitted one at a time, and a failure never stops the others.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bulkPassPayload, qualityChecklistKeys, runBulkPass } from "../lib/quality-bulk-pass";

test("a bulk pass item is a manual pass: all eight checks passed, no issues, no comment", () => {
  const payload = bulkPassPayload("pf-1");
  assert.deepEqual(Object.keys(payload).sort(), ["checklist", "comments", "fileId", "issues", "result"]);
  assert.equal(payload.fileId, "pf-1");
  assert.equal(payload.result, "approved");
  assert.equal(payload.comments, "");
  assert.deepEqual(JSON.parse(payload.issues), []);
  const checklist = JSON.parse(payload.checklist) as Record<string, string>;
  assert.deepEqual(Object.keys(checklist), [...qualityChecklistKeys]);
  assert.ok(Object.values(checklist).every(value => value === "pass"));
});

test("the checklist keys are the ones the server normalises for quality.review", () => {
  const source = readFileSync(new URL("../db/backend.ts", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf('if (action === "quality.review") {'));
  const keys = /const normalizedChecklist = Object\.fromEntries\(\s*\[([^\]]+)\]/.exec(handler)?.[1].match(/"([a-z]+)"/g)?.map(key => key.slice(1, -1));
  assert.deepEqual(keys, [...qualityChecklistKeys]);
});

test("items are submitted one at a time; failed items are reported and the rest still pass", async () => {
  const calls: string[] = [];
  let running = 0;
  const result = await runBulkPass(["a", "b", "a", "", "c", "d"], async payload => {
    assert.equal(running, 0, "never two submissions at once");
    running += 1;
    calls.push(payload.fileId);
    await new Promise(resolve => setTimeout(resolve, 1));
    running -= 1;
    if (payload.fileId === "b") return "此任务已不在待质检状态。";
    if (payload.fileId === "c") throw new Error("network");
    return null;
  });
  assert.deepEqual(calls, ["a", "b", "c", "d"], "duplicates and empty ids are skipped, order is kept");
  assert.deepEqual(result.passed, ["a", "d"]);
  assert.deepEqual(result.failed, [{ fileId: "b", message: "此任务已不在待质检状态。" }, { fileId: "c", message: "network" }]);
});

test("an empty selection submits nothing", async () => {
  const result = await runBulkPass([], async () => assert.fail("nothing to submit"));
  assert.deepEqual(result, { passed: [], failed: [] });
});

test("the queue passes the ticked items at once and the checklist offers one pass-all control, with no confirmation step", () => {
  const source = readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /通过所选|确认通过/);
  assert.match(source, /onClick=\{\(\) => void bulkPass\(\)\}/);
  const passAll = source.slice(source.indexOf("className=\"quality-pass-all\""));
  assert.match(passAll.slice(0, 600), /detailedChecklistKeys\.map\(\(key\) => \[key, "pass"\]\)/);
  assert.match(passAll.slice(0, 600), /全部通过/);
});
