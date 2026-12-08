// Compiled UI, local PM fixture. Hold one core response while navigating with valid cached data.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
const [origin,fixture]=process.argv.slice(2);
assert.match(origin,/^http:\/\/(localhost|127\.0\.0\.1):\d+$/);
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const core=JSON.parse(readFileSync(fixture,'utf8'));
assert.equal(core.account.email,'casey@lifewood-aigc.demo');
for(const key of ['folders','fileRecords','fileVersions'])core[key]=[];
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
let unblock;
try{
 const page=await browser.newPage({serviceWorkers:'block',viewport:{width:1440,height:900}});
 page.setDefaultTimeout(12000);
 let version='c1',scope='s1',coreReads=0,ordinaryWhileBlocked=0,probes=0,blocked=false;
 const reading=Promise.withResolvers();
 const release=Promise.withResolvers();
 unblock=release.resolve;
 const first=core.projects[0];
 await page.route('**/*',async route=>{
  const url=new URL(route.request().url());
  if(url.origin!==origin)return route.abort();
  if(!url.pathname.startsWith('/api'))return route.continue();
  const json=data=>route.fulfill({json:data});
  if(url.pathname==='/api/session')return json({account:core.account});
  if(url.pathname==='/api/platform'){
   coreReads++;
   const snapshot={...core,coreToken:version,filesToken:'f1',scopeToken:scope};
   if(coreReads===2){
    blocked=true;
    reading.resolve();
    await release.promise;
    blocked=false;
   }
   return json(snapshot);
  }
  if(url.pathname==='/api/sync'){
   if(url.searchParams.get('view')==='scope'){
    if(blocked)probes++;
    return json({email:core.account.email,access:core.account.access,scopeToken:scope});
   }
   if(blocked)ordinaryWhileBlocked++;
   return json({coreToken:version,filesToken:'f1',scopeToken:scope});
  }
  if(url.pathname==='/api/platform/files')return json({folders:[{id:'folder',project_id:first.id,node_type:'project'}],nextOffset:null,fileRecords:[],fileVersions:[]});
  return json({});
 });
 await page.goto(origin);
 await page.locator('form input[type=email]').fill(core.account.email);
 await page.locator('form input[type=password]').fill('fixture');
 await page.locator('.login-submit').click();
 const nav=kind=>page.locator('#workspace-sidebar button').filter({hasText:kind==='projects'?/项目管理|Project management|Projects/i:/文件中心|File cent(re|er)/i}).first();
 await nav('projects').click();
 const row=page.locator('.pm-project-table tbody tr .pm-project-name').first();
 await row.waitFor();
 version='c2';
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 const timeout=AbortSignal.timeout(12000);
 await Promise.race([reading.promise,new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(timeout.reason),{once:true}))]);
 await page.evaluate(()=>{for(let i=0;i<8;i++)window.dispatchEvent(new Event('focus'));});
 await nav('files').click();
 await page.locator('.file-directory-page [data-folder-id="folder"]').waitFor();
 await nav('projects').click();
 await row.waitFor();
 assert.equal(blocked,true,'File and project views must be usable before core refresh finishes');
 assert.equal(coreReads,2);
 await page.waitForTimeout(1800);
 assert.ok(probes>0,'Authorization must still be checked during the held read');
 assert.equal(ordinaryWhileBlocked,0);
 // Expire the session while the stale response is still held.
 await page.route('**/api/sync?view=scope',route=>route.fulfill({status:401,body:'{}'}));
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await page.locator('form input[type=email]').waitFor();
 release.resolve();
 await page.waitForTimeout(100);
 assert.equal(await row.isVisible(),false);
 console.log(JSON.stringify({coreReads,scopeProbesDuringRead:probes,ordinaryWhileBlocked,filesAndProjectsUsable:true,staleResultAfterLogout:false}));
}finally{unblock?.();await browser.close();}

