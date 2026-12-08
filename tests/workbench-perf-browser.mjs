import {createRequire} from 'node:module';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const networks={
  regular:{latency:50,downloadThroughput:10e6/8,uploadThroughput:5e6/8},
  slow:{latency:150,downloadThroughput:1e6/8,uploadThroughput:.5e6/8},
};
const opts = Object.fromEntries(process.argv.slice(2).map(arg=>{const i=arg.indexOf('=');return [arg.slice(2,i),arg.slice(i+1)];}));
const targets=Object.entries({old:opts.old,new:opts.new}).filter(([,url])=>url).map(([name,value])=>{
  const url=new URL(value);
  if(!['localhost','127.0.0.1'].includes(url.hostname)||url.protocol!=='http:') throw Error('Loopback HTTP only');
  return {name,origin:url.origin};
});
if(!targets.length) throw Error('Specify --old or --new with a loopback origin');
const out=opts.out || 'output/workbench-perf/samples.jsonl';
mkdirSync(dirname(out),{recursive:true});
const key=(v,net,route,iteration,warmup)=>JSON.stringify([v,net,route,iteration,warmup]);
const finished=new Map();
if(opts.resume&&existsSync(out)){
 for(const line of readFileSync(out,'utf8').split(/\r?\n/).filter(Boolean)){
  const old=JSON.parse(line),k=key(old.version,old.network,old.route,old.iteration,old.warmup);
  if(finished.has(k))throw Error('Duplicate trial in prior result file');
  if(old.profile!==(opts.profile||'calibrated')||targets.find(t=>t.name===old.version)?.origin!==old.origin)throw Error('Resume requires the original fixture and build origins');
  finished.set(k,old);
 }
}
const fixture=opts.fixture?await fixtureConnection(opts.fixture):null;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-proxy-server']});
const readyList = '.pm-project-list .pm-link:not(:disabled)';
const rowAction = '.pm-project-list .pm-row-actions button:not(:disabled)';
const readyFiles = '.file-directory-page [data-folder-id]:not(:disabled), .global-file-explorer .tree-client .tree-node-open:not(:disabled)';
const nav = (page,which)=>page.locator('#workspace-sidebar button').filter({hasText:which==='projects'?/项目管理|Projects|Project management/i:/文件中心|File cent(re|er)/i}).first();
async function ready(page,which){
  return page.waitForFunction(({which,list,file,action})=>{
    const canUse=el=>!!el && el.getClientRects().length>0 && !el.disabled;
    if(which==='files')return [...document.querySelectorAll(file)].some(canUse)?performance.now():0;
    const input=document.querySelector('.pm-search input');
    return canUse(input)&&[...document.querySelectorAll(list)].some(el=>canUse(el)&&el.classList.contains('pm-project-name'))&&
      [...document.querySelectorAll(action)].some(canUse)?performance.now():0;
  },{which,list:readyList,file:readyFiles,action:rowAction},{polling:'raf',timeout:45000}).then(x=>x.jsonValue());
}
async function activate(page,button){
  await button.waitFor({state:'visible',timeout:45000});
  return button.evaluate(el=>{const start=performance.now();el.click();return start;});
}
async function run(target,network,route,iteration,warmup) {
 // Browser closure can interrupt sign-out. Establish an equivalent signed-out synthetic
 // account before each timed login in the verified disposable run.
 if(fixture)await fixture.execute('DELETE FROM account_sessions WHERE account_email=?',[pmEmail]);
 const ctx=await browser.newContext({viewport:{width:1500,height:900},serviceWorkers:'block'});
 const page=await ctx.newPage();
 page.setDefaultTimeout(10000);
 if(opts.calibrate) await page.addInitScript(()=>{const original=window.fetch;window.fetch=async(...args)=>{
   const response=await original.apply(window,args);
   if(response.ok && new URL(response.url).pathname==='/api/platform'){
     const clone=response.clone();
     window.perfCalibration=clone.text().then(text=>{window.perfFixtureJson=text;const utf8=new TextEncoder(),data=JSON.parse(text);return {
       decodedBytes:utf8.encode(text).length,encoding:response.headers.get('content-encoding'),
       fields:Object.fromEntries(['files','folders','fileRecords','fileVersions'].map(k=>[k,{items:data[k].length,bytes:utf8.encode(JSON.stringify(data[k])).length}]))
     };});
   }
   return response;
 };});
 const cdp=await ctx.newCDPSession(page);
 await cdp.send('Network.enable');

 const requests=[],errors=[];
 page.on('pageerror',err=>errors.push(err.message));
 page.on('response',res=>{if(new URL(res.url()).pathname.startsWith('/api/'))requests.push([res.request().method(),new URL(res.url()).pathname,res.status()]);});
 const row={startedAt:new Date().toISOString(),profile:opts.profile||'calibrated',version:target.name,origin:target.origin,chrome:browser.version(),network,...networks[network],route,iteration,warmup,requests,errors};
 try{
  await page.goto(target.origin+'/?view='+route,{waitUntil:'domcontentloaded'});
  await page.locator('form input[type=email]').fill(pmEmail);
  await page.locator('form input[type=password]').fill('lifewood-demo');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,...networks[network]});
  const loginResponse=page.waitForResponse(r=>r.url().endsWith('/api/session')&&r.request().method()==='POST');
  const platformResponse=opts.calibrate?page.waitForResponse(r=>new URL(r.url()).pathname==='/api/platform'):null;
  await page.locator('.login-submit').click();
  const signed=await loginResponse;
  if(!signed.ok()) throw Error('Login '+signed.status()+' '+(await signed.text()).slice(0,180));
  await signed.finished();
  if(platformResponse){
    await platformResponse;
    await page.waitForFunction(()=>!!window.perfCalibration);
    row.calibration=await page.evaluate(()=>window.perfCalibration);
    console.log(row.calibration);
    if(opts.snapshot)writeFileSync(opts.snapshot,await page.evaluate(()=>window.perfFixtureJson));
  }
  await activate(page,nav(page,route));
  const end=await ready(page,route==='files'?'files':'projects');
  const loginEnd=await page.evaluate(()=>performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname==='/api/session').at(-1)?.responseEnd);
  if(!(loginEnd<=end && loginEnd>0))throw Error('Missing or invalid sign-in resource timestamp');
  row[route==='files'?'loginToFilesMs':'loginToListMs']=end-loginEnd;
  if(route==='projects'){
    await page.locator('.pm-search input').fill('美国');
    await page.waitForFunction(()=>[...document.querySelectorAll('.pm-project-list tbody tr')].length===2,{},{timeout:4000});
    const fileStart=await activate(page,nav(page,'files'));
    const fileEnd=await ready(page,'files');
    row.firstFilesMs=fileEnd-fileStart;
    const backStart=await activate(page,nav(page,'projects'));
    row.returnMs=(await ready(page,'projects'))-backStart;
    row.filterPreserved=await page.locator('.pm-search input').inputValue()==='美国';
    const hotStart=await activate(page,nav(page,'files'));
    row.warmFilesMs=(await ready(page,'files'))-hotStart;
    row.boundaries={loginEnd,end,fileStart,fileEnd,backStart,hotStart};
  }
  row.resources=await page.evaluate(()=>performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname.startsWith('/api/')).map(e=>({
    path:new URL(e.name).pathname+new URL(e.name).search,start:e.startTime,firstByte:e.responseStart,end:e.responseEnd,decoded:e.decodedBodySize,encoded:e.encodedBodySize,transfer:e.transferSize,serverTiming:e.serverTiming.map(t=>({name:t.name,duration:t.duration,description:t.description}))
  })));
 }catch(e){
  row.failure=e.message.slice(0,400);
  row.screen=await page.locator('body').innerText({timeout:2000}).then(s=>s.slice(0,2200)).catch(()=>null);
  if(opts.debug)writeFileSync(opts.debug,await page.content());
 }finally{
   row.observedUntil=new Date().toISOString();
   row.measuredRequests=[...requests];
   row.errors=[...errors];
   try{
     await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
     if(await page.locator('button.profile').isVisible()){
       await page.locator('button.profile').click();
       const done=page.waitForResponse(r=>r.url().endsWith('/api/session')&&r.request().method()==='DELETE',{timeout:4000});
       await page.locator('.profile-wrap button').filter({hasText:/退出登录|退出|Sign out/i}).first().click({timeout:3000});
       await done;
     }
   }catch{/* The disposable fixture resets this synthetic PM before the next cold session. */}
   await ctx.close();
 }
 appendFileSync(out,JSON.stringify(row)+'\n');
 console.log(JSON.stringify({version:row.version,network,route,iteration,warmup,failure:row.failure,list:row.loginToListMs,file:row.firstFilesMs,hot:row.warmFilesMs,direct:row.loginToFilesMs}));
 return row;
}
try {
 const n=Number(opts.runs??30),pre=Number(opts.warmups??3),offset=Number(opts.offset??0);
 for(const net of (opts.networks||'regular,slow').split(',')){
  if(!networks[net])throw Error('Unknown network');
  for(const route of (opts.routes||'projects,files').split(',')){
   for(let i=-pre;i<n;i++) for(const t of (i%2===0?targets:[...targets].reverse())){
     const iteration=i<0?i+pre+1:i+1+offset;
     const prior=finished.get(key(t.name,net,route,iteration,i<0));
     if(prior){if(prior.chrome!==browser.version())throw Error('Browser version changed since prior trials');continue;}
     const result=await run(t,net,route,iteration,i<0);
     if(opts.stopOnError && result.failure) throw Error(result.failure+' '+result.screen);
   }
  }
 }
}finally{await browser.close();await fixture?.end();}
