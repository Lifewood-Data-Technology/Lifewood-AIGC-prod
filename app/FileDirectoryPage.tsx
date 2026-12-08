"use client";

import { useContext } from "react";
import { FileReadNotice, PlatformFilesContext, useFileRead } from "./PlatformFileData";

type Row = Record<string, unknown>;

export default function FileDirectoryPage({ locale, offset, projects, navigate }: {
  locale: "zh" | "en"; offset: number; projects: Row[];
  navigate: (query: Record<string, string>) => void;
}) {
  const resource = useContext(PlatformFilesContext)!.directory(offset);
  const state = useFileRead(resource);
  const page = state.data;
  const zh = locale === "zh";
  const projectById = new Map(projects.map(project => [project.id, project]));
  const visibleFolders = page?.folders.filter(folder => folder.node_type === "library_root" || projectById.has(folder.project_id)) ?? [];
  const previous = Math.max(offset - 24, 0);
  return <section className="file-directory-page">
    <header><h1>{zh ? "文件中心" : "File centre"}</h1>
      <button type="button" className="secondary-button" onClick={() => navigate({ browse: "1" })}>{zh ? "浏览全部文件" : "Browse all files"}</button>
    </header>
    {state.status !== "ready" || !page
      ? <FileReadNotice locale={locale} failed={state.status === "error"} retry={() => { void resource.read().catch(() => {}); }} />
      : <><div className="production-file-grid">{visibleFolders.map(folder => {
          const library = folder.node_type === "library_root";
          const project = projectById.get(folder.project_id);
          const name = String(project?.name || folder[zh ? "name_zh" : "name_en"] || folder.name);
          return <button key={String(folder.id)} type="button" className="production-file-card" data-folder-id={String(folder.id)}
            onClick={() => navigate(library ? { library: "1" } : { project: String(folder.project_id) })}>
            <strong>{name}</strong>{project && <small>{String(project.client_name || project.project_code || "")}</small>}
          </button>;
        })}</div>
        {!visibleFolders.length && <p>{zh ? "暂无可用文件夹。" : "No folders are available."}</p>}
        {(offset > 0 || page.nextOffset !== null) && <nav className="production-pager" aria-label={zh ? "目录分页" : "Directory pages"}>
          <button type="button" disabled={!offset} onClick={() => navigate({ offset: String(previous) })}>{zh ? "上一页" : "Previous"}</button>
          <button type="button" disabled={page.nextOffset === null} onClick={() => navigate({ offset: String(page.nextOffset) })}>{zh ? "下一页" : "Next"}</button>
        </nav>}</>}
  </section>;
}
