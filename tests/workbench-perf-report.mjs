import {readFileSync,writeFileSync} from 'node:fs';
const [destination,...inputs]=process.argv.slice(2);
if(!inputs.length)throw Error('Usage: node tests/workbench-perf-report.mjs report.json samples.jsonl [...]');
const phases=['loginToListMs','firstFilesMs','warmFilesMs','returnMs','loginToFilesMs','coreDecodedBytes','coreEncodedBytes','coreTransferBytes','filesTransferBytes','filesEncodedBytes','filesDecodedBytes','sqlMs','sqlCount','readSqlMs','readCount','serverMs','receiveMs','renderMs','initialDetailCalls','firstDetailCalls','returnReads','filterKept'];
function percentile(values,p) {return values.length?Math.round(values.toSorted((a,b)=>a-b)[Math.ceil(p*values.length)-1]*100)/100:null;}
function detailed(row) {
 const entries=row.resources||[],bounds=row.boundaries||{};
 const platform=entries.filter(e=>new URL(e.path,'http://localhost').pathname.startsWith('/api/platform'));
 const detail=platform.filter(e=>new URL(e.path,'http://localhost').pathname==='/api/platform/files');
 const initial=platform.find(e=>new URL(e.path,'http://localhost').pathname==='/api/platform');
 const first=detail.find(e=>e.start>=(bounds.fileStart??0));
 const timing=name=>first?.serverTiming?.find(t=>t.name===name);
 const observedListNavigation=row.route==='projects'&&Array.isArray(row.resources)&&
   [bounds.fileStart,bounds.backStart,bounds.hotStart].every(Number.isFinite);
 const syncOverlap=first?entries.some(e=>new URL(e.path,'http://localhost').pathname==='/api/sync'&&e.start<first.end&&e.end>first.start):null;
 return {...row,syncOverlap,filterKept:typeof row.filterPreserved==='boolean'?Number(row.filterPreserved):null,coreDecodedBytes:initial?.decoded,coreEncodedBytes:initial?.encoded,coreTransferBytes:initial?.transfer,
   initialDetailCalls:observedListNavigation?detail.filter(e=>e.start<bounds.fileStart).length:null,
   firstDetailCalls:observedListNavigation?detail.filter(e=>e.start>=bounds.fileStart && e.start<bounds.backStart).length:null,
   returnReads:observedListNavigation?platform.filter(e=>e.start>=bounds.backStart && e.start<bounds.hotStart).length:null,
   filesTransferBytes:first?.transfer,filesDecodedBytes:first?.decoded,filesEncodedBytes:first?.encoded,
   sqlMs:timing('sql')?.duration,sqlCount:timing('sql')?Number(timing('sql').description):null,
   readSqlMs:timing('queries')?.duration,readCount:timing('queries')?Number(timing('queries').description):null,
   serverMs:timing('app')?.duration,receiveMs:first?first.end-first.firstByte:null,
   renderMs:first&&Number.isFinite(bounds.fileEnd)?Math.max(0,bounds.fileEnd-first.end):null,
 };
}
const all=inputs.flatMap(file=>readFileSync(file,'utf8').trim().split(/\r?\n/).filter(Boolean).map(line=>detailed(JSON.parse(line))));
const entries=Object.entries(Object.groupBy(all,row=>[row.profile||'calibrated',row.version,row.network,row.route].join('/')));
const groups=Object.fromEntries(entries.map(([key,records])=>{
 const trialIds=records.map(r=>(r.warmup?'warmup':'timed')+'/'+r.iteration);
 if(new Set(trialIds).size!==records.length)throw Error('Duplicate trial for '+key+'; summarize distinct cohorts separately');
 const settings=records.map(r=>JSON.stringify([r.origin,r.chrome,r.latency,r.downloadThroughput,r.uploadThroughput]));
 if(new Set(settings).size!==1)throw Error('Mixed build origin, browser or network conditions in '+key);
 const measured=records.filter(r=>!r.warmup);
 const failureMessages=measured.flatMap(r=>{
   const requests=r.measuredRequests??r.requests??[];
   const signedOut=!r.measuredRequests&&requests.some(([m,p,s])=>m==='DELETE'&&p==='/api/session'&&s===204);
   const completedSync=(r.resources||[]).filter(e=>new URL(e.path,'http://localhost').pathname==='/api/sync').length;
   let successfulSync=0;
   const http=requests.filter(([method,path,status])=>{
    if(path==='/api/sync'&&status===200)successfulSync++;
    // Early harness revisions collected response events through teardown. A subsequent
    // 401 is outside timing only when every sync in the pre-logout Resource Timing
    // snapshot already corresponds to a 200 and the explicit test sign-out succeeded.
    if(signedOut&&method==='GET'&&path==='/api/sync'&&status===401&&completedSync>0&&successfulSync>=completedSync)return false;
    return status>=400&&!(method==='GET'&&path==='/api/session'&&status===401);
   });
   const issues=[r.failure,...(r.errors||[]),...http.map(([method,path,status])=>method+' '+path+' '+status)].filter(Boolean);
   return issues.length?[{iteration:r.iteration,issues}]:[];
 });
 const directoryOverlap=Object.fromEntries([true,false].map(overlap=>{
   const values=measured.filter(r=>r.syncOverlap===overlap&&Number.isFinite(r.sqlMs)).map(r=>r.sqlMs);
   return [overlap?'syncInFlight':'noSyncInFlight',{n:values.length,p50:percentile(values,.5),p95:percentile(values,.95),over100ms:values.filter(v=>v>100).length}];
 }));
 const metrics=Object.fromEntries(phases.map(name=>{const values=measured.map(r=>r[name]).filter(Number.isFinite);return [name,{n:values.length,p50:percentile(values,.50),p95:percentile(values,.95),min:values.length?Math.min(...values):null,max:values.length?Math.max(...values):null}];}).filter(([,v])=>v.n));
 return [key,{warmups:records.filter(r=>r.warmup).length,runs:measured.length,failures:failureMessages.length,failureMessages,directoryOverlap,filterLost:measured.filter(r=>r.filterPreserved===false).length,metrics}];
}));
const gate={};
for(const profile of new Set(all.map(r=>r.profile||'calibrated'))){
 for(const network of ['regular','slow']){
  const lookup=(version,route)=>groups[[profile,version,network,route].join('/')], old=lookup('old','projects'),fresh=lookup('new','projects'),oldFile=lookup('old','files'),newFile=lookup('new','files');
  const p95=(g,k)=>g?.metrics[k]?.p95;
  function gateFor(data,required,assertion) {
   if(data.some(g=>!g||g.runs<30))return 'incomplete';
   if(data.some(g=>g.failures))return 'fail';
   if(data.some(g=>g.warmups<3||required.some(metric=>g.metrics[metric]?.n!==g.runs)))return 'incomplete';
   return assertion()?'pass':'fail';
  }
  gate[profile+'/'+network]={
   listLatency:gateFor([old,fresh],['loginToListMs'],()=>network==='slow'?p95(fresh,'loginToListMs')<=.7*p95(old,'loginToListMs'):p95(fresh,'loginToListMs')<=100+p95(old,'loginToListMs')),
   coreBytes:gateFor([old,fresh],['coreDecodedBytes','coreEncodedBytes','coreTransferBytes'],()=>p95(fresh,'coreDecodedBytes')<=.3*p95(old,'coreDecodedBytes')),
   scopedReads:gateFor([fresh],['initialDetailCalls','firstDetailCalls'],()=>fresh.metrics.initialDetailCalls.max===0&&fresh.metrics.firstDetailCalls.min===1&&fresh.metrics.firstDetailCalls.max===1),
   filesLatency:gateFor([fresh],['firstFilesMs','warmFilesMs'],()=>p95(fresh,'firstFilesMs')<=(network==='slow'?2000:1000)&&p95(fresh,'warmFilesMs')<=200),
   filesDb:gateFor([fresh],['sqlMs','sqlCount','readSqlMs','readCount','serverMs','receiveMs','renderMs','filesTransferBytes','filesEncodedBytes','filesDecodedBytes'],()=>fresh.metrics.sqlCount.min>0&&p95(fresh,'sqlMs')<=100),
   returnToList:gateFor([fresh],['returnMs','filterKept','returnReads'],()=>p95(fresh,'returnMs')<=200&&fresh.metrics.filterKept.min===1&&fresh.metrics.returnReads.max===0),
   directFiles:gateFor([oldFile,newFile],['loginToFilesMs'],()=>p95(newFile,'loginToFilesMs')<=Math.max(1.1*p95(oldFile,'loginToFilesMs'),p95(oldFile,'loginToFilesMs')+250)),
  };
 }
}
writeFileSync(destination,JSON.stringify({method:'nearest rank; errors remain in failure counts; each group requires 30 successful measured runs and 3 warmups',groups,gate},null,2)+'\n');
console.log(JSON.stringify(gate,null,2));
