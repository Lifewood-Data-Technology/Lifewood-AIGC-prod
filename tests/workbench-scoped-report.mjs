import {readFileSync,writeFileSync} from 'node:fs';
const [out,...inputs]=process.argv.slice(2);
if(!out||!inputs.length)throw Error('Specify input JSONL samples');
const rows=inputs.flatMap(p=>readFileSync(p,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse)).filter(r=>!r.warmup);
if(new Set(rows.map(r=>[r.version,r.network,r.flow,r.iteration].join('/'))).size!==rows.length)throw Error('Duplicate samples');
const stats=xs=>{
 const s=xs.filter(Number.isFinite).sort((a,b)=>a-b);
 const q=f=>s.length?Number(s[Math.ceil(s.length*f)-1].toFixed(2)):null;
 return {n:s.length,p50:q(.5),p95:q(.95),max:q(1)};
};
const groups=[];
for(const key of new Set(rows.map(r=>[r.version,r.network,r.flow].join('/')))){
 const [version,network,flow]=key.split('/'),all=rows.filter(r=>r.version===version&&r.network===network&&r.flow===flow);
 const complete=all.filter(r=>!r.failure);
 for(const mode of ['cold','hot']){
  const metrics=new Map(),requests=new Map(),payloads=new Map();
  const push=(key,n,store=metrics)=>{if(!store.has(key))store.set(key,[]);store.get(key).push(n);};
  for(const row of complete){
   const steps=row.steps.filter(s=>s.mode===mode);
   const by=Object.fromEntries(steps.map(s=>[s.name,s]));
   for(const s of steps)push(s.name,s.ms);
   const first=steps[0].start,end=steps.at(-1).end;
   const calls=row.requests.filter(r=>r.at>=first&&r.at<=end&&r.method==='GET');
   for(const r of row.resources||[]){
    const u=new URL(r.path,'http://localhost'),view=u.searchParams.get('view');
    const core=u.pathname==='/api/platform'&&view==='core';
    if(core? mode!=='cold':r.at<first||r.at>end)continue;
    const name=core?'login-core':u.pathname==='/api/platform/files'?(view==='children'?(u.searchParams.has('project')?'project-children':'folder-children'):view||'all-file-details'):u.pathname==='/api/platform/assets'?view:null;
    if(!name)continue;
    push(name+'-encoded',r.encoded,payloads);push(name+'-decoded',r.decoded,payloads);
   }
   for(const [name,filter] of Object.entries({allFileDetails:p=>p==='/api/platform/files',directory:p=>p.includes('view=directory'),folder:p=>p.includes('view=children'),history:p=>p.includes('view=versions')||p.includes('view=history'),assetCards:p=>p.includes('view=cards'),assetMembers:p=>p.includes('view=members'),thumbnailAccess:p=>p.includes('thumbnail=1')&&p.includes('access=1'),mediaAccess:p=>p.startsWith('/api/files?')&&p.includes('access=1')&&!p.includes('thumbnail=1')}))push(name,calls.filter(r=>filter(r.path)).length,requests);
   if(flow==='assets'){push('cards-to-source',by['asset-detail'].end-first); continue;}
   push('project-click-to-files',by['media-folder'].end-by['project-folder'].start);
   push('entry-to-files',by['media-folder'].end-first);
   push('entry-to-frame',by['preview-frame'].end-first);
   const previewStart=by['preview-dialog'].start,frame=by['preview-frame'].end;
   push('preview-click-to-frame',frame-previewStart);
   const id=row.target.current_version_id;
   const a=row.resources?.filter(r=>r.path.startsWith('/api/files?')&&r.path.includes('id='+id)&&r.path.includes('access=1')&&!r.path.includes('thumbnail=1')&&r.at>=previewStart&&r.end<=frame).at(0);
   if(a){push('preview-click-to-auth-response',a.end-previewStart);push('auth-request-to-first-byte',a.firstByte-a.at);}
   const body=row.media.find(r=>r.at>=previewStart&&r.at<=frame&&r.poster===false&&r.versionKey===id.replace(/-v(\d+)$/,'/$1')&&r.firstBody&&r.status<400);
   if(body){push('preview-click-to-first-object-byte',body.firstBody-previewStart);if(body.end)push('preview-click-to-last-object-byte',body.end-previewStart);}
   const storage=row.storageEvents.find(e=>e.at>=previewStart&&e.at<=frame&&e.version===id&&e.bytes>0&&!e.isPoster);
   if(storage)push('preview-click-to-local-object-send',storage.at-previewStart);
   push('presented-frames',by['preview-frame'].frame.presentedFrames);
  }
  const packed=map=>Object.fromEntries([...map].map(([n,s])=>[n,stats(s)]));
  groups.push({version,network,flow,mode,samples:all.length,completed:complete.length,metrics:packed(metrics),requests:packed(requests),resourceBytes:packed(payloads)});
 }
}
const errors=rows.filter(r=>r.failure).map(r=>({version:r.version,network:r.network,flow:r.flow,iteration:r.iteration,error:r.failure}));
const compare=[];
for(const after of groups.filter(g=>g.version==='candidate')){
 const before=groups.find(g=>g.version==='baseline'&&['network','flow','mode'].every(k=>g[k]===after[k]));
 if(!before)continue;
 for(const [metric,b] of Object.entries(before.metrics)){
  const a=after.metrics[metric];if(!a?.n||metric==='presented-frames')continue;
  const delta=Number((a.p95-b.p95).toFixed(1)),limit=Math.max(100,b.p95*.1);
  compare.push({network:after.network,flow:after.flow,mode:after.mode,metric,nBefore:b.n,nAfter:a.n,beforeP50:b.p50,beforeP95:b.p95,candidateP50:a.p50,candidateP95:a.p95,p95ChangeMs:delta,overPriorTolerance:delta>limit});
 }
}
const report={inputs,measuredSessions:rows.length,errors,groups,compare};
writeFileSync(out,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({sessions:rows.length,errors:errors.length,groups:groups.map(g=>[g.version,g.network,g.flow,g.mode,g.completed])}));
