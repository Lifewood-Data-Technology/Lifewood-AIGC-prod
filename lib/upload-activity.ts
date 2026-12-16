import {directTransferEnabled,directUpload} from "./direct-upload-client";
import { browserRandomUUID } from "./browser-crypto";
import {uploadDisplayMime,type UploadedFileReference} from "./upload-file-reference";
import {uploadTypeError} from "./upload-policy";
import {workspaceFetch} from "./tab-session";
export const uploadActivityEvent = "lifewood-upload-activity";
export type UploadActivity = {id:string;name:string;size:number;progress:number;phase:"uploading"|"completed"|"failed"|"unconfirmed";owner?:HTMLElement;error?:string;uploadId?:string;savedFile?:UploadedFileReference};
export function uploadOrigin() {
  const selector='dialog:not(.upload-result-dialog),[role="dialog"],.standard-upload-dialog';
  return document.activeElement?.closest<HTMLElement>(selector) || [...document.querySelectorAll<HTMLElement>('dialog[open]:not(.upload-result-dialog)')].at(-1);
}
/** How an upload ended, by its answer (round 7A, Codex reviews 5–6): `completed` only with a receipt that names the stored
 * document by an ID; the upload service's own "not confirmed" comes first, whatever else the answer says; `refused` for a
 * 4xx; `server` for any other answer. The upload panel shows `server` as not confirmed; the new-project form, as before
 * that round, as a failure it sends again. */
export function uploadOutcome(response:Response,receipt:{ok?:unknown;id?:unknown;code?:unknown}|null):"completed"|"unconfirmed"|"refused"|"server" {
  if(receipt?.code==="UPLOAD_UNCONFIRMED")return "unconfirmed";
  if(response.ok)return receipt?.ok===true&&typeof receipt.id==="string"&&receipt.id.trim()!==""?"completed":"unconfirmed";
  return response.status>=400&&response.status<500?"refused":"server";
}
/** Observe existing attachment requests without changing their payload, credentials or response handling. */
export async function uploadWithFeedback(url:string,init:RequestInit,file:File) {
  const error=uploadTypeError(file,url.startsWith('/api/request-documents')?'requirement':'mixed');
  if(error)return new Response(JSON.stringify({ok:false,error}),{status:400,headers:{'content-type':'application/json'}});
  const task:UploadActivity={id:browserRandomUUID(),name:file.name,size:file.size,progress:-1,phase:"uploading",owner:uploadOrigin()};
  const report=()=>window.dispatchEvent(new CustomEvent(uploadActivityEvent,{detail:{...task}}));
  report();
  try {
    const response=directTransferEnabled()&&init.body instanceof FormData?await directUpload(url as "/api/files"|"/api/request-documents",init.body,workspaceFetch,progress=>{task.progress=progress;report();},init.signal):await workspaceFetch(url,init);
    const result=await response.clone().json().catch(()=>null) as {ok?:boolean;id?:string;error?:string;code?:string;uploadId?:string}|null;
    const outcome=uploadOutcome(response,result);
    task.phase=outcome==="completed"?"completed":outcome==="refused"?"failed":"unconfirmed";
    task.error=result?.error;
    if(directTransferEnabled()&&result?.uploadId)task.uploadId=result.uploadId;
    if(task.phase==='completed'&&result?.id)task.savedFile={id:result.id,storage:url.startsWith('/api/request-documents')?'requirement':'file',mimeType:uploadDisplayMime(file)};
    task.progress=100;
    report();
    return response;
  } catch(error) { task.phase="unconfirmed";task.progress=100;report();throw error; }
}
