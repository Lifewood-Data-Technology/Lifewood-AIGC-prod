"use client";

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type SyntheticEvent } from "react";
import { businessTitle, languageLabel } from "../lib/business-locale";
import { hubspotProjectStageIds, hubspotTicketOverflowFlag, mapHubSpotLanguage, sameHubSpotLanguage } from "../lib/hubspot-contract";
import type { HubSpotLedgerProject as Project, HubSpotOwnBindingSummary, HubSpotPlatformSummary, HubSpotProjectBindingSummaries, HubSpotProjectDetail as Detail } from "../lib/hubspot-contract";
import { HubSpotAcknowledge, HubSpotBindDialog, hubspotLanguageLabel, HubSpotProjectStageBadge, hubspotProjectService, HubSpotStageBadge, HubSpotSyncBadge, HubSpotTicketNumber,
  hubspotDate, hubspotErrorText, hubspotIntakeErrorText, hubspotRequest, hubspotSanitizeText, Notice } from "./HubSpotPanels";
import { HubSpotProjectClose } from "./HubSpotProjectClose";
import RowMenu from "./RowMenu";
import { FirstLinkDialog, hubspotLinkChoiceReady, hubspotLinkRefusalText, hubspotSignInMark, ingestError, ingestProject, linkProjectToHubSpot,
  readCandidates, readHubSpotLinkOperation, recheckHubSpotLink, validProjectId, type HubSpotLinkAttempt, type HubSpotLinkChoice } from "./HubSpotProjectLinking";

type Row = Record<string,unknown>;
type Locale = "zh" | "en";
type Props = {
  locale:Locale; summary:HubSpotPlatformSummary; query:string; navigate:(params:Record<string,string>)=>void;
  data:{account:{email:string};projects:Row[];languages:Row[];videos:Row[];clients:Row[]};
  refresh:()=>void; announce:(message:string,kind?:"success"|"error")=>void; status:(value:string)=>ReactNode;
  /** Opens an AIGC project of the workspace (round 10: the project names of the expanded rows). */
  openProject?:(projectId:string)=>void;
};
const api="/api/integrations/hubspot/project-links";
const listPath=(view:View,stage:StageFilter,q:string,page:number,ready:boolean)=>
  api+"?"+new URLSearchParams({view,stage,q,page:String(page),deseret:"1",...(ready?{ready:"1"}:{})});
// Round 10 (design §11.12.1): "all" is the first view and the default.
const views=["all","linked","unlinked","dismissed"] as const;
type View=typeof views[number];
const stageFilters=["all","active","completed"] as const;
type StageFilter=typeof stageFilters[number];
type Counts={views:Record<View,number>;stages:Record<StageFilter,number>;ready:number};
type Page={view:View;stage:StageFilter;ready:boolean;page:number;pageSize:number;counts:Counts;hasMore:boolean;rows:Project[];bindingEnabled:boolean;syncedThroughMs:number|null};
type Summaries=HubSpotProjectBindingSummaries;
type Card=HubSpotOwnBindingSummary & {ownerName?:string|null};
type Binding=Detail["visibleBindings"][number];
const translate=(locale:Locale)=>(zh:string,en:string)=>locale==="zh"?zh:en;
const localId=(value:string)=>/^[a-zA-Z0-9_.:-]{1,160}$/.test(value) && ![".",".."].includes(value);
const isCount=(n:number)=>Number.isSafeInteger(n) && n>=0;
const validProject=(p:Project)=>!!p && typeof p.id==="string" && localId(p.id) && /^[1-9]\d*$/.test(p.externalProjectId)
  && isCount(p.revision) && p.revision>0 && Array.isArray(p.flags) && typeof p.syncState==="string"
  && (p.stage===null || Object.hasOwn(hubspotProjectStageIds,p.stage)) && (p.serviceType===null || typeof p.serviceType==="string")
  && isCount(p.ticketCount) && isCount(p.bindingCount);
function validResponse(data:Page|Detail|null,id:string,path:string){
  if(!data || typeof data!=="object")return false;
  if(id)return "project" in data && validProject(data.project) && data.project.id===id
    && Array.isArray(data.visibleBindings) && data.visibleBindings.every(b=>b && localId(b.projectId) && typeof b.autoTicket==="boolean" && isCount(b.ticketCandidates))
    && Array.isArray(data.ticketSummary?.baselineTicketIds) && Array.isArray(data.ticketSummary?.addedTicketIds)
    && typeof data.ticketSummary.unsettled==="boolean" && Array.isArray(data.tickets) && Array.isArray(data.actions);
  const requested=new URLSearchParams(path.slice(api.length+1));
  return "rows" in data && Array.isArray(data.rows) && data.rows.every(validProject) && data.view===requested.get("view")
    && data.stage===requested.get("stage") && data.ready===(requested.get("ready")==="1")
    && data.page===Number(requested.get("page")) && data.pageSize===50 && typeof data.hasMore==="boolean"
    && views.every(view=>isCount(data.counts?.views?.[view])) && stageFilters.every(stage=>isCount(data.counts?.stages?.[stage])) && isCount(data.counts?.ready);
}
const validCard=(card:Card,other:boolean)=>!!card && typeof card.projectId==="string" && localId(card.projectId) && typeof card.name==="string" && typeof card.status==="string"
  && isCount(card.videoCount) && isCount(card.languageCount) && isCount(card.deliveredCount) && (!other || card.ownerName===null || typeof card.ownerName==="string");
const validSummaries=(data:Summaries|null|undefined,id:string)=>!!data && data.linkId===id && Array.isArray(data.mine) && Array.isArray(data.others)
  && data.mine.every(card=>validCard(card,false)) && data.others.every(card=>validCard(card,true)) && isCount(data.lockedCount) && isCount(data.total) && typeof data.truncated==="boolean";
const pathOf=(project:Project)=>api+"/"+encodeURIComponent(project.id);
const nameOf=(project:Project,locale:Locale)=>hubspotSanitizeText(project.name,locale)||"#"+project.externalProjectId;
const syncTime=(ms:number|null,locale:Locale)=>translate(locale)("最近同步时间","Last synced")+" · "+
  (ms?new Date(ms).toLocaleString(locale==="zh"?"zh-CN":"en-GB",{hour12:false}):translate(locale)("暂无记录","No completed sync"));
const syncShort=(ms:number|null,locale:Locale)=>ms
  ? translate(locale)("同步于 ","Synced ") + new Date(ms).toLocaleTimeString(locale==="zh"?"zh-CN":"en-GB",{hour:"2-digit",minute:"2-digit",hour12:false})
  : translate(locale)("暂无同步","Not synced");
function InfoTip({text,label}:{text:string;label:string}){
  const [hovered,setHovered]=useState(false);
  const [pinned,setPinned]=useState(false);
  const [pos,setPos]=useState<{top:number;left:number}|null>(null);
  const btn=useRef<HTMLButtonElement>(null);
  const pop=useRef<HTMLSpanElement>(null);
  const id=useId();
  const leaving=useRef(0);
  const open=hovered||pinned;
  // T10.0 (Codex F14): below the button, or above it when the window has no room below.
  const place=()=>{
    const r=btn.current?.getBoundingClientRect();
    if(!r || (!r.width && !r.height))return;
    const width=Math.min(260,pop.current?.offsetWidth||220),height=pop.current?.offsetHeight||40;
    const left=Math.max(12,Math.min(window.innerWidth-width-12,r.left+r.width/2-width/2));
    setPos({top:r.bottom+8+height>window.innerHeight-8 && r.top-8-height>=8?r.top-8-height:r.bottom+8,left});
  };
  const enter=()=>{window.clearTimeout(leaving.current);place();setHovered(true);};
  const close=()=>{window.clearTimeout(leaving.current);setHovered(false);setPinned(false);};
  // A placed tip would drift from its button: scrolling or resizing closes it.
  useEffect(()=>{
    if(!open)return;
    const shut=()=>{setHovered(false);setPinned(false);};
    window.addEventListener("scroll",shut,true);window.addEventListener("resize",shut);
    return ()=>{window.removeEventListener("scroll",shut,true);window.removeEventListener("resize",shut);};
  },[open]);
  useEffect(()=>()=>window.clearTimeout(leaving.current),[]);
  return <span className={"hs-tip-wrap"+(open?" is-open":"")}
    // The pointer may cross the gap to the tip and read it there.
    onMouseEnter={enter} onMouseLeave={()=>{leaving.current=window.setTimeout(()=>setHovered(false),120);}}
    onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))close();}}>
    <button ref={btn} type="button" className="hs-tip-btn" aria-label={label} aria-expanded={open} aria-describedby={id}
      onFocus={enter}
      onClick={event=>{event.stopPropagation();place();if(pinned){setPinned(false);setHovered(false);}else setPinned(true);}}
      onKeyDown={event=>{if(event.key==="Escape")close();}}>
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.75" stroke="currentColor" strokeWidth="1.4"/><path d="M8 7.2v4M8 4.6v.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>
    </button>
    <span ref={pop} id={id} role="tooltip" className="hs-tip-pop" style={pos?{top:pos.top,left:pos.left}:undefined}>{text}</span>
  </span>;
}
function renderLedgerStatus(project:Pick<Project,"syncState"|"flags">,locale:Locale,unlinkedPill=false):ReactNode{
  const t=translate(locale),state=project.syncState;
  if(state==="pending_review")return <span className="hs-pill warn">{t("待复核","Needs review")}</span>;
  // Q18 (2026-12-17): the local record of the link was deleted or recycled; not a business pause.
  if(state==="paused_recycled")return <span className="hs-pill muted">{t("关联记录已移除","Link record removed")}</span>;
  // Only a Project a PM set aside is "ignored"; a history-only row from the old ticket intake keeps its own name.
  if(state==="history_only" && project.flags.includes("dismissed_in_aigc"))return <span className="hs-pill muted">{t("已忽略","Ignored")}</span>;
  if(state==="staging")return unlinkedPill?<span className="hs-pill neutral">{t("未关联","Unlinked")}</span>:null;
  if(state==="synced")return unlinkedPill?<span className="hs-pill ok">{t("已同步","Synced")}</span>:null;
  return <HubSpotSyncBadge state={state} locale={locale}/>;
}
const busyText=(locale:Locale)=><><span className="hs-spin" aria-hidden="true"/>{translate(locale)("处理中…","Working…")}</>;
function Loading({locale,updating=false}:{locale:Locale;updating?:boolean}){
  return <div role="status" className="hs-ledger-loading"><span className="hs-spin"/>{updating?translate(locale)("正在更新…","Updating…"):translate(locale)("正在读取…","Loading…")}</div>;
}
function Problem({locale,message,retry}:{locale:Locale;message:string;retry:()=>void}){
  return <Notice alert tone="bad" title={message}><button className="secondary-button" onClick={retry}>{translate(locale)("重新读取","Reload")}</button></Notice>;
}
// Native modal containment keeps Tab in the topmost dialog, including first-link confirmation.
function Modal({title,children,footer,close,locale,busy=false}:{title:string;children:ReactNode;footer:ReactNode;close:()=>void;locale:Locale;busy?:boolean}){
  const ref=useRef<HTMLDialogElement>(null),id=useId();
  useEffect(()=>{
    const previous=document.activeElement,node=ref.current!;
    node.showModal();(node.querySelector<HTMLElement>("form input, form textarea")??node.querySelector("h2"))?.focus();
    return ()=>{node.close();if(previous instanceof HTMLElement && previous.isConnected)previous.focus();};
  },[]);
  return <dialog ref={ref} className="modal-card hs-dialog hs-ledger-modal" aria-labelledby={id} aria-busy={busy}
    onCancel={event=>{event.preventDefault();if(!busy)close();}} onKeyDown={event=>{event.stopPropagation();if(event.key==="Escape"){event.preventDefault();if(!busy)close();}}}>
    <header><h2 id={id} tabIndex={-1}>{title}</h2></header>
    <div className="hs-dialog-body">{children}</div>
    <footer><button className="secondary-button" disabled={busy} onClick={close}>{translate(locale)("取消","Cancel")}</button>{footer}</footer>
  </dialog>;
}
type Message={text:string;undoId?:string};
type Controls={reload:()=>void;done:(text:string,undoId?:string)=>void;signedIn:()=>boolean};
export function HubSpotProjectsWorkspace(props:Props){
  const {query,navigate}=props,params=new URLSearchParams(query);
  // Keep the original login across list/detail navigation, including history changes.
  const [mark]=useState(hubspotSignInMark),[expired,setExpired]=useState(false);
  const signedIn=useCallback(()=>{
    if(hubspotSignInMark()===mark)return true;
    setExpired(true);
    return false;
  },[mark]);
  const guard=(event:SyntheticEvent)=>{if(!signedIn()){event.preventDefault();event.stopPropagation();}};
  // Old bookmarks (hsView=linked and so on) keep their view; none means "all" (round 10).
  const raw=params.get("hsView"),view:View=raw==="linked"||raw==="unlinked"||raw==="dismissed"?raw:"all";
  const rawStage=params.get("hsStage"),stage:StageFilter=rawStage==="active"||rawStage==="completed"?rawStage:"all";
  const ready=view==="unlinked" && params.get("hsReady")==="1";
  // Louie 2026-12-17: the page lists the HubSpot Projects as they are, with no switch for the ones AIGC made for Deseret
  // (one-to-one links of this PM's projects): they are always included. The server keeps its `deseret` parameter.
  const q=(params.get("hsQ")??"").slice(0,100),deseret="1";
  const page=/^[1-9]\d{0,3}$/.test(params.get("hsPage")??"")?Number(params.get("hsPage")):1;
  const id=params.get("hsId")??"";
  const rawTab=params.get("hsTab"),tab:DetailTab|""=rawTab==="projects"||rawTab==="tickets"?rawTab:"";
  const location={section:"hubspot",hsView:view,hsStage:stage,hsReady:ready?"1":"",hsPage:String(page),hsQ:q};
  const go=(changes:Record<string,string>)=>navigate({...location,...changes});
  const path=localId(id)?api+"/"+encodeURIComponent(id):listPath(view,stage,q,page,ready);
  return <section className="hs-ledger" onClickCapture={guard} onSubmitCapture={guard}>
    {expired?<Notice alert tone="bad" title={translate(props.locale)("登录已变化，请重新打开此页。","Your sign-in changed. Reopen this page.")}/>:
      <LedgerRead {...props} signedIn={signedIn} path={path} id={localId(id)?id:""} go={go} q={q} deseret={deseret==="1"} view={view} stage={stage} ready={ready} tab={tab}/>}
  </section>;
}
type DetailTab="projects"|"tickets";
type ReadProps=Props & {signedIn:()=>boolean;path:string;id:string;q:string;deseret:boolean;view:View;stage:StageFilter;ready:boolean;tab:DetailTab|"";go:(changes:Record<string,string>)=>void};
function LedgerRead(props:ReadProps){
  const {locale,id,go,path,refresh,signedIn}=props,t=translate(locale);
  const [loaded,setLoaded]=useState<{path:string;value:Page|Detail;version:number}|null>(null),[error,setError]=useState(""),[version,setVersion]=useState(0);
  // `pending`: another page is being read (the old one is kept, inert). `stale`: the last read asked for, of this page or
  // another, has not returned; a read again of the same page keeps it usable (focus stays where it was).
  const [cache,setCache]=useState<ReadonlyMap<string,Page|Detail>>(()=>new Map());
  const cached=loaded?.path===path?undefined:cache.get(path);
  const value=cached ?? loaded?.value,pending=loaded?.path!==path,stale=pending || loaded?.version!==version;
  const remember=useCallback((at:string,data:Page|Detail)=>setCache(before=>{
    const next=new Map(before);next.delete(at);next.set(at,data);
    if(next.size>24)next.delete(next.keys().next().value!);
    return next;
  }),[]);
  const activePath=useRef(path),previousId=useRef(""),content=useRef<HTMLDivElement>(null);
  const [message,setMessage]=useState<Message|null>(null);
  const [route,setRoute]=useState({path,locale});
  if(route.path!==path || route.locale!==locale){
    if(route.path!==path)setMessage(null);
    setRoute({path,locale});setError("");setVersion(v=>v+1);
  }
  const reload=()=>{if(activePath.current===path&&signedIn()){setError("");setVersion(v=>v+1);}};
  const done=(text:string,undoId?:string)=>{setCache(new Map());if(signedIn()){if(activePath.current===path){setMessage({text,undoId});reload();}refresh();}};
  useLayoutEffect(()=>{activePath.current=path;},[path]);
  useLayoutEffect(()=>{
    if(pending||error)return;
    const node=content.current;
    if(id && previousId.current!==id)node?.querySelector("h2")?.focus();
    if(!id && previousId.current){
      const row=node?.querySelector<HTMLButtonElement>(`[data-project-id="${previousId.current}"]`);
      (row??node?.querySelector<HTMLButtonElement>(".hs-ledger-seg [aria-pressed=true]"))?.focus();
    }
    previousId.current=id;
  },[id,pending,error]);
  // Codex review F13: the message (and its Undo) stays 5 seconds from when the page that carries it has been read again,
  // not from the click: a slow or failed read must not take the Undo away before it can be used. A read again of the same
  // page keeps its path, so the read that counts is the one asked for last (its version), not merely one for this path.
  const fresh=!stale && !error;
  useEffect(()=>{
    if(!message||!fresh)return;
    const timer=window.setTimeout(()=>setMessage(null),5000);
    return ()=>window.clearTimeout(timer);
  },[message,fresh]);
  useEffect(()=>{
    let current=true;
    if(!signedIn())return;
    void hubspotRequest<Page|Detail>(path).then(result=>{
      if(!current||activePath.current!==path||!signedIn())return;
      const data=result.ok?result.data:null;
      if(!validResponse(data,id,path)){setError(!result.ok && result.status===404 ? translate(locale)("项目不可见，请返回列表重新选择。","This project is unavailable. Choose another from the list.")
        // Design §11.12.6: a page newer than the server (or the other way round) is told to refresh, never shown unfiltered rows.
        :!id && (!result.ok ? result.status===422 : !!data) ? translate(locale)("页面已更新，请刷新后再试。","This page was updated. Refresh it and try again.")
        :translate(locale)("未能读取 HubSpot 项目，请检查连接后重新读取。","Could not read HubSpot projects. Check the connection and reload."));return;}
      if(data){remember(path,data);setLoaded({path,value:data,version});}
    });
    return ()=>{current=false;};
  },[id,path,locale,signedIn,version,remember]);
  // The other views of the first page, read one at a time once this one is shown (not with the "ready" filter): each one
  // read is remembered, which runs this again for the next one not read yet.
  const {stage,q,ready}=props,shown=!id && !error && loaded?.path===path && "rows" in loaded.value && loaded.value.page===1 && !ready;
  const ahead=shown?views.map(other=>listPath(other,stage,q,1,false)).find(at=>at!==path && !cache.has(at)):undefined;
  useEffect(()=>{
    if(!ahead || !signedIn())return;
    let live=true;
    void hubspotRequest<Page>(ahead).then(result=>{
      if(live && signedIn() && result.ok && validResponse(result.data,"",ahead))remember(ahead,result.data);
    });
    return ()=>{live=false;};
  },[ahead,signedIn,remember]);
  // Poll only the local detail while a close is outstanding. Do not put the workspace
  // into its inert navigation state or interrupt another dialog on each check.
  useEffect(()=>{
    if(!fresh || !loaded || loaded.path!==path || !("project" in loaded.value) ||
      (loaded.value.manualClose?.state!=="processing" && loaded.value.manualClose?.state!=="uncertain"))return;
    let active=true;
    const check=async()=>{
      if(!active || !signedIn())return;
      const result=await hubspotRequest<Detail>(path);
      if(!active || !signedIn() || activePath.current!==path)return;
      if(result.ok && validResponse(result.data,id,path)){
        remember(path,result.data);setLoaded({path,value:result.data,version});
      } else timer=window.setTimeout(check,15000);
    };
    let timer=window.setTimeout(check,loaded.value.manualClose.state==="uncertain"?30000:5000);
    return ()=>{active=false;window.clearTimeout(timer)};
  },[fresh,loaded,path,id,version,signedIn,remember]);
  const controls={reload,done};
  return <>
    {id && <div className="hs-detail-nav"><button type="button" className="hs-ledger-back" onClick={()=>go({})}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
      {t("返回列表","Back to list")}</button></div>}
    {!error && pending && (value?<div className="hs-ledger-progress"><Loading locale={locale} updating={!!cached}/></div>:<Loading locale={locale}/>)}
    <div className="hs-ledger-content" ref={content} aria-busy={pending&&!error} inert={!error&&!!value&&pending&&(!!id||"project" in value)}>
      {value && "rows" in value && (!id||!error)?
        <><Flash message={message}/><List {...props} {...controls} pending={pending} stale={stale} readError={error} list={value}/></>:
        error?<Problem locale={locale} message={error} retry={reload}/>:
        value && "project" in value && <ProjectDetail key={value.project.id} {...props} {...controls} detail={value} message={message}/>}
    </div>
  </>;
}
function Flash({message,children}:{message:Message|null;children?:ReactNode}){
  return message?<div role="status" className="hs-notice ok">{message.text}{children}</div>:null;
}
const progressText=(card:Card,locale:Locale)=>translate(locale)(`视频 ${card.videoCount} · 语言 ${card.languageCount} · 已交付 ${card.deliveredCount}`,
  `${card.videoCount} videos · ${card.languageCount} languages · ${card.deliveredCount} delivered`);
/** Design §11.13: at most three AIGC projects of a HubSpot Project, the account's own first; the rest are on its detail page.
 * Another PM's project is read only (R6.5): its name is text, with its PM's name and nothing to act on. */
const preview=3;
function BindingCards({locale,mine,others,status,openProject,projects}:{locale:Locale;mine:Card[];others:Card[];status:(value:string)=>ReactNode;
  openProject?:(projectId:string)=>void;projects:Row[]}){
  const t=translate(locale);
  const items=[...mine.map(card=>({card,own:true})),...others.map(card=>({card,own:false}))].slice(0,preview);
  return <ul className="hs-bind-cards">{items.map(({card,own})=>{
    const local=projects.find(project=>project.id===card.projectId),name=local && businessTitle(local,locale) || card.name;
    return <li key={card.projectId} className="hs-bind-card">
      <span className="hs-bind-name">{own && openProject && local
        ?<button type="button" className="pm-link" onClick={()=>openProject(card.projectId)}>{name}</button>:<span>{name}</span>}
        {!own && <span className="hs-pill neutral hs-readonly-tag">{t("只读","Read only")}</span>}</span>
      <span className="hs-bind-owner">{own?t("我负责","Mine"):card.ownerName||"—"}</span>
      <span className="hs-bind-progress hs-num">{progressText(card,locale)}</span>
      <span className="hs-bind-status">{status(card.status)}</span>
    </li>;})}</ul>;
}
type Expansion={state:"loading"}|{state:"done";data:Summaries}|{state:"error";reason:"gone"|"refresh"|"retry"};
/** The expanded row of the list (design §11.12.6): a placeholder after 300 ms, then the cards, or why they cannot be shown. */
function ExpandPanel({locale,entry,retry,status,openProject,projects,more}:{locale:Locale;entry:Expansion|undefined;retry:()=>void;status:(value:string)=>ReactNode;
  openProject?:(projectId:string)=>void;projects:Row[];more:()=>void}){
  const t=translate(locale),loading=!entry||entry.state==="loading",[slow,setSlow]=useState(false);
  useEffect(()=>{
    if(!loading)return;
    const timer=window.setTimeout(()=>setSlow(true),300);
    return ()=>{window.clearTimeout(timer);setSlow(false);};
  },[loading]);
  const data=entry?.state==="done"?entry.data:null,listed=data?Math.min(preview,data.mine.length+data.others.length):0;
  return <div className="hs-expand-panel" aria-busy={loading}>
    {loading?(slow?<div className="hs-bind-skeleton" aria-hidden="true"><span/><span/></div>:null)
    :entry.state==="error"?<p className="hs-expand-error">{entry.reason==="refresh"?t("页面已更新，请刷新后再试。","This page was updated. Refresh it and try again.")
      :entry.reason==="gone"?t("已无权查看，或此 HubSpot 项目已变更。请重新读取列表。","You can no longer see this, or the HubSpot project changed. Reload the list.")
      :<>{t("未能读取关联的 AIGC 项目。","Could not read the linked AIGC projects.")} <button type="button" className="pm-link" onClick={retry}>{t("重试","Retry")}</button></>}</p>
    :data && <>
      {listed>0 && <BindingCards locale={locale} mine={data.mine} others={data.others} status={status} openProject={openProject} projects={projects}/>}
      {data.total>listed && <button type="button" className="pm-link hs-bind-more" onClick={more}>{t(`查看全部 ${data.total} 个`,`View all ${data.total}`)}<span aria-hidden="true"> →</span></button>}
      {data.lockedCount>0 && <p className="hs-bind-foot">{t(`另有 ${data.lockedCount} 个项目暂不可见。`,`${data.lockedCount} more projects are unavailable right now.`)}</p>}
      {!listed && !data.lockedCount && <p className="hs-bind-foot">{t("没有可显示的 AIGC 项目。","No AIGC projects to show.")}</p>}
    </>}
    <span className="hs-sr" role="status">{data?t(`共 ${data.total} 个 AIGC 项目`,`${data.total} AIGC projects`):""}</span>
  </div>;
}
function List({list,locale,go,q,reload,done,signedIn,refresh,pending,readError,view:requestedView,stage:requestedStage,ready,status,openProject,data,stale,summary,announce}:ReadProps & Controls & {list:Page;pending:boolean;stale:boolean;readError:string}){
  const t=translate(locale),{view,page,rows,counts}=list;
  // The manual sync moved here from the request intake strip (Louie 2026-12-18): this page is where HubSpot Projects are read.
  const [syncing,setSyncing]=useState(false);
  const syncNow=async()=>{
    if(syncing || !signedIn())return;
    setSyncing(true);
    const result=await hubspotRequest<{runId:string}>("/api/integrations/hubspot/sync",{});
    setSyncing(false);
    if(!signedIn())return;
    if(!result.ok){announce(hubspotErrorText(locale,result.status,result.message),"error");return;}
    announce(t("已请求同步，列表将自动更新。","Sync requested. The list will update automatically."));
    window.setTimeout(reload,4000);
  };
  const [search,setSearch]=useState(q),[form,setForm]=useState<Project|"ingest"|null>(null);
  const [busy,setBusy]=useState(""),[error,setError]=useState("");
  const [query,setQuery]=useState(q);
  if(query!==q){setQuery(q);setSearch(q);}
  if(pending&&form)setForm(null);
  // Design §11.12.3: what was read for an expanded row belongs to this reading of the list. A new reading (another
  // view, stage, search or page, or a reload) collapses the rows, and an answer to an earlier one is dropped.
  const generation=stale?null:list;
  // Design §11.13: one row open at a time; opening another closes the first.
  const [expanded,setExpanded]=useState<{list:Page|null;open:string|null;read:Map<string,Expansion>}>({list:generation,open:null,read:new Map()});
  const current=expanded.list===generation?expanded:{list:generation,open:null,read:new Map<string,Expansion>()};
  if(current!==expanded)setExpanded(current);
  const reading=useRef(generation);
  useLayoutEffect(()=>{reading.current=generation;},[generation]);
  const readCards=async(project:Project)=>{
    if(!signedIn())return;
    const asked=list;
    setExpanded(state=>state.list!==asked?state:{...state,read:new Map(state.read).set(project.id,{state:"loading"})});
    const result=await hubspotRequest<Summaries>(pathOf(project)+"/summary-bindings");
    if(reading.current!==asked||!signedIn())return;
    const gone=!result.ok && ((result.status===404 && result.code==="HUBSPOT_NOT_FOUND") || (result.status===403 && result.code==="HUBSPOT_FORBIDDEN"));
    const entry:Expansion=result.ok && validSummaries(result.data,project.id)?{state:"done",data:result.data!}
      :{state:"error",reason:gone?"gone":result.ok || result.status===404 || result.status===422?"refresh":"retry"};
    setExpanded(state=>state.list!==asked?state:{...state,read:new Map(state.read).set(project.id,entry)});
  };
  const toggle=(project:Project)=>{
    const closing=current.open===project.id;
    setExpanded({...current,open:closing?null:project.id});
    const entry=current.read.get(project.id);
    if(!closing && (!entry || entry.state==="error"))void readCards(project);
  };
  const pager=useRef<HTMLDivElement>(null),pageTrigger=useRef<HTMLButtonElement|null>(null),empty=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(pending||!pageTrigger.current)return;
    // At the first or last page the button that had focus may no longer exist; on an empty page, its one action.
    if(document.activeElement===document.body)(pageTrigger.current.isConnected?pageTrigger.current:pager.current?.querySelector("button")??empty.current?.querySelector("button"))?.focus();
    pageTrigger.current=null;
  },[pending,page]);
  const move=(button:HTMLButtonElement,next:number)=>{pageTrigger.current=button;go({hsPage:String(next)});};
  const names={all:t("全部","All"),linked:t("已关联","Linked"),unlinked:t("未关联","Unlinked"),dismissed:t("已忽略","Ignored")};
  const stageNames={all:t("全部","All"),active:t("进行中","In progress"),completed:t("已完结","Closed")};
  const searchInput=useRef<HTMLInputElement>(null),unlinkedTab=useRef<HTMLButtonElement>(null);
  const filterReady=(on:boolean)=>{
    unlinkedTab.current?.focus();
    go(on?{hsView:"unlinked",hsReady:"1",hsStage:"all",hsQ:"",hsPage:"1"}:{hsReady:"",hsPage:"1"});
  };
  const actionsColumn=view==="unlinked"||view==="dismissed",columns=actionsColumn?9:8;
  const open=(project:Project)=>go({hsId:project.id});
  const restore=async(project:Project)=>{
    if(busy||!signedIn())return;
    setBusy(project.id);setError("");
    const result=await hubspotRequest<{linkId:string;revision:number;listed:boolean}>(pathOf(project)+"/restore",{revision:project.revision});
    if(!signedIn())return;
    setBusy("");
    if(!result.ok)setError(hubspotIntakeErrorText(locale,result));
    else if(result.data?.linkId!==project.id || result.data.revision!==project.revision+1 || typeof result.data.listed!=="boolean")setError(hubspotErrorText(locale,0));
    // R6.12: ignoring and restoring are shared by every PM.
    else done(result.data.listed===false
      ? t("已恢复，对所有项目经理生效。该项目在 HubSpot 已取消、完成或删除，重新打开后才会出现在未关联列表。","Restored for all project managers. HubSpot cancelled, completed or deleted this project. It will appear in Unlinked when reopened.")
      : t("已恢复到未关联列表，对所有项目经理生效。","Restored to Unlinked for all project managers."));
  };
  // One action for an empty page, by what made it empty (design §11.12.6).
  const emptyAction=q
    ? {label:t("清空搜索","Clear search"),run:()=>go({hsQ:"",hsPage:"1",hsView:view})}
    : page>1
    ? {label:t("返回第 1 页","Back to page 1"),run:()=>go({hsPage:"1"})}
    : ready
    ? {label:t("查看全部未关联项目","View all unlinked projects"),run:()=>go({hsReady:"",hsPage:"1"})}
    : list.stage!=="all"
    ? {label:t("查看全部阶段","View all stages"),run:()=>go({hsStage:"all",hsPage:"1"})}
    : view==="linked" && counts.views.unlinked>0
    ? {label:t(`查看未关联项目（${counts.views.unlinked}）`,`View unlinked (${counts.views.unlinked})`),run:()=>go({hsQ:"",hsPage:"1",hsView:"unlinked"})}
    : (view==="all" || view==="linked" || view==="unlinked") && list.bindingEnabled
    ? {label:t("读取历史项目","Find an earlier project"),run:()=>setForm("ingest")}
    : null;
  const emptyTitle=q?t("没有匹配的项目","No matching projects"):
    page>1?t("此页已无项目","This page is empty"):
    ready?t("当前没有待关联的项目","No projects ready to link"):
    list.stage!=="all"?(list.stage==="active"?t("没有进行中的项目","No projects in progress"):t("没有已完结的项目","No closed projects")):
    view==="all"?t("暂无 HubSpot 项目","No HubSpot projects yet"):
    view==="linked"?t("暂无已关联的 HubSpot 项目","No linked HubSpot projects yet"):
    view==="unlinked"?t("当前没有未关联的项目","No unlinked projects"):t("暂无已忽略的项目","No ignored projects");
  const emptyText=q?t("请尝试客户名称或输入 Project ID。","Try a customer name or project ID."):
    page>1?t("请返回第 1 页查看列表。","Go back to page 1 to view the list."):
    ready||list.stage!=="all"?"":
    view==="all"||view==="linked"?t("可在新增项目时选择，或从「未关联」中选择一个开始关联。","Choose one when creating a project or start from Unlinked."):
    view==="unlinked"?t("如需收录历史项目，可按 Project ID 直接读取。","Add a legacy project directly by entering its Project ID."):
    t("在「未关联」列表中忽略的项目会暂存于此，随时可恢复。","Projects ignored from Unlinked stay here and can be restored anytime.");
  // 2026-12-18 (layout A): only what needs a person is marked; a linked row says nothing.
  const linkState=(p:Project)=>renderLedgerStatus(p,locale,false) ?? (view==="all" && p.binding==="unlinked"
    ?<span className="hs-pill neutral">{t("未关联","Unlinked")}</span>:null);
  const ticketScopeTip=t("仅统计 HubSpot「AIGC 视频制作管线」中的工单。","Only tickets in the HubSpot AIGC Video Production Pipeline are counted.");
  return <>
    <div className="hs-ledger-head">
      <div className="hs-ledger-seg" role="group" aria-label={t("关联状态","Link status")}>
        {views.map(key=><button key={key} ref={key==="unlinked"?unlinkedTab:null} type="button" aria-pressed={requestedView===key} onClick={()=>go({hsView:key,hsPage:"1",hsReady:""})}>
          <span>{names[key]}</span><b className="hs-seg-count">{counts.views[key]}</b>
        </button>)}
      </div>
      <div className="hs-ledger-meta-tools">
        <small className="hs-sync-stamp" title={syncTime(list.syncedThroughMs,locale)}>{syncShort(list.syncedThroughMs,locale)}</small>
        {summary.actions.includes("sync") && <button type="button" className="pm-link hs-sync-now" aria-busy={syncing || undefined} disabled={syncing} onClick={()=>void syncNow()}>
          {syncing?t("正在同步…","Syncing…"):t("立即同步","Sync now")}</button>}
      </div>
    </div>
    <div className="hs-ledger-toolbar">
      <form className="hs-ledger-search" onSubmit={event=>{event.preventDefault();if(search.trim()===q && page===1)reload();else go({hsQ:search.trim(),hsPage:"1"});}}>
        <div className="hs-search-box">
          <svg className="hs-search-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5"/><path d="m10.8 10.8 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          <input ref={searchInput} type="search" maxLength={100} value={search} onChange={event=>setSearch(event.target.value)}
            aria-label={t("搜索项目","Search projects")} placeholder={t("名称、客户、Project ID","Name, customer or project ID")}/>
          {search && <button type="button" className="hs-search-clear" aria-label={t("清空输入","Clear input")}
            onClick={()=>{setSearch("");searchInput.current?.focus();if(q)go({hsQ:"",hsPage:"1"});}}>×</button>}
        </div>
        <button className="secondary-button">{t("搜索","Search")}</button>
      </form>
      {/* Design §11.12.6: the stage filter, with the rows of each stage in the view shown above. */}
      {/* 2026-12-18 (layout A): a select, so it no longer looks like a second set of view tabs. */}
      <label className="hs-stage-select"><span>{t("阶段","Stage")}</span>
        <select aria-label={t("阶段筛选","Stage filter")} value={requestedStage} onChange={event=>go({hsStage:event.target.value,hsPage:"1"})}>
          {stageFilters.map(key=><option key={key} value={key}>{`${stageNames[key]}（${counts.stages[key]}）`}</option>)}</select></label>
      {requestedView==="unlinked" && counts.ready>0 && list.bindingEnabled && !ready && <button type="button" className="pm-link hs-ready-toggle" onClick={()=>filterReady(true)}>{t(`只看待关联（${counts.ready}）`,`Ready to link only (${counts.ready})`)}</button>}
      {list.bindingEnabled && <button type="button" className="hs-add-btn" disabled={pending} onClick={()=>setForm("ingest")}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5"/><path d="m10.8 10.8 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
        {t("读取历史项目","Find an earlier project")}</button>}
    </div>
    {ready && <div className="hs-filter-chips"><span className="hs-filter-chip">{t("只看待关联","Ready to link only")}
      <button type="button" aria-label={t("清除筛选：只看待关联","Remove filter: ready to link only")} onClick={()=>filterReady(false)}>×</button></span></div>}
    {q && rows.length>0 && <p className="hs-search-caption">{t("搜索结果","Search results")}</p>}
    {readError?<Problem message={readError} locale={locale} retry={reload}/>:<>
    {error && <Problem message={error} locale={locale} retry={()=>{setError("");reload();}}/>}
    {rows.length?<div className="hs-ledger-scroll" inert={pending}><table>
      <thead><tr>
        <th>{t("HubSpot 项目","HubSpot project")}</th>
        <th>{t("客户","Customer")}</th>
        <th>{t("阶段","Stage")}</th>
        <th>{t("服务类型","Service type")}</th>
        <th className="hs-col-num">{t("目标截止","Target due date")}</th>
        <th className="hs-col-num">{t("AIGC 项目数","AIGC projects")}</th>
        <th className="hs-col-num"><span className="hs-th-tip">{t("工单（已关闭 / 总数）","Tickets (closed / total)")}<InfoTip text={ticketScopeTip} label={t("工单统计口径说明","Ticket count scope")}/></span></th>
        <th>{t("提示","Notes")}</th>
        {actionsColumn && <th>{t("操作","Actions")}</th>}
      </tr></thead>
      <tbody>{rows.map(p=>{
        const statusBadge=linkState(p);
        const incompleteRow=((p.knownTicketCount??0)<p.ticketCount || p.flags.includes(hubspotTicketOverflowFlag));
        const hasNotes=Boolean(statusBadge) || !!p.nonAigcCount || incompleteRow;
        const isOpen=current.open===p.id,panel="hs-exp-"+p.id;
        return <Fragment key={p.id}><tr className={"hs-ledger-row"+(isOpen?" is-expanded":"")} onClick={()=>open(p)}>
          <td><div className="hs-name-cell">{p.bindingCount>0
            ?<button type="button" className="hs-expand-btn" aria-expanded={isOpen} aria-controls={isOpen?panel:undefined}
              aria-label={t(`「${nameOf(p,locale)}」的 AIGC 项目（${p.bindingCount}）`,`AIGC projects of ${nameOf(p,locale)} (${p.bindingCount})`)}
              onClick={event=>{event.stopPropagation();toggle(p);}}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </button>:<span className="hs-expand-spacer" aria-hidden="true"/>}
            <span><button className="pm-link hs-proj-link" data-project-id={p.id} onClick={event=>{event.stopPropagation();open(p);}}>{nameOf(p,locale)}</button><small className="hs-code">#{p.externalProjectId}</small></span></div></td>
          <td>{p.clientName||p.companyName||<span className="hs-dash">—</span>}</td>
          <td><HubSpotProjectStageBadge stage={p.stage} locale={locale}/></td>
          <td>{hubspotProjectService(p.serviceType,locale)}</td>
          <td className="hs-col-num hs-num">{hubspotDate(p.dueDate)||<span className="hs-dash">—</span>}</td>
          <td className="hs-col-num hs-num">{p.bindingCount}</td>
          <td className="hs-col-num hs-num">{p.knownTicketCount===0 && p.ticketCount?"—":p.closedTicketCount??"—"} / {p.flags.includes("ownership_changed")?"—":p.ticketCount}</td>
          <td>{hasNotes?<div className="hs-note-stack">
            {statusBadge}
            {!!p.nonAigcCount && <span className="hs-note-tag">{t(`非 AIGC 创建 ${p.nonAigcCount} 张`,`${p.nonAigcCount} not created by AIGC`)}</span>}
            {incompleteRow && <span className="hs-note-tag warn">{t("部分工单状态未获取","Some ticket statuses unavailable")}</span>}
          </div>:<span className="hs-dash">—</span>}</td>
          {actionsColumn && <td onClick={event=>event.stopPropagation()}><div className="hs-ledger-actions">
            {view==="unlinked" && p.syncState!=="pending_review" && <button type="button" className="hs-act-btn subtle" onClick={()=>setForm(p)}>{t("忽略","Ignore")}</button>}
            {view==="dismissed" && <button type="button" className="hs-act-btn primary" disabled={!!busy} onClick={()=>void restore(p)}>{busy===p.id?busyText(locale):t("恢复","Restore")}</button>}
          </div></td>}
        </tr>
        {isOpen && <tr className="hs-expand-row" id={panel}><td colSpan={columns}>
          <ExpandPanel locale={locale} entry={current.read.get(p.id)} retry={()=>void readCards(p)} status={status} openProject={openProject} projects={data.projects} more={()=>go({hsId:p.id,hsTab:"projects"})}/>
        </td></tr>}</Fragment>;
      })}</tbody></table></div>:<div className="hs-empty-card" inert={pending} ref={empty}>
      <div className="hs-empty-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.5"/><path d="M3 9h18M8 14h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
      </div>
      <p className="hs-empty-title">{emptyTitle}</p>
      {emptyText && <p className="hs-empty-desc">{emptyText}</p>}
      {emptyAction && <button type="button" className="secondary-button" onClick={emptyAction.run}>{emptyAction.label}</button>}
    </div>}
    {rows.length>0 && (page>1 || list.hasMore ? <div className="hs-ledger-bar hs-ledger-pager" ref={pager}>
      <div className="hs-inline">{page>1 && <button className="secondary-button" onClick={event=>move(event.currentTarget,page-1)}>{t("上一页","Previous")}</button>}
      <small>{t(`第 ${page} 页 · 每页 50 行`,`Page ${page} · 50 per page`)}</small>
      {list.hasMore && page<9999 && <button className="secondary-button" onClick={event=>move(event.currentTarget,page+1)}>{t("下一页","Next")}</button>}</div>
    </div> : <div className="hs-ledger-foot"><small>{t(`共 ${rows.length} 项`,`${rows.length} items`)}</small></div>)}
    </>}
    {form && <ListDialog locale={locale} form={form} close={()=>setForm(null)} signedIn={signedIn} finish={id=>{
      setForm(null);if(id){refresh();go({hsId:id});}else done(t("已忽略，对所有项目经理生效。可在「已忽略」中恢复。","Ignored for all project managers. Restore it under Ignored."));}}/>}
  </>;
}
function ListDialog({locale,form,close,finish,signedIn}:{locale:Locale;form:Project|"ingest";close:()=>void;finish:(id?:string)=>void;signedIn:()=>boolean}){
  const t=translate(locale),id=useId(),formId=useId(),adding=form==="ingest";
  const active=useRef(false);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  const [value,setValue]=useState(""),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  const edit=(next:string)=>{setValue(next);setError("");setFailed(false);};
  async function submit(){
    if(busy||!signedIn())return;
    const input=value.trim();
    if(adding?!validProjectId(input):!input)return setError(adding?t("请输入不以 0 开头的 1 至 38 位 Project ID。","Enter a 1–38 digit project ID without a leading zero."):t("请填写忽略原因。","Enter a reason for ignoring the project."));
    setBusy(true);setError("");
    if(adding){
      const result=await ingestProject(input);
      if(!signedIn()||!active.current)return;
      if(result.ok)finish(result.data.linkId);else {setFailed(true);setError(ingestError(locale,input,result));}
    }else{
      const result=await hubspotRequest<{linkId:string;revision:number;syncState:string}>(pathOf(form)+"/dismiss",{revision:form.revision,reason:input});
      if(!signedIn()||!active.current)return;
      if(result.ok && result.data?.linkId===form.id && result.data.revision===form.revision+1 && result.data.syncState==="history_only")finish();
      else {setFailed(true);setError(result.ok?hubspotErrorText(locale,0):hubspotIntakeErrorText(locale,result));}
    }
    setBusy(false);
  }
  return <Modal title={adding?t("读取 HubSpot 历史项目","Find an earlier HubSpot project"):nameOf(form,locale)} close={close} locale={locale} busy={busy}
    footer={<button type="submit" form={formId} className="primary-button" disabled={busy}>{busy?busyText(locale):failed?t("重试","Retry"):adding?t("读取","Read"):t("确认忽略","Ignore project")}</button>}>
    <form id={formId} onSubmit={event=>{event.preventDefault();void submit();}}>
    <label className="hs-field">{adding?"Project ID":t("忽略原因","Reason for ignoring")}
      {adding?<input name="projectId" inputMode="numeric" aria-describedby={id} disabled={busy} value={value} onChange={e=>edit(e.target.value)}/>:
        <textarea name="reason" aria-describedby={id} maxLength={200} disabled={busy} value={value} onChange={e=>edit(e.target.value)}
          onKeyDown={event=>{if(event.key==="Enter"&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();event.currentTarget.form?.requestSubmit();}}}/>}</label>
    </form>
    <div id={id}>{error && <p role="alert">{error}</p>}</div>
    <small>{adding?t("列表自动收录上线后新建的 HubSpot 项目。上线前创建的项目，请输入其 Project ID 读取到列表中。此操作不会修改 HubSpot。","The list adds HubSpot projects created after go-live automatically. For a project created earlier, enter its project ID to add it to the list. HubSpot is not changed."):t("忽略对所有项目经理生效，之后可恢复。HubSpot 中的项目不变。","Ignoring applies to all project managers and can be restored later. The project in HubSpot stays unchanged.")}</small>
  </Modal>;
}

type Prompt={binding:Binding;count:number|null;changed?:boolean;off?:boolean};
const searchIcon=<svg className="hs-search-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5"/><path d="m10.8 10.8 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>;
/** A search over what the page already holds (design §11.13): no request, results as typed. */
function FilterBox({value,set,label,placeholder}:{value:string;set:(value:string)=>void;label:string;placeholder:string}){
  return <div className="hs-search-box hs-filter-box">{searchIcon}
    <input type="search" maxLength={100} value={value} aria-label={label} placeholder={placeholder} onChange={event=>set(event.target.value)}/></div>;
}
function Pager({locale,page,pages,go}:{locale:Locale;page:number;pages:number;go:(page:number)=>void}){
  const t=translate(locale);
  if(pages<=1)return null;
  return <div className="hs-inner-pager">
    <button type="button" className="secondary-button" disabled={page<=1} onClick={()=>go(page-1)}>{t("上一页","Previous")}</button>
    <small>{t(`第 ${page} / ${pages} 页`,`Page ${page} of ${pages}`)}</small>
    <button type="button" className="secondary-button" disabled={page>=pages} onClick={()=>go(page+1)}>{t("下一页","Next")}</button>
  </div>;
}
/** Design §11.13: a list held by the page, cut into pages; a search box only once there is more than one page of it. */
function usePaged<T>(items:T[],size:number,match:(item:T,needle:string)=>boolean){
  const [query,setQuery]=useState(""),[page,setPage]=useState(1);
  const needle=query.trim().toLowerCase(),found=needle?items.filter(item=>match(item,needle)):items;
  const pages=Math.max(1,Math.ceil(found.length/size)),at=Math.min(page,pages);
  return {query,search:(value:string)=>{setQuery(value);setPage(1);},page:at,pages,setPage,rows:found.slice((at-1)*size,at*size),
    searchable:items.length>size || needle!==""};
}
type TicketRow={id:string;group:"added"|"baseline"}|{id:string;group:"linked";projectId:string;languageProjectId:string|null;item:Detail["tickets"][number]};
function ProjectDetail(props:ReadProps & Controls & {detail:Detail;message:Message|null}){
  const {locale,data,summary,detail,done,reload,refresh,signedIn,message}=props,t=translate(locale);
  const {project:p,hiddenBindingCount:hidden,ticketSummary:stats}=detail;
  const mine=detail.visibleBindings.map(binding=>{
    const local=data.projects.find(item=>item.id===binding.projectId);
    return local ? {...binding,name:businessTitle(local,locale)||binding.name} : binding;
  });
  const [prompt,setPrompt]=useState<Prompt|null>(null),[busy,setBusy]=useState(""),[error,setError]=useState("");
  const [releaseId,setReleaseId]=useState("");
  const [link,setLink]=useState(false),[manual,setManual]=useState(""),[review,setReview]=useState(false);
  const summaryLink=summary.projectLinks?.find(item=>item.id===p.id && item.externalProjectId===p.externalProjectId);
  const reviewLink=summaryLink?.revision===p.revision ? summaryLink :
    detail.reviewChanges && !p.flags.includes("ownership_changed") ? {...p,reviewChanges:detail.reviewChanges,outbound:null} : null;
  const undo=mine.find(b=>b.projectId===message?.undoId && !b.autoTicket);
  const path=pathOf(p);
  const check=p.syncState==="pending_review" || p.flags.includes("ownership_changed");
  const incomplete=p.flags.includes(hubspotTicketOverflowFlag);
  const canHandleAdded=mine.length>0 && !stats.unsettled && !incomplete && p.syncState==="synced" && !check;
  const canOpen=summary.sharedBinding && detail.bindBlocked!=="HUBSPOT_BINDING_DISABLED";
  const manualProjects=mine.filter(b=>!["已终止","已归档"].includes(b.status)).map(b=>({id:b.projectId,name:b.name,client_name:p.clientName}));
  const fail=(status:number,code?:string)=>{
    setError(code==="HUBSPOT_RELEASE_OPEN_WRITES"?t("有工单正在创建，请稍后重新读取。","Tickets are being created. Reload shortly."):
      status===409?t("项目或工单已变更，请重新读取后再操作。","The project or ticket changed. Reload before trying again."):hubspotErrorText(locale,status));
  };
  async function change(binding:Binding,count:number|null,off=false){
    if(busy||!signedIn())return;
    const id=binding.projectId;
    setBusy(id);setError("");
    const result=await hubspotRequest<{linkId:string;revision:number;projectId?:string;autoTicket?:boolean}>(path+"/bindings/"+encodeURIComponent(id),
      {revision:p.revision,...(count===null?{}:off?{autoTicket:false}:{autoTicket:true,confirmedCandidates:count})},count===null?"DELETE":"PATCH");
    if(!signedIn())return;
    setBusy("");
    if(!result.ok && result.code==="HUBSPOT_TICKET_PREVIEW_CHANGED" && !off && count!==null){
      const now=result.details?.candidates;
      if(typeof now==="number" && Number.isSafeInteger(now) && now>=0){setPrompt({binding,count:now,changed:true});return;}
    }
    setPrompt(null);
    if(!result.ok)return fail(result.status,result.code);
    if(result.data?.linkId!==p.id || !Number.isSafeInteger(result.data.revision) ||
      (count!==null && (result.data.projectId!==id || result.data.autoTicket!==!off)))return fail(0);
    done(count===null?t("已解除关联。","Project unlinked."):off?t(`已关闭「${binding.name}」的自动创建工单。已有工单照常同步。`,`Automatic tickets off for ${binding.name}. Existing tickets still sync.`):
      p.sharedTicketsPaused?t("已保存开启设置，系统仍暂停自动建单。","Preference saved. Automatic ticket creation remains paused."):
      t("已开启自动创建工单。","Automatic tickets enabled."),off?id:undefined);
  }
  const enable=(binding:Binding)=>binding.ticketCandidates?setPrompt({binding,count:binding.ticketCandidates}):void change(binding,0);
  const disable=(binding:Binding)=>canOpen?void change(binding,0,true):setPrompt({binding,count:0,off:true});
  async function release(id:string){
    if(busy||!signedIn())return;
    setBusy(id);setError("");
    const result=await hubspotRequest<{linkId:string;released:string[]}>(path+"/release",{revision:p.revision,ticketIds:[id]});
    if(!signedIn())return;
    setBusy("");setReleaseId("");
    if(!result.ok)return fail(result.status,result.code);
    if(result.data?.linkId!==p.id || !result.data.released?.includes(id))return fail(409);
    done(t(`工单 #${id} 已标为无需关联。`,`Ticket #${id} marked as needing no link.`));
  }
  // Codex review F14: copying says whether it worked, to a screen reader as well.
  const [copied,setCopied]=useState<""|"ok"|"failed">("");
  const copyProjectId=()=>{
    const settle=(state:"ok"|"failed")=>{setCopied(state);window.setTimeout(()=>setCopied(""),state==="ok"?1800:4000);};
    if(!navigator.clipboard)return settle("failed");
    void navigator.clipboard.writeText(p.externalProjectId).then(()=>settle("ok"),()=>settle("failed"));
  };
  const [info,setInfo]=useState(false),infoId=useId();
  const known=(projectId:string)=>data.projects.some(project=>project.id===projectId);
  const closedShared=p.binding==="shared" && (p.stage==="Completed" || p.stage==="Cancelled");
  const meta=detail.ticketMeta??{};
  const customerLabel=p.clientName||String(data.clients.find(c=>c.id===p.matchedClientId)?.name||p.companyName||"");
  const due=hubspotDate(p.dueDate);
  const hiddenTickets=p.flags.includes("ownership_changed");

  // Design §11.13: two tabs, one shown at a time. 2026-12-18 (layout A): without one in the address the linked projects
  // come first; Tickets waiting for this PM are marked on the Tickets tab instead.
  const addedIds=stats.unsettled?[]:stats.addedTicketIds;
  const linked=p.binding!=="unlinked";
  const tab:DetailTab=props.tab || "projects";
  const tabRefs=useRef<Record<DetailTab,HTMLButtonElement|null>>({projects:null,tickets:null}),tabId=useId();
  const choose=(next:DetailTab)=>{if(next!==tab)props.go({hsId:p.id,hsTab:next});};
  const tabKey=(event:ReactKeyboardEvent<HTMLButtonElement>)=>{
    if(!["ArrowLeft","ArrowRight","Home","End"].includes(event.key) || p.binding==="exclusive")return;
    event.preventDefault();
    const next:DetailTab=event.key==="Home"?"projects":event.key==="End"?"tickets":tab==="projects"?"tickets":"projects";
    tabRefs.current[next]?.focus();choose(next);
  };

  // The projects tab: the account's own, or (read only) those of other PMs.
  const others=detail.otherBindings,otherTotal=detail.otherBindingTotal ?? others?.length ?? 0;
  const [scope,setScope]=useState<"mine"|"others">(mine.length>0 || !otherTotal ? "mine" : "others");
  const own=usePaged(mine,10,(b,needle)=>b.name.toLowerCase().includes(needle));
  const otherNames=(others??[]).map(card=>{
    const local=data.projects.find(project=>project.id===card.projectId);
    return {...card,name:local && businessTitle(local,locale) || card.name};
  });
  const theirs=usePaged(otherNames,10,(card,needle)=>[card.name,card.ownerName??""].some(value=>value.toLowerCase().includes(needle)));
  const listed=scope==="mine"?own:theirs;
  const ownProgress=(b:Binding)=>{
    const videos=detail.videoCounts?.[b.projectId] ?? data.videos.filter(video=>video.project_id===b.projectId).length;
    return t(`视频 ${videos} · 语言 ${b.languageCount} · 已交付 ${b.deliveredCount} · 工单 ${b.ticketCount}`,
      `${videos} videos · ${b.languageCount} languages · ${b.deliveredCount} delivered · ${b.ticketCount} tickets`);
  };
  const autoSwitch=(b:Binding)=>{
    const can=canOpen||b.autoTicket;
    return <span className="hs-auto-cell"><label className="hs-switch-control">
      <input type="checkbox" role="switch" checked={b.autoTicket} disabled={!can||!!busy} aria-label={b.name+" · "+t("自动创建工单","Automatic tickets")}
        onChange={()=>b.autoTicket?disable(b):enable(b)}/>
      <span>{busy===b.projectId?busyText(locale):b.autoTicket?t("开","On"):t("关","Off")}</span></label>
      {!can && <InfoTip text={t("关联功能已关闭，暂时不能开启。","Linking is switched off, so this cannot be turned on now.")} label={t("为什么不能开启","Why it cannot be turned on")}/>}
    </span>;
  };
  const unlinkItem=(b:Binding)=>b.unbindBlocked
    ?<button type="button" aria-disabled="true" className="hs-menu-blocked">{t("解除关联","Unlink")}
      <small>{b.unbindBlocked==="HAS_TICKETS"?t("已有工单，不能解除","Has tickets, cannot unlink"):t("有写入未完成，请稍后","Writes pending, try later")}</small></button>
    :<button type="button" className="danger" disabled={!!busy} onClick={()=>setPrompt({binding:b,count:null})}>{t("解除关联","Unlink")}</button>;

  // The tickets tab: those not yet part of an AIGC project, by group; a search looks through both, and finds a Ticket of
  // the account's own projects by its number, to say where it is (R6.13).
  const [group,setGroup]=useState<"added"|"baseline"|"done">("added");
  const [preQuery,setPreQuery]=useState(""),[prePage,setPrePage]=useState(1);
  const [ticketQuery,setTicketQuery]=useState(""),[ticketPage,setTicketPage]=useState(1);
  const subjectOf=(id:string)=>{const item=meta[id];return item && !("hidden" in item)?item.subject??"":"";};
  const needle=ticketQuery.trim().replace(/^#/,"").toLowerCase();
  const ticketRows:TicketRow[]=needle?[
    ...[...addedIds.map(id=>({id,group:"added" as const})),...stats.baselineTicketIds.map(id=>({id,group:"baseline" as const}))]
      .filter(row=>row.id.includes(needle) || subjectOf(row.id).toLowerCase().includes(needle)),
    ...detail.tickets.filter(item=>item.ticketId===needle)
      .map(item=>({id:item.ticketId,group:"linked" as const,projectId:item.projectId,languageProjectId:item.languageProjectId,item}))]
    :group==="done"?detail.tickets.map(item=>({id:item.ticketId,group:"linked" as const,projectId:item.projectId,languageProjectId:item.languageProjectId,item}))
    :(group==="added"?addedIds:stats.baselineTicketIds).map(id=>({id,group}));
  const ticketPages=Math.max(1,Math.ceil(ticketRows.length/20)),ticketAt=Math.min(ticketPage,ticketPages);
  const shownTickets=ticketRows.slice((ticketAt-1)*20,ticketAt*20);
  // 2026-12-18 (Louie): Tickets from before the first link may be linked to a language version too.
  const actionable=canHandleAdded && shownTickets.some(row=>row.group==="added" || row.group==="baseline");
  const groupNames={added:t("待处理","To handle"),baseline:t("关联前已有","Before linking"),linked:t("已处理","Handled")};
  const handled=detail.tickets.length;
  const ticketTitle=(id:string)=>{
    const item=meta[id];
    if(!item)return <small className="hs-ticket-sub muted">{t("暂未获取工单信息","Ticket details not yet available")}</small>;
    if("hidden" in item)return <small className="hs-ticket-sub">—<InfoTip text={t("暂不显示。","Not shown for now.")} label={t("为什么不显示","Why it is not shown")}/></small>;
    return <small className="hs-ticket-sub">{hubspotSanitizeText(item.subject,locale)||"—"}</small>;
  };
  const taskName=(projectId:string,task:Record<string,unknown>|undefined)=>[mine.find(b=>b.projectId===projectId)?.name,task && String(task.video_name??""),
    task && languageLabel(task.language_code,task.language,locale)].filter(Boolean).join(" · ");
  const whereLinked=(row:Extract<TicketRow,{group:"linked"}>)=>
    taskName(row.projectId,data.languages.find(task=>task.id===row.languageProjectId && task.project_id===row.projectId));
  // 2026-12-18 (Louie): what is known of a Ticket, wherever it sits, so the PM can tell which one it is.
  const factsOf=(row:TicketRow)=>{
    if(row.group==="linked")return row.item;
    const item=meta[row.id];return item && !("hidden" in item)?item:null;
  };
  // Where a Ticket not yet linked would go: a free language version of the PM's own projects in the Ticket's language
  // (delivered, for a Ticket HubSpot has completed). The dialog opens on it when there is exactly one.
  const taken=(task:Record<string,unknown>)=>summary.links.some(item=>item.projectId===task.project_id && (item.languageProjectId==null || item.languageProjectId===task.id))
    || detail.tickets.some(item=>item.projectId===task.project_id && (item.languageProjectId==null || item.languageProjectId===task.id));
  const suggestion=(id:string)=>{
    const item=meta[id];
    if(!item || "hidden" in item)return {kind:"hidden" as const};
    const code=mapHubSpotLanguage(item.language).code;
    if(!code)return {kind:"unknown" as const};
    const matches=data.languages.filter(task=>manualProjects.some(project=>project.id===task.project_id) && task.status!=="已终止" && !taken(task)
      && sameHubSpotLanguage(task.language_code,code));
    if(item.stage==="Completed"){
      const delivered=matches.filter(task=>["已交付","已归档"].includes(String(task.status)));
      if(!delivered.length)return {kind:matches.length?"undelivered" as const:"none" as const};
      return delivered.length===1?{kind:"one" as const,task:delivered[0]}:{kind:"many" as const,count:delivered.length};
    }
    return matches.length===1?{kind:"one" as const,task:matches[0]}:matches.length?{kind:"many" as const,count:matches.length}:{kind:"none" as const};
  };
  const suggestionCell=(id:string)=>{
    const hint=suggestion(id);
    if(hint.kind==="one")return <span className="hs-suggest"><small>{t("建议","Suggested")}</small>{taskName(String(hint.task.project_id),hint.task)}</span>;
    if(hint.kind==="many")return <span className="hs-muted">{t(`${hint.count} 个同语言版本可选`,`${hint.count} matching language versions`)}</span>;
    if(hint.kind==="none")return <span className="hs-warn-text">{t("暂无对应语言的语言版本","No language version in this language")}</span>;
    if(hint.kind==="undelivered")return <span className="hs-warn-text">{t("对应语言版本尚未交付","The matching language version is not delivered")}</span>;
    if(hint.kind==="hidden")return <span className="hs-dash">—</span>;
    return <span className="hs-muted">{t("工单未注明语言","No language on the ticket")}</span>;
  };
  const manualHint=manual?suggestion(manual):null;

  // 2026-12-18 (Louie, Codex + Gemini review): before the first link, what the Project's Tickets are, read only: the PM
  // decides what to link by them. Tickets of AIGC projects are only counted. Nearest due date first, none last.
  const preLinkCard=(pre:NonNullable<Detail["preLink"]>)=>{
    const dueOf=(id:string)=>{const item=meta[id];return item && !("hidden" in item)?item.dueDate??"":"";};
    const needle=preQuery.trim().replace(/^#/,"").toLowerCase();
    const rows=[...pre.ticketIds].sort((a,b)=>{const da=dueOf(a),db=dueOf(b);return da===db?a.localeCompare(b):!da?1:!db?-1:da.localeCompare(db);})
      .filter(id=>!needle || id.includes(needle) || subjectOf(id).toLowerCase().includes(needle));
    const pages=Math.max(1,Math.ceil(rows.length/20)),at=Math.min(prePage,pages),shown=rows.slice((at-1)*20,at*20);
    const note=pre.unsettled?t("有工单正在创建，暂不列出工单明细。","A ticket is being created. Ticket details are not listed for now.")
      :[pre.ticketIds.length?t("首次关联时，以下工单归入「关联前已有」，不会自动关联到语言版本。","At the first link these tickets are recorded as “Before linking”. None is linked to a language version automatically."):"",
        pre.elsewhere?t(`另有 ${pre.elsewhere} 张已属于其他 AIGC 项目或需求，不在此列出。`,`${pre.elsewhere} more belong to other AIGC projects or requests and are not listed.`):"",
        pre.incomplete?t("HubSpot 中的工单较多，此处仅列出部分。","HubSpot has more tickets than are listed here."):""].filter(Boolean).join("");
    const portal=detail.portalId && /^\d+$/.test(detail.portalId)?detail.portalId:"",dash=<span className="hs-dash">—</span>;
    return <section className="hs-section-card hs-prelink">
      <div className="hs-section-head"><h3>{t("工单","Tickets")}{pre.ticketIds.length>0 && <span className="hs-count-pill">{pre.ticketIds.length}</span>}</h3>
        {pre.ticketIds.length>20 && <FilterBox value={preQuery} set={value=>{setPreQuery(value);setPrePage(1);}} label={t("搜索工单","Search tickets")} placeholder={t("工单号或标题","Ticket ID or title")}/>}
        {note && <small>{note}</small>}</div>
      {shown.length>0?<div className="hs-ledger-scroll hs-section-table"><table className="hs-ticket-table">
        <thead><tr><th>{t("工单","Ticket")}</th><th>{t("语言","Language")}</th><th>{t("截止日期","Due")}</th><th>{t("HubSpot 阶段","HubSpot stage")}</th></tr></thead>
        <tbody>{shown.map(id=>{const item=meta[id],facts=item && !("hidden" in item)?item:null;
          return <tr key={id}><td className="hs-ticket-cell"><span className="hs-ticket-id"><HubSpotTicketNumber id={id} portal={portal} locale={locale}/></span>{ticketTitle(id)}</td>
            <td>{facts?.language?hubspotLanguageLabel(facts.language,locale):dash}</td><td className="hs-num">{facts?.dueDate??dash}</td>
            <td>{facts?.stage?<HubSpotStageBadge stage={facts.stage} locale={locale}/>:dash}</td></tr>;})}</tbody></table></div>
      :pre.ticketIds.length>0 && <p className="hs-section-empty">{t("没有匹配的工单。","No matching tickets.")}</p>}
      <Pager locale={locale} page={at} pages={pages} go={setPrePage}/>
    </section>;
  };

  const projectsPanel=<>
    {others && otherTotal>0 && <div className="hs-ledger-seg hs-scope-seg" role="group" aria-label={t("负责人范围","Whose projects")}>
      {([["mine",t("我负责","Mine"),mine.length],["others",t("其他负责人","Other managers"),otherTotal]] as const).map(([key,label,count])=>
        <button key={key} type="button" aria-pressed={scope===key} onClick={()=>setScope(key)}><span>{label}</span><b className="hs-seg-count">{count}</b></button>)}
    </div>}
    {listed.searchable && <FilterBox value={listed.query} set={listed.search} label={t("搜索关联项目","Search linked projects")}
      placeholder={scope==="mine"?t("项目名称","Project name"):t("项目名称或负责人","Project or manager")}/>}
    {scope==="mine"?<>
      {p.sharedTicketsPaused && p.binding==="shared" && mine.length>0 && <p className="hs-section-banner">{t("系统已暂停自动建单，开关只保存设置。","Automatic ticket creation is paused. The switches only save the setting.")}</p>}
      {own.rows.length>0?<div className="hs-ledger-scroll hs-section-table"><table>
        <thead><tr><th>{t("项目","Project")}</th><th>{t("进度","Progress")}</th><th>{t("业务状态","Business status")}</th>
          <th>{t("自动创建工单","Automatic tickets")}</th><th><span className="hs-sr">{t("更多操作","More actions")}</span></th></tr></thead>
        <tbody>{own.rows.map(b=><tr key={b.projectId}>
          <td><span className="hs-proj-cell">{props.openProject && known(b.projectId)
            ?<button type="button" className="pm-link hs-proj-link" onClick={()=>props.openProject!(b.projectId)}>{b.name}</button>:<strong>{b.name}</strong>}
            {b.terminatedOpenTickets>0 && <small className="hs-pill warn">{t(`已终止任务有 ${b.terminatedOpenTickets} 张工单尚未确认关闭`,`Closure unconfirmed for ${b.terminatedOpenTickets} tickets of terminated tasks`)}</small>}
            {b.remoteTicketsRemain && <InfoTip text={t("删除本地项目后，HubSpot 中的工单仍会保留。","Deleting the local project leaves its tickets in HubSpot.")} label={t("删除说明","About deletion")}/>}</span></td>
          <td className="hs-num">{ownProgress(b)}</td>
          <td>{props.status(b.status)}</td>
          <td>{autoSwitch(b)}</td>
          <td className="hs-menu-cell"><RowMenu label={t("更多","More")}>{unlinkItem(b)}</RowMenu></td>
        </tr>)}</tbody></table></div>
      :<p className="hs-section-empty">{own.query?t("没有匹配的项目。","No matching projects.")
        :p.binding==="exclusive" && p.bindingCount?t("一对一关联，请在项目详情中查看。","View this one-to-one link in project details.")
        :t("暂无由您负责的关联项目。","No linked projects managed by you.")}</p>}
      {/* A server before round 10 names no other PM's project: their number is then said here, as before. */}
      {hidden>0 && !others && <p className="hs-bind-foot">{t(`另有 ${hidden} 个项目由其他项目经理负责`,`${hidden} more managed by other project managers`)}</p>}
    </>:<>
      {theirs.rows.length>0?<div className="hs-ledger-scroll hs-section-table"><table>
        <thead><tr><th>{t("项目","Project")}</th><th>{t("负责人","Manager")}</th><th>{t("进度","Progress")}</th><th>{t("业务状态","Business status")}</th></tr></thead>
        <tbody>{theirs.rows.map(card=><tr key={card.projectId}>
          <td><span className="hs-proj-cell hs-proj-readonly"><span>{card.name}</span><span className="hs-pill neutral hs-readonly-tag">{t("只读","Read only")}</span></span></td>
          <td>{card.ownerName||"—"}</td>
          <td className="hs-num">{progressText(card,locale)}</td>
          <td>{props.status(card.status)}</td>
        </tr>)}</tbody></table></div>
      :<p className="hs-section-empty">{theirs.query?t("没有匹配的项目。","No matching projects."):t("相关项目暂不可见。","These projects are not available right now.")}</p>}
      {otherTotal>(others?.length??0) && <p className="hs-bind-foot">{t(`另有 ${otherTotal-(others?.length??0)} 个未列出。`,`${otherTotal-(others?.length??0)} more not listed.`)}</p>}
    </>}
    <Pager locale={locale} page={listed.page} pages={listed.pages} go={listed.setPage}/>
  </>;

  // Louie 2026-12-18: no count line under the table (the tab already carries it). A one-to-one Project has no tickets tab:
  // its tickets belong to its one AIGC project and are shown there.
  const shownTab=p.binding==="exclusive"?"projects":tab;
  const ticketsPanel=<>
    {stats.unsettled && <Notice tone="info" title={t("工单正在创建，暂无法关联。","Tickets are being created. Linking is temporarily unavailable.")}><button className="pm-link" onClick={reload}>{t("重新读取","Reload")}</button></Notice>}
    <div className="hs-ticket-tools">
      <div className="hs-ledger-seg" role="group" aria-label={t("工单分组","Ticket group")}>
        {(["added","baseline","done"] as const).map(key=><button key={key} type="button" aria-pressed={!needle && group===key}
          onClick={()=>{setGroup(key);setTicketQuery("");setTicketPage(1);}}>
          <span>{key==="done"?groupNames.linked:groupNames[key]}</span><b className="hs-seg-count">{key==="added"?stats.added:key==="baseline"?stats.baseline:handled}</b></button>)}
      </div>
      <FilterBox value={ticketQuery} set={value=>{setTicketQuery(value);setTicketPage(1);}} label={t("搜索工单","Search tickets")} placeholder={t("工单号或标题","Ticket ID or title")}/>
    </div>
    {!stats.unsettled && <p className="hs-group-help">{needle?t("在全部工单中搜索。","Searching all tickets.")
      :group==="baseline"?(canHandleAdded?t("首次关联前已在 HubSpot 中的工单，可关联到对应的语言版本。已完成的工单，仅在对应语言版本已交付时可关联为历史记录。","Tickets the project had before its first link. Link each to its language version. A completed ticket can be linked, as history, only once its language version is delivered.")
        :t("首次关联前已在 HubSpot 中的工单，需由关联项目的负责人处理。","Tickets the project had before its first link. A manager of a linked project handles them."))
      :group==="done"?t("仅列出已关联至您负责的 AIGC 项目的工单。","Only tickets linked to AIGC projects you manage are listed.")
      :canHandleAdded?t("首次关联后新增、尚未归属任何 AIGC 项目的工单。可关联到语言版本，或标为无需关联。","New since the first link and not part of any AIGC project. Link each to a language version or mark it as needing no link.")
      :t("首次关联后新增、尚未归属任何 AIGC 项目的工单，需由关联项目的负责人处理。","New since the first link and not part of any AIGC project. A manager of a linked project handles them.")}</p>}
    {shownTickets.length>0?<div className="hs-ledger-scroll hs-section-table"><table className="hs-ticket-table">
      <thead><tr><th>{t("工单","Ticket")}</th><th>{t("语言","Language")}</th><th>{t("截止日期","Due")}</th><th>{t("HubSpot 阶段","HubSpot stage")}</th>
        <th>{t("关联至","Linked to")}</th>{actionable && <th>{t("操作","Actions")}</th>}</tr></thead>
      <tbody>{shownTickets.map(row=>{
        const tag=needle && <span className="hs-note-tag">{groupNames[row.group]}</span>;
        const facts=factsOf(row),dash=<span className="hs-dash">—</span>;
        const ticketCell=<td className="hs-ticket-cell"><span className="hs-ticket-id"><HubSpotTicketNumber id={row.id} portal={detail.portalId && /^\d+$/.test(detail.portalId)?detail.portalId:""} locale={locale}/>{tag}</span>
          {row.group==="linked"?(facts?.subject?<small className="hs-ticket-sub" title={hubspotSanitizeText(facts.subject,locale)}>{hubspotSanitizeText(facts.subject,locale)}</small>:null):ticketTitle(row.id)}</td>;
        const factCells=<>
          <td>{facts?.language?hubspotLanguageLabel(facts.language,locale):dash}</td>
          <td className="hs-num">{facts?.dueDate??dash}</td>
          <td>{facts?.stage?<HubSpotStageBadge stage={facts.stage} locale={locale}/>:dash}
            {row.group==="linked" && row.item.syncState!=="synced" && <div><HubSpotSyncBadge state={row.item.syncState} locale={locale}/></div>}</td></>;
        if(row.group==="linked")return <tr key={"linked:"+row.id}>{ticketCell}{factCells}
          <td colSpan={actionable?2:1}>{props.openProject && known(row.projectId)
            ?<button type="button" className="pm-link" onClick={()=>props.openProject!(row.projectId)}>{whereLinked(row)}<span aria-hidden="true"> →</span></button>
            :<span>{whereLinked(row)}</span>}</td></tr>;
        return <tr key={row.group+":"+row.id}>{ticketCell}{factCells}
          <td>{canHandleAdded && manualProjects.length>0?suggestionCell(row.id):dash}</td>
          {actionable && <td>{row.group==="added"?<div className="hs-ledger-actions">
            {manualProjects.length>0 && <button type="button" className="secondary-button hs-row-action" disabled={!!busy} onClick={()=>setManual(row.id)}>{t("关联","Link")}</button>}
            <RowMenu label={t("更多","More")}><button type="button" disabled={!!busy} onClick={()=>setReleaseId(row.id)}>{t("无需关联","No link needed")}</button></RowMenu>
          </div>:manualProjects.length>0?<button type="button" className="secondary-button hs-row-action" disabled={!!busy} onClick={()=>setManual(row.id)}>{t("关联","Link")}</button>:null}</td>}
        </tr>;
      })}</tbody></table></div>
    :<p className="hs-section-empty">{needle?t("没有匹配的工单。可输入完整的工单号。","No matching tickets. Try the full ticket ID.")
      :group==="added"?t("没有待处理的工单。","No tickets to handle."):group==="done"?t("您负责的项目中暂无已关联的工单。","None of your projects has a linked ticket yet."):t("没有关联前已有的工单。","No tickets from before linking.")}</p>}
    <Pager locale={locale} page={ticketAt} pages={ticketPages} go={setTicketPage}/>
  </>;

  return <>
    <div className="hs-card hs-detail-hero">
      <div className="hs-detail-top">
        <div className="hs-detail-heading">
          <div className="hs-detail-title-row">
            <h2 tabIndex={-1}>{nameOf(p,locale)}</h2>
            <button type="button" className="hs-id-chip" title={t("点击复制 Project ID","Copy Project ID")} onClick={copyProjectId}>
              <span className="hs-code">#{p.externalProjectId}</span>
              <span className="hs-id-copy">{copied==="ok"?t("已复制","Copied"):t("复制","Copy")}</span>
            </button>
            <span className="hs-sr" role="status">{copied==="ok"?t("Project ID 已复制","Project ID copied"):""}</span>
            {copied==="failed" && <small role="alert" className="hs-copy-failed">{t("无法复制，请手动选中 ID 复制。","Could not copy. Select the ID and copy it.")}</small>}
          </div>
          <div className="hs-detail-badges">
            <HubSpotProjectStageBadge stage={p.stage} locale={locale}/>
            {renderLedgerStatus(p,locale,true)}
            {(customerLabel || due) && <span className="hs-detail-facts">{[customerLabel,due && t(`${due} 截止`,`Due ${due}`)].filter(Boolean).join(" · ")}</span>}
            <button type="button" className="pm-link hs-more-info" aria-expanded={info} aria-controls={info?infoId:undefined} onClick={()=>setInfo(!info)}>{info?t("收起信息","Less info"):t("更多信息","More info")}</button>
          </div>
        </div>
        <div className="hs-inline">
          {/^[0-9]+$/.test(detail.portalId) && <a target="_blank" rel="noopener noreferrer" className="secondary-button hs-ext-link"
            href={`https://app.hubspot.com/contacts/${detail.portalId}/record/0-970/${encodeURIComponent(p.externalProjectId)}`}>{t("在 HubSpot 打开","Open in HubSpot")}<span aria-hidden="true">↗</span></a>}
          <HubSpotProjectClose detail={detail} locale={locale} signedIn={signedIn} done={done} reload={reload}/>
          {detail.actions.includes("bind") && !closedShared && <button className="primary-button" onClick={()=>{if(signedIn())setLink(true);}}>{t("关联 AIGC 项目","Link AIGC projects")}</button>}
        </div>
      </div>
      {info && <dl id={infoId} className="hs-detail-meta">{[
        [t("客户","Customer"),customerLabel],
        [t("服务类型","Service type"),hubspotProjectService(p.serviceType,locale)],
        [t("所有者","Owner"),p.ownerEmail],
        [t("最近同步","Last synced"),detail.syncedThroughMs?new Date(detail.syncedThroughMs).toLocaleString(locale==="zh"?"zh-CN":"en-GB",{hour12:false}):t("暂无记录","No completed sync")]
      ].map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value||"—"}</dd></div>)}</dl>}
    </div>
    {check && <Notice tone="warn" title={p.flags.includes("ownership_changed")?t("主公司已变更，待复核","Primary company changed. Review required."):t("项目待复核","Project needs review")}>
      <button className="pm-link" aria-expanded={review} onClick={()=>setReview(!review)}>{review?t("收起","Collapse"):t("查看","View")}</button>
      {review && (p.binding==="shared" && !mine.length ? <p>{t("请由已关联项目的负责人复核。","Ask a manager of a linked project to review it.")}</p> : reviewLink ?
        <HubSpotAcknowledge key={p.revision} link={reviewLink} context={{clients:data.clients}} locale={locale} refresh={()=>{refresh();reload();}}/>
      :<Problem locale={locale} message={t("复核信息未更新，请重新读取。","Review information is out of date. Reload.")} retry={()=>{refresh();reload();}}/>)}
    </Notice>}
    {incomplete && <Notice tone="warn" title={t("工单清单不完整，暂时无法处理新增工单。请在同步完成后重新读取。","The ticket list is incomplete. Reload after sync before handling new tickets.")}>
      <button className="pm-link" onClick={reload}>{t("重新读取","Reload")}</button>
    </Notice>}
    {!check && !incomplete && detail.bindBlocked && <Notice tone="info" title={hubspotLinkRefusalText(locale,{status:409,code:detail.bindBlocked})}/>}
    <Flash message={message}>{undo && canOpen && <button className="pm-link" disabled={!!busy} onClick={()=>enable(undo)}>{t("撤销","Undo")}</button>}</Flash>
    {error && <Problem locale={locale} message={error} retry={()=>{setError("");reload();}}/>}
    {linked?<section className="hs-section-card hs-detail-tabs-card">
      <div className="pm-tabs hs-detail-tabs" role="tablist" aria-label={t("HubSpot 项目内容","HubSpot project content")}>
        {([["projects",t("关联项目","Linked projects"),p.bindingCount],["tickets",t("工单","Tickets"),hiddenTickets?null:stats.total]] as const).filter(([key])=>key==="projects" || p.binding!=="exclusive").map(([key,label,count])=>
          <button key={key} ref={node=>{tabRefs.current[key]=node;}} type="button" role="tab" id={tabId+key} aria-selected={shownTab===key} aria-controls={shownTab===key?tabId+key+"-panel":undefined}
            tabIndex={shownTab===key?0:-1} onClick={()=>choose(key)} onKeyDown={tabKey}>
            {label}{count!==null && <span className="hs-count-pill">{count}</span>}
            {key==="tickets" && canHandleAdded && addedIds.length>0 && <span className="hs-count-pill warn" title={t("待处理","To handle")}>{t(`待处理 ${addedIds.length}`,`${addedIds.length} to handle`)}</span>}</button>)}
      </div>
      <div role="tabpanel" id={tabId+shownTab+"-panel"} aria-labelledby={tabId+shownTab} className="hs-tab-panel">{shownTab==="projects"?projectsPanel:ticketsPanel}</div>
    </section>
    :<><section className="hs-section-card"><div className="hs-section-empty">
      <p>{detail.actions.includes("bind") && !closedShared?t("尚未关联 AIGC 项目。请通过上方「关联 AIGC 项目」开始关联。","No AIGC projects linked yet. Start with Link AIGC projects above."):t("尚未关联 AIGC 项目。","No AIGC projects linked yet.")}</p>
      {hiddenTickets?<p className="hs-bind-foot">{t("主公司已变更，复核前不显示工单数量。","The primary company changed. The ticket count is hidden until it is reviewed.")}</p>
        :!detail.preLink && stats.total>0 && <p className="hs-bind-foot">{t(`此 HubSpot 项目下已有 ${stats.total} 张工单。`,`This HubSpot project has ${stats.total} tickets.`)}</p>}
    </div></section>
    {detail.preLink && !hiddenTickets && stats.total>0 && preLinkCard(detail.preLink)}</>}
    {manual && canHandleAdded && manualProjects.length>0 && <HubSpotBindDialog locale={locale} summary={summary} languages={data.languages} project={manualProjects[0]}
      fixedTicket={{id:manual,projects:manualProjects,signedIn,...(manualHint?.kind==="one"?{initial:{projectId:String(manualHint.task.project_id),languageProjectId:String(manualHint.task.id)}}:{})}} onClose={()=>setManual("")} onReload={refresh}
      onDone={()=>{setManual("");done(t("已关联语言版本。","Language version linked."));}}/>}
    {link && <GroupDialog {...props} close={()=>setLink(false)}/>}
    {releaseId && <Modal locale={locale} close={()=>setReleaseId("")} busy={!!busy} title={t(`工单 #${releaseId} 无需关联？`,`No link needed for ticket #${releaseId}?`)}
      footer={<button disabled={!!busy} className="primary-button" onClick={()=>void release(releaseId)}>
        {busy?busyText(locale):t("确认无需关联","Confirm no link needed")}</button>}>
      <p>{t("确认后，AIGC 将不再处理该工单。此操作不能撤回。","AIGC will no longer handle this ticket. This action cannot be undone.")}</p>
    </Modal>}
    {prompt && <Modal locale={locale} close={()=>setPrompt(null)} busy={!!busy} title={prompt.binding.name}
      footer={<button disabled={!!busy} className="primary-button" onClick={()=>void change(prompt.binding,prompt.count,prompt.off)}>
        {busy?busyText(locale):prompt.off?t("确认关闭自动创建工单","Turn off automatic tickets"):prompt.count===null?t("确认解除关联","Confirm unlink"):t("确认开启","Enable automatic tickets")}</button>}>
      {prompt.changed && <p role="alert">{t("待创建的工单数已变化，请重新确认。","The count changed. Confirm the new number.")}</p>}
      <p>{prompt.off?t("关闭后，关联开关恢复前不能重新开启自动创建工单。已有工单照常同步。","You cannot turn automatic tickets back on until linking is enabled again. Existing tickets will still sync."):
        prompt.count===null?t(`从 HubSpot 项目「${nameOf(p,locale)}」解除关联后，此项目将不再自动创建工单。`,`Unlinking from the HubSpot project “${nameOf(p,locale)}” stops automatic ticket creation for this project.`):
        p.sharedTicketsPaused?t(`系统已暂停自动建单。当前符合条件的语言版本有 ${prompt.count} 个，恢复后按届时符合条件的版本建单。`,`Automatic ticket creation is paused. Currently eligible versions: ${prompt.count}. Eligibility will be checked again when creation resumes.`):
        t(`将为 ${prompt.count} 个语言版本创建工单`,`Tickets will be created for ${prompt.count} language versions.`)}</p>
    </Modal>}
  </>;
}

type GroupProps=Props & Controls & {detail:Detail;close:()=>void};
function GroupDialog(props:GroupProps){
  const cancel=()=>{props.close();props.reload();};
  const [retry,setRetry]=useState<{previous:Detail;notice:string}|null>(null);
  const restart=(notice="")=>{
    if(!props.signedIn())return;
    setRetry({previous:props.detail,notice});
    props.reload();
  };
  // Unmount the old selection before looking up a new customer, target and member versions.
  if(retry?.previous===props.detail)return <Modal locale={props.locale} title={translate(props.locale)("关联 AIGC 项目","Link AIGC projects")}
    close={cancel} footer={null} busy><Loading locale={props.locale}/></Modal>;
  return <GroupTarget {...props} close={cancel} done={message=>{props.close();props.done(message);}} retry={restart} notice={retry?.notice??""}/>;
}
type TargetProps=GroupProps & {retry:(notice?:string)=>void;notice:string};
function GroupTarget(props:TargetProps){
  const {locale,data,detail,close}=props,p=detail.project,t=translate(locale);
  // Louie 2026-12-17: a HubSpot company that fixes no customer (a shared one such as "Individual", or none) lets the PM
  // choose, and choose again; a customer whose name is in the Project's or the company's name is offered first.
  const fixed=p.clientId||p.matchedClientId||"";
  const [client,setClient]=useState(fixed);
  const own=(id:unknown)=>data.projects.filter(item=>item.client_id===id && item.project_owner_email===data.account.email && item.source_system!=="deseret_book"
    && !["已终止","已归档","已暂停"].includes(String(item.status))).length;
  const words=[nameOf(p,locale),p.name,p.companyName].filter(Boolean).join(" ").toLowerCase();
  const suggested=(c:Row)=>{const name=String(c.name||"").trim().toLowerCase();return name.length>=2 && words.includes(name);};
  const clients=data.clients.filter(c=>c.status!=="Disabled" && own(c.id)>0)
    .sort((a,b)=>Number(suggested(b))-Number(suggested(a)) || String(a.name).localeCompare(String(b.name)));
  if(!client)return <Modal locale={locale} title={t("选择客户","Choose customer")} close={close} footer={null}>
    {props.notice && <p role="alert">{props.notice}</p>}
    <p>{t("该 HubSpot 项目的公司未对应固定客户。请选择待关联 AIGC 项目所属的客户。","This HubSpot project's company has no fixed customer. Choose the customer of the AIGC projects to link.")}</p>
    <div className="hs-client-choices">{clients.map(c=><button className="secondary-button" key={String(c.id)} onClick={()=>{if(props.signedIn())setClient(String(c.id));}}>
      {businessTitle(c,locale,"client")}
      {suggested(c) && <span className="hs-note-tag">{t("名称匹配","Name matches")}</span>}</button>)}</div>
  </Modal>;
  return <GroupSelection {...props} clientId={client} change={fixed?undefined:()=>{if(props.signedIn())setClient("");}}/>;
}
type Option={id:string;name:string;status:string;started:boolean;version:number;hold?:{until:number;operationId?:string}};
function GroupSelection({locale,data,detail,done,close,announce,signedIn,clientId,retry,notice,reload,change}:TargetProps & {clientId:string;change?:()=>void}){
  const t=translate(locale),p=detail.project;
  const [clientName]=useState(()=>String(data.clients.find(c=>c.id===clientId)?.name||p.clientName||""));
  const [projects]=useState(()=>data.projects.filter(item=>item.client_id===clientId && item.project_owner_email===data.account.email
    && item.source_system!=="deseret_book" && !["已终止","已归档","已暂停"].includes(String(item.status))
    && !detail.visibleBindings.some(b=>b.projectId===item.id)).map(item=>({id:String(item.id),name:businessTitle(item,locale),status:String(item.status??""),
      started:data.languages.some(task=>task.project_id===item.id && task.status!=="已终止")})));
  const [query,setQuery]=useState(""),[kind,setKind]=useState<"all"|"started"|"new">("all");
  const [signIn]=useState(hubspotSignInMark),[target]=useState(p),[notify]=useState(()=>announce);
  const [options,setOptions]=useState<Option[]|null>(null),[selected,setSelected]=useState<string[]>([]);
  const [choice,setChoice]=useState<HubSpotLinkChoice|null>(null),[asking,setAsking]=useState(false);
  const snapshot=useRef<HubSpotLinkChoice["candidate"]|undefined>(undefined);
  const [error,setError]=useState(""),[busy,setBusy]=useState(false),[invalid,setInvalid]=useState(false);
  const [unknown,setUnknown]=useState<HubSpotLinkAttempt|null>(null),[reasons,setReasons]=useState<Row>({});
  const alive=useRef(false),lock=useRef(false),pending=useRef(""),fieldId=useId();
  const same=()=>signedIn() && hubspotSignInMark()===signIn;
  const still=()=>same() && alive.current;
  const leave=()=>{alive.current=false;close();};
  useEffect(()=>{
    alive.current=true;
    let active=true;
    const current=()=>active && signedIn() && hubspotSignInMark()===signIn;
    async function load(){
      if(!current())return;
      const answer=await readCandidates(clientId,target.externalProjectId,true);
      if(!current())return;
      const candidate=answer.ok && answer.data.candidates.find(c=>c.id===target.id && c.externalProjectId===target.externalProjectId);
      if(!candidate || candidate.blocked || candidate.binding!==target.binding || (candidate.clientId && candidate.clientId!==clientId)){
        setError(translate(locale)("未读到可关联的目标，请核对客户和项目状态后重新读取。","No eligible target found. Check the customer and project status and reload."));return;
      }
      const available:Option[]=[];
      // Limit parallelism. A missing version must never be treated as version zero.
      for(let i=0;i<projects.length;i+=5){
        const batch=projects.slice(i,i+5);
        const reads=await Promise.all(batch.map(item=>readHubSpotLinkOperation(item.id)));
        if(!current())return;
        for(const [j,read] of reads.entries()){
          if(!read.ok){setError(translate(locale)("未能核实项目的关联状态，请重新读取。","Could not verify project links. Reload."));return;}
          const {operation,version,current:link}=read.data;
          if(link.status==="unlinked")available.push({...batch[j],version,hold:operation?.live?{until:operation.expiresMs,operationId:operation.mine?operation.operationId:undefined}:undefined});
        }
      }
      snapshot.current=candidate;
      setChoice({candidate,companyConfirmed:false,autoTicket:false});setOptions(available);
    }
    void load();
    return ()=>{
      active=false;alive.current=false;
      if(pending.current && hubspotSignInMark()===signIn){notify(pending.current,"error");pending.current="";}
    };
  },[clientId,projects,target,locale,signIn,notify,signedIn]);
  const chosen=options?.filter(item=>selected.includes(item.id))??[];
  const names=chosen.map(item=>item.name).join(", ");
  const uncertain=t(`项目「${names}」的关联结果尚未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。`,`Link result unknown for ${names}. In the project list, select “More → Edit project → Check again”.`);
  const checkAgain=t("重新核对","Check again");
  const unverified=t(`无法核实项目「${names}」的最新关联情况，已重新读取。请重新选择。`,
    `Could not verify the latest links for ${names}. The list was refreshed. Choose again.`);
  function changed(items:Option[]){
    const affected=items.map(item=>item.name).join(", ");
    retry(t(`项目「${affected}」的关联状态已变更，列表已刷新。请重新选择。`,
      `Links changed for ${affected}. The list was refreshed. Choose again.`));
  }
  async function settleHeld(item:Option){
    if(!still()||!choice||!item.hold?.operationId||lock.current)return;
    lock.current=true;setBusy(true);
    // An attempt recovered from another form can have a different target. Only void its own operation.
    const read=await readHubSpotLinkOperation(item.id);
    if(!still())return;
    if(read.ok && read.data.operation?.mine && read.data.operation.operationId===item.hold.operationId && read.data.operation.live){
      const other=read.data.operation.target;
      const result=await recheckHubSpotLink({...choice,candidate:{...choice.candidate,id:other?.linkId??"",externalProjectId:other?.externalProjectId??""}},
        item.id,locale,{operationId:item.hold.operationId,linkId:other?.linkId??"",openedMs:item.version});
      if(!same())return;
      if(!alive.current){reload();return;}
      if(result.superseded){changed([item]);return;}
      if(!result.ok && result.state==="unknown"){reload();setError(t("结果仍未确认，请稍后重新核对。","Still unconfirmed. Check again shortly."));setBusy(false);lock.current=false;return;}
    }else if(read.ok){
      changed([item]);return;
    }
    retry();
  }
  async function submit(confirmed=false){
    if(lock.current||!still()||!choice)return;
    if(!chosen.length || chosen.length>20){setError(t("请选择 1 至 20 个项目。","Select between 1 and 20 projects."));return;}
    if(!unknown && choice.candidate.binding==="unlinked" && !confirmed){setError("");setAsking(true);return;}
    if(!hubspotLinkChoiceReady(choice)){setError(t("请先确认主公司。","Confirm the primary company first."));return;}
    const first=chosen[0],versions=Object.fromEntries(chosen.map(item=>[item.id,item.version]));
    lock.current=true;setBusy(true);setError("");setReasons({});
    const confirmedChoice={...choice,firstConfirmed:confirmed};
    // While rechecking, only the in-flight request can report the result after close.
    pending.current="";
    let attempt=unknown;
    const result=unknown?await recheckHubSpotLink(choice,first.id,locale,unknown):
      await linkProjectToHubSpot(confirmedChoice,clientId,first.id,0,locale,still,first.version,same,opened=>{attempt=opened;},versions,snapshot.current);
    if(!same())return;
    if(result.superseded){
      if(!alive.current){reload();return;}
      // Opening returns a group-wide conflict. Compare against each version before naming members.
      const reads=await Promise.all(chosen.map(item=>readHubSpotLinkOperation(item.id)));
      if(!still())return;
      const affected=chosen.filter((item,index)=>{
        const read=reads[index];
        return read.ok && read.data.version!==(attempt?.openedMs??item.version);
      });
      if(affected.length)changed(affected);
      else if(!result.ok && result.reread && result.text)retry(result.text);
      else retry(unverified);
      return;
    }
    if(!result.ok && result.state==="unknown" && result.attempt){
      reload();
      lock.current=false;
      if(!alive.current){announce(uncertain,"error");return;}
      pending.current=uncertain;setUnknown(result.attempt);setError(uncertain);setAsking(false);setBusy(false);return;
    }
    pending.current="";
    // Check every member before reporting a late conclusion. The settlement itself only describes the first.
    if(attempt && result.ok && (!alive.current || !result.groupSettings)){
      const operationId=attempt.operationId;
      const reads=await Promise.all(chosen.map(item=>readHubSpotLinkOperation(item.id)));
      if(!same())return;
      const matches=reads.every(read=>read.ok && read.data.version===result.version && read.data.operation?.operationId===operationId &&
        read.data.operation.state==="linked" && read.data.operation.target?.linkId===target.id && read.data.operation.target.externalProjectId===target.externalProjectId &&
        read.data.current.linkId===target.id && read.data.current.status==="linked" &&
        (result.groupSettings ? result.groupSettings[read.data.projectId]===read.data.current.autoTicket :
          read.data.projectId!==first.id || read.data.current.autoTicket===result.autoTicket));
      if(!alive.current){
        reload();
        if(matches)announce(t(`已关联项目「${names}」。`,`Linked ${names}.`),"success");
        return;
      }
      if(!matches){
        const newer=chosen.filter((_,i)=>{const read=reads[i];return read.ok && read.data.version!==result.version;});
        if(newer.length){changed(newer);return;}
        reload();
        lock.current=false;setBusy(false);setAsking(false);setInvalid(true);setUnknown(null);
        setError(t("部分项目的当前关联无法核实，请重新读取。","Some current links could not be verified. Reload."));return;
      }
    }
    if(!alive.current){reload();return;}
    if(!result.ok && result.choice && result.choice.candidate.binding==="unlinked" && attempt){
      const operationId=attempt.operationId;
      const reads=await Promise.all(chosen.map(item=>readHubSpotLinkOperation(item.id)));
      if(!still())return;
      if(reads.some(read=>!read.ok)){retry(unverified);return;}
      const affected=chosen.filter((_,i)=>{
        const read=reads[i];
        return !read.ok || read.data.version!==result.version || read.data.operation?.operationId!==operationId ||
          read.data.operation.live || read.data.current.status!=="unlinked";
      });
      if(affected.length){changed(affected);return;}
      reload();
      setOptions(items=>items?.map(item=>selected.includes(item.id)?{...item,version:result.version!}:item)??null);
      lock.current=false;setChoice(result.choice);setError(result.text);setAsking(true);setBusy(false);return;
    }
    lock.current=false;setBusy(false);setAsking(false);setUnknown(null);
    if(result.ok){done(t(`已关联 ${chosen.length} 个项目。`,`Linked ${chosen.length} projects.`));return;}
    reload();
    if(result.rejected?.length){
      setError(t("本次未关联任何项目，请按下方原因处理后重新读取。","No projects were linked. Resolve the issues below and reload."));
      setReasons(Object.fromEntries(result.rejected.map(row=>[row.projectId,hubspotLinkRefusalText(locale,{status:409,code:"HUBSPOT_BIND_REFUSED",details:{rejected:[row]}})])));
    }else setError(result.text||t("关联状态已变化，请重新读取。","Link status changed. Reload."));
    setInvalid(true);
  }
  return <Modal locale={locale} title={t("关联 AIGC 项目","Link AIGC projects")} close={leave} busy={busy}
    footer={<>{options && options.length>0 && <span className="hs-foot-note">{t(`已选 ${chosen.length} 个`,`${chosen.length} selected`)}</span>}
      {busy && !asking && <button className="secondary-button" onClick={leave}>{t("关闭窗口（已发请求不会取消）","Close without cancelling sent requests")}</button>}
      {options && !invalid && options.some(item=>!item.hold) && <button className="primary-button" disabled={busy} onClick={()=>void submit()}>
        {busy?busyText(locale):unknown?checkAgain:choice?.candidate.binding==="unlinked"?t("下一步","Next"):t("确认关联","Confirm link")}</button>}</>}>
    <div className="hs-link-head"><strong>{nameOf(target,locale)}</strong>
      <span>{t("客户：","Customer: ")}{clientName}{change && <> · <button type="button" className="pm-link" disabled={busy} onClick={change}>{t("更换客户","Change customer")}</button></>}</span></div>
    {target.sharedTicketsPaused && <p>{t("系统已暂停自动建单，恢复后按项目设置建单。","Automatic ticket creation is paused. Project settings apply when it resumes.")}</p>}
    {options && options.length>0 && <p className="hs-group-help">{t("已在制作中的项目，关联后不自动补建工单，以免为现有语言版本批量建单；尚未开始的项目将自动建单。关联后可在「关联项目」中逐个调整。",
      "Projects already in production get no automatic tickets when linked, so existing tasks do not all get tickets at once; projects not started yet do. Change it per project under Linked projects afterwards.")}</p>}
    {options && options.length>8 && <div className="hs-ticket-tools">
      <div className="hs-ledger-seg" role="group" aria-label={t("项目范围","Projects")}>
        {([["all",t("全部","All"),options.length],["started",t("制作中","In production"),options.filter(o=>o.started).length],["new",t("未开始","Not started"),options.filter(o=>!o.started).length]] as const)
          .map(([key,label,count])=><button key={key} type="button" aria-pressed={kind===key} onClick={()=>setKind(key)}>{label}<span className="hs-count-pill">{count}</span></button>)}
      </div>
      <FilterBox value={query} set={setQuery} label={t("搜索项目","Search projects")} placeholder={t("项目名称","Project name")}/></div>}
    {notice && !chosen.length && <p role="alert">{notice}</p>}
    <div id={fieldId}>{error && !asking && (invalid||!options?<Problem locale={locale} message={error} retry={()=>retry()}/>:<p role="alert">{error}</p>)}</div>
    {!options && !error && <Loading locale={locale}/>}
    {options?.filter(item=>(kind==="all" || (kind==="started")===item.started) && item.name.toLowerCase().includes(query.trim().toLowerCase())).map(item=><div className="hs-ledger-option" key={item.id}>
      {item.hold?<><strong>{item.name}</strong> {item.hold.operationId?<button className="pm-link" disabled={busy} onClick={()=>void settleHeld(item)}>{checkAgain}</button>:
        t(`本项目有一次关联尚未返回结果，请于 ${new Date(item.hold.until).toLocaleString("zh-CN")} 后重试。`,
          `Another link is pending. Try again after ${new Date(item.hold.until).toLocaleString("en-GB")}.`)}</>:
        <label className="hs-check"><input type="checkbox" aria-describedby={fieldId} checked={selected.includes(item.id)} disabled={busy||!!unknown||invalid}
          onChange={event=>{setSelected(event.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id));setError("");}}/>
          <span>{item.name}<small className="hs-option-meta">{item.status}{" · "}{item.started?t("关联后不自动建工单","No automatic tickets when linked"):t("关联后自动建工单","Automatic tickets when linked")}</small></span></label>}
      {reasons[item.id]?<p role="alert">{String(reasons[item.id])}</p>:null}
    </div>)}
    {options?.length===0 && <p>{t("该客户下没有可关联的项目。已终止、已归档、已暂停或已关联的项目不在此列出。","This customer has no project to link: they may all be linked to other HubSpot projects, or terminated, archived or paused.")}{change && <> <button className="pm-link" onClick={change}>{t("更换客户","Change customer")}</button></>} <button className="pm-link" onClick={()=>retry()}>{t("重新读取","Reload")}</button></p>}
    {options && options.length>0 && <p className="hs-bind-foot">{t("已终止、已归档、已暂停或已关联的项目不在此列出。","Terminated, archived, paused and already linked projects are not listed.")}</p>}
    {asking && choice && <FirstLinkDialog group host={document.querySelector(".app-shell")??document.body} locale={locale} choice={choice} clientName={clientName}
      dueCount={null} busy={busy} error={error} onChange={setChoice} onCancel={()=>setAsking(false)} onConfirm={()=>void submit(true)}/>}
  </Modal>;
}
