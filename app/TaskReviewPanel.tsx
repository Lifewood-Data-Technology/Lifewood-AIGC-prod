"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {FileVideo,useDirectFile} from "./DirectFileMedia";
import {validateSignedTransferUrl} from "../lib/direct-upload-client";
import {useDraftRisk} from "./useLocalDraft";
import ReviewDiscussion from "./ReviewDiscussion";
import { reviewUrl, reviewJson, reviewError, timeLabel, translate, useReviewWrite, versionStatus, type Comment, type Locale, type ReviewData, type ReviewVersion, type Selection } from "./review-client";

type Props = Selection & {locale:Locale;reviewRole:"customer"|"sales"|"pm";initial?:ReviewData;onInvalid?:()=>void;onQuote?:(row:Comment,version:ReviewVersion)=>void};
export const quoteReviewComment = (row:Comment,version:ReviewVersion) =>
  "v"+version.number+" · "+row.displayName+(row.timecodeSeconds==null?"":" · "+timeLabel(row.timecodeSeconds))+"\n"+row.body;

function Thumbnail({source,version}:{source:Selection;version:ReviewVersion}){
  const read=useDirectFile(version.hasThumbnail?reviewUrl(source,"media",{versionId:version.versionId,asset:"thumbnail",intent:"play"}):undefined);
  const [failed,setFailed]=useState("");
  return <span className="review-thumbnail" aria-hidden="true">
    {read.src&&failed!==read.src
      // eslint-disable-next-line @next/next/no-img-element -- Per-version storage signature.
      ? <img src={read.src} loading="lazy" alt="" onError={e=>{if(!read.onError(e))setFailed(read.src!);}}/>
      : <svg viewBox="0 0 32 32" width="24" height="24" fill="none"><rect x="3" y="6" width="26" height="20" rx="4" stroke="currentColor" strokeWidth="1.5"/><path d="M13 11.5 21 16l-8 4.5z" fill="currentColor"/></svg>}</span>;
}
function Notes({version,source,locale,editable,onRefresh,onDirty}:{version:ReviewVersion;source:Selection;locale:Locale;editable:boolean;onRefresh:()=>void;onDirty:(value:boolean)=>void}){
  const t=translate(locale),write=useReviewWrite(locale);
  const [draft,setDraft]=useState<{body:string;expectedRevision:number}|null>(null);
  useDraftRisk(Boolean(draft));
  useEffect(()=>{onDirty(!!draft);return()=>onDirty(false);},[draft,onDirty]);
  const changed=draft!==null&&draft.expectedRevision!==version.revision;
  const payload={body:draft?.body.trim()||"",expectedRevision:draft?.expectedRevision??0};
  const saved=(close:boolean)=>{if(close)setDraft(null);onRefresh();};
  return <section className="review-notes"><div className="review-heading"><h3>{t("版本说明","Version notes")}</h3>
    {editable&&!draft&&<button type="button" onClick={()=>setDraft({body:version.releaseNotes||"",expectedRevision:version.revision||0})}>{t("编辑","Edit")}</button>}</div>
    {draft?<form onFocusCapture={write.rememberFocus} onSubmit={e=>{e.preventDefault();void write.send(reviewUrl(source,"metadata")+"/versions/"+encodeURIComponent(version.versionId)+"/notes","PUT",payload,()=>saved(true),saved);}}>
      <textarea aria-label={t("版本说明","Version notes")} placeholder={t("向客户介绍本次更新…","Describe this update for the customer…")} required rows={3} maxLength={2000} value={draft.body} disabled={write.busy} onChange={e=>setDraft({...draft,body:e.target.value})}/>
      {changed&&<p role="alert">{t("已有新说明。请核对最新内容，再继续编辑。","The notes have changed. Review the latest text before editing again.")}</p>}
      {write.message&&<p role="alert">{write.message}</p>}
      {changed&&<blockquote>{version.releaseNotes}</blockquote>}
      {changed&&<button type="button" disabled={write.busy} onClick={()=>setDraft({...draft,expectedRevision:version.revision})}>{t("已核对，继续编辑草稿","Reviewed current notes, continue editing")}</button>}
      <div className="review-tools"><button type="button" disabled={write.busy} onClick={()=>setDraft(null)}>{t("取消","Cancel")}</button>
        <button className="review-primary" disabled={write.busy||changed||!draft.body.trim()}>{t("确认发布","Publish notes")}</button>
        {write.message&&<button type="button" onClick={onRefresh}>{t("刷新核对","Refresh")}</button>}
        {write.pending&&<button type="button" onClick={()=>void write.check(source,payload)}>{t("核对回执","Check receipt")}</button>}</div>
    </form>:<p>{version.releaseNotes||t("本版暂未填写更新说明","No update notes yet for this version.")}</p>}
  </section>;
}

export default function TaskReviewPanel({taskId,token,locale,initial,reviewRole,onQuote,onInvalid}:Props){
  const t=translate(locale);
  const [data,setData]=useState<ReviewData|null>(initial||null),[error,setError]=useState("");
  const [selectedId,setSelectedId]=useState(""),[retry,setRetry]=useState(0),[failedVideo,setFailedVideo]=useState("");
  const [downloadError,setDownloadError]=useState("");
  const [notesDirty,setNotesDirty]=useState(false);
  const video=useRef<HTMLVideoElement|null>(null),pendingSeek=useRef<{id:string;seconds:number}|null>(null);
  const request=useRef<AbortController|null>(null),download=useRef<AbortController|null>(null);
  const refresh=useCallback(async()=>{
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    try{
      const result=await reviewJson<ReviewData&{locked?:boolean}>(reviewUrl({taskId,token},"metadata"),{signal:controller.signal});
      if(controller.signal.aborted)return;
      if(result.locked||!Array.isArray(result.versions)){setData(null);onInvalid?.();return;}
      setData(result);setError("");
    }catch(e){if(!controller.signal.aborted){setError(reviewError(e,locale));
      if(e instanceof Error&&"status" in e&&[401,403,404,410].includes(Number(e.status)))setData(null);
      if(token&&e instanceof Error&&"status" in e&&[401,403,404,410].includes(Number(e.status)))onInvalid?.();}}
  },[taskId,token,locale,onInvalid]);
  useEffect(()=>{
    let mounted=true;
    if(!initial)queueMicrotask(()=>{if(mounted)void refresh();});
    const visible=()=>{if(document.visibilityState==="visible")void refresh();};
    document.addEventListener("visibilitychange",visible);window.addEventListener("focus",refresh);
    return()=>{mounted=false;request.current?.abort();download.current?.abort();document.removeEventListener("visibilitychange",visible);window.removeEventListener("focus",refresh);};
  },[refresh,initial]);
  useEffect(()=>{
    if(!data?.expiresAt)return;
    // Long-lived links may exceed the maximum browser timer delay.
    const cutoff=Date.parse(data.expiresAt);
    if(!Number.isFinite(cutoff))return;
    const id=window.setTimeout(refresh,Math.max(0,Math.min(2147483647,cutoff-Date.now()+100)));
    return()=>window.clearTimeout(id);
  },[data,refresh]);
  const selected=data?.versions.find(v=>v.versionId===selectedId)||data?.versions[0];
  const effectiveId=selected?.versionId;
  useEffect(()=>()=>{download.current?.abort();},[effectiveId]);
  function select(id:string){
    if(id!==effectiveId&&notesDirty&&!window.confirm(t("放弃当前版本的说明草稿？","Discard the release note draft for this version?")))return false;
    pendingSeek.current=null;download.current?.abort();setDownloadError("");if(id!==effectiveId)setFailedVideo("");setSelectedId(id);return true;
  }
  function seek(node:HTMLVideoElement,id:string){
    const target=pendingSeek.current;
    if(!target||id!==target.id||!node.readyState)return;
    node.currentTime=Math.min(target.seconds,Number.isFinite(node.duration)?node.duration:target.seconds);pendingSeek.current=null;
    void node.play().catch(()=>{});
  }
  function jump(id:string,seconds:number){
    if(!select(id))return;
    pendingSeek.current={id,seconds};
    if(id===effectiveId&&video.current)seek(video.current,id);
  }
  async function downloadVersion(id:string) {
    download.current?.abort();const controller=new AbortController();download.current=controller;setDownloadError("");
    try{
      const file=await reviewJson<{url:string}>(reviewUrl({taskId,token},"media",{versionId:id,asset:"video",intent:"download",access:"1"}),{signal:controller.signal});
      if(controller.signal.aborted)return;
      const anchor=document.createElement("a");anchor.href=validateSignedTransferUrl(file.url);anchor.rel="noreferrer";anchor.referrerPolicy="no-referrer";anchor.click();
    }catch(e){if(!controller.signal.aborted)setDownloadError(reviewError(e,locale));}
  }
  if(!data)return <section className="task-review"><p role="status">{error||t("正在读取审片信息…","Loading review…")} {error&&<button type="button" onClick={()=>void refresh()}>{t("重试","Retry")}</button>}</p></section>;
  const source={taskId,token};
  const videoError=failedVideo===effectiveId;
  const date=(value:string)=>new Date(value).toLocaleDateString(locale==="zh"?"zh-CN":"en-GB");
  const playbackFailure=<div role="alert" className="review-video-error">
    <span>{t("视频暂时无法播放。","This video could not be played.")}</span>
    <button type="button" onClick={()=>{setRetry(n=>n+1);setFailedVideo("");}}>{t("重试","Retry")}</button>
  </div>;
  return <div className="task-review">
    {error&&<p role="alert">{error} <button type="button" onClick={()=>void refresh()}>{t("重试","Retry")}</button></p>}
    {!selected?<p>{t("暂无可审阅的成片。","No versions are available for review yet.")}</p>:<>
    <div className="review-layout">
      <div className="review-player"><div className="review-screen"><FileVideo key={selected.versionId+":"+retry} ref={video} controls playsInline preload="metadata" controlsList={selected.canDownload?undefined:"nodownload"}
        src={reviewUrl(source,"media",{versionId:selected.versionId,asset:"video",intent:"play"})} aria-label={selected.title}
        unavailableFallback={videoError?false:playbackFailure} onError={()=>setFailedVideo(selected.versionId)} onLoadedMetadata={e=>{setFailedVideo("");seek(e.currentTarget,selected.versionId);}} />
        {videoError&&playbackFailure}</div>
        <div className="review-title"><h2>{data.projectName}</h2></div>
        <div className="review-caption"><div><strong>v{selected.number} · {selected.title}</strong>
          <span>{data.language}</span><span>{versionStatus(selected,locale,data.taskStatus)}</span>
          {data.expiresAt&&<span>{t("有效期至","Expires")} {date(data.expiresAt)}</span>}</div>
          {selected.canDownload?<button type="button" onClick={()=>void downloadVersion(selected.versionId)}>{t("下载此版本","Download this version")}</button>:data.kind==="delivery"&&<small>{t("仅已交付版本可下载","Only delivered versions can be downloaded")}</small>}</div>
        {downloadError&&<p role="alert">{downloadError}</p>}
      </div>
      <Notes key={selected.versionId} version={selected} source={source} locale={locale} editable={reviewRole==="pm"} onRefresh={refresh} onDirty={setNotesDirty}/>
      <aside className="review-versions"><h3>{t("成片版本","Versions")} <small>{data.versions.length}</small></h3><div>
        {data.versions.map(v=><button key={v.versionId} type="button" aria-pressed={selected.versionId===v.versionId} onClick={()=>select(v.versionId)}>
          <Thumbnail source={source} version={v}/><span><b>v{v.number} · {v.title}</b><small>{versionStatus(v,locale,data.taskStatus)}</small>
          {v.publishedAt&&<time dateTime={v.publishedAt}>{date(v.publishedAt)}</time>}</span></button>)}</div></aside>
    <ReviewDiscussion source={source} data={data} selected={selected} locale={locale} onRefresh={refresh} onQuote={onQuote} onSeek={jump}
      readTime={id=>id===selected.versionId&&video.current?.readyState?Math.floor(video.current.currentTime):null}/>
    </div></>}</div>;
}
