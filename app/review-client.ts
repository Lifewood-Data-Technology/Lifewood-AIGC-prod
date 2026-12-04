"use client";
import { useEffect, useRef, useState } from "react";
import { workspaceFetch } from "../lib/tab-session";

export type Locale = "zh" | "en";
export type Audience = "public" | "internal";
export type ReviewVersion = {
  versionId: string; number: number; title: string; status: string; publishedAt: string;
  releaseNotes: string; revision: number; hasThumbnail: boolean; commentCount: number; canDownload: boolean;
};
export type ReviewData = {
  scopeType: "language_task"; taskId: string; projectName: string; language: string;
  clientName?: string; kind?: string; expiresAt?: string; taskStatus?: string; versions: ReviewVersion[];
  prefill?: { displayName: string; contactEmail?: string };
};
export type Comment = {
  id: string; versionId: string; parentId: string | null; authorType: string;
  displayName: string; body: string; createdAt: string; timecodeSeconds: number | null;
  visibility?: Audience; contactEmail?: string; replyCursor?: string | null;
};
export type ReviewPage = { comments: Comment[]; total: number; nextCursor?: string | null };
export type Selection = { taskId?: string; token?: string };
export const translate = (locale: Locale) => (zh: string, en: string) => locale === "zh" ? zh : en;
export const timeLabel = (seconds: number) => [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(n => String(n).padStart(2,"0")).join(":");
export function reviewUrl({taskId, token}: Selection, part: "metadata" | "media" | "comments" | "receipt", params: Record<string,string> = {}) {
  const root = "/api/tasks/" + encodeURIComponent(taskId || "") + "/review";
  const path = token ? {metadata:"/api/shares",media:"/api/public-file",comments:"/api/share-review/comments",receipt:"/api/share-review/receipt"}[part] : root + (part === "metadata" ? "" : "/" + part);
  const search = new URLSearchParams(token ? {token,...params} : params).toString();
  return path + (search ? "?" + search : "");
}
export function versionStatus(version: ReviewVersion, locale: Locale, taskStatus?: string) {
  const t = translate(locale);
  switch(version.status) {
    case "delivered": return t("已交付","Delivered");
    case "customer_revision_requested": return t("客户要求修改","Revision requested");
    case "final": return taskStatus==="待交付"?t("待交付","Awaiting delivery"):t("已确认成片","Confirmed final");
    default: return t("待客户预览","Awaiting customer review");
  }
}
function newId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes,(n,i)=>([4,6,8,10].includes(i)?"-":"")+n.toString(16).padStart(2,"0")).join("");
}
export class ReviewError extends Error {
  constructor(readonly status: number, readonly code: string, readonly unconfirmed: boolean) { super(code); }
}
export async function reviewJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await workspaceFetch(url, {...init, cache:"no-store"});
  const data = await response.json();
  if (!response.ok || data.error) throw new ReviewError(response.status, data.code || "", data.outcome === "unconfirmed" || response.status >= 500);
  return data as T;
}
export function reviewError(error: unknown, locale: Locale) {
  const t = translate(locale);
  if (error instanceof ReviewError) {
    if (error.status === 429) return t("请求过于频繁，请稍后重试。","Too many requests. Try again later.");
    if (error.status === 409) return t("内容已变化，请刷新核对后重试。","The record changed. Refresh and review it before retrying.");
    if ([401,403,404,410].includes(error.status)) return t("内容不可用或访问已失效。","This item is unavailable or access has expired.");
    if (error.status < 500) return t("请求未完成，请核对输入。","Request was rejected. Check your input.");
  }
  return t("网络暂不可用，请重试。","Network unavailable. Please retry.");
}
export function useReviewWrite(locale: Locale) {
  const [busy,setBusy] = useState(false), [message,setMessage] = useState("");
  const [pending,setPending] = useState(false);
  const active = useRef(false), lock = useRef(false);
  const ticket = useRef<{key:string;id:string;payload:string;unconfirmed:boolean;settle:(current:boolean)=>void}|null>(null);
  const lastField=useRef<HTMLElement|null>(null);
  function rememberFocus(event:{target:EventTarget}) {
    if(event.target instanceof HTMLElement && event.target.matches("input,textarea,select")) lastField.current=event.target;
  }
  useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  const t = translate(locale);
  async function send<T>(url: string, method: string, payload: object, onSuccess: (result:T)=>void, onReceipt:(current:boolean)=>void) {
    if(lock.current) return;
    const key = JSON.stringify([url,method,payload]);
    if(ticket.current?.key !== key) {
      if(ticket.current?.unconfirmed&&!window.confirm(t("上一笔提交仍可能成功。要将当前更改另作一笔新提交吗？","The earlier submission may still complete. Send your edits as a separate submission?")))return;
      ticket.current={key,id:newId(),payload:JSON.stringify(payload),unconfirmed:false,settle:onReceipt};
    }
    const id = ticket.current.id;
    lock.current=true; setBusy(true); setMessage("");
    try {
      const result = await reviewJson<T>(url,{method,headers:{"content-type":"application/json"},body:JSON.stringify({...payload,submissionId:id})});
      if(active.current) { ticket.current=null;setPending(false);onSuccess(result); }
    } catch(error) {
      if(active.current){
        const uncertain = !(error instanceof ReviewError) || error.unconfirmed;
        if(ticket.current?.id===id)ticket.current.unconfirmed=uncertain;
        setPending(uncertain);
        setMessage(uncertain ? t("提交结果待核对。可查询回执，或用原内容重新提交。","Submission unconfirmed. Check the receipt or resend the same input.") : reviewError(error,locale));
      }
    } finally {lock.current=false;if(active.current)setBusy(false);}
  }
  async function check(source: Selection, currentPayload:object) {
    const sent=ticket.current;
    if(!sent||lock.current)return;
    const focusAtCheck=document.activeElement;
    lock.current=true;setBusy(true);
    try {
      const receipt=await reviewJson<{resultId?:string}>(reviewUrl(source,"receipt",{submissionId:sent.id}));
      if(active.current) {
        if(receipt.resultId) {
          const current=sent.payload===JSON.stringify(currentPayload);
          ticket.current=null;setPending(false);
          setMessage(current?"":t("上一笔提交已确认。当前修改仍是草稿。","Earlier submission confirmed. Your edits remain a draft."));
          sent.settle(current);
          if(!current) {
            const field=lastField.current;
            window.setTimeout(()=>{if(field?.isConnected&&(document.activeElement===document.body||document.activeElement===focusAtCheck))field.focus({preventScroll:true});},0);
          }
        }
        else setMessage(t("尚无完成回执。请稍后核对。","No completed receipt yet. Check again later."));
      }
    } catch(error){if(active.current)setMessage(reviewError(error,locale));}
    finally{lock.current=false;if(active.current)setBusy(false);}
  }
  return {send,check,rememberFocus,busy,pending,message};
}
