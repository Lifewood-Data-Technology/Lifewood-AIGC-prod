// Forward only explicitly safe storage diagnostics; never dump arbitrary server output or error messages.
export function storageDiagnosticOutput(write) {
 let pending='';
 return chunk=>{
  pending+=String(chunk);
  const lines=pending.split(/\r?\n/);pending=lines.pop().slice(-8192);
  for(const line of lines){
   let value;try{value=JSON.parse(line);}catch{continue;}
   if(value?.event!=='storage.operation.failed')continue;
   const safe={};for(const field of ['event','source','command','phase','reason','durationMs','status','attempts'])if(field in value)safe[field]=value[field];
   write('STORAGE_DIAGNOSTIC '+JSON.stringify(safe));
  }
 };
}
