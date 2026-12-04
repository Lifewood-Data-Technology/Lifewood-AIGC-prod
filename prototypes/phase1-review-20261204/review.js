'use strict';
const $ = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
let en = query.get('lang') === 'en', dark = query.get('theme') === 'dark';
const t = (zh,eng) => en ? eng : zh;
const esc = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clock = seconds => [Math.floor(seconds / 60),Math.floor(seconds % 60)].map(n=>String(n).padStart(2,'0')).join(':');
const roles = () => ({guest:t('客户','Customer'),sales:t('销售','Sales'),pm:t('项目负责人','Project lead')});
const scenes = () => ({preview:t('预览链接','Preview link'),locked:t('受密码保护的链接','Password-protected link'),delivery:t('交付链接','Delivery link'),sales:t('销售 · 待客户预览','Sales · Awaiting review'),salesReady:t('销售 · 待交付','Sales · Ready for delivery'),pm:t('项目负责人工作台','Project workspace'),gone:t('已失效外链','Unavailable link')});
let scene = query.get('scene') in scenes() ? query.get('scene') : 'preview';
const shareId = query.get('share');
function saved(key){try{return JSON.parse(localStorage.getItem(key))}catch{return null}}
function save(key,value){try{localStorage.setItem(key,JSON.stringify(value));return true}catch{return false}}
const linkPrefix = 'lw-review-link-v2/';
const getLink = id => saved(linkPrefix+id);
const live = link => !!link && !link.revoked && link.expiresAt > Date.now();
let link = shareId ? getLink(shareId) : null;
if(shareId) scene = !live(link) ? 'gone' : link.passwordHash ? 'locked' : link.kind;
let flowGroup = link?.flowGroup || (scene==='salesReady'?'ready':'review');
const stageKey = () => 'lw-review-stage-v2/'+flowGroup;
const stage = () => saved(stageKey()) || flowGroup;
const sales = () => scene==='sales' || scene==='salesReady';
const canQuote = () => sales() && stage()==='review';
let audience='all', decision=null, expireTimer;
function ensureAccess(){
 if(!shareId)return true;
 link=getLink(shareId);
 if(live(link))return true;
 unlocked=false;prefill=false;scene='gone';shell();return false;
}
function watchExpiry(){
 if(!shareId || !live(link))return;
 clearTimeout(expireTimer);
 expireTimer=setTimeout(()=>{if(ensureAccess())watchExpiry()},Math.min(2147483647,Math.max(0,link.expiresAt-Date.now()+1)));
}
async function passwordHash(password,salt){
 const encoder=new TextEncoder();
 const material=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
 const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:encoder.encode(salt),iterations:120000},material,256);
 return Array.from(new Uint8Array(bits),byte=>byte.toString(16).padStart(2,'0')).join('');
}
let unlocked = false, v = [1,2,3].includes(+query.get('v')) ? +query.get('v') : 3, all = query.get('scope')==='all';
let replyTo=null, visibility='public', stamp=null, quote=null, editing=false, managing=false;
let releaseEdits={}, drafts={}, displayName='', email='', next=20, toastTimer;
let nameEdited=false, prefill=false;
const staff=()=>sales()||scene==='pm';
const title=()=>t('折光之间','Folded light');
const langTask=()=>t('英语国际版','International English cut');
const note=(n)=>releaseEdits[n]??[
 '',t('已按约定更新成片版本。','This cut includes the agreed updates.'),
 t('重排片头字卡，放慢纸面折转时的镜头推进。','Retimed the opening titles and slowed the camera move across the fold.'),
 t('片尾品牌标识多停留两秒，降低旁白下的音乐音量。','Held the closing logo for two more seconds and lowered the music under the voice-over.')
][n];
const deliveryView=()=>scene==='delivery'||(shareId && link?.kind==='delivery');
const delivered=()=>stage()==='delivered'||(!shareId && scene==='delivery');
const status=n=>{
 if(n<3 || stage()==='revision'&&!delivered())return t('客户要求修改','Revision requested');
 if(delivered())return t('已交付','Delivered');
 return stage()==='ready'?t('待交付','Ready for delivery'):t('待客户预览','Awaiting review');
};
const cut=n=>['',t('首轮样片','First assembly'),t('节奏调整版','Pacing revision'),t('品牌短片 · 国际市场长片尾版','Brand film with extended international end credits')][n];
const date=n=>['','2026-11-26','2026-12-01','2026-12-04'][n];
function row(id,ver,parent,role,name,zh,eng,sec,vis='public'){return {id,ver,parent,role,name,zh,eng,sec,vis,date:date(ver)}}
let comments=[
 row(1,3,null,'guest','Mira Chen','片尾这一拍舒服多了。可以再确认一下标识淡出前的停留时间吗？','The ending breathes now. Could you check how long the logo holds before it fades?',75),
 row(2,3,1,'sales','Alex Lin','收到，我和制作团队核对片尾的停留时长。','I’ll check the final hold with the production team.',null),
 row(3,3,1,'pm','Jo Park','这一版已经多留了两秒，从标记处可以看到完整收尾。','This cut holds for two extra seconds. The marker takes you to the full ending.',75),
 row(4,3,null,'pm','Jo Park','片尾停留已核对，待销售汇总客户意见。','End hold checked. Sales will consolidate the customer feedback.',null,'internal'),
 row(5,2,null,'guest','Mira Chen','镜头经过第一个折面时，字幕还在画面上。我希望保留旁白的节奏，又能让观众看清纸面的变化。请试试把字幕提前淡出，下一镜再出现品牌名；我们收到新版后会连着片尾一起看。','As the camera crosses the first fold, the title is still on screen. Could it fade before the crease changes direction so we can see the paper move? Please keep the voice-over timing and bring the brand name back in the following shot. We will review it together with the closing shot.',18),
 row(6,2,5,'sales','Alex Lin','已经记下，下一版保留旁白节奏。','Noted. We’ll keep the voice-over pace in the next cut.',null)
];
comments.filter(c=>c.role==='guest').forEach(c=>c.contact='mira@example.com');
const visible=()=>comments.filter(c=>staff()||c.vis==='public');
const getBody=c=>en?c.eng:c.zh;
const count=n=>visible().filter(c=>n==null||c.ver===n).length;
const msg=x=>{clearTimeout(toastTimer);$('notice').textContent=x;toastTimer=setTimeout(()=>$('notice').textContent='',3200)};
function chrome(){
 document.documentElement.lang=en?'en':'zh-CN'; document.body.classList.toggle('dark',dark);
 $('logo').src='media/lifewood-logo'+(dark?'-dark':'')+'.png';
 $('space').textContent=staff()?t('制作工作台','Production workbench'):t('客户审片','Film review');
 $('viewLabel').textContent=t('审核场景','Review scene');
 $('scene').innerHTML=Object.entries(scenes()).map(([key,name])=>'<option value="'+key+'">'+name+'</option>').join('');
 $('scene').value=scene; $('reviewTools').hidden=!!shareId || query.get('clean')==='1';
 document.title='Lifewood · '+$('space').textContent;
 $('lang').textContent=en?'中文':'English'; $('theme').textContent=dark?t('浅色','Light'):t('深色','Dark');
}
function shell(){
 chrome();const main=$('main');
 if(scene==='gone'||(scene==='locked'&&!unlocked)){
 const gone=scene==='gone';main.innerHTML='<section class="gate"><h1>'+ (gone?t('链接已失效','Link unavailable'):t('输入审片密码','Enter the review password'))+'</h1><p>'+
 (gone?t('请联系发送此链接的团队获取有效链接。','Ask the team that shared this link for a new one.'):t('此审片链接受密码保护。','This review link is password protected.'))+'</p>'+
 (gone?'':'<form id="unlock"><label class="field">'+t('访问密码','Access password')+'<input type="password" required id="pass" autocomplete="off"></label><button class="primary">'+t('解锁审片','Unlock review')+'</button><span id="unlockError" role="alert"></span></form>')+'</section>';
 if(!gone)$('unlock').onsubmit=async e=>{e.preventDefault();const form=e.currentTarget;
 const expected=link?.passwordHash||'bb1afa28ebda3794c5e850e831f8091eaa47594e28ca51d75aa7638e1974bf4a';
 const digest=await passwordHash($('pass').value,link?.salt||'atelier-review');
 if(!form.isConnected || !ensureAccess())return;
 if(digest!==expected){$('unlockError').textContent=t('密码有误，请重新输入。','Incorrect password. Try again.');return}unlocked=true;prefill=shareId?link.prefill:true;readName();shell()};return}
 main.innerHTML='<nav class="path">'+(staff()?t('工作台','Workbench'):t('客户审片','Film review'))+'<span>/</span>Atelier'+
 '<span>/</span>'+langTask()+'</nav>'+(staff()?'<div class="staffnav"><span>'+t('项目详情','Project details')+'</span><span>'+t('语言任务','Language task')+'</span><b>'+t('成片与客户反馈','Cuts and customer feedback')+'</b></div>':'')+
 '<div class="grid"><section class="watch"><div class="screen"><video id="film" controls playsinline preload="auto"></video></div><div id="info"></div></section><aside class="history" id="history"></aside><section class="discussion" id="discussion"></section></div>';
 media(); info(); historyPane(); discussion();
}
function readName(){
 const self=saved('lw-review-byline:'+ (shareId||scene))||{};
 displayName=self.name??(prefill?'Mira Chen':'Atelier');email=self.email??(prefill?'mira@example.com':'');nameEdited=false;
}
function media(seek=null,play=false){
 const film=$('film');if(!film)return;
 const src='media/v'+v+'.mp4';film.controlsList='nodownload';film.poster='media/v'+v+'.jpg';
 film.onloadedmetadata=null;
 if(seek!==null){const move=()=>{film.currentTime=Math.min(seek,film.duration||90);if(play)film.play().catch(()=>{})};film.onloadedmetadata=()=>{if(film.getAttribute('src')===src)move()}}
 film.src=src;film.load();
}
function info(){
 $('info').innerHTML='<div class="info"><div class="split"><div class="row"><span class="label">v'+v+'</span><span class="label '+(v===3?'':'warm')+'">'+status(v)+'</span></div>'+
 (deliveryView()&&delivered()&&v===3?'<a class="download" href="media/v3.mp4" download="Folded-light-v3.mp4">'+t('下载交付版','Download delivered cut')+'</a>':deliveryView()?'<span class="quiet">'+t('仅已交付版本可下载','Only delivered versions can be downloaded.')+'</span>':'')+
 '</div><h1>'+title()+' <span aria-hidden="true">/</span> '+cut(v)+'</h1><p class="meta">'+langTask()+'　·　'+date(v)+'　·　01:30</p></div><details class="release" open><summary>'+t('团队修改说明','Team release notes')+'</summary><p>'+esc(note(v))+'</p>'+
 (scene==='pm'?'<button class="flat" data-a="edit">'+t('编辑对客说明','Edit customer-facing notes')+'</button>':'')+'</details>'+
 (sales()?salesActions():'')+(editing?'<div class="edit"><form id="editNote"><label class="field">'+t('客户将看到此说明','Customers will see these notes')+'<textarea required maxlength="2000" id="newNote">'+esc(note(v))+'</textarea></label><div><button class="primary">'+t('确认发布说明','Publish notes')+'</button> <button type="button" data-a="edit">'+t('取消','Cancel')+'</button></div></form></div>':'');
 if(editing)$('editNote').onsubmit=e=>{e.preventDefault();const val=$('newNote').value.trim();if(!val)return;releaseEdits[v]=val;editing=false;info();historyPane();msg(t('对客修改说明已更新','Customer-facing notes updated'))}
}
function historyPane(){
 $('history').innerHTML='<div class="history-head split"><h2>'+t('历史版本','Version history')+' <span class="num">(3)</span></h2><span class="meta">'+t('最新优先','Newest first')+'</span></div><div class="versions">'+[3,2,1].map(n=>
 '<button class="version" data-version="'+n+'" aria-pressed="'+(n===v)+'"><span class="vimg"><img alt="" src="media/v'+n+'.jpg"><b>v'+n+'</b></span><span><span class="row"><strong class="vtitle">'+cut(n)+'</strong>'+(n===3?'<span class="latest">'+t('最新','Latest')+'</span>':'')+'</span><span class="meta">'+status(n)+' · '+count(n)+' '+t('条评论','comments')+'</span><span class="meta">'+date(n)+'</span><span class="summary">'+esc(note(n))+'</span></span></button>').join('')+'</div>'+
 (sales()?'<button class="flat" data-a="manage">'+t('管理任务分享链接','Manage task share link')+'</button><div id="manager"></div>':'');
 if(sales()&&managing)manager();
}

function salesActions(){
 const current=stage();
 if(v!==3)return '';
 const isReview=current==='review';
 const label=isReview?t('客户确认成品','Customer approved'):t('确认已交付客户','Confirm customer delivery');
 const heading=t('交付进度','Delivery progress');
 if(!['review','ready'].includes(current))return '<section class="sales-action"><h3>'+heading+'</h3><p>'+ (current==='delivered'?t('已完成客户交付。','Delivery to the customer is complete.'):t('修改意见已提交项目负责人核对。','The project lead is reviewing the revision request.'))+'</p></section>';
 const detail=isReview?t('确认客户已认可当前成片，此操作将完成交付。','Confirm the customer has approved this cut to complete delivery.'):t('将成片发送给客户后，登记本次交付。','Record the delivery after sending the final cut to the customer.');
 return '<section class="sales-action"><div><h3>'+heading+'</h3><p>'+detail+'</p></div>'+
 (decision===current?'<div class="decision-confirm"><strong>'+ (isReview?t('确认客户已经认可 v3 成片？','Has the customer approved v3?'):t('确认 v3 成片已交付给客户？','Has v3 been delivered to the customer?'))+'</strong><div class="actions"><button data-a="submitDecision" id="confirmDecision" class="primary">'+t('确认','Confirm')+'</button><button data-a="cancelDecision">'+t('取消','Cancel')+'</button></div></div>':'<button data-a="decide">'+label+'</button>')+'</section>';
}
function audiencePicker(){
 const labels={all:t('全部','All'),public:t('仅对客公开','Customer-facing only'),internal:t('仅内部备注','Internal notes only')};
 return '<label class="quiet">'+t('评论可见性','Audience')+' <select id="audience">'+Object.entries(labels).map(([value,label])=>'<option value="'+value+'" '+(audience===value?'selected':'')+'>'+label+'</option>').join('')+'</select></label>';
}
function shareUrl(id){const url=new URL(location.href);url.search='';url.hash='';url.searchParams.set('share',id);return url.href}
function listLinks(){
 const items=Object.keys(localStorage).filter(k=>k.startsWith(linkPrefix)).map(saved).filter(item=>item?.flowGroup===flowGroup && live(item)).sort((a,b)=>b.created-a.created);
 $('shareList').innerHTML=items.map(item=>{
  const expiry=new Intl.DateTimeFormat(en?'en-GB':'zh-CN',{year:'numeric',month:'short',day:'numeric'}).format(item.expiresAt);
  return '<li><div><a target="_blank" rel="noopener" href="'+esc(shareUrl(item.id))+'">'+(item.kind==='preview'?t('预览链接','Preview link'):t('交付链接','Delivery link'))+'</a><small>'+esc(expiry)+' '+t('到期','expiry')+'</small></div><div class="actions"><button type="button" data-a="copy" data-id="'+item.id+'">'+t('复制','Copy')+'</button><button type="button" data-a="revoke" data-id="'+item.id+'">'+t('撤销','Revoke')+'</button></div></li>'
 }).join('');
}
function manager(){
 const canDeliver=['ready','delivered'].includes(stage());
 const canCreate=canDeliver||stage()==='review';
 $('manager').innerHTML='<section class="panel"><form id="shareForm"><h3>'+t('创建任务分享链接','Create task share link')+'</h3><div class="pair"><label class="field">'+t('链接类型','Link type')+'<select id="kind"><option value="preview">'+t('预览','Preview')+'</option><option value="delivery" '+(canDeliver?'':'disabled')+'>'+t('交付','Delivery')+'</option></select></label><label class="field">'+t('有效期（1–90 天）','Expires in (1–90 days)')+'<input id="days" type="number" min="1" max="90" step="1" required value="7"></label></div><label class="field">'+t('访问密码（选填）','Access password (optional)')+'<input id="pw" type="password" minlength="12" maxlength="128" autocomplete="new-password" placeholder="'+t('12–128 个字符','12–128 characters')+'"></label><label class="checkrow"><input id="allowPrefill" type="checkbox" disabled>'+t('解锁后带入默认联系人','Prefill the contact after unlocking')+'</label><span class="quiet" id="linkHint"></span><button class="primary" '+(canCreate?'':'disabled')+'>'+t('创建链接','Create link')+'</button></form><ul id="shareList"></ul></section>';
 listLinks();
 const explainKind=()=>{
  $('linkHint').textContent=$('kind').value==='delivery'?t('仅已交付版本可下载。','Only delivered versions can be downloaded.'):canDeliver?t('预览链接仅支持播放。','Preview links allow playback only.'):t('客户确认成品后可创建交付链接。','Delivery links are available after customer approval.');
 };
 $('kind').onchange=explainKind;explainKind();
 $('pw').oninput=()=>{const length=$('pw').value.length;const valid=length>=12 && length<=128;$('pw').setCustomValidity(length&&!valid?t('密码长度须为 12–128 个字符。','Use 12–128 characters.'):'');$('allowPrefill').disabled=!valid;if(!valid)$('allowPrefill').checked=false};
 $('shareForm').onsubmit=async e=>{
  e.preventDefault();const form=e.currentTarget;if(!form.reportValidity())return;
  const kind=$('kind').value,days=$('days').valueAsNumber,password=$('pw').value,prefill=!!password&&$('allowPrefill').checked;
  if(!Number.isInteger(days)||days<1||days>90||!canCreate||kind==='delivery'&&!canDeliver)return;
  const submit=form.querySelector('.primary');if(submit.disabled)return;submit.disabled=true;
  try{
   const id=crypto.randomUUID(),salt=password?crypto.randomUUID():null;
   const digest=password?await passwordHash(password,salt):null;
   if(!form.isConnected)return;
   const created=Date.now();
   if(!save(linkPrefix+id,{id,flowGroup,kind,prefill,passwordHash:digest,salt,created,expiresAt:created+days*86400000,revoked:false}))throw Error();
   $('pw').value='';$('pw').dispatchEvent(new Event('input'));listLinks();msg(t('分享链接已创建','Share link created'));
  }catch{msg(t('链接创建失败，请重试。','Could not create the link. Try again.'))}finally{submit.disabled=false}
 };
}
function commentHtml(c,child=false){
 const scope=c.vis==='internal'?'<span class="scope internal">'+t('仅内部','Internal only')+'</span>':'';
 return '<article class="'+(child?'reply':'thread')+' '+c.vis+'" data-id="'+c.id+'"><div class="by"><span class="avatar '+c.role+'">'+esc(Array.from(c.name)[0])+'</span><strong>'+esc(c.name)+'</strong><span class="meta">'+roles()[c.role]+'</span>'+scope+'<span class="meta">v'+c.ver+' · '+c.date+'</span></div><p class="body">'+
 (c.sec==null?'':'<button class="anchor" data-jump="'+c.id+'">'+clock(c.sec)+'</button> ')+esc(getBody(c))+'</p>'+(staff() && c.contact?'<details class="quiet"><summary>'+t('客户联系邮箱','Customer contact')+'</summary>'+esc(c.contact)+'</details>':'')+
 (child?'':'<div class="actions"><button class="flat" data-reply="'+c.id+'">'+t('回复','Reply')+'</button>'+
 (canQuote()&&c.role==='guest'?'<button class="flat" data-quote="'+c.id+'">'+t('引用为修改意见','Quote for revision')+'</button>':'')+'</div>'+
 (visible().some(r=>r.parent===c.id)?'<div class="replies">'+visible().filter(r=>r.parent===c.id).map(r=>commentHtml(r,true)).join('')+'</div>':''))+'</article>';
}
function dk(){return [scene,v,replyTo??0,visibility].join('/')}
function composer(){
 const parent=comments.find(c=>c.id===replyTo);
 return '<form class="compose" id="compose"><div class="split"><strong>'+ (parent?t('回复 ','Reply to ')+esc(parent.name)+' · v'+parent.ver:t('发表评论','Add a comment')+' · v'+v)+'</strong>'+
 (parent?'<button type="button" class="flat" data-a="cancelReply">'+t('取消回复','Cancel reply')+'</button>':'')+'</div>'+
 (!staff()?'<details id="byline" '+(nameEdited?'open':'')+'><summary class="quiet">'+t('评论署名','Comment as')+' · '+esc(displayName)+'</summary><div class="identity"><label class="field">'+t('姓名','Name')+'<input id="name" maxlength="80" required value="'+esc(displayName)+'"></label><label class="field">'+t('联系邮箱（选填）','Email (optional)')+'<input id="email" type="email" maxlength="254" value="'+esc(email)+'"></label></div><small class="quiet">'+t('联系邮箱仅团队可见。','Only the team can see your email.')+'</small></details>':
 '<div class="row"><span class="scope '+(visibility==='internal'?'internal':'')+'">'+(visibility==='internal'?t('仅内部备注','Internal note'):t('客户可见','Visible to customer'))+'</span>'+(parent?'':'<select id="visibility" aria-label="'+t('发布可见性','Post visibility')+'"><option value="public">'+t('对客公开','Customer-facing')+'</option><option value="internal" '+(visibility==='internal'?'selected':'')+'>'+t('仅内部','Internal only')+'</option></select>')+'</div>')+
 '<textarea id="body" required maxlength="2000" aria-label="'+t('评论正文','Comment text')+'" placeholder="'+t('写下你对这一版的意见…','Leave feedback on this cut…')+'">'+esc(drafts[dk()]||'')+'</textarea><div class="split"><button class="anchor" type="button" data-a="stamp">'+(stamp==null?t('＋ 关联当前时间点','＋ Add current time'):clock(stamp)+' ×')+'</button><button class="primary">'+(visibility==='internal'?t('保存内部备注','Save internal note'):parent?t('发布回复','Post reply'):t('发布评论','Post comment'))+'</button></div></form>';
}
function discussion(){
 const filtered=visible().filter(c=>(all||c.ver===v)&&(!staff()||audience==='all'||c.vis===audience));
 const roots=filtered.filter(c=>!c.parent).sort((a,b)=>b.ver-a.ver||b.id-a.id);
 $('discussion').innerHTML='<div class="sectionHead split"><h2>'+t('评论与回复','Comments')+' <span class="num">('+filtered.length+')</span></h2><select id="filter" aria-label="'+t('评论范围','Comment scope')+'"><option value="current">'+t('仅看当前版本','Current cut')+' v'+v+'</option><option value="all" '+(all?'selected':'')+'>'+t('全部对客版本','All customer cuts')+'</option></select>'+(staff()?audiencePicker():'')+'</div>'+composer()+
 (quote?'<form class="draft" id="revision"><h3>'+t('客户修改意见草稿','Customer revision draft')+'</h3><label class="field">'+t('提交对象为当前待预览成片 v3。核对引文后手动确认。','Applies to v3, the cut awaiting review. Check the quote before confirming.')+'<textarea required id="quoteText">'+esc(quote)+'</textarea></label><button class="primary">'+t('确认提交修改意见','Submit revision request')+'</button> <button type="button" data-a="drop">'+t('取消','Cancel')+'</button></form>':'')+
 (roots.length?roots.map(c=>commentHtml(c)).join(''):'<p class="empty">'+(staff()&&audience!=='all'?t('没有符合筛选条件的评论。','No comments match these filters.'):t('这个版本还没有评论。可关联播放时间，留下第一条意见。','No comments on this cut yet. Add a time marker to leave the first note.'))+'</p>');
 if($('audience'))$('audience').onchange=()=>{audience=$('audience').value;discussion()};
 $('filter').onchange=()=>{all=$('filter').value==='all';discussion()};
 $('body').oninput=()=>drafts[dk()]=$('body').value;
 if($('name')){ $('name').oninput=()=>{displayName=$('name').value;nameEdited=true};$('email').oninput=()=>{email=$('email').value;nameEdited=true};$('byline').ontoggle=()=>{if($('byline'))nameEdited=$('byline').open}; $('compose').addEventListener('invalid',e=>{if(e.target.id==='name'||e.target.id==='email')$('byline').open=true},true)}
 if($('visibility'))$('visibility').onchange=()=>{visibility=$('visibility').value;stamp=null;discussion()};
 $('compose').onsubmit=e=>{e.preventDefault();const body=$('body').value.trim(),name=staff()?(scene==='pm'?'Jo Park':'Alex Lin'):displayName.trim();if(!ensureAccess())return;if(!body||!name){msg(t('请填写署名与正文','Enter a name and comment'));return}
 const c=row(++next,v,replyTo,staff()?scene:'guest',name,body,body,stamp,visibility);c.date='2026-12-04';if(!staff())c.contact=email.trim();comments.push(c);if(!staff())save('lw-review-byline:'+(shareId||scene),{name,email}); delete drafts[dk()];replyTo=null;stamp=null;visibility='public';discussion();historyPane();msg((c.vis==='internal'?t('内部备注已保存','Internal note saved'):t('评论已发布','Comment posted')))};
 if($('revision')){$('quoteText').oninput=()=>quote=$('quoteText').value;$('revision').onsubmit=e=>{e.preventDefault();if(!$('quoteText').value.trim())return;if(!canQuote())return;save(stageKey(),'revision');quote=null;decision=null;info();historyPane();discussion();msg(t('修改意见已提交，等待项目负责人核对','Revision request sent to the project lead'))}}
}
function selectVersion(n,seek=null,play=false){
 const changed=n!==v;v=n;editing=false;replyTo=null;stamp=null;visibility='public';
 if(changed)media(seek,play);else if(seek!==null){$('film').currentTime=seek;if(play)$('film').play().catch(()=>{})}
 info();historyPane();discussion()
}
function focusComposer(){$('body').focus();$('compose').scrollIntoView({block:'center'})}
document.addEventListener('click',async e=>{
 const b=e.target.closest('button');if(!b)return;
 if(b.dataset.version){selectVersion(+b.dataset.version);return}
 if(b.dataset.jump){const c=visible().find(x=>x.id===+b.dataset.jump);if(c){selectVersion(c.ver,c.sec,true);$('film').scrollIntoView({block:'center'})}return}
 if(b.dataset.reply){const c=visible().find(x=>x.id===+b.dataset.reply);selectVersion(c.ver);replyTo=c.id;visibility=c.vis;discussion();focusComposer();return}
 if(b.dataset.quote && canQuote()){const c=visible().find(x=>x.id===+b.dataset.quote);quote='v'+c.ver+(c.sec===null?'':' · '+clock(c.sec))+' · '+c.name+'\n'+getBody(c);discussion();$('quoteText').focus();return}
 switch(b.dataset.a){
 case 'edit':editing=!editing;info();if(editing)$('newNote').focus();break;
 case 'stamp':stamp=stamp==null?Math.floor($('film').currentTime):null;discussion();break;
 case 'cancelReply':replyTo=null;stamp=null;visibility='public';discussion();break;
 case 'drop':quote=null;discussion();break;
 case 'decide':decision=stage();info();$('confirmDecision')?.focus();break;
 case 'cancelDecision':decision=null;info();break;
 case 'submitDecision':if(sales() && v===3 && decision===stage() && ['review','ready'].includes(decision)){save(stageKey(),'delivered');quote=null;decision=null;info();historyPane();discussion();msg(t('交付已记录','Delivery recorded'))}break;
 case 'manage':managing=!managing;historyPane();break;
 case 'revoke':{const item=getLink(b.dataset.id);if(!sales()||!live(item))break;
 item.revoked=true;if(save(linkPrefix+item.id,item)){manager();msg(t('分享链接已撤销','Share link revoked'))}break}
 case 'copy':try{await navigator.clipboard.writeText(shareUrl(b.dataset.id));msg(t('链接已复制','Link copied'))}catch{msg(t('请使用链接菜单复制地址','Use the link menu to copy its address'))}break;
 }
});
$('scene').onchange=()=>{scene=$('scene').value;if(scene==='salesReady')flowGroup='ready';else if(scene==='sales')flowGroup='review';v=3;all=false;decision=null;audience='all';replyTo=null;visibility='public';quote=null;editing=false;managing=false;stamp=null;prefill=false;unlocked=false;readName();shell()};
function restyle(){const film=$('film');chrome();if(film){const path=$('main').querySelector('.path');path.firstChild.textContent=staff()?t('工作台','Workbench'):t('客户审片','Film review');path.lastChild.textContent=langTask();if(staff()){const s=document.querySelector('.staffnav');s.children[0].textContent=t('项目详情','Project details');s.children[1].textContent=t('语言任务','Language task');s.children[2].textContent=t('成片与客户反馈','Cuts and customer feedback')}info();historyPane();discussion()}else shell()}
$('lang').onclick=()=>{en=!en;restyle()};$('theme').onclick=()=>{dark=!dark;restyle()};
window.addEventListener('storage',ev=>{
 if(shareId && (ev.key===linkPrefix+shareId||ev.key===null)){if(!ensureAccess())return}
 if(ev.key===stageKey()&&$('film')){decision=null;if(!canQuote())quote=null;info();historyPane();discussion()}
 if(sales()&&managing&&ev.key?.startsWith(linkPrefix))listLinks();
});
readName();shell();watchExpiry();
