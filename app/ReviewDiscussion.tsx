"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useDraftRisk } from "./useLocalDraft";
import { reviewError, reviewJson, reviewUrl, timeLabel, translate, useReviewWrite, type Audience, type Comment, type Locale, type ReviewData, type ReviewPage, type ReviewVersion, type Selection } from "./review-client";

type Target = {versionId:string; visibility:Audience; parent?:Comment};
type Author = {displayName:string;contactEmail:string};
type Props = {source:Selection; data:ReviewData; selected:ReviewVersion; locale:Locale; readTime:(id:string)=>number|null;
  onSeek:(id:string,seconds:number)=>void; onRefresh:()=>void; onQuote?:(row:Comment,version:ReviewVersion)=>void};
const recentAuthors = new Map<string,Author>();
async function authorKey(token:string) {
  // Keep the bearer token out of persistent browser storage.
  const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token));
  return "lifewood-review-author:"+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
}
const sameTarget = (a:Target,b:Target) => a.versionId===b.versionId && a.visibility===b.visibility && a.parent?.id===b.parent?.id;
const authorRole = (role:string,locale:Locale) => role === "customer" ? translate(locale)("客户","Customer") : role === "pm" ? translate(locale)("项目负责人","Project manager") : translate(locale)("销售","Sales");

function CommentForm({target,source,data,locale,readTime,onDirty,onCancel,onSaved}:{target:Target;source:Selection;data:ReviewData;locale:Locale;readTime:Props["readTime"];onDirty:(dirty:boolean)=>void;onCancel:()=>void;onSaved:(close:boolean)=>void}) {
  const t=translate(locale),write=useReviewWrite(locale);
  const [author,setAuthor]=useState<Author>(()=> (source.token && recentAuthors.get(source.token)) || {displayName:data.prefill?.displayName || data.clientName || "",contactEmail:data.prefill?.contactEmail || ""});
  const editedAuthor=useRef(false);
  const [bylineOpen,setBylineOpen]=useState(!author.displayName);
  useEffect(()=>{
    const token=source.token;
    if(!token||recentAuthors.has(token))return;
    let mounted=true;
    void (async()=>{
      try {
        const value=JSON.parse(localStorage.getItem(await authorKey(token))||"null");
        if(mounted&&!editedAuthor.current&&value&&typeof value.displayName==="string"&&typeof value.contactEmail==="string")
          setAuthor({displayName:value.displayName.slice(0,80),contactEmail:value.contactEmail.slice(0,254)});
      } catch { /* Storage is optional. */ }
    })();
    return()=>{mounted=false;};
  },[source.token]);
  const [body,setBody]=useState(""),[at,setAt]=useState<number|null>(null),[notice,setNotice]=useState("");
  const dirty=Boolean(body.trim()||at!==null||write.pending||write.busy);
  useDraftRisk(dirty);
  useEffect(()=>{onDirty(dirty);return()=>onDirty(false);},[dirty,onDirty]);
  const save=(close:boolean)=>{
    if(source.token){
      const submitted={displayName:author.displayName.trim(),contactEmail:author.contactEmail.trim()};
      recentAuthors.set(source.token,submitted);
      void authorKey(source.token).then(key=>localStorage.setItem(key,JSON.stringify(submitted))).catch(()=>{});
    }
    onSaved(close);
  };
  const version=data.versions.find(v=>v.versionId===target.versionId);
  const payload={versionId:target.versionId,...(target.parent?{parentId:target.parent.id}:{}),body:body.trim(),...(at===null?{}:{timecodeSeconds:at}),
      ...(source.token?{token:source.token,displayName:author.displayName.trim(),...(author.contactEmail.trim()?{contactEmail:author.contactEmail.trim()}:{})}:{visibility:target.visibility})};
  return <form className="review-compose" onFocusCapture={write.rememberFocus} onSubmit={event=>{
    event.preventDefault();
    if(!version||!body.trim())return;
    void write.send(reviewUrl(source,"comments").split("?")[0],"POST",payload,()=>save(true),save);
  }}>
    <fieldset disabled={write.busy||!version}>
      <legend>v{version?.number} · {target.visibility==="internal"?t("仅内部可见","Internal only"):t("对客户公开","Visible to the customer")}</legend>
      {target.parent&&<blockquote>{t("回复","Reply to")} {target.parent.displayName} · {target.parent.body}</blockquote>}
      {source.token&&<details className="review-byline" open={bylineOpen} onToggle={e=>setBylineOpen(e.currentTarget.open)}><summary>{t("评论署名","Comment identity")} · {author.displayName}</summary>
        <div className="review-fields"><label>{t("姓名","Name")}<input required maxLength={80} value={author.displayName} onChange={e=>{editedAuthor.current=true;setAuthor({...author,displayName:e.target.value});}}/></label>
        <label>{t("联系邮箱（选填）","Contact email (optional)")}<input type="email" maxLength={254} value={author.contactEmail} onChange={e=>{editedAuthor.current=true;setAuthor({...author,contactEmail:e.target.value});}}/></label></div>
        <small>{t("邮箱仅供负责此项目的团队联系。","Only the assigned team can see your email.")}</small></details>}
      <label>{target.parent?t("回复内容","Reply"):t("评论内容","Comment")}<textarea required maxLength={2000} rows={3} value={body} onChange={e=>setBody(e.target.value)}/></label>
      <div className="review-tools"><button type="button" onClick={()=>{
        if(at!==null){setAt(null);return;}
        const value=readTime(target.versionId);setAt(value);setNotice(value===null?t("请先载入此版本的视频。","Load this version before attaching its time."):"");
      }}>{at===null?t("关联当前时间点","Attach current time"):timeLabel(at)+" ×"}</button>
        <button type="button" onClick={onCancel}>{t("取消","Cancel")}</button>
        <button className="review-primary" disabled={!body.trim()||Boolean(source.token&&!author.displayName.trim())}>{t("发布","Post")}</button></div>
    </fieldset>
    {notice&&<small role="status">{notice}</small>}{write.message&&<p role="alert">{write.message}</p>}
    {write.pending&&<button type="button" disabled={write.busy} onClick={()=>void write.check(source,payload)}>{t("核对回执","Check receipt")}</button>}
  </form>;
}

function Threads({source,locale,scope,audience,selected,data,onSeek,onReply,onQuote,onRefresh}:Pick<Props,"source"|"selected"|"data"|"locale"|"onSeek"|"onQuote"|"onRefresh">&{scope:string;audience:string;onReply:(row:Comment)=>void}) {
  const t=translate(locale), alive=useRef(false), loading=useRef(false);
  const [rows,setRows]=useState<Comment[]>([]),[total,setTotal]=useState<number|null>(null),[next,setNext]=useState<string|null>(null);
  const [replyAfter,setReplyAfter]=useState<Record<string,string|null>>({}),[busy,setBusy]=useState(true),[error,setError]=useState("");
  const params={scope,...(scope==="current"?{versionId:selected.versionId}:{}),...(source.token?{}:{audience})};
  const url=reviewUrl(source,"comments",params);
  const load=useCallback(async(cursor?:string,rootId?:string,signal?:AbortSignal)=>{
    if(loading.current)return;
    loading.current=true;setBusy(true);setError("");
    try{
      const query=new URLSearchParams();if(cursor)query.set("cursor",cursor);if(rootId)query.set("rootId",rootId);
      const page=await reviewJson<ReviewPage>(url+(query.size?"&"+query:""),{signal});
      if(!alive.current||signal?.aborted)return;
      const incoming=page.comments;
      setRows(previous=>Array.from(new Map([...previous,...incoming].map(row=>[row.id,row])).values()));
      if(rootId)setReplyAfter(previous=>({...previous,[rootId]:page.nextCursor||null}));
      else {setTotal(page.total);setNext(page.nextCursor||null);}
    } catch(e){if(alive.current&&!signal?.aborted){setError(reviewError(e,locale));if(e instanceof Error && "status" in e && [401,403,410].includes(Number(e.status)))onRefresh();}}
    finally{if(!signal?.aborted){loading.current=false;if(alive.current)setBusy(false);}}
  },[url,locale,onRefresh]);
  useEffect(()=>{
    alive.current=true;loading.current=false;
    const request=new AbortController();
    queueMicrotask(()=>{if(!request.signal.aborted)void load(undefined,undefined,request.signal);});
    return()=>{alive.current=false;request.abort();};
  },[load]);
  function entry(row:Comment,root:boolean) {
    const version=data.versions.find(v=>v.versionId===row.versionId);
    if(!version)return null;
    return <div className="review-comment-content"><div className="review-comment-meta">
      <strong>{row.displayName}</strong><span>{authorRole(row.authorType,locale)}</span><span>v{version.number}</span>
      {!source.token&&<span>{row.visibility==="internal"?t("内部备注","Internal note"):t("对客公开","Public")}</span>}
      <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString(locale==="zh"?"zh-CN":"en-GB")}</time></div>
      <p>{row.body}</p>{!source.token&&row.contactEmail&&<small>{row.contactEmail}</small>}
      <div className="review-tools">{row.timecodeSeconds!=null&&<button type="button" onClick={()=>onSeek(row.versionId,row.timecodeSeconds!)}>{timeLabel(row.timecodeSeconds)}</button>}
        {root&&<button type="button" onClick={()=>onReply(row)}>{t("回复","Reply")}</button>}
        {root&&row.authorType==="customer"&&onQuote&&<button type="button" onClick={()=>onQuote(row,version)}>{t("引用为修改意见","Quote for revision")}</button>}</div></div>;
  }
  return <><div className="review-total" aria-live="polite">{total!==null&&t("共 "+total+" 条（含回复）",total+" comments including replies")}</div>
    {rows.filter(row=>!row.parentId).map(row=>{
      const cursor=Object.hasOwn(replyAfter,row.id)?replyAfter[row.id]:row.replyCursor;
      return <article key={row.id} className="review-thread" data-visibility={row.visibility}>{entry(row,true)}
        {rows.filter(reply=>reply.parentId===row.id).map(reply=><div className="review-reply" key={reply.id}>{entry(reply,false)}</div>)}
        {cursor&&<button type="button" disabled={busy} onClick={()=>void load(cursor,row.id)}>{t("更多回复","More replies")}</button>}</article>;
    })}
    {busy&&<p role="status">{t("正在读取讨论…","Loading discussion…")}</p>}
    {!busy&&!error&&total===0&&<p>{t("暂无评论，可以留下第一条意见。","No comments yet. Add the first one.")}</p>}
    {error&&<p role="alert">{error} <button type="button" onClick={()=>void load()}>{t("重新读取","Retry")}</button></p>}
    {next&&<button type="button" disabled={busy} onClick={()=>void load(next)}>{t("更多评论","More comments")}</button>}</>;
}

export default function ReviewDiscussion(props:Props) {
  const {locale,selected,source}=props,t=translate(locale);
  const [scope,setScope]=useState("current"),[audience,setAudience]=useState("all"),[target,setTarget]=useState<Target|null>(null);
  const [revision,setRevision]=useState(0),[dirty,setDirty]=useState(false);
  function choose(next:Target|null) {
    if(next&&target&&sameTarget(next,target))return;
    if(dirty&&!window.confirm(t("放弃当前评论草稿？","Discard the current comment draft?")))return;
    setTarget(next);
  }
  const visibleTarget=target&&props.data.versions.some(v=>v.versionId===target.versionId)?target:null;
  return <section className="review-card review-discussion"><h3>{t("讨论","Discussion")}</h3>
    <div className="review-tools"><label>{t("版本范围","Versions")}<select aria-label={t("版本范围","Versions")} value={scope} onChange={e=>setScope(e.target.value)}><option value="current">{t("当前版本","Current version")}</option><option value="all">{t("全部对客版本","All client versions")}</option></select></label>
      {!source.token&&<label>{t("可见范围","Audience")}<select aria-label={t("可见范围","Audience")} value={audience} onChange={e=>setAudience(e.target.value)}><option value="all">{t("全部","Everyone")}</option><option value="public">{t("仅对客公开","Public only")}</option><option value="internal">{t("仅内部备注","Internal only")}</option></select></label>}
      <button type="button" onClick={()=>choose({versionId:selected.versionId,visibility:"public"})}>{t("发表评论","Add comment")}</button>
      {!source.token&&<button type="button" onClick={()=>choose({versionId:selected.versionId,visibility:"internal"})}>{t("写内部备注","Add internal note")}</button>}
    </div>
    {visibleTarget&&<CommentForm key={JSON.stringify([visibleTarget.versionId,visibleTarget.visibility,visibleTarget.parent?.id])} target={visibleTarget} {...props} onDirty={setDirty} onCancel={()=>choose(null)} onSaved={close=>{if(close)setTarget(null);setRevision(n=>n+1);props.onRefresh();}}/>}
    <Threads {...props} key={JSON.stringify([scope,scope==="current"?selected.versionId:null,audience,revision])} scope={scope} audience={audience}
      onReply={row=>choose({parent:row,versionId:row.versionId,visibility:row.visibility||"public"})}/>
  </section>;
}
