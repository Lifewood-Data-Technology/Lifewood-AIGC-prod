// Renders the real HubSpot Phase 2 (Policy B) touchpoints with a stubbed network:
// A PM intake strip/sync/staging + diff/reconcile, A' acceptance scope, B sales create notice + submitted revision,
// C final-delivery close (Completed) and D historical binding. Covers normal/loading/empty/error/blocked states,
// ZH/EN copy without machine codes, and permission-based hiding.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";

register("./support/tsx-load.mjs", import.meta.url);
type Row = Record<string, unknown>;
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM('<!doctype html><html><body><div id="root" class="app-shell"></div></body></html>', { url: "https://aigc.example.test/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "Node", "Element", "Event", "CustomEvent",
  "MouseEvent", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage"])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? window : (window as unknown as Row)[key] });
(globalThis as Row).IS_REACT_ACT_ENVIRONMENT = true;

type Panels = typeof import("../app/HubSpotPanels.tsx");
let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let P: Panels;
let root: import("react-dom/client").Root;
const realFetch = globalThis.fetch;
type Call = { url: string; method: string; body: Row | null };
let calls: Call[] = [];
let routes: Record<string, (call: Call) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>> = {};

before(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  P = await import("../app/HubSpotPanels.tsx");
  root = ReactDOM.createRoot(document.getElementById("root")!);
});
after(async () => { await React.act(async () => root.unmount()); globalThis.fetch = realFetch; window.close(); });
beforeEach(() => {
  calls = [];
  routes = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, window.location.href);
    const call = { url: url.pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) as Row : null };
    calls.push(call);
    const handler = routes[`${call.method} ${call.url}`];
    const result = handler ? await handler(call) : { status: 404, body: { error: "Not found" } };
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

const flush = async (rounds = 4) => { for (let i = 0; i < rounds; i += 1) await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
async function render(node: import("react").ReactNode) { await React.act(async () => root.render(null)); await React.act(async () => root.render(node)); await flush(); }
const text = () => document.body.textContent ?? "";
// 2026-12-18 (layout B): the project summary line opens what needs a person with one 「需要处理」 toggle.
const attention = () => document.querySelector<HTMLButtonElement>(".hs-summary-attention");
const attentionOpen = () => attention()?.getAttribute("aria-expanded") ?? null;
async function toggleAttention() { const target = attention(); assert.ok(target, "missing attention toggle"); await React.act(async () => target.click()); await flush(); }
const button = (label: string | RegExp, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find(item => typeof label === "string" ? item.textContent?.trim() === label : label.test(item.textContent ?? ""));
async function click(label: string | RegExp, scope: ParentNode = document) { const target = button(label, scope); assert.ok(target, `missing button ${label}`); await React.act(async () => target.click()); await flush(); }
async function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = element instanceof window.HTMLSelectElement ? window.HTMLSelectElement.prototype : element instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event(element instanceof window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  await flush();
}
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
function assertHygiene(label: string) {
  const visible = text();
  assert.equal(/\b[a-z]+_[a-z_]+\b/.test(visible), false, `${label}: machine code visible → ${visible.match(/\b[a-z]+_[a-z_]+\b/)?.[0]}`);
  assert.equal(/模拟|假数据|\bdemo\b/i.test(visible), false, `${label}: placeholder copy visible`);
}

const link = (extra: Partial<import("../lib/hubspot-contract").HubSpotLinkSummary> = {}) => ({
  id: "link-1", ticketId: "970000102", requestId: null, projectId: null, languageProjectId: null, bindingMode: "auto_intake", clientId: "client-1",
  subject: "Colour lab · Swatch film", serviceType: "video_generation", sourceLanguage: "Indonesian", duration: "45s", style: "Educational",
  plannedQuantity: 3, startDate: "2026-11-18", externalDueDate: "2026-12-18", holdReason: null, reworkReason: null, reworkStatus: null, reworkNotes: null,
  acceptanceStatus: null, acceptanceDate: null, actualCompletionDate: null, remoteModifiedMs: 1764900000000, stage: "Not Started", syncState: "synced",
  flags: [], revision: 2, description: { original: "Keep the swatch order.", text: "Keep the swatch order.", source: "original_content" }, actions: [],
  ...extra,
}) as import("../lib/hubspot-contract").HubSpotLinkSummary;
const summary = (extra: Partial<import("../lib/hubspot-contract").HubSpotPlatformSummary> = {}) => ({
  mode: "controlled_bidirectional", createEnabled: false, completedWriteback: true, links: [], actions: ["sync"], ...extra,
}) as import("../lib/hubspot-contract").HubSpotPlatformSummary;
const clients = [{ id: "client-1", name: "Folio Atelier" }];
const noop = () => {};

/** The requests page as a PM sees it since 2026-12-11: the HubSpot status bar, then (showStaging) the HubSpot queue tab. */
function intake(props: Row) {
  const { showStaging, clients: customers, salesOwners, canCreateCustomer, ...bar } = props;
  return React.createElement(React.Fragment, null, React.createElement(P.HubSpotIntakePanel, bar as never),
    showStaging ? React.createElement(P.HubSpotStagedQueue, { ...bar, clients: customers, salesOwners, canCreateCustomer } as never) : null);
}
describe("touchpoint A · intake strip, sync and staging", () => {
  it("renders nothing when HubSpot is missing or switched off", async () => {
    await render(intake({ summary: undefined, clients, locale: "zh", refresh: noop, showStaging: true }));
    assert.equal(text(), "");
    await render(intake({ summary: summary({ mode: "off" }), clients, locale: "zh", refresh: noop, showStaging: true }));
    assert.equal(text(), "");
  });
  for (const locale of ["zh", "en"] as const) it(`shows the Policy B strip, staging details and hidden empty groups (${locale})`, async () => {
    const staging = link({ id: "stage-1", ticketId: "970000101", syncState: "staging", sourceLanguage: "Filipino / Tagalog", plannedQuantity: null,
      flags: ["unmapped_language", "missing_quantity", "past_due_date"], description: { original: null, text: "[系统按结构化字段拼装] 项目：x；服务：video_generation；风格：Educational", source: "structured_fallback" } });
    await render(intake({ summary: summary({ links: [staging] }), clients, locale, refresh: noop, showStaging: true }));
    assert.match(text(), locale === "zh" ? /HubSpot 已连接/ : /HubSpot connected/);
    await click("ⓘ");
    assert.match(text(), locale === "zh" ? /客户确认最终交付后/ : /Customer approval of final delivery/);
    assert.match(text(), /HubSpot #970000101/);
    assert.match(text(), /Folio Atelier/);
    assert.match(text(), locale === "zh" ? /未映射语种.*片数待核定.*历史交期已保留/ : /Unmapped language.*Quantity to confirm.*Historical due date kept/);
    assert.match(text(), locale === "zh" ? /工单摘要（按字段整理）/ : /Ticket summary \(from fields\)/);
    assert.match(text(), locale === "zh" ? /服务：视频制作；语种：菲律宾语 \/ 他加禄语.*片数：待核定/ : /Service: Video Production; Language: Filipino \/ Tagalog.*Quantity: to confirm/);
    assertHygiene(`staging ${locale}`);
    await render(intake({ summary: summary(), clients, locale, refresh: noop, showStaging: true }));
    assert.equal(document.querySelector(".hs-staging"), null);
  });
  it("groups every unlinked ticket once and collapses paused and other records", async () => {
    const states = ["staging", "pending_review", "error", "paused_recycled", "synced"] as const;
    const links = states.map((syncState, i) => link({ id: String(i), syncState, actions: syncState === "pending_review" ? ["diff"] : [] }));
    await render(intake({ summary: summary({ links: [...links, link({ projectId: "linked" })] }), clients, locale: "zh", refresh: noop, showStaging: true }));
    const groups = [...document.querySelectorAll(".hs-staging")];
    assert.deepEqual(groups.map(g => g.querySelectorAll("tbody tr").length), [1, 2, 1, 1]);
    assert.deepEqual(groups.map(g => g.querySelector("h3,summary")?.textContent), ["资料待补齐的 HubSpot 工单 1", "需要核对的未关联工单 2", "已暂停记录 1", "其他未关联工单 1"]);
    assert.ok(groups.slice(2).every(g => g.matches("details:not([open])")));
    assert.match(groups[1].textContent!, /待核对.*同步异常/);
    assert.match(groups[2].textContent!, /关联记录已移除/);
    assert.ok(button("核对差异", groups[1]));
    assert.equal(button("核对差异", groups[0]), undefined);
  });

  it("sync information supports keyboard activation, Escape and loss of focus", async () => {
    await render(intake({ summary: summary({ mode: "readonly_poll" }), clients, locale: "zh", refresh: noop, showStaging: false }));
    const info = button("ⓘ")!;
    for (const key of ["Enter", " "]) {
      await React.act(async () => { info.focus(); info.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })); });
      assert.equal(info.getAttribute("aria-expanded"), "true");
      assert.match(text(), /当前为只读同步/);
      await React.act(async () => { if (key === "Enter") info.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); else info.blur(); });
      assert.equal(info.getAttribute("aria-expanded"), "false");
      assert.doesNotMatch(text(), /当前为只读同步/);
    }
  });
  it("syncs with loading feedback and automatic refresh; surfaces rate limits", async () => {
    let refreshed = 0, release!: () => void;
    routes["POST /api/integrations/hubspot/sync"] = () => new Promise(resolve => { release = () => resolve({ status: 202, body: { runId: "4f2c9a1e-0000-4000-8000-000000000000" } }); });
    await render(intake({ summary: summary(), clients, locale: "zh", refresh: () => { refreshed += 1; }, showStaging: false }));
    const sync = button("同步 HubSpot 工单")!;
    await React.act(async () => sync.click());
    assert.equal(button(/正在提交同步/)?.getAttribute("aria-busy"), "true");
    await React.act(async () => button(/正在提交同步/)!.click());
    assert.equal(calls.filter(call => call.url.endsWith("/sync")).length, 1, "busy button must not resubmit");
    await React.act(async () => release());
    await flush();
    assert.equal(document.querySelector("[role=status]")?.textContent, "已请求同步 HubSpot 工单，结果将自动刷新。");
    assert.doesNotMatch(text(), /4f2c9a1e|运行编号|增量同步/);
    assert.equal(refreshed, 1);
    assert.deepEqual(calls[0].body, {});
    routes["POST /api/integrations/hubspot/sync"] = () => ({ status: 429, body: { error: "Too many requests." } });
    await click("同步 HubSpot 工单");
    assert.match(document.querySelector("[role=alert]")!.textContent!, /请求过于频繁/);
  });
  it("hides staging for sales and the sync button without permission", async () => {
    await render(intake({ summary: summary({ actions: [], links: [link({ syncState: "staging" })] }), clients, locale: "en", refresh: noop, showStaging: false }));
    assert.equal(button("Sync HubSpot tickets"), undefined);
    assert.doesNotMatch(text(), /missing details/);
  });
});

const diffDto = (extra: Row = {}) => ({
  base: { subject: "Swatch film", planned_video_quantity: "3", aigc_video_duration: "45s", target_completion_date: "2026-12-18", hs_pipeline_stage: "4243065535", aigc_language: "Indonesian" },
  local: { title: "Swatch film", requirements: "Keep order", due_date: "2026-12-18", language_codes: '["id-ID"]', videos_json: "[]", revision: 3, plan_version: 2 },
  remote: { subject: "Swatch film", planned_video_quantity: "4", aigc_video_duration: "60s", target_completion_date: "2026-12-21", hs_pipeline_stage: "4243065535", aigc_language: "Indonesian" },
  baseHash: "a".repeat(64), remoteHash: "b".repeat(64), expectedRevision: 3, expectedPlanVersion: 2, linkRevision: 5, actions: ["keep_local", "accept_remote"], ...extra,
});
describe("touchpoint A · diff and reconcile", () => {
  it("loads three columns, requires a decision and posts a fresh receipt with versions", async () => {
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => ({ status: 200, body: diffDto() });
    routes["POST /api/integrations/hubspot/links/link-1/resolve"] = () => ({ status: 200, body: { syncState: "synced", receiptId: "x", decision: "keep_local", revision: 3, planVersion: 2, linkRevision: 6 } });
    let refreshed = 0;
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ requestId: "req-1", syncState: "pending_review", actions: ["diff", "resolve"] }), locale: "en", refresh: () => { refreshed += 1; }, badges: true }));
    await click("Review diff");
    const table = dialog()!.querySelector("table")!;
    assert.match(table.textContent!, /Base.*AIGC local.*HubSpot remote/);
    assert.equal(table.querySelectorAll("td.changed").length >= 3, true);
    await click("Confirm decision", dialog()!);
    assert.match(dialog()!.textContent!, /Choose a decision/);
    await React.act(async () => (dialog()!.querySelector('input[value="keep_local"]') as HTMLInputElement).click());
    await click("Confirm decision", dialog()!);
    const posted = calls.find(call => call.method === "POST")!;
    assert.match(String(posted.body!.receiptId), /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    assert.deepEqual({ ...posted.body, receiptId: "" }, { decision: "keep_local", receiptId: "", baseHash: "a".repeat(64), remoteHash: "b".repeat(64), expectedRevision: 3, expectedPlanVersion: 2, linkRevision: 5 });
    assert.match(dialog()!.textContent!, /Decision recorded/);
    await click("Done", dialog()!);
    assert.equal(refreshed, 1);
    assertHygiene("diff en");
  });
  it("displays an outbound rework without an external review warning",async()=>{
    await render(React.createElement(P.HubSpotLinkActions,{link:link({stage:"Rework",localRework:true,flags:[],syncState:"synced",reworkStatus:"In Rework"}),locale:"en",refresh:noop,badges:true}));
    assert.match(text(),/Rework/);
    assert.doesNotMatch(text(),/External rework|review required/i);
  });
  it("shows rework read-only context, conflicts and read-only views", async () => {
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => ({ status: 200, body: diffDto({ actions: [] }) });
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ stage: "Rework", syncState: "pending_review", flags: ["external_rework"], reworkReason: "Style Mismatch;Client Requirement Change", reworkNotes: "Warmer grade", actions: ["diff"] }), locale: "zh", refresh: noop }));
    await click("核对差异");
    assert.match(dialog()!.textContent!, /外部返修只进入核对/);
    assert.match(dialog()!.textContent!, /风格不符；客户需求变更/);
    assert.match(dialog()!.textContent!, /Warmer grade/);
    assert.match(dialog()!.textContent!, /当前没有可执行的裁决/);
    assert.equal(button("确认裁决", dialog()!), undefined);
    assertHygiene("rework zh");
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => ({ status: 409, body: { error: "The Ticket changed. Reload and review." } });
    await click("关闭", dialog()!);
    await click("核对差异");
    assert.match(dialog()!.querySelector("[role=alert]")!.textContent!, /工单已变化/);
  });
  it("lists in-flight writes, reconciles read-only and validates certificates", async () => {
    let items = [{ sequence: "7", operation: "patch", dispatchedMs: 1764900000000, resultCode: "UNCERTAIN", remoteObjectId: null }];
    routes["GET /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { items } });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => { items = []; return { status: 200, body: { reconciled: 1 } }; };
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ actions: ["reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对写入结果");
    assert.match(dialog()!.textContent!, /结单写回.*结果未确认/);
    await React.act(async () => (dialog()!.querySelector("summary") as HTMLElement).click());
    await setValue(dialog()!.querySelector("textarea")!, '{"proposal":{"linkId":"other"},"approvals":[{},{}]}');
    await click("提交证明", dialog()!);
    assert.match(dialog()!.textContent!, /证明文件格式不符/);
    assert.equal(calls.some(call => call.url.endsWith("/adjudicate")), false);
    await click("只读对账", dialog()!);
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, {});
    assert.match(dialog()!.textContent!, /没有待核对的在途写入/);
    assertHygiene("reconcile");
  });
  it("N02-B (review 7): a create whose Ticket is another project's own: neither its number nor its content, why it cannot be confirmed here, and who resolves it", async () => {
    const held = /HubSpot 为本次建单返回的工单，已由另一个 AIGC 项目或需求关联/;
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => ({ status: 200, body: diffDto({ base: {}, remote: {}, actions: [], heldElsewhere: "hidden" }) });
    routes["GET /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { heldElsewhere: "hidden",
      items: [{ sequence: "9", operation: "create", dispatchedMs: 1764900000000, resultCode: "REMOTE_OUTCOME_UNKNOWN", remoteObjectId: null, heldElsewhere: "hidden" }] } });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { reconciled: 0 } });
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ syncState: "pending_review", actions: ["diff", "reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对差异");
    assert.match(dialog()!.textContent!, held);
    assert.match(dialog()!.textContent!, /此处不显示工单编号及内容。此处无法确认本次建单结果。请勿重复建单。请联系 HubSpot 管理员处理。/);
    assert.equal(dialog()!.querySelector("table"), null, "no columns of a Ticket that is not this create's");
    assert.equal(button("确认裁决", dialog()!), undefined);
    await click("关闭", dialog()!);
    await click("核对写入结果");
    assert.match(dialog()!.textContent!, held);
    assert.match(dialog()!.textContent!, /外建工单.*已属于另一个项目/);
    assert.equal(dialog()!.querySelector("details"), null, "no certificate of non-application for a create that HubSpot answered");
    await click("只读对账", dialog()!);
    const said = dialog()!.querySelector("[role=alert]")!.textContent!;
    assert.match(said, /HubSpot 返回的工单已属于另一个项目，本次建单无法通过对账确认，也不能提交未生效证明；请联系 HubSpot 管理员处理。/);
    assertHygiene("held elsewhere zh");
    // Where the PM can see the project it belongs to, its content is shown, and it is still not this create's.
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => ({ status: 200, body: diffDto({ actions: [], heldElsewhere: "visible" }) });
    await click("关闭", dialog()!);
    await click("核对差异");
    assert.match(dialog()!.textContent!, held);
    assert.doesNotMatch(dialog()!.textContent!, /此处不显示/);
    assert.ok(dialog()!.querySelector("table"));
  });
});

describe("request intake list and sales entry", () => {
  async function show(extra: Row = {}, props: Row = {}) {
    const { ProjectRequestsPage } = await import("../app/WorkbenchClient.tsx");
    const { customerDetailsFixture } = await import("./customer-details-fixture.mjs");
    const fixture = customerDetailsFixture();
    const platform = {
      ...fixture, account: { access: "project", email: "pm@example.test" }, permissions: { "projects.manage": true },
      projectRequests: [{ id: "r1", title: "Launch", revision: 1, status: "submitted", decision_notes: "Accepted" },
        { id: "r2", title: "Follow-up", revision: 2, status: "needs_supplement", decision_notes: "Please attach the script" }],
      hubspot: summary({ links: [link({requestId:"r1", sourceLanguage:"Arabic", flags:["default_region_assumed"]}), link({id:"l2", requestId:"r2", syncState:"pending_review", actions:["diff"]})] }),
      ...extra,
    } as unknown as import("react").ComponentProps<typeof ProjectRequestsPage>["platform"];
    await render(React.createElement(ProjectRequestsPage, {platform,locale:"zh",act:async()=>true,actResult:async()=>null,refresh:noop,toast:noop,onOpen:noop,...props}));
  }
  it("keeps local status, source and authorized actions in their respective columns", async () => {
    await show();
    assert.match(document.querySelector(".request-table thead")!.textContent!, /立项状态/);
    const tabs = document.querySelector(".request-status-tabs")!;
    assert.deepEqual([...tabs.querySelectorAll("button")].map(node => node.textContent), ["待受理需求1", "待补充资料1", "历史已立项0", "全部2"]);
    assert.equal(tabs.querySelector('[aria-pressed="true"]')?.textContent, "待受理需求1");
    assert.deepEqual([...document.querySelectorAll(".request-summary-grid article span")].map(node => node.textContent), ["待受理需求", "待补充资料", "历史已立项"]);
    assert.match(text(), /客户需求队列/);
    assert.equal(button("直接建项目"), undefined);
    let rows = document.querySelectorAll<HTMLTableRowElement>(".request-table tbody tr");
    assert.equal(rows.length, 1);
    assert.doesNotMatch(rows[0].cells[0].textContent!, /R1/);
    assert.equal(rows[0].cells[4].textContent, "待受理默认地区待核实");
    await click(/待补充资料/, tabs);
    rows = document.querySelectorAll<HTMLTableRowElement>(".request-table tbody tr");
    assert.equal(rows.length, 1);
    assert.match(rows[0].cells[0].textContent!, /R2/);
    assert.match(rows[0].cells[4].textContent!, /待补充资料.*待核对变更.*Please attach the script/);
    assert.equal(button("核对差异", rows[0].cells[4]), undefined);
    assert.ok(button("核对差异", rows[0].cells[5]));
    await click("核对差异", rows[0].cells[5]);
    assert.ok(document.querySelector(".hs-dialog"));
    assert.equal(document.querySelector(".request-detail-modal"), null);
    await click("关闭", document.querySelector(".hs-dialog")!);
    await show({
      projectRequestRevisions: [{ id: "rev1", request_id: "r1", revision_number: 1, title: "Launch", submitted_by: "hubspot:ticket", change_notes: "original_content", created_at: "2026-12-06T00:00:00Z" }],
    });
    await click("HubSpot #970000102", document.querySelectorAll<HTMLTableRowElement>(".request-table tbody tr")[0].cells[0]);
    const detail = document.querySelector(".request-detail-modal")!;
    assert.match(detail.querySelector(".hs-comparison")!.textContent!, /本地立项状态.*HubSpot 工单阶段未开始.*同步情况.*来源语种核对.*工单填写「阿拉伯语」，当前按「阿拉伯语（沙特阿拉伯）」制作，请核对。/);
    assert.doesNotMatch(detail.textContent!, /未指定地区/);
    assert.doesNotMatch(detail.textContent!, /受理备注[：:]|hubspot:ticket|original_content/);
    assert.match(detail.querySelector(".request-revision-rail")!.textContent!, /HubSpot 工单同步.*同步工单原始需求/);
  });
  it("merges Deseret Book intake into the PM queue and opens its publisher tab (D-IA-2)", async () => {
    const opened: string[] = [];
    const { ProjectRequestsPage } = await import("../app/WorkbenchClient.tsx");
    const { customerDetailsFixture } = await import("./customer-details-fixture.mjs");
    const deseret = (id: string, intake: string) => ({ id, name: `Psalms ${id}`, source_system: "deseret_book", deseret_intake: intake, status: "待分配",
      client_id: "c1", client_name: "Deseret Book", project_owner_name: "Aurora pm", due_date: "2099-01-10", updated_at: "2026-12-01", deseret_updated_at: "2026-12-06" });
    const platform = {
      ...customerDetailsFixture(), account: { access: "project", email: "pm@example.test" }, permissions: { "projects.manage": true },
      projectRequests: [{ id: "r1", title: "Launch", revision: 1, status: "submitted" },
        { id: "direct-d1", title: "Psalms d1", status: "accepted", creation_mode: "pm_direct", project_id: "d1", revision: 1 }],
      projects: [deseret("d1", "pending"), deseret("d2", "needsSupplement")],
      videos: [{ id: "v1", project_id: "d1", name: "Psalm 23" }], languages: [{ id: "l1", project_id: "d1", video_id: "v1", language_code: "en-US" }],
      hubspot: summary(),
    } as unknown as import("react").ComponentProps<typeof ProjectRequestsPage>["platform"];
    await render(React.createElement(ProjectRequestsPage, { platform, locale: "zh", act: async () => true, actResult: async () => null, refresh: noop, toast: noop,
      onOpen: () => assert.fail("Deseret rows open the publisher tab"), onOpenPublisher: (id: string) => opened.push(id), embedded: true }));
    const tabs = document.querySelector(".request-status-tabs")!;
    assert.deepEqual([...tabs.querySelectorAll("button")].map(node => node.textContent), ["待受理需求2", "待补充资料1", "历史已立项0", "全部3"]);
    assert.equal(document.querySelector(".page-heading"), null, "the embedded queue has no page heading of its own");
    let rows = [...document.querySelectorAll<HTMLTableRowElement>(".request-table tbody tr")];
    const pending = rows.find(row => row.classList.contains("deseret-intake-row"))!;
    assert.match(pending.cells[0].textContent!, /Psalms d1.*Deseret Book.*负责人：Aurora pm/);
    assert.match(pending.cells[2].textContent!, /1 个视频 · 出版社已拆分.*英语（美国）/);
    assert.equal(pending.cells[4].textContent, "待受理");
    await click("去受理", pending.cells[5]);
    assert.deepEqual(opened, ["d1"]);
    assert.equal(document.querySelector(".request-detail-modal"), null);
    await click(/^历史已立项/, tabs);
    assert.equal(document.querySelectorAll(".request-table tbody tr").length, 0, "a pending Deseret project is not listed as accepted");
    await click(/^待补充资料/, tabs);
    rows = [...document.querySelectorAll<HTMLTableRowElement>(".request-table tbody tr")];
    assert.deepEqual(rows.map(row => [row.cells[4].textContent, row.cells[5].textContent]), [["待出版社补充", "查看"]]);
  });
  it("D-IA-3: hides PM-created pm_direct rows from the queue but opens one by ID from the project page", async () => {
    const { ProjectRequestsPage } = await import("../app/WorkbenchClient.tsx");
    const { customerDetailsFixture } = await import("./customer-details-fixture.mjs");
    const platform = {
      ...customerDetailsFixture(), account: { access: "project", email: "pm@example.test" }, permissions: { "projects.manage": true },
      projectRequests: [{ id: "r1", title: "Launch", revision: 1, status: "submitted" },
        { id: "direct-p1", title: "Direct film", revision: 1, status: "accepted", creation_mode: "pm_direct", project_id: "p1", direct_editable: 1 }],
      hubspot: summary(),
    } as unknown as import("react").ComponentProps<typeof ProjectRequestsPage>["platform"];
    const props = { platform, locale: "zh" as const, act: async () => true, actResult: async () => null, refresh: noop, toast: noop, onOpen: noop, embedded: true };
    await render(React.createElement(ProjectRequestsPage, props));
    const tabs = document.querySelector(".request-status-tabs")!;
    assert.deepEqual([...tabs.querySelectorAll("button")].map(node => node.textContent), ["待受理需求1", "待补充资料0", "历史已立项0", "全部1"]);
    assert.doesNotMatch(document.querySelector(".request-table")!.textContent!, /Direct film/);
    assert.equal(document.querySelector(".request-detail-modal"), null);
    await render(React.createElement(ProjectRequestsPage, { ...props, initialRequestId: "direct-p1" }));
    assert.match(document.querySelector(".request-detail-modal")!.textContent!, /Direct film/);
  });
  it("shows the source language in the acceptance dialog and drops its list hint after acceptance", async () => {
    const row = {id:"r1",title:"Local film",creation_mode:"hubspot_intake",revision:1,status:"accepted",decision_notes:"Accepted",project_id:"p"};
    const ticket = link({requestId:"r1",sourceLanguage:"Arabic",flags:["default_region_assumed"]});
    const state = P.hubspotAcceptance(summary({links:[ticket]}), {id:"r1",creation_mode:"hubspot_intake"}, [["ar-SA"]], [], "zh")!;
    assert.deepEqual([state.code, state.blocked, state.mode], ["ar-SA", [], "auto"]);
    await render(React.createElement(P.HubSpotAcceptanceScope,{state,value:{scope:"",taskId:""},onChange:noop,locale:"zh"}));
    assert.match(text(), /工单填写「阿拉伯语」，当前按「阿拉伯语（沙特阿拉伯）」制作，请核对。/);
    assert.doesNotMatch(text(), /制作代码|默认地区待核实|未指定地区/);
    // Legacy region-less "ar" plans and tasks still bind to an Arabic ticket, exactly as acceptedHubSpotScope does.
    const legacyPlan = P.hubspotAcceptance(summary({links:[ticket]}), {id:"r1",creation_mode:"hubspot_intake"}, [["ar"]], [], "zh")!;
    assert.deepEqual([legacyPlan.blocked, legacyPlan.mode], [[], "auto"]);
    const legacyTask = P.hubspotAcceptance(summary({links:[ticket]}), {id:"r1",creation_mode:"hubspot_intake",project_id:"p"}, [["ar"]],
      [{id:"t-ar",project_id:"p",language_code:"ar",video_name:"Film",language:"Arabic (Unspecified region)"}], "zh")!;
    assert.deepEqual([legacyTask.blocked, legacyTask.mode, legacyTask.options.map(option => option.id), legacyTask.allowProject], [[], "choose", ["t-ar"], true]);
    const otherLanguage = P.hubspotAcceptance(summary({links:[ticket]}), {id:"r1",creation_mode:"hubspot_intake"}, [["en-US"]], [], "zh")!;
    assert.match(otherLanguage.blocked.join(), /规划中没有工单语种 ar-SA 的任务/);
    await show({
      projectRequests: [row],
      hubspot: summary({ links: [{ ...ticket, projectId: "p" }] }),
      videos: [{ id: "v1", project_id: "p", name: "Live film", duration_seconds: 45, aspect_ratio: "16:9", priority: "high", due_date: "2027-01-05", specification: "Keep the swatch order." }],
      languages: [{ video_id: "v1", language_code: "en-US" }, { video_id: "v1", language_code: "id-ID" }],
    });
    await click(/历史已立项/);
    const accepted = document.querySelector<HTMLTableRowElement>(".request-table tbody tr")!;
    assert.equal(accepted.cells[4].textContent,"已受理");
    await click("HubSpot #970000102",accepted.cells[0]);
    assert.match(document.querySelector(".hs-comparison")!.textContent!, /当前按「阿拉伯语（沙特阿拉伯）」制作/);
    assert.doesNotMatch(document.querySelector(".request-detail-modal")!.textContent!, /受理备注/);
    const videoSummary = document.querySelector(".request-video-summary")!;
    assert.equal(videoSummary.querySelector(".request-video-count")?.textContent?.trim(), "1 个视频");
    assert.ok(videoSummary.querySelector(".request-video-summary-note"));
    assert.equal(videoSummary.querySelector(".request-empty-copy"), null);
    const card = videoSummary.querySelector(".request-video-card")!;
    assert.equal(card.querySelector(".request-video-card-head strong")?.textContent, "Live film");
    assert.match(card.querySelector(".request-video-meta")?.textContent ?? "", /16:9.*45 秒.*优先级.*截止日期/);
    assert.equal(card.querySelector(".request-video-brief")?.textContent, "Keep the swatch order.");
    assert.deepEqual([...card.querySelectorAll(".request-lang-chip")].map(node => node.textContent), ["英语（美国）", "印度尼西亚语"]);
  });
  it("shows Zhipu only when configured or a saved analysis exists", async () => {
    const row = { id: "r1", title: "Local film", revision: 1, status: "accepted", creation_mode: "pm_direct" };
    // D-IA-3: a PM-created (pm_direct) brief is not listed; the project page opens it by request ID.
    const open = async (extra: Row) => {
      await show({ projectRequests: [row], ...extra }, { initialRequestId: "r1" });
      assert.ok(document.querySelector(".request-detail-modal"));
    };
    await open({});
    assert.equal(document.querySelector(".request-ai-review"), null);
    assert.doesNotMatch(text(), /用智谱提炼需求|智谱密钥尚未配置/);
    assert.equal(document.querySelector(".request-video-summary .request-empty-copy")?.textContent?.trim(), "视频任务由项目负责人根据项目概要与原始文档人工规划。");

    await open({ ai: { configured: true, model: "GLM-4.7-FLASH" } });
    assert.ok(document.querySelector(".request-ai-review"));
    assert.ok(button("用智谱提炼需求"));

    await open({ projectRequestAnalyses: [{ request_id: "r1", request_revision: 1, status: "failed" }] });
    assert.ok(document.querySelector(".request-ai-review"));
    assert.equal(button("重新解析"), undefined);
  });
  it("drops assumed regions after acceptance or linking, and prioritizes blockers", () => {
    for (const lang of ["Arabic","ar","English","Portuguese","Spanish"]) {
      const l = link({ sourceLanguage: lang, flags:["default_region_assumed"] });
      assert.equal(P.hubspotIntakeHint(l,{status:"submitted"},"en"), "Confirm default locale");
      assert.equal(P.hubspotIntakeHint(l,{status:"submitted"},"zh"), "默认地区待核实");
      assert.equal(P.hubspotIntakeHint(l,{status:"accepted"},"en"), "");
      assert.equal(P.hubspotIntakeHint(l,{status:"submitted",project_id:"p"},"en"), "");
      assert.equal(P.hubspotIntakeHint({...l, stage:"Rework"},{status:"submitted"},"zh"), "外部返修 · 暂停自动结单");
    }
  });
  it("filters intake tabs and opens a sales brief only for enabled owned customers", async () => {
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    const account = {access:"client",email:"sales@example.test"};
    const owned = {id:"own",name:"Owned studio",owner_email:account.email};
    const others = [{...owned,id:"disabled",status:"Disabled"},{...owned,id:"other",owner_email:"other@example.test"}];
    const sales = {account,permissions:{"requests.create":true},hubspot:summary()};
    await show({...sales,clients:[...others,owned]});
    assert.deepEqual([...document.querySelectorAll(".request-summary-grid article span")].map(node => node.textContent), ["待负责人受理", "待补充资料", "已立项需求"]);
    assert.equal(document.querySelector('.request-status-tabs [aria-pressed="true"]')?.textContent, "全部2");
    await click(/待受理需求/);
    assert.match(document.querySelector(".request-table tbody")!.textContent!, /Launch/);
    assert.doesNotMatch(document.querySelector(".request-table tbody")!.textContent!, /Follow-up/);
    await click(/待补充资料/);
    assert.match(document.querySelector(".request-table tbody")!.textContent!, /Follow-up/);
    await click("新建需求");
    assert.match(document.querySelector(".sales-project-modal")!.textContent!, /Owned studio/);
    await show({...sales, clients:[...others,owned,{...owned,id:"second",name:"Second studio"}]});
    await click("新建需求");
    assert.equal(document.querySelector(".sales-project-modal"), null);
    const select = document.querySelector<HTMLSelectElement>("dialog[open] select")!;
    assert.deepEqual([...select.options].map(o=>o.value), ["","own","second"]);
    await setValue(select,"second");
    assert.match(document.querySelector(".sales-project-modal")!.textContent!, /Second studio/);
    for (const blocked of [{permissions:{"requests.create":false},clients:[owned]},{clients:others},{hubspot:undefined,clients:[owned]},{hubspot:summary({mode:"off"}),clients:[owned]},{hubspot:summary({requestsAccess:false}),clients:[owned]}]) {
      await show({...sales,...blocked});
      assert.equal(button("新建需求"), undefined);
      assert.equal(document.querySelector(".sales-project-modal"), null);
    }
  });
});

describe("touchpoint A · acceptance scope", () => {
  const request = { id: "req-1", creation_mode: "hubspot_intake", project_id: null };
  const s1 = (extra = {}) => summary({ links: [link({ requestId: "req-1", ...extra })] });
  it("binds automatically, to the whole project, or blocks ambiguous and unmapped plans", () => {
    assert.deepEqual(P.hubspotAcceptancePayload(P.hubspotAcceptance(s1(), request, [["id-ID"]], [], "zh"), { scope: "", taskId: "" }), {});
    const all = P.hubspotAcceptance(s1(), request, [["id-ID"], ["id-ID"], ["id-ID"]], [], "zh")!;
    assert.equal(P.hubspotAcceptancePayload(all, { scope: "", taskId: "" }), null, "whole-project scope needs an explicit choice");
    assert.deepEqual(P.hubspotAcceptancePayload(all, { scope: "project", taskId: "" }), { hubspotScope: "project" });
    assert.equal(P.hubspotAcceptancePayload(P.hubspotAcceptance(s1(), request, [["id-ID", "en-US"], ["id-ID"]], [], "zh"), { scope: "", taskId: "" }), null);
    const unmapped = P.hubspotAcceptance(s1({ sourceLanguage: "Filipino / Tagalog" }), request, [["id-ID"]], [], "en")!;
    assert.match(unmapped.blocked.join(), /no production mapping/);
    const hold = P.hubspotAcceptance(s1({ stage: "On Hold" }), request, [["id-ID"]], [], "en")!;
    assert.match(hold.blocked.join(), /On hold in HubSpot/);
    assert.equal(P.hubspotAcceptance(summary(), { id: "legacy", creation_mode: "legacy" }, [["id-ID"]], [], "zh"), null);
  });
  it("offers language tasks of a linked project and passes the chosen one", async () => {
    const tasks = [{ id: "t1", project_id: "p1", language_code: "id-ID", video_name: "Ep. 1", language: "Indonesian", status: "制作中" }, { id: "t2", project_id: "p1", language_code: "id-ID", video_name: "Ep. 2", language: "Indonesian", status: "待分配" }];
    const state = P.hubspotAcceptance(s1({ plannedQuantity: 2 }), { ...request, project_id: "p1" }, [["id-ID"], ["id-ID"]], tasks, "zh")!;
    assert.equal(state.mode, "choose");
    assert.equal(P.hubspotAcceptancePayload(state, { scope: "", taskId: "" }), null);
    assert.deepEqual(P.hubspotAcceptancePayload(state, { scope: "task", taskId: "t2" }), { hubspotLanguageProjectId: "t2" });
    assert.deepEqual(P.hubspotAcceptancePayload(state, { scope: "project", taskId: "" }), { hubspotScope: "project" });
    let chosen: unknown = null;
    await render(React.createElement(P.HubSpotAcceptanceScope, { state, value: { scope: "", taskId: "" }, onChange: (value: unknown) => { chosen = value; }, locale: "zh" }));
    assert.match(text(), /HubSpot 工单（只读）.*#970000102/);
    await React.act(async () => (document.querySelectorAll('input[type=radio]')[1] as HTMLInputElement).click());
    assert.deepEqual(chosen, { scope: "task", taskId: "t2" });
    assertHygiene("acceptance");
  });
});

describe("touchpoint B · sales create notice and submitted revision", () => {
  it("states truthfully whether a HubSpot ticket will be created", async () => {
    await render(React.createElement(P.HubSpotBriefNotice, { summary: summary({ createEnabled: true }), locale: "zh" }));
    assert.match(text(), /提交后将同步新建 HubSpot 工单/);
    await render(React.createElement(P.HubSpotBriefNotice, { summary: summary({ createEnabled: false }), locale: "en" }));
    assert.match(text(), /internal request only; no HubSpot ticket is created/);
    await render(React.createElement(P.HubSpotBriefNotice, { summary: summary({ mode: "off" }), locale: "en" }));
    assert.equal(text(), "");
  });
  it("revises only eligible submitted requests and sends exact versions with locked fields", async () => {
    const request = { id: "req-1", status: "submitted", project_id: null, creation_mode: "hubspot_intake", title: "Swatch film", requirements: "Keep order", due_date: "2099-12-18", revision: 3, plan_version: 2, recycle_revision: 1 };
    const l = link({ requestId: "req-1" });
    assert.equal(P.canReviseSubmitted(request, l), true);
    assert.equal(P.canReviseSubmitted({ ...request, project_id: "p1" }, l), false);
    assert.equal(P.canReviseSubmitted(request, link({ syncState: "pending_review" })), false);
    assert.equal(P.canReviseSubmitted({ ...request, creation_mode: "pm_direct" }, l), false);
    const sent: { action: string; payload: Record<string, string> }[] = [];
    let closed = false;
    await render(React.createElement(P.HubSpotReviseDialog, { request, link: l, locale: "zh", act: async (action: string, payload: Record<string, string>) => { sent.push({ action, payload }); return true; }, onClose: () => { closed = true; } }));
    assert.match(dialog()!.textContent!, /印度尼西亚语.*id-ID/);
    assert.match(dialog()!.textContent!, /视频制作/);
    await setValue(dialog()!.querySelector('input[placeholder="YYYY-MM-DD"]')!, "");
    await click("提交修订", dialog()!);
    assert.match(dialog()!.querySelector("[role=alert]")!.textContent!, /有效日期/);
    await setValue(dialog()!.querySelector('input[placeholder="YYYY-MM-DD"]')!, "2099-12-20");
    await click("提交修订", dialog()!);
    assert.deepEqual(sent, [{ action: "sales.project_request.revise_submitted", payload: { requestId: "req-1", expectedRevision: "3", expectedPlanVersion: "2", expectedRecycleRevision: "1", name: "Swatch film", requirements: "Keep order", dueDate: "2099-12-20", changeNotes: "" } }]);
    assert.equal(closed, true);
  });
});

describe("touchpoint C · final delivery closes in HubSpot", () => {
  const language = { id: "t3", project_id: "p1", status: "待交付", video_name: "Ep. 3", language: "Indonesian" };
  const others = [language, { id: "t1", project_id: "p1", status: "已交付" }, { id: "t2", project_id: "p1", status: "客户审核中", video_name: "Ep. 2", language: "Indonesian" }, { id: "t4", project_id: "p1", status: "已终止" }];
  const s2 = (extra: Row = {}, summaryExtra: Row = {}) => summary({ links: [link({ projectId: "p1", languageProjectId: null, ...extra })], ...summaryExtra });
  it("classifies ready, gap, blocked, done and writeback-off", () => {
    assert.equal(P.hubspotDeliveryContext(s2(), language, [language, { id: "t1", project_id: "p1", status: "已交付" }], "zh")!.kind, "ready");
    const gap = P.hubspotDeliveryContext(s2(), language, others, "zh")!;
    assert.equal(gap.kind, "gap");
    assert.equal(gap.remaining.length, 1);
    assert.equal(gap.total, 3);
    assert.equal(P.hubspotDeliveryContext(s2({ stage: "On Hold" }), language, [language], "zh")!.kind, "blocked");
    assert.equal(P.hubspotDeliveryContext(s2({ syncState: "paused_scope_mismatch" }), language, [language], "zh")!.kind, "blocked");
    assert.equal(P.hubspotDeliveryContext(s2({ stage: "Completed" }), language, [language], "zh")!.kind, "done");
    assert.equal(P.hubspotDeliveryContext(s2({}, { completedWriteback: false }), language, [language], "zh")!.kind, "writebackOff");
    assert.equal(P.hubspotDeliveryContext(s2({ languageProjectId: "other" }), { ...language, project_id: "p2" }, [], "zh"), null);
    assert.equal(P.hubspotDeliveryContext(undefined, language, [language], "zh"), null);
  });
  it("validates acceptance and only sends fields when the close is allowed", () => {
    const ready = P.hubspotDeliveryContext(s2(), language, [language], "en");
    assert.deepEqual(P.hubspotDeliveryPayload(ready, { status: "Accepted", date: "" }, "2026-12-05", "en"), { ok: true, payload: { acceptance_status: "Accepted" } });
    assert.deepEqual(P.hubspotDeliveryPayload(ready, { status: "Accepted", date: "2026-12-05" }, "2026-12-05", "en"), { ok: true, payload: { acceptance_status: "Accepted", acceptance_date: "2026-12-05" } });
    const early = P.hubspotDeliveryPayload(ready, { status: "Accepted", date: "2026-12-04" }, "2026-12-05", "en");
    assert.equal(early.ok, false);
    assert.match((early as { error: string }).error, /cannot be earlier than the delivery business date \(2026-12-05\)/);
    assert.equal(P.hubspotDeliveryPayload(ready, { status: "Accepted", date: "2026-02-30" }, "2026-12-05", "en").ok, false);
    assert.equal(P.hubspotDeliveryContext(s2({stage:"Rework",localRework:true}),language,[language],"en")?.kind,"ready");
    const blocked = P.hubspotDeliveryContext(s2({ stage: "Rework" }), language, [language], "en");
    assert.deepEqual(P.hubspotDeliveryPayload(blocked, { status: "Accepted", date: "1999-01-01" }, "2026-12-05", "en"), { ok: true, payload: {} });
  });
  it("requires an explicit status and limits a customer approval to Accepted", () => {
    const ready = P.hubspotDeliveryContext(s2(), language, [language], "en");
    const unchosen = P.hubspotDeliveryPayload(ready, { status: "", date: "" }, "2026-12-05", "en");
    assert.deepEqual(unchosen, { ok: false, field: "status", error: "Choose an acceptance status." });
    assert.deepEqual(P.hubspotDeliveryPayload(ready, { status: "Partially Accepted", date: "" }, "2026-12-05", "en"), { ok: true, payload: { acceptance_status: "Partially Accepted" } });
    const approval = P.hubspotDeliveryPayload(ready, { status: "Partially Accepted", date: "" }, "2026-12-05", "en", { allowPartial: false });
    assert.equal(approval.ok, false);
    assert.match((approval as { error: string }).error, /only close the ticket as Accepted/);
    assert.deepEqual(P.hubspotDeliveryPayload(ready, { status: "Accepted", date: "" }, "2026-12-05", "en", { allowPartial: false }), { ok: true, payload: { acceptance_status: "Accepted" } });
    // Without a ready close (gap/blocked/off/done) an unchosen status never blocks the local action.
    assert.deepEqual(P.hubspotDeliveryPayload(P.hubspotDeliveryContext(s2({ stage: "Completed" }), language, [language], "en"), { status: "", date: "" }, "2026-12-05", "en"), { ok: true, payload: {} });
  });
  for (const locale of ["zh", "en"] as const) it(`defaults to an unchosen status; the approval card offers only Accepted (${locale})`, async () => {
    const preview = { ...language, status: "待客户预览" };
    let api!: ReturnType<typeof P.useHubSpotDelivery>;
    function Harness({ allowPartial }: { allowPartial: boolean }) { api = P.useHubSpotDelivery(s2(), preview, [preview], locale, { allowPartial }); return api.render(false); }
    await render(React.createElement(Harness, { allowPartial: false }));
    const select = document.querySelector("select") as HTMLSelectElement;
    assert.equal(select.value, "");
    assert.deepEqual([...select.options].map(option => option.value), ["", "Accepted"]);
    assert.match(text(), locale === "zh" ? /确认客户通过时同步结单至 HubSpot（Completed）/ : /Close the ticket in HubSpot \(Completed\) on customer approval/);
    assert.match(text(), locale === "zh" ? /必须选择验收状态后才能确认/ : /Choose the acceptance status before confirming/);
    assert.doesNotMatch(text(), locale === "zh" ? /部分验收/ : /Partial/);
    let payload: Record<string, string> | null = {};
    await React.act(async () => { payload = api.payload(); });
    assert.equal(payload, null);
    assert.equal(select.getAttribute("aria-invalid"), "true");
    await setValue(select, "Accepted");
    await React.act(async () => { payload = api.payload(); });
    assert.deepEqual(payload, { acceptance_status: "Accepted" });
    await render(React.createElement(Harness, { allowPartial: true }));
    assert.deepEqual([...(document.querySelector("select") as HTMLSelectElement).options].map(option => option.value), ["", "Accepted", "Partially Accepted"]);
    assert.equal((document.querySelector("select") as HTMLSelectElement).value, "");
    assertHygiene(`delivery approval ${locale}`);
  });
  it("the confirmation prompt claims a Completed write only for an Accepted ready close", () => {
    const ready = P.hubspotDeliveryContext(s2(), language, [language], "zh");
    assert.equal(P.hubspotDeliveryConfirmNote(ready, { acceptance_status: "Accepted" }, "zh"), "将同时向 HubSpot 写回 Completed（已完成）。");
    assert.equal(P.hubspotDeliveryConfirmNote(ready, { acceptance_status: "Accepted" }, "en"), "This also writes Completed to HubSpot.");
    const partial = P.hubspotDeliveryConfirmNote(ready, { acceptance_status: "Partially Accepted" }, "zh");
    assert.match(partial, /部分验收不会向 HubSpot 写回 Completed/);assert.match(partial, /项目经理核对/);
    assert.match(P.hubspotDeliveryConfirmNote(ready, { acceptance_status: "Partially Accepted" }, "en"), /does not write Completed/);
    for (const context of [P.hubspotDeliveryContext(s2({ stage: "On Hold" }), language, [language], "zh"), P.hubspotDeliveryContext(s2(), language, others, "zh"), null])
      assert.equal(P.hubspotDeliveryConfirmNote(context, { acceptance_status: "Accepted" }, "zh"), "");
    assert.equal(P.hubspotDeliveryConfirmNote(ready, {}, "zh"), "");
  });
  it("TaskConclusion closes HubSpot on both final paths and never sends close fields with a revision", async () => {
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    assert.match(source, /useHubSpotDelivery\(hubspot, language, languages, locale, \{ allowPartial: delivery \}\)/);
    assert.match(source, /const closePayload = decision === "revision" \? \{\} : hubspotClose\.payload\(\);/);
    assert.match(source, /\.\.\.\(decision === "confirmed" \? closePayload : \{\}\)/);
    // UAT S4: the HubSpot write note is shown in the in-form confirmation, not in a native browser box.
    assert.match(source, /setConfirming\(\{ decision, note: hubspotDeliveryConfirmNote\(hubspotClose\.context, closePayload, locale\) \}\);/);
    const conclusion = source.slice(source.indexOf("function TaskConclusion"), source.indexOf("type ReviewAction ="));
    assert.doesNotMatch(conclusion, /window\.confirm/);
    assert.doesNotMatch(source, /\{delivery && hubspotClose\.render\(busy\)\}/);
  });
  for (const locale of ["zh", "en"] as const) it(`renders the blocked state with read-only reasons and disabled fields (${locale})`, async () => {
    const context = P.hubspotDeliveryContext(s2({ stage: "On Hold", holdReason: "Awaiting legal sign-off", flags: ["external_hold"] }), language, [language], locale);
    await render(React.createElement(P.HubSpotDeliveryClose, { context, value: { status: "Accepted", date: "" }, onChange: noop, locale, today: "2026-12-05" }));
    assert.match(text(), locale === "zh" ? /远端阻断自动结单，本地仍可确认交付/ : /HubSpot blocks auto-close; you can still confirm the local delivery/);
    assert.match(text(), /Awaiting legal sign-off/);
    assert.equal((document.querySelector("fieldset") as HTMLFieldSetElement).disabled, true);
    assert.match(text(), /2026-12-05/);
    assertHygiene(`delivery blocked ${locale}`);
    const ready = P.hubspotDeliveryContext(s2(), language, [language], locale);
    await render(React.createElement(P.HubSpotDeliveryClose, { context: ready, value: { status: "Accepted", date: "" }, onChange: noop, locale, today: "2026-12-05" }));
    assert.equal((document.querySelector("fieldset") as HTMLFieldSetElement).disabled, false);
    assert.match(text(), locale === "zh" ? /未开始.*Not Started.*已完成.*Completed/ : /Not Started.*Completed/);
  });
});

describe("touchpoint D · historical binding", () => {
  const project = { id: "p1", name: "Folio Archive", client_name: "Folio Atelier", status: "制作中", project_owner_email: "pm@example.test" };
  const tasks = [{ id: "lp-1", project_id: "p1", video_name: "Winter catalogue", language: "English", language_code: "en-US", status: "制作中" }, { id: "lp-2", project_id: "p1", video_name: "Winter catalogue", language: "Japanese", status: "已终止" }];
  const lookupBody = { confirmationTicket: "ticket-token", expiresAt: Date.now() + 300000, ticket: { id: "970009901", stage: "Completed", subject: "Bookbinding", language: "English", modifiedAt: 1760400000000 } };
  it("offers the first language and project links only in an eligible scope", async () => {
    const props = { project, languages: tasks, locale: "zh" as const, refresh: noop, accountEmail: project.project_owner_email };
    const standalone = summary({ actions: ["bind"], intakeUnit: "project" });
    const scoped = summary({ ...standalone, requiresProjectLink: true });
    for (const view of [summary({ actions: ["bind"] }), standalone, scoped]) {
      const cell = P.hubspotTaskTickets({ ...props, summary: view });
      const eligible = !view.requiresProjectLink;
      assert.equal(Boolean(cell), eligible);
      await render(React.createElement(React.Fragment, null,
        React.createElement(P.HubSpotProjectLinks, { ...props, summary: view }), tasks.map(task => cell?.(task))));
      assert.equal(Boolean(button("关联整项目工单")), eligible);
      assert.equal(document.querySelectorAll(".hs-task-bind").length, eligible ? 1 : 0);
      if (eligible) {
        await click("关联工单");
        assert.match(dialog()!.textContent!, /Winter catalogue · English/);
        assert.ok(button("查询核对", dialog()!));
        await click("取消", dialog()!);
      }
    }
  });
  it("requires a current project link in scoped mode and pauses shared ticket actions during creation", async () => {
    const props = { project, languages: tasks, locale: "zh" as const, refresh: noop, accountEmail: project.project_owner_email };
    const shared = { id: "pl", bindingModel: "shared", projectId: null, boundProjects: [{ projectId: "p1" }],
      syncState: "synced", flags: [], ticketIds: [], pendingTicketIds: [] } as unknown as import("../lib/hubspot-contract").HubSpotProjectLinkSummary;
    for (const state of ["synced", "pending_review", "unsettled"] as const) {
      const view = summary({ actions: ["bind"], requiresProjectLink: true,
        sharedTicketsUnsettled: state === "unsettled" ? true : undefined,
        projectLinks: [{ ...shared, syncState: state === "pending_review" ? state : "synced" }] });
      const cell = P.hubspotTaskTickets({ ...props, summary: view })!;
      await render(React.createElement(React.Fragment, null,
        React.createElement(P.HubSpotProjectLinks, { ...props, summary: view }), cell(tasks[0])));
      assert.equal(Boolean(button("关联整项目工单")), state === "synced");
      assert.equal(Boolean(button("关联工单")), state === "synced");
      if (state === "unsettled") assert.match(text(), /工单正在创建，暂无法关联。/);
    }
  });
  it("shows a sanitized subject and no empty ticket link during creation", async () => {
    for (const locale of ["zh", "en"] as const) {
      const subject = "Swatch film · video_generation";
      const view = summary({ portalId: "123", links: [link({ projectId: "p1", languageProjectId: "lp-1",
        subject, ticketId: null, stage: null, syncState: "error" })] });
      const props = { project, languages: tasks, locale, refresh: noop, accountEmail: project.project_owner_email, summary: view };
      const cell = P.hubspotTaskTickets(props)!;
      await render(React.createElement(React.Fragment, null, React.createElement(P.HubSpotProjectLinks, props), cell(tasks[0])));
      for (const selector of [".hs-task-ticket", ".hs-link-list"]) {
        const area = document.querySelector(selector)!;
        assert.ok(area.textContent!.includes(P.hubspotSanitizeText(subject, locale)));
        assert.ok(area.textContent!.includes(locale === "zh" ? "工单创建中" : "Ticket being created"));
        assert.doesNotMatch(area.textContent!, /video_generation|#/);
        assert.equal(area.querySelector("a"), null);
      }
    }
  });
  it("hides the entry without bind permission and lists existing links", async () => {
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync"] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" }));
    assert.equal(text(), "");
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync"], links: [link({ projectId: "p1", languageProjectId: "lp-1", syncState: "history_only", stage: "Completed" })] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" }));
    // 2026-12-18 (layout B): a project whose tickets are in order shows one summary line; each language version shows its own
    // Ticket in the language table.
    assert.match(text(), /HubSpot.*1 张工单/);
    assert.doesNotMatch(text(), /HubSpot #970000102|需要处理/);
    assert.equal(attention(), null, "nothing needs a person");
    const cell = P.hubspotTaskTickets({ summary: summary({ actions: ["sync"], links: [link({ projectId: "p1", languageProjectId: "lp-1", syncState: "history_only", stage: "Completed" })] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" });
    assert.ok(cell);
    await render(React.createElement(React.Fragment, null, tasks.map(task => cell(task))));
    assert.match(text(), /#970000102/);
    assert.equal(button("关联工单"), undefined, "no link entry without the permission");
  });
  it("opens by itself when something needs a person, and drops the intake language notes of an accepted project", async () => {
    type PL = import("../lib/hubspot-contract.ts").HubSpotProjectLinkSummary;
    const source = (patch: Partial<PL> = {}) => ({ id: "pl1", externalProjectId: "9007", requestId: "r1", projectId: "p1", clientId: "c1", name: "Winter", stage: "Execution", syncState: "synced",
      flags: ["default_region_assumed", "missing_language"], externalDueDate: null, languages: null, ticketCount: 1, revision: 2, ticketIds: ["970000102"], pendingTicketIds: [], outbound: null, ...patch }) as PL;
    const element = (projectLinks: PL[], links = [link({ projectId: "p1", languageProjectId: "lp-1" })]) => React.createElement(P.HubSpotProjectLinks, {
      summary: { ...summary({ actions: ["sync", "bind"], links }), projectLinks }, project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" });
    const show = (projectLinks: PL[], links?: ReturnType<typeof link>[]) => render(element(projectLinks, links));
    // Both the Project and its Ticket still carry the language notes of intake.
    const noted = [link({ projectId: "p1", languageProjectId: "lp-1", flags: ["default_region_assumed", "missing_language"] })];
    await show([source()], noted);
    assert.match(text(), /HubSpot 项目.*#9007.*执行中/);
    assert.equal(attention(), null, "the intake language notes of an accepted project need nobody");
    assert.equal(document.querySelectorAll(".hs-summary .hs-pill.warn, .hs-attention .hs-pill.warn").length, 0, "no intake language notes on an accepted project, on the Project or on its Tickets");
    assert.doesNotMatch(text(), /默认地区|缺少语种|语种待/);
    assert.equal(document.querySelector(".hs-project-source p"), null, "no empty chip line");
    // The same notes are shown where they still matter: the flag labels exist.
    assert.notEqual(P.hubspotFlagLabel("default_region_assumed", "zh"), "default_region_assumed");
    // Existing tickets not yet released, a review, or a paused ticket open the section without a click.
    for (const [label, projectLinks, links] of [
      ["pending existing tickets", [source({ pendingTicketIds: ["970000999"], ticketCount: 2, flags: ["existing_tickets_pending"] })], undefined],
      ["project under review", [source({ syncState: "pending_review", flags: ["remote_changed_after_acceptance"] })], undefined],
      ["write to verify", [source({ outbound: { op: "project_complete", state: "uncertain", resultCode: "REMOTE_OUTCOME_UNKNOWN" } })], undefined],
      ["paused ticket", [source()], [link({ projectId: "p1", languageProjectId: "lp-1", syncState: "paused_scope_mismatch" })]],
    ] as const) {
      await show([...projectLinks], links ? [...links] : undefined);
      assert.equal(attentionOpen(), "true", label);
      assert.match(text(), /需要处理/, label);
    }
    await show([source({ pendingTicketIds: ["970000999"], ticketCount: 2 })]);
    assert.match(text(), /尚未关联：#970000999/);
    await toggleAttention();
    assert.doesNotMatch(text(), /尚未关联：#970000999/, "a person may still collapse it");
    // The same problem, refreshed: it stays closed. A new problem opens it again.
    await React.act(async () => root.render(element([source({ pendingTicketIds: ["970000999"], ticketCount: 2, revision: 3 })])));
    await flush();
    assert.equal(attentionOpen(), "false", "the same situation stays as the person left it");
    await React.act(async () => root.render(element([source({ pendingTicketIds: ["970000999", "970001000"], ticketCount: 3, revision: 4 })])));
    await flush();
    assert.equal(attentionOpen(), "true", "a new unlinked ticket opens it again");
    assert.match(text(), /尚未关联：#970000999、#970001000/);
    // The problem goes away and later comes back exactly as it was: the earlier collapse is not remembered.
    await toggleAttention();
    await React.act(async () => root.render(element([source({ revision: 5 })])));
    await flush();
    assert.equal(attention(), null, "nothing to look at: no toggle");
    await React.act(async () => root.render(element([source({ pendingTicketIds: ["970000999", "970001000"], ticketCount: 3, revision: 6 })])));
    await flush();
    assert.equal(attentionOpen(), "true", "the same problem coming back opens it again");
    // A review whose changed fields grow (name, then also the due date) counts as new as well.
    await show([source({ syncState: "pending_review", flags: ["remote_changed_after_acceptance"], reviewChanges: [{ field: "hs_name", before: "A", after: "B" }] })]);
    await toggleAttention();
    await React.act(async () => root.render(element([source({ syncState: "pending_review", flags: ["remote_changed_after_acceptance"], revision: 7,
      reviewChanges: [{ field: "hs_name", before: "A", after: "B" }, { field: "hs_target_due_date", before: "2026-12-20", after: "2026-12-28" }] })])));
    await flush();
    assert.equal(attentionOpen(), "true", "a further changed field opens it again");
    // Without the link permission the whole section goes away with its last ticket; the same problem coming back opens it.
    const reader = (links: ReturnType<typeof link>[]) => React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync"], links }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" });
    const paused = [link({ projectId: "p1", languageProjectId: "lp-1", syncState: "paused_scope_mismatch" })];
    await render(reader(paused));
    await toggleAttention();
    await React.act(async () => root.render(reader([])));
    await flush();
    assert.equal(document.querySelector(".hs-summary"), null);
    await React.act(async () => root.render(reader(paused)));
    await flush();
    assert.equal(attentionOpen(), "true", "reopened after the section had gone");
    // A further reason on the same Project counts as new as well: a content change, collapsed, then the company changes too.
    await show([source({ syncState: "pending_review", flags: ["remote_changed_after_acceptance"] })]);
    await toggleAttention();
    await React.act(async () => root.render(element([source({ syncState: "pending_review", flags: ["remote_changed_after_acceptance", "ownership_changed"], revision: 5 })])));
    await flush();
    assert.equal(attentionOpen(), "true", "a new review reason on the same Project opens it again");
    // And a Ticket whose task was delivered while the section was closed.
    const open = [link({ projectId: "p1", languageProjectId: "lp-1", syncState: "pending_review", actions: ["diff"] })];
    await show([source()], open);
    await toggleAttention();
    await React.act(async () => root.render(React.createElement(P.HubSpotProjectLinks, { summary: { ...summary({ actions: ["sync", "bind"], links: open }), projectLinks: [source()] }, project,
      languages: tasks.map(task => task.id === "lp-1" ? { ...task, status: "已交付" } : task), locale: "zh", refresh: noop, accountEmail: "pm@example.test" })));
    await flush();
    assert.equal(attentionOpen(), "true", "a delivered task with its ticket still open");
  });
  it("N02: waiting Tickets of other AIGC projects are counted and never named, and still ask for a person", async () => {
    type PL = import("../lib/hubspot-contract.ts").HubSpotProjectLinkSummary;
    const source = (patch: Partial<PL> = {}) => ({ id: "pl1", externalProjectId: "9007", requestId: "r1", projectId: "p1", clientId: "c1", name: "Winter", stage: "Execution", syncState: "synced",
      flags: [], externalDueDate: null, languages: null, ticketCount: 4, revision: 2, ticketIds: ["970000102"], pendingTicketIds: [], outbound: null, ...patch }) as PL;
    const element = (projectLinks: PL[]) => React.createElement(P.HubSpotProjectLinks, {
      summary: { ...summary({ actions: ["sync", "bind"], links: [link({ projectId: "p1", languageProjectId: "lp-1" })] }), projectLinks }, project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" });
    const show = (projectLinks: PL[]) => render(element(projectLinks));
    // One Ticket can be named; two more wait and belong to projects other people manage.
    await show([source({ pendingTicketIds: ["970000999"], pendingElsewhere: 2 })]);
    assert.equal(attentionOpen(), "true");
    assert.match(text(), /有 4 张存量工单，其中 3 张尚未关联。/, "what waits is what is named and what is only counted");
    assert.match(text(), /尚未关联：#970000999。另有 2 张属于其他 AIGC 项目，暂不显示工单编号。请在对应语言版本行选择「关联工单」/);
    // Collapsed, the same situation stays collapsed; one more Ticket waiting opens it again, also when it cannot be named.
    await toggleAttention();
    await React.act(async () => root.render(element([source({ pendingTicketIds: ["970000999"], pendingElsewhere: 2, revision: 3 })])));
    await flush();
    assert.equal(attentionOpen(), "false", "the same situation stays as the person left it");
    await React.act(async () => root.render(element([source({ pendingTicketIds: ["970000999"], pendingElsewhere: 3, ticketCount: 5, revision: 4 })])));
    await flush();
    assert.equal(attentionOpen(), "true", "one more waiting Ticket of another project opens it again");
    // None of them can be named: the project is still blocked, and the page still says so by itself.
    await show([source({ pendingElsewhere: 2, ticketCount: 3 })]);
    assert.equal(attentionOpen(), "true", "it opens although no Ticket is named");
    assert.match(text(), /有 3 张存量工单，其中 2 张尚未关联。2 张属于其他 AIGC 项目，暂不显示工单编号。请在对应语言版本行选择「关联工单」/);
    assert.doesNotMatch(text(), /尚未关联：/);
    // Without the count the notice is the one of before.
    await show([source({ pendingTicketIds: ["970000999"], ticketCount: 2 })]);
    assert.match(text(), /其中 1 张尚未关联。尚未关联：#970000999。请在对应语言版本行选择「关联工单」/);
    assert.doesNotMatch(text(), /其他 AIGC 项目/);
    // Codex review 4: a Ticket whose owner is not settled yet (a create of a project linked many-to-one was sent and knows
    // nothing of its Ticket) is counted too, said as such, and still asks for a person.
    await show([source({ pendingTicketIds: ["970000999"], pendingElsewhere: 1, pendingUnsettled: 2, ticketCount: 5 })]);
    assert.equal(attentionOpen(), "true");
    assert.match(text(), /其中 4 张尚未关联。尚未关联：#970000999。另有 1 张属于其他 AIGC 项目，2 张工单归属待确认（有工单正在创建），暂不显示工单编号。请在对应语言版本行选择「关联工单」/);
    await show([source({ pendingUnsettled: 2, ticketCount: 3 })]);
    assert.equal(attentionOpen(), "true", "it opens although no Ticket is named");
    assert.match(text(), /其中 2 张尚未关联。2 张工单归属待确认（有工单正在创建），暂不显示工单编号。请在对应语言版本行选择「关联工单」/);
    await show([source({ pendingElsewhere: 1, pendingUnsettled: 2, ticketCount: 3 })]);
    assert.match(text(), /其中 3 张尚未关联。1 张属于其他 AIGC 项目，2 张工单归属待确认（有工单正在创建），暂不显示工单编号。请在对应语言版本行选择「关联工单」/);
    await toggleAttention();
    await React.act(async () => root.render(element([source({ pendingElsewhere: 1, pendingUnsettled: 3, ticketCount: 4, revision: 5 })])));
    await flush();
    assert.equal(attentionOpen(), "true", "one more Ticket whose owner is not settled opens it again");
  });
  it("looks up before confirming, resets on change and sends the confirmation ticket", async () => {
    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 200, body: lookupBody });
    routes["POST /api/integrations/hubspot/bind/confirm"] = () => ({ status: 200, body: { receiptId: "r", linkId: "l", linkRevision: 2, syncState: "history_only" } });
    let refreshed = 0;
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync", "bind"] }), project, languages: tasks, locale: "en", refresh: () => { refreshed += 1; }, accountEmail: "pm@example.test" }));
    await click("Link a whole-project ticket");
    assert.equal(button("Confirm link", dialog()!)!.disabled, true);
    assert.equal(button("Look up", dialog()!)!.disabled, true);
    assert.equal(dialog()!.querySelectorAll("input[type=radio]").length, 0, "the entry fixes the scope to the whole project");
    await setValue(dialog()!.querySelector("input[inputmode=numeric]")!, "970009901");
    await click("Look up", dialog()!);
    assert.deepEqual(calls.at(-1)!.body, { projectId: "p1", languageProjectId: null, ticketId: "970009901" });
    assert.match(dialog()!.textContent!, /Bookbinding/);
    await React.act(async () => (dialog()!.querySelector("input[type=checkbox]") as HTMLInputElement).click());
    assert.equal(button("Confirm link", dialog()!)!.disabled, false);
    await setValue(dialog()!.querySelector("input[inputmode=numeric]")!, "970009902");
    assert.equal(button("Confirm link", dialog()!)!.disabled, true);
    assert.match(dialog()!.textContent!, /no longer applies/);
    await setValue(dialog()!.querySelector("input[inputmode=numeric]")!, "970009901");
    await click("Look up", dialog()!);
    await React.act(async () => (dialog()!.querySelector("input[type=checkbox]") as HTMLInputElement).click());
    await click("Confirm link", dialog()!);
    assert.deepEqual(calls.at(-1), { url: "/api/integrations/hubspot/bind/confirm", method: "POST", body: { projectId: "p1", languageProjectId: null, ticketId: "970009901", confirmationTicket: "ticket-token" } });
    assert.equal(dialog(), null);
    assert.equal(refreshed, 1);
  });
  it("asks for a tombstone review reason after a conflict and blocks the whole project when a link exists", async () => {
    routes["POST /api/integrations/hubspot/bind/lookup"] = call => call.body!.tombstoneOverrideReason ? { status: 200, body: { ...lookupBody, overrideReview: { reason: "Restored by agreement", aliases: [{ externalId: "970009901", deletedAt: "2026-10-01T00:00:00Z" }] } } } : { status: 409, body: { error: "Provide a tombstone review reason.", code: "TOMBSTONE_OVERRIDE_REQUIRED" } };
    await render(React.createElement(P.HubSpotBindDialog, { summary: summary({ actions: ["bind"], links: [] }), project, languages: tasks, locale: "zh", onClose: noop, onDone: noop }));
    await React.act(async () => (dialog()!.querySelectorAll("input[type=radio]")[1] as HTMLInputElement).click());
    await setValue(dialog()!.querySelector("input[inputmode=numeric]")!, "970009901");
    await click("查询核对", dialog()!);
    assert.match(dialog()!.querySelector("[role=alert]")!.textContent!, /重新关联已删除工单原因/);
    const reason = [...dialog()!.querySelectorAll("input")].find(input => !input.getAttribute("inputmode") && input.type === "text")!;
    await setValue(reason, "Restored by agreement");
    await click("查询核对", dialog()!);
    assert.equal(calls.at(-1)!.body!.languageProjectId, "lp-1");
    assert.equal(calls.at(-1)!.body!.tombstoneOverrideReason, "Restored by agreement");
    assert.match(dialog()!.textContent!, /以下工单编号曾被删除/);
    assert.match(dialog()!.textContent!, /请在 \d{2}:\d{2}（当前时区）前完成确认/);
    assert.doesNotMatch(dialog()!.textContent!, /墓碑|占位|UTC/);
    assertHygiene("bind zh");
    await render(React.createElement(P.HubSpotBindDialog, { summary: summary({ actions: ["bind"], links: [link({ projectId: "p1", languageProjectId: "lp-1" })] }), project, fixedTask: "lp-1", languages: [...tasks, { ...tasks[0], id: "lp-free" }], locale: "zh", onClose: noop, onDone: noop }));
    // The fixed language is occupied, even if another language is free.
    assert.equal(dialog()!.querySelectorAll("input[type=radio]").length, 0);
    assert.match(dialog()!.textContent!, /该项目暂无可关联的范围。/);
    assert.equal(button("查询核对", dialog()!), undefined);
    assert.equal(button("确认关联", dialog()!), undefined);
  });
  // Louie 2026-12-18: HubSpot Completed while AIGC has not delivered: no link, and the dialog says how to settle each cause.
  it("explains a completed ticket whose language version is not delivered, with a way out for each cause", async () => {
    let stage = "mismatch";
    routes["POST /api/integrations/hubspot/bind/lookup"] = () => stage === "mismatch"
      ? { status: 409, body: { error: "Completed in HubSpot.", code: "TICKET_STAGE_MISMATCH" } }
      : { status: 200, body: { ...lookupBody, ticket: { ...lookupBody.ticket, stage: "In Progress" } } };
    await render(React.createElement(P.HubSpotBindDialog, { summary: { ...summary({ actions: ["bind"], links: [] }), portalId: "4711" }, project, languages: tasks, locale: "zh", fixedTask: "lp-1", onClose: noop, onDone: noop }));
    await setValue(dialog()!.querySelector("input[inputmode=numeric]")!, "970009901");
    await click("查询核对", dialog()!);
    const box = dialog()!.querySelector(".hs-mismatch")!;
    assert.ok(box, "the mismatch is explained in the dialog");
    assert.match(box.textContent!, /Winter catalogue · English.*尚未交付.*HubSpot 工单#970009901/);
    assert.match(box.textContent!, /两边状态不一致，暂不能关联/);
    assert.match(box.textContent!, /工单误标为已完成.*工单不属于该语言版本.*工作已在平台外交付/);
    assert.match(box.querySelector<HTMLAnchorElement>("a")!.href, /app\.hubspot\.com\/contacts\/4711\/record\/0-5\/970009901$/);
    assert.equal(button("确认关联", dialog()!)!.disabled, true, "nothing to confirm");
    assert.equal(dialog()!.querySelector(".hs-notice.bad"), null, "said once, as guidance, not as an error");
    assertHygiene("bind mismatch zh");
    // The PM moved the ticket back to an open stage in HubSpot: looking it up again continues as usual.
    stage = "fixed";
    await click("重新查询", box);
    assert.equal(dialog()!.querySelector(".hs-mismatch"), null);
    assert.match(dialog()!.textContent!, /Bookbinding/);
    // Another ticket: the field is cleared and the guidance goes.
    stage = "mismatch";
    await click("查询核对", dialog()!);
    await click("更换工单", dialog()!.querySelector(".hs-mismatch")!);
    assert.equal(dialog()!.querySelector<HTMLInputElement>("input[inputmode=numeric]")!.value, "");
    assert.equal(dialog()!.querySelector(".hs-mismatch"), null);
  });
  it("UAT S2-B3/B4: warns at lookup that the task is delivered, and explains a moved ticket on its row", async () => {
    // An open Ticket: a Completed one is linked as history only and needs no closing reminder.
    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 200, body: { ...lookupBody, ticket: { ...lookupBody.ticket, stage: "In Progress" } } });
    const delivered = [{ ...tasks[0], status: "已交付" }];
    await render(React.createElement(P.HubSpotBindDialog, { summary: summary({ actions: ["bind"], links: [] }), project, languages: delivered, locale: "zh", onClose: noop, onDone: noop }));
    await React.act(async () => (dialog()!.querySelectorAll("input[type=radio]")[1] as HTMLInputElement).click());
    await setValue(dialog()!.querySelector("input[inputmode=numeric]")!, "970009901");
    await click("查询核对", dialog()!);
    assert.match(dialog()!.textContent!, /该语言版本已交付。关联后，请在 HubSpot 中将此工单改为已完成。/);
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync", "bind"], links: [link({ projectId: "p1", languageProjectId: "lp-1", flags: ["ownership_changed"], subject: null, actions: [] })] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" }));
    assert.match(text(), /该工单在 HubSpot 中已移至其他项目或公司，内容已隐藏/);
    assert.equal(button("核对差异"), undefined, "no diff entry for a moved ticket");
  });
});

describe("Gate 4 UI review fixes", () => {
  const owner = "pm@example.test";
  const project = { id: "p1", name: "Folio Archive", client_name: "Folio Atelier", status: "制作中", project_owner_email: owner };
  const tasks = [{ id: "lp-1", project_id: "p1", video_name: "Winter catalogue", language: "English", language_code: "en-US", status: "制作中" }];
  const lookupFor = (id: string, stage = "Completed", expiresAt = Date.now() + 300000) =>
    ({ confirmationTicket: "token-" + id, expiresAt, ticket: { id, stage, subject: "Bookbinding " + id, language: "English", modifiedAt: 1760400000000 } });
  async function openBind(summaryValue = summary({ actions: ["bind"] }), locale: "zh" | "en" = "zh", onReload = noop) {
    await render(React.createElement(P.HubSpotBindDialog, { summary: summaryValue, project, languages: tasks, locale, onClose: noop, onDone: noop, onReload }));
    await React.act(async () => (dialog()!.querySelector("input[type=radio]") as HTMLInputElement).click());
  }
  const idInput = () => dialog()!.querySelector<HTMLInputElement>("input[inputmode=numeric]")!;

  it("[P1-1] bind card shows the customer and pipeline, and states writeback honestly", async () => {
    routes["POST /api/integrations/hubspot/bind/lookup"] = call => ({ status: 200, body: lookupFor(String(call.body!.ticketId), "In Progress") });
    await openBind(summary({ actions: ["bind"], mode: "controlled_bidirectional", completedWriteback: true }));
    await setValue(idInput(), "970009901");
    await click("查询核对", dialog()!);
    assert.match(dialog()!.textContent!, /客户（已核对映射）Folio Atelier/);
    assert.match(dialog()!.textContent!, /AIGC 视频制作管线/);
    assert.match(dialog()!.textContent!, /客户确认最终交付后，系统会自动完成此工单/);
    assert.doesNotMatch(dialog()!.textContent!, /仅关联历史记录/);
    await openBind(summary({ actions: ["bind"], mode: "readonly_poll", completedWriteback: false }), "en");
    await setValue(idInput(), "970009901");
    await click("Look up", dialog()!);
    assert.match(dialog()!.textContent!, /AIGC Video Production Pipeline/);
    assert.match(dialog()!.textContent!, /Automatic completion is off/);
    assert.doesNotMatch(dialog()!.textContent!, /Historical link only/);
    routes["POST /api/integrations/hubspot/bind/lookup"] = call => ({ status: 200, body: lookupFor(String(call.body!.ticketId), "Completed") });
    await openBind(summary({ actions: ["bind"], mode: "controlled_bidirectional", completedWriteback: true }));
    await setValue(idInput(), "970009901");
    await click("查询核对", dialog()!);
    assert.match(dialog()!.textContent!, /仅关联历史记录，不更新工单/);
    assertHygiene("bind copy");
  });

  it("[P1-2] discards stale lookups, clears tombstone state on ID edits and checks expiry inside confirm", async () => {
    let releaseFirst!: () => void;
    routes["POST /api/integrations/hubspot/bind/lookup"] = call => call.body!.ticketId === "970009901"
      ? new Promise(resolve => { releaseFirst = () => resolve({ status: 200, body: lookupFor("970009901") }); })
      : { status: 200, body: lookupFor(String(call.body!.ticketId)) };
    await openBind();
    await setValue(idInput(), "970009901");
    await click("查询核对", dialog()!);
    await setValue(idInput(), "970009903");
    await click("查询核对", dialog()!);
    await React.act(async () => releaseFirst());
    await flush();
    assert.match(dialog()!.textContent!, /HubSpot #970009903/);
    assert.doesNotMatch(dialog()!.textContent!, /HubSpot #970009901/, "an older response must not overwrite the newer lookup");

    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 409, body: { error: "Provide a reason.", code: "TOMBSTONE_OVERRIDE_REQUIRED" } });
    await openBind();
    await setValue(idInput(), "970009901");
    await click("查询核对", dialog()!);
    assert.ok(dialog()!.querySelector("[data-tombstone-reason]"));
    await setValue(dialog()!.querySelector<HTMLInputElement>("[data-tombstone-reason]")!, "Restored by agreement");
    await setValue(idInput(), "970009902");
    assert.equal(dialog()!.querySelector("[data-tombstone-reason]"), null, "editing the ID clears the tombstone review");
    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 200, body: lookupFor("970009902") });
    await click("查询核对", dialog()!);
    assert.equal(calls.at(-1)!.body!.tombstoneOverrideReason, undefined);

    let reloads = 0;
    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 409, body: { error: "The Ticket changed." } });
    await openBind(summary({ actions: ["bind"] }), "en", () => { reloads += 1; });
    await setValue(idInput(), "970009901");
    await click("Look up", dialog()!);
    assert.equal(dialog()!.querySelector("[data-tombstone-reason]"), null, "a plain conflict never asks for a tombstone reason");
    const before = calls.length;
    await click("Reload", dialog()!);
    assert.equal(reloads, 1);
    assert.equal(calls.length, before + 1, "reload looks the ticket up again");

    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 200, body: lookupFor("970009901", "Completed", Date.now() + 40) });
    await openBind();
    await setValue(idInput(), "970009901");
    await click("查询核对", dialog()!);
    await React.act(async () => (dialog()!.querySelector("input[type=checkbox]") as HTMLInputElement).click());
    await new Promise(resolve => setTimeout(resolve, 60));
    await click("确认关联", dialog()!);
    assert.equal(calls.some(call => call.url.endsWith("/bind/confirm")), false, "an expired check never confirms");
    assert.match(dialog()!.textContent!, /确认时间已过，请重新查询/);
  });

  it("[P1-3] diff resolve reuses one receipt across retries, locks double submits and offers reload on 409", async () => {
    let gets = 0, mode: "throw" | "ok" | "pending" | "conflict" = "throw", release!: () => void;
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => { gets += 1; return { status: 200, body: diffDto() }; };
    routes["POST /api/integrations/hubspot/links/link-1/resolve"] = () => {
      if (mode === "throw") throw new Error("timeout");
      if (mode === "pending") return new Promise(resolve => { release = () => resolve({ status: 200, body: { syncState: "synced" } }); });
      if (mode === "conflict") return { status: 409, body: { error: "The Ticket changed." } };
      return { status: 200, body: { syncState: "synced" } };
    };
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ syncState: "pending_review", actions: ["diff", "resolve"] }), locale: "en", refresh: noop }));
    await click("Review diff");
    await React.act(async () => (dialog()!.querySelector('input[value="keep_local"]') as HTMLInputElement).click());
    await click("Confirm decision", dialog()!);
    mode = "ok";
    await click("Confirm decision", dialog()!);
    const posts = calls.filter(call => call.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body!.receiptId, posts[1].body!.receiptId, "a retry after a timeout reuses the receipt");

    mode = "pending";
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ syncState: "pending_review", actions: ["diff", "resolve"] }), locale: "en", refresh: noop }));
    await click("Review diff");
    await React.act(async () => (dialog()!.querySelector('input[value="accept_remote"]') as HTMLInputElement).click());
    const confirmButton = button("Confirm decision", dialog()!)!;
    const before = calls.filter(call => call.method === "POST").length;
    await React.act(async () => { confirmButton.click(); confirmButton.click(); });
    assert.equal(calls.filter(call => call.method === "POST").length, before + 1, "double submit sends once");
    await React.act(async () => release());
    await flush();

    mode = "conflict";
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ syncState: "pending_review", actions: ["diff", "resolve"] }), locale: "zh", refresh: noop }));
    await click("核对差异");
    await React.act(async () => (dialog()!.querySelector('input[value="keep_local"]') as HTMLInputElement).click());
    await click("确认裁决", dialog()!);
    const loadsBefore = gets;
    await click("重新加载", dialog()!);
    assert.equal(gets, loadsBefore + 1, "409 offers an explicit reload of the diff");
  });

  it("[P1-4] review states win over Completed and the date reference comes from the server", async () => {
    const language = { id: "t3", project_id: "p1", status: "待交付" };
    const s4 = (extra: Row, summaryExtra: Row = {}) => summary({ links: [link({ projectId: "p1", languageProjectId: "t3", ...extra })], ...summaryExtra });
    const verify = P.hubspotDeliveryContext(s4({ stage: "Completed", syncState: "pending_review", flags: ["verify_completion_receipt"] }), language, [language], "zh")!;
    assert.equal(verify.kind, "blocked");
    assert.match(verify.reason, /与本地交付回执不一致/);
    assert.equal(P.hubspotDeliveryContext(s4({ stage: "Completed", syncState: "synced", flags: ["verify_completion_receipt"] }), language, [language], "zh")!.kind, "blocked");
    assert.equal(P.hubspotDeliveryContext(s4({ stage: "Completed", syncState: "paused_scope_mismatch" }), language, [language], "zh")!.kind, "blocked");
    assert.equal(P.hubspotDeliveryContext(s4({ stage: "Completed", syncState: "synced" }), language, [language], "zh")!.kind, "done");
    function Harness() { return P.useHubSpotDelivery(s4({ stage: "Not Started" }, { serverBusinessDate: "2026-12-31" }), language, [language], "zh").render(false); }
    await render(React.createElement(Harness));
    assert.match(text(), /按交付当天服务端业务时区自动计算（今日参考 2026-12-31）/);
    assert.doesNotMatch(text(), /来自交付回执/);
    assert.equal(P.hubspotDeliveryPayload(P.hubspotDeliveryContext(s4({ stage: "Not Started" }), language, [language], "en"), { status: "Accepted", date: "2026-12-30" }, "2026-12-31", "en").ok, false);
  });

  it("[P1-5] raw service codes are mapped everywhere", async () => {
    assert.equal(P.hubspotSanitizeText("服务：video_generation；网站 website_development", "zh"), "服务：视频制作；网站 网站开发");
    assert.equal(P.hubspotSanitizeText("Service: video_generation", "en"), "Service: Video Production");
    assert.equal(P.hubspotServiceLabel("video_generation", "en"), "Video Production");
    const rows = P.hubspotDiffRows(diffDto({ local: { title: "x", requirements: "服务：video_generation", due_date: "2026-12-18", language_codes: "[]", videos_json: "[]" } }) as never, "zh");
    assert.equal(rows.find(row => row.key === "content")!.local, "服务：视频制作");
    const legacy = link({ id: "s9", syncState: "staging", description: { original: "服务：video_generation", text: "服务：video_generation", source: "original_content" } });
    await render(intake({ summary: summary({ links: [legacy] }), clients, locale: "en", refresh: noop, showStaging: true }));
    await React.act(async () => (document.querySelector("details summary") as HTMLElement).click());
    assertHygiene("legacy staging text");
  });

  it("[P1-6] the brief describes direct and stored attachments in business terms", async () => {
    await render(React.createElement(P.HubSpotBriefNotice, { summary: summary(), locale: "zh", directTransfer: true }));
    assert.match(text(), /文件直传工作台附件库/);
    assert.doesNotMatch(text(), /Wasabi/);
    await render(React.createElement(P.HubSpotBriefNotice, { summary: summary(), locale: "zh", directTransfer: false }));
    assert.doesNotMatch(text(), /Wasabi/);
    assert.match(text(), /文件正文不会发送到 HubSpot/);
  });

  it("[#1] acceptance scope mirrors acceptedHubSpotScope", () => {
    const s1 = summary({ links: [link({ requestId: "req-1", plannedQuantity: 1 })] });
    const linked = { id: "req-1", creation_mode: "hubspot_intake", project_id: "p1" };
    const withTerminated = [{ id: "t1", project_id: "p1", language_code: "id-ID", video_name: "Ep. 1", language: "Indonesian", status: "已终止" },
      { id: "t2", project_id: "p1", language_code: "id-ID", video_name: "Ep. 2", language: "Indonesian", status: "制作中" }];
    const state = P.hubspotAcceptance(s1, linked, [["id-ID"]], withTerminated, "en")!;
    assert.deepEqual(state.options.map(option => option.id), ["t1", "t2"], "terminated tasks stay in the server's scope");
    assert.match(state.options[0].label, /\(terminated\)/);
    assert.deepEqual(P.hubspotAcceptancePayload(state, { scope: "task", taskId: "t1" }), { hubspotLanguageProjectId: "t1" });
    const single = P.hubspotAcceptance(s1, linked, [["id-ID"]], [withTerminated[1]], "en")!;
    assert.equal(P.hubspotAcceptancePayload(single, { scope: "", taskId: "" }), null, "no silent pick for a linked project");
    const fresh = P.hubspotAcceptance(s1, { id: "req-1", creation_mode: "hubspot_intake", project_id: null }, [["id-ID"], ["id-ID"]], [], "en")!;
    assert.equal(fresh.mode, "choose");
    assert.equal(P.hubspotAcceptancePayload(fresh, { scope: "", taskId: "" }), null);
    assert.deepEqual(P.hubspotAcceptancePayload(fresh, { scope: "project", taskId: "" }), { hubspotScope: "project" });
  });

  it("[#2] an unchanged name keeps the reviewed bilingual titles", async () => {
    const request = { id: "req-1", status: "submitted", project_id: null, creation_mode: "hubspot_intake", title: "Swatch film", title_zh: "色卡短片", title_en: "Swatch film (EN)",
      requirements: "Keep order", due_date: "2099-12-18", revision: 3, plan_version: 2, recycle_revision: 1 };
    const sent: Record<string, string>[] = [];
    await render(React.createElement(P.HubSpotReviseDialog, { request, link: link({ requestId: "req-1" }), locale: "en", act: async (_: string, payload: Record<string, string>) => { sent.push(payload); return true; }, onClose: noop }));
    await click("Submit revision", dialog()!);
    assert.equal(sent[0].nameZh, "色卡短片");
    assert.equal(sent[0].nameEn, "Swatch film (EN)");
    await render(React.createElement(P.HubSpotReviseDialog, { request, link: link({ requestId: "req-1" }), locale: "en", act: async (_: string, payload: Record<string, string>) => { sent.push(payload); return true; }, onClose: noop }));
    await setValue(dialog()!.querySelector("input")!, "Swatch film v2");
    await click("Submit revision", dialog()!);
    assert.equal(sent[1].nameZh, undefined);
    assert.equal(sent[1].nameEn, undefined);
  });

  it("[#3] diff compares ticket priority in both languages", () => {
    const dto = diffDto({ base: { ...diffDto().base, hs_ticket_priority: "HIGH" }, remote: { ...diffDto().remote, hs_ticket_priority: "URGENT" } }) as never;
    const zh = P.hubspotDiffRows(dto, "zh").find(row => row.key === "hs_ticket_priority")!;
    assert.deepEqual([zh.label, zh.base, zh.remote, zh.local], ["优先级", "高", "紧急", null]);
    const en = P.hubspotDiffRows(dto, "en").find(row => row.key === "hs_ticket_priority")!;
    assert.deepEqual([en.base, en.remote], ["High", "Urgent"]);
  });

  it("[#4] dialog clicks and keys never reach the surrounding row; the row ignores nested keys", async () => {
    routes["GET /api/integrations/hubspot/links/link-1/diff"] = () => ({ status: 200, body: diffDto() });
    let rowClicks = 0, rowKeys = 0;
    await render(React.createElement("div", { onClick: () => { rowClicks += 1; }, onKeyDown: () => { rowKeys += 1; } },
      React.createElement(P.HubSpotLinkActions, { link: link({ syncState: "pending_review", actions: ["diff", "resolve"] }), locale: "en", refresh: noop })));
    await click("Review diff");
    const radio = dialog()!.querySelector('input[value="keep_local"]') as HTMLInputElement;
    await React.act(async () => { radio.click(); radio.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    assert.equal(rowClicks, 0);
    assert.equal(rowKeys, 0);
    await React.act(async () => dialog()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(dialog(), null, "Escape still closes the dialog");
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    assert.match(source, /if \(event\.target !== event\.currentTarget \|\| document\.querySelector\('\[role="dialog"\]\[aria-modal="true"\]'\)\) return;/);
  });

  it("[#5] the bind entry is shown only to the project's own manager", async () => {
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync", "bind"] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "other-pm@example.test" }));
    assert.equal(button("关联整项目工单"), undefined);
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync", "bind"] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: owner }));
    assert.ok(button("关联整项目工单"));
  });

  it("[#6] reconcile reports zero results and both actions lock double submits", async () => {
    let release!: () => void, reconcileResult: unknown = { reconciled: 0 };
    routes["GET /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { items: [{ sequence: "7", operation: "patch", dispatchedMs: 1764900000000, resultCode: "UNCERTAIN", remoteObjectId: null }] } });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: reconcileResult });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain/adjudicate"] = () => new Promise(resolve => { release = () => resolve({ status: 200, body: { receiptId: "r" } }); });
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ actions: ["reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对写入结果");
    await click("只读对账", dialog()!);
    assert.match(dialog()!.textContent!, /未找到能证明写入已生效的证据/);
    reconcileResult = new Promise(() => {});
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => new Promise(() => {});
    const reconcileButton = button("只读对账", dialog()!)!;
    const before = calls.filter(call => call.method === "POST").length;
    await React.act(async () => { reconcileButton.click(); reconcileButton.click(); });
    assert.equal(calls.filter(call => call.method === "POST").length, before + 1);

    await render(React.createElement(P.HubSpotLinkActions, { link: link({ actions: ["reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对写入结果");
    await React.act(async () => (dialog()!.querySelector("summary") as HTMLElement).click());
    await setValue(dialog()!.querySelector("textarea")!, '{"proposal":{"linkId":"link-1"},"approvals":[{},{}]}');
    const submitButton = button("提交证明", dialog()!)!;
    const adjBefore = calls.filter(call => call.url.endsWith("/adjudicate")).length;
    await React.act(async () => { submitButton.click(); submitButton.click(); });
    assert.equal(calls.filter(call => call.url.endsWith("/adjudicate")).length, adjBefore + 1);
    await React.act(async () => release());
    await flush();
    routes["GET /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { items: [] } });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { reconciled: 1 } });
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ syncState: "pending_review", flags: ["verify_completion_receipt"], actions: ["reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对写入结果");
    assert.match(dialog()!.textContent!, /等待核对外部 Completed 回执/);
    const verifyBtn = button("只读对账", dialog()!)!;
    assert.equal(verifyBtn.disabled, false);
    await click("只读对账", dialog()!);
    assert.equal(calls.some(call => call.url.endsWith("/uncertain") && call.method === "POST"), true);
    assertHygiene("verify-receipt-reconcile");
  });

  it("exposes the requests menu only to Sales when HubSpot is active; PM intake lives in project management", async () => {
    for (const access of ["project", "client", "production", "quality", "system"]) {
      assert.equal(P.hubspotRequestsNavEnabled(access, undefined), false);
      assert.equal(P.hubspotRequestsNavEnabled(access, summary({ mode: "off" })), false);
      const expected = access === "client";
      assert.equal(P.hubspotRequestsNavEnabled(access, summary({ mode: "readonly_poll" })), expected);
      assert.equal(P.hubspotRequestsNavEnabled(access, summary({ mode: "controlled_bidirectional" })), expected);
    }
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    assert.match(source, /const requestsNavAvailable = hubspotRequestsNavEnabled\(account\.access, platform\?\.hubspot\)/);
    assert.match(source, /"requests"/);
  });

  it("a delivery-only Sales view never opens requests or intake surfaces", async () => {
    const delivery = summary({ mode: "controlled_bidirectional", requestsAccess: false, actions: [], links: [link({ actions: [] })] });
    assert.equal(P.hubspotActive(delivery), true);
    assert.equal(P.hubspotIntakeActive(delivery), false);
    for (const access of ["project", "client"]) assert.equal(P.hubspotRequestsNavEnabled(access, delivery), false);
    assert.equal(P.hubspotIntakeActive(summary({ mode: "readonly_poll", requestsAccess: true })), true);
    assert.equal(P.hubspotIntakeActive(summary({ mode: "readonly_poll" })), true, "older summaries without the flag keep intake access");
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    assert.match(source, /isSales && hubspotSalesRequestsEnabled\(platform\.hubspot\)/);
    // Under Project intake, requests come from HubSpot Projects: no sales-submitted request entry.
    assert.equal(P.hubspotSalesRequestsEnabled(summary({ mode: "readonly_poll" })), true);
    assert.equal(P.hubspotSalesRequestsEnabled(summary({ mode: "readonly_poll", intakeUnit: "project" })), false);
    assert.equal(P.hubspotSalesRequestsEnabled(delivery), false);
    assert.match(source, /!request && hubspotIntakeActive\(platform\.hubspot\) \? \{ source: "hubspot" \}/);
    // The project page keeps read-only links: no bind entry without a bind action.
    const project = { id: "p1", name: "Aurora", status: "制作中", project_owner_email: "courier@example.test" };
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ mode: "controlled_bidirectional", requestsAccess: false, actions: [], links: [link({ projectId: "p1", actions: [] })] }), project, languages: [], locale: "zh", refresh: noop, accountEmail: "courier@example.test" }));
    assert.equal(button("关联整项目工单"), undefined);
    assert.equal(document.querySelectorAll(".hs-link-actions button, .hs-link-actions .row-action").length, 0);
  });

  it("localizes every HubSpot close refusal before generic error terms", async () => {
    const refusals = [
      ["Choose the customer's acceptance status before closing the HubSpot ticket.", "请先选择客户验收状态，再同步结单至 HubSpot。"],
      ["Acceptance details apply only to a customer approval.", "退回修改不能提交验收信息。"],
      ["A customer approval closes the HubSpot ticket only as Accepted.", "确认客户通过只能以“已验收（Accepted）”结单。"],
      ["Confirm acceptance and use a date on or after delivery.", "请确认验收状态，验收日期不得早于交付当天。"],
    ] as const;
    for (const [message, zh] of refusals) {
      assert.equal(P.localizeHubSpotDeliveryError(message, "zh"), zh);
      assert.equal(P.localizeHubSpotDeliveryError(message, "en"), null, "English keeps the server message");
    }
    assert.equal(P.localizeHubSpotDeliveryError("Customer revision notes are required.", "zh"), null);
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    const body = source.slice(source.indexOf("function localizedError("), source.indexOf('["required", "请补全所有必填信息。"]'));
    assert.match(body, /const hubspotDeliveryError = localizeHubSpotDeliveryError\(message, locale\);\s*if \(hubspotDeliveryError\) return hubspotDeliveryError;\s*const mappings/);
  });

  it("PM planning card gates the draft notice and points to the footer submit", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    const start = source.indexOf('<section className="request-planning">');
    assert.ok(start > 0, "the PM planning card exists");
    const planning = source.slice(start, source.indexOf('<section className="request-video-summary">', start));
    // No upload controls live here, and the browser-draft notice only appears once there is a draft to talk about.
    assert.match(planning, /\{\(Boolean\(pendingPlan\) \|\| planningStorageFailed \|\| currentPlanning\.dirty\) && <DraftNotice locale=\{locale\} hasFileUploads=\{false\}/);
    assert.equal((planning.match(/<DraftNotice/g) || []).length, 1);
    assert.doesNotMatch(planning, /由项目负责人调整视频与语言版本/);
    // Header and inline hint explain draft vs. submit, using the same label as the sticky footer button.
    assert.match(planning, /「保存规划草稿」仅暂存进度，确认无误后请点击底部「\$\{acceptRequestLabel\}」提交。/);
    assert.match(planning, /“Save planning draft” saves progress only; click “\$\{acceptRequestLabel\}” at the bottom to submit\./);
    assert.match(planning, /<div className="request-planning-body" inert=\{Boolean\(pendingPlan\) \|\| saving\}>[\s\S]*<VideoPlanEditor[\s\S]*className="request-planning-settings"/);
    assert.match(planning, /className="request-planning-hint"[\s\S]*「\$\{acceptRequestLabel\}」/);
    assert.match(source, /const acceptRequestLabel = locale === "zh"\s*\? \(selected\?\.project_id \? "受理需求并更新项目与任务" : "受理需求并创建项目与视频任务"\)\s*: \(selected\?\.project_id \? "Accept & update project and tasks" : "Accept & create project and video tasks"\);/);
    assert.match(source, /setDecision\("accept"\);\s*\}\}\s*>\s*\{acceptRequestLabel\}/);
    const css = readFileSync(new URL("../app/project-operations.css", import.meta.url), "utf8");
    assert.match(css, /\.request-planning \{[^}]*padding: 16px; border: 1px solid var\(--line\); border-radius: 12px; background: var\(--surface\);/);
    assert.match(css, /\.request-planning \.video-plan-editor \{ padding: 14px 0 0; border: 0; border-top: 1px solid var\(--line-soft\); border-radius: 0; background: transparent; \}/);
    assert.match(css, /\.request-planning \.local-draft-notice \{ margin: 0; padding: 10px 12px;[^}]*background: var\(--surface-2\); font-size: 12\.5px;/);
  });

  it("return-to-sales is labelled as internal and never implies a HubSpot writeback", async () => {
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(source, /"要求补充资料"|"Request more information"|选择“要求补充资料”/);
    assert.match(source, /setDecision\("return"\); \}\}\s*>\s*\{locale === "zh"\s*\? "退回销售补充资料"\s*: "Return to sales for details"\}/);
    assert.match(source, /或选择“退回销售补充资料”。/);
    assert.match(source, /\? "要求销售补充资料"\s*: "Return to sales for details"\}/);
    const form = source.slice(source.indexOf('<div className="request-return-form">'), source.indexOf("<fieldset>", source.indexOf('<div className="request-return-form">')));
    assert.match(form, /\{selectedLink && <p className="request-return-scope" role="note">/);
    assert.match(form, /此操作仅通知 AIGC 内部负责销售补充资料与附件，不会写回或退回 HubSpot 工单。/);
    assert.match(form, /This notifies the internal AIGC sales owner only and is never written back to HubSpot\./);
  });

  it("maps HubSpot flags and audit events without generic fallback labels", async () => {
    const { eventLabel } = await import("../lib/business-locale.ts");
    assert.equal(P.hubspotFlagLabel("verify_completion_receipt", "zh"), "结单回执待核对");
    assert.equal(P.hubspotFlagLabel("historical_completion", "en"), "Historical completed ticket");
    assert.equal(eventLabel("hubspot.request.revise_submitted", "zh"), "修订 HubSpot 立项需求");
    assert.equal(eventLabel("hubspot.bind.confirm", "en"), "HubSpot link confirmed");
    assert.equal(eventLabel("hubspot.company.add", "zh"), "添加 HubSpot 公司对应");
    assert.equal(eventLabel("hubspot.project_create_queued", "zh"), "排队创建 HubSpot 项目");
  });
});

// D-SYNC-1 (TECH_SPEC §9.3–9.4): a request sourced from a HubSpot Project.
type ProjectLink = import("../lib/hubspot-contract.ts").HubSpotProjectLinkSummary;
describe("HubSpot Project intake", () => {
  it("the PM acceptance panel shows Project facts, blocks inactive Projects and sends no Ticket scope",async()=>{
    const projectLink=(patch:Partial<ProjectLink>={}):ProjectLink=>({id:"pl",externalProjectId:"5001",requestId:"req",projectId:null,clientId:"client",
      name:"Dental",stage:"Planning",syncState:"synced",flags:[],externalDueDate:"2026-12-20T00:00:00Z",languages:"English",ticketCount:2,revision:1,ticketIds:["9001","9002"],pendingTicketIds:[],outbound:null,...patch});
    const summary=(link:ProjectLink):import("../lib/hubspot-contract.ts").HubSpotPlatformSummary=>({mode:"readonly_poll",createEnabled:false,completedWriteback:false,links:[],projectLinks:[link],actions:["sync"]});
    const request={id:"req",creation_mode:"hubspot_intake",status:"submitted"};
    const ok=P.hubspotAcceptance(summary(projectLink()),request,[["en-US"]],[],"zh")!;
    assert.equal(ok.project?.externalProjectId,"5001");assert.deepEqual(ok.blocked,[]);
    assert.deepEqual(ok.notices,[],"the auto-ticket line replaces the old existing-ticket notice");
    assert.deepEqual(P.hubspotAcceptancePayload(ok,{scope:"",taskId:""}),{});
    // Iteration A (2026-12-10): no Ticket at acceptance; the card says what happens instead. No language field, one-line names note.
    const scope=(state:ReturnType<typeof P.hubspotAcceptance>)=>render(React.createElement(P.HubSpotAcceptanceScope,{state,value:{scope:"",taskId:""},onChange:()=>{},locale:"zh"}));
    assert.deepEqual(ok.autoTickets,{mode:"off"},"creation off, read-only or allowlisted");
    await scope(ok);
    assert.match(text(),/关联的 HubSpot 项目/);
    assert.doesNotMatch(text(),/只读|原始语种|Source languages|自动建工单（/);
    assert.match(text(),/受理后仅关联 HubSpot 项目，暂不自动建工单。/);
    assert.match(text(),/名称以 AIGC 为准，受理后改名不会同步到 HubSpot/);
    const writable=(link:ProjectLink)=>({...summary(link),mode:"controlled_bidirectional",createEnabled:true}) as import("../lib/hubspot-contract.ts").HubSpotPlatformSummary;
    const existing=P.hubspotAcceptance(writable(projectLink()),request,[["en-US"]],[],"zh")!;
    assert.deepEqual(existing.autoTickets,{mode:"existing",count:2});
    await scope(existing);
    assert.match(text(),/HubSpot 已有 2 张工单，受理后可在项目页关联到对应语言任务或放行。/);
    const later=P.hubspotAcceptance(writable(projectLink({ticketCount:0})),request,[["en-US"],["en-US","ja-JP"]],[],"zh")!;
    assert.deepEqual(later.autoTickets,{mode:"later"});
    await scope(later);
    assert.match(text(),/受理后仅关联 HubSpot 项目，暂不建工单；待项目内拆定任务并分配人员开始制作时，再自动同步新建 HubSpot 工单。/);
    // Iteration A (2026-12-10): "plan videos later" accepts the Project before any video is confirmed.
    assert.deepEqual(P.hubspotAcceptance(writable(projectLink({ticketCount:0})),request,[],[],"zh")!.blocked,["请至少核定 1 片视频。"]);
    const deferred=P.hubspotAcceptance(writable(projectLink({ticketCount:0})),request,[],[],"zh",true)!;
    assert.deepEqual([deferred.blocked,deferred.autoTickets],[[],{mode:"later"}]);
    assert.deepEqual(P.hubspotAcceptancePayload(deferred,{scope:"",taskId:""}),{});
    for(const patch of [{stage:"On Hold"},{stage:"Review"},{syncState:"pending_review"}] as Partial<ProjectLink>[]) {
      const state=P.hubspotAcceptance(summary(projectLink(patch)),request,[["en-US"]],[],"en")!;
      assert.ok(state.blocked.length);assert.equal(P.hubspotAcceptancePayload(state,{scope:"",taskId:""}),null);
    }
    assert.ok(P.hubspotAcceptance(summary(projectLink()),request,[],[],"en")!.blocked.some(text=>/at least one video/.test(text)));
    // Plan v3 §2.3: during a company review the withheld stage reads as unknown; point to the review, not the stage.
    const companyReview={fromCompanyId:"22",toCompanyId:"23",fromCompanyName:null,toCompanyName:null,toKind:"customer",toClientId:"other",
      sameCustomer:false,accepted:false,actions:["restore_hubspot","reassign_request"]} as NonNullable<ProjectLink["companyReview"]>;
    const review=projectLink({syncState:"pending_review",stage:null,companyReview});
    const paused=P.hubspotAcceptance(summary(review),request,[["en-US"]],[],"zh")!;
    assert.equal(paused.blocked.length,1);assert.match(paused.blocked[0],/公司核对后才能受理/);assert.doesNotMatch(paused.blocked.join(),/阶段/);
    assert.equal(P.hubspotCompanyReviewPending(review),true);
    assert.equal(P.hubspotCompanyReviewPending(projectLink({companyReview})),false);
    assert.equal(P.hubspotCompanyReviewPending(projectLink()),false);
  });
  it("lists staged Projects separately and collapses Tickets waiting for their Project", async () => {
    const summary = { mode: "readonly_poll", createEnabled: false, completedWriteback: false, actions: ["sync"],
      projectLinks: [{ id: "pl", externalProjectId: "5001", requestId: null, projectId: null, clientId: null, name: "Synthetic project", stage: "Planning",
        syncState: "staging", flags: ["missing_company"], externalDueDate: null, languages: null, ticketCount: 3, revision: 1, ticketIds: ["1","2","3"], pendingTicketIds: [], outbound: null }],
      links: [{ id: "tl", ticketId: "9001", requestId: null, projectId: null, languageProjectId: null, bindingMode: "auto_intake", clientId: "c1", subject: "Synthetic ticket",
        serviceType: "video_generation", sourceLanguage: "English", duration: null, style: null, plannedQuantity: 1, startDate: null, externalDueDate: null,
        holdReason: null, reworkReason: null, reworkStatus: null, reworkNotes: null, acceptanceStatus: null, acceptanceDate: null, actualCompletionDate: null,
        remoteModifiedMs: null, stage: "Not Started", syncState: "staging", flags: ["awaiting_project"], revision: 1,
        description: { original: null, text: "", source: "structured_fallback" }, actions: [] }],
    } as unknown as import("../lib/hubspot-contract.ts").HubSpotPlatformSummary;
    await render(intake({ summary, clients: [], locale: "zh", refresh: () => {}, showStaging: true }));
    // 2026-12-11: no second heading under the switch; the table carries the name for assistive technology.
    assert.equal(document.querySelector(".hs-queue .hs-section-head h3")?.textContent?.includes("HubSpot 项目") ?? false, false);
    assert.equal(document.querySelector(".hs-staging[aria-label]")?.getAttribute("aria-label"), "资料待补齐的 HubSpot 项目");
    assert.match(text(), /Synthetic project/);
    assert.match(text(), /缺少客户映射/);
    const waiting = [...document.querySelectorAll("details.hs-staging summary")].find(node => /等待所属项目受理的工单/.test(node.textContent ?? ""));
    assert.ok(waiting, "awaiting tickets are collapsed under their own heading");
    assert.doesNotMatch(text(), /资料待补齐的 HubSpot 工单/);
  });
  it("UAT S2-B1: a bind refusal names its actual reason instead of a generic conflict", () => {
    assert.match(P.hubspotBindRefusalText("zh", "TICKET_NOT_IN_PROJECT", "77"), /#77 不属于本项目关联的 HubSpot 项目/);
    assert.match(P.hubspotBindRefusalText("en", "TICKET_LANGUAGE_MISMATCH", "77"), /language of HubSpot #77 differs/);
    assert.match(P.hubspotBindRefusalText("zh", "TICKET_OUT_OF_SCOPE", "77"), /同步范围/);
    assert.match(P.hubspotBindRefusalText("zh", "HUBSPOT_CONFLICT", "77"), /存在冲突/);
    assert.match(P.hubspotBindRefusalText("en", undefined, "77"), /conflicts/);
  });
  it("UAT S2-B8: a Project under review lists what HubSpot changed before the PM keeps the local version", async () => {
    const link = { id: "pl", externalProjectId: "5001", requestId: "r1", projectId: "p1", clientId: "c1", name: "Synthetic project", stage: "Planning",
      syncState: "pending_review", flags: ["remote_changed_after_acceptance"], externalDueDate: "2027-01-13", languages: "English", ticketCount: 0, revision: 5,
      ticketIds: [], pendingTicketIds: [], outbound: null,
      reviewChanges: [{ field: "hs_target_due_date", before: "2027-01-06T00:00:00Z", after: "2027-01-13T00:00:00Z" }, { field: "hs_description", before: null, after: "New brief" }] };
    const summary = { mode: "readonly_poll", createEnabled: false, completedWriteback: false, actions: ["sync", "bind"], links: [], projectLinks: [link] } as unknown as import("../lib/hubspot-contract.ts").HubSpotPlatformSummary;
    await render(React.createElement(P.HubSpotProjectLinks, { summary, project: { id: "p1", client_id: "c1", pm_email: "pm@example.test" }, languages: [], locale: "zh", refresh: () => {}, accountEmail: "pm@example.test" }));
    const list = document.querySelector(".hs-review-changes");
    assert.ok(list, "the changed fields are listed");
    assert.match(list!.textContent ?? "", /截止日期2027-01-06 → 2027-01-13/);
    assert.match(list!.textContent ?? "", /项目描述（空） → New brief/);
    assert.match(text(), /已核对，保留本地内容并继续同步/);
  });
});

describe("plan v3 · completing staged Projects, company review and company settings", () => {
  type PL = import("../lib/hubspot-contract.ts").HubSpotProjectLinkSummary;
  const staged = (patch: Partial<PL> = {}): PL => ({ id: "pl1", externalProjectId: "931200000102", requestId: null, projectId: null, clientId: null, name: "Harbor Dental intro",
    stage: "Planning", syncState: "staging", flags: ["missing_company", "missing_due_date"], externalDueDate: null, languages: "English", ticketCount: 0, revision: 3,
    ticketIds: [], pendingTicketIds: [], outbound: null, companyId: "24019977031", companyName: "Harbor Dental Group", plannedDueDate: null, clientSource: null,
    intake: { situation: "both", knownClientId: null, salesEmail: null, suggestedSalesEmail: "sunny@example.test", needsDue: false, canComplete: true, canRemember: true, shared: false }, ...patch }) as PL;
  const panelSummary = (links: PL[]) => ({ mode: "controlled_bidirectional", createEnabled: false, completedWriteback: false, actions: ["sync", "bind"], links: [],
    projectLinks: links, serverBusinessDate: "2026-12-09" }) as unknown as import("../lib/hubspot-contract.ts").HubSpotPlatformSummary;
  const clients = [
    { id: "c-fitmi", name: "FITMI", legal_name: "FITMI Pte Ltd", owner_email: "sunny@example.test", owner_name: "Sunny He", status: "Active" },
    { id: "c-md", name: "MDLand", legal_name: "MDLand Holdings", owner_email: "georges@example.test", owner_name: "Georges Yip", status: "Active" },
    { id: "c-harbor", name: "Harbor Dental", legal_name: "", owner_email: "sunny@example.test", owner_name: "Sunny He", status: "Active" },
  ];
  const salesOwners = [{ email: "sunny@example.test", name: "Sunny He" }, { email: "georges@example.test", name: "Georges Yip" }];
  const company = (patch: Partial<import("../app/HubSpotPanels.tsx").HubSpotCompanySetting>) => ({ companyId: "1", companyName: null, kind: "customer", clientId: "c-fitmi",
    outboundPrimary: false, source: "settings", revision: 1, editable: true, ...patch });
  const radio = (value: string) => document.querySelector<HTMLInputElement>(`input[type=radio][value="${value}"]`);
  const choice = (label: RegExp) => [...document.querySelectorAll("label")].find(item => label.test(item.textContent ?? ""))?.querySelector<HTMLInputElement>("input[type=radio]");
  async function check(input: HTMLInputElement | null | undefined) { assert.ok(input, "missing radio"); await React.act(async () => input!.click()); await flush(); }
  const panel = (links: PL[], extra: Row = {}) => intake({ summary: panelSummary(links), clients, locale: "zh", refresh: () => {}, showStaging: true,
    salesOwners, canCreateCustomer: true, ...extra });

  it("matches customers by name or legal name in both directions and word by word", () => {
    const harbor = { name: "Harbor Dental", legal_name: "Harbor Dental Group Pte. Ltd." };
    assert.equal(P.hubspotCustomerMatches(harbor, ""), true);
    assert.equal(P.hubspotCustomerMatches(harbor, "HARBOR"), true);
    assert.equal(P.hubspotCustomerMatches(harbor, "Harbor Dental Group (Singapore)"), true, "the query may contain the name");
    assert.equal(P.hubspotCustomerMatches(harbor, "dental harbor"), true);
    assert.equal(P.hubspotCustomerMatches(harbor, "fitmi"), false);
  });

  it("starts with an empty search, drops a choice the new search hides with its remember option, and names the refusal", async () => {
    routes["GET /api/integrations/hubspot/companies"] = () => ({ status: 200, body: { connectionMode: "controlled_bidirectional",
      companies: [company({ companyId: "24019977001", companyName: "FITMI Pte Ltd", outboundPrimary: true })] } });
    routes["POST /api/integrations/hubspot/project-links/pl1/complete"] = () => ({ status: 409, body: { error: "The HubSpot Project cannot go to the PM pool yet: missing_owner.", code: "HUBSPOT_INTAKE_BLOCKED" } });
    await render(panel([staged()]));
    assert.match(text(), /Harbor Dental Group未关联 AIGC 客户/);
    await click("补齐项目资料");
    const search = dialog()!.querySelector<HTMLInputElement>("input[type=search]")!;
    assert.equal(search.value, "", "the search box starts empty");
    assert.ok(radio("c-fitmi") && radio("c-md") && radio("c-harbor"));
    await setValue(search, "harbor dental group pte ltd");
    assert.equal(radio("c-fitmi"), null);
    await check(radio("c-harbor"));
    assert.match(text(), /已选：Harbor Dental/);
    await check(choice(/HubSpot 公司「Harbor Dental Group」今后的项目均归属该客户/));
    await setValue(search, "fitmi");
    assert.match(text(), /已选：未选择/);
    assert.equal(choice(/仅适用于本项目/)!.checked, true, "the remember option is cleared with the hidden choice");
    await check(radio("c-fitmi"));
    assert.match(text(), /该客户已有公司 FITMI Pte Ltd，AIGC 建单仍默认使用 FITMI Pte Ltd/);
    assert.match(text(), /客户要求交付日HubSpot 未提供/, "both dates are shown side by side");
    const date = dialog()!.querySelector<HTMLInputElement>("input[type=date]")!;
    assert.equal(date.min, "2026-12-09"); assert.equal(date.max, "2028-12-09");
    await setValue(date, "2026-12-28");
    assert.match(text(), /即将提交：客户 FITMI · 负责销售 Sunny He · 计划交付日 2026-12-28 · 仅适用于本项目/);
    await click("提交到 PM 待受理");
    const posted = calls.find(call => call.method === "POST")!;
    assert.deepEqual(posted.body, { revision: 3, client: { mode: "existing", clientId: "c-fitmi" }, plannedDueDate: "2026-12-28" });
    assert.match(text(), /该客户的负责销售账号已停用或未指定，请客户管理员更换/);
    assert.ok(dialog(), "the dialog stays open after a refusal");
    assertHygiene("completion refusal");
  });

  it("creates a new customer for customer managers and remembers the company when chosen", async () => {
    routes["GET /api/integrations/hubspot/companies"] = () => ({ status: 200, body: { companies: [] } });
    routes["POST /api/integrations/hubspot/project-links/pl1/complete"] = () => ({ status: 200, body: { requestId: "r9" } });
    let refreshed = 0;
    await render(panel([staged()], { refresh: () => { refreshed += 1; } }));
    await click("补齐项目资料");
    await click("新建客户");
    const inputs = [...dialog()!.querySelectorAll<HTMLInputElement>(".hs-form input:not([type])")];
    assert.deepEqual(inputs.map(input => input.value), ["Harbor Dental Group", "Harbor Dental Group"], "name and legal name start from the HubSpot company");
    const selects = [...dialog()!.querySelectorAll<HTMLSelectElement>("select")];
    assert.equal(selects[0].value, "sunny@example.test", "the HubSpot owner's sales account is preselected");
    assert.deepEqual([selects[1].value, selects[2].value], ["", "Other"], "the region is chosen by hand; the industry starts at Other");
    assert.match(text(), /HubSpot 项目负责人对应的销售是 Sunny He，仅供参考/);
    await setValue(selects[1], "Singapore");
    await setValue(selects[2], "Healthcare");
    await setValue(dialog()!.querySelector<HTMLInputElement>("input[type=date]")!, "2026-12-28");
    await check(choice(/今后的项目均归属该客户/));
    assert.match(text(), /即将提交：客户 新建客户「Harbor Dental Group」 · 负责销售 Sunny He/);
    await click("提交到 PM 待受理");
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { revision: 3, scope: "remember", plannedDueDate: "2026-12-28",
      client: { mode: "new", name: "Harbor Dental Group", legalName: "Harbor Dental Group", salesEmail: "sunny@example.test", region: "Singapore", industry: "Healthcare" } });
    assert.equal(dialog(), null);
    assert.match(text(), /已进入 PM 待受理/);
    assert.equal(refreshed, 1);

    await render(panel([staged({ intake: { situation: "client", knownClientId: null, salesEmail: null, suggestedSalesEmail: null, needsDue: false, canComplete: true, canRemember: false, shared: true } })], { canCreateCustomer: false }));
    await click("确认客户归属");
    assert.equal(button("新建客户"), undefined, "only customer managers create customers");
    assert.match(text(), /该公司由多个个人客户共用，本次选择仅适用于本项目/);
    assert.equal(choice(/今后的项目均归属该客户/), undefined);
  });

  it("only asks for the planned date when the customer is already known", async () => {
    routes["POST /api/integrations/hubspot/project-links/pl1/complete"] = () => ({ status: 200, body: { requestId: "r9" } });
    await render(panel([staged({ flags: ["missing_due_date"], intake: { situation: "due", knownClientId: "c-fitmi", salesEmail: "sunny@example.test", suggestedSalesEmail: null, needsDue: true, canComplete: true, canRemember: false, shared: false } })]));
    // The matched customer names the row; its HubSpot company, named differently, is beneath.
    assert.equal(document.querySelector(".hs-queue-waiting tbody td:nth-child(2)")!.textContent, "FITMIHubSpot：Harbor Dental Group");
    await click("填写计划交付日");
    assert.equal(dialog()!.querySelector("input[type=search]"), null, "no customer step");
    assert.match(dialog()!.textContent ?? "", /客户FITMI/); assert.match(dialog()!.textContent ?? "", /负责销售Sunny He/);
    await setValue(dialog()!.querySelector<HTMLInputElement>("input[type=date]")!, "2026-12-20");
    await click("提交到 PM 待受理");
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { revision: 3, client: { mode: "keep" }, plannedDueDate: "2026-12-20" });
  });

  it("a Project made by hand under the Deseret company waits for an explicit confirmation as Deseret Book", async () => {
    routes["POST /api/integrations/hubspot/project-links/pl1/complete"] = () => ({ status: 200, body: { requestId: "r9" } });
    for (const needsDue of [false, true]) {
      calls.length = 0;
      await render(panel([staged({ flags: needsDue ? ["deseret_confirm_required", "missing_due_date"] : ["deseret_confirm_required"], externalDueDate: needsDue ? null : "2026-12-20",
        intake: { situation: "deseret", knownClientId: "c-fitmi", salesEmail: "sunny@example.test", suggestedSalesEmail: null, needsDue, canComplete: true, canRemember: false, shared: false } })]));
      // The list carries the short tag only; the full check is in the confirmation dialog.
      assert.match(text(), /非系统推送 · 待确认/);
      assert.doesNotMatch(text(), /提交前请确认该图书未经系统自动推送/);
      assert.doesNotMatch(text(), /缺少客户映射|未关联 AIGC 客户/, "no contradicting customer labels");
      // The row names the action briefly; the dialog keeps the full title.
      await click("确认归入 Deseret");
      assert.match(dialog()!.textContent ?? "", /^确认归入 Deseret Book/);
      assert.equal(dialog()!.querySelector("input[type=search]"), null, "the customer is fixed, never chosen");
      assert.match(dialog()!.textContent ?? "", /Deseret 手动建单：提交前请确认该图书未经系统自动推送/);
      assert.equal(Boolean(dialog()!.querySelector("input[type=date]")), needsDue);
      if (needsDue) await setValue(dialog()!.querySelector<HTMLInputElement>("input[type=date]")!, "2026-12-28");
      await click("提交到 PM 待受理");
      assert.deepEqual(calls.find(call => call.method === "POST")!.body, { revision: 3, client: { mode: "keep" }, ...(needsDue ? { plannedDueDate: "2026-12-28" } : {}) });
    }
  });

  it("explains every staged reason AIGC cannot complete", async () => {
    const other = { situation: "other", knownClientId: null, salesEmail: null, suggestedSalesEmail: null, needsDue: false, canComplete: false, canRemember: false, shared: false } as const;
    await render(panel([
      staged({ id: "a", name: "Locked", flags: ["customer_locked"], intake: other }),
      staged({ id: "b", name: "Legacy", flags: ["legacy_ticket_intake"], intake: other }),
      staged({ id: "c", name: "No company", companyId: null, flags: ["missing_company"], intake: other }),
      staged({ id: "d", name: "Hold", stage: "On Hold", flags: ["external_hold"], intake: other }),
      staged({ id: "e", name: "Sales", flags: ["missing_owner"], intake: { ...other, situation: "sales", knownClientId: "c-md" } }),
    ]));
    for (const reason of [/该客户正在删除，请在删除完成或撤销后处理/, /该项目的工单已按原流程受理，不再生成需求/, /请在 HubSpot 为项目设置主公司/,
      /HubSpot 阶段恢复为规划中或执行中后自动处理/, /待客户管理员指定负责销售/]) assert.match(text(), reason);
    // 2026-12-10: every staged row can be set aside; there is still nothing else to press.
    assert.equal(document.querySelectorAll(".hs-staging tbody button:not(.hs-quiet-button)").length, 0);
    assert.equal(document.querySelectorAll(".hs-staging tbody button.hs-quiet-button").length, 5);
  });

  it("names each row by customer or company; a HubSpot ID is shown only where a name is missing or repeated", async () => {
    const both = staged().intake!;
    const known = { ...both, situation: "due" as const, knownClientId: "c-fitmi", needsDue: true, canRemember: false };
    await render(panel([
      staged({ id: "a", externalProjectId: "9001", name: "Spring film", companyId: "22", companyName: null, intake: known }),
      staged({ id: "b", externalProjectId: "9002", name: "Clinic intro", companyId: "77", companyName: "Harbor Dental Group" }),
      staged({ id: "c", externalProjectId: "9003", name: "Wedding film", companyId: "3415", companyName: "Individual", intake: { ...both, shared: true, canRemember: false } }),
      staged({ id: "d", externalProjectId: "9004", name: "Clinic intro", companyId: "88", companyName: null }),
      staged({ id: "e", externalProjectId: "9005", name: "Brand film", companyId: "23", companyName: "fitmi", intake: known }),
      staged({ id: "f", externalProjectId: "9006", name: null, stage: "On Hold", flags: ["external_hold"], companyId: "23", companyName: null, intake: { ...both, situation: "other", canComplete: false, canRemember: false } }),
    ]));
    assert.deepEqual([...document.querySelectorAll(".hs-queue-waiting thead th")].slice(0, 2).map(item => item.textContent), ["项目", "客户 / 公司"]);
    const cells = Object.fromEntries([...document.querySelectorAll<HTMLTableRowElement>(".hs-queue-waiting tbody tr")].map(row =>
      [row.cells[0].querySelector("strong")!.title, [row.cells[0].textContent, row.cells[1].textContent, row.cells[1].querySelector(".hs-party")!.getAttribute("title")]]));
    assert.deepEqual(cells, {
      "HubSpot #9001": ["Spring film", "FITMI", "HubSpot 公司 #22"],
      // The same name twice: only these two rows show their HubSpot IDs.
      "HubSpot #9002": ["Clinic introHubSpot #9002", "Harbor Dental Group未关联 AIGC 客户", "HubSpot 公司 #77 · Harbor Dental Group"],
      "HubSpot #9003": ["Wedding film", "Individual共用公司", "HubSpot 公司 #3415 · Individual"],
      "HubSpot #9004": ["Clinic introHubSpot #9004", "公司 #88未关联 AIGC 客户", "HubSpot 公司 #88"],
      // The company is named like its customer: said once.
      "HubSpot #9005": ["Brand film", "FITMI", "HubSpot 公司 #23 · fitmi"],
      // No name, no customer told, no company name: the IDs are what there is. Nothing claims the customer is unmapped.
      "HubSpot #9006": ["未命名项目HubSpot #9006", "公司 #23", "HubSpot 公司 #23"],
    });
  });

  it("sets a staged Project aside with a required reason and restores it from the ignored view", async () => {
    const deseret = staged({ name: "额外宣传片", flags: ["deseret_confirm_required"], externalDueDate: "2026-12-20", companyId: "338487480054", companyName: "Deseret Book",
      intake: { situation: "deseret", knownClientId: "c-fitmi", salesEmail: "sunny@example.test", suggestedSalesEmail: null, needsDue: false, canComplete: true, canRemember: false, shared: false } });
    routes["POST /api/integrations/hubspot/project-links/pl1/dismiss"] = () => ({ status: 200, body: { linkId: "pl1", revision: 4, syncState: "history_only" } });
    let refreshed = 0;
    await render(panel([deseret], { refresh: () => { refreshed += 1; } }));
    const views = () => [...document.querySelectorAll<HTMLButtonElement>(".hs-queue-head .hs-segmented button")].map(item => [item.textContent, item.getAttribute("aria-pressed")]);
    assert.deepEqual(views(), [["待补齐 1", "true"], ["已忽略 0", "false"]]);
    assert.ok(button("确认归入 Deseret"), "the existing action stays");
    // 2026-12-11: the list names the Project and its customer; the HubSpot IDs are in the hover text and in the dialog.
    assert.doesNotMatch(document.querySelector(".hs-queue-waiting tbody")!.textContent ?? "", /931200000102|338487480054/);
    assert.equal(document.querySelector<HTMLElement>(".hs-queue-waiting tbody strong")!.title, "HubSpot #931200000102");
    await click("忽略");
    assert.match(dialog()!.textContent ?? "", /^忽略此项目额外宣传片 · HubSpot #931200000102/);
    assert.match(dialog()!.textContent ?? "", /只从 AIGC 待补齐列表移出，不会修改或删除 HubSpot 里的项目。/);
    const confirm = button("确认忽略", dialog()!)!;
    assert.equal(confirm.disabled, true);
    assert.match(dialog()!.textContent ?? "", /还需：填写原因/);
    const reason = dialog()!.querySelector<HTMLTextAreaElement>("textarea")!;
    assert.equal(reason.maxLength, 200);
    await setValue(reason, "   ");
    assert.equal(button("确认忽略", dialog()!)!.disabled, true, "blank text is not a reason");
    assert.equal(calls.length, 0);
    await setValue(reason, " 测试项目，线下处理 ");
    await click("确认忽略");
    assert.deepEqual(calls.map(call => [call.method, call.url, call.body]), [["POST", "/api/integrations/hubspot/project-links/pl1/dismiss", { revision: 3, reason: "测试项目，线下处理" }]]);
    assert.equal(dialog(), null);
    assert.equal(refreshed, 1);
    assert.match(text(), /“额外宣传片”已忽略，可在「已忽略」中恢复。/);
    assertHygiene("dismiss dialog");

    // After the refresh the Project is under "已忽略" only, with its reason, and can be put back.
    calls = [];
    routes["POST /api/integrations/hubspot/project-links/pl1/restore"] = () => ({ status: 200, body: { linkId: "pl1", revision: 5, syncState: "staging", listed: true } });
    const ignored = staged({ name: "额外宣传片", syncState: "history_only", revision: 4, flags: ["deseret_confirm_required", "dismissed_in_aigc"], companyId: "338487480054", companyName: "Deseret Book",
      intake: undefined, dismissed: { reason: "测试项目，线下处理", by: "pm@example.test", at: "2026-12-10T04:00:00.000Z" } });
    await render(panel([ignored], { refresh: () => { refreshed += 1; } }));
    assert.deepEqual(views(), [["待补齐 0", "true"], ["已忽略 1", "false"]]);
    assert.match(text(), /没有待补齐的 HubSpot 项目。/);
    assert.equal(button("忽略"), undefined, "an ignored Project is not offered again");
    await click(/^已忽略/);
    assert.deepEqual(views().map(view => view[1]), ["false", "true"]);
    const ignoredRow = document.querySelector<HTMLTableRowElement>(".hs-queue-ignored tbody tr")!;
    assert.deepEqual([...document.querySelectorAll(".hs-queue-ignored thead th")].map(item => item.textContent), ["项目", "客户 / 公司", "原因", "处理"]);
    assert.deepEqual([ignoredRow.cells[0].textContent, ignoredRow.cells[1].textContent], ["额外宣传片", "Deseret Book"], "names only: no IDs in the row");
    assert.deepEqual([ignoredRow.cells[0].querySelector("strong")!.title, ignoredRow.cells[1].querySelector(".hs-party")!.getAttribute("title")], ["HubSpot #931200000102", "HubSpot 公司 #338487480054 · Deseret Book"]);
    assert.match(text(), /测试项目，线下处理pm@example\.test · 2026-12-10/);
    await click("恢复到待补齐");
    assert.deepEqual(calls.map(call => [call.method, call.url, call.body]), [["POST", "/api/integrations/hubspot/project-links/pl1/restore", { revision: 4 }]]);
    assert.equal(refreshed, 2);
    assert.match(text(), /“额外宣传片”已恢复到待补齐。/);
  });

  it("the page can choose the view (the status-bar entry opens the waiting list) and further ignored Projects load on demand", async () => {
    const ignoredRow = (n: number) => staged({ id: "ig" + n, externalProjectId: "9312000" + n, name: "旧片 " + n, syncState: "history_only", revision: 2, flags: ["dismissed_in_aigc"], intake: undefined,
      dismissed: { reason: "原因 " + n, by: "pm@example.test", at: "2026-12-10T04:00:00.000Z" } });
    const summary = { ...panelSummary([staged({ id: "w1" }), ignoredRow(1), ignoredRow(2)]), stagedCounts: { waiting: 1, dismissed: 4 } };
    const changes: string[] = [];
    const queue = (view: "waiting" | "ignored") => React.createElement(P.HubSpotStagedQueue, { summary, clients, locale: "zh", refresh: () => {}, view, onViewChange: (next: string) => { changes.push(next); } });
    await render(queue("ignored"));
    assert.match(text(), /旧片 1.*旧片 2/);
    assert.match(text(), /已显示 2 项，共 4 项。/);
    routes["GET /api/integrations/hubspot/project-links/dismissed"] = () => ({ status: 200, body: { links: [ignoredRow(3), ignoredRow(4)] } });
    await click("加载更多");
    assert.deepEqual(calls.map(call => [call.method, call.url]), [["GET", "/api/integrations/hubspot/project-links/dismissed"]]);
    assert.deepEqual([...document.querySelectorAll(".hs-queue-table tbody tr strong")].map(item => item.textContent), ["旧片 1", "旧片 2", "旧片 3", "旧片 4"]);
    assert.equal(button("加载更多"), undefined, "all four are listed, each with its way back");
    assert.equal(document.querySelectorAll(".hs-queue-table tbody tr button").length, 4);
    // Another PM restores "旧片 3" and sets "旧片 5" aside: the total, the first page and its last ID are all unchanged. When
    // the workspace is read anew, rows loaded under the earlier read are dropped (never shown stale) and nothing is fetched
    // behind the person's back; "Load more" is there again and brings the list as it is now.
    calls = [];
    const again = (value: unknown) => React.createElement(P.HubSpotStagedQueue, { summary: value as never, clients, locale: "zh", refresh: () => {}, view: "ignored", onViewChange: (next: string) => { changes.push(next); } });
    const reread = { ...summary };
    await React.act(async () => root.render(again(reread)));
    await flush();
    assert.equal(calls.length, 0);
    assert.deepEqual([...document.querySelectorAll(".hs-queue-table tbody tr strong")].map(item => item.textContent), ["旧片 1", "旧片 2"]);
    assert.match(text(), /已显示 2 项，共 4 项。/);
    // A failed page says so and offers a retry; it never hides behind an equal count.
    routes["GET /api/integrations/hubspot/project-links/dismissed"] = () => ({ status: 503, body: { error: "Ticket integration is unavailable." } });
    await click("加载更多");
    assert.ok(document.querySelector(".hs-more [role=alert]"), "the failure is shown");
    assert.deepEqual([...document.querySelectorAll(".hs-queue-table tbody tr strong")].map(item => item.textContent), ["旧片 1", "旧片 2"]);
    routes["GET /api/integrations/hubspot/project-links/dismissed"] = () => ({ status: 200, body: { links: [ignoredRow(4), ignoredRow(5)] } });
    await click("重试");
    assert.deepEqual([...document.querySelectorAll(".hs-queue-table tbody tr strong")].map(item => item.textContent), ["旧片 1", "旧片 2", "旧片 4", "旧片 5"]);
    assert.equal(document.querySelector(".hs-more"), null);
    assert.equal(calls.length, 2, "one request a click");
    // A page that brings nothing new ends the list for this read of the workspace: no further request for the same place.
    calls = [];
    routes["GET /api/integrations/hubspot/project-links/dismissed"] = () => ({ status: 200, body: { links: [] } });
    const atEnd = { ...summary, stagedCounts: { waiting: 1, dismissed: 9 } };
    await React.act(async () => root.render(again(atEnd)));
    await flush();
    await click("加载更多");
    assert.equal(button("加载更多"), undefined);
    assert.match(text(), /已显示全部 2 项。/);
    assert.equal(calls.length, 1);
    // The end that was reached is remembered across a look at the other view: no second request for the same place.
    const shownAs = (view: "waiting" | "ignored") => React.createElement(P.HubSpotStagedQueue, { summary: atEnd as never, clients, locale: "zh", refresh: () => {}, view, onViewChange: () => {} });
    await React.act(async () => root.render(shownAs("waiting")));
    await flush();
    assert.ok(button("补齐项目资料"));
    await React.act(async () => root.render(shownAs("ignored")));
    await flush();
    assert.equal(button("加载更多"), undefined);
    assert.match(text(), /已显示全部 2 项。/);
    assert.equal(calls.length, 1);
    // A page that arrives after the workspace was read anew continues a list that is no longer shown: it is dropped.
    let release!: () => void;
    const larger = { ...summary, stagedCounts: { waiting: 1, dismissed: 6 } };
    routes["GET /api/integrations/hubspot/project-links/dismissed"] = () => new Promise(resolve => { release = () => resolve({ status: 200, body: { links: [ignoredRow(3)] } }); });
    await React.act(async () => root.render(again(larger)));
    await flush();
    await React.act(async () => button("加载更多")!.click());
    await React.act(async () => root.render(again({ ...larger })));
    await React.act(async () => release());
    await flush();
    assert.deepEqual([...document.querySelectorAll(".hs-queue-table tbody tr strong")].map(item => item.textContent), ["旧片 1", "旧片 2"]);
    assert.ok(button("加载更多"), "and the way to load it again is there");
    // The page moves the view (as the status-bar entry does); the queue follows, and reports a click on its own control.
    await React.act(async () => root.render(queue("waiting")));
    await flush();
    assert.deepEqual([...document.querySelectorAll(".hs-queue-head .hs-segmented button")].map(item => item.getAttribute("aria-pressed")), ["true", "false"]);
    assert.ok(button("补齐项目资料"));
    await click(/^已忽略/);
    assert.deepEqual(changes, ["ignored"]);
    assert.equal(document.querySelector(".hs-queue")!.getAttribute("tabindex"), "-1", "the page can move the keyboard to the queue");
  });

  it("says so when a restored Project is closed in HubSpot, and when HubSpot cannot be read", async () => {
    const ignored = staged({ name: "旧片", syncState: "history_only", revision: 4, flags: ["dismissed_in_aigc"], intake: undefined, dismissed: { reason: "重复", by: "pm@example.test", at: "2026-12-10T04:00:00.000Z" } });
    routes["POST /api/integrations/hubspot/project-links/pl1/restore"] = () => ({ status: 503, body: { error: "HubSpot could not be read. Try again shortly.", code: "HUBSPOT_UNAVAILABLE" } });
    let refreshed = 0;
    await render(panel([ignored], { refresh: () => { refreshed += 1; } }));
    await click(/^已忽略/);
    await click("恢复到待补齐");
    assert.match(document.querySelector("[role=alert]")!.textContent ?? "", /暂时无法读取 HubSpot 数据，未能恢复项目。请稍后重试。/);
    assert.equal(refreshed, 0);
    routes["POST /api/integrations/hubspot/project-links/pl1/restore"] = () => ({ status: 200, body: { linkId: "pl1", revision: 5, syncState: "staging", listed: false } });
    await click("恢复到待补齐");
    assert.match(text(), /“旧片”已恢复。它在 HubSpot 已取消、完成或删除，所以不在待补齐显示；HubSpot 重新打开后会自动出现。/);
    assert.equal(refreshed, 1);
    // The workspace has not been read anew yet (a refresh can fail): the restored row is still there, but inert.
    const done = button("已恢复")!;
    assert.equal(done.disabled, true);
    const posts = calls.filter(call => call.method === "POST").length;
    await React.act(async () => done.click());
    await flush();
    assert.equal(calls.filter(call => call.method === "POST").length, posts, "no second restore");
    assert.equal(button("恢复到待补齐"), undefined);
    // Looking at the other view and coming back does not bring the button back either.
    await click(/^待补齐/);
    await click(/^已忽略/);
    assert.equal(button("已恢复")?.disabled, true);
    assert.equal(button("恢复到待补齐"), undefined);
    // The same Project set aside again (a new revision, a new reason) is a new row: it can be restored.
    const again = staged({ name: "旧片", syncState: "history_only", revision: 6, flags: ["dismissed_in_aigc"], intake: undefined, dismissed: { reason: "又忽略了", by: "pm2@example.test", at: "2026-12-11T04:00:00.000Z" } });
    await React.act(async () => root.render(panel([again], { refresh: () => { refreshed += 1; } })));
    await flush();
    assert.match(text(), /又忽略了/);
    assert.equal(button("恢复到待补齐")?.disabled, false);
  });

  it("the dismiss dialog keeps the revision it was opened with, so a row that changed meanwhile is refused", async () => {
    let posted: Row | null = null;
    routes["POST /api/integrations/hubspot/project-links/pl1/dismiss"] = call => { posted = call.body; return { status: 409, body: { error: "The Ticket or local record changed. Reload and review.", code: "HUBSPOT_CONFLICT" } }; };
    await render(panel([staged({ revision: 3, name: "Harbor Dental intro" })]));
    await click("忽略");
    // The sync changes the row (new company, new revision) while the PM is still typing.
    await React.act(async () => root.render(panel([staged({ revision: 4, name: "Harbor Dental intro", companyId: "24019977099", companyName: "Another Company" })])));
    await flush();
    assert.ok(dialog(), "the dialog stays open");
    await setValue(dialog()!.querySelector<HTMLTextAreaElement>("textarea")!, "重复");
    await click("确认忽略");
    assert.deepEqual(posted, { revision: 3, reason: "重复" });
    assert.match(dialog()!.textContent ?? "", /HubSpot 或本地资料已变更，请刷新后重试。/);
  });

  it("keeps synced shared Projects out of both Project queues", () => {
    const shared = { ...staged({ clientId: "client-1", syncState: "synced", flags: [], intake: undefined }), bindingModel: "shared" as const };
    const queue = P.hubspotQueueView(panelSummary([shared]))!;
    assert.deepEqual([queue.staged, queue.dismissed], [[], []]);
  });

  it("groups bind candidates in staging and Tickets waiting for a Project in awaiting", () => {
    const candidate = link({ id: "a", syncState: "staging", flags: ["bind_candidate"] });
    const awaiting = link({ id: "b", syncState: "staging", flags: ["awaiting_project"] });
    const queue = P.hubspotQueueView({ ...panelSummary([]), links: [candidate, awaiting] })!;
    assert.deepEqual(queue.groups.staging, [candidate]);
    assert.deepEqual(queue.groups.awaiting, [awaiting]);
  });

  it("shows full counts, the status-bar reminder, and aligned action slots for rows without a main button", async () => {
    const other = { situation: "other", knownClientId: null, salesEmail: null, suggestedSalesEmail: null, needsDue: false, canComplete: false, canRemember: false, shared: false } as const;
    const links = [staged({ id: "a" }), staged({ id: "b", name: "Hold", stage: "On Hold", flags: ["external_hold"], intake: other })];
    let opened = 0;
    const summary = { ...panelSummary(links), stagedCounts: { waiting: 230, dismissed: 3 } };
    await render(React.createElement(React.Fragment, null,
      React.createElement(P.HubSpotIntakePanel, { summary, locale: "zh", refresh: () => {}, queue: { waiting: P.hubspotQueueView(summary)!.waiting, onOpen: () => { opened += 1; } } }),
      React.createElement(P.HubSpotStagedQueue, { summary, clients, locale: "zh", refresh: () => {} })));
    await click("230 项待补齐 · 查看");
    assert.equal(opened, 1);
    assert.equal(document.querySelectorAll(".hs-panel table").length, 0, "the status bar carries no table");
    assert.deepEqual([...document.querySelectorAll(".hs-queue-head .hs-segmented button")].map(item => item.textContent), ["待补齐 230", "已忽略 3"]);
    assert.match(text(), /此处显示前 2 项，共 230 项。/);
    const rows = [...document.querySelectorAll(".hs-queue-table tbody tr")];
    assert.deepEqual(rows.map(row => row.querySelectorAll(".hs-row-actions > *").length), [2, 2], "main slot + set aside, in every row");
    assert.deepEqual(rows.map(row => row.querySelector(".hs-row-main")!.textContent), ["补齐项目资料", "待 HubSpot 恢复"]);
    // A row that only waits shows a read-only pill, never bare text; "not handled" is a button in every row.
    assert.equal(rows[1].querySelector(".hs-row-main > .hs-pill.muted.hs-wait")?.tagName, "SPAN");
    assert.deepEqual(rows.map(row => row.querySelector<HTMLButtonElement>(".hs-row-actions > button.hs-quiet-button")?.textContent), ["忽略", "忽略"]);
    // The thing to do is the one solid button of its row.
    assert.equal(rows[0].querySelector(".hs-row-main > button")!.className, "primary-button hs-compact-button");
    assert.match(document.querySelector(".hs-queue-head > small")!.textContent ?? "", /^补齐后进入待受理$/);
    assert.equal(document.querySelector(".hs-queue-head .hs-view-switch")?.getAttribute("role"), "group");
    assert.match(rows[1].querySelector(".hs-queue-reason")!.textContent ?? "", /HubSpot 阶段恢复为规划中或执行中后自动处理/);
    // A staged row that already has a customer is not part of this queue (the counts do not count it, and it could not be
    // set aside): it is neither listed nor counted here.
    const owned = { ...panelSummary([staged({ id: "a" }), staged({ id: "z", clientId: "c-fitmi", name: "Has a customer" })]), stagedCounts: { waiting: 1, dismissed: 0 } };
    await render(React.createElement(P.HubSpotStagedQueue, { summary: owned, clients, locale: "zh", refresh: () => {} }));
    assert.deepEqual([P.hubspotQueueView(owned)!.staged.map(item => item.id), document.querySelectorAll(".hs-queue-table tbody tr").length], [["a"], 1]);
    assert.doesNotMatch(text(), /Has a customer/);
    // No reminder when nothing waits; sales never get one.
    await render(React.createElement(P.HubSpotIntakePanel, { summary, locale: "zh", refresh: () => {}, queue: { waiting: 0, onOpen: () => {} } }));
    assert.equal(button(/项待补齐 · 查看/), undefined);
  });

  it("keeps the dismiss dialog open and names the refusal when the Project changed meanwhile", async () => {
    routes["POST /api/integrations/hubspot/project-links/pl1/dismiss"] = () => ({ status: 409, body: { error: "The Ticket or local record changed. Reload and review.", code: "HUBSPOT_CONFLICT" } });
    await render(panel([staged()]));
    await click("忽略");
    await setValue(dialog()!.querySelector<HTMLTextAreaElement>("textarea")!, "重复");
    await click("确认忽略");
    assert.ok(dialog(), "the dialog stays open");
    assert.match(dialog()!.textContent ?? "", /没有忽略/);
    assert.match(dialog()!.textContent ?? "", /HubSpot 或本地资料已变更，请刷新后重试。/);
  });

  const review = (patch: Partial<NonNullable<PL["companyReview"]>> = {}) => ({ fromCompanyId: "24019977001", toCompanyId: "24019977010", fromCompanyName: null, toCompanyName: null, toKind: "customer" as const,
    toClientId: "c-md", sameCustomer: false, accepted: false, actions: ["restore_hubspot", "reassign_request"] as NonNullable<PL["companyReview"]>["actions"], ...patch });
  it("an accepted project with another customer's company can only be put back, after an in-form confirmation", async () => {
    routes["POST /api/integrations/hubspot/project-links/pl1/review"] = () => ({ status: 200, body: { action: "restore_hubspot" } });
    const link = staged({ requestId: "r1", projectId: "p1", clientId: "c-fitmi", syncState: "pending_review", flags: ["ownership_changed"], companyId: null, companyName: null, intake: undefined,
      companyReview: review({ accepted: true, actions: ["restore_hubspot"] }) });
    await render(React.createElement(P.HubSpotProjectLinks, { summary: panelSummary([link]), project: { id: "p1", project_owner_email: "pm@example.test" }, languages: [], clients,
      locale: "zh", refresh: () => {}, accountEmail: "pm@example.test" }));
    assert.match(text(), /属于另一客户「MDLand」/);
    assert.match(text(), /项目已受理，暂不支持转到其他客户，请联系管理员/);
    assert.equal(button(/已核对/), undefined, "no generic acknowledge for a company change");
    assert.equal(button(/改归/), undefined);
    await click("恢复原公司");
    assert.equal(calls.length, 0, "nothing is written before the confirmation");
    assert.match(text(), /将把 HubSpot 项目的主公司从「HubSpot 公司 #24019977010」恢复为「HubSpot 公司 #24019977001」/);
    await click("确认恢复原公司");
    assert.deepEqual(calls[0].body, { revision: 3, action: "restore_hubspot" });
    assert.match(text(), /已在 HubSpot 中恢复原公司，下次同步确认后将自动恢复同步/);
  });

  it("same-customer changes continue after review; a pending request moves to a chosen customer", async () => {
    routes["POST /api/integrations/hubspot/project-links/pl1/review"] = () => ({ status: 200, body: {} });
    const link = staged({ requestId: "r1", clientId: "c-fitmi", syncState: "pending_review", flags: ["ownership_changed"], companyId: null, companyName: null, intake: undefined,
      companyReview: review({ toClientId: "c-fitmi", sameCustomer: true, actions: ["accept_new_company", "restore_hubspot"] }) });
    const accept = (target: PL) => React.createElement(P.HubSpotAcceptanceScope, { locale: "zh", value: { scope: "", taskId: "" }, onChange: () => {},
      state: P.hubspotAcceptance(panelSummary([target]), { id: "r1", creation_mode: "hubspot_intake", status: "submitted" }, [["en-US"]], [], "zh"),
      acknowledge: { refresh: () => {}, clients, salesOwners, canCreateCustomer: false } });
    await render(accept(link));
    assert.match(text(), /两家公司均属于 FITMI/);
    // 2026-12-09 UI pass: under review the card shows the review only — no withheld "unknown" facts and no duplicate gate banner.
    assert.match(text(), /公司待核对/);
    assert.doesNotMatch(text(), /阶段未知|未填写，受理时核定|公司核对后才能受理/);
    assert.equal(document.querySelectorAll(".hs-review").length, 1);
    await click("已核对，继续同步");
    assert.deepEqual(calls[0].body, { revision: 3, action: "accept_new_company" });

    calls = [];
    await render(accept({ ...link, companyReview: review({ toKind: "none", toClientId: null }) } as PL));
    assert.match(text(), /该公司未对应固定的 AIGC 客户/);
    await click("改归客户…");
    assert.equal(button("改归所选客户")!.disabled, true);
    await check(radio("c-md"));
    await click("改归所选客户");
    assert.deepEqual(calls[0].body, { revision: 3, action: "reassign_request", client: { mode: "existing", clientId: "c-md" } });

    calls = [];
    routes["POST /api/integrations/hubspot/project-links/pl1/review"] = () => ({ status: 409, body: { error: "The project is already accepted.", code: "HUBSPOT_PROJECT_ACCEPTED" } });
    await render(accept({ ...link, companyReview: review() } as PL));
    await click("改归 MDLand");
    await click("确认改归 MDLand");
    assert.deepEqual(calls[0].body, { revision: 3, action: "reassign_request", client: { mode: "keep" } });
    assert.match(text(), /项目已受理，暂不支持转到其他客户，请联系管理员/);
  });

  it("maps refusals to business wording", () => {
    assert.match(P.hubspotIntakeErrorText("zh", { status: 409, message: "x", code: "HUBSPOT_CONFLICT" }), /HubSpot 或本地资料已变更，请刷新后重试/);
    assert.match(P.hubspotIntakeErrorText("zh", { status: 409, message: "x", code: "CUSTOMER_DUPLICATE" }), /已有同名客户/);
    assert.match(P.hubspotIntakeErrorText("en", { status: 409, message: "The HubSpot Project cannot go to the PM pool yet: customer_locked, external_hold.", code: "HUBSPOT_INTAKE_BLOCKED" }), /cannot receive projects while deletion is in progress.*on hold/);
    assert.doesNotMatch(P.hubspotIntakeErrorText("zh", { status: 409, message: "x", code: "HUBSPOT_CONFLICT" }), /工单/);
  });

  it("lists HubSpot companies with their customers, defaults and locked rows, and changes them with revisions", async () => {
    const companies = [
      company({ companyId: "24019977001", companyName: "FITMI Pte Ltd", outboundPrimary: true, revision: 2 }),
      company({ companyId: "24019977002", companyName: "Victory Concept", revision: 4 }),
      company({ companyId: "341576835801", companyName: "Individual", kind: "shared", clientId: null, source: "env_import" }),
      company({ companyId: "24019977010", kind: "customer", clientId: "c-md", source: "env", revision: null, editable: false }),
      company({ companyId: "338487480054", companyName: "Deseret Book", kind: "deseret", clientId: "c-deseret", outboundPrimary: true, source: "deseret", revision: null, editable: false }),
    ];
    routes["GET /api/integrations/hubspot/companies"] = () => ({ status: 200, body: { connectionMode: "controlled_bidirectional", companies } });
    routes["POST /api/integrations/hubspot/companies"] = () => ({ status: 200, body: { companyId: "x", revision: 2 } });
    await render(React.createElement(P.HubSpotCompanySettingsDialog, { clients, locale: "zh", onClose: () => {} }));
    for (const expected of [/FITMI Pte Ltd/, /不固定，每个项目单独选/, /共用公司/, /系统对接/, /服务器配置（启动时自动导入）/, /MDLand/, /默认/, /共 5 家 · 普通 3 · 共用 1/]) assert.match(text(), expected);
    // Status chips stay compact: the stretched-to-column look came from a block display rule.
    assert.ok([...document.querySelectorAll(".hs-company-settings .hs-pill")].length >= 5);
    const rows = [...document.querySelectorAll(".hs-company-settings tbody tr")];
    const row = (id: string) => rows.find(item => (item.textContent ?? "").includes(`#${id}`))!;
    assert.match(row("338487480054").textContent ?? "", /不可修改/);
    assert.match(row("24019977010").textContent ?? "", /不可修改/);
    await click("设为默认", row("24019977002"));
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { op: "default", companyId: "24019977002", revision: 4 });

    calls = [];
    await click("删除", row("24019977002"));
    assert.equal(calls.length, 0, "deleting asks first, inside the row");
    await click("确认删除");
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { op: "delete", companyId: "24019977002", revision: 4 });

    calls = [];
    await click("添加对应");
    const card = document.querySelector<HTMLElement>(".hs-company-settings .hs-card")!;
    await setValue(card.querySelector<HTMLInputElement>("input[inputmode=numeric]")!, "555001");
    await setValue(card.querySelector<HTMLSelectElement>("select")!, "c-md");
    await click("保存", card);
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { op: "add", companyId: "555001", kind: "customer", clientId: "c-md" });
    assert.match(text(), /已添加对应/);

    // 2026-12-09: closing with a filled-in form asks first instead of silently dropping it.
    let closed = 0;
    await render(React.createElement(P.HubSpotCompanySettingsDialog, { clients, locale: "zh", onClose: () => { closed++; } }));
    await click("完成");
    assert.equal(closed, 1, "an untouched dialog closes at once");
    await render(React.createElement(P.HubSpotCompanySettingsDialog, { clients, locale: "zh", onClose: () => { closed++; } }));
    await click("添加对应");
    await click("完成");
    assert.equal(closed, 2, "an empty Add form is not unsaved");
    await render(React.createElement(P.HubSpotCompanySettingsDialog, { clients, locale: "zh", onClose: () => { closed++; } }));
    await click("添加对应");
    await setValue(document.querySelector<HTMLInputElement>(".hs-company-settings input[inputmode=numeric]")!, "341576835801");
    await click("完成");
    assert.equal(closed, 2, "a filled-in form asks first");
    assert.match(text(), /表单里还有没保存的内容/);
    await click("继续编辑");
    assert.doesNotMatch(text(), /表单里还有没保存的内容/);
    await click("完成");
    await click("放弃并关闭");
    assert.equal(closed, 3);

    routes["GET /api/integrations/hubspot/companies"] = () => ({ status: 403, body: { error: "Forbidden", code: "HUBSPOT_FORBIDDEN" } });
    await render(React.createElement(P.HubSpotCompanySettings, { clients, locale: "zh" }));
    assert.match(text(), /需要客户资料管理权限/);
  });

  it("names a company that was imported without a name when editing it", async () => {
    const companies = [company({ companyId: "24019977020", companyName: null, source: "env_import", revision: 3 }), company({ companyId: "24019977001", companyName: "FITMI Pte Ltd", revision: 2 })];
    routes["GET /api/integrations/hubspot/companies"] = () => ({ status: 200, body: { connectionMode: "controlled_bidirectional", companies } });
    routes["POST /api/integrations/hubspot/companies"] = () => ({ status: 200, body: { companyId: "24019977020", revision: 4 } });
    await render(React.createElement(P.HubSpotCompanySettings, { clients, locale: "zh" }));
    const row = (id: string) => [...document.querySelectorAll(".hs-company-settings tbody tr")].find(item => (item.textContent ?? "").includes(`#${id}`))!;
    assert.match(row("24019977020").textContent ?? "", /未记录名称/);
    await click("修改", row("24019977020"));
    const form = document.querySelector<HTMLElement>(".hs-settings-form")!;
    const name = [...form.querySelectorAll("label")].find(item => /公司名称（选填）/.test(item.textContent ?? ""))!.querySelector<HTMLInputElement>("input")!;
    assert.equal(name.value, "");
    assert.equal(form.querySelector("input[inputmode=numeric]"), null, "the company ID is not editable");
    await setValue(name, "  Harbor Dental Group  ");
    await click("保存", form);
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { op: "update", companyId: "24019977020", revision: 3, kind: "customer", clientId: "c-fitmi", companyName: "Harbor Dental Group" });
    // A name left as it is (or empty) is not sent, so the stored one stays.
    calls = [];
    await click("修改", row("24019977001"));
    const stored = [...document.querySelectorAll<HTMLInputElement>(".hs-settings-form input")].find(input => input.value === "FITMI Pte Ltd")!;
    await setValue(stored, "");
    await click("保存", document.querySelector<HTMLElement>(".hs-settings-form")!);
    assert.deepEqual(calls.find(call => call.method === "POST")!.body, { op: "update", companyId: "24019977001", revision: 2, kind: "customer", clientId: "c-fitmi" });
  });
});
