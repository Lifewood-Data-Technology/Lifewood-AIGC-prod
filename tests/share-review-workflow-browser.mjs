import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const obsoleteCopy = /对客修改说明|对客公开|此版本暂无对客说明|管理任务分享链接|创建任务链接|重新载入视频|Manage task review links|Create task link|Reload video|Published demo notes/i;

export async function verifyReviewWorkflow({page, origin, run, created, setBrokenVideo}) {
  const screenshots = [];
  const go = query => page.goto(origin + "/?" + new URLSearchParams(query));
  const button = (scope, name) => scope.getByRole("button", {name, exact:true});
  const dialog = page.locator("dialog[open]");
  const readyVideo = () => page.waitForFunction(() => {
    const video = document.querySelector("video");
    return video?.readyState >= 1 && video.videoWidth > 0 && !video.error;
  });
  const close = async () => {
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"hidden"});
  };
  const capture = async (stage,width,locale,theme) => {
    const file = [stage,width,locale,theme].join("-") + ".png";
    const rect = await page.evaluate(() => {
      const modal = document.querySelector("dialog[open]");
      return {
        pageWidth:document.documentElement.scrollWidth, viewport:innerWidth,
        modalWidth:modal?.clientWidth, modalContentWidth:modal?.scrollWidth,
        modalRight:modal?.getBoundingClientRect().right, modalLeft:modal?.getBoundingClientRect().left, modalHeight:modal?.getBoundingClientRect().height,
      };
    });
    assert.ok(rect.pageWidth <= rect.viewport + 1, file + " extends beyond viewport: " + JSON.stringify(rect));
    if(rect.modalWidth){
      assert.ok(rect.modalContentWidth <= rect.modalWidth+1, file + " dialog has horizontal overflow");
      assert.ok(rect.modalLeft >= -1 && rect.modalRight <= rect.viewport+1, file + " dialog is cropped");
      if(width>1000)assert.ok(rect.modalHeight<700,file+" uses the old fixed-height workbench dialog");
    }
    assert.doesNotMatch(await page.locator("body").innerText(), obsoleteCopy, file);
    await page.screenshot({path:join(run,file), fullPage:!(await dialog.count()), animations:"disabled"});
    screenshots.push(file);
  };
  for(const [width,height] of [[1440,900],[390,844]])for(const locale of ["zh","en"])for(const theme of ["light","dark"]){
    const zh=locale==="zh";
    const labels={
      share:zh?"分享链接":"Share links", review:zh?"审片与讨论":"Review and discussion",
      decision:zh?"提交结论":"Submit decision", delivery:zh?"确认交付":"Confirm delivery",
      back:zh?/返回客户预览列表/:/Back to customer previews/i,
      multi:zh?/多版本审片/:/multi.version review/i, legacy:zh?/历史单文件/:/(?:legacy|historical) single.file/i,
      quote:zh?"引用为修改意见":"Quote for revision",retry:zh?"重试":"Retry",
    };
    await page.setViewportSize({width,height});
    await go({workflow:"preview",locale,theme});
    const row=page.locator(".preview-queue-table tbody tr").first();
    await button(row,labels.share).waitFor();
    for(const label of [labels.share,labels.review,labels.decision]){
      const rect=await button(row,label).boundingBox();
      assert.ok(rect && rect.x>=0 && rect.x+rect.width<=width+1,"Row action outside viewport: "+label+" @ "+width);
    }
    assert.match(await page.locator(".preview-queue-table").innerText(), labels.multi);
    assert.match(await page.locator(".preview-queue-table").innerText(), labels.legacy);
    await capture("preview-list",width,locale,theme);
    const tabs=page.getByRole("tab");
    await tabs.nth(1).click();
    const history=page.locator("table tbody");
    assert.match(await history.innerText(),labels.multi);
    assert.match(await history.innerText(),labels.legacy);
    const collisions=await history.locator("tr").evaluateAll(rows=>rows.flatMap(row=>{
      const controls=[...row.querySelectorAll("button,a")].filter(el=>el.getClientRects().length);
      return controls.flatMap((el,index)=>controls.slice(index+1).flatMap(other=>{
        const a=el.getBoundingClientRect(),b=other.getBoundingClientRect();
        return Math.min(a.right,b.right)-Math.max(a.left,b.left)>1 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1
          ? [el.textContent+" / "+other.textContent] : [];
      }));
    }));
    assert.deepEqual(collisions,[],"Overlapping history actions at "+width);
    await capture("link-history",width,locale,theme);
    await tabs.first().click();

    await button(row,labels.share).click();
    await dialog.waitFor();
    assert.equal(await dialog.locator("video").count(),0);
    await dialog.locator("input[type=password]").waitFor();
    const days=dialog.locator("input[type=number]");
    assert.equal(await days.getAttribute("min"),"1");
    assert.equal(await days.getAttribute("max"),"90");
    const generate=button(dialog,zh?"生成预览链接":"Generate preview link");
    await generate.waitFor();
    await capture("share-links",width,locale,theme);
    const count=created.length;
    await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname==="/api/shares" && r.request().method()==="POST" && r.status()===201),
      generate.click(),
    ]);
    assert.equal(created.length,count+1);
    assert.equal(created.at(-1).scopeType,"language_task");
    assert.equal(created.at(-1).taskId,"fixture-task");
    await dialog.getByRole("status").filter({hasText:zh?"链接已创建":"Link created"}).waitFor();
    await close();

    await button(row,labels.decision).click();
    await dialog.locator("textarea").waitFor();
    assert.equal(await dialog.locator("video,.review-discussion,input[type=password]").count(),0);
    await capture("decision",width,locale,theme);
    await close();

    await button(row,labels.review).click();
    await readyVideo();
    assert.equal(await dialog.count(),0);
    await page.getByRole("button",{name:labels.back}).waitFor();
    const retry=page.locator(".review-video-error").getByRole("button",{name:labels.retry,exact:true});
    assert.equal(await retry.count(),0);
    await page.locator(".review-thread").getByText("Keep the wider shot of the spring collection.").waitFor();
    const player=await page.locator("video").boundingBox();
    assert.ok(player && Math.abs(player.width/player.height-16/9)<0.035,"Player shape: "+JSON.stringify(player));
    await capture("staff-review",width,locale,theme);
    await button(page,labels.quote).click();
    await dialog.locator("textarea").waitFor();
    assert.match(await dialog.locator("textarea").inputValue(),/Keep the wider shot/);
    assert.equal(await dialog.locator("video").count(),0);
    // Accept the user's own discard confirmation for the quoted draft.
    const confirm=d=>d.accept();
    page.on("dialog",confirm);
    try { await close(); } finally { page.off("dialog",confirm); }
    await page.getByRole("button",{name:labels.back}).click();
    await button(row,labels.review).waitFor();

    await go({workflow:"delivery",locale,theme});
    await button(page,labels.delivery).first().click();
    await dialog.waitFor();
    assert.equal(await dialog.locator("video,.review-discussion,input[type=password]").count(),0);
    await capture("delivery-decision",width,locale,theme);

    await go({link:"preview"});
    await readyVideo();
    if(!zh)await button(page,"EN").click();
    if(theme==="dark")await button(page,zh?"深色":"Dark").click();
    await page.locator(".review-notes").getByText("Shorter opening, warmer lighting and revised end titles.").waitFor();
    assert.equal(await page.locator(".review-notes button").count(),0);
    assert.equal(await retry.count(),0);
    assert.equal(await page.getByRole("button",{name:zh?"内部备注":"Internal note",exact:true}).count(),0);
    await capture("customer-review",width,locale,theme);
    setBrokenVideo(true);
    try{
      await page.locator(".review-versions button").nth(1).click();
      await retry.waitFor();
      assert.equal(await page.locator("video").evaluate(v=>Boolean(v.error)),true);
      await capture("video-error",width,locale,theme);
    }finally{setBrokenVideo(false);}
    await retry.click();
    await readyVideo();
    await retry.waitFor({state:"detached"});
  }
  await writeFile(join(run,"workflow-screenshots.json"),JSON.stringify({screenshots},null,2)+"\n");
}
