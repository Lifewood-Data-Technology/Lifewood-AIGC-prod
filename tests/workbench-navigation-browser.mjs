// Run against two launchers started with workbench-perf-server.mjs on the same verified offline fixture.
// Seed with workbench-perf-seed.mjs calibrated, then workbench-navigation-fixture.mjs <fixture env>.
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { mkdirSync, appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fixtureConnection, pmEmail } from './workbench-perf-seed.mjs';
import { collectionTitle } from './workbench-navigation-fixture.mjs';

const {values: opts} = parseArgs({options:{
  before:{type:'string'}, candidate:{type:'string'}, fixture:{type:'string'}, out:{type:'string'},
  runs:{type:'string',default:'30'}, warmups:{type:'string',default:'3'}, network:{type:'string',default:'regular'},
  resume:{type:'boolean'}, flow:{type:'string',default:'files,assets'}, cpuProfile:{type:'string'}
}});
if (!opts.out || !opts.fixture) throw Error('Specify --fixture and --out');
const targets = ['before','candidate'].filter(k=>opts[k]).map(version=>{
  const url = new URL(opts[version]);
  if (url.protocol!=='http:' || !['127.0.0.1','localhost'].includes(url.hostname)) throw Error('Loopback origin required');
  return {version,origin:url.origin};
});
if (!targets.length) throw Error('Specify --before and/or --candidate');
const networks = {
  regular:{latency:50,downloadThroughput:10e6/8,uploadThroughput:5e6/8},
  slow:{latency:150,downloadThroughput:1e6/8,uploadThroughput:.5e6/8}
};
const network = networks[opts.network];
const flows = opts.flow.split(',');
const runs = Number(opts.runs), warmups = Number(opts.warmups);
if (!network || !flows.every(f=>['assets','files'].includes(f)) || ![runs,warmups].every(n=>Number.isSafeInteger(n)&&n>=0)) throw Error('Invalid run options');
const key = r=>JSON.stringify([r.version,r.flow,r.iteration,r.network]);
const finished = new Set();
mkdirSync(dirname(opts.out),{recursive:true});
if (existsSync(opts.out)){
  if (!opts.resume) throw Error('Choose a fresh output or --resume');
  for (const line of readFileSync(opts.out,'utf8').trim().split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line);
    if (row.failure || row.fixture!==opts.fixture || !targets.some(t=>t.origin===row.origin && t.version===row.version)) throw Error('Prior failed/different run. Use a new output.');
    finished.add(key(row));
  }
}
const require = createRequire(import.meta.url);
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const db = await fixtureConnection(opts.fixture);
const [[item]] = await db.execute("SELECT title FROM asset_collections WHERE id='nav-collection'");
if (item?.title!==collectionTitle) throw Error('Missing populated navigation fixture');
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:['--disable-background-networking','--no-proxy-server','--disable-sync']});
const search = 'coast-close-close-wide 4';
const asset = '.finished-work-open';
const project = '.pm-project-name';
const task = '.pm-task-table tbody td:nth-child(2) button';
const directory = '.file-directory-page [data-folder-id="project-root-4"]';
const folder = '.windows-item-grid .windows-folder-item';
const file = '.windows-item-grid .windows-file-item';
const nav = (page,re)=>page.locator('#workspace-sidebar button').filter({hasText:re}).first();
const filesNav = page=>nav(page,/文件中心|File cent(re|er)/i);
const assetsNav = page=>nav(page,/素材库|Asset library/i);
const projectNav = page=>nav(page,/项目管理|Projects|Project management/i);

async function trial(target, flow, iteration) {
  await db.execute('DELETE FROM account_sessions WHERE account_email=?',[pmEmail]);
  const ctx = await browser.newContext({viewport:{width:1500,height:900},serviceWorkers:'block'});
  const page = await ctx.newPage();
  page.setDefaultTimeout(45000);
  const cdp = await ctx.newCDPSession(page);
  const row = {...target,flow,iteration,warmup:iteration<=0,network:opts.network,conditions:network,fixture:opts.fixture,chrome:browser.version(),
    startedAt:new Date().toISOString(),steps:[],requests:[],errors:[]};
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', e=>{
    const url = new URL(e.request.url);
    if (url.origin===target.origin && url.pathname.startsWith('/api/')) row.requests.push({id:e.requestId,path:url.pathname+url.search,method:e.request.method,at:e.wallTime*1000});
  });
  cdp.on('Network.responseReceived',e=>{
    const req=row.requests.find(r=>r.id===e.requestId);
    if(req) req.status=e.response.status;
  });
  cdp.on('Network.loadingFinished',e=>{
    const req=row.requests.find(r=>r.id===e.requestId);
    if(req) req.transferBytes=e.encodedDataLength;
  });
  page.on('pageerror',error=>row.errors.push(error.message));
  let phase='login';
  // Bound the operation in the renderer. Driver/locator round trips before dispatch do not enter the duration.
  async function step(name, locator, selector, pattern='.') {
    phase=name;
    const profile=opts.cpuProfile && name==='explorer-hot';
    if(profile){
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.start');
    }
    const result = await locator.first().evaluate((el,{selector,pattern})=>new Promise((resolve,reject)=>{
      const re=new RegExp(pattern,'i');
      const start=performance.now();
      const until=setTimeout(()=>reject(Error('No usable destination matching '+selector+' '+pattern)),45000);
      function check() {
        const found=[...document.querySelectorAll(selector)].find(node=>!node.disabled && node.getClientRects().length && re.test(node.textContent));
        if (!found) { requestAnimationFrame(check); return; }
        clearTimeout(until);
        const end=performance.now();
        resolve({start:performance.timeOrigin+start,end:performance.timeOrigin+end,ms:end-start,text:found.textContent.trim().slice(0,130)});
      }
      if(el.disabled || !el.getClientRects().length) {clearTimeout(until); reject(Error('Unavailable control')); return;}
      el.click();
      requestAnimationFrame(check);
    }),{selector,pattern});
    if(profile){
      const sample=await cdp.send('Profiler.stop');
      writeFileSync(opts.cpuProfile+'.'+target.version+'.'+iteration+'.cpuprofile',JSON.stringify(sample.profile));
      await cdp.send('Profiler.disable');
    }
    row.steps.push({name,...result});
  }
  try {
    await page.goto(target.origin,{waitUntil:'domcontentloaded'});
    await page.locator('form input[type=email]').fill(pmEmail);
    await page.locator('form input[type=password]').fill('lifewood-demo');
    await cdp.send('Network.emulateNetworkConditions',{offline:false,...network});
    const login=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/session' && r.request().method()==='POST');
    await page.locator('.login-submit').click();
    if (!(await login).ok()) throw Error('Login failed');
    await projectNav(page).click();
    await page.locator('.pm-search input').fill(search);
    await page.locator(project).filter({hasText:search}).waitFor();
    if (flow==='assets') {
      const assetCard=page.locator(asset).filter({hasText:collectionTitle});
      for(const mode of ['cold','hot']){
        await step('assets-'+mode,assetsNav(page),asset,collectionTitle);
        await step('asset-source-'+mode,assetCard,'.asset-source-gallery article button','navigation-source-notes');
        await step('return-from-assets-'+mode,projectNav(page),project,search);
      }
    } else {
      const projectButton=page.locator(project).filter({hasText:search});
      for (const mode of ['cold','hot']){
        await step('project-detail-'+mode,projectButton,'.pm-video header b','Film ');
        await step('task-overview-'+mode,page.locator(task),'.pm-task-overview .pm-detail-card p','Shoot ');
        await step('close-task-'+mode,page.locator('dialog[open] .pm-close'),task);
        await step('return-from-project-'+mode,page.locator('.pm-breadcrumb button'),project,search);
      }
      for (const mode of ['cold','hot']) {
        await step('directory-'+mode,filesNav(page),directory,search);
        await step('explorer-'+mode,page.locator(directory),folder,'Film ');
        await step('video-folder-'+mode,page.locator(folder).filter({hasText:/Film /}),folder,'^(en|zh)');
        await step('language-folder-'+mode,page.locator(folder).filter({hasText:/^en/i}),folder,'02_Production');
        await step('media-folder-'+mode,page.locator(folder).filter({hasText:/02_Production/}),file,'\\.mp4');
        await step('file-metadata-'+mode,page.locator(file),'.file-detail-drawer h3','\\.mp4');
        await step('return-from-explorer-'+mode,projectNav(page),project,search);
      }
    }
    row.resources=await page.evaluate(()=>performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname.startsWith('/api/')).map(e=>({
      path:new URL(e.name).pathname+new URL(e.name).search,at:performance.timeOrigin+e.startTime,firstByte:performance.timeOrigin+e.responseStart,
      end:performance.timeOrigin+e.responseEnd,encodedBytes:e.encodedBodySize,decodedBytes:e.decodedBodySize
    })));
    if(row.errors.length || row.requests.some(r=>r.status>=400)) throw Error('Browser or HTTP error');
    const sessionTraffic=new Set(['PUT /api/session','POST /api/session','POST /api/session-cache','POST /api/presence']);
    if(row.requests.some(r=>r.method!=='GET' && !sessionTraffic.has(r.method+' '+r.path))) throw Error('Unexpected business write');
  } catch(error) {
    row.failure=phase+' '+error.message;
    row.screen=await page.locator('main').innerText({timeout:2000}).then(t=>t.slice(-2400)).catch(()=>null);
  } finally {
    row.finishedAt=new Date().toISOString();
    await ctx.close();
  }
  for(const step of row.steps){
    const reads=row.requests.filter(r=>r.method==='GET' && r.at>=step.start && r.at<=step.end);
    step.reads={core:reads.filter(r=>r.path.split('?')[0]==='/api/platform').length,
      directory:reads.filter(r=>r.path.startsWith('/api/platform/files?view=directory')).length,
      detail:reads.filter(r=>r.path==='/api/platform/files').length};
  }
  appendFileSync(opts.out,JSON.stringify(row)+'\n');
  console.log(JSON.stringify({version:row.version,flow,iteration,failure:row.failure,steps:row.steps.length}));
  if(row.failure) throw Error(row.failure+'\n'+row.screen);
}
try {
  for(let i=1-warmups;i<=runs;i++) {
    for(const flow of flows) for(const target of (i%2===0?targets:[...targets].reverse())){
      if(!finished.has(key({...target,flow,iteration:i,network:opts.network}))) await trial(target,flow,i);
    }
  }
} finally {await browser.close(); await db.end();}

