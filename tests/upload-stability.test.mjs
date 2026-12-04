import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {uiModule} from './ui-module.mjs';import {WasabiBucket} from '../runtime/wasabi.ts';import {schemaForVersion} from '../scripts/mysql/verify-schema.mjs';import {migrationNames} from '../scripts/mysql/migrations.mjs';import {readFile} from 'node:fs/promises';import {sqliteDatabase,seed} from './business-deletion-fixture.mjs';
const {createUploadFinalizer}=await import(await uiModule(new URL('../db/direct-upload-finalizer.ts',import.meta.url)));
const {hashUploadFile}=await import(await uiModule(new URL('../lib/upload-hash.ts',import.meta.url)));
test('bounded hash matches original bytes and cancelled jobs do not block later hashes',async()=>{
 const bytes=new Uint8Array(9*1024*1024).fill(37);assert.equal(await hashUploadFile(new Blob([bytes])),createHash('sha256').update(bytes).digest('hex'));
 const controller=new AbortController();controller.abort();await assert.rejects(hashUploadFile(new Blob([bytes]),controller.signal));assert.equal(await hashUploadFile(new Blob(['after'])),createHash('sha256').update('after').digest('hex'));
});
async function fixture(overrides={}){const f=sqliteDatabase();await seed(f.db,'direct_upload_sessions',{id:'owned',registration_id:'registration',actor_email:'editor@example.test',state:'verifying',claim_id:null,result_json:null,cleaned_at:null,expires_at:'2099-01-01',updated_at:'2020-01-01',payload_json:JSON.stringify({endpoint:'/api/production-workspace'}),assets_json:JSON.stringify([{etag:'stored',destinations:[{confirmed:false,copyProtocol:'multipart-receipt-v1',handle:'real-handle'}]}]),...overrides});return f;}
test('background finalization preserves actor and reviewed identity and caps failures across runner restarts',async()=>{const f=await fixture();try{let calls=0;const service={async complete(actor,id,guard){assert.equal(actor,'editor@example.test');assert.equal(id,'owned');assert.ok(guard.values.includes('registration'));calls++;throw Object.assign(Error('injected'),{code:'DIRECT_STORAGE_TIMEOUT'});}};for(let n=0;n<5;n++)await createUploadFinalizer(f.db,service)();assert.equal(calls,3);}finally{f.close();}});
test('unknown background failures are retained and never automatically replayed again',async()=>{const f=await fixture();try{let calls=0;const run=createUploadFinalizer(f.db,{async complete(){calls++;throw Error('unknown');}});await run();await run();assert.equal(calls,1);}finally{f.close();}});
for(const [label,overrides]of Object.entries({busy:{claim_id:'worker'},formal:{payload_json:JSON.stringify({endpoint:'/api/files'})},ready:{state:'ready'},missing:{assets_json:'[{"destinations":[]}]'},legacy:{assets_json:'[{"etag":"stored","destinations":[{"confirmed":false}]}]'},expired:{expires_at:'2020-01-01'}}))test(`background finalizer protects ${label}`,async()=>{const f=await fixture(overrides);try{await createUploadFinalizer(f.db,{complete(){assert.fail('protected record must not be replayed');}})();}finally{f.close();}});
test('only one background pass runs at once',async()=>{const f=await fixture();try{let done,calls=0;const run=createUploadFinalizer(f.db,{async complete(){calls++;await new Promise(r=>{done=r;});}});const first=run();while(!done)await new Promise(r=>setImmediate(r));await run();done();await first;assert.equal(calls,1);}finally{f.close();}});

test('expired worker claim is recoverable but an unknown lease is protected',async()=>{for(const lease of ['2000-01-01',null]){const f=await fixture({claim_id:'crashed',lease_expires_at:lease});try{let calls=0;await createUploadFinalizer(f.db,{async complete(){calls++;}})();assert.equal(calls,lease?1:0);}finally{f.close();}}});

test('protected old records cannot starve later background candidates',async()=>{const f=await fixture();try{for(let n=0;n<10;n++)await seed(f.db,'direct_upload_sessions',{id:'a'+n,registration_id:'old-'+n,actor_email:'editor@example.test',state:'verifying',claim_id:null,result_json:null,cleaned_at:null,expires_at:'2099-01-01',updated_at:'1900-01-01',payload_json:JSON.stringify({endpoint:'/api/production-workspace'}),assets_json:'[{"etag":"stored","destinations":[{"confirmed":false}]}]'});let calls=0;const run=createUploadFinalizer(f.db,{async complete(){calls++;}});await run();await run();assert.equal(calls,1);}finally{f.close();}});

test('foreground contention never consumes the three actual storage recovery attempts',async()=>{const f=await fixture();try{let calls=0;const run=createUploadFinalizer(f.db,{async complete(){calls++;throw Object.assign(Error('foreground busy'),{code:'UPLOAD_VERIFY_BUSY'});}});for(let n=0;n<10;n++)await run();assert.equal(calls,10);assert.equal(f.sqlite.prepare('SELECT count FROM security_rate_limits').get().count,0);}finally{f.close();}});

test('staging maintenance is background, coalesced and serial without leaking actor failures',async()=>{const {createUploadMaintenance}=await import(await uiModule(new URL('../db/upload-maintenance.ts',import.meta.url)));let release;const seen=[],jobs=[];const schedule=createUploadMaintenance(async actor=>{seen.push(actor);if(actor==='first')await new Promise(r=>{release=r;});else if(actor==='bad')throw Error('synthetic');},job=>jobs.push(job));schedule('first');schedule('first');schedule('bad');schedule('last');assert.equal(seen.length,0);while(!release)await new Promise(r=>setImmediate(r));assert.deepEqual(seen,['first']);release();await Promise.all(jobs);assert.deepEqual(seen,['first','bad','last']);});

// Cancellation during a running worker must still stop the upload; it is not a worker failure to fall back from.
test('cancelling a worker digest rejects and terminates without falling back',async()=>{let terminated=0;globalThis.Worker=class{postMessage(){}terminate(){terminated++;}};try{const controller=new AbortController(),pending=hashUploadFile(new Blob(['abc']),controller.signal);await new Promise(r=>setImmediate(r));controller.abort();await assert.rejects(pending);assert.equal(terminated,1);}finally{delete globalThis.Worker;}});
// CSP, bundling or missing module-worker support must not block every upload on the page.
// Each fallback case gets its own module instance: a failed worker load is remembered for the page.
const freshHash=async name=>(await import(await uiModule(new URL('../lib/upload-hash.ts',import.meta.url))+'?'+name)).hashUploadFile;
test('a worker that cannot be constructed falls back to the bounded main-thread digest',async()=>{const hashUploadFile=await freshHash('construct');globalThis.Worker=class{constructor(){throw new Error('blocked by policy');}};try{assert.equal(await hashUploadFile(new Blob(['abc'])),createHash('sha256').update('abc').digest('hex'));}finally{delete globalThis.Worker;}});
test('a worker that fails to load falls back and later jobs stop spawning failing workers',async()=>{const hashUploadFile=await freshHash('load');let created=0;globalThis.Worker=class{constructor(){created++;setTimeout(()=>this.onerror?.(new Event('error')),0);}postMessage(){}terminate(){}};try{for(const text of ['first','second'])assert.equal(await hashUploadFile(new Blob([text])),createHash('sha256').update(text).digest('hex'));assert.equal(created,1);}finally{delete globalThis.Worker;}});

// C2: the background job shares the site-wide verification lock; a foreground client waits only ~32 s on it.
const foregroundCases={uploading:{state:'uploading',lease_expires_at:'2099-01-01',updated_at:'2000-01-01'},completing:{state:'verifying',claim_id:'foreground',lease_expires_at:'2099-01-01',updated_at:'2000-01-01'},'retrying busy completion':{state:'verifying',claim_id:null,lease_expires_at:'2099-01-01',updated_at:'2099-01-01'}};
const otherSession=(id,overrides)=>({id,registration_id:'reg-'+id,actor_email:'other@example.test',state:'uploading',claim_id:null,result_json:null,cleaned_at:null,expires_at:'2099-01-01',payload_json:JSON.stringify({endpoint:'/api/files'}),assets_json:'[]',...overrides});
for(const [label,overrides] of Object.entries(foregroundCases))test(`background finalizer yields while a foreground upload is ${label}`,async()=>{const f=await fixture();try{await seed(f.db,'direct_upload_sessions',otherSession('foreground',overrides));let calls=0;const run=createUploadFinalizer(f.db,{async complete(){calls++;}});for(let n=0;n<3;n++)await run();assert.equal(calls,0);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM security_rate_limits').get().n,0,'yielding must not consume recovery attempts');}finally{f.close();}});
test('idle, expired and other pending recoveries do not block background finalization',async()=>{const f=await fixture();try{for(const [id,overrides] of Object.entries({stale:{state:'uploading',lease_expires_at:'2000-01-01'},crashed:{state:'verifying',claim_id:'gone',lease_expires_at:'2000-01-01',updated_at:'2000-01-01'},waiting:{state:'verifying',lease_expires_at:'2099-01-01',updated_at:'2000-01-01'},expired:{state:'uploading',lease_expires_at:'2099-01-01',expires_at:'2000-01-01'},done:{state:'ready',lease_expires_at:'2099-01-01'}}))await seed(f.db,'direct_upload_sessions',otherSession(id,overrides));let calls=0;await createUploadFinalizer(f.db,{async complete(){calls++;}})();assert.equal(calls,1);}finally{f.close();}});
test('a foreground upload that starts after selection fails the atomic claim guard',async()=>{const f=await fixture();try{let allowed;await createUploadFinalizer(f.db,{async complete(actor,id,guard){await seed(f.db,'direct_upload_sessions',otherSession('late',foregroundCases.uploading));allowed=f.sqlite.prepare('SELECT CASE WHEN ('+guard.sql+') THEN 1 ELSE 0 END AS allowed').get(...guard.values).allowed;}})();assert.equal(allowed,0);}finally{f.close();}});

// C4: reaching the end of the candidate list must not waste the next minute on an empty pass.
test('a lone candidate is attempted on every pass after the cursor wraps',async()=>{const f=await fixture();try{let calls=0;const run=createUploadFinalizer(f.db,{async complete(){calls++;throw Object.assign(Error('busy'),{code:'UPLOAD_SESSION_BUSY'});}});for(let n=0;n<4;n++)await run();assert.equal(calls,4);}finally{f.close();}});
// C5: every outcome is diagnosable from its code, and plain network faults keep the bounded three attempts.
async function captured(level,work){const original=console[level],seen=[];console[level]=value=>seen.push(value);try{await work();}finally{console[level]=original;}return seen;}
test('background finalization logs a classified code and outcome for each deferral',async()=>{const f=await fixture();try{const seen=await captured('warn',()=>createUploadFinalizer(f.db,{async complete(){throw Object.assign(Error('internal detail'),{code:'UPLOAD_PARTS_MISMATCH'});}})());assert.deepEqual(seen.map(({event,code,outcome})=>({event,code,outcome})),[{event:'direct-upload.finalize.deferred',code:'UPLOAD_PARTS_MISMATCH',outcome:'stopped'}]);assert.equal(JSON.stringify(seen).includes('internal detail'),false,'messages are not logged');}finally{f.close();}});
for(const [label,error] of Object.entries({reset:Object.assign(Error('socket'),{code:'ECONNRESET'}),timeout:Object.assign(Error('aborted'),{name:'TimeoutError'})}))test(`a ${label} network fault uses the bounded attempts instead of stopping at once`,async()=>{const f=await fixture();try{let calls=0;const seen=await captured('warn',async()=>{const run=createUploadFinalizer(f.db,{async complete(){calls++;throw error;}});for(let n=0;n<6;n++)await run();});assert.equal(calls,3);assert.ok(seen.every(entry=>entry.outcome==='retry'));}finally{f.close();}});
test('a successful background completion is logged',async()=>{const f=await fixture();try{const seen=await captured('info',()=>createUploadFinalizer(f.db,{async complete(){}})());assert.deepEqual(seen,[{event:'direct-upload.finalize.completed',sessionId:'owned',attempt:1}]);}finally{f.close();}});
// C6: one hung staging cleanup must not block every later account's maintenance.
test('a hung maintenance job times out and later accounts still run',async()=>{const {createUploadMaintenance}=await import(await uiModule(new URL('../db/upload-maintenance.ts',import.meta.url)));const seen=[],jobs=[];const schedule=createUploadMaintenance(async actor=>{seen.push(actor);if(actor==='stuck')await new Promise(()=>{});},job=>jobs.push(job),20);const warnings=await captured('warn',async()=>{schedule('stuck');schedule('next');await Promise.all(jobs);});assert.deepEqual(seen,['stuck','next']);assert.deepEqual(warnings,[{event:'upload.maintenance.timeout'}]);});

// C3: one digest computes at a time, but in 8 MiB steps, so an upload's part digests are not stuck behind another file's whole-file digest.
const mib=1024*1024,sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('part digests interleave ahead of a running whole-file digest',async()=>{const hashUploadFile=await freshHash('interleave');const file=new Uint8Array(3*8*mib).fill(7),part=new Uint8Array(mib).fill(9),order=[];
 const whole=hashUploadFile(new Blob([file])).then(digest=>{order.push('file');return digest;});const small=hashUploadFile(new Blob([part])).then(digest=>{order.push('part');return digest;});
 assert.equal(await whole,sha(file));assert.equal(await small,sha(part));assert.deepEqual(order,['part','file']);});
test('a stream of part digests cannot starve a whole-file digest',async()=>{const hashUploadFile=await freshHash('fair');const order=[];const whole=hashUploadFile(new Blob([new Uint8Array(3*8*mib)])).then(()=>order.push('file'));
 const parts=Array.from({length:12},(_,n)=>hashUploadFile(new Blob([String(n)])).then(()=>order.push('part')));await Promise.all([whole,...parts]);assert.ok(order.indexOf('file')<order.lastIndexOf('part'),'the file digest finishes before the part stream ends');});
class ProtocolWorker{static created=0;static terminated=0;static messages=0;constructor(){ProtocolWorker.created++;this.hash=createHash('sha256');}
 postMessage({file,start,end,last}){ProtocolWorker.messages++;(async()=>{if(end>start)this.hash.update(new Uint8Array(await file.slice(start,end).arrayBuffer()));this.onmessage?.({data:last?{digest:this.hash.digest('hex')}:{ok:true}});})();}
 terminate(){ProtocolWorker.terminated++;}}
test('a multi-step whole-file digest keeps one worker and releases it when done',async()=>{const hashUploadFile=await freshHash('protocol');ProtocolWorker.created=ProtocolWorker.terminated=ProtocolWorker.messages=0;globalThis.Worker=ProtocolWorker;try{const bytes=new Uint8Array(2*8*mib+5).fill(3);assert.equal(await hashUploadFile(new Blob([bytes])),sha(bytes));assert.equal(ProtocolWorker.messages,3,'three bounded 8 MiB steps, no main-thread fallback');assert.equal(ProtocolWorker.created,1);assert.equal(ProtocolWorker.terminated,1);}finally{delete globalThis.Worker;}});
test('a worker read error falls back for that digest only and later digests use a worker again',async()=>{const hashUploadFile=await freshHash('read-error');let created=0;globalThis.Worker=class{constructor(){created++;this.first=created===1;}postMessage(){queueMicrotask(()=>this.onmessage?.({data:this.first?{error:true}:{digest:sha(Buffer.from('second'))}}));}terminate(){}};try{assert.equal(await hashUploadFile(new Blob(['first'])),sha('first'));assert.equal(await hashUploadFile(new Blob(['second'])),sha('second'));assert.equal(created,2);}finally{delete globalThis.Worker;}});
test('cancelling a digest mid-step frees the queue for later digests',async()=>{const hashUploadFile=await freshHash('cancel-queue');let created=0;globalThis.Worker=class{constructor(){this.hang=++created===1;}postMessage({file}){if(!this.hang)file.arrayBuffer().then(b=>this.onmessage?.({data:{digest:sha(Buffer.from(b))}}));}terminate(){}};try{const controller=new AbortController(),stuck=hashUploadFile(new Blob(['abc']),controller.signal),next=hashUploadFile(new Blob(['later']));await new Promise(r=>setImmediate(r));controller.abort();await assert.rejects(stuck);assert.equal(await next,sha('later'));}finally{delete globalThis.Worker;}});

test('background finalization asks the service to record a background completion',async()=>{const f=await fixture();try{let options;await createUploadFinalizer(f.db,{async complete(actor,id,guard,extra){options=extra;}})();assert.equal(options.source,'background');assert.ok(options.signal instanceof AbortSignal,'a yield signal is passed');assert.match(options.foregroundGuard().sql,/^NOT EXISTS\(.* AND id<>\?\)$/,'the registration re-checks foreground activity excluding itself');assert.deepEqual(Object.keys(options).sort(),['foregroundGuard','signal','source']);}finally{f.close();}});
// Migration 0008 is additive: older schema versions stay verifiable and historical rows keep NULL.
test('schema 0008 adds a nullable, checked completion source to direct upload sessions',async()=>{
 assert.equal(migrationNames[7],'0008-upload-completion-source.sql');
 const previous=schemaForVersion('0007'),current=schemaForVersion('0008');
 assert.equal(previous.tables.direct_upload_sessions.columns.completion_source,undefined);assert.equal(previous.tables.direct_upload_sessions.checkConstraints.direct_upload_completion_source,undefined);
 assert.deepEqual(current.tables.direct_upload_sessions.columns.completion_source,{name:'completion_source',type:'text',primaryKey:false,notNull:false,autoincrement:false});
 assert.match(current.tables.direct_upload_sessions.checkConstraints.direct_upload_completion_source.value,/'user', 'background', 'operator'/);
 const sql=await readFile(new URL('../db/mysql/migrations/0008-upload-completion-source.sql',import.meta.url),'utf8');assert.match(sql,/ALTER TABLE `direct_upload_sessions` ADD COLUMN `completion_source` LONGTEXT NULL/);assert.doesNotMatch(sql,/UPDATE|DELETE|DROP/i);
});
// Wasabi documents 500 InternalError / 503 SlowDown as transient. Only the server-side part copy is retried, within its original time budget.
const copyBucket=()=>new WasabiBucket({LIFEWOOD_ENV:'local',MYSQL_HOST:'127.0.0.1',MYSQL_PORT:'3307',MYSQL_DATABASE:'lifewood_aigc',MYSQL_USER:'lifewood',MYSQL_PASSWORD:'synthetic-only',WASABI_BUCKET:'local-aigc',WASABI_PREFIX:'lifewood-local/',WASABI_REGION:'ap-southeast-1',WASABI_ENDPOINT:'https://s3.ap-southeast-1.wasabisys.com',WASABI_ACCESS_KEY_ID:'synthetic-only',WASABI_SECRET_ACCESS_KEY:'synthetic-only'});
function copyScenario(failures){const bucket=copyBucket(),copies=[],completes=[];let checks=0;bucket.client.send=async command=>{const name=command.constructor.name;if(name==='HeadObjectCommand')throw Object.assign(Error('missing'),{name:'NotFound',$metadata:{httpStatusCode:404}});if(name==='CreateMultipartUploadCommand')return {UploadId:'copy-one'};if(name==='UploadPartCopyCommand'){copies.push(command.input);const failure=failures.shift();if(failure)throw failure;return {CopyPartResult:{ETag:'part'}};}if(name==='CompleteMultipartUploadCommand'){completes.push(command.input);return {ETag:'stored'};}if(name==='AbortMultipartUploadCommand')return {};throw Error('unexpected '+name);};
 const run=receipt=>bucket.copy('source','destination','etag','video/mp4','owner',true,receipt??{created:async()=>{},assertCurrent:async()=>{checks++;}});return {bucket,copies,completes,run,checks:()=>checks};}
const storageError=(status,name)=>Object.assign(Error('synthetic '+name),{name,$metadata:{httpStatusCode:status}});
test('a transient Wasabi 500 on the part copy is retried with the same receipt and succeeds',async()=>{const s=copyScenario([storageError(500,'InternalError')]);try{assert.deepEqual(await s.run(),{etag:'stored'});assert.equal(s.copies.length,2);assert.deepEqual(s.copies[0],s.copies[1],'same upload, part and conditional source');assert.equal(s.completes.length,1);assert.ok(s.checks()>=3,'the claim is rechecked before each copy attempt');}finally{s.bucket.client.destroy();}});
test('a part copy that keeps returning 503 stops after three attempts',async()=>{const s=copyScenario([storageError(503,'SlowDown'),storageError(503,'SlowDown'),storageError(503,'SlowDown'),storageError(503,'SlowDown')]);try{await assert.rejects(s.run(),/SlowDown/);assert.equal(s.copies.length,3);assert.equal(s.completes.length,0);}finally{s.bucket.client.destroy();}});
for(const [label,error] of Object.entries({timeout:Object.assign(Error('timeout'),{name:'AbortError'}),denied:storageError(403,'AccessDenied'),precondition:storageError(412,'PreconditionFailed')}))test(`a ${label} part copy failure is not retried`,async()=>{const s=copyScenario([error]);try{await assert.rejects(s.run());assert.equal(s.copies.length,1);}finally{s.bucket.client.destroy();}});
test('a lost upload claim stops part copy retries',async()=>{let checks=0;const s=copyScenario([storageError(500,'InternalError')]);try{await assert.rejects(s.run({created:async()=>{},assertCurrent:async()=>{if(++checks>2)throw Object.assign(Error('claim changed'),{code:'UPLOAD_SESSION_BUSY'});}}),/claim changed/);assert.equal(s.copies.length,1);}finally{s.bucket.client.destroy();}});

// Round 2 / work package 1: the digest backend belongs to each job. A page-wide worker failure must never make a job that
// already advanced on its own healthy worker continue from a non-zero offset on a fresh main-thread hash.
class TrackedWorker{static reset(){TrackedWorker.live=new Set();TrackedWorker.created=0;}
 constructor(){TrackedWorker.created++;TrackedWorker.live.add(this);this.hash=createHash('sha256');}
 postMessage({file,start,end,last}){(async()=>{if(end>start)this.hash.update(new Uint8Array(await file.slice(start,end).arrayBuffer()));if(TrackedWorker.live.has(this))this.onmessage?.({data:last?{digest:this.hash.digest('hex')}:{ok:true}});})();}
 terminate(){TrackedWorker.live.delete(this);}}
const largeBytes=()=>Uint8Array.from({length:2*8*mib+5},(_,n)=>n%251);
async function withWorker(name,Worker,work){const hashUploadFile=await freshHash(name);TrackedWorker.reset();globalThis.Worker=Worker;const warn=console.warn;console.warn=()=>{};
 try{return await work(hashUploadFile);}finally{console.warn=warn;delete globalThis.Worker;}}
test('another job failing to construct its worker does not corrupt a running whole-file digest',async()=>{
 await withWorker('cross-construct',class extends TrackedWorker{constructor(){if(TrackedWorker.created>=1)throw Error('blocked');super();}},async hash=>{
  const bytes=largeBytes(),whole=hash(new Blob([bytes])),part=hash(new Blob(['part']));
  assert.equal(await whole,sha(bytes));assert.equal(await part,sha(Buffer.from('part')));assert.equal(TrackedWorker.live.size,0,'every worker is released');
  assert.equal(await hash(new Blob(['after'])),sha(Buffer.from('after')),'the queue keeps serving later digests');});});
test('another job whose worker fails to load does not corrupt a running whole-file digest',async()=>{
 await withWorker('cross-load',class extends TrackedWorker{constructor(){super();this.broken=TrackedWorker.created>1;if(this.broken)setTimeout(()=>this.onerror?.(new Event('error')),0);}postMessage(message){if(!this.broken)super.postMessage(message);}},async hash=>{
  const bytes=largeBytes(),whole=hash(new Blob([bytes])),part=hash(new Blob(['part']));
  assert.equal(await whole,sha(bytes));assert.equal(await part,sha(Buffer.from('part')));assert.equal(TrackedWorker.live.size,0);});});
for(const [label,event] of [['errors','onerror'],['cannot decode a message','onmessageerror']])test(`a job whose own worker ${label} between steps restarts from byte zero`,async()=>{
 await withWorker('own-'+event,class extends TrackedWorker{postMessage(message){const deliver=this.onmessage;if(!message.last&&!this.failed){this.failed=true;this.onmessage=reply=>{deliver(reply);this[event]?.(new Event('error'));};}super.postMessage(message);}},async hash=>{
  const bytes=largeBytes();assert.equal(await hash(new Blob([bytes])),sha(bytes));assert.equal(TrackedWorker.live.size,0,'the failed worker is terminated');});});
test('cancelling a digest after another job disabled workers rejects, releases its worker and keeps the queue moving',async()=>{
 await withWorker('cross-cancel',class extends TrackedWorker{constructor(){if(TrackedWorker.created>=1)throw Error('blocked');super();}},async hash=>{
  const controller=new AbortController(),whole=hash(new Blob([largeBytes()]),controller.signal),part=hash(new Blob(['part']));
  assert.equal(await part,sha(Buffer.from('part')));controller.abort(new Error('paused'));await assert.rejects(whole,/paused/);
  assert.equal(TrackedWorker.live.size,0);assert.equal(await hash(new Blob(['later'])),sha(Buffer.from('later')));});});

// Round 2 / work package 2: the part-copy budget covers the UploadPartCopy attempts and their backoff (not the receipt
// creation or the conditional completion, which keep their own limits). Once it is spent, no further copy request is sent.
async function withClock(start,work){const realPerf=performance.now,realDate=Date.now;const clock={now:start};
 performance.now=()=>clock.now;Date.now=()=>Math.floor(clock.now);try{return await work(clock);}finally{performance.now=realPerf;Date.now=realDate;}}
const budgetEnd=1_000_000+120_000;
for(const [label,remaining,sent] of [['a receipt check that spends the whole budget',-1,1],['less than one millisecond left',0.6,1],['0.999 ms left',0.999,1],['exactly one millisecond left',1,2],['1.4 ms left',1.4,2]])
 test(`part copy retry with ${label} ${sent===1?'sends no further copy':'may still send within budget'}`,async()=>{
  const failure=storageError(500,'InternalError'),s=copyScenario([failure]);
  try{await withClock(1_000_000,async clock=>{let checks=0;
   const outcome=s.run({created:async()=>{},assertCurrent:async()=>{if(++checks===3)clock.now=budgetEnd-remaining;}});
   if(sent===1){const error=await outcome.then(()=>null,e=>e);assert.equal(error,failure,'the last storage error keeps its classification');}
   else assert.deepEqual(await outcome,{etag:'stored'});
   assert.equal(s.copies.length,sent);assert.equal(s.completes.length,sent-1);});}
  finally{s.bucket.client.destroy();}});
test('a backoff timer that fires after the budget sends no further copy',async()=>{
 const failure=storageError(503,'SlowDown'),s=copyScenario([failure]),realTimeout=globalThis.setTimeout;
 try{await withClock(1_000_000,async clock=>{
  globalThis.setTimeout=(fn,delay,...args)=>{if(delay===1000){clock.now=budgetEnd+500;return realTimeout(fn,0,...args);}return realTimeout(fn,delay,...args);};
  try{assert.equal(await s.run().then(()=>null,e=>e),failure);}finally{globalThis.setTimeout=realTimeout;}
  assert.equal(s.copies.length,1);assert.equal(s.completes.length,0);});}
 finally{globalThis.setTimeout=realTimeout;s.bucket.client.destroy();}});
test('a copy that ran out of budget stops background automation like any exhausted copy failure',async()=>{const f=await fixture();try{
 const seen=await captured('warn',()=>createUploadFinalizer(f.db,{async complete(){throw storageError(500,'InternalError');}})());
 assert.deepEqual(seen,[{event:'direct-upload.finalize.deferred',sessionId:'owned',attempt:1,code:'InternalError',outcome:'stopped'}]);
 assert.equal((await f.db.prepare("SELECT count FROM security_rate_limits WHERE key='upload-finalize:registration'").first()).count,3);}finally{f.close();}});

// Round 2 / work package 3: a timed-out maintenance job stops blocking the queue, but its account stays occupied until the
// underlying work really ends; unfinished underlying jobs are capped and tracked for shutdown.
const maintenanceModule=async()=>(await import(await uiModule(new URL('../db/upload-maintenance.ts',import.meta.url)))).createUploadMaintenance;
const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
function maintenanceProbe(){const running=new Map(),peaks=new Map(),releases=[],started=[];
 const work=actor=>{started.push(actor);const now=(running.get(actor)||0)+1;running.set(actor,now);peaks.set(actor,Math.max(peaks.get(actor)||0,now));
  return new Promise((resolve,reject)=>releases.push({actor,resolve,reject})).finally(()=>running.set(actor,running.get(actor)-1));};
 const release=(actor,fail)=>{const index=releases.findIndex(r=>r.actor===actor);const [r]=releases.splice(index,1);if(fail)r.reject(Error('synthetic'));else r.resolve();};
 return {work,release,peaks,started,running,unfinished:()=>releases.length};}
async function quiet(work){const warn=console.warn;console.warn=()=>{};try{return await work();}finally{console.warn=warn;}}
test('the same account never runs two underlying maintenance jobs, even after a timeout',async()=>{await quiet(async()=>{
 const create=await maintenanceModule(),p=maintenanceProbe(),schedule=create(p.work,()=>{},20);
 schedule('same');await tick();for(let n=0;n<5;n++){await new Promise(r=>setTimeout(r,30));schedule('same');}
 assert.equal(p.peaks.get('same'),1);assert.equal(p.started.length,1,'rescheduling while it runs only marks a rerun');
 p.release('same');await tick();await tick();assert.equal(p.started.length,2,'one merged rerun after the job really ends');assert.equal(p.peaks.get('same'),1);
 p.release('same');await tick();await tick();assert.equal(p.started.length,2,'no further rerun without a new request');});});
test('other accounts keep running while a timed-out job is unfinished, up to the unfinished-job limit',async()=>{await quiet(async()=>{
 const create=await maintenanceModule(),p=maintenanceProbe(),schedule=create(p.work,()=>{},10,3);
 for(const actor of ['a','b','c','d','e'])schedule(actor);for(let n=0;n<10;n++)await new Promise(r=>setTimeout(r,15));
 assert.deepEqual(p.started,['a','b','c'],'no new underlying job starts while three are unfinished');assert.equal(p.unfinished(),3);
 p.release('b');await new Promise(r=>setTimeout(r,30));assert.deepEqual(p.started,['a','b','c','d'],'a released slot lets the queue continue');
 for(const actor of ['a','c','d'])p.release(actor);await new Promise(r=>setTimeout(r,30));assert.deepEqual(p.started,['a','b','c','d','e']);p.release('e');});});
test('a rerun after a timed-out job re-enters the capacity-controlled queue',async()=>{await quiet(async()=>{
 const create=await maintenanceModule(),p=maintenanceProbe(),schedule=create(p.work,()=>{},10,1);
 schedule('x');await new Promise(r=>setTimeout(r,30));schedule('x');schedule('y');await new Promise(r=>setTimeout(r,30));
 assert.deepEqual(p.started,['x'],'the limit of one unfinished job holds both the rerun and the other account');
 p.release('x');await new Promise(r=>setTimeout(r,30));assert.equal(p.started.length,2);assert.equal(p.unfinished(),1,'only one job runs after the release');
 p.release(p.started[1]);await new Promise(r=>setTimeout(r,30));assert.deepEqual([...p.started].sort(),['x','x','y']);p.release(p.started[2]);});});
for(const [label,make] of Object.entries({
 'a synchronous throw':()=>{throw Error('sync');},
 'an asynchronous failure':async()=>{throw Error('async');},
 'success after a timeout':()=>new Promise(r=>setTimeout(r,40)),
 'failure after a timeout':()=>new Promise((_,reject)=>setTimeout(()=>reject(Error('late')),40)),
}))test(`maintenance releases the account after ${label}`,async()=>{await quiet(async()=>{
 const create=await maintenanceModule(),tracked=[];let calls=0;const schedule=create(actor=>{calls++;return make(actor);},job=>tracked.push(job),10,1);
 schedule('z');await new Promise(r=>setTimeout(r,80));await Promise.allSettled(tracked);
 schedule('z');await new Promise(r=>setTimeout(r,80));await Promise.allSettled(tracked);assert.equal(calls,2,'the account and the single slot were released');});});
test('shutdown tracking includes a timed-out underlying job until it really ends',async()=>{await quiet(async()=>{
 const create=await maintenanceModule(),p=maintenanceProbe(),tracked=[];const schedule=create(p.work,job=>tracked.push(job),10);
 schedule('slow');await new Promise(r=>setTimeout(r,40));let ended=false;const all=Promise.allSettled(tracked.slice()).then(()=>{ended=true;});
 await new Promise(r=>setTimeout(r,20));assert.equal(ended,false,'a tracked promise is still waiting for the underlying work');
 p.release('slow');await all;assert.equal(ended,true);});});


// Round 2 / work package 4: a background yield interrupts the part copy, its backoff and the conditional completion,
// keeps the receipt (no AbortMultipartUpload) and sends nothing further.
const yieldReason=()=>Object.assign(new Error('yielded'),{code:'UPLOAD_BACKGROUND_YIELDED'});
function signalledCopy(stage){const bucket=copyBucket(),sent=[],controller=new AbortController();let seenSignal=null;
 bucket.client.send=async(command,options)=>{const name=command.constructor.name;sent.push(name);
  if(name==='UploadPartCopyCommand'){seenSignal=options.abortSignal;
   if(stage==='copy'){controller.abort(yieldReason());if(options.abortSignal.aborted)throw Object.assign(new Error('aborted'),{name:'AbortError'});return {CopyPartResult:{ETag:'part'}};}
   if(stage==='backoff'){setTimeout(()=>controller.abort(yieldReason()),20);throw storageError(500,'InternalError');}
   return {CopyPartResult:{ETag:'part'}};}
  if(name==='CompleteMultipartUploadCommand'){controller.abort(yieldReason());if(options.abortSignal.aborted)throw Object.assign(new Error('aborted'),{name:'AbortError'});return {ETag:'stored'};}
  if(name==='AbortMultipartUploadCommand')return {};throw Error('unexpected '+name);};
 return {bucket,sent,controller,seen:()=>seenSignal};}
for(const stage of ['copy','backoff','complete'])test(`a yield during the ${stage} step stops the copy and keeps its receipt`,async()=>{
 const s=signalledCopy(stage),started=performance.now();let checks=0;
 try{const error=await s.bucket.copy('source','destination','etag','video/mp4','owner',true,{handle:'kept-receipt',created:async()=>{throw Error('a kept receipt is not recreated');},assertCurrent:async()=>{checks++;},signal:s.controller.signal}).then(()=>null,e=>e);
  assert.ok(checks>=1,'the claim is checked before copying');
  assert.equal(error?.code,'UPLOAD_BACKGROUND_YIELDED','the yield reason is reported, not a storage timeout');
  assert.equal(s.sent.includes('AbortMultipartUploadCommand'),false,'the receipt is kept for the next attempt');
  assert.equal(s.sent.filter(n=>n==='UploadPartCopyCommand').length,1,'no further copy is sent');
  assert.equal(s.sent.includes('CompleteMultipartUploadCommand'),stage==='complete');
  if(stage==='backoff')assert.ok(performance.now()-started<900,'the backoff wait ends at the yield, not after one second');
 }finally{s.bucket.client.destroy();}});
test('the copy without a yield signal still uses only its budget timeout',async()=>{
 const bucket=copyBucket();let seen;bucket.client.send=async(command,options)=>{const name=command.constructor.name;if(name==='UploadPartCopyCommand'){seen=options.abortSignal;return {CopyPartResult:{ETag:'part'}};}if(name==='CompleteMultipartUploadCommand')return {ETag:'stored'};throw Error('unexpected '+name);};
 try{assert.deepEqual(await bucket.copy('source','destination','etag','video/mp4','owner',true,{handle:'h',created:async()=>{},assertCurrent:async()=>{}}),{etag:'stored'});assert.equal(seen.aborted,false);}finally{bucket.client.destroy();}});

// Round 2 regression: the native MySQL regression imports the finalizer directly under Node type stripping, so it must
// keep loading without the test transpiler (an extensionless runtime import broke this once).
test('the background finalizer loads directly under Node type stripping',async()=>{const loaded=await import('../db/direct-upload-finalizer.ts?native-load');assert.equal(typeof loaded.createUploadFinalizer,'function');});

// Round 2 follow-up (Codex review): shutdown must not miss a maintenance rerun that becomes due while it waits.
// The real waitUntil/shutdown code; only the lazily used MySQL driver and Wasabi classes are replaced by empty stubs.
async function environmentModule(name){const ts=(await import('typescript')).default;
 let source=ts.transpileModule(await readFile(new URL('../runtime/node-environment.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
 source=source.replace(/from\s+(["'])\.\.\/db\/mysql\/driver\1/,'from "data:text/javascript,export class MySqlDatabase{}"').replace(/from\s+(["'])\.\/wasabi\1/,'from "data:text/javascript,export class WasabiBucket{}"');
 assert.doesNotMatch(source,/from\s+["']\./,'every relative import is accounted for');
 return import('data:text/javascript;base64,'+Buffer.from(source+'\n// '+name).toString('base64'));}
test('a maintenance rerun that becomes due during shutdown is never started outside the shutdown wait',async()=>{await quiet(async()=>{
 const environment=await environmentModule('shutdown-rerun'),create=await maintenanceModule(),p=maintenanceProbe();
 const schedule=create(p.work,environment.waitUntil,10,4,()=>!(environment.shuttingDown?.()??false));
 schedule('same');await new Promise(r=>setTimeout(r,40));schedule('same');assert.equal(p.started.length,1,'the second request is a merged rerun');
 let done=false;const closing=environment.shutdown().then(()=>{done=true;});
 await tick();p.release('same');await closing;
 assert.equal(done,true);assert.equal(p.unfinished(),0,'no maintenance job is still running when shutdown returns');
 assert.equal(p.started.length,1,'the rerun is not started once shutdown began');schedule('later');await tick();assert.equal(p.started.length,1,'new maintenance is refused while closing');});});
test('shutdown also waits for tracked work that starts while it is waiting',async()=>{
 const environment=await environmentModule('shutdown-drain');let releaseFirst,secondDone=false;
 environment.waitUntil(new Promise(r=>{releaseFirst=r;}).then(()=>{environment.waitUntil(new Promise(r=>setTimeout(r,30)).then(()=>{secondDone=true;}));}));
 const closing=environment.shutdown();await tick();releaseFirst();await closing;assert.equal(secondDone,true);});
