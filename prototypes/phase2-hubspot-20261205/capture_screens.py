"""Chrome capture and DOM checks for the HubSpot intake module (Policy B).

python prototypes/phase2-hubspot-20261205/capture_screens.py [debug-port]
Needs Python 3.10+, websocket-client and a local Chrome. Serves only the prototype files on loopback.
"""
from pathlib import Path
import subprocess, tempfile, time, json, base64, urllib.request, sys
import websocket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

root = Path(__file__).resolve().parent
chrome = r'C:\Program Files\Google\Chrome\Application\chrome.exe'

# name, scene, width, height, lang, theme, extra query, async action
SHOTS = [
 ('01-queue', 'queue', 1440, 900, 'zh', 'light', '', ''),
 ('02-sync-loading', 'queue', 1366, 768, 'en', 'light', 'sync=loading', ''),
 ('03-error-empty', 'queue', 1366, 768, 'zh', 'dark', 'sync=error&filter=review&resolved=1', ''),
 ('04-create', 'create', 1440, 900, 'zh', 'light', '', ''),
 ('05-brief-delivery', 'brief', 1366, 768, 'en', 'dark', 'step=delivery', ''),
 ('06-references', 'brief', 390, 844, 'zh', 'light', 'step=files', ''),
 ('07-deliver-direct', 'deliver', 1440, 900, 'zh', 'light', '', 'set("acceptance_status","Accepted")'),
 ('08-deliver-hold', 'deliver', 1366, 768, 'en', 'dark', 'remote=hold', ''),
 ('09-deliver-scope-gap', 'deliver', 390, 844, 'zh', 'light', 'signed=2', 'document.querySelector(".hs").scrollIntoView({block:"start"})'),
 ('10-diff', 'diff', 1440, 900, 'en', 'light', '', 'document.querySelector("[name=choice][value=remote]").click()'),
 ('11-diff-rework', 'diff', 390, 844, 'en', 'dark', 'ticket=970000106', ''),
 ('12-bind-scope', 'bind', 1366, 768, 'zh', 'dark', 'bindScope=task', 'action("fetch"); await wait(650); document.querySelector("[name=ack]").click(); document.querySelector(".body").scrollTop=9999'),
 ('13-queue-mobile', 'queue', 390, 844, 'en', 'dark', '', ''),
]

FULL_PAGE = {'01-queue'}  # full-height capture so the original-vs-assembled panel is reviewable

HELPERS = r"""const check=(ok,msg)=>{if(!ok)throw Error("Assertion failed: "+(msg||"")+" @ "+location.search)};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const field=n=>document.querySelector('[name="'+n+'"]'),button=a=>document.querySelector('[data-action="'+a+'"]');
const action=a=>button(a).click(),error=()=>document.querySelector("#error")?.textContent||"";
const set=(n,v)=>{const el=field(n);el.value=v;el.dispatchEvent(new Event("input",{bubbles:true}));const again=field(n);again&&again.dispatchEvent(new Event("change",{bubbles:true}))};
const values=n=>Array.from(field(n).options,o=>o.value);
const text=s=>document.querySelector(s)?.textContent||"";
const scene=n=>{const el=document.querySelector("#scene");el.value=n;el.dispatchEvent(new Event("change",{bubbles:true}))};"""

# Copy hygiene: no machine codes, pipeline/stage IDs, or placeholder vocabulary in visible text.
HYGIENE = r"""(()=>{const s=document.body.innerText;
 const bad=[/\b[a-z]+_[a-z_]+\b/,/\b\d{10}\b/,/模拟|假数据|\bdemo\b|preview/i,/project\.deliver|customer_feedback|pending_review|outbound_milestones|raw_snapshot/];
 return bad.map(r=>(s.match(r)||[])[0]).filter(Boolean)})()"""

# WCAG AA text contrast for visible, enabled text (disabled controls are exempt).
CONTRAST = r"""(()=>{const parse=c=>{const m=c.match(/rgba?\(([^)]+)\)/);if(!m)return null;const p=m[1].split(/[ ,/]+/).filter(Boolean).map(Number);return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1}};
 const lum=({r,g,b})=>{const f=v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4};return .2126*f(r)+.7152*f(g)+.0722*f(b)};
 const bgOf=el=>{for(let n=el;n;n=n.parentElement){const c=parse(getComputedStyle(n).backgroundColor);if(c&&c.a>.5)return c}return parse(getComputedStyle(document.body).backgroundColor)};
 const out=[];const seen=new Set();
 for(const el of document.querySelectorAll("body *")){
  if(![...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))continue;
  if(el.closest(".sr,[disabled],:disabled,[aria-disabled=true],[aria-busy=true],.is-off,#tools"))continue;
  const r=el.getBoundingClientRect();if(!r.width||!r.height||r.bottom<0||r.top>innerHeight)continue;
  const cs=getComputedStyle(el);if(cs.visibility==="hidden"||+cs.opacity<.9)continue;
  const fg=parse(cs.color),bg=bgOf(el);if(!fg||!bg)continue;
  const a=lum(fg),b=lum(bg),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  const large=parseFloat(cs.fontSize)>=24||(parseFloat(cs.fontSize)>=18.66&&+cs.fontWeight>=700);
  if(ratio<(large?3:4.5)){const k=el.textContent.trim().slice(0,30);if(!seen.has(k)){seen.add(k);out.push(k+" "+ratio.toFixed(2))}}}
 return out})()"""

LAYOUT = r"""(()=>{const s=document.querySelector(".sheet"),b=document.querySelector(".body"),f=document.querySelector(".foot");
 const nobtnName=[...document.querySelectorAll("button,select,input:not([type=hidden]),textarea")].filter(x=>{const lab=x.labels&&x.labels.length;return !(x.getAttribute("aria-label")||x.textContent.trim()||lab||x.closest("label"))}).length;
 return {width:document.documentElement.scrollWidth,viewport:innerWidth,
  footer:!s||(f.getBoundingClientRect().bottom<=innerHeight+1&&b.getBoundingClientRect().bottom<=f.getBoundingClientRect().top+1),
  horizontal:[...document.querySelectorAll(".body,.fields,.panel,.detail,.hs,.route,.policy,.metrics,.sheet")].every(x=>x.scrollWidth<=x.clientWidth+2),
  clipped:[...document.querySelectorAll("button,.pill,.stage")].filter(x=>x.offsetParent&&x.scrollWidth>x.clientWidth+1).map(x=>x.textContent.trim().slice(0,24)),
  unnamed:nobtnName}})()"""

CASES = [
 # PM queue: policy strip, inbound stage badges, out-of-scope trace, filters and empty state
 ('scene=queue', r"""check(text(".policy").includes("当前写回策略：仅最终交付写回 Completed（内部工序与返修零写入）"),"policy");
  const t=document.querySelector("tbody").textContent; for(const s of ["未开始","进行中","HubSpot 外部挂起","外部返修 · 待核对"]) check(t.includes(s),s);
  const row=[...document.querySelectorAll("tbody tr")].find(r=>r.textContent.includes("#970000103")); check(row.textContent.includes("此前已关联 · 已变更范围"),"paused row");
  action("row-5"); check(text(".detail").includes("出站写入已停止"),"paused note"); check(!document.querySelector(".detail button"),"paused read only");
  check(text(".detail").includes("工单原始说明") && text(".detail").includes("[系统按结构化字段拼装]"),"sources");
  action("filter-review"); check(document.querySelectorAll("tbody tr").length===2,"review rows"); check(button("filter-review").getAttribute("aria-pressed")==="true");
  action("lang"); check(text(".policy").includes("Writeback policy: only final delivery writes Completed"),"policy en"); check(text("tbody").includes("On hold in HubSpot")||text("tbody").includes("External rework"),"en badges");"""),
 ('scene=queue&filter=review&resolved=1', r"""check(document.querySelector(".empty"),"empty state"); check(text(".empty").includes("没有待核对的工单"));
  action("filter-all"); check(document.querySelectorAll("tbody tr").length===6,"all rows"); check(text("tbody").includes("外部返修已核对"),"rework ack flag");"""),
 ('scene=queue&lang=en', r"""action("sync"); check(button("sync").getAttribute("aria-busy")==="true","busy"); check(document.querySelector("[role=progressbar]"),"progress");
  button("sync").click(); await wait(1600); check(!button("sync").hasAttribute("aria-busy"),"done"); check(text("#message").includes("Sync complete"),"toast");"""),
 ('scene=queue&sync=error', r"""check(document.querySelector(".alert.danger[role=alert]"),"error banner"); check(text(".alert").includes("暂时限制了请求频率"));
  check(document.querySelectorAll("tbody tr").length===6,"stale data kept"); button("sync").click(); check(button("sync").getAttribute("aria-busy")==="true");"""),
 ('scene=stage', r"""check(document.querySelector("h1").textContent==="需求受理","legacy stage scene falls back"); check(!document.querySelector('[data-action^="stage-"]'));"""),
 # Final delivery: direct close from Not Started with validation
 ('scene=deliver&lang=en', r"""check(text(".route").includes("Not Started") && text(".route").includes("Completed"),"route");
  check(field("syncClose").checked && !field("syncClose").disabled,"switch on"); check(button("confirmDeliver").textContent==="Confirm delivery and close");
  check(text(".readout").includes("2026-12-05"),"receipt date"); check(values("acceptance_status").join("|")==="|Accepted"); check(!document.querySelector("input[type=date]"));
  action("confirmDeliver"); check(error().includes("Accepted"),"needs accepted"); check(field("acceptance_status").getAttribute("aria-invalid")==="true");
  set("acceptance_status","Accepted"); set("acceptance_date","2026-02-30"); action("confirmDeliver"); check(error().includes("valid date"),"bad date");
  set("acceptance_date","2026-12-04"); action("confirmDeliver"); check(error().includes("Acceptance date cannot precede the delivery receipt date (2026-12-05)"),"early date");
  set("acceptance_date","2026-12-05"); action("confirmDeliver"); check(button("confirmDeliver").getAttribute("aria-busy")==="true","submitting");
  await wait(800); check(!document.querySelector(".sheet"),"closed"); check(text("main").includes("HubSpot close queued"),"queued");"""),
 ('scene=deliver&remote=progress', r"""check(!field("syncClose").disabled,"In Progress allowed");"""),
 ('scene=deliver&remote=ready', r"""check(!field("syncClose").disabled,"Ready allowed");"""),
 ('scene=deliver&remote=review', r"""check(!field("syncClose").disabled,"Client Review allowed");"""),
 ('scene=deliver&remote=hold', r"""check(document.querySelector(".alert.warn[role=alert]") && text(".alert").includes("外部状态暂停自动关单，请转人工核对"),"hold alert");
  check(field("syncClose").disabled && field("acceptance_status").matches(":disabled"),"blocked"); check(document.querySelector(".route.blocked"));
  check(button("confirmDeliver").textContent==="确认已交付客户","local only"); action("confirmDeliver"); await wait(800); check(text("main").includes("未发送 HubSpot 结单"));"""),
 ('scene=deliver&remote=rework&lang=en', r"""check(text(".alert").includes("Rework") && field("syncClose").disabled,"rework blocked");"""),
 ('scene=deliver&remote=internal', r"""check(field("syncClose").disabled && text(".alert").includes("内部审核"),"internal blocked");"""),
 ('scene=deliver&remote=done', r"""check(field("syncClose").disabled && document.querySelector(".route.same"),"idempotent");"""),
 ('scene=deliver&mode=readonly', r"""check(field("syncClose").disabled && text(".hs").includes("只读"),"readonly");"""),
 ('scene=deliver&signed=2', r"""check(field("syncClose").disabled && text(".hs").includes("还差 1 部成片未签批"),"gap"); check(document.querySelectorAll(".scope li.gap").length===1);"""),
 ('scene=deliver&lang=en', r"""field("syncClose").click(); check(!field("syncClose").checked && field("acceptance_status").matches(":disabled"),"switch off");
  check(button("confirmDeliver").textContent==="Confirm customer delivery"); action("confirmDeliver"); await wait(800); check(!document.querySelector(".sheet") && text("main").includes("No HubSpot close sent"));"""),
 # Sales brief and create
 ('scene=brief', r"""check(field("service_type").readOnly,"service read only"); action("step-delivery"); check(field("aigc_language").readOnly); check(text(".sheet").includes("未映射语种"));
  check(!document.querySelector("input[type=date]"),"ISO text dates"); action("step-files"); check(text(".sheet").includes("文件正文零中转") && text(".sheet").includes("受控深链与回执 ID"));"""),
 ('scene=create', r"""set("service_type","other"); check(button("submitBrief").disabled,"non-video blocked"); set("service_type","video_generation");
  action("step-delivery"); check(field("aigc_language").value===""); check(values("aigc_language").length===26);
  for(const [source,code] of [["Indonesian","id-ID"],["Vietnamese","vi-VN"],["Arabic","ar"],["Portuguese","pt-BR"],["Spanish","es-ES"],["English","en-US"]]){
    set("aigc_language",source); check([...document.querySelectorAll(".sheet .pill")].some(p=>p.textContent===code),code); }
  set("aigc_language","Filipino / Tagalog"); check(text(".sheet").includes("不支持自动映射"),"unmapped protection");
  action("submitBrief"); check(error().length>0,"create validation");"""),
 ('scene=create&lang=en', r"""set("subject","New scope"); action("save"); scene("brief"); set("subject","Separate revision"); action("save");
  check(sessionStorage.getItem("folio-intake/S-07/Folio-Atelier/new/0").includes("New scope"));
  check(sessionStorage.getItem("folio-intake/S-07/Folio-Atelier/970000111/3").includes("Separate revision"));
  scene("create"); check(field("subject").value==="New scope");"""),
 # Diff
 ('scene=diff', r"""action("resolve"); check(error().length>0); document.querySelector('[name=choice][value=local]').click(); action("resolve"); check(!document.querySelector(".sheet"));"""),
 ('scene=diff&ticket=970000106&lang=en', r"""check(text(".diffTable").includes("External rework"),"stage row"); check(document.querySelector('[name=choice][value=remote]').disabled,"nothing to adopt");
  document.querySelector('[name=choice][value=local]').click(); action("resolve"); check(text("tbody").includes("Rework reviewed"),"ack flag");"""),
 # Historical bind
 ('scene=bind&lang=en', r"""check(button("confirmBind").disabled && button("fetch").disabled,"need scope");
  document.querySelector('[name=bindScope][value=task]').click(); check(!button("fetch").disabled,"fetch enabled");
  action("fetch"); check(text(".flow").includes("Looking up"),"loading"); await wait(650); check(text(".sheet").includes("AIGC / AEO-GEO Service"),"found");
  field("ack").click(); check(!button("confirmBind").disabled); set("ticketId","970009902"); check(button("confirmBind").disabled && text(".flow").includes("no longer applies"),"stale");
  set("ticketId","123456"); action("fetch"); await wait(650); check(document.querySelector(".alert.danger"),"missing");
  set("ticketId","970009901"); action("fetch"); await wait(650); field("ack").click(); action("confirmBind"); check(!document.querySelector(".sheet")); check(text("tbody").includes("#970009901"),"linked");"""),
 ('scene=bind&bindScope=project', r"""action("fetch"); await wait(650); check(text(".sheet").includes("整项目占位"),"scope shown"); field("ack").click();
  document.querySelector('[name=bindScope][value=task]').click(); check(button("confirmBind").disabled,"scope change resets");
  document.querySelector('[name=bindScope][value=project]').click(); action("fetch"); await wait(650); field("ack").click(); action("confirmBind"); check(text(".listhead").includes("#970009901"),"placeholder");"""),
 # Keyboard: Escape closes and focus returns to the opener
 ('scene=queue&clean=1', r"""const opener=document.querySelector('[data-action^="diff-"]')||(action("filter-review"),document.querySelector('[data-action^="diff-"]'));
  opener.focus(); opener.click(); check(document.activeElement.closest(".sheet"),"focus in dialog");
  document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true})); check(!document.querySelector(".sheet")); check(document.activeElement.dataset.action?.startsWith("diff-"),"focus returned");"""),
]


class Assets(BaseHTTPRequestHandler):
    TYPES = {'/index.html': 'text/html', '/intake.js': 'text/javascript', '/intake.css': 'text/css',
             '/media/lifewood-logo.png': 'image/png', '/media/lifewood-logo-dark.png': 'image/png'}

    def do_GET(self):
        target = urlsplit(self.path).path
        if target not in self.TYPES:
            self.send_error(404); return
        body = (root / target[1:]).read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', self.TYPES[target] + '; charset=utf-8' if target.endswith(('.html', '.js', '.css')) else self.TYPES[target])
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def capture(entry):
    with tempfile.TemporaryDirectory(prefix='lw-intake-', ignore_cleanup_errors=True) as profile:
        port = int(sys.argv[1]) if len(sys.argv) > 1 else 0
        proc = None
        try:
            if not port:
                proc = subprocess.Popen([chrome, '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--disable-background-networking',
                                         '--disable-component-update', '--disable-sync', '--no-proxy-server', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                active = Path(profile) / 'DevToolsActivePort'
                for _ in range(150):
                    if active.exists() and active.read_text().strip(): break
                    if proc.poll() is not None: raise RuntimeError('Chrome exited before opening the capture session')
                    time.sleep(.1)
                port = active.read_text().splitlines()[0]
            endpoint = 'http://127.0.0.1:' + str(port)
            target = json.load(urllib.request.urlopen(urllib.request.Request(endpoint + '/json/new?about:blank', method='PUT')))
            ws = websocket.create_connection(target['webSocketDebuggerUrl'], suppress_origin=True, timeout=15)
            seq = 0

            def cmd(method, **params):
                nonlocal seq
                seq += 1; ws.send(json.dumps(dict(id=seq, method=method, params=params)))
                while True:
                    msg = json.loads(ws.recv())
                    if msg.get('method') == 'Runtime.exceptionThrown': raise RuntimeError(str(msg))
                    if msg.get('id') == seq:
                        if 'error' in msg: raise RuntimeError(msg['error'])
                        return msg['result']

            def js(expr):
                r = cmd('Runtime.evaluate', expression=expr, returnByValue=True, awaitPromise=True)
                if 'exceptionDetails' in r: raise RuntimeError(r['exceptionDetails'].get('exception', {}).get('description') or str(r))
                return r['result'].get('value')

            def run(body):
                return js('(async()=>{' + HELPERS + '\n' + body + '\n})()')

            cmd('Runtime.enable'); cmd('Page.enable')

            def navigate(url):
                cmd('Page.navigate', url=url)
                for _ in range(80):
                    if js('location.href===' + json.dumps(url) + ' && document.readyState==="complete" && !!document.querySelector(".brand")'): break
                    time.sleep(.1)
                assert js('!!document.querySelector(".brand")'), url
                js('try{sessionStorage.clear()}catch{}')

            shots_dir = root / 'screens'
            shots_dir.mkdir(exist_ok=True)
            for old in shots_dir.glob('*.png'):
                old.unlink()
            for name, scene, w, h, lang, theme, extra, act in SHOTS:
                cmd('Emulation.setDeviceMetricsOverride', width=w, height=h, deviceScaleFactor=1, mobile=False)
                navigate(entry + f'?clean=1&scene={scene}&lang={lang}&theme={theme}' + ('&' + extra if extra else ''))
                if act: run(act)
                run('await document.fonts.ready; await wait(120); document.activeElement?.blur?.()')
                if name in FULL_PAGE:
                    full = js('Math.ceil(document.documentElement.scrollHeight)')
                    cmd('Emulation.setDeviceMetricsOverride', width=w, height=full, deviceScaleFactor=1, mobile=False)
                    run('await wait(120)')
                hygiene = js(HYGIENE)
                assert not hygiene, (name, 'copy hygiene', hygiene)
                contrast = js(CONTRAST)
                assert not contrast, (name, 'contrast', contrast)
                layout = js(LAYOUT)
                assert layout['viewport'] == w and layout['width'] <= w and layout['footer'] and layout['horizontal'] and not layout['clipped'] and not layout['unnamed'], (name, layout)
                data = cmd('Page.captureScreenshot', format='png', captureBeyondViewport=False)['data']
                (shots_dir / f'{name}-{w}-{lang}-{theme}.png').write_bytes(base64.b64decode(data))
                print('shot', name, w, lang, theme, 'ok', flush=True)
            cmd('Emulation.setDeviceMetricsOverride', width=1366, height=768, deviceScaleFactor=1, mobile=False)
            for query, body in CASES:
                navigate(entry + '?' + query)
                run(body)
            print(f'{len(SHOTS)} screenshots, {len(CASES)} interaction cases passed', flush=True)
            ws.close()
            urllib.request.urlopen(endpoint + '/json/close/' + target['id']).read()
        finally:
            if proc is not None and proc.poll() is None: subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], capture_output=True)
            if proc is not None: proc.wait(timeout=10)


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Assets) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            capture('http://127.0.0.1:' + str(server.server_port) + '/index.html')
        finally:
            server.shutdown()
