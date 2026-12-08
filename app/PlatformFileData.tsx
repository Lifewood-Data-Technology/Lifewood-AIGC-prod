"use client";

import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import type { PlatformFilesCache, ScopedRead } from "../lib/platform-files-cache";

export const PlatformFilesContext = createContext<PlatformFilesCache | null>(null);
const noop = () => () => {};
const ready = () => standalone;
const standalone = { status: "ready" as const };

export function useFileRead<T>(resource: ScopedRead<T> | undefined, needed = true) {
  const state = useSyncExternalStore<ReturnType<ScopedRead<T>["snapshot"]>>(resource?.subscribe ?? noop, resource?.snapshot ?? ready, resource?.snapshot ?? ready);
  useEffect(() => needed ? resource?.retain() : undefined, [resource, needed]);
  return state;
}

export function FileReadNotice({ locale, failed, retry }: {
  locale: "zh" | "en"; failed: boolean; retry: () => void;
}) {
  return <div className="workspace-file-status" role={failed ? "alert" : "status"}>
    {failed ? <>{locale === "zh" ? "文件资料加载失败。" : "File data could not be loaded."}
      <button type="button" className="secondary-button" onClick={retry}>{locale === "zh" ? "重试" : "Retry"}</button></>
      : locale === "zh" ? "正在加载文件资料…" : "Loading file data…"}
  </div>;
}

export function FileDataBoundary({ locale, children, needed = true }: { locale: "zh" | "en"; children: ReactNode; needed?: boolean }) {
  const resource = useContext(PlatformFilesContext)?.details;
  const state = useFileRead(resource, needed);
  if (!resource || !needed) return <>{children}</>;
  const waiting = state.status !== "ready";
  return <>
    {waiting && <FileReadNotice locale={locale} failed={state.status === "error"} retry={() => { void resource.read().catch(() => {}); }} />}
    {state.data && <div hidden={waiting} inert={waiting}>{children}</div>}
  </>;
}
