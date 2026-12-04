import assert from "node:assert/strict";
import test from "node:test";
import { parseAssignments } from "../lib/assignment-request";
import { reconcileAssignments } from "../lib/assignment-review";

test("legacy and dual-role requests preserve per-role handover files", () => {
  const editor = { role: "editor", assigneeEmail: "e", attachmentIds: ["a"], reason: "r", notes: "n" };
  assert.deepEqual(parseAssignments({ ...editor, attachmentIds: '["a"]' }), [editor]);
  const reviewer = { ...editor, role: "reviewer", attachmentIds: ["b"] };
  assert.deepEqual(parseAssignments({ assignments: JSON.stringify([editor, reviewer]) }), [editor, reviewer]);
  for (const input of [[], [editor, editor], [{...editor, role:"owner"}], [{...editor, attachmentIds: "a"}]]) {
    assert.throws(() => parseAssignments({assignments:JSON.stringify(input)}));
  }
});

test("conflict review distinguishes completed roles, unrelated changes and new owners", () => {
  const original = [{id:"t",editor_email:"",reviewer_email:""}];
  const selections = {editor:"e",reviewer:"q"};
  const review = (editor:string, reviewer:string) => reconcileAssignments(original,[{id:"t",editor_email:editor,reviewer_email:reviewer}],selections);
  assert.deepEqual(review("e","q").completed, ["editor","reviewer"]);
  assert.deepEqual(review("e","").completed, ["editor"]);
  assert.equal(review("","").ownerChanged,false);
  assert.equal(review("another","").ownerChanged,true);
});

test("missing and null owners remain unassigned after a refresh normalizes them to empty strings",()=>{
  assert.equal(reconcileAssignments([{id:"t",reviewer_email:null}],[{id:"t",editor_email:"",reviewer_email:""}],{editor:"e",reviewer:"q"}).ownerChanged,false);
});
