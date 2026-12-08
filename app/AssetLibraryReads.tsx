"use client";
import { useContext, useEffect, useState } from "react";
import { PlatformFilesContext, FileReadNotice, useFileRead } from "./PlatformFileData";
import { assetPageSize } from "../lib/asset-library-page";

type Row = Record<string, unknown>;
export function useAssetListLocation() {
  const [tab,setTab] = useState<"collections" | "public">("collections");
  const [ownerFilter,setOwnerFilter] = useState<"all" | "mine">("all");
  const [collectionSearch,setCollectionSearch] = useState("");
  const [publicSearch,setPublicSearch] = useState("");
  const [publicCategory,setPublicCategory] = useState("all");
  const [cardsOffset,setCardsOffset] = useState(0);
  const [publicOffset,setPublicOffset] = useState(0);
  return {tab,setTab,ownerFilter,setOwnerFilter,collectionSearch,setCollectionSearch,publicSearch,setPublicSearch,
    publicCategory,setPublicCategory,cardsOffset,setCardsOffset,publicOffset,setPublicOffset};
}

/** A modal follows a visible file version. An authoritative page that removes
 * or replaces that version dismisses it even if its previous row is retained elsewhere. */
export function useAssetPreview(rows: Row[], authoritative: boolean) {
  const [selection,setSelection] = useState<{id: unknown; version: unknown}>();
  const row = selection && rows.find(item => item.id === selection.id && item.current_version_id === selection.version);
  if (selection && authoritative && !row) setSelection(undefined);
  return {previewAsset:row, setPreviewAsset:(item: Row | null) => setSelection(item ? {id:item.id,version:item.current_version_id} : undefined)};
}

export function useAssetPage<T>(url: string, enabled: boolean) {
  const cache = useContext(PlatformFilesContext);
  const resource = enabled ? cache?.resource<T>(url) : undefined;
  const state = useFileRead(resource);
  return {resource, data: state.status === "ready" ? state.data : undefined, state};
}

export function useLibrarySearch(value: string) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value),150);
    return () => window.clearTimeout(timer);
  },[value]);
  return settled.trim().toLowerCase();
}

export function AssetReadStatus<T>({read,locale}:{read:ReturnType<typeof useAssetPage<T>>;locale:"zh"|"en"}) {
  if (!read.resource || read.state.status === "ready") return null;
  return <FileReadNotice locale={locale} failed={read.state.status==="error"} retry={()=>{void read.resource?.read().catch(()=>{});}}/>;
}

export function AssetPager({offset,next,change,locale}:{offset:number;next?:number|null;change:(value:number)=>void;locale:"zh"|"en"}) {
  if (!offset && next == null) return null;
  return <nav className="production-pager" aria-label={locale==="zh"?"素材分页":"Asset pages"}>
    <button className="secondary-button" type="button" disabled={!offset} onClick={()=>change(Math.max(0,offset-assetPageSize))}>{locale==="zh"?"上一页":"Previous"}</button>
    <span>{1+Math.floor(offset/assetPageSize)}</span>
    <button className="secondary-button" type="button" disabled={next==null} onClick={()=>{if(next!=null)change(next);}}>{locale==="zh"?"下一页":"Next"}</button>
  </nav>;
}
