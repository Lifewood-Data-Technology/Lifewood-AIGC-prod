// node tests/workbench-navigation-report.mjs report.json regular.jsonl [slow.jsonl]
import { readFileSync, writeFileSync } from 'node:fs';
const [out,...inputs] = process.argv.slice(2);
if(!out || !inputs.length) throw Error('Specify output and input files');
const rows=inputs.flatMap(file=>readFileSync(file,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse));
const versions=['before','candidate'];
const percentile=(values,fraction)=>{
  if(!values.length) return null;
  return Number(values.sort((a,b)=>a-b)[Math.ceil(values.length*fraction)-1].toFixed(2));
};
const stats=values=>({p50:percentile([...values],0.5),p95:percentile([...values],0.95),max:percentile([...values],1)});
const classify=path=>path.split('?')[0]==='/api/platform'?'core':path.startsWith('/api/platform/files?view=directory')?'directory':path==='/api/platform/files'?'detail':null;
const result={startedAt:rows.map(r=>r.startedAt).sort()[0],finishedAt:rows.map(r=>r.finishedAt).sort().at(-1),
  total:rows.length,warmups:rows.filter(r=>r.warmup).length,failures:rows.filter(r=>r.failure).map(r=>({version:r.version,iteration:r.iteration,flow:r.flow,failure:r.failure})),
  summaries:[],sessions:[],detailResources:[]};
if(new Set(rows.map(r=>JSON.stringify([r.version,r.iteration,r.network,r.flow]))).size!==rows.length) throw Error('Duplicate sessions');
for(const network of new Set(rows.map(r=>r.network))){
  for(const flow of ['files','assets']){
    const group=rows.filter(r=>r.network===network && r.flow===flow && !r.warmup);
    const samples=Object.fromEntries(versions.map(version=>[version,group.filter(r=>r.version===version && !r.failure)]));
    if(!samples.before.length||!samples.candidate.length) throw Error('Missing measured pair');
    const iterations=samples.before.map(r=>r.iteration).sort((a,b)=>a-b);
    if(iterations.join(',')!==samples.candidate.map(r=>r.iteration).sort((a,b)=>a-b).join(',')) throw Error('Incomplete pairs');
    for(const version of versions) {
      const session=samples[version];
      const coldStep=flow==='assets'?'assets-cold':'explorer-cold';
      const wait=[],download=[],render=[],encoded=[],decoded=[];
      const readMismatches=[];
      for(const row of session){
        const counts={core:0,detail:0,directory:0};
        for(const request of row.requests){
          const kind=classify(request.path);
          if(request.method==='GET' && kind) counts[kind]++;
        }
        if(counts.core!==1||counts.detail!==1||counts.directory!==(flow==='files'?1:0))readMismatches.push({iteration:row.iteration,counts});
        const resource=row.resources.find(r=>classify(r.path)==='detail');
        const operation=row.steps.find(s=>s.name===coldStep);
        if(!resource || !operation) throw Error('Missing cold detail evidence');
        wait.push(resource.firstByte-resource.at);
        download.push(resource.end-resource.firstByte);
        render.push(operation.end-resource.end);
        encoded.push(resource.encodedBytes);
        decoded.push(resource.decodedBytes);
      }
      result.sessions.push({network,flow,version,completed:session.length,readMismatches});
      result.detailResources.push({network,flow,version,requestToFirstByteMs:stats(wait),firstByteToEndMs:stats(download),
        responseEndToUsableMs:stats(render),encodedBytes:stats(encoded),decodedBytes:stats(decoded)});
    }
    for(const {name} of samples.before[0].steps){
      const steps=Object.fromEntries(versions.map(version=>[version,samples[version].map(r=>r.steps.find(s=>s.name===name))]));
      if(steps.before.includes(undefined)||steps.candidate.includes(undefined))throw Error('Missing step');
      const summary={network,flow,name,n:iterations.length};
      for(const version of versions) {
        const values=steps[version];
        summary[version]={ms:stats(values.map(s=>s.ms)),readTotals:{}};
        for(const kind of ['core','detail','directory']) summary[version].readTotals[kind]=values.reduce((sum,s)=>sum+s.reads[kind],0);
        summary[version].readMismatches=values.filter(s=>s.reads.core!==0 ||
          s.reads.directory!==Number(name==='directory-cold') ||
          s.reads.detail!==Number(name==='explorer-cold' || name==='assets-cold')).length;
      }
      const baseline=summary.before.ms.p95, current=summary.candidate.ms.p95;
      summary.deltaMs=Number((current-baseline).toFixed(2));
      summary.allowedP95Ms=Number((baseline+Math.max(100,baseline*0.1)).toFixed(2));
      summary.withinComparisonTolerance=current<=summary.allowedP95Ms;
      result.summaries.push(summary);
    }
  }
}
result.acceptance={
  formalTimingRegressions:result.summaries.filter(s=>s.n>=30 && !s.withinComparisonTolerance).map(s=>({network:s.network,flow:s.flow,step:s.name,deltaMs:s.deltaMs})),
  exploratoryTimingFlags:result.summaries.filter(s=>s.n<30 && !s.withinComparisonTolerance).map(s=>({network:s.network,flow:s.flow,step:s.name,deltaMs:s.deltaMs})),
  requestCountFailures:result.sessions.filter(s=>s.readMismatches.length).map(s=>({network:s.network,flow:s.flow,version:s.version,failing:s.readMismatches.length})),
  actionReadFailures:result.summaries.filter(s=>versions.some(v=>s[v].readMismatches)).map(s=>({network:s.network,flow:s.flow,step:s.name,before:s.before.readMismatches,candidate:s.candidate.readMismatches}))
};
writeFileSync(out,JSON.stringify(result,null,2)+'\n');

