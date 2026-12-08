import assert from "node:assert/strict";
import test from "node:test";
import { PlatformFilesCache, type FileDetails, type DirectoryPage } from "../lib/platform-files-cache";
import { coreSyncReader } from "../lib/platform-sync";

function controlled<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const details = (id: string): FileDetails => ({ folders: [{ id }], fileRecords: [], fileVersions: [] });
const directory: DirectoryPage = { folders: [{ id: "project-root" }], nextOffset: null };

test("the PM list and unopened domains perform no file reads; directory consumers share their page and hot return", async () => {
  let pages = 0, files = 0;
  const cache = new PlatformFilesCache(async () => { files++; return details("full"); }, async () => { pages++; return directory; });
  cache.observe("pm");
  assert.equal(cache.needsFilesToken, false);
  cache.observe("pm", "v1");
  cache.observe("pm", "v2");
  assert.deepEqual([pages, files], [0, 0]);
  const page = cache.directory(0);
  const leave = page.retain(), close = page.retain();
  assert.deepEqual(await page.read(), directory);
  leave(); close();
  assert.equal(cache.needsFilesToken, true);
  cache.observe("pm");
  assert.deepEqual(await cache.directory(0).read(), directory);
  assert.deepEqual([pages, files], [1, 0]);
  cache.observe("pm", "v3");
  assert.equal(pages, 1);
  await page.read();
  assert.deepEqual([pages, files], [2, 0]);
});

test("scoped reads discard late results after access changes, and a failed download can be retried", async () => {
  const old = controlled<FileDetails>(), restricted = controlled<FileDetails>();
  const reads = [old.promise, restricted.promise, Promise.resolve(details("new"))];
  let count = 0;
  const cache = new PlatformFilesCache(() => reads[count++], async () => directory);
  cache.observe("editor-A", "1");
  const leave = cache.details.retain();
  const before = cache.details.read();
  cache.observe("editor-B", "2");
  const after = cache.details.read();
  old.resolve(details("private"));
  await assert.rejects(before);
  assert.equal(cache.details.snapshot().data, undefined);
  restricted.reject(Error("offline"));
  await assert.rejects(after, /offline/);
  assert.equal(cache.details.snapshot().status, "error");
  assert.deepEqual(await cache.details.read(), details("new"));
  assert.equal(count, 3);
  leave();
});

test("only a successful read of the latest observed core token is acknowledged", async () => {
  const first = controlled<void>(), next = controlled<void>();
  let reads = 0;
  const confirmed = { current: "v1" };
  const read = coreSyncReader(confirmed, () => [first, next][reads++].promise, () => true);
  const pending = read("v2");
  assert.equal(read("v2"), pending);
  assert.equal(read("v3"), pending);
  first.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(confirmed.current, "v1");
  assert.equal(reads, 2);
  next.resolve();
  await pending;
  assert.equal(confirmed.current, "v3");
  await read("v3");
  assert.equal(reads, 2);
});

test("file-only changes leave core untouched and an upload changing both refreshes both consumers", async () => {
  let files = 0, core = 0;
  const cache = new PlatformFilesCache(async () => details(String(++files)), async () => directory);
  const read = coreSyncReader({ current: "" }, async () => { core++; }, () => true);
  const sync = async (c: string, f: string) => { cache.observe("pm", f); await read(c); };
  await sync("c1", "f1");
  const close = cache.details.retain();
  await cache.details.read();
  await sync("c1", "f2");
  await cache.details.read();
  assert.deepEqual([core, files], [1, 2]);
  await sync("c2", "f3");
  await cache.details.read();
  assert.deepEqual([core, files], [2, 3]);
  close();
});

test("a parallel first poll reuses a matching successful bootstrap read", async () => {
  const initial = controlled<string>();
  let reads = 0;
  const confirmed = { current: "" };
  const poll = coreSyncReader(confirmed, async () => { reads++; }, () => true, initial.promise);
  const first = poll("v1");
  assert.equal(confirmed.current, "");
  initial.resolve("v1");
  await first;
  assert.equal(confirmed.current, "v1");
  assert.equal(reads, 0);
});

test("initial changes coalesce to one authoritative reread, and a failed bootstrap is never confirmed", async () => {
  for (const bootstrapToken of ["old", undefined]) {
    const initial = controlled<string | undefined>();
    const confirmed = { current: "" };
    let reads = 0;
    const poll = coreSyncReader(confirmed, async () => { reads++; }, () => true, initial.promise);
    const first = poll("v2");
    assert.equal(first, poll("v3"));
    initial.resolve(bootstrapToken);
    await first;
    assert.equal(confirmed.current, "v3");
    assert.equal(reads, 1);
  }
});

test("a stale directory page cannot restore a removed project or hide the library root", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { uiModule } = await import("./ui-module.mjs");
  const { default: Page } = await import(await uiModule(new URL("../app/FileDirectoryPage.tsx", import.meta.url)));
  const { PlatformFilesContext } = await import(await uiModule(new URL("../app/PlatformFileData.tsx", import.meta.url)));
  let pages = 0;
  const cache = new PlatformFilesCache(async () => details("full"), async () => {
    pages++;
    return { folders: [
      { id: "deleted", project_id: "p1", node_type: "project", name: "Stale project name" },
      { id: "live", project_id: "p2", node_type: "project" },
      { id: "library", node_type: "library_root", name: "Asset Library" },
    ], nextOffset: null };
  });
  cache.prime("pm", "v1");
  await cache.directory(0).read();
  cache.observe("pm", "v1");
  const markup = renderToStaticMarkup(createElement(PlatformFilesContext.Provider, { value: cache },
    createElement(Page, { locale: "en", offset: 0, projects: [{ id: "p2", name: "Visible project" }], navigate: () => {} })));
  assert.doesNotMatch(markup, /Stale project name|data-folder-id="deleted"/);
  assert.match(markup, /data-folder-id="library"/);
  assert.match(markup, /Visible project/);
  assert.equal(pages, 1);
});
