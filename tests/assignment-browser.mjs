// Run with PLAYWRIGHT_MODULE pointing to playwright-core and CHROME_PATH to the installed browser.
import assert from "node:assert/strict";
import http from "node:http";
import {createRequire} from "node:module";
import {readFile, mkdir} from "node:fs/promises";
const require=createRequire(import.meta.url);
const {build}=createRequire(require.resolve("drizzle-kit"))("esbuild");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const bundled=await build({entryPoints:["tests/fixtures/assignment-browser.tsx"],bundle:true,write:false,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const layout=await readFile("app/layout.tsx","utf8");
const css=(await Promise.all([...layout.matchAll(/import "\.\/(.+?\.css)";/g)].map(m=>readFile("app/"+m[1],"utf8")))).join("\n").replace('@import "tailwindcss";',"");
const server=http.createServer((req,res)=>{
  if(req.url==="/app.js"){res.setHeader("Content-Type","text/javascript");res.end(bundled.outputFiles[0].contents);}
  else if(req.url==="/app.css"){res.setHeader("Content-Type","text/css");res.end(css);}
  else res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
  await mkdir("output/assignment-browser",{recursive:true});
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors=[];page.on("pageerror",err=>errors.push(err.message));
  async function check(width,locale,theme,scenario){
    const zh=locale==="zh";
    await page.setViewportSize({width,height:850});
    await page.goto(`http://127.0.0.1:${server.address().port}/?locale=${locale}&theme=${theme}&case=${scenario}`);
    await page.getByRole("button",{name:zh?"分配人员":"Assign",exact:true}).click();
    const dialog=page.locator("dialog[open]"), selects=dialog.locator("fieldset select");
    assert.equal(await selects.count(),2);
    for(const [index,value] of ["e","q"].entries()){
      const combo=dialog.getByRole("combobox").nth(index);
      await combo.click();
      await page.getByRole("option",{name:index===0?/Eva/:/Hedy/}).click();
      assert.equal(await selects.nth(index).inputValue(),value);
    }
    if(scenario==="mixed"){
      await dialog.locator("textarea").nth(0).fill("Coverage");
      await dialog.locator("textarea").nth(1).fill("Review cut 2");
      assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await page.screenshot({path:`output/assignment-browser/${width}-${locale}-${theme}.png`});
    }
    // 2026-12-10: only a replacement (the "mixed" case) has the separate confirmation step; a first assignment saves directly.
    const next=dialog.getByRole("button",{name:zh?"下一步：确认安排":"Next: confirm assignments"});
    assert.equal(await next.count(),scenario==="mixed"?1:0);
    if(await next.count())await next.click();
    const save=dialog.getByRole("button",{name:zh?"确认分配并生效":"Confirm assignment",exact:true});
    if(scenario==="unrelated")await save.evaluate(button=>{button.click();button.click();});
    else await save.click();
    const payload=async()=>JSON.parse(await page.locator("body").getAttribute("data-payload"));
    assert.equal(JSON.parse((await payload()).assignments).length,2);
    if(scenario==="mixed"){await dialog.waitFor({state:"hidden"});return;}
    await page.waitForFunction(()=>document.body.dataset.reads==="1");
    if(scenario==="readFailure")await dialog.getByRole("button",{name:"Refresh and verify"}).click();
    await dialog.getByRole("status").filter({hasText:/Already assigned|Task updated/}).waitFor();
    assert.equal(await page.locator("body").getAttribute("data-writes"),"1");
    if(scenario==="complete"){await dialog.getByRole("button",{name:"Done",exact:true}).click();return;}
    if(["pending","closed","occupied"].includes(scenario)){
      if(scenario==="occupied"){assert.equal(await dialog.locator("textarea").count(),2);assert.equal(await selects.first().inputValue(),"e");}
      else assert.ok(await dialog.getByRole("button",{name:/^(Next: confirm assignments|Confirm assignment)$/}).isDisabled());
      return;
    }
    await save.click();
    const retried=await payload();
    assert.equal(JSON.parse(retried.targets)[0].revision,2);
    assert.equal(JSON.parse(retried.assignments).length,scenario==="partial"?1:2);
  }
  for(const width of [1366,1440,390])for(const locale of ["zh","en"])for(const theme of ["light","dark"])await check(width,locale,theme,"mixed");
  for(const scenario of ["complete","partial","unrelated","occupied","closed","pending","readFailure"])await check(1366,"en","light",scenario).catch(error=>{throw new Error(scenario,{cause:error});});
  assert.deepEqual(errors,[]);
  console.log("12 language/theme/viewport combinations and 7 conflict scenarios passed.");
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
