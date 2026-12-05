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

describe("touchpoint A · intake strip, sync and staging", () => {
  it("renders nothing when HubSpot is missing or switched off", async () => {
    await render(React.createElement(P.HubSpotIntakePanel, { summary: undefined, clients, locale: "zh", refresh: noop, showStaging: true }));
    assert.equal(text(), "");
    await render(React.createElement(P.HubSpotIntakePanel, { summary: summary({ mode: "off" }), clients, locale: "zh", refresh: noop, showStaging: true }));
    assert.equal(text(), "");
  });
  for (const locale of ["zh", "en"] as const) it(`shows the Policy B strip, staging details and empty state (${locale})`, async () => {
    const staging = link({ id: "stage-1", ticketId: "970000101", syncState: "staging", sourceLanguage: "Filipino / Tagalog", plannedQuantity: null,
      flags: ["unmapped_language", "missing_quantity", "past_due_date"], description: { original: null, text: "[系统按结构化字段拼装] 项目：x；服务：video_generation；风格：Educational", source: "structured_fallback" } });
    await render(React.createElement(P.HubSpotIntakePanel, { summary: summary({ links: [staging] }), clients, locale, refresh: noop, showStaging: true }));
    assert.match(text(), locale === "zh" ? /当前写回策略：仅最终交付写回 Completed（内部工序与返修零写入）/ : /Writeback policy: only final delivery writes Completed/);
    assert.match(text(), /HubSpot #970000101/);
    assert.match(text(), /Folio Atelier/);
    assert.match(text(), locale === "zh" ? /未映射语种.*片数待核定.*历史交期已保留/ : /Unmapped language.*Quantity to confirm.*Historical due date kept/);
    assert.match(text(), locale === "zh" ? /\[系统按结构化字段拼装\]/ : /\[Assembled from structured fields\]/);
    assert.match(text(), locale === "zh" ? /服务：视频制作；语种：菲律宾语 \/ 他加禄语.*片数：待核定/ : /Service: Video Production; Language: Filipino \/ Tagalog.*Quantity: to confirm/);
    assertHygiene(`staging ${locale}`);
    await render(React.createElement(P.HubSpotIntakePanel, { summary: summary(), clients, locale, refresh: noop, showStaging: true }));
    assert.match(text(), locale === "zh" ? /没有资料待补齐的工单/ : /No tickets are missing details/);
  });
  it("syncs with loading feedback, run id and refresh; surfaces rate limits", async () => {
    let refreshed = 0, release!: () => void;
    routes["POST /api/integrations/hubspot/sync"] = () => new Promise(resolve => { release = () => resolve({ status: 202, body: { runId: "4f2c9a1e-0000-4000-8000-000000000000" } }); });
    await render(React.createElement(P.HubSpotIntakePanel, { summary: summary(), clients, locale: "zh", refresh: () => { refreshed += 1; }, showStaging: false }));
    const sync = button("同步 HubSpot 工单")!;
    await React.act(async () => sync.click());
    assert.equal(button(/正在提交同步/)?.getAttribute("aria-busy"), "true");
    await React.act(async () => button(/正在提交同步/)!.click());
    assert.equal(calls.filter(call => call.url.endsWith("/sync")).length, 1, "busy button must not resubmit");
    await React.act(async () => release());
    await flush();
    assert.match(text(), /运行编号 4f2c9a1e/);
    assert.equal(refreshed, 1);
    assert.deepEqual(calls[0].body, {});
    routes["POST /api/integrations/hubspot/sync"] = () => ({ status: 429, body: { error: "Too many requests." } });
    await click("同步 HubSpot 工单");
    assert.match(document.querySelector("[role=alert]")!.textContent!, /请求过于频繁/);
  });
  it("hides staging for sales and the sync button without permission", async () => {
    await render(React.createElement(P.HubSpotIntakePanel, { summary: summary({ actions: [], links: [link({ syncState: "staging" })] }), clients, locale: "en", refresh: noop, showStaging: false }));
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
    await click("核对在途");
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
    const blocked = P.hubspotDeliveryContext(s2({ stage: "Rework" }), language, [language], "en");
    assert.deepEqual(P.hubspotDeliveryPayload(blocked, { status: "Accepted", date: "1999-01-01" }, "2026-12-05", "en"), { ok: true, payload: {} });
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
  it("hides the entry without bind permission and lists existing links", async () => {
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync"] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" }));
    assert.equal(text(), "");
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync"], links: [link({ projectId: "p1", languageProjectId: "lp-1", syncState: "history_only", stage: "Completed" })] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: "pm@example.test" }));
    assert.match(text(), /HubSpot #970000102.*Winter catalogue · English/);
    assert.equal(button("补绑历史 HubSpot 工单"), undefined);
  });
  it("looks up before confirming, resets on change and sends the confirmation ticket", async () => {
    routes["POST /api/integrations/hubspot/bind/lookup"] = () => ({ status: 200, body: lookupBody });
    routes["POST /api/integrations/hubspot/bind/confirm"] = () => ({ status: 200, body: { receiptId: "r", linkId: "l", linkRevision: 2, syncState: "history_only" } });
    let refreshed = 0;
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync", "bind"] }), project, languages: tasks, locale: "en", refresh: () => { refreshed += 1; }, accountEmail: "pm@example.test" }));
    await click("Link historical HubSpot ticket");
    assert.equal(button("Confirm link", dialog()!)!.disabled, true);
    assert.equal(button("Look up", dialog()!)!.disabled, true);
    assert.equal(dialog()!.querySelectorAll("input[type=radio]").length, 2, "terminated tasks are not offered");
    await React.act(async () => (dialog()!.querySelector("input[type=radio]") as HTMLInputElement).click());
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
    assert.match(dialog()!.querySelector("[role=alert]")!.textContent!, /墓碑复核/);
    const reason = [...dialog()!.querySelectorAll("input")].find(input => !input.getAttribute("inputmode") && input.type === "text")!;
    await setValue(reason, "Restored by agreement");
    await click("查询核对", dialog()!);
    assert.equal(calls.at(-1)!.body!.languageProjectId, "lp-1");
    assert.equal(calls.at(-1)!.body!.tombstoneOverrideReason, "Restored by agreement");
    assert.match(dialog()!.textContent!, /墓碑复核：以下别名曾被删除/);
    assertHygiene("bind zh");
    await render(React.createElement(P.HubSpotBindDialog, { summary: summary({ actions: ["bind"], links: [link({ projectId: "p1", languageProjectId: "lp-1" })] }), project, languages: tasks, locale: "zh", onClose: noop, onDone: noop }));
    const radios = [...dialog()!.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    assert.deepEqual(radios.map(radio => radio.disabled), [true, true]);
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
    assert.match(dialog()!.textContent!, /关联活跃工单；后续最终交付且客户已验收后可触发 Completed 结单写回/);
    assert.doesNotMatch(dialog()!.textContent!, /仅历史追溯/);
    await openBind(summary({ actions: ["bind"], mode: "readonly_poll", completedWriteback: false }), "en");
    await setValue(idInput(), "970009901");
    await click("Look up", dialog()!);
    assert.match(dialog()!.textContent!, /AIGC Video Production Pipeline/);
    assert.match(dialog()!.textContent!, /closing writeback is currently off so nothing writes now/);
    assert.doesNotMatch(dialog()!.textContent!, /History only; nothing is written back/);
    routes["POST /api/integrations/hubspot/bind/lookup"] = call => ({ status: 200, body: lookupFor(String(call.body!.ticketId), "Completed") });
    await openBind(summary({ actions: ["bind"], mode: "controlled_bidirectional", completedWriteback: true }));
    await setValue(idInput(), "970009901");
    await click("查询核对", dialog()!);
    assert.match(dialog()!.textContent!, /仅历史追溯，不写回/);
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
    await click("确认绑定", dialog()!);
    assert.equal(calls.some(call => call.url.endsWith("/bind/confirm")), false, "an expired check never confirms");
    assert.match(dialog()!.textContent!, /核对凭证已过期/);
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
    await render(React.createElement(P.HubSpotIntakePanel, { summary: summary({ links: [legacy] }), clients, locale: "en", refresh: noop, showStaging: true }));
    await React.act(async () => (document.querySelector("details summary") as HTMLElement).click());
    assertHygiene("legacy staging text");
  });

  it("[P1-6] the brief notice mentions Wasabi only for direct transfer", async () => {
    await render(React.createElement(P.HubSpotBriefNotice, { summary: summary(), locale: "zh", directTransfer: true }));
    assert.match(text(), /浏览器直传 Wasabi/);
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
    assert.equal(button("补绑历史 HubSpot 工单"), undefined);
    await render(React.createElement(P.HubSpotProjectLinks, { summary: summary({ actions: ["sync", "bind"] }), project, languages: tasks, locale: "zh", refresh: noop, accountEmail: owner }));
    assert.ok(button("补绑历史 HubSpot 工单"));
  });

  it("[#6] reconcile reports zero results and both actions lock double submits", async () => {
    let release!: () => void, reconcileResult: unknown = { reconciled: 0 };
    routes["GET /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: { items: [{ sequence: "7", operation: "patch", dispatchedMs: 1764900000000, resultCode: "UNCERTAIN", remoteObjectId: null }] } });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => ({ status: 200, body: reconcileResult });
    routes["POST /api/integrations/hubspot/links/link-1/uncertain/adjudicate"] = () => new Promise(resolve => { release = () => resolve({ status: 200, body: { receiptId: "r" } }); });
    await render(React.createElement(P.HubSpotLinkActions, { link: link({ actions: ["reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对在途");
    await click("只读对账", dialog()!);
    assert.match(dialog()!.textContent!, /未找到能证明写入已生效的证据/);
    reconcileResult = new Promise(() => {});
    routes["POST /api/integrations/hubspot/links/link-1/uncertain"] = () => new Promise(() => {});
    const reconcileButton = button("只读对账", dialog()!)!;
    const before = calls.filter(call => call.method === "POST").length;
    await React.act(async () => { reconcileButton.click(); reconcileButton.click(); });
    assert.equal(calls.filter(call => call.method === "POST").length, before + 1);

    await render(React.createElement(P.HubSpotLinkActions, { link: link({ actions: ["reconcile"] }), locale: "zh", refresh: noop }));
    await click("核对在途");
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
    await click("核对在途");
    assert.match(dialog()!.textContent!, /等待核对外部 Completed 回执/);
    const verifyBtn = button("只读对账", dialog()!)!;
    assert.equal(verifyBtn.disabled, false);
    await click("只读对账", dialog()!);
    assert.equal(calls.some(call => call.url.endsWith("/uncertain") && call.method === "POST"), true);
    assertHygiene("verify-receipt-reconcile");
  });

  it("exposes requests navigation only to PM and Sales when HubSpot is active", async () => {
    for (const access of ["project", "client", "production", "quality", "system"]) {
      assert.equal(P.hubspotRequestsNavEnabled(access, undefined), false);
      assert.equal(P.hubspotRequestsNavEnabled(access, summary({ mode: "off" })), false);
      const expected = access === "project" || access === "client";
      assert.equal(P.hubspotRequestsNavEnabled(access, summary({ mode: "readonly_poll" })), expected);
      assert.equal(P.hubspotRequestsNavEnabled(access, summary({ mode: "controlled_bidirectional" })), expected);
    }
    const source = (await import("node:fs")).readFileSync(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
    assert.match(source, /const requestsNavAvailable = hubspotRequestsNavEnabled\(account\.access, platform\?\.hubspot\)/);
    assert.match(source, /"requests"/);
  });

  it("maps HubSpot flags and audit events without generic fallback labels", async () => {
    const { eventLabel } = await import("../lib/business-locale.ts");
    assert.equal(P.hubspotFlagLabel("verify_completion_receipt", "zh"), "需核对外部结单回执");
    assert.equal(P.hubspotFlagLabel("historical_completion", "en"), "Historical completed ticket");
    assert.equal(eventLabel("hubspot.request.revise_submitted", "zh"), "修订 HubSpot 立项需求");
    assert.equal(eventLabel("hubspot.bind.confirm", "en"), "HubSpot link confirmed");
  });
});
