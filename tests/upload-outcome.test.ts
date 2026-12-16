// Round 7A, Codex reviews 5–6 (M06): how an upload ended is read once, for the upload panel and the new-project form alike.
// The two differ in one thing only, on purpose: a server failure (5xx) the panel shows as not confirmed, and the form, as
// before this round, as a failure it sends again (tests/pm-prototype-ui.test.mjs).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

type Row = Record<string, unknown>;
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://aigc.example.test/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "sessionStorage", "localStorage"])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? window : (window as unknown as Row)[key] });

describe("the outcome of an upload, by its answer", () => {
  it("is completed only with an ID it names; the upload service's own \"not confirmed\" comes first; a refusal and a server failure are told apart", async () => {
    const outcome = ((await import("../lib/upload-activity.ts")) as unknown as Row).uploadOutcome as ((response: Response, receipt: unknown) => string) | undefined;
    assert.equal(typeof outcome, "function");
    const answer = (status: number) => new Response(null, { status });
    assert.equal(outcome!(answer(200), { ok: true, id: "doc-1" }), "completed");
    assert.equal(outcome!(answer(200), { ok: true, id: "doc-1", code: "UPLOAD_UNCONFIRMED" }), "unconfirmed");
    assert.equal(outcome!(answer(409), { error: "x", code: "UPLOAD_UNCONFIRMED" }), "unconfirmed");
    for (const id of [{}, " ", 7, undefined]) assert.equal(outcome!(answer(200), { ok: true, id }), "unconfirmed", JSON.stringify(id ?? null));
    assert.equal(outcome!(answer(200), null), "unconfirmed");
    assert.equal(outcome!(answer(400), { ok: false, error: "x" }), "refused");
    assert.equal(outcome!(answer(503), { error: "x" }), "server");
  });
});
