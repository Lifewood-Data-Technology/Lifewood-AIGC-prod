import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHmac,createHash} from 'node:crypto';
import {readFileSync,mkdirSync,writeFileSync,existsSync,createWriteStream} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';
import {spawn} from 'node:child_process';
import {request as httpRequest} from 'node:http';
import mysql from 'mysql2/promise';
import {mysqlOptions} from '../../db/mysql/config.ts';
import {derivePasswordHash} from '../../db/password-kdf.ts';
import {libraryFolderDefinitions} from '../../db/mysql/library-folders.ts';
import {createRun,cleanupRun,runPaths,readSecrets,egressRecords} from './manager.mjs';
import {childEnv} from './child-env.mjs';
import {freePort} from './system.mjs';
import {insertInto} from './acceptance-data.mjs';
import {startFakeServices,fixtureIdentity} from './hubspot-fake-server.mjs';

export const repo=fileURLToPath(new URL('../../',import.meta.url));
// courier: a Sales account that only follows up deliveries (delivery.manage, requests.create denied).
export const roles={pm:'project',sales:'client',editor:'production',qc:'quality',admin:'system',outsider:'client',courier:'client'};
export const email=role=>`${role}@example.test`;
export const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
/** The settings a recovery rehearsal may change on a restart (`h.start(publicIngress,overrides)`): switches only, never a secret. */
const startOverrideKeys=new Set(['HUBSPOT_SHARED_BINDING_ENABLED','HUBSPOT_SHARED_TICKET_ENABLED','HUBSPOT_TICKET_UPDATE_ENABLED',
 'HUBSPOT_PROJECT_INTAKE_MODE','HUBSPOT_INTAKE_UNIT','HUBSPOT_PROJECT_INTAKE_SINCE','HUBSPOT_CREATE_ENABLED','HUBSPOT_NOTE_ENABLED']);
export async function eventually(check,label,timeout=30000) {
 for(const end=Date.now()+timeout;Date.now()<end;){const value=await check();if(value)return value;await delay(200);}
 throw Error(`Timeout: ${label}`);
}
export function ownedArguments(args=process.argv.slice(2)) {
 if(!args.includes('--owned-docker')||args.some(x=>!['--owned-docker','--live-readonly'].includes(x)))throw Error('Require --owned-docker; no shared database argument is supported');
}
/** Diagnostics leave the run only after removing identities, URLs with query strings and secret-shaped tokens. */
export function sanitizeDiagnostic(value) {
 return String(value??'')
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,'<email>')
  .replace(/\b(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g,'$1?<query>')
  .replace(/\b(password|token|secret|authorization|cookie|signature)\b(\s*[:=]\s*)\S+/gi,'$1$2<redacted>')
  .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g,'<token>')
  .slice(0,4000);
}
/** Print a failed run's sanitized reason; the report carries the step and the same summary. */
export function reportFailure(label,error) {
 console.error(`${label} failed: ${sanitizeDiagnostic(error?.message)}. No acceptance is claimed; see the sanitized tmp/hubspot-stage1 report.`);
 process.exitCode=1;
}

/** `settings` adds or replaces the application's HubSpot settings for one suite (the Project suite turns the Project intake on). */
export async function withHubSpotHarness(run,{expectedChecks,settings={}}={}) {
 ownedArguments();
 // A suite may set the application's HubSpot settings only: never the run's isolation, credentials or routing.
 for(const key of Object.keys(settings))if(!/^HUBSPOT_[A-Z0-9_]+$/.test(key)||['HUBSPOT_ACCESS_TOKEN','HUBSPOT_WEBHOOK_SECRET','HUBSPOT_BIND_HMAC_KEY'].includes(key))throw Error('Suite setting not allowed: '+key);
 const root=join(repo,'tmp','hubspot-owned');
 // skipped counts explicit h.skip() calls; nothing in this suite may be skipped, so PASS requires zero.
 const report={checks:[],skipped:0,skippedChecks:[],currentStep:'harness setup',realHubSpotOutbound:null,egress:null};
 let owned,db,fake;const children=[],appLogs=[];
 const artifacts=join(repo,'tmp','hubspot-stage1',randomUUID());mkdirSync(artifacts,{recursive:true});
 let interrupted=false;
 const interrupt=()=>{interrupted=true;for(const child of children)if(child.pid&&child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');};
 process.once('SIGINT',interrupt);process.once('SIGTERM',interrupt);
 const assertRunning=()=>{if(interrupted)throw Error('Run interrupted');};
 // Socket-level evidence is read before cleanup, on success and on failure alike.
 function measureEgress(){
  if(!owned)return;
  const egress=egressRecords({root,run:owned.run});
  const guardInstalled=egress.some(e=>e.kind==='guard-installed');
  const refused=egress.filter(e=>e.allowed===false).length;
  const hubspot=egress.filter(e=>JSON.stringify(e).includes('api.hubapi.com')).length;
  report.egress={guardInstalled,records:egress.length,refused,hubspotSockets:hubspot};
  report.realHubSpotOutbound=guardInstalled?hubspot:null;
 }
 async function teardown(){
  for(const child of children){
   if(!child.pid||child.exitCode!==null||child.signalCode!==null)continue;
   await new Promise((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);resolve();};
    const timer=setTimeout(()=>{child.removeListener('exit',done);reject(Error('Owned app did not stop; retain owned resources for recovery'));},10000);
    child.once('exit',done);child.kill('SIGTERM');
   });
  }
  await db?.end();await fake?.close();
  if(owned)await cleanupRun({root,run:owned.run});
 }
 let failure=null;
 try {
  owned=await createRun({root,storage:'offline',onProgress:step=>console.log('ISOLATED '+step)});
  assertRunning();
  const paths=runPaths(root,owned.run),values=parseEnv(readFileSync(paths.env,'utf8')),secrets=readSecrets(paths);
  db=await mysql.createConnection(mysqlOptions(values));fake=await startFakeServices();
  const password='Isolated-'+randomBytes(16).toString('base64url')+'-7!';
  const now=new Date().toISOString();
  for(const [role,access] of Object.entries(roles)){
   await insertInto(db,'accounts',{id:'hs-'+role,email:email(role),name:'Aurora '+role,initials:role.slice(0,2).toUpperCase(),access_group:access,status:'active',must_change_password:0,management_revision:1});
   const salt=randomBytes(16);
   await insertInto(db,'account_credentials',{email:email(role),password_hash:await derivePasswordHash(password,salt,600000),password_salt:salt.toString('hex'),iterations:600000,updated_at:now});
  }
  for(const [key,value] of Object.entries({requireStrongPasswords:'true',lockRepeatedFailures:'true',sessionDuration:'12',securityAlerts:'true',dataIntegrityVersion:'2026-09-20-v4'}))
   await db.execute('INSERT INTO settings(`key`,value,updated_at) VALUES (?,?,?)',[key,value,now]);
  await insertInto(db,'account_permissions',{id:randomUUID(),account_email:email('pm'),permission_key:'integrations.hubspot.bind',allowed:1,updated_by:email('admin'),updated_at:now});
  for(const [id,parent,code,zh,en,path,depth,nodeType,sort] of libraryFolderDefinitions)
   await insertInto(db,'aigc_folders',{id,language_project_id:'',parent_folder_id:parent,folder_code:code,name:en,name_zh:zh,name_en:en,path_cache:path,depth,node_type:nodeType,sort_order:sort,is_system:1,created_by:email('admin')});
  await insertInto(db,'account_permissions',{id:randomUUID(),account_email:email('courier'),permission_key:'requests.create',allowed:0,updated_by:email('admin'),updated_at:now});
  await insertInto(db,'clients',{id:'hs-client',name:'Aurora Studio',owner_email:email('sales'),status:'Active',revision:1});
  await db.execute("INSERT INTO hubspot_connections(id,singleton,portal_id,pipeline_id,mode,outbound_milestones,cursor_json,revision) VALUES ('hs-connection',1,?,?,'readonly_poll',1,'{}',1)",[fixtureIdentity.portal,fixtureIdentity.pipeline]);
  const proxy=randomBytes(36).toString('base64url'),webhookSecret=randomBytes(32).toString('hex');
  // Public ingress bindings are file-only for the launcher (scripts/mysql/environment.mjs), so the
  // public instance reads a private copy of the owned env file with the two bindings appended.
  const publicEnv=join(paths.dir,'isolated-public.env');
  const env={LIFEWOOD_ENV_FILE:paths.env,LIFEWOOD_EXPECT_ENV:'audit',LIFEWOOD_AUDIT_RUN:owned.run,NODE_ENV:'production',
   ZHIPU_API_KEY:'',MFA_ENCRYPTION_KEY:secrets.mfa,LIFEWOOD_ISOLATED_EGRESS_LOG:paths.egress,LIFEWOOD_HUBSPOT_FIXTURE_ORIGIN:fake.origin,
   HUBSPOT_ENABLED:'0',HUBSPOT_PORTAL_ID:fixtureIdentity.portal,HUBSPOT_PIPELINE_ID:fixtureIdentity.pipeline,HUBSPOT_APP_ID:fixtureIdentity.app,
   HUBSPOT_TIME_ZONE:'Asia/Singapore',HUBSPOT_SOURCE_ID:fixtureIdentity.source,HUBSPOT_ACCESS_TOKEN:'isolated-no-remote-credential',
   HUBSPOT_WEBHOOK_MODE:'v3',HUBSPOT_WEBHOOK_SECRET:webhookSecret,HUBSPOT_BIND_HMAC_KEY:randomBytes(32).toString('hex'),
   HUBSPOT_COMPANY_CLIENTS:JSON.stringify({'22':'hs-client'}),HUBSPOT_OWNER_EMAILS:JSON.stringify({'91':email('sales')}),
   HUBSPOT_CREATE_ENABLED:'0',HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED:'0',HUBSPOT_NOTE_ENABLED:'0',...settings};
  const h={db,fake,report,artifacts,password,paths,values,origin:null,publicOrigin:'https://hubspot-isolated.example.test',
   step(name){assertRunning();report.currentStep=name;},
   check(name){assertRunning();report.checks.push(name);console.log('PASS '+name);},
   skip(name){report.skipped++;report.skippedChecks.push(name);console.log('SKIP '+name);},
   async rows(sql,args=[]){assertRunning();return (await db.execute(sql,args))[0];},
   /** `overrides`: HubSpot settings for this start only (a recovery rehearsal restarts the same build with flags off).
    * Only the switches a rehearsal changes are accepted, so no secret can be passed this way (release review 2026-12-16). */
   async start(publicIngress=false,overrides={}){
    for(const key of Object.keys(overrides))if(!startOverrideKeys.has(key))throw Error('Start override not allowed: '+key);
    const port=await freePort([Number(values.MYSQL_PORT)]),server=join(repo,'dist-mysql','launcher','server.mjs');
    assert.ok(existsSync(server),'Build first');
    if(publicIngress)writeFileSync(publicEnv,readFileSync(paths.env,'utf8').trimEnd()+`\nLIFEWOOD_PUBLIC_ORIGIN=${h.publicOrigin}\nLIFEWOOD_PUBLIC_PROXY_TOKEN=${proxy}\n`,{mode:0o600});
    // `--import` takes a module URL: a Windows path such as D:\... would parse as scheme "d:".
    const child=spawn(process.execPath,['--import',new URL('./egress-guard.mjs',import.meta.url).href,
     '--import',new URL('./hubspot-preload.mjs',import.meta.url).href,server],{cwd:repo,windowsHide:true,
     env:childEnv({...env,...overrides,PORT:String(port),HUBSPOT_ENABLED:publicIngress?'0':'1',...(publicIngress?{LIFEWOOD_ENV_FILE:publicEnv}:{})},process.env,{test:false}),stdio:['ignore','pipe','pipe']});
    children.push(child);let exited=false;child.once('exit',()=>{exited=true;});child.once('error',()=>{exited=true;});
    // Application output stays in the owned run directory (it can contain synthetic identities and
    // signed storage URLs); only a sanitized tail is copied to the artifacts when the run fails.
    const log=join(paths.dir,`hubspot-app-${port}.log`),out=createWriteStream(log,{mode:0o600});
    child.stdout.pipe(out,{end:false});child.stderr.pipe(out,{end:false});appLogs.push(log);
    const origin=`http://localhost:${port}`;
    await eventually(async()=>{assert.ok(!exited,'Built app exited (sanitized log tail kept with the report)');try{return (await fetch(origin+'/api/session',{signal:AbortSignal.timeout(1500)})).status===401||publicIngress&&await fetch(origin,{signal:AbortSignal.timeout(1500)}).then(r=>r.status===400||r.status===403);}catch{return false;}},'built app readiness',60000);
    if(!publicIngress)h.origin=origin;
    return {origin,port};
   },
   /** Stops the apps this run started, as teardown does, so the same database can be served again with other settings. */
   async stopApp(){
    for(const child of children){
     if(!child.pid||child.exitCode!==null||child.signalCode!==null)continue;
     await new Promise((resolve,reject)=>{
      const done=()=>{clearTimeout(timer);resolve();};
      const timer=setTimeout(()=>{child.removeListener('exit',done);reject(Error('Owned app did not stop'));},10000);
      child.once('exit',done);child.kill('SIGTERM');
     });
    }
    h.origin=null;
   },
   async login(role){
    const proof=randomBytes(32).toString('hex'),headers={'content-type':'application/json','x-lifewood-tab':proof,origin:h.origin};
    const prepare=await fetch(h.origin+'/api/session',{method:'PUT',headers});assert.equal(prepare.status,204,'session preparation');
    headers.cookie=prepare.headers.get('set-cookie')?.split(';',1)[0];assert.ok(headers.cookie);
    const response=await fetch(h.origin+'/api/session',{method:'POST',headers,body:JSON.stringify({email:email(role),password})});assert.equal(response.status,200,`${role} sign in`);
    return {role,headers,async send(path,body,method=body===undefined?'GET':'POST'){
     return fetch(h.origin+path,{method,headers:{...headers,...(path==='/api/workflow'?{'x-lifewood-submission':randomUUID()}: {})},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(120000)});
    }};
   },
   async action(actor,action,payload){const r=await actor.send('/api/workflow',{action,payload:Object.fromEntries(Object.entries(payload).map(([k,v])=>[k,String(v)]))});assert.equal(r.status,200,action);return r.json();},
   /** A workflow call that must be refused with this status and code. */
   async refused(actor,action,payload,status,code){
    const r=await actor.send('/api/workflow',{action,payload:Object.fromEntries(Object.entries(payload).map(([k,v])=>[k,String(v)]))});
    const body=await r.json().catch(()=>({}));assert.equal(r.status,status,`${action} refusal status`);if(code)assert.equal(body.code,code,`${action} refusal code`);return body;
   },
   async sync(actor){
    for(let attempt=0;attempt<3;attempt++){
     const r=await actor.send('/api/integrations/hubspot/sync',{});
     if(r.status!==429){assert.equal(r.status,202,'scoped sync accepted');return r.json();}
     const seconds=Math.min(90,Math.max(1,Number(r.headers.get('retry-after'))||61));
     for(let second=0;second<seconds;second++){assertRunning();await delay(1000);}
    }
    throw Error('Sync rate limit did not recover');
   },
   /** Isolated fixture setup only. Production policy changes go through the dual-approval policy
    * action (independent approvers, signed revision); this suite tests delivery and transport, not
    * the policy workflow, so it moves the owned database row directly and says so in the report. */
   async setMode(mode){
    await db.execute("UPDATE hubspot_connections SET mode=?,revision=revision+1 WHERE id='hs-connection'",[mode]);
    report.fixturePolicy=`mode=${mode} set directly in the owned database (dual-approval policy not exercised)`;
   },
   /** Isolated fixture setup only: the product has no action that hands a live project to another
    * Sales while the customer stays with its owner, so the owned row is set directly (never a status). */
   async setProjectSales(projectId,salesEmail){
    await db.execute('UPDATE projects SET sales_email=?,revision=revision+1 WHERE id=?',[salesEmail,projectId]);
    report.fixtureSales=`project sales_email reassigned directly in the owned database to model a customer owned by another Sales`;
   },
   async webhook(port,event,options={}){
    const path='/api/integrations/hubspot/webhook',body=JSON.stringify([event]),stamp=String(Date.now()-(options.stale?301000:0));
    const signature=createHmac('sha256',webhookSecret).update('POST'+h.publicOrigin+path+body+stamp).digest('base64');
    return new Promise((resolve,reject)=>{
     const req=httpRequest({hostname:'127.0.0.1',port,path,method:'POST',headers:{host:new URL(h.publicOrigin).host,'content-type':'application/json',
      'x-forwarded-proto':'https','x-forwarded-for':'203.0.113.10','x-lifewood-proxy-token':proxy,'x-hubspot-request-timestamp':stamp,
      'x-hubspot-signature-v3':options.bad?'x'.repeat(signature.length):signature}},res=>{res.resume();res.on('end',()=>resolve({status:res.statusCode,headers:res.headers}));});req.on('error',reject);req.setTimeout(10000,()=>req.destroy(Error('Webhook timeout')));req.end(body);
    });
   },
  };
  await run(h);
  report.currentStep='egress verification';
  assert.ok(fake.calls.some(c=>c.kind==='hubspot'),'Real worker must have used the local transport');
  measureEgress();
  assert.equal(report.egress.guardInstalled,true,'Socket-level egress guard evidence is required');
  assert.equal(report.egress.refused,0,'Unexpected external socket attempt');
  assert.equal(report.realHubSpotOutbound,0,'No real HubSpot socket attempt is permitted');
  assert.equal(report.skipped,0,'No check may be skipped');
  if(expectedChecks!==undefined)assert.equal(report.checks.length,expectedChecks,'Every planned check must run');
  report.status='PASS';delete report.currentStep;
 } catch(error) {
  failure=error;
  report.status='FAILED';
  report.failedStep=report.currentStep;delete report.currentStep;
  report.failure=sanitizeDiagnostic(error?.message);
  report.errorCode=String(error?.message).startsWith('HUBSPOT_CUSTOMER_CONFIRMATION_NO_OUTBOX')?'HUBSPOT_CUSTOMER_CONFIRMATION_NO_OUTBOX':/^[A-Z0-9_]+$/.test(error?.code||'')?error.code:'ASSERTION_OR_ENVIRONMENT';
  try{measureEgress();}catch{report.egress={error:'unreadable'};}
  for(const log of appLogs)try{
   const tail=readFileSync(log,'utf8').split(/\r?\n/).filter(Boolean).slice(-40).map(sanitizeDiagnostic).join('\n');
   if(tail)writeFileSync(join(artifacts,'app-log-tail-'+log.match(/(\d+)\.log$/)[1]+'.txt'),tail+'\n');
  }catch{/* log unavailable: the report still carries the failed step */}
 }
 finally {
  try{await teardown();report.cleanup='complete';}
  finally {
   process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',interrupt);
   if(report.cleanup!=='complete'){report.status='FAILED';report.cleanup='requires-owned-run-recovery';}
   writeFileSync(join(artifacts,'report.json'),JSON.stringify(report,null,2)+'\n');
   console.log(JSON.stringify({status:report.status,passed:report.checks.length,skipped:report.skipped,failedStep:report.failedStep,artifacts,realHubSpotOutbound:report.realHubSpotOutbound,cleanup:report.cleanup}));
  }
 }
 if(failure)throw failure;
}

export async function webhookChecks(h) {
 h.step('webhook public ingress start');
 const pub=await h.start(true),base={portalId:'700',appId:'900',objectId:'910000001',subscriptionType:'ticket.propertyChange',subscriptionId:'11',eventId:'12'};
 for(const [name,event,options] of [['signature',base,{bad:true}],['stale',base,{stale:true}],['portal',{...base,portalId:'701'},{}],['app',{...base,appId:'901'},{}]]){
  h.step('webhook rejects '+name);
  const r=await h.webhook(pub.port,event,options);assert.ok(r.status>=400&&r.status<500,name);
  assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_webhook_events'))[0].n),0);h.check('webhook rejects '+name);
 }
 h.step('webhook lock 503');
 const lock=await mysql.createConnection(mysqlOptions(h.values));
 try {
  await lock.execute("SELECT GET_LOCK(CONCAT(DATABASE(),':lifewood-batch'),0)");
  const busy=await h.webhook(pub.port,base);assert.equal(busy.status,503);assert.equal(busy.headers['retry-after'],'2');
  assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_webhook_events'))[0].n),0);
 } finally {await lock.execute("SELECT RELEASE_LOCK(CONCAT(DATABASE(),':lifewood-batch'))");await lock.end();}
 await delay(300);assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_webhook_events'))[0].n),0);h.check('webhook lock 503 no late commit');
 h.step('webhook duplicate');
 for(let i=0;i<2;i++)assert.ok((await h.webhook(pub.port,base)).status<300);
 assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_webhook_events'))[0].n),1);h.check('webhook duplicate exactly one receipt');
}

export async function intake(h) {
 h.step('worker app start and sign in');
 await h.start();const actors={};for(const role of Object.keys(roles))actors[role]=await h.login(role);
 h.step('readonly intake and role isolation');
 for(const role of ['admin','editor','qc']){
  assert.equal((await actors[role].send('/api/integrations/hubspot/sync',{})).status,403);
  const data=await (await actors[role].send('/api/platform')).json();assert.equal(data.hubspot,undefined);
 }
 const initialWrites=h.fake.writes.length;
 await h.sync(actors.sales);
 const request=await eventually(async()=>{const rows=await h.rows("SELECT r.* FROM project_requests r JOIN hubspot_object_links l ON l.request_id=r.id WHERE l.external_object_id='910000001'");return rows[0];},'ticket intake');
 assert.equal(request.creation_mode,'hubspot_intake');assert.equal(h.fake.writes.length,initialWrites);h.check('readonly intake and role isolation');
 return {actors,request};
}

export async function accept(h,actors,request,{taskScope=false}={}) {
 const label=taskScope?'PM accept single-task scope':'PM accept whole-project scope';
 h.step(label);
 const videos=JSON.stringify([{code:'V1',name:'Aurora film',languages:['en-US'],requirements:'Create the agreed film',dueDate:request.due_date,priority:'standard'}]);
 const payload={requestId:request.id,expectedRevision:request.revision,expectedPlanVersion:request.plan_version,projectDueDate:request.due_date,videos,...(taskScope?{}:{hubspotScope:'project'})};
 const denied=await actors.editor.send('/api/workflow',{action:'project.request.accept',payload});assert.ok(denied.status>=400);
 await h.action(actors.pm,'project.request.accept',payload);
 const [link]=await h.rows('SELECT * FROM hubspot_object_links WHERE request_id=?',[request.id]);assert.ok(link.project_id);
 const tasks=await h.rows('SELECT * FROM language_projects WHERE project_id=?',[link.project_id]);assert.equal(tasks.length,1);assert.equal(tasks[0].language_code,'en-US');
 assert.equal(link.language_project_id,taskScope?tasks[0].id:null);
 h.check(label+' and create language task');return {link,task:tasks[0]};
}

export async function uploadFinal(h,actor,task) {
 // Existing repository-owned small MP4, no real customer media.
 const bytes=readFileSync(join(repo,'prototypes','phase1-review-20261204','media','v2.mp4'));
 const id=randomUUID(),body={id,endpoint:'/api/production-workspace',fields:{task:task.id,purpose:'final',category:'final'},
  file:{name:'aurora-final.mp4',type:'video/mp4',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}};
 const control=async(path,data)=>{const r=await actor.send(path,data);if(r.status!==200)throw Error(`direct upload control ${data?.action??'state'} returned ${r.status} ${(await r.json().catch(()=>({}))).code??''}`);return r.json();};
 await control('/api/direct-uploads',body);
 const path='/api/direct-uploads/'+id,state=await control(path);
 const size=state.partSize;assert.ok(size>0);
 for(let offset=0,n=1;offset<bytes.length;offset+=size,n++){
  const part=bytes.subarray(offset,offset+size),sha256=createHash('sha256').update(part).digest('base64');
  const permit=await control(path,{action:'part',slot:'file',number:n,sha256});
  const put=await fetch(h.fake.origin+'/storage/browser?url='+encodeURIComponent(permit.url),{method:'PUT',body:part,headers:permit.headers});assert.equal(put.status,200);
 }
 await control(path,{action:'complete'});
 await eventually(async()=>{const s=await control(path);assert.notEqual(s.state,'failed','upload completion');return s.state==='ready';},'uploaded final',60000);
 const [staged]=await h.rows("SELECT id FROM production_staged_files WHERE id=? AND state='ready'",[id]);assert.ok(staged);
 return {id,current_version_id:id};
}

export async function prepareCustomerPreview(h,actors,task) {
 h.step('assign editor and QC');
 await h.action(actors.pm,'project.language.assign',{languageProjectId:task.id,editorEmail:email('editor'),reviewerEmail:email('qc')});h.check('assign editor and QC');
 h.step('direct multipart upload');
 const file=await uploadFinal(h,actors.editor,task);h.check('direct multipart upload with checksums');
 h.step('production submit and QC approval');
 const [assigned]=await h.rows('SELECT revision FROM language_projects WHERE id=?',[task.id]);
 const submissionId=randomUUID(),submission={submissionId,languageProjectId:task.id,expectedRevision:String(assigned.revision),kind:'final',
  fileIds:JSON.stringify([file.id]),categories:JSON.stringify({[file.id]:'final'}),finalVersionId:file.id,materialsConfirmed:'true',percent:'100',note:'Ready for quality review'};
 const submitted=await actors.editor.send('/api/production-workspace',submission);assert.equal(submitted.status,200,'production workspace submit');
 const duplicate=await actors.editor.send('/api/production-workspace',submission);assert.equal(duplicate.status,200);assert.deepEqual(await duplicate.json(),await submitted.json());
 assert.equal((await h.rows('SELECT id FROM production_submission_receipts WHERE id=?',[submissionId])).length,1);
 const checklist=JSON.stringify(Object.fromEntries(['content','visual','continuity','audio','copy','brand','technical','compliance'].map(k=>[k,'pass'])));
 await h.action(actors.qc,'quality.review',{fileId:file.current_version_id,result:'approved',comments:'All checks passed',checklist,issues:'[]'});
 const [ready]=await h.rows('SELECT status,revision FROM language_projects WHERE id=?',[task.id]);assert.equal(ready.status,'待客户预览');h.check('production submit and QC approval');
 return {file,ready};
}

export async function finishLifecycle(h,actors,scope,{lostResponse=false,readonly=false,deliveryOnly=false,appliedUpdate=null}={}) {
 const {task,link}=scope;
 const {file,ready}=await prepareCustomerPreview(h,actors,task);
 await h.setMode(readonly?'readonly_poll':'controlled_bidirectional');
 // The signer is the project's Sales; the delivery-only variant hands this project to a Sales who
 // has delivery.manage but no requests.create while the customer stays owned by another Sales.
 const signer=deliveryOnly?actors.courier:actors.sales;
 if(deliveryOnly){
  h.step('delivery-only Sales scope');
  await h.setProjectSales(link.project_id,email('courier'));
  assert.equal((await h.rows('SELECT c.owner_email FROM projects p JOIN clients c ON c.id=p.client_id WHERE p.id=?',[link.project_id]))[0].owner_email,email('sales'));
  const view=(await (await signer.send('/api/platform')).json()).hubspot;
  assert.ok(view,'delivery-only Sales receives the delivery summary');
  assert.equal(view.requestsAccess,false);assert.equal(view.createEnabled,false);assert.deepEqual(view.actions,[]);
  assert.ok(view.links.some(item=>item.id===link.id),'own sign-off project link is visible');
  // Only its own project: no other Sales' projects, no history-only or staging tickets, no intake data.
  for(const item of view.links){
   assert.equal(item.projectId,link.project_id);assert.deepEqual(item.actions,[]);
   assert.equal(item.requestId,null);assert.equal(item.subject,null);assert.equal(item.description.original,null);
  }
  assert.equal((await signer.send('/api/integrations/hubspot/sync',{})).status,403);
  assert.equal((await signer.send('/api/integrations/hubspot/bind/lookup',{projectId:link.project_id,languageProjectId:null,ticketId:link.external_object_id})).status,403);
  assert.equal((await signer.send(`/api/integrations/hubspot/links/${link.id}/diff`)).status,403);
  h.check('delivery-only Sales sees only its own close scope without requests access');
 }
 const before=h.fake.writes.length;
 const feedback={fileId:file.current_version_id,languageProjectId:task.id,expectedRevision:ready.revision,comments:'Customer approved this final'};
 const unchanged=async()=>{
  assert.equal((await h.rows('SELECT status,revision FROM language_projects WHERE id=?',[task.id]))[0].status,'待客户预览');
  assert.equal((await h.rows('SELECT COUNT(*) n FROM deliveries WHERE language_project_id=?',[task.id]))[0].n,0);
  const jobs=await h.rows('SELECT sequence_no,operation,state FROM hubspot_sync_jobs WHERE link_id=?',[link.id]);
  assert.deepEqual(jobs.map(j=>[Number(j.sequence_no),j.operation,j.state]),appliedUpdate===null?[]:[[appliedUpdate,'update','applied']]);
 };
 h.step('customer sign-off acceptance rules');
 const denied=await actors.editor.send('/api/workflow',{action:'project.deliver',payload:{fileId:file.current_version_id,acceptance_status:'Accepted'}});assert.ok(denied.status>=400);
 await h.refused(signer,'sales.customer_feedback',{...feedback,decision:'confirmed',acceptance_status:'Partially Accepted'},422,'HUBSPOT_ACCEPTANCE_INVALID');
 await h.refused(signer,'sales.customer_feedback',{...feedback,decision:'revision',comments:'Please adjust',acceptance_status:'Accepted'},422,'HUBSPOT_ACCEPTANCE_NOT_APPLICABLE');
 if(!readonly){
  // A ready close without an explicit status rolls the whole approval back.
  await h.refused(signer,'sales.customer_feedback',{...feedback,decision:'confirmed'},422,'HUBSPOT_ACCEPTANCE_REQUIRED');
 }
 await unchanged();
 h.check(readonly?'customer sign-off rejects partial and revision acceptance':'customer sign-off requires explicit Accepted and rolls back refusals');
 h.step('ordinary customer confirmation');
 if(lostResponse)h.fake.setFault('response-lost');
 // Follow the actual ordinary-ticket workflow. Never UPDATE the task to 待交付 just
 // to reach project.deliver: that would hide a missing customer-confirmation hook.
 // With writeback off, the approval needs no acceptance status and is never blocked.
 await h.action(signer,'sales.customer_feedback',{...feedback,decision:'confirmed',...(readonly?{}:{acceptance_status:'Accepted'})});
 assert.equal((await h.rows('SELECT status FROM language_projects WHERE id=?',[task.id]))[0].status,'已交付');
 const [delivery]=await h.rows('SELECT id FROM deliveries WHERE language_project_id=?',[task.id]);assert.ok(delivery);
 if(!readonly){
  const jobs=await h.rows('SELECT sequence_no,idempotency_key,operation,state FROM hubspot_sync_jobs WHERE link_id=? ORDER BY sequence_no',[link.id]);
  if(appliedUpdate!==null) {
   const update=jobs.shift();
   assert.deepEqual([Number(update.sequence_no),update.operation,update.state],[appliedUpdate,'update','applied']);
  }
  assert.equal(jobs.length,1,'HUBSPOT_CUSTOMER_CONFIRMATION_NO_OUTBOX: ordinary-ticket customer confirmation must enqueue the explicit Accepted completion');
  assert.equal(jobs[0].operation,'patch');
  h.check('customer confirmation queues one Completed in the delivery transaction');
 }
 h.step(readonly?'readonly worker cycle':'Completed PATCH acknowledgement');
 await h.sync(actors.pm);
 if(readonly){
  await eventually(async()=>!(await h.rows('SELECT lease_owner FROM hubspot_connections'))[0].lease_owner,'readonly worker released');
  assert.equal(h.fake.writes.length,before);assert.equal((await h.rows('SELECT sequence_no FROM hubspot_sync_jobs WHERE link_id=?',[link.id])).length,0);
  h.check('readonly delivery never enqueues PATCH');return {file,task,link};
 }
 await eventually(async()=>{const [j]=await h.rows('SELECT state FROM hubspot_sync_jobs WHERE link_id=? ORDER BY sequence_no DESC LIMIT 1',[link.id]);return j?.state===(lostResponse?'uncertain':'applied');},'Completed PATCH acknowledgement',90000);
 assert.equal(h.fake.writes.length,before+1);const written=h.fake.writes.at(-1);assert.equal(written.method,'PATCH');assert.equal(written.properties.hs_pipeline_stage,'4243065539');assert.equal(written.properties.acceptance_status,'Accepted');
 if(lostResponse){
  h.step('lost response reconciliation');
  h.fake.setFault(null);
  // POST /links/:id/uncertain is the read-only reconcile action (GET lists the uncertain jobs).
  const reconcile=await actors.pm.send(`/api/integrations/hubspot/links/${link.id}/uncertain`,{});assert.equal(reconcile.status,200,"uncertain reconcile");assert.equal((await reconcile.json()).reconciled,1);
  assert.equal((await h.rows('SELECT state FROM hubspot_sync_jobs WHERE link_id=? ORDER BY sequence_no DESC LIMIT 1',[link.id]))[0].state,'applied');
  assert.equal(h.fake.writes.length,before+1);h.check('lost response uncertain, GET reconciliation without blind retry');
 }
 h.step('replay worker cycle');
 await h.sync(actors.pm);
 await eventually(async()=>!(await h.rows('SELECT lease_owner FROM hubspot_connections'))[0].lease_owner,'replay worker released');
 assert.equal(h.fake.writes.length,before+1);h.check('Not Started to Completed only, no Create/Note, replay no duplicate');
 return {file,task,link};
}
