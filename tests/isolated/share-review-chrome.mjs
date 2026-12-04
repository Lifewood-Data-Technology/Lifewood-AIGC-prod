// Invoked only by the verified disposable real-storage HTTP suite.
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";

export async function checkReviewInChrome({base,prefix,bucket,preview,delivery,password,oldestBytes}) {
  const executablePath=process.env.LIFEWOOD_SMOKE_BROWSER, modulePath=process.env.LIFEWOOD_SMOKE_PLAYWRIGHT;
  assert.ok(executablePath && modulePath,"Select Chrome and the local Playwright module for the real review smoke test");
  assert.ok(/^http:\/\/localhost:\d+$/.test(base));
  assert.match(prefix,/^lifewood-audit\/runs\/[a-f0-9-]{36}\/$/);
  assert.equal(bucket,"local-aigc");
  const endpoint="s3.ap-southeast-1.wasabisys.com", virtualHost=bucket+"."+endpoint;
  const {chromium}=await import(pathToFileURL(modulePath).href);
  let stage="opening isolated Chrome",browser;
  let denied=0,rangeResponses=0,pageErrors=0;
  const storageObject=url=> {
    if(url.origin!=="https://"+endpoint && url.origin!=="https://"+virtualHost)return false;
    const path="/"+(url.hostname===endpoint?bucket+"/":"")+prefix+"review/";
    return ["review-v1.mp4","review-v2.mp4","review-v3.mp4","v3.png"].some(file=>url.pathname===path+file)
      &&url.searchParams.has("X-Amz-Signature");
  };
  try {
    browser=await chromium.launch({executablePath,headless:true,args:["--disable-background-networking","--disable-component-update",
      "--disable-domain-reliability","--disable-sync","--no-first-run","--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE "+endpoint+", EXCLUDE "+virtualHost]});
    // A fresh context and blocked service workers keep all requests under the route allowlist.
    const ctx=await browser.newContext({serviceWorkers:"block",acceptDownloads:true});
    ctx.setDefaultTimeout(30000);
    await ctx.route("**/*",route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin===base || (storageObject(url)&&["GET","HEAD","OPTIONS"].includes(req.method())))return route.continue();
      denied++;return route.abort("blockedbyclient");
    });
    await ctx.routeWebSocket("**/*",socket=>{denied++;socket.close();});
    ctx.on("response",response=>{
      if(response.status()===206 && storageObject(new URL(response.url())) && /^bytes \d+-\d+\/\d+$/.test(response.headers()["content-range"]||""))
        rangeResponses++;
    });
    const one=await ctx.newPage(),two=await ctx.newPage();
    for(const page of [one,two])page.on("pageerror",()=>{pageErrors++;});
    const openLocked=async(page,token)=>{
      await page.goto(base+"/share/"+token,{waitUntil:"domcontentloaded"});
      await page.locator("input[type=password]").waitFor();
      assert.equal(await page.locator("video,.review-title").count(),0);
      const status=await page.evaluate(async token=>{
        const path="/api/share-review/receipt?"+new URLSearchParams({token,submissionId:crypto.randomUUID()});
        return (await fetch(path,{cache:"no-store"})).status;
      },token);
      assert.equal(status,401);
    };
    const unlock=async page=>{
      await page.locator("input[type=password]").fill(password);
      await page.locator(".share-message button").click();
      await page.locator(".review-versions").waitFor();
      await page.getByRole("button",{name:"EN",exact:true}).click();
    };
    stage="locked preview and delivery";
    await openLocked(one,preview);
    await unlock(one);
    await openLocked(two,delivery);
    await unlock(two);
    stage="native video metadata, seek and decoding";
    await one.bringToFront();
    await one.waitForFunction(()=>{const v=document.querySelector("video");return v?.readyState>=1&&v.duration>2&&v.videoWidth>0;});
    await one.locator("video").evaluate(v=>{v.currentTime=1.0;});
    await one.waitForFunction(()=>{const v=document.querySelector("video");return !v.seeking&&Math.abs(v.currentTime-1)<0.25&&v.readyState>=2;});
    await one.locator("video").evaluate(async v=>{v.muted=true;await v.play();});
    await one.waitForFunction(()=>document.querySelector("video").currentTime>1.4);
    await one.locator("video").evaluate(v=>v.pause());
    assert.equal(await one.getByRole("button",{name:"Download this version"}).count(),0);

    stage="customer comment and confirmed receipt";
    const text="Browser review of the final opening shot";
    await one.getByRole("button",{name:"Add comment",exact:true}).click();
    if(!await one.getByLabel("Name",{exact:true}).isVisible())await one.locator(".review-byline summary").click();
    await one.getByLabel("Name",{exact:true}).fill("Browser reviewer");
    await one.locator(".review-compose textarea").fill(text);
    const [posted]=await Promise.all([
      one.waitForResponse(r=>new URL(r.url()).pathname==="/api/share-review/comments" && r.request().method()==="POST"),
      one.getByRole("button",{name:"Post",exact:true}).click()
    ]);
    assert.equal(posted.status(),201);
    const {submissionId}=posted.request().postDataJSON(),{id}=await posted.json();
    const confirmed=await one.evaluate(async({preview,submissionId,id})=>{
      const r=await fetch("/api/share-review/receipt?"+new URLSearchParams({token:preview,submissionId}),{cache:"no-store"});
      const value=await r.json();return r.status===200&&value.status==="confirmed"&&value.resultId===id;
    },{preview,submissionId,id});
    assert.equal(confirmed,true);
    await one.locator(".review-thread").getByText(text,{exact:true}).waitFor();
    stage="second link discussion and delivered download";
    await two.bringToFront();
    await two.reload({waitUntil:"domcontentloaded"});
    await two.locator(".review-versions").waitFor();
    await two.getByRole("button",{name:"EN",exact:true}).click();
    stage="shared customer post on the delivery tab";
    await two.locator(".review-thread").getByText(text,{exact:true}).waitFor();
    stage="public cross-version threads";
    await two.getByLabel("Versions",{exact:true}).selectOption("all");
    await two.locator(".review-thread").getByText("Please shorten this transition",{exact:true}).waitFor();
    assert.equal(await two.getByText("Visible to the reviewing team",{exact:true}).count(),0);
    stage="selecting the delivered version";
    await two.locator(".review-versions button").filter({has:two.getByText(/^v1\s*·/)}).click();
    stage="downloading the delivered version";
    const [file]=await Promise.all([two.waitForEvent("download"),two.getByRole("button",{name:"Download this version"}).click()]);
    stage="verifying downloaded bytes";
    const stream=await file.createReadStream();assert.ok(stream);
    const hash=createHash("sha256");
    for await(const chunk of stream)hash.update(chunk);
    assert.ok(hash.digest("hex")===createHash("sha256").update(oldestBytes).digest("hex"));
    assert.ok(rangeResponses>0);assert.equal(denied,0);assert.equal(pageErrors,0);
    return {lockedTabs:2,nativeSeek:true,playback:true,rangeResponses,confirmedPosts:1,verifiedDownloads:1,
      unapprovedRequests:denied,pageErrors};
  } catch {
    // Playwright call logs can include the share URL, the URL of the signed object, or text from an input.
    throw Error("Real Chrome review failed at "+stage+" (blocked requests: "+denied+", page errors: "+pageErrors+", ranges: "+rangeResponses+")");
  } finally {await browser?.close();}
}
