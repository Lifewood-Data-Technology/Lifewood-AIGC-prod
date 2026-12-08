import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileReadError, folderPageUrl, PlatformFilesCache, type FolderPage } from "../lib/platform-files-cache";
import { FolderThumbnails } from "../lib/folder-thumbnails";
import { uiModule } from "./ui-module.mjs";

const project = {id:"root", project_id:"p", node_type:"project", name:"Project"};
const video = {id:"vid", project_id:"p", node_type:"video", name:"Film one"};
const file = {id:"clip", project_id:"p", display_name:"Clip.mp4", current_version_id:"v3", size_bytes:42};
const child: FolderPage = {breadcrumbs:[project,video], folders:[], fileRecords:[file], uploadFolders:[], nextOffset:null};
const root: FolderPage = {breadcrumbs:[project], folders:[video], fileRecords:[], uploadFolders:[], nextOffset:null,
  prefetched:[{folderId:"vid",page:child}]};
const rootUrl = folderPageUrl({project:"p"});
const childUrl = folderPageUrl({folder:"vid"});
function setup(read: (url: string) => Promise<unknown>) {
  return new PlatformFilesCache(() => { throw Error("Unexpected full-files read."); }, () => { throw Error("Unexpected root directory read."); },
    async <T,>(url: string) => await read(url) as T);
}

test("drilling, opening the latest file and returning share the bounded project response", async () => {
  const calls: string[] = [];
  const cache = setup(async url => { calls.push(url); assert.equal(url,rootUrl); return root; });
  cache.observe("pm","file-1");
  const page = cache.resource<FolderPage>(rootUrl);
  const first = page.read();
  assert.equal(first,page.read());
  await first;
  assert.deepEqual((await cache.resource<FolderPage>(childUrl).read()).fileRecords,[file]);
  assert.equal((await page.read()).folders[0].id,"vid");
  const {default: Explorer, FileVersionHistory} = await import(await uiModule(new URL("../app/ScopedFileExplorer.tsx",import.meta.url)));
  const {PlatformFilesContext} = await import(await uiModule(new URL("../app/PlatformFileData.tsx",import.meta.url)));
  const markup = renderToStaticMarkup(createElement(PlatformFilesContext.Provider,{value:cache},createElement(Explorer,{
    route:{project:"p", node:"vid", file:"clip"}, go:()=>{},locale:"en",search:"", clients:[],projects:[{id:"p",name:"Project"}],
    label:(f: Record<string,unknown>)=>String(f.name),folderIcon:"folder",fileIcon:(_row: unknown,paused: boolean)=>paused ? "paused thumbnail" : "loading thumbnail",
    renderDrawer:(f: Record<string,unknown>)=>createElement("a",{href:"/api/files?id="+f.current_version_id},"Preview"),
    formatSize:String,formatDate:String,refresh:()=>{},toast:()=>{},canUpload:false,upload:async()=>false
  }),createElement(FileVersionHistory,{id:"clip",locale:"en",renderVersion:()=>null})));
  assert.match(markup,/windows-file-item/);
  assert.match(markup,/Clip\.mp4/);
  assert.match(markup,/\/api\/files\?id=v3/);
  assert.match(markup,/paused thumbnail/);
  assert.match(markup,/Version history/);
  assert.deepEqual(calls,[rootUrl]);
});

test("a late response cannot seed children after scope revocation and a mutation expires cached children and history", async () => {
  let complete!: (data: unknown) => void;
  const calls: string[] = [];
  const versions = "/api/platform/files?view=versions&file=clip&offset=0";
  const cache = setup(url => {
    calls.push(url);
    if (calls.length === 1) return new Promise(resolve => {complete=resolve;});
    return Promise.resolve(url === versions ? {fileVersions:[],nextOffset:null} : url === rootUrl ? root : child);
  });
  cache.observe("pm","1");
  const pending = cache.resource(rootUrl).read();
  cache.observe("restricted","2");
  complete(root);
  await assert.rejects(pending);
  assert.equal(cache.resource(childUrl).snapshot().data,undefined);
  await cache.resource(rootUrl).read();
  await cache.resource(childUrl).read();
  await cache.resource(versions).read();
  cache.invalidate();
  await cache.resource(childUrl).read();
  await cache.resource(versions).read();
  assert.deepEqual(calls,[rootUrl,rootUrl,versions,childUrl,versions]);
  cache.close();
  assert.equal(cache.resource(childUrl).snapshot().data,undefined);
  await assert.rejects(cache.resource(versions).read(),/closed/);
});

test("first-folder, search, pagination and legacy links use independent cache keys", () => {
  assert.equal(folderPageUrl({folder:"f",offset:"0"}),folderPageUrl({folder:"f"}));
  assert.notEqual(folderPageUrl({folder:"f", q:"x", offset:"24"}),folderPageUrl({folder:"f", q:"x"}));
  assert.notEqual(folderPageUrl({client:"c",q:"brief"}),folderPageUrl({q:"brief"}));
  assert.notEqual(folderPageUrl({q:"clip",filter:"summer"}),folderPageUrl({q:"clip summer"}));
  assert.equal(new URL(folderPageUrl({project:"p", language:"l", code:"03.render.video"}),"http://localhost").searchParams.get("code"),"03.render.video");
});

test("forbidden and deleted responses clear stale file rows and expose status for recovery", async () => {
  for (const status of [403,404]) {
    let allowed = true;
    const cache = setup(async () => { if (allowed) return child; throw new FileReadError(status); });
    const page = cache.resource(childUrl);
    const unsubscribe = page.subscribe(() => {});
    await page.read();
    allowed = false;
    cache.invalidate();
    await assert.rejects(page.read());
    assert.equal(page.snapshot().httpStatus,status);
    assert.equal(page.snapshot().data,undefined);
    unsubscribe();
  }
});

test("folder posters admit one background read, cancel queued posters and discard expired or revoked authorizations", async () => {
  const cache = new FolderThumbnails();
  const view = new AbortController(), leaving = new AbortController();
  const release = await cache.slots.acquire(view.signal);
  const queued = cache.slots.acquire(leaving.signal);
  assert.equal(cache.slots.running,1);
  assert.equal(cache.slots.waiting,1);
  leaving.abort(); await assert.rejects(queued);
  release();
  assert.equal(cache.slots.running,0);
  const now = Date.now();
  const image = {} as HTMLImageElement;
  cache.remember("hot","https://example.invalid/poster",now+30_000,cache.generation,image);
  assert.equal(cache.get("hot")?.url,"https://example.invalid/poster");
  cache.remember("expired","old",now+100,cache.generation,image);
  cache.remember("proxy","proxy",Infinity,cache.generation,image);
  assert.equal(cache.get("expired"),undefined);
  assert.equal(cache.get("proxy"),undefined);
  const old = cache.generation; cache.clear();
  cache.remember("late","private",now+30_000,old,image);
  assert.equal(cache.get("hot"),undefined);
  assert.equal(cache.get("late"),undefined);
});

test("old searches and asset revisions expire without evicting a subscribed result", async () => {
  let reads = 0;
  const cache = setup(async () => ({revision: ++reads}));
  const observed = cache.resource("/materials?revision=active");
  const unsubscribe = observed.subscribe(() => {});
  const first = await observed.read();
  const oldest = cache.resource("/materials?revision=old");
  await oldest.read();
  for (let i=0; i<100; i++) await cache.resource("/search?q="+i).read();
  assert.equal(cache.resource("/materials?revision=active"),observed);
  assert.equal(await observed.read(),first);
  assert.equal(oldest.snapshot().data,undefined);
  assert.notEqual(cache.resource("/materials?revision=old"),oldest);
  const cached = cache.resource("/search?q=99");
  cache.invalidate();
  assert.notEqual(cache.resource("/search?q=99"),cached);
  assert.equal(cached.snapshot().data,undefined);
  assert.equal(cache.resource("/materials?revision=active"),observed);
  unsubscribe();
});
