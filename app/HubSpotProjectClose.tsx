"use client";

import {useEffect,useId,useRef,useState} from "react";
import {browserRandomUUID} from "../lib/browser-crypto";
import {hubspotCloseReason,type BusinessLocale} from "../lib/business-locale";
import type {HubSpotClosePreview as Preview,HubSpotProjectDetail} from "../lib/hubspot-contract";
import {hubspotDate,hubspotErrorText,hubspotRequest,hubspotSanitizeText,Notice} from "./HubSpotPanels";

type Props={detail:HubSpotProjectDetail;locale:BusinessLocale;signedIn:()=>boolean;done:(message:string)=>void;reload:()=>void};
const translate=(locale:BusinessLocale)=>(zh:string,en:string)=>locale==="zh"?zh:en;

function warningText(locale:BusinessLocale,warning:string){
  const t=translate(locale),[kind,n]=warning.split(":");
  switch(kind){
    // The counts and the date are in the table above: each line says only what the table does not.
    case "linked":return t("满足自动关闭条件的 AIGC 关联工单随交付关闭。","Eligible AIGC-linked tickets close automatically upon delivery.");
    case "other":return t("非 AIGC 创建的工单不由 AIGC 关闭。","AIGC does not close tickets created outside AIGC.");
    case "undelivered":return t("部分语言版本尚未交付。","Some language versions have not been delivered.");
    case "due":return t("尚未到目标截止日期。","The target due date has not yet passed.");
    case "services":return t("该项目还包含其他服务类型。","This project includes other services.");
    case "terminated":return t(`已终止的任务仍有 ${n} 张关联工单未关闭。`,`Open tickets for terminated tasks · ${n}`);
    case "unknown":return t(`系统暂时无法读取 ${n} 张工单的阶段，统计未关闭工单时已排除这些工单。`,`AIGC excluded ${n} ticket${n==="1"?"":"s"} from the open ticket count because the stage was unavailable.`);
    default:return t("部分工单统计暂时无法读取。","Some ticket statistics are unavailable.");
  }
}
// 2026-12-18 (Louie, layout B): the Tickets as a small table (category, total, open, what happens to them at closing);
// a warning the table or the line below already states is not repeated.
const COVERED=new Set(["linked","other","undelivered","due"]);
function CloseFacts({p,locale}:{p:Preview;locale:BusinessLocale}){
  const t=translate(locale),rest=p.warnings.filter(w=>!COVERED.has(w.split(":")[0]));
  const dueOpen=p.warnings.some(w=>w.split(":")[0]==="due");
  return <>
    <table className="hs-close-table">
      <thead><tr><th>{t("工单类别","Tickets")}</th><th className="hs-col-num">{t("总数","Total")}</th><th className="hs-col-num">{t("未关闭","Open")}</th><th>{t("结项后的处理","After closing")}</th></tr></thead>
      <tbody>
        <tr><td>{t("AIGC 关联的工单","AIGC-linked tickets")}</td><td className="hs-col-num hs-num">{p.linked}</td><td className="hs-col-num hs-num">{p.linkedOpen}</td>
          <td><small>{t("满足自动关闭条件的，随交付关闭","Eligible tickets close automatically upon delivery")}</small></td></tr>
        <tr><td>{t("非 AIGC 创建的工单","Tickets created outside AIGC")}</td><td className="hs-col-num hs-num">{p.other}</td><td className={`hs-col-num hs-num${p.otherOpen?" hs-warn-text":""}`}>{p.otherOpen}</td>
          <td><small>{t("不由 AIGC 关闭，需在 HubSpot 中处理","Not closed by AIGC; handle them in HubSpot")}</small></td></tr>
      </tbody>
    </table>
    <p className="hs-close-line">{p.languages?t(`已交付语言版本 ${p.delivered} / ${p.languages}（${p.projects} 个关联项目）`,`${p.delivered} of ${p.languages} language versions delivered (${p.projects} linked projects)`)
      :t(`${p.projects} 个关联项目 · 暂无语言版本`,`${p.projects} linked projects · No language versions`)}
      {" · "}{t("目标截止","Target due")} {hubspotDate(p.dueDate)||"—"}{dueOpen?t("（未到期）"," (not yet reached)"):""}</p>
    {rest.length>0 && <Notice tone="warn" title={t("请注意以下事项（不影响结项）","Please note (closing is still allowed)")}>
      <ul>{rest.map(w=><li key={w}>{warningText(locale,w)}</li>)}</ul>
    </Notice>}
    <p className="hs-close-effect">{t("结项后：HubSpot 中该项目的阶段改为「已完成」并写入实际完成日期；系统不再为该项目创建新工单。",
      "After closing, the HubSpot project stage becomes Completed with the actual completion date, and AIGC stops creating tickets for this project.")}</p>
  </>;
}
function validPreview(p:Preview|undefined):p is Preview {
  return !!p && Number.isSafeInteger(p.revision) && /^\d{4}-\d\d-\d\d$/.test(p.today) &&
    (p.blocked===null || typeof p.blocked==="string") && Array.isArray(p.warnings) && p.warnings.every(w=>typeof w==="string") &&
    [p.projects,p.languages,p.delivered,p.linked,p.other,p.linkedOpen,p.otherOpen].every(n=>Number.isSafeInteger(n) && n>=0);
}

export function HubSpotProjectClose({detail,locale,signedIn,done,reload}:Props){
  const state=detail.manualClose,t=translate(locale);
  const trigger=useRef<HTMLButtonElement>(null),dialog=useRef<HTMLDialogElement>(null),cancel=useRef<HTMLButtonElement>(null);
  const title=useId(),dateError=useId(),lock=useRef(false),sequence=useRef(0),requestId=useRef("");
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[loading,setLoading]=useState(false);
  const [preview,setPreview]=useState<Preview|null>(null),[error,setError]=useState(""),[date,setDate]=useState(""),[note,setNote]=useState("");
  const path="/api/integrations/hubspot/project-links/"+encodeURIComponent(detail.project.id)+"/close";
  const invalid=!!preview && (!date || date>preview.today);
  useEffect(()=>{
    if(!open)return;
    const node=dialog.current!,button=trigger.current;
    node.showModal();cancel.current?.focus();
    return ()=>{node.close();if(button?.isConnected)button.focus()};
  },[open]);
  useEffect(()=>{if(open && !busy)cancel.current?.focus()},[open,busy,preview]);
  function dismiss(){
    if(lock.current)return;
    sequence.current++;setOpen(false);
  }
  async function read(){
    if(!signedIn() || lock.current)return;
    const seq=++sequence.current;
    setOpen(true);setLoading(true);setPreview(null);setError("");
    const result=await hubspotRequest<Preview>(path,{mode:"preview"});
    if(seq!==sequence.current || !signedIn())return;
    setLoading(false);
    if(result.ok && validPreview(result.data)){
      setPreview(result.data);setDate(result.data.today);requestId.current=browserRandomUUID();
    } else setError(!result.ok && result.code?.startsWith("HUBSPOT_CLOSE_")?hubspotCloseReason(locale,result.code):
      hubspotErrorText(locale,result.ok?503:result.status));
  }
  async function submit(){
    if(!signedIn() || lock.current || !preview || preview.blocked || invalid)return;
    lock.current=true;setBusy(true);setError("");
    const result=await hubspotRequest<{linkId:string;queued:boolean}>(path,{mode:"submit",requestId:requestId.current,revision:preview.revision,
      actualCompletionDate:date,note,acknowledgedWarnings:preview.warnings});
    lock.current=false;setBusy(false);
    if(!signedIn())return;
    if(result.ok && result.data?.queued===true && result.data.linkId===detail.project.id){
      dismiss();done(t("结项请求已提交。","Close request submitted."));return;
    }
    const latest=!result.ok?result.details?.preview as Preview|undefined:undefined;
    if(validPreview(latest)){
      setPreview(latest);
      if(!latest.blocked)setError(t("项目信息已变化，请核对最新提示后再次确认。","Project details changed. Review the latest warnings and confirm again."));
    } else {
      setPreview(null);
      setError(result.ok || !result.status || result.status>=500 ? t("提交结果尚未确认，请重新读取并核对结项状态。","AIGC could not confirm whether the request was submitted. Reload to check the project status."):
        result.code?.startsWith("HUBSPOT_CLOSE_")?hubspotCloseReason(locale,result.code):hubspotErrorText(locale,result.status));
    }
  }
  if(!state)return null;
  if(state.state==="processing" || state.state==="uncertain")return <span className="hs-close-progress" role="status">
    {state.state==="processing"?t("结项处理中","Closing project…"):t("系统正在核对结项结果，完成后将自动更新项目状态。","AIGC is verifying the closure and will update the project status automatically.")}
    <button className="pm-link" onClick={reload}>{t("重新读取","Reload")}</button>
  </span>;
  return <>
    {state.state==="blocked" && <span className="hs-close-reason" role="alert">{hubspotCloseReason(locale,state.reason??"")}</span>}
    <button type="button" ref={trigger} className="secondary-button hs-close-action" onClick={()=>{setNote("");void read()}}>
      {state.state==="blocked"?t("重试","Retry"):t("结项","Close project")}
    </button>
    {open && <dialog ref={dialog} className="modal-card hs-dialog hs-ledger-modal hs-manual-close" aria-labelledby={title} aria-busy={busy||loading}
      onCancel={e=>{e.preventDefault();dismiss()}} onKeyDown={e=>{e.stopPropagation();if(e.key==="Escape"){e.preventDefault();dismiss()}}}>
      <header><h2 id={title}>{t("确认结项","Close project")}</h2><small className="hs-dialog-sub">{detail.project.name?hubspotSanitizeText(detail.project.name,locale):t("HubSpot 项目","HubSpot project")} · #{detail.project.externalProjectId}</small></header>
      <div className="hs-dialog-body">
        {loading && <span role="status">{t("正在读取 HubSpot…","Reading HubSpot…")}</span>}
        {error && <Notice tone="bad" alert title={error}/>}
        {preview?.blocked?<Notice tone="bad" alert title={hubspotCloseReason(locale,preview.blocked)}/>:preview && <>
          <CloseFacts p={preview} locale={locale}/>
          <div className="hs-close-form"><label className="hs-field"><span>{t("实际完成日期","Actual completion date")}</span>
            <input type="date" required value={date} max={preview.today} disabled={busy} onChange={e=>setDate(e.target.value)}
              aria-invalid={invalid} aria-describedby={invalid?dateError:undefined}/>
            {invalid && <small id={dateError} role="alert">{t("请选择今天或更早的日期。","Choose today or an earlier date.")}</small>}
          </label>
          <label className="hs-field"><span>{t("结项说明（选填）","Closing note (optional)")}</span>
            <textarea rows={2} value={note} maxLength={1000} disabled={busy} onChange={e=>setNote(e.target.value)}/>
          </label></div>
        </>}
      </div>
      <footer>
        <button ref={cancel} className="secondary-button" disabled={busy} onClick={dismiss}>{t("取消","Cancel")}</button>
        {!loading && (preview && !preview.blocked ?
          <button className="primary-button hs-close-confirm" disabled={busy||invalid} onClick={submit}>
            {busy?t("正在提交…","Submitting…"):preview.warnings.length?t("仍然结项","Proceed with closure"):t("确认结项","Confirm close")}
          </button>:<button className="secondary-button" onClick={read}>{t("重新读取","Reload")}</button>)}
      </footer>
    </dialog>}
  </>;
}
