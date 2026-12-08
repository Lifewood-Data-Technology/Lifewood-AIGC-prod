import {parseArgs} from 'node:util';
import {createRequire} from 'node:module';
import {appendFileSync,existsSync} from 'node:fs';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';
import {collectionTitle} from './workbench-navigation-fixture.mjs';
import {localMedia} from './workbench-scoped-media.mjs';

const {values:o}=parseArgs({options:Object.fromEntries(['origin','version','fixture','mp4','out','network','runs','warmups','flow','first'].map(k=>[k,{type:'string'}]))});
const first=Number(o.first??1),runs=Number(o.runs??30),warmups=Number(o.warmups??1);
if(![first,runs,warmups].every(Number.isSafeInteger)||first<1||runs<1||warmups<0)throw Error('Invalid trial range');
const origin=new URL(o.origin).origin;
if(!['127.0.0.1','localhost'].includes(new URL(origin).hostname)||existsSync(o.out))throw Error('Use local origin and a fresh output');
const network={regular:{latency:50,downloadThroughput:1250000,uploadThroughput:625000},slow:{latency:150,downloadThroughput:125000,uploadThroughput:62500}}[o.network];
if(!network)throw Error('Invalid network');
const db=await fixtureConnection(o.fixture);
const [[target]]=await db.execute("SELECT f.display_name, f.current_version_id, v.version_number,p.name video,p.id video_id FROM aigc_files f JOIN aigc_file_versions v ON v.id=f.current_version_id JOIN project_videos p ON p.id='perf-video-4-0' WHERE f.folder_id='perf-video-4-0-en-media' AND f.current_version_id='media-425f8da4d945-v3'");
if(target.version_number!==3)throw Error('Multi-version target required');
const media=await localMedia(o.fixture,db,o.mp4);
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:['--disable-background-networking','--no-proxy-server','--disable-sync','--disable-quic','--disable-component-update','--host-resolver-rules=MAP '+media.host+' 127.0.0.1:'+media.port+', MAP * ~NOTFOUND, EXCLUDE localhost']});
const folders='.windows-item-grid .windows-folder-item', file='.windows-item-grid .windows-file-item', sidebar='#workspace-sidebar button',grid='.file-directory-page [data-folder-id="project-root-4"]', card='.finished-work-open',preview='.file-detail-actions button[aria-haspopup=dialog]';
const projects=[sidebar,'项目管理|Projects|Project management'], files=[sidebar,'文件中心|File cent(re|er)'],assets=[sidebar,'素材库|Asset library'];
const rowProject=['.pm-project-name','coast-close-close-wide 4'];
const returnProject=['return',projects,rowProject];
const plans={files:[
 ['directory',files,[grid,'coast-close-close-wide 4']],['project-folder',[grid,'.'],[folders,target.video]],['video-folder',[folders,target.video],[folders,'^en']],
 ['language-folder',[folders,'^en'],[folders,'02_Production']],['media-folder',[folders,'02_Production'],[file,target.display_name]],['file-drawer',[file,target.display_name],[preview,'.']],
 ['preview-dialog',[preview,'.'],['dialog[open].file-preview-dialog video','.']],['preview-frame',null,['dialog[open].file-preview-dialog video','FIRST_FRAME']],
 ['close-preview',['dialog[open].file-preview-dialog header button','.'],[preview,'.']],returnProject
],assets:[['asset-cards',assets,[card,collectionTitle]],['asset-detail',[card,collectionTitle],['.asset-source-gallery article button','navigation-source-notes']],returnProject]};
async function run(flow,i){
 await db.execute('DELETE FROM account_sessions WHERE account_email=?',[pmEmail]);
 const ctx=await browser.newContext({viewport:{width:1500,height:900},serviceWorkers:'allow',ignoreHTTPSErrors:true});
 const page=await ctx.newPage(),cdp=await ctx.newCDPSession(page);
 page.setDefaultTimeout(30000);
 const row={version:o.version,origin,network:o.network,conditions:network,iteration:i,warmup:i<first,flow,started:new Date().toISOString(),steps:[],requests:[],media:[],target,errors:[],chrome:browser.version(),mediaBytes:media.bytes,mediaSha256:media.sha256};
 const map=new Map(),eventStart=media.events.length;
 await cdp.send('Network.enable');
 cdp.on('Network.requestWillBeSent',e=>{
  const u=new URL(e.request.url);
  const clockOffset=(e.wallTime-e.timestamp)*1000;
  if(u.origin===origin&&u.pathname.startsWith('/api/')){const req={path:u.pathname+u.search,method:e.request.method,at:e.wallTime*1000,clockOffset};row.requests.push(req);map.set(e.requestId,req);}
  else if(u.hostname===media.host){const req={versionKey:decodeURIComponent(u.pathname).split('/').slice(-3,-1).join('/'),poster:u.pathname.endsWith('.jpg'),method:e.request.method,at:e.wallTime*1000,clockOffset};row.media.push(req);map.set(e.requestId,req);}
  else if(['https:','http:'].includes(u.protocol)&&u.origin!==origin)row.errors.push('Unexpected network origin '+u.hostname);
 });
 cdp.on('Network.responseReceived',e=>{const req=map.get(e.requestId);if(req){req.firstByte=e.timestamp*1000+req.clockOffset;req.status=e.response.status;req.remoteAddress=e.response.remoteIPAddress;req.timing=e.response.headers['Server-Timing']||e.response.headers['server-timing'];}});
 cdp.on('Network.dataReceived',e=>{const req=map.get(e.requestId);if(req&&e.dataLength>0)req.firstBody??=e.timestamp*1000+req.clockOffset;});
 cdp.on('Network.loadingFinished',e=>{const req=map.get(e.requestId);if(req){req.end=e.timestamp*1000+req.clockOffset;req.transferBytes=e.encodedDataLength;}});
 page.on('pageerror',e=>row.errors.push(e.message));
 try{
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  await page.locator('form input[type=email]').fill(pmEmail);await page.locator('form input[type=password]').fill('lifewood-demo');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,...network});
  await page.locator('.login-submit').click();
  await page.locator(sidebar).filter({hasText:new RegExp(projects[1],'i')}).first().click();
  await page.locator('.pm-search input').fill('coast-close-close-wide 4');
  await page.locator(rowProject[0]).filter({hasText:rowProject[1]}).waitFor();
  for(const mode of ['cold','hot']){
   const result=await page.evaluate(async({plan,mode,target})=>{
    const steps=[],now=()=>performance.timeOrigin+performance.now();
    const find=([selector,pattern])=>[...document.querySelectorAll(selector)].find(el=>el.getClientRects().length&&!el.disabled&&(pattern==='FIRST_FRAME'||pattern==='.'||new RegExp(pattern,'i').test(el.textContent)));
    for(const [name,from,to] of plan){
     const start=now();let node,frame;
     try{
      if(from){const trigger=find(from);if(!trigger)throw Error('Missing control '+from);trigger.click();}
      while(now()-start<60000){
       await new Promise(requestAnimationFrame);
       node=find(to);
       if(node&&to[1]==='FIRST_FRAME'){
        if(node.readyState<1||node.videoWidth!==320||node.videoHeight!==180)continue;
        // Pressing Play removes the stored poster. A compositor callback proves a video frame reached presentation.
        if(!node.dataset.benchFramePending){
         node.dataset.benchFramePending='1';
         node.requestVideoFrameCallback((_,info)=>{node.dataset.benchFrame=String(info.presentedFrames);});
         void node.play().catch(e=>{node.dataset.benchPlayError=e.name;delete node.dataset.benchFramePending;});
        }
        if(!Number(node.dataset.benchFrame))continue;
        frame={width:node.videoWidth,height:node.videoHeight,presentedFrames:Number(node.dataset.benchFrame),readyState:node.readyState,cache:node.dataset.previewCache,serviceWorkerMedia:node.currentSrc.includes('/__lifewood-video/')};
       }
       if(node)break;
      }
      if(!node||(to[1]==='FIRST_FRAME'&&!frame))throw Error('Destination timeout '+to+' '+document.querySelector('dialog[open]')?.textContent?.slice(-240));
      if(name==='file-drawer'){
        const href=document.querySelector('.file-detail-actions a.primary-button')?.getAttribute('href');
        if(new URL(href,location.href).searchParams.get('id')!==target.current_version_id)throw Error('Drawer points to wrong version');
      }
      const end=now();steps.push({mode,name,start,end,ms:end-start,...(frame?{frame}:{})});
     }catch(e){return {steps,error:name+' '+e.message};}
    }
    return {steps};
   },{plan:plans[flow],mode,target});
   row.steps.push(...result.steps);
   if(result.error)throw Error(result.error);
  }
  row.resources=await page.evaluate(()=>performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname.startsWith('/api/')).map(e=>({path:new URL(e.name).pathname+new URL(e.name).search,at:performance.timeOrigin+e.startTime,firstByte:performance.timeOrigin+e.responseStart,end:performance.timeOrigin+e.responseEnd,encoded:e.encodedBodySize,decoded:e.decodedBodySize})));
  if(flow==='files'&&!row.requests.some(r=>r.path.includes('id='+target.current_version_id)&&r.path.includes('access=1')&&r.status===200))throw Error('Missing authorized target access');
  if(row.errors.length||row.requests.some(r=>r.status>=400))throw Error('Page or HTTP error');
  if(row.requests.some(r=>r.method!=='GET'&&!['POST /api/session','PUT /api/session','POST /api/session-cache','POST /api/presence'].includes(r.method+' '+r.path)))throw Error('Unexpected business write');
 }catch(e){row.failure=e.message;row.screen=await page.locator('main').innerText({timeout:1000}).then(x=>x.slice(-1600)).catch(()=>null);}
 finally{await ctx.close();}
 row.storageEvents=media.events.slice(eventStart);
 if(flow==='files'&&(!row.storageEvents.some(e=>e.version===target.current_version_id&&e.bytes>0)||row.storageEvents.some(e=>e.status>=400)))row.failure??='Signed media transfer failure';
 appendFileSync(o.out,JSON.stringify(row)+'\n');
 console.log(JSON.stringify({version:o.version,network:o.network,flow,i,steps:row.steps.length,failure:row.failure}));
 return !row.failure;
}
try{for(let i=first-warmups;i<first+runs;i++)for(const flow of (o.flow||'files,assets').split(','))if(!await run(flow,i))process.exitCode=1;}
finally{await browser.close();await media.close();await db.end();}

