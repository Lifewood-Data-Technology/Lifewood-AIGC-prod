"use client";
import {useEffect,useState} from "react";
import {useDraftRisk} from "./useLocalDraft";
import {translate,useReviewWrite,type Locale} from "./review-client";

type Row=Record<string,unknown>;
export function reviewScopeLabel(row:Row,locale:Locale) {
  const t=translate(locale);
  return row.scope_type==="language_task"?t("多版本审片","Multi-version review"):t("历史单文件","Legacy single file");
}
export function reviewPasswordLabel(row:Row,locale:Locale) {
  const t=translate(locale);
  return Number(row.has_password)===1?t("密码保护","Password protected"):t("无密码","No password");
}
export function RevokeReviewLink({shareId,taskId,locale,refresh}:{shareId:string;taskId:string;locale:Locale;refresh:()=>void}) {
  const write=useReviewWrite(locale),t=translate(locale);
  return <><button type="button" disabled={write.busy} onClick={()=>{
    if(window.confirm(t("撤销这条分享链接？","Revoke this share link?")))void write.send("/api/shares","DELETE",{shareId},refresh,refresh);
  }}>{t("撤销","Revoke")}</button>{write.message&&<small role="alert">{write.message}</small>}
    {write.pending&&<button type="button" disabled={write.busy} onClick={()=>void write.check({taskId},{shareId})}>{t("核对回执","Check receipt")}</button>}</>;
}
export default function TaskReviewLinks({taskId,fileId,locale,status,links,refresh,copyLink,canManage,standalone=false}:{taskId:string;fileId:string;locale:Locale;status:string;links:Row[];refresh:()=>void;copyLink:(token:unknown)=>Promise<void>;canManage:boolean;standalone?:boolean}){
  const t=translate(locale),write=useReviewWrite(locale);
  const [kind,setKind]=useState("preview"),[days,setDays]=useState("7"),[password,setPassword]=useState(""),[prefill,setPrefill]=useState(false),[created,setCreated]=useState("");
  const canPreview=["待客户预览","待交付","已交付"].includes(status),canDeliver=["待交付","已交付"].includes(status);
  const protectedLink=password.length>=12&&password.length<=128;
  const effectiveKind=canDeliver?kind:"preview";
  const [now,setNow]=useState(()=>Date.now());
  const nextExpiry=links.reduce((earliest,link)=>{
    const expires=Date.parse(String(link.expires_at));
    return Number(link.enabled)&&expires>now?Math.min(earliest,expires):earliest;
  },Infinity);
  useEffect(()=>{
    if(!Number.isFinite(nextExpiry))return;
    const timer=window.setTimeout(()=>setNow(Date.now()),Math.max(0,Math.min(2147483647,nextExpiry-Date.now()+1)));
    return()=>window.clearTimeout(timer);
  },[nextExpiry,now]);
  useDraftRisk(Boolean(password)||write.pending||write.busy);
  const payload={scopeType:"language_task",taskId,fileId,kind:effectiveKind,expiresInDays:Number(days),password,prefillContact:protectedLink&&prefill};
  const settled=(current:boolean)=>{if(current){setPassword("");setPrefill(false);}refresh();};
  const content=<>
    {canManage&&canPreview&&fileId&&<form onFocusCapture={write.rememberFocus} onSubmit={e=>{
      e.preventDefault();setCreated("");
      void write.send<{token:string}>("/api/shares","POST",payload,result=>{
        setCreated(result.token);settled(true);
      },settled);
    }}><fieldset disabled={write.busy}><div className="review-fields">
      <label>{t("链接类型","Link type")}<select value={effectiveKind} onChange={e=>setKind(e.target.value)}><option value="preview">{t("客户预览","Preview")}</option>{canDeliver&&<option value="delivery">{t("客户交付","Delivery")}</option>}</select></label>
      <label>{t("有效期（1–90 天）","Valid for (1–90 days)")}<input required type="number" min={1} max={90} step={1} value={days} onChange={e=>setDays(e.target.value)}/></label>
      <label>{t("访问密码（选填，12–128 字符）","Password (optional, 12–128 characters)")}<input autoComplete="new-password" type="password" minLength={12} maxLength={128} value={password} onChange={e=>{setPassword(e.target.value);if(e.target.value.length<12)setPrefill(false);}}/></label>
    </div><label className="review-checkbox"><input type="checkbox" checked={prefill&&protectedLink} disabled={!protectedLink} onChange={e=>setPrefill(e.target.checked)}/>{t("解锁后预填客户联系人","Prefill customer contact after unlocking")}</label>
      <button className="review-primary">{effectiveKind==="delivery"?t("生成交付链接","Generate delivery link"):t("生成预览链接","Generate preview link")}</button></fieldset>
      {created&&<p role="status">{t("链接已创建","Link created")} <button type="button" onClick={()=>void copyLink(created)}>{t("复制","Copy")}</button></p>}
      {write.message&&<p role="alert">{write.message}</p>}{write.pending&&<button type="button" onClick={()=>void write.check({taskId},payload)}>{t("核对回执","Check receipt")}</button>}
    </form>}
    <ul>{links.map(link=><li key={String(link.id)}><span><b>{link.kind==="delivery"?t("交付","Delivery"):t("预览","Preview")}</b> · {reviewScopeLabel(link,locale)} · {reviewPasswordLabel(link,locale)}</span>
      <small>{t("到期","Expires")} {new Date(String(link.expires_at)).toLocaleDateString(locale==="zh"?"zh-CN":"en-GB")}</small>
      {Number(link.enabled)&&Date.parse(String(link.expires_at))>now?<div className="review-tools"><button type="button" onClick={()=>void copyLink(link.token)}>{t("复制","Copy")}</button>
        <a href={"/share/"+encodeURIComponent(String(link.token))} target="_blank" rel="noreferrer">{t("打开","Open")}</a>
        {canManage&&<RevokeReviewLink shareId={String(link.id)} taskId={taskId} locale={locale} refresh={refresh}/>}</div>:<small>{t("已失效","Inactive")}</small>}</li>)}</ul>
  </>;
  return standalone?<section className="task-review review-link-manager">{content}</section>:
    <details className="task-review review-link-manager"><summary>{t("分享链接","Share links")}</summary>{content}</details>;
}
