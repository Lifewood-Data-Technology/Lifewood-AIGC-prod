// Round 7A (design §6.5, Codex design review D06): which sign-in a page is in, for the HubSpot steps that go on after
// their form is gone. It is in the page's memory only: new on every page (a reload that restores the sign-in included:
// the server keeps the attempts to link, and the page keeps nothing of its own), on a sign-in with a password from the
// moment it is sent, and on a sign-out. Each "page" below is a fresh instance of lib/tab-session.ts over the same tab
// storage. (Replaces the round-7A tests of a lineage kept in the tab's storage: decision B, 2026-12-16.)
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
let navigation = "navigate";
Object.defineProperty(window.performance, "getEntriesByType", { configurable: true, value: (kind: string) => kind === "navigation" ? [{ type: navigation }] : [] });

type Tab = typeof import("../lib/tab-session.ts") & { tabLineage: () => string; keepRestoredTabLineage?: () => void };
let pages = 0;
/** One page load of the tab: a fresh instance of the module, with the tab's storage as it is. */
async function page(kind: "navigate" | "reload") {
  navigation = kind;
  const tab = await import(`../lib/tab-session.ts?page=${++pages}`) as Tab;
  tab.prepareTabSession();
  return tab;
}
const lineage = (tab: Tab) => tab.tabLineage();
/** Every value the tab's storage holds. */
const stored = () => Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.getItem(sessionStorage.key(index) ?? "") ?? "");

describe("the sign-in a page is in", () => {
  it("is new on every page, a reload that restores the sign-in included, and is never stored", async () => {
    sessionStorage.clear();
    const first = await page("navigate");
    first.confirmTabSession();
    const signedIn = lineage(first);
    assert.match(signedIn, /^[a-f0-9]{32}$/);
    // Reloaded, and the server restored the sign-in: the page is another one, and nothing of the one before is taken.
    const reloaded = await page("reload");
    assert.equal(reloaded.mayRestoreTabSession(), true);
    assert.equal(reloaded.keepRestoredTabLineage, undefined, "nothing is taken over from the tab any more");
    reloaded.confirmTabSession();
    assert.match(lineage(reloaded), /^[a-f0-9]{32}$/);
    assert.notEqual(lineage(reloaded), signedIn);
    // Reloaded again: again another page.
    const again = await page("reload");
    again.confirmTabSession();
    assert.notEqual(lineage(again), lineage(reloaded));
    for (const value of stored()) for (const seen of [signedIn, lineage(reloaded), lineage(again)]) assert.ok(!value.includes(seen), "the page's sign-in is not in the tab's storage");
    assert.equal(sessionStorage.getItem("lifewood-tab-lineage-v1"), null);
  });

  it("is new after a failed restore and a password sign-in, after a sign-out, and on a new page or a duplicated tab", async () => {
    sessionStorage.clear();
    const first = await page("navigate");
    first.confirmTabSession();
    const signedIn = lineage(first);
    // The restore failed (the sign-in had ended) and someone signed in with a password.
    const failed = await page("reload");
    failed.stopTabRestore();
    failed.beginTabSignIn();
    failed.confirmTabSession();
    const next = lineage(failed);
    assert.match(next, /^[a-f0-9]{32}$/);
    assert.notEqual(next, signedIn);
    // Signed out.
    failed.resetTabSession();
    assert.notEqual(lineage(failed), next);
    assert.match(lineage(failed), /^[a-f0-9]{32}$/);
    // A new page, or a duplicated tab (its storage is a copy): another sign-in, whatever the storage holds.
    const before = lineage(failed);
    const fresh = await page("navigate");
    fresh.confirmTabSession();
    assert.notEqual(lineage(fresh), before);
  });

  // Codex review 6 (F02-A): a sign-in with a password is a new sign-in from the moment it is sent.
  it("is new for a password sign-in as soon as it is sent, and again for each attempt", async () => {
    sessionStorage.clear();
    const first = await page("navigate");
    first.confirmTabSession();
    const before = lineage(first);
    first.beginTabSignIn();
    const sent = lineage(first);
    assert.match(sent, /^[a-f0-9]{32}$/);
    assert.notEqual(sent, before, "what went on for the sign-in before stops as soon as another is sent");
    // The answer was lost and the PM tries again: another attempt, which may be another account.
    first.beginTabSignIn();
    const retried = lineage(first);
    assert.notEqual(retried, sent);
    first.confirmTabSession();
    assert.equal(lineage(first), retried, "confirming the sign-in keeps the sign-in it is");
  });

  it("is new for a password sign-in on a page back from the browser's cache", async () => {
    sessionStorage.clear();
    const cached = await page("navigate");
    cached.confirmTabSession();
    const old = lineage(cached);
    cached.stopTabRestore();
    cached.beginTabSignIn();
    cached.confirmTabSession();
    assert.notEqual(lineage(cached), old);
  });
});
