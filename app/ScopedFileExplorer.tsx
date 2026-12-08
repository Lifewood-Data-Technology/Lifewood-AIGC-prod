"use client";

import { useContext, useEffect, useState, type ReactNode } from "react";
import { folderPageUrl, type FolderPage, type VersionPage } from "../lib/platform-files-cache";
import { workspaceFetch } from "../lib/tab-session";
import { folderTreeUploadPurpose, type UploadPurpose } from "../lib/upload-policy";
import { PlatformFilesContext, FileReadNotice, useFileRead } from "./PlatformFileData";
import { FolderThumbnailContext } from "./MediaCover";
import SelectControl from "./SelectControl";
import UploadButton from "./UploadButton";

type Row = Record<string, unknown>;
type Query = Record<string, string>;
type Locale = "zh" | "en";
const str = (value: unknown) => String(value ?? "");

function Pager({ offset, next, setOffset, zh }: { offset: number; next: number | null; setOffset: (offset: number) => void; zh: boolean }) {
  if (!offset && next === null) return null;
  return <nav className="production-pager" aria-label={zh ? "分页" : "Pages"}>
    <button type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 24))}>{zh ? "上一页" : "Previous"}</button>
    <button type="button" disabled={next === null} onClick={() => next !== null && setOffset(next)}>{zh ? "下一页" : "Next"}</button>
  </nav>;
}

export function FileVersionHistory({ id, locale, renderVersion }: { id: string; locale: Locale; renderVersion: (row: Row) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const cache = useContext(PlatformFilesContext)!;
  const resource = open ? cache.resource<VersionPage>(`/api/platform/files?view=versions&file=${encodeURIComponent(id)}&offset=${offset}`) : undefined;
  const state = useFileRead(resource);
  return <section><button type="button" className="secondary-button" aria-expanded={open} onClick={() => setOpen(!open)}>
    {locale === "zh" ? "版本历史" : "Version history"}</button>
    {open && (state.status === "ready" && state.data ? <>
      {state.data.fileVersions.map(version => <div key={str(version.id)}><strong>v{str(version.version_number)} · {str(version.original_name)}</strong>{renderVersion(version)}</div>)}
      <Pager offset={offset} next={state.data.nextOffset} setOffset={setOffset} zh={locale === "zh"} />
    </> : state.httpStatus === 403 || state.httpStatus === 404 ? <p role="status">{locale === "zh" ? "文件已不可用。" : "This file is no longer available."}</p>
      : <FileReadNotice locale={locale} failed={state.status === "error"} retry={() => { void resource?.read().catch(() => {}); }} />)}
  </section>;
}

type Navigation = { go: (query: Query) => void; label: (row: Row) => string; locale: Locale; folderIcon: ReactNode };
function destination(folder: Row): Query {
  if (folder.node_type === "project") return { project: str(folder.project_id) };
  if (folder.node_type === "library_root") return { library: "1" };
  return { ...(folder.project_id ? { project: str(folder.project_id) } : { library: "1" }), node: str(folder.id) };
}
function readQuery(route: Query): Query {
  if (route.node) return {folder: route.node};
  if (route.project) return { project: route.project, language: route.language, code: route.folder };
  if (route.library) return { library: "1" };
  return route.client ? { client: route.client } : {};
}
const sameRoute = (a: Query, b: Query) => folderPageUrl(readQuery(a)) === folderPageUrl(readQuery(b));

function TreeBranch({ route, title, nav, current, ancestors }: {
  route: Query; title: string; nav: Navigation; current: Query; ancestors: Row[];
}) {
  const onPath = ancestors.some(row => sameRoute(destination(row), route));
  const [chosen, setChosen] = useState<{path: string; open: boolean}>();
  const path = folderPageUrl(readQuery(current));
  const open = chosen?.path === path ? chosen.open : onPath || sameRoute(current, route);
  const cache = useContext(PlatformFilesContext)!;
  const [offset, setOffset] = useState(0);
  const resource = open ? cache.resource<FolderPage>(folderPageUrl({...readQuery(route), offset: String(offset)})) : undefined;
  const state = useFileRead(resource);
  const page = state.status === "ready" ? state.data : undefined;
  return <li>
    <div className={`tree-node-row${sameRoute(current, route) ? " selected" : ""}`}>
      <button type="button" className="tree-toggle" aria-label={title} aria-expanded={open} onClick={() => setChosen({path, open: !open})}><span className={`tree-chevron${open ? " expanded" : ""}`}>›</span></button>
      <button type="button" className="tree-node-open" onClick={() => nav.go(route)}>{nav.folderIcon}<span>{title}</span></button>
    </div>
    {open && <ul className="folder-tree">{page ? <>
      {page.folders.map(folder => <TreeBranch key={str(folder.id)} route={destination(folder)} title={nav.label(folder)} nav={nav} current={current} ancestors={ancestors} />)}
      {page.fileRecords.map(file => <li className="tree-file-node" key={str(file.id)}><button type="button"
        onClick={() => nav.go({...route, offset: String(offset), file: str(file.id)})}>{str(file.display_name)}</button></li>)}
      <li><Pager offset={offset} next={page.nextOffset} setOffset={setOffset} zh={nav.locale === "zh"} /></li>
    </> : <li><FileReadNotice locale={nav.locale} failed={state.status === "error"} retry={() => { void resource?.read().catch(() => {}); }} /></li>}</ul>}
  </li>;
}

function TreeGroup({ title, current, open, children, nav }: { title: string; current: boolean; open: () => void; children: ReactNode; nav: Navigation }) {
  const [override, setOverride] = useState<{current: boolean; value: boolean}>();
  const expanded = override?.current === current ? override.value : current;
  return <li><div className="tree-node-row">
    <button type="button" className="tree-toggle" aria-expanded={expanded} aria-label={title} onClick={() => setOverride({current, value: !expanded})}><span className={`tree-chevron${expanded ? " expanded" : ""}`}>›</span></button>
    <button type="button" className="tree-node-open" onClick={open}>{nav.folderIcon}<span>{title}</span></button>
  </div>{expanded && <ul className="folder-tree">{children}</ul>}</li>;
}

type Props = {
  route: Query; go: (query: Query) => void; locale: Locale; search: string; clients: Row[]; projects: Row[];
  label: (folder: Row) => string; folderIcon: ReactNode; fileIcon: (file: Row, paused: boolean) => ReactNode;
  renderDrawer: (file: Row, close: () => void) => ReactNode; formatSize: (value: unknown) => string;
  formatDate: (value: unknown) => string; refresh: () => void; toast: (message: string) => void; canUpload: boolean;
  upload: (file: File, target: Row, pageUrl: string) => Promise<boolean>;
};
export default function ScopedFileExplorer({route, go, locale, search, clients, projects, label, folderIcon, fileIcon,
  renderDrawer, formatSize, formatDate, refresh, toast, canUpload, upload}: Props) {
  const cache = useContext(PlatformFilesContext)!;
  const zh = locale === "zh";
  const project = projects.find(row => row.id === route.project);
  const client = clients.find(row => row.id === (route.client || project?.client_id));
  const pc = zh ? "此电脑" : "This PC", customers = zh ? "客户" : "Customers", library = zh ? "素材库" : "Asset Library";
  const baseQuery = readQuery(route);
  const location = folderPageUrl(baseQuery) + (route.browse || "");
  const [draft, setDraft] = useState<{ location: string; value: string }>();
  const input = draft?.location === location ? draft.value : route.q || "";
  const [committed, setCommitted] = useState<{location: string; local: string; global: string}>();
  const localTerm = input.trim(), globalTerm = search.trim() || route.filter || "";
  useEffect(() => {
    const timer = window.setTimeout(() => setCommitted({location, local:localTerm, global:globalTerm}), 180);
    return () => window.clearTimeout(timer);
  }, [location, localTerm, globalTerm]);
  const terms = committed?.location === location ? committed : {local:route.q || "",global:globalTerm};
  const term = terms.local || terms.global;
  const filter = terms.local && terms.global;
  const root = !route.node && !route.project && !route.library;
  const local = root && !term;
  const numericOffset = Number(route.offset);
  const offset = Number.isSafeInteger(numericOffset) && numericOffset > 0 && (route.q || "") === (input.trim() || "") ? numericOffset : 0;
  const [uploadPage, setUploadPage] = useState<{location: string; offset: number}>();
  const uploadOffset = uploadPage?.location === location ? uploadPage.offset : 0;
  const url = folderPageUrl({...baseQuery, q: term, filter, offset: String(offset), uploadOffset: uploadOffset ? String(uploadOffset) : ""});
  const resource = !local && (!route.project || project) ? cache.resource<FolderPage>(url) : undefined;
  const state = useFileRead(resource);
  const result = state.status === "ready" ? state.data : undefined;
  const mismatch = result && route.node && ((route.project && !result.breadcrumbs.some(row => row.project_id === route.project))
    || (route.library && !result.breadcrumbs.some(row => row.node_type === "library_root")));
  const page = mismatch ? undefined : result;
  const crumbs = page?.breadcrumbs ?? [];
  const current = crumbs.at(-1);
  const [selected, setSelected] = useState<{url: string; id: string}>();
  const selectedId = selected?.url === url ? selected.id : route.file;
  const selectedFile = selectedId ? page?.fileRecords.find(row => row.id === selectedId) : undefined;
  const [mode, setMode] = useState<"icons" | "details">("icons");
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const uploadFolders = canUpload && !term ? page?.uploadFolders ?? [] : [];
  const target = uploadFolders.find(row => row.id === choice) ?? uploadFolders[0];
  const send = async (file: File) => {
    if (!target || busy) return;
    setBusy(true);
    try { if (await upload(file, target, url)) refresh(); }
    finally { setBusy(false); setDragging(false); }
  };
  const move = (query: Query) => { setDraft(undefined); setCommitted(undefined); setSelected(undefined); setUploadPage(undefined); go(query); };
  const all: Query = {browse: "1"}, customerHome: Query = {browse: "clients"};
  const nav: Navigation = {go: move, locale, label, folderIcon};
  const trail: {title: string; route: Query}[] = [{title: pc, route: all}];
  if (client || route.browse === "clients" || route.project) trail.push({title: customers, route: customerHome});
  if (client) trail.push({title: str(client.name), route: {client: str(client.id)}});
  for (const row of crumbs) {
    if (row.node_type !== "client") trail.push({title: label(row), route: destination(row)});
  }
  const title = trail.at(-1)!.title;
  const parent = trail.at(-2)?.route || {};
  const folderRows = page?.folders.filter(row => !row.project_id || projects.some(p => p.id === row.project_id)) ?? [];
  const files = page?.fileRecords.filter(row => !row.project_id || projects.some(p => p.id === row.project_id)) ?? [];
  const localRows = !local ? [] : client ? projects.filter(p => p.client_id === client.id).map(p => ({id: str(p.id), title: str(p.name), route: {project: str(p.id)} as Query}))
    : route.browse === "clients" ? clients.map(c => ({id: str(c.id), title: str(c.name), route: {client: str(c.id)} as Query}))
    : [{id: "clients", title: customers, route: customerHome}, {id: "library", title: library, route: {library: "1"} as Query}];
  const folders = [...localRows, ...folderRows.map(row => ({id: str(row.id), title: label(row), route: destination(row)}))];
  const count = files.length + folders.length;
  const manage = async (action: "create" | "rename" | "delete") => {
    if (!current || !target || busy) return;
    const name = action === "delete" ? undefined : window.prompt(zh ? "文件夹名称" : "Folder name", action === "rename" ? label(current) : "");
    if (action === "delete" ? !window.confirm(zh ? "确认将此文件夹移至回收站？" : "Move this folder to the recycle bin?") : !name) return;
    const body = action === "create" ? {parentFolderId: current.id, name} : {folderId: current.id, action, value: name};
    setBusy(true);
    try {
      const response = await workspaceFetch("/api/folders", {method: {create: "POST", rename: "PATCH", delete: "DELETE"}[action], headers: {"content-type":"application/json"}, body: JSON.stringify(body)});
      if (!response.ok) throw Error(str((await response.json()).error));
      if (action === "delete") move(parent);
      refresh();
    } catch (error) { toast(error instanceof Error && error.message || (zh ? "文件夹操作失败。" : "Folder action failed.")); }
    finally { setBusy(false); }
  };
  return <FolderThumbnailContext.Provider value={cache.thumbnails}><section className="file-explorer global-file-explorer windows-explorer">
    <aside><header><span className="computer-icon">▣</span><div><strong>{zh ? "文件资源管理器" : "File Explorer"}</strong><small>{zh ? "仅显示文件夹" : "Folders only"}</small></div></header>
      <button type="button" className="explorer-root" onClick={() => move(all)}>{pc}</button>
      <ul className="global-tree"><TreeGroup title={customers} current={Boolean(client || project || route.browse === "clients")} open={() => move(customerHome)} nav={nav}>
        {clients.map(c => <TreeGroup key={str(c.id)} title={str(c.name)} current={c.id === client?.id} open={() => move({client: str(c.id)})} nav={nav}>
          {projects.filter(p => p.client_id === c.id).map(p => <TreeBranch key={str(p.id)} title={str(p.name)} route={{project: str(p.id)}} nav={nav} current={route} ancestors={crumbs} />)}
        </TreeGroup>)}</TreeGroup>
        <TreeBranch route={{library: "1"}} title={library} current={route} ancestors={crumbs} nav={nav} />
      </ul>
    </aside>
    <div className={`explorer-main${dragging ? " dragging-files" : ""}`}
      onDragOver={event => {if (target) {event.preventDefault(); setDragging(true);}}} onDragLeave={event => {if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);}}
      onDrop={event => {event.preventDefault(); setDragging(false); const file = event.dataTransfer.files[0]; if (file) void send(file);}}>
      <div className="windows-nav-row"><div className="explorer-nav-buttons">
        <button type="button" onClick={() => move(parent)} aria-label={zh ? "上一级" : "Up one level"}>↑</button><button type="button" onClick={refresh} aria-label={zh ? "刷新" : "Refresh"}>↻</button></div>
        <nav className="explorer-address">{trail.map(({title, route}, index) => <span key={index}>{index > 0 && " › "}<button type="button" onClick={() => move(route)}>{title}</button></span>)}</nav>
        <div className="explorer-search"><input type="search" aria-label={zh ? "搜索文件和文件夹" : "Search files and folders"} maxLength={512} value={input} onChange={e => setDraft({location, value: e.target.value})} placeholder={`${zh ? "搜索" : "Search"} ${title}`} /></div>
      </div>
      <div className="explorer-commandbar"><div>{target && <>
        {current?.node_type === "category" ? <label>{zh ? "上传类型" : "Upload category"}<SelectControl locale={locale} value={str(target.id)} onChange={e => setChoice(e.target.value)}>
          {uploadFolders.map(row => <option value={str(row.id)} key={str(row.id)}>{label(row)}</option>)}</SelectControl></label>
          : <button type="button" disabled={busy} onClick={() => void manage("create")}>{zh ? "新建文件夹" : "New folder"}</button>}
        {(uploadOffset > 0 || page?.nextUploadOffset != null) && <span>
          <button type="button" disabled={!uploadOffset} onClick={() => setUploadPage({location, offset: Math.max(0,uploadOffset-64)})}>{zh ? "上一组上传目录" : "Previous upload folders"}</button>
          <button type="button" disabled={page?.nextUploadOffset == null} onClick={() => page?.nextUploadOffset != null && setUploadPage({location, offset:page.nextUploadOffset})}>{zh ? "下一组上传目录" : "More upload folders"}</button>
        </span>}
        <UploadButton locale={locale} disabled={busy} purpose={target.upload_purpose as UploadPurpose || folderTreeUploadPurpose(target, uploadFolders)} upload={send}/>
        {current && !Number(current.is_system) && <><button type="button" disabled={busy} onClick={() => void manage("rename")}>{zh ? "重命名" : "Rename"}</button>
          <button type="button" disabled={busy} className="danger" onClick={() => void manage("delete")}>{zh ? "删除" : "Delete"}</button></>}
      </>}{route.library && <span className="explorer-readonly-note">{zh ? "只读镜像 · 请到“素材库”页面上传" : "Read-only mirror · Upload from Asset library"}</span>}</div>
      <div className="view-switcher">{(["icons","details"] as const).map((v,i) => <button type="button" key={v} className={v === mode ? "selected" : ""} aria-label={i ? (zh ? "列表视图" : "List view") : (zh ? "图标视图" : "Icon view")} aria-pressed={v === mode} onClick={() => setMode(v)}>{i ? "☷" : "▦"}</button>)}</div></div>
      <div className={`explorer-body${selectedFile ? " with-detail" : ""}`}><div className="explorer-content">
        <div className="windows-content-heading"><div><h2>{title}</h2><span>{trail.map(entry => entry.title).join(" / ")}</span></div></div>
        {(route.project && !project) || mismatch || state.httpStatus === 403 || state.httpStatus === 404 ? <div role="status"><p>{zh ? "目录已不可用。" : "This directory is no longer available."}</p><button type="button" onClick={() => move({})}>{zh ? "返回文件中心" : "Back to file centre"}</button></div> : !local && !page ? <FileReadNotice locale={locale} failed={state.status === "error"} retry={() => {void resource?.read().catch(() => {});}} /> : <>
          {mode === "icons" ? <div className="windows-item-grid">
            {folders.map(row => <button type="button" className="windows-folder-item" key={row.id} onClick={() => move(row.route)}>{folderIcon}<strong>{row.title}</strong><small>{zh ? "文件夹" : "File folder"}</small></button>)}
            {files.map(row => <button type="button" className={`windows-file-item${selectedFile?.id === row.id ? " selected" : ""}`} key={str(row.id)} onClick={() => setSelected({url,id:str(row.id)})}>{fileIcon(row,Boolean(selectedFile))}<strong>{str(row.display_name)}</strong><small>{formatSize(row.size_bytes)}</small></button>)}
          </div> : <div className="explorer-table-wrap windows-details"><table className="explorer-table"><thead><tr>
            {(zh ? ["名称","类型","大小","更新时间"] : ["Name","Type","Size","Updated"]).map(col => <th key={col}>{col}</th>)}</tr></thead><tbody>
            {folders.map(row => <tr key={row.id}><td><button type="button" onClick={() => move(row.route)}>{folderIcon}{row.title}</button></td><td>{zh ? "文件夹" : "File folder"}</td><td>—</td><td>—</td></tr>)}
            {files.map(row => <tr key={str(row.id)}><td><button type="button" onClick={() => setSelected({url,id:str(row.id)})}>{str(row.display_name)}</button></td><td>{str(row.mime_type)}</td><td>{formatSize(row.size_bytes)}</td><td>{formatDate(row.updated_at)}</td></tr>)}
          </tbody></table></div>}
          {!count && <div className="empty-explorer">{folderIcon}<p>{zh ? "暂无文件或文件夹。" : "No files or folders."}</p></div>}
          {page && <Pager offset={offset} next={page.nextOffset} zh={zh} setOffset={next => move({...route, q: terms.local, filter: terms.global, offset: String(next)})} />}
        </>}
      </div>{selectedFile && renderDrawer(selectedFile, () => setSelected({url,id:""}))}</div>
      <footer className="explorer-statusbar">{count} {zh ? "项" : "items"}</footer>
    </div>
  </section></FolderThumbnailContext.Provider>;
}
