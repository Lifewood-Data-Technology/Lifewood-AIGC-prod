"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { businessTitle, languageLabel } from "../lib/business-locale";
import { hubspotProjectStageIds, hubspotTicketOverflowFlag } from "../lib/hubspot-contract";
import type { HubSpotLedgerProject as Project, HubSpotPlatformSummary, HubSpotProjectDetail as Detail } from "../lib/hubspot-contract";
import { HubSpotAcknowledge, HubSpotBindDialog, HubSpotProjectStageBadge, hubspotProjectService, HubSpotStageBadge, HubSpotSyncBadge,
  hubspotDate, hubspotErrorText, hubspotIntakeErrorText, hubspotRequest, hubspotSanitizeText, Notice } from "./HubSpotPanels";
import { FirstLinkDialog, hubspotLinkChoiceReady, hubspotLinkRefusalText, hubspotSignInMark, ingestError, ingestProject, linkProjectToHubSpot,
  readCandidates, readHubSpotLinkOperation, recheckHubSpotLink, validProjectId, type HubSpotLinkAttempt, type HubSpotLinkChoice } from "./HubSpotProjectLinking";

type Row = Record<string,unknown>;
type Locale = "zh" | "en";
type Props = {
  locale:Locale; summary:HubSpotPlatformSummary; query:string; navigate:(params:Record<string,string>)=>void;
  data:{account:{email:string};projects:Row[];languages:Row[];videos:Row[];clients:Row[]};
  refresh:()=>void; announce:(message:string,kind?:"success"|"error")=>void; status:(value:string)=>ReactNode;
};
const api="/api/integrations/hubspot/project-links";
const views=["linked","unlinked","dismissed"] as const;
type View=typeof views[number];
type Page={view:View;page:number;pageSize:number;counts:Record<View,number>;hasMore:boolean;rows:Project[];bindingEnabled:boolean;syncedThroughMs:number|null};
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
    && data.page===Number(requested.get("page")) && data.pageSize===50 && typeof data.hasMore==="boolean"
    && views.every(view=>isCount(data.counts?.[view]));
}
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
  const open=hovered||pinned;
  const place=()=>{
    const r=btn.current?.getBoundingClientRect();
    if(!r || (!r.width && !r.height))return;
    const width=Math.min(260,pop.current?.offsetWidth||220);
    const left=Math.max(12,Math.min(window.innerWidth-width-12,r.left+r.width/2-width/2));
    setPos({top:r.bottom+8,left});
  };
  const enter=()=>{place();setHovered(true);};
  const close=()=>{setHovered(false);setPinned(false);};
  return <span className={"hs-tip-wrap"+(open?" is-open":"")}
    onMouseEnter={enter} onMouseLeave={()=>setHovered(false)}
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
  if(state==="paused_recycled")return <span className="hs-pill muted">{t("已暂停","Paused")}</span>;
  // Only a Project a PM set aside is "ignored"; a history-only row from the old ticket intake keeps its own name.
  if(state==="history_only" && project.flags.includes("dismissed_in_aigc"))return <span className="hs-pill muted">{t("已忽略","Ignored")}</span>;
  if(state==="staging")return unlinkedPill?<span className="hs-pill neutral">{t("未关联","Unlinked")}</span>:null;
  if(state==="synced")return unlinkedPill?<span className="hs-pill ok">{t("已同步","Synced")}</span>:null;
  return <HubSpotSyncBadge state={state} locale={locale}/>;
}
const busyText=(locale:Locale)=><><span className="hs-spin" aria-hidden="true"/>{translate(locale)("处理中…","Working…")}</>;
function Loading({locale}:{locale:Locale}){
  return <div role="status" className="hs-ledger-loading"><span className="hs-spin"/>{translate(locale)("正在读取…","Loading…")}</div>;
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
  const raw=params.get("hsView"),view=raw==="unlinked"||raw==="dismissed"?raw:"linked";
  const q=(params.get("hsQ")??"").slice(0,100),deseret=params.get("deseret")==="1"?"1":"0";
  const page=/^[1-9]\d{0,3}$/.test(params.get("hsPage")??"")?Number(params.get("hsPage")):1;
  const id=params.get("hsId")??"";
  const location={section:"hubspot",hsView:view,hsPage:String(page),hsQ:q,deseret};
  const go=(changes:Record<string,string>)=>navigate({...location,...changes});
  const path=localId(id)?api+"/"+encodeURIComponent(id):api+"?"+new URLSearchParams({view,q,page:String(page),deseret});
  return <section className="hs-ledger" onClickCapture={guard} onSubmitCapture={guard}>
    {expired?<Notice alert tone="bad" title={translate(props.locale)("登录已变化，请重新打开此页。","Your sign-in changed. Reopen this page.")}/>:
      <LedgerRead {...props} signedIn={signedIn} path={path} id={localId(id)?id:""} go={go} q={q} deseret={deseret==="1"} view={view}/>}
  </section>;
}
type ReadProps=Props & {signedIn:()=>boolean;path:string;id:string;q:string;deseret:boolean;view:View;go:(changes:Record<string,string>)=>void};
function LedgerRead(props:ReadProps){
  const {locale,id,go,path,refresh,signedIn}=props,t=translate(locale);
  const [loaded,setLoaded]=useState<{path:string;value:Page|Detail}|null>(null),[error,setError]=useState(""),[version,setVersion]=useState(0);
  const value=loaded?.value,pending=loaded?.path!==path;
  const activePath=useRef(path),previousId=useRef(""),content=useRef<HTMLDivElement>(null);
  const [message,setMessage]=useState<Message|null>(null);
  const [route,setRoute]=useState(path);
  if(route!==path){setRoute(path);setError("");setMessage(null);}
  const reload=()=>{if(activePath.current===path&&signedIn()){setError("");setVersion(v=>v+1);}};
  const done=(text:string,undoId?:string)=>{if(signedIn()){if(activePath.current===path){setMessage({text,undoId});reload();}refresh();}};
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
  useEffect(()=>{
    if(!message)return;
    const timer=window.setTimeout(()=>setMessage(null),5000);
    return ()=>window.clearTimeout(timer);
  },[message]);
  useEffect(()=>{
    let current=true;
    if(!signedIn())return;
    void hubspotRequest<Page|Detail>(path).then(result=>{
      if(!current||activePath.current!==path||!signedIn())return;
      const data=result.ok?result.data:null;
      if(!validResponse(data,id,path)){setError(!result.ok && result.status===404 ? translate(locale)("项目不可见，请返回列表重新选择。","This project is unavailable. Choose another from the list.")
        :translate(locale)("未能读取 HubSpot 项目，请检查连接后重新读取。","Could not read HubSpot projects. Check the connection and reload."));return;}
      if(data)setLoaded({path,value:data});
    });
    return ()=>{current=false;};
  },[id,path,locale,signedIn,version]);
  const controls={reload,done};
  return <>
    {id && <div className="hs-detail-nav"><button type="button" className="hs-ledger-back" onClick={()=>go({})}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
      {t("返回列表","Back to list")}</button></div>}
    {!error && pending && (value?<div className="hs-ledger-progress"><Loading locale={locale}/></div>:<Loading locale={locale}/>)}
    <div className="hs-ledger-content" ref={content} aria-busy={pending&&!error} inert={!error&&!!value&&pending&&(!!id||"project" in value)}>
      {value && "rows" in value && (!id||!error)?
        <><Flash message={message}/><List {...props} {...controls} pending={pending} readError={error} list={value}/></>:
        error?<Problem locale={locale} message={error} retry={reload}/>:
        value && "project" in value && <ProjectDetail key={value.project.id} {...props} {...controls} detail={value} message={message}/>}
    </div>
  </>;
}
function Flash({message,children}:{message:Message|null;children?:ReactNode}){
  return message?<div role="status" className="hs-notice ok">{message.text}{children}</div>:null;
}
function List({list,locale,go,q,deseret,reload,done,signedIn,refresh,pending,readError,view:requestedView}:ReadProps & Controls & {list:Page;pending:boolean;readError:string}){
  const t=translate(locale),{view,page,rows,counts}=list;
  const [search,setSearch]=useState(q),[form,setForm]=useState<Project|"ingest"|null>(null);
  const [busy,setBusy]=useState(""),[error,setError]=useState("");
  const [query,setQuery]=useState(q);
  if(query!==q){setQuery(q);setSearch(q);}
  if(pending&&form)setForm(null);
  const pager=useRef<HTMLDivElement>(null),pageTrigger=useRef<HTMLButtonElement|null>(null);
  useLayoutEffect(()=>{
    if(pending||!pageTrigger.current)return;
    // At the first or last page the button that had focus may no longer exist.
    if(document.activeElement===document.body)(pageTrigger.current.isConnected?pageTrigger.current:pager.current?.querySelector("button"))?.focus();
    pageTrigger.current=null;
  },[pending,page]);
  const move=(button:HTMLButtonElement,next:number)=>{pageTrigger.current=button;go({hsPage:String(next)});};
  const names={linked:t("已关联","Linked"),unlinked:t("未关联","Unlinked"),dismissed:t("已忽略","Ignored")};
  const open=(project:Project)=>go({hsId:project.id});
  const restore=async(project:Project)=>{
    if(busy||!signedIn())return;
    setBusy(project.id);setError("");
    const result=await hubspotRequest<{linkId:string;revision:number;listed:boolean}>(pathOf(project)+"/restore",{revision:project.revision});
    if(!signedIn())return;
    setBusy("");
    if(!result.ok)setError(hubspotIntakeErrorText(locale,result));
    else if(result.data?.linkId!==project.id || result.data.revision!==project.revision+1 || typeof result.data.listed!=="boolean")setError(hubspotErrorText(locale,0));
    else done(result.data.listed===false
      ? t("已恢复。该项目在 HubSpot 已取消、完成或删除，重新打开后才会出现在未关联列表。","Restored. HubSpot cancelled, completed or deleted this project. It will appear in Unlinked when reopened.")
      : t("已恢复到未关联列表。","Project restored to Unlinked."));
  };
  const emptyAction=q
    ? {label:t("清空搜索","Clear search"),run:()=>go({hsQ:"",hsPage:"1",hsView:view})}
    : page>1
    ? {label:t("返回第 1 页","Back to page 1"),run:()=>go({hsPage:"1"})}
    : view==="linked" && counts.unlinked>0
    ? {label:t(`查看未关联项目（${counts.unlinked}）`,`View unlinked (${counts.unlinked})`),run:()=>go({hsQ:"",hsPage:"1",hsView:"unlinked"})}
    : (view==="linked" || view==="unlinked") && list.bindingEnabled
    ? {label:t("添加 HubSpot 项目","Add HubSpot project"),run:()=>setForm("ingest")}
    : view==="unlinked" && counts.linked>0
    ? {label:t(`查看已关联项目（${counts.linked}）`,`View linked (${counts.linked})`),run:()=>go({hsQ:"",hsPage:"1",hsView:"linked"})}
    : null;
  const ticketScopeTip=t("仅统计 AIGC 工单管道内的工单。","Only tickets in the AIGC ticket pipeline are counted.");
  return <>
    <div className="hs-ledger-head">
      <div className="hs-ledger-seg" role="group" aria-label={t("关联状态","Link status")}>
        {views.map(key=><button key={key} type="button" aria-pressed={requestedView===key} onClick={()=>go({hsView:key,hsPage:"1"})}>
          <span>{names[key]}</span><b className="hs-seg-count">{counts[key]}</b>
        </button>)}
      </div>
      <div className="hs-ledger-meta-tools">
        <label className="hs-switch-control" title={t("开启后同时列出 Deseret 系统自动创建的 HubSpot 项目","Include HubSpot projects created automatically by Deseret")}>
          <input type="checkbox" role="switch" checked={deseret} onChange={()=>go({deseret:deseret?"0":"1",hsPage:"1"})}/>
          <span>{t("含 Deseret 自动项目","Auto Deseret")}</span>
        </label>
        <span className="hs-meta-sep" aria-hidden="true"/>
        <small className="hs-sync-stamp" title={syncTime(list.syncedThroughMs,locale)}>{syncShort(list.syncedThroughMs,locale)}</small>
      </div>
    </div>
    <div className="hs-ledger-toolbar">
      <form className="hs-ledger-search" onSubmit={event=>{event.preventDefault();if(search.trim()===q && page===1)reload();else go({hsQ:search.trim(),hsPage:"1"});}}>
        <div className="hs-search-box">
          <svg className="hs-search-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5"/><path d="m10.8 10.8 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          <input type="search" maxLength={100} value={search} onChange={event=>setSearch(event.target.value)}
            aria-label={t("搜索项目","Search projects")} placeholder={t("名称、客户、Project ID","Name, customer or project ID")}/>
          {search && <button type="button" className="hs-search-clear" aria-label={t("清空输入","Clear input")}
            onClick={()=>{setSearch("");if(q)go({hsQ:"",hsPage:"1"});}}>×</button>}
        </div>
        <button className="secondary-button">{t("搜索","Search")}</button>
      </form>
      {list.bindingEnabled && <button type="button" className="hs-add-btn" disabled={pending} onClick={()=>setForm("ingest")}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>
        {t("添加 HubSpot 项目","Add HubSpot project")}</button>}
    </div>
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
        <th>{t("操作","Actions")}</th>
      </tr></thead>
      <tbody>{rows.map(p=>{
        const statusBadge=renderLedgerStatus(p,locale,false);
        const incompleteRow=((p.knownTicketCount??0)<p.ticketCount || p.flags.includes(hubspotTicketOverflowFlag));
        const hasNotes=Boolean(statusBadge) || !!p.nonAigcCount || incompleteRow;
        return <tr key={p.id} className="hs-ledger-row" onClick={()=>open(p)}>
          <td><button className="pm-link hs-proj-link" data-project-id={p.id} onClick={event=>{event.stopPropagation();open(p);}}>{nameOf(p,locale)}</button><small className="hs-code">#{p.externalProjectId}</small></td>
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
          <td onClick={event=>event.stopPropagation()}><div className="hs-ledger-actions">
            <button type="button" className="hs-act-btn primary" onClick={()=>open(p)}>{t("查看","View")}</button>
            {view==="unlinked" && p.syncState!=="pending_review" && <button type="button" className="hs-act-btn subtle" onClick={()=>setForm(p)}>{t("忽略","Ignore")}</button>}
            {view==="dismissed" && <button type="button" className="hs-act-btn primary" disabled={!!busy} onClick={()=>void restore(p)}>{busy===p.id?busyText(locale):t("恢复","Restore")}</button>}
          </div></td>
        </tr>;
      })}</tbody></table></div>:<div className="hs-empty-card" inert={pending}>
      <div className="hs-empty-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.5"/><path d="M3 9h18M8 14h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
      </div>
      <p className="hs-empty-title">{q?t("没有匹配的项目","No matching projects"):
        page>1?t("此页已无项目","This page is empty"):
        view==="linked"?t("还没有关联的 HubSpot 项目","No linked HubSpot projects yet"):
        view==="unlinked"?t("当前没有未关联的项目","No unlinked projects"):t("还没有忽略过项目","No ignored projects")}</p>
      <p className="hs-empty-desc">{q?t("请尝试客户名称或输入 Project ID。","Try a customer name or project ID."):
        page>1?t("请返回上一页查看列表。","Go back one page to view the list."):
        view==="linked"?t("可在新增项目时选择，或从「未关联」中选择一个开始关联。","Choose one when creating a project or start from Unlinked."):
        view==="unlinked"?t("如需收录历史项目，可按 Project ID 直接读取。","Add a legacy project directly by entering its Project ID."):
        t("在「未关联」列表中忽略的项目会暂存于此，随时可恢复。","Projects ignored from Unlinked stay here and can be restored anytime.")}</p>
      {emptyAction && <button type="button" className="secondary-button" onClick={emptyAction.run}>{emptyAction.label}</button>}
    </div>}
    {rows.length>0 && (page>1 || list.hasMore ? <div className="hs-ledger-bar hs-ledger-pager" ref={pager}>
      <div className="hs-inline">{page>1 && <button className="secondary-button" onClick={event=>move(event.currentTarget,page-1)}>{t("上一页","Previous")}</button>}
      <small>{t(`第 ${page} 页 · 每页 50 行`,`Page ${page} · 50 per page`)}</small>
      {list.hasMore && page<9999 && <button className="secondary-button" onClick={event=>move(event.currentTarget,page+1)}>{t("下一页","Next")}</button>}</div>
    </div> : <div className="hs-ledger-foot"><small>{t(`共 ${rows.length} 项`,`${rows.length} items`)}</small></div>)}
    </>}
    {form && <ListDialog locale={locale} form={form} close={()=>setForm(null)} signedIn={signedIn} finish={id=>{
      setForm(null);if(id){refresh();go({hsId:id});}else done(t("已忽略，可在「已忽略」中恢复。","Ignored. Restore it under Ignored."));}}/>}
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
  return <Modal title={adding?t("添加 HubSpot 项目","Add HubSpot project"):nameOf(form,locale)} close={close} locale={locale} busy={busy}
    footer={<button type="submit" form={formId} className="primary-button" disabled={busy}>{busy?busyText(locale):failed?t("重试","Retry"):adding?t("读取","Read"):t("确认忽略","Ignore project")}</button>}>
    <form id={formId} onSubmit={event=>{event.preventDefault();void submit();}}>
    <label className="hs-field">{adding?"Project ID":t("忽略原因","Reason for ignoring")}
      {adding?<input name="projectId" inputMode="numeric" aria-describedby={id} disabled={busy} value={value} onChange={e=>edit(e.target.value)}/>:
        <textarea name="reason" aria-describedby={id} maxLength={200} disabled={busy} value={value} onChange={e=>edit(e.target.value)}
          onKeyDown={event=>{if(event.key==="Enter"&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();event.currentTarget.form?.requestSubmit();}}}/>}</label>
    </form>
    <div id={id}>{error && <p role="alert">{error}</p>}</div>
    <small>{adding?t("未找到？请输入 Project ID","Enter the project ID to read it directly."):t("忽略后可恢复，不会更改 HubSpot 项目。","You can restore it later. The project in HubSpot stays unchanged.")}</small>
  </Modal>;
}

type Prompt={binding:Binding;count:number|null;changed?:boolean;off?:boolean};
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
  const canHandleAdded=mine.length>0 && !incomplete && p.syncState==="synced" && !check;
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
  const [copiedId,setCopiedId]=useState(false);
  const copyProjectId=()=>{
    void navigator.clipboard?.writeText(p.externalProjectId).then(()=>{setCopiedId(true);window.setTimeout(()=>setCopiedId(false),1800);}).catch(()=>{});
  };
  const customerLabel=p.clientName||String(data.clients.find(c=>c.id===p.matchedClientId)?.name||p.companyName||"");
  const detailTicketTip=t("总数仅统计 AIGC 工单管道内的工单，其他项目经理的工单不列明细。","Totals cover the AIGC ticket pipeline only. Other managers’ ticket details are hidden.");
  const groups:[string,string[],number][]=[
    [t("本人项目已关联","Linked to my projects"),detail.tickets.map(item=>item.ticketId),detail.tickets.length],
    [t("关联前已存在","Existing before linking"),stats.baselineTicketIds,stats.baseline],
    [t("关联后新增","Added after linking"),stats.unsettled?[]:stats.addedTicketIds,stats.added]
  ];
  return <>
    <div className="hs-card hs-detail-hero">
      <div className="hs-detail-top">
        <div className="hs-detail-heading">
          <div className="hs-detail-title-row">
            <h2 tabIndex={-1}>{nameOf(p,locale)}</h2>
            <button type="button" className="hs-id-chip" title={t("点击复制 Project ID","Copy Project ID")} onClick={copyProjectId}>
              <span className="hs-code">#{p.externalProjectId}</span>
              <span className="hs-id-copy">{copiedId?t("已复制","Copied"):t("复制","Copy")}</span>
            </button>
          </div>
          <div className="hs-detail-badges">
            <HubSpotProjectStageBadge stage={p.stage} locale={locale}/>
            {renderLedgerStatus(p,locale,true)}
            <span className="hs-meta-sep" aria-hidden="true"/>
            <small className="hs-sync-stamp" title={syncTime(detail.syncedThroughMs,locale)}>{syncTime(detail.syncedThroughMs,locale)}</small>
          </div>
        </div>
        <div className="hs-inline">
          {/^[0-9]+$/.test(detail.portalId) && <a target="_blank" rel="noopener noreferrer" className="secondary-button hs-ext-link"
            href={`https://app.hubspot.com/contacts/${detail.portalId}/record/0-970/${encodeURIComponent(p.externalProjectId)}`}>{t("在 HubSpot 打开","Open in HubSpot")}<span aria-hidden="true">↗</span></a>}
          {detail.actions.includes("bind") && <button className="primary-button" onClick={()=>{if(signedIn())setLink(true);}}>{t("关联 AIGC 项目","Link AIGC projects")}</button>}
        </div>
      </div>
      <dl className="hs-detail-meta">{[
        [t("客户","Customer"),customerLabel],
        [t("服务类型","Service type"),hubspotProjectService(p.serviceType,locale)],
        [t("所有者","Owner"),p.ownerEmail],
        [t("目标截止","Target due date"),hubspotDate(p.dueDate)]
      ].map(([label,value])=>
        <div key={label}><dt>{label}</dt><dd className={label===t("目标截止","Target due date")?"hs-num":undefined}>{value||"—"}</dd></div>)}</dl>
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
    <section className="hs-section-card">
      <div className="hs-section-head">
        <h3>{t("已关联的 AIGC 项目","Linked AIGC projects")} <span className="hs-count-pill">{p.bindingCount}</span></h3>
        {hidden>0 && <span className="hs-note-tag">{t(`另有 ${hidden} 个项目由其他项目经理负责`,`${hidden} more managed by other project managers`)}</span>}
      </div>
      {p.sharedTicketsPaused && p.binding==="shared" && <div className="hs-section-banner">{t("系统已暂停自动建单。下方显示项目设置，恢复后按届时符合条件的语言版本建单。","Automatic ticket creation is paused. The settings below apply to eligible versions when creation resumes.")}</div>}
      {mine.length>0?<div className="hs-ledger-scroll hs-section-table"><table>
        <thead><tr>{[t("项目","Project"),t("视频 / 语言","Videos / languages"),t("完成情况","Completed"),t("业务状态","Business status"),
          t("自动创建工单","Automatic tickets"),t("操作","Actions")].map(label=><th key={label}>{label}</th>)}</tr></thead>
        <tbody>{mine.map(b=><tr key={b.projectId}>
          <td><strong>{b.name}</strong>{b.terminatedOpenTickets>0 && <small className="hs-pill warn">{t(`已终止任务有 ${b.terminatedOpenTickets} 张工单尚未确认关闭`,`Closure unconfirmed for ${b.terminatedOpenTickets} tickets of terminated tasks`)}</small>}
            {b.remoteTicketsRemain && <small>{t("删除本地项目后，HubSpot 仍保留工单。","Deleting the local project leaves its tickets in HubSpot.")}</small>}</td>
          <td className="hs-num">{data.videos.filter(video=>video.project_id===b.projectId).length} / {b.languageCount}</td>
          <td className="hs-num">{b.deliveredCount} / {b.languageCount}</td>
          <td>{props.status(b.status)}</td><td>{canOpen||b.autoTicket?<button className={"hs-pill hs-switch-pill "+(b.autoTicket?"ok":"muted")} role="switch"
            aria-checked={b.autoTicket} aria-label={b.name+" · "+t("自动创建工单","Automatic tickets")} disabled={!!busy}
            onClick={()=>b.autoTicket?disable(b):enable(b)}>
            {busy===b.projectId?busyText(locale):b.autoTicket?t("已开启","On"):t("已关闭","Off")}</button>:t("已关闭","Off")}</td>
          <td>{b.unbindBlocked==="HAS_TICKETS"?<span className="hs-inline-muted">{t("已有工单，无法解除关联","Cannot unlink while tickets exist")}</span>:
            b.unbindBlocked?<span className="hs-inline-muted">{t("有写入尚未完成，稍后再解除关联","Writes are pending. Try again later.")}</span>:
            <button className="pm-link danger-text" disabled={!!busy} onClick={()=>setPrompt({binding:b,count:null})}>{t("解除关联","Unlink")}</button>}</td>
        </tr>)}</tbody></table></div>:<div className="hs-section-empty">
        <p>{p.binding==="exclusive"&&p.bindingCount?t("一对一关联，请在项目详情中查看。","View this one-to-one link in project details."):t("暂无由你负责的关联项目。","No linked projects managed by you.")}</p>
      </div>}
    </section>
    <section className="hs-tickets-section">
      <div className="hs-section-head">
        <h3>{t("工单","Tickets")} · {p.flags.includes("ownership_changed")?"—":stats.total}</h3>
        <InfoTip text={detailTicketTip} label={t("工单统计口径说明","Ticket count scope")}/>
      </div>
      {stats.unsettled && <Notice tone="info" title={t("有工单正在创建，稍后显示。","Tickets are being created and will appear shortly.")}><button className="pm-link" onClick={reload}>{t("重新读取","Reload")}</button></Notice>}
      {p.binding==="unlinked" ? <div className="hs-unlinked-tickets">
        {p.flags.includes("ownership_changed") ?
          <p>{t("主公司已变更，复核前不显示工单数量。","The primary company changed. The ticket count is hidden until it is reviewed.")}</p>
        : stats.total>0 ? <>
          <strong>{t(`HubSpot 名下当前已有 ${stats.total} 张工单`,`${stats.total} existing ticket(s) in HubSpot`)}</strong>
          <p>{t("首次关联 AIGC 项目时，系统会实时核对并将已有工单归入「关联前已存在（基线）」，关联后即可查看完整分组明细。","When linked for the first time, existing tickets are verified and recorded as baseline. Full grouped details appear after linking.")}</p>
        </> : <p>{t("当前 HubSpot 项目名下暂无工单。关联 AIGC 项目并开启自动建单后，新增视频将自动在此生成工单。","No tickets under this HubSpot project yet. Once linked with automatic tickets enabled, new videos will create tickets here.")}</p>}
      </div> : <div className="hs-ticket-groups">
        {groups.map(([source,ids,count],index)=><details key={source} open={ids.length>0} className={"hs-ledger-group"+(count===0?" is-empty":"")}>
          <summary><span className="hs-group-title">{source}</span><span className="hs-count-pill">{count}</span></summary>
          {ids.length>0?<div className="hs-ledger-scroll"><table><thead><tr>{[t("工单","Ticket"),t("来源","Source"),t("对应的语言版本","Language version"),t("状态","Status"),t("操作","Actions")].map(label=><th key={label}>{label}</th>)}</tr></thead>
            <tbody>{ids.map(id=>{
              const ticket=index===0?detail.tickets.find(item=>item.ticketId===id):null;
              const local=ticket && data.languages.find(task=>task.id===ticket.languageProjectId && task.project_id===ticket.projectId);
              const snapshot=ticket && summary.links.find(item=>item.ticketId===id && item.projectId===ticket.projectId && item.languageProjectId===ticket.languageProjectId);
              const start=hubspotDate(local?.production_start_date),remote=hubspotDate(snapshot?.startDate);
              return <tr key={id}><td className="hs-code">#{id}{snapshot?.subject && <small>{hubspotSanitizeText(snapshot.subject,locale)}</small>}</td>
                <td><span className={"hs-pill "+["ok","muted","warn"][index]}>{!ticket?source:snapshot?.bindingMode==="aigc_origin"?t("AIGC 创建","Created by AIGC"):
                  snapshot?.bindingMode==="manual_bind"?t("手动关联","Linked manually"):t("已关联","Linked")}</span></td>
                <td>{ticket?[mine.find(b=>b.projectId===ticket.projectId)?.name,local?.video_name,local && languageLabel(local.language_code,local.language,locale)].filter(Boolean).join(" · "):"—"}
                  {start && remote && start!==remote && <small className="hs-pill warn">{t("开始日期不一致","Start dates differ")} · AIGC {start} · HubSpot {remote}</small>}</td>
                <td>{ticket?<div className="hs-status-stack"><HubSpotSyncBadge state={ticket.syncState} locale={locale}/>{snapshot?.stage && <HubSpotStageBadge stage={snapshot.stage} locale={locale}/>}
                  {local?.status==="已终止" && snapshot?.stage && snapshot.stage!=="Completed" && <small className="hs-pill warn">{t("对应任务已终止，工单待处理","Task terminated. Ticket needs attention.")}</small>}</div>:t("状态未获取","Status unavailable")}</td>
                <td>{index===2 && canHandleAdded?<div className="hs-ledger-actions">{manualProjects.length>0 && <button className="pm-link" disabled={!!busy} onClick={()=>setManual(id)}>{t("关联到语言版本","Link to a language version")}</button>}
                  <button className="pm-link hs-muted-link" disabled={!!busy} onClick={()=>setReleaseId(id)}>{t("无需关联","No link needed")}</button></div>:index===1?<span className="hs-inline-muted">{t("本期不处理","No action this phase")}</span>:"—"}</td></tr>;
            })}</tbody></table></div>:<p className="hs-empty">{t("此组暂无可显示的工单。","No visible tickets in this group.")}</p>}
        </details>)}
      </div>}
    </section>
    {manual && manualProjects.length>0 && <HubSpotBindDialog locale={locale} summary={summary} languages={data.languages} project={manualProjects[0]}
      fixedTicket={{id:manual,projects:manualProjects,signedIn}} onClose={()=>setManual("")} onReload={refresh}
      onDone={()=>{setManual("");done(t("已关联语言版本。","Language version linked."));}}/>}
    {link && <GroupDialog {...props} close={()=>setLink(false)}/>}
    {releaseId && <Modal locale={locale} close={()=>setReleaseId("")} busy={!!busy} title={t(`工单 #${releaseId} 无需关联？`,`No link needed for ticket #${releaseId}?`)}
      footer={<button disabled={!!busy} className="primary-button" onClick={()=>void release(releaseId)}>
        {busy?busyText(locale):t("确认无需关联","Confirm no link needed")}</button>}>
      <p>{t("确认后，AIGC 将不再处理这张工单。此操作不能撤回。","AIGC will no longer handle this ticket. This action cannot be undone.")}</p>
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
  const [client,setClient]=useState(p.clientId||p.matchedClientId||"");
  const clients=data.clients.filter(c=>c.status!=="Disabled" && data.projects.some(item=>item.client_id===c.id && item.project_owner_email===data.account.email));
  if(!client)return <Modal locale={locale} title={t("选择客户","Choose customer")} close={close} footer={null}>
    {props.notice && <p role="alert">{props.notice}</p>}
    <p>{t("主公司未指定唯一客户，请选择本次关联的客户。","The primary company has no fixed customer. Choose one for this link.")}</p>
    {clients.map(c=><button className="secondary-button" key={String(c.id)} onClick={()=>{if(props.signedIn())setClient(String(c.id));}}>{businessTitle(c,locale,"client")}</button>)}
  </Modal>;
  return <GroupSelection {...props} clientId={client}/>;
}
type Option={id:string;name:string;version:number;hold?:{until:number;operationId?:string}};
function GroupSelection({locale,data,detail,done,close,announce,signedIn,clientId,retry,notice,reload}:TargetProps & {clientId:string}){
  const t=translate(locale),p=detail.project;
  const [clientName]=useState(()=>String(data.clients.find(c=>c.id===clientId)?.name||p.clientName||""));
  const [projects]=useState(()=>data.projects.filter(item=>item.client_id===clientId && item.project_owner_email===data.account.email
    && item.source_system!=="deseret_book" && !["已终止","已归档","已暂停"].includes(String(item.status))
    && !detail.visibleBindings.some(b=>b.projectId===item.id)).map(item=>({id:String(item.id),name:businessTitle(item,locale)})));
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
  const uncertain=t(`项目「${names}」的关联结果未确认，请在项目列表点「编辑」，再点「重新核对」。`,`Link result unknown for ${names}. In the project list, choose Edit and Check again.`);
  const checkAgain=t("重新核对","Check again");
  const unverified=t(`无法核实项目「${names}」的最新关联情况，已重新读取。请重新选择。`,
    `Could not verify the latest links for ${names}. The list was refreshed. Choose again.`);
  function changed(items:Option[]){
    const affected=items.map(item=>item.name).join(", ");
    retry(t(`项目「${affected}」的关联情况刚有变化，已重新读取。请重新选择。`,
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
    footer={<><span className="hs-foot-note">{t(`已选 ${chosen.length} 个`,`${chosen.length} selected`)}</span>
      {busy && !asking && <button className="secondary-button" onClick={leave}>{t("关闭窗口（已发请求不会取消）","Close without cancelling sent requests")}</button>}
      {options && !invalid && options.some(item=>!item.hold) && <button className="primary-button" disabled={busy} onClick={()=>void submit()}>
        {busy?busyText(locale):unknown?checkAgain:choice?.candidate.binding==="unlinked"?t("下一步","Next"):t("确认关联","Confirm link")}</button>}</>}>
    <strong>{clientName} · {nameOf(target,locale)}</strong>
    {target.sharedTicketsPaused && <p>{t("系统已暂停自动建单，恢复后按项目设置建单。","Automatic ticket creation is paused. Project settings apply when it resumes.")}</p>}
    <p>{t("已有未终止语言版本的项目默认关闭自动创建工单，其他项目默认开启。","Automatic tickets start off for projects with non-terminated language versions and on for other projects.")}</p>
    {notice && !chosen.length && <p role="alert">{notice}</p>}
    <div id={fieldId}>{error && !asking && (invalid||!options?<Problem locale={locale} message={error} retry={()=>retry()}/>:<p role="alert">{error}</p>)}</div>
    {!options && !error && <Loading locale={locale}/>}
    {options?.map(item=><div className="hs-ledger-option" key={item.id}>
      {item.hold?<><strong>{item.name}</strong> {item.hold.operationId?<button className="pm-link" disabled={busy} onClick={()=>void settleHeld(item)}>{checkAgain}</button>:
        t(`本项目有一次关联还没有结果，请在 ${new Date(item.hold.until).toLocaleString("zh-CN")} 后再试。`,
          `Another link is pending. Try again after ${new Date(item.hold.until).toLocaleString("en-GB")}.`)}</>:
        <label className="hs-check"><input type="checkbox" aria-describedby={fieldId} checked={selected.includes(item.id)} disabled={busy||!!unknown||invalid}
          onChange={event=>{setSelected(event.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id));setError("");}}/>{item.name}</label>}
      {reasons[item.id]?<p role="alert">{String(reasons[item.id])}</p>:null}
    </div>)}
    {options?.length===0 && <p>{t("此客户没有可关联的项目。请先新增项目，再重新读取。","No eligible projects for this customer. Create a project and reload.")} <button className="pm-link" onClick={()=>retry()}>{t("重新读取","Reload")}</button></p>}
    {asking && choice && <FirstLinkDialog group host={document.querySelector(".app-shell")??document.body} locale={locale} choice={choice} clientName={clientName}
      dueCount={null} busy={busy} error={error} onChange={setChoice} onCancel={()=>setAsking(false)} onConfirm={()=>void submit(true)}/>}
  </Modal>;
}
