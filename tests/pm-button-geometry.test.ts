// Regression (2026-12-07): excluding .primary-button / .pm-primary from the project-management base
// button rule (so it cannot repaint their colours) also dropped their geometry. .pm-primary rendered as
// a bare label (Save, Next: confirm assignment, Batch assign) and icon + label in .primary-button stacked
// on two lines (Publish to publisher, Accept project). Both classes must keep the shared geometry.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../app/pm-workspace.css", import.meta.url), "utf8");
const rule = (selector: RegExp) => css.split("\n").find(line => selector.test(line)) ?? "";

test("project-management primary buttons keep the shared button geometry and inline layout", () => {
  const geometry = rule(/^\.pm-workspace :where\(\.primary-button, \.pm-primary\)\s*\{/);
  assert.ok(geometry, "a geometry rule covers both primary button classes");
  for (const declaration of ["display:inline-flex", "align-items:center", "gap:.4rem", "border-radius:.625rem", "padding:.55rem .85rem", "min-height:2.6rem", "white-space:nowrap"])
    assert.ok(geometry.includes(declaration), declaration);
  assert.doesNotMatch(geometry, /background|(?<!-)color:/, "colours stay with .primary-button / .pm-primary");
  const base = rule(/^\.pm-workspace :where\(button/);
  const excluded = /:not\(\.primary-button\)|:not\(\.pm-primary\)/.test(base);
  assert.ok(!excluded || geometry, "if the base rule excludes primary buttons, the geometry rule must exist");
});
