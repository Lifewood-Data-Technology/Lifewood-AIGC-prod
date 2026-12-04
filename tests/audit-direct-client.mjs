import {uiModule} from './ui-module.mjs';
const {directUpload,resumeDirectUpload}=await import(await uiModule(new URL('../lib/direct-upload-client.ts',import.meta.url)));

/** Test driver acts as the browser. Never loaded by the app or used to proxy a business file. */
export function installAuditStorageTransport(wireFetch){
 globalThis.XMLHttpRequest=class{
  upload={};headers={};controller=new AbortController();
  open(method,url){if(method!=='PUT')throw Error('Only signed browser PUT is allowed');this.url=url;}
  setRequestHeader(key,value){if(key!=='x-amz-checksum-sha256')throw Error('Application credentials must not reach storage');this.headers[key]=value;}
  send(bytes){
   const timer=setTimeout(()=>{this.controller.abort();this.ontimeout?.();},this.timeout||300000);
   void wireFetch(this.url,{method:'PUT',headers:this.headers,body:bytes,credentials:'omit',redirect:'error',signal:this.controller.signal}).then(response=>{this.status=response.status;this.upload.onprogress?.({lengthComputable:true,loaded:bytes.size,total:bytes.size});this.onload?.();},()=>{this.onerror?.();}).finally(()=>clearTimeout(timer));
  }
  abort(){this.controller.abort();this.onabort?.();}
 };
}
export function auditDirectUpload(endpoint,form,send,signal){return directUpload(endpoint,form,send,undefined,signal);}
export function auditResumeUpload(input,file,send,signal){return resumeDirectUpload(input,file,send,undefined,signal);}
