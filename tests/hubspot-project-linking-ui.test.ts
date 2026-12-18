// Many-to-one Spec round 7A (design §11.3–§11.5, §6.5; R1, R5, R11): choosing the HubSpot Project of an AIGC project in the
// project forms, the first-link confirmation, and what the project list shows. Real components, stubbed network; the
// server's record of attempts to link is stubbed by its rules (decision B, 2026-12-16).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import type { ComponentProps, ReactNode } from "react";

register("./support/tsx-load.mjs", import.meta.url);
type Row = Record<string, unknown>;
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis };
};
const { window } = new JSDOM('<!doctype html><html><body><div id="root" class="app-shell"></div></body></html>', { url: "https://aigc.example.test/?view=projects", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "Node", "Element", "Event", "CustomEvent",
  "MouseEvent", "KeyboardEvent", "FocusEvent", "FormData", "File", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage"])
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? window : (window as unknown as Row)[key] });
Object.assign(window.HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
  close(this: HTMLDialogElement) { this.removeAttribute("open"); },
});
(globalThis as Row).IS_REACT_ACT_ENVIRONMENT = true;

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let L: typeof import("../app/HubSpotProjectLinking.tsx");
let P: typeof import("../app/HubSpotPanels.tsx");
let CreateDialog: typeof import("../app/UnifiedProjectCreateDialog.tsx").default;
let Workspace: typeof import("../app/ProjectManagementWorkspace.tsx").default;
let lookups: typeof import("../lib/hubspot-project-links.ts");
let session: typeof import("../lib/tab-session.ts");
let root: import("react-dom/client").Root;
const realFetch = globalThis.fetch;
type Call = { url: string; query: string; method: string; body: Row | null };
type Reply = { status: number; body: unknown; /** Sent as it is, instead of `body`: an answer that cannot be read. */ raw?: string };
let calls: Call[] = [];
let routes: Record<string, (call: Call) => Reply | Promise<Reply>> = {};

before(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  L = await import("../app/HubSpotProjectLinking.tsx");
  P = await import("../app/HubSpotPanels.tsx");
  CreateDialog = (await import("../app/UnifiedProjectCreateDialog.tsx")).default;
  Workspace = (await import("../app/ProjectManagementWorkspace.tsx")).default;
  lookups = await import("../lib/hubspot-project-links.ts");
  session = await import("../lib/tab-session.ts");
  root = ReactDOM.createRoot(document.getElementById("root")!);
});
after(async () => { await React.act(async () => root.unmount()); globalThis.fetch = realFetch; window.close(); });
const flush = async (rounds = 4) => { for (let i = 0; i < rounds; i += 1) await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
/** Typing in the search box is read after a short pause. */
const settle = async () => { await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); }); await flush(); };
async function render(node: ReactNode) { await React.act(async () => root.render(null)); await React.act(async () => root.render(node)); await flush(); }
const text = (scope: ParentNode = document.body) => scope.textContent ?? "";
const button = (label: string | RegExp, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find(item => typeof label === "string" ? item.textContent?.trim() === label : label.test(item.textContent ?? ""));
async function click(label: string | RegExp, scope: ParentNode = document) { const target = button(label, scope); assert.ok(target, `missing button ${label}`); await React.act(async () => target.click()); await flush(); }
/** 2026-12-18 (layout B): the list's sales, priority, due-date and HubSpot filters sit behind 「更多筛选」. */
async function moreFilters() { const toggle = document.querySelector<HTMLButtonElement>(".pm-more-filters"); assert.ok(toggle, "missing more filters"); if (toggle.getAttribute("aria-expanded") !== "true") { await React.act(async () => toggle.click()); await flush(); } }
async function setValue(element: Element | null, value: string) {
  assert.ok(element, "missing field");
  const proto = element instanceof window.HTMLSelectElement ? window.HTMLSelectElement.prototype : element instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event(element instanceof window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  await flush();
}
async function key(element: Element, name: string) { await React.act(async () => { element.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); }); await flush(); }
async function toggle(element: Element | null | undefined) { assert.ok(element, "missing checkbox"); await React.act(async () => (element as HTMLInputElement).click()); await flush(); }

const api = "/api/integrations/hubspot/project-links";
const picker = () => document.querySelector<HTMLInputElement>('.hs-pl-field input[role="combobox"]');
const options = () => [...document.querySelectorAll<HTMLElement>('.hs-pl-field [role="option"]')];
const confirmDialog = () => document.querySelector<HTMLDialogElement>("dialog.hs-pl-confirm[open]");
const field = () => document.querySelector<HTMLElement>(".hs-pl-field");
/** Focus opens the list; a click does too when the box already has the focus (as after a closed dialog). */
async function openPicker() { const input = picker(); assert.ok(input, "missing picker"); await React.act(async () => { input.focus(); input.click(); }); await settle(); return input; }
async function choose(name: string | RegExp) {
  const option = options().find(item => typeof name === "string" ? text(item).includes(name) : name.test(text(item)));
  assert.ok(option, `missing candidate ${name}`);
  await React.act(async () => { option.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
  await flush();
}

const candidate = (extra: Row = {}) => ({
  id: "link-1", externalProjectId: "501000001", name: "Spring Campaign", stage: "Execution", serviceType: "Video Localisation", dueDate: null, ownerEmail: "owner@example.test",
  companyId: "9001", companyName: "Acme Ltd", clientId: "c1", clientName: "Acme", binding: "shared", aigcCreated: false, bindingCount: 2, ownBindingCount: 1, ticketCount: 3,
  syncState: "synced", flags: [], revision: 7, remoteModifiedMs: null, needsCompanyConfirmation: false, blocked: null, ...extra,
});
/** What the server gives for the Tickets a first link would leave alone (any 64 hex digits will do here). */
const digest = (n: number) => n.toString(16).padStart(64, "0");
const firstLink = (extra: Row = {}) => candidate({ id: "link-2", externalProjectId: "501000002", name: "Autumn Launch", binding: "unlinked", bindingCount: 0, ownBindingCount: 0, clientId: null, clientName: null,
  ticketCount: 7, ticketIds: ["7001", "7002", "7003", "7004", "7005", "7006", "7007"], baselineDigest: digest(7), revision: 3, ...extra });
type Summary = import("../lib/hubspot-contract.ts").HubSpotPlatformSummary;
const summary = (extra: Row = {}) => ({ mode: "controlled_bidirectional", completedWriteback: false, createEnabled: true, links: [], actions: ["bind"], projectLinks: [], sharedBinding: true, ...extra }) as unknown as Summary;
const projectLink = (extra: Row = {}) => ({ id: "link-1", externalProjectId: "501000001", requestId: null, projectId: null, clientId: "c1", name: "Spring Campaign", stage: "Execution", syncState: "synced",
  flags: [], externalDueDate: null, languages: null, ticketCount: 3, revision: 7, ticketIds: [], pendingTicketIds: [], outbound: null, bindingModel: "shared", boundProjects: [], bindingCount: 0, ...extra });
const clients = [{ id: "c1", name: "Acme", status: "Active", owner_email: "sales@example.test" }, { id: "c2", name: "Borealis", status: "Active", owner_email: "sales@example.test" }];
const listed = (list: Row[], truncated = false) => () => ({ status: 200, body: { candidates: list, truncated } });
const tomorrow = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

/** A page signed in afresh (Codex review 7; design §6.5, D06). */
function freshPage() {
  session.beginTabSignIn();
  session.confirmTabSession();
}

/* ---------- the server's record of attempts to link (design §6.5) ---------- */
// The page opens an attempt before it sends a link, sends the link for that attempt, and settles the attempt when the link
// is not answered. The stubbed server keeps attempts by the server's rules that the page relies on: a project's version
// (when its latest attempt was opened), one attempt holding a project at a time, an attempt sent again answered as it
// stands, a link for an attempt that has ended refused as ended, and voiding by a settling. A route a test sets wins.
type Op = { operationId: string; linkId: string; projectId: string; state: "open" | "linked" | "refused" | "voided"; openedMs: number; expiresMs: number; endedMs: number | null;
  /** Opened by this account. */ mine: boolean; /** The setting its link was sent with. */ autoTicket?: boolean };
let ops: Op[] = [];
/** What each project is linked to on the stubbed server. */
let serverLinks: Record<string, { linkId: string; autoTicket: boolean }> = {};
let clock = 1_800_000_000_000;
/** A project of its own: nothing of an earlier test or case is on the server for it. */
function freshServer() { ops = []; serverLinks = {}; }
const opsPath = `${api}/operations`;
const SETTLE = "POST settle";
const settlePattern = /^\/api\/integrations\/hubspot\/project-links\/operations\/([^/]+)\/settle$/;
const targets: Record<string, { externalProjectId: string; name: string }> = { "link-1": { externalProjectId: "501000001", name: "Spring Campaign" },
  "link-2": { externalProjectId: "501000002", name: "Autumn Launch" }, "link-9": { externalProjectId: "501000009", name: "Other" } };
const target = (linkId: string) => ({ linkId, ...targets[linkId] });
const opOf = (operationId: string) => ops.find(op => op.operationId === operationId);
const settled = (call: Call) => opOf(decodeURIComponent(settlePattern.exec(call.url)?.[1] ?? ""));
const latestOf = (projectId: string) => ops.filter(op => op.projectId === projectId).sort((a, b) => b.openedMs - a.openedMs)[0];
const versionOf = (projectId: string) => latestOf(projectId)?.openedMs ?? 0;
const holds = (op: Op | undefined) => Boolean(op && op.state === "open" && op.expiresMs > clock);
const end = (op: Op | undefined, state: Op["state"]) => { if (op?.state === "open") { op.state = state; op.endedMs = clock; } };
const openedAs = (op: Op) => ({ operationId: op.operationId, linkId: op.linkId, projectIds: [op.projectId], state: op.state, openedMs: op.openedMs, expiresMs: op.expiresMs });
/** An attempt opened elsewhere (another form, another page or another account), `at` after the clock. */
function opened(extra: Partial<Op> & { projectId: string }, at = 1): Op {
  const op: Op = { operationId: `op-elsewhere-${ops.length + 1}`.padEnd(12, "0"), linkId: "link-1", state: "open", openedMs: clock + at, expiresMs: clock + at + 600_000, endedMs: null, mine: true, ...extra };
  if (op.state !== "open" && op.endedMs === null) op.endedMs = op.openedMs + 1;
  ops.push(op);
  clock = Math.max(clock, op.openedMs, op.endedMs ?? 0) + 1;
  return op;
}
/** Opening an attempt (POST operations). */
function openAttempt(call: Call): Reply {
  const { operationId, linkId, projectIds, versions } = call.body as { operationId: string; linkId: string; projectIds: string[]; versions: Record<string, number> };
  const [projectId] = projectIds, same = opOf(operationId);
  if (same) return { status: 200, body: openedAs(same) };
  for (const op of ops) if (op.projectId === projectId && op.state === "open" && op.expiresMs <= clock) end(op, "voided");
  if (versions?.[projectId] !== versionOf(projectId)) return { status: 409, body: { error: "Superseded.", code: "HUBSPOT_LINK_SUPERSEDED" } };
  const holding = ops.find(op => op.projectId === projectId && holds(op));
  if (holding) return { status: 409, body: { error: "In progress.", code: "HUBSPOT_LINK_IN_PROGRESS", expiresMs: holding.expiresMs,
    ...(holding.mine ? { operation: { operationId: holding.operationId, ...target(holding.linkId) } } : {}) } };
  clock = Math.max(clock, versionOf(projectId)) + 1;
  const op: Op = { operationId, linkId, projectId, state: "open", openedMs: clock, expiresMs: clock + 600_000, endedMs: null, mine: true };
  ops.push(op);
  return { status: 200, body: openedAs(op) };
}
/** What the server says of a project (GET operations). */
function readAttempts(call: Call): Reply {
  const projectId = new URLSearchParams(call.query).get("projectId") ?? "", link = serverLinks[projectId], op = latestOf(projectId);
  return { status: 200, body: { projectId, version: versionOf(projectId), current: link ? { status: "linked", autoTicket: link.autoTicket, linkId: link.linkId } : { status: "unlinked" },
    operation: op ? { state: op.state, mine: op.mine, live: holds(op), expiresMs: op.expiresMs, endedMs: op.endedMs, ...(op.mine ? { operationId: op.operationId, target: target(op.linkId) } : {}) } : null } };
}
/** How a settled attempt stands, and what its project has now. */
const settledBody = (op: Op) => { const link = serverLinks[op.projectId];
  return { operationId: op.operationId, projectId: op.projectId, operationState: op.state, version: versionOf(op.projectId),
    current: !link ? { status: "unlinked" } : link.linkId === op.linkId ? { status: "linked", autoTicket: link.autoTicket } : { status: "elsewhere" }, target: target(op.linkId) }; };
/** Settling an attempt (POST operations/[id]/settle): voided if it is still open. */
function settleAttempt(call: Call): Reply {
  const op = settled(call);
  if (!op || !op.mine || op.projectId !== call.body?.projectId) return { status: 404, body: { error: "Not found.", code: "HUBSPOT_NOT_FOUND" } };
  end(op, "voided");
  return { status: 200, body: settledBody(op) };
}
/** A settling that finds the link the lost request made (`made`), or voids the attempt. `autoTicket`: the setting the link
 * has (by default the one it was sent with); `elsewhere`: the project was linked to another HubSpot Project meanwhile. */
const settledAs = (made: boolean, how: { autoTicket?: boolean; elsewhere?: boolean } = {}) => (call: Call): Reply => {
  const op = settled(call);
  if (!op) return { status: 404, body: { error: "Not found.", code: "HUBSPOT_NOT_FOUND" } };
  if (made && op.state === "open") { end(op, "linked"); serverLinks[op.projectId] = { linkId: op.linkId, autoTicket: how.autoTicket ?? op.autoTicket ?? true }; }
  end(op, "voided");
  if (how.elsewhere) serverLinks[op.projectId] = { linkId: "link-9", autoTicket: true };
  return { status: 200, body: settledBody(op) };
};
/** What a link's answer did on the server: made; refused with its reason; or, for no answer or a failure that says nothing,
 * left open (it may still be on its way). A link for an attempt that has ended by the time it is answered is refused as
 * ended. */
function linkAnswered(call: Call, result: Reply): Reply {
  const op = opOf(String(call.body?.operationId ?? ""));
  // A gateway's failure, or no answer, says nothing of the server.
  if (!op || result.status >= 500 || result.raw !== undefined) return result;
  if (op.state !== "open") return { status: 409, body: { error: "Ended.", code: "HUBSPOT_LINK_OPERATION_ENDED", operationState: op.state } };
  const body = result.body as Row | null, bound = Array.isArray(body?.bound) && body.bound.length === 1 && body.bound[0] && typeof body.bound[0] === "object" ? body.bound[0] as Row : null;
  if (result.status === 200 && bound?.projectId === op.projectId && typeof bound.autoTicket === "boolean") {
    end(op, "linked");
    serverLinks[op.projectId] = { linkId: op.linkId, autoTicket: bound.autoTicket };
  } else if (result.status >= 400 && typeof body?.code === "string") end(op, "refused");
  return result;
}
/** What the server says of one project's link to one HubSpot Project (GET bindings/[projectId]): a read that changes nothing. */
const readAs = (linked: boolean, extra: Row = {}) => (call: Call): Reply => ({ status: 200, body: { linkId: "link-1", projectId: call.url.split("/").at(-1), linked, ...(linked ? { autoTicket: true } : {}), ...extra } });
const opens = () => calls.filter(call => call.method === "POST" && call.url === opsPath);
const settlings = () => calls.filter(call => call.method === "POST" && settlePattern.test(call.url));
const binds = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/bindings"));
/** Where the attempt opened `n`-th (from 0) is settled. */
const settleOf = (n = 0) => `${opsPath}/${encodeURIComponent(String(opens()[n]?.body?.operationId))}/settle`;
/** A link as sent, without the attempt it is sent for, which must be one the page opened. */
const sentLink = (call: Call | undefined) => {
  assert.ok(call, "no link was sent");
  const { operationId, ...rest } = call.body ?? {};
  assert.ok(opens().some(open => open.body?.operationId === operationId), "the link is sent for an attempt the page opened");
  return rest;
};
/** An answer that comes when the test says. */
const later = <T,>() => { let release!: (value: T) => void, fail!: (cause: unknown) => void; const promise = new Promise<T>((resolve, reject) => { release = resolve; fail = reject; }); return { promise, release, fail }; };

beforeEach(() => {
  calls = [];
  routes = {};
  freshPage();
  freshServer();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, window.location.href);
    const call = { url: url.pathname, query: url.search, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) as Row : null };
    calls.push(call);
    const settling = call.method === "POST" && settlePattern.test(call.url), linking = call.method === "POST" && call.url.endsWith("/bindings");
    if (linking) { const op = opOf(String(call.body?.operationId ?? "")); if (op) op.autoTicket = Boolean(call.body?.autoTicket); }
    const handler = settling ? routes[SETTLE] ?? settleAttempt
      : routes[`${call.method} ${call.url}`] ?? (call.url === opsPath ? call.method === "POST" ? openAttempt : readAttempts : undefined);
    let result = handler ? await handler(call) : { status: 404, body: { error: "Not found" } };
    if (linking) result = linkAnswered(call, result);
    return new Response(result.raw ?? JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

describe("lookups: which HubSpot Project an AIGC project belongs to", () => {
  it("finds a one-to-one link by its project and a shared link by its linked projects", () => {
    const one = projectLink({ id: "x", projectId: "p1", bindingModel: "exclusive", boundProjects: undefined });
    const shared = projectLink({ id: "y", boundProjects: [{ projectId: "p2", autoTicket: false }, { projectId: "p3", autoTicket: true }] });
    const data = summary({ projectLinks: [one, shared] });
    assert.equal(lookups.hubspotProjectLinkFor(data, "p1")?.id, "x");
    assert.equal(lookups.hubspotProjectLinkFor(data, "p3")?.id, "y");
    assert.equal(lookups.hubspotProjectLinkFor(data, "p9"), null);
    assert.equal(lookups.hubspotProjectLinkFor(data, ""), null, "a shared row has no project of its own: an empty ID never matches it");
    assert.equal(lookups.hubspotProjectLinkFor(null, "p1"), null);
    assert.equal(lookups.hubspotProjectAutoTicket(shared, "p2"), false);
    assert.equal(lookups.hubspotProjectAutoTicket(shared, "p3"), true);
    assert.equal(lookups.hubspotProjectAutoTicket(one, "p1"), null);
  });
  it("counts the language versions a Ticket is due for the way the server does", () => {
    const languages = [{ id: "a", project_id: "p", status: "制作中" }, { id: "b", project_id: "p", status: "已交付" }, { id: "c", project_id: "p", status: "待分配" }, { id: "d", project_id: "other", status: "制作中" }];
    assert.equal(L.hubspotTicketDueCount(summary(), "p", languages), 2);
    assert.equal(L.hubspotTicketDueCount(summary({ links: [{ projectId: "p", languageProjectId: "a" }] }), "p", languages), 1);
    assert.equal(L.hubspotTicketDueCount(summary({ links: [{ projectId: "p", languageProjectId: null }] }), "p", languages), 0, "a whole-project Ticket covers every version");
  });
});

/* ---------- the new-project form ---------- */
type Created = { projectId: string; languageIds: string[]; requestId: string };
function createDialog({ hubspot = summary(), result = { projectId: "p-new", languageIds: [], requestId: "r-new" } as Created | null, locale = "zh" as "zh" | "en", mutate = undefined as (() => Promise<Row | null>) | undefined } = {}) {
  // Each form creates a project of its own: nothing of an earlier form is on the server for it.
  freshServer();
  const made: Record<string, string>[] = [], done: string[] = [], announced: [string, string | undefined][] = [], refreshed: number[] = [];
  const node = React.createElement(CreateDialog, {
    locale, clients, ownerName: (email: unknown) => String(email ?? ""), hubspot,
    // As the page's own action does: an answer, nothing (signed out), or an error that says whether it was refused.
    mutate: async (action: string, payload: Record<string, string>) => { made.push({ action, ...payload }); return mutate ? mutate() : result ? { ok: true, ...result } : null; },
    onClose: () => {}, onCreated: (message: string) => { done.push(message); },
    announce: (message: string, kind?: string) => { announced.push([message, kind]); }, refresh: () => { refreshed.push(1); },
  } as ComponentProps<typeof CreateDialog>);
  return { node, made, done, announced, refreshed };
}
const chooseCustomer = (id: string) => setValue(document.querySelector('select[name="clientId"]'), id);
/** Fill the three steps; videos are planned later, so no language version exists at creation unless the test says so. */
async function fillAndSubmit(documents: string[] = []) {
  await setValue(document.querySelector('input[name="name"]'), "Aurora");
  await setValue(document.querySelector('input[name="dueDate"]'), tomorrow);
  await click("下一步");
  await setValue(document.querySelector('textarea[name="requirements"]'), "Three short videos.");
  if (documents.length) {
    const file = document.querySelector<HTMLInputElement>('.project-form-dialog input[type="file"]')!;
    await React.act(async () => {
      Object.defineProperty(file, "files", { configurable: true, value: documents.map(name => new window.File(["brief"], name, { type: "text/plain" })) });
      file.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
  }
  await click("下一步");
  await toggle(document.querySelector(".project-planning-toggle input"));
  await click("确认创建项目");
  await flush(8);
}
const bindOk = (auto: boolean, extra: Row = {}) => (call: Call) => ({ status: 200, body: { linkId: "link-1", revision: Number(call.body?.revision) + 1, first: false, bound: [{ projectId: "p-new", autoTicket: auto }], baselineTicketIds: [], ...extra } });

describe("new project: 「所属 HubSpot 项目」", () => {
  it("shows nothing new while linking is not switched on for this account", async () => {
    const { node, made } = createDialog({ hubspot: summary({ sharedBinding: undefined }) });
    await render(node);
    await chooseCustomer("c1");
    assert.ok(!field());
    await fillAndSubmit();
    assert.equal(made.length, 1);
    assert.deepEqual(calls.filter(call => call.url.startsWith(api)), []);
  });

  it("waits for a customer, then lists that customer's Projects in two lines each", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate(), candidate({ id: "link-3", externalProjectId: "501000003", name: "Held Project", blocked: "on_hold", syncState: "pending_review" })], true);
    await render(createDialog().node);
    assert.equal(picker()!.disabled, true);
    assert.match(text(field()!), /所属 HubSpot 项目（选填）/);
    assert.match(text(field()!), /请先选择客户。/);
    assert.equal(calls.length, 0, "nothing is read before a customer is chosen");

    await chooseCustomer("c1");
    const input = await openPicker();
    assert.equal(input.disabled, false);
    assert.equal(input.getAttribute("aria-expanded"), "true");
    assert.deepEqual(calls.map(call => `${call.method} ${call.url}${call.query}`), [`GET ${api}/candidates?clientId=c1`]);
    const [first, held] = options();
    assert.match(text(first), /Spring Campaign/);
    assert.match(text(first), /执行中/);
    assert.match(text(first), /Video Localisation/);
    assert.match(text(first), /所有者：owner@example\.test/);
    assert.match(text(first), /已有工单 3 张/);
    assert.match(text(first), /已关联 2 个 AIGC 项目/);
    assert.equal(held.getAttribute("aria-disabled"), "true");
    assert.match(text(held), /待复核，暂不能关联/);
    assert.match(text(field()!), /项目较多，未全部列出。请输入名称关键字缩小范围，或输入 Project ID。/);
    assert.doesNotMatch(text(field()!), /绑定/);
  });

  it("keeps the option the arrow keys are on in view", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate(), candidate({ id: "link-3", externalProjectId: "501000003", name: "Winter Series" })]);
    const seen: string[] = [];
    const real = window.HTMLElement.prototype.scrollIntoView;
    window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) { if (this.getAttribute("role") === "option") seen.push(text(this)); };
    try {
      await render(createDialog().node);
      await chooseCustomer("c1");
      const input = await openPicker();
      seen.length = 0;
      await key(input, "ArrowDown");
      assert.equal(seen.length, 1);
      assert.match(seen[0], /Winter Series/);
    } finally { window.HTMLElement.prototype.scrollIntoView = real; }
  });

  it("is driven by the keyboard, and Escape closes the list without closing the form", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate(), candidate({ id: "link-4", externalProjectId: "501000004", name: "Winter Series" })]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await key(input, "Escape");
    assert.equal(input.getAttribute("aria-expanded"), "false");
    assert.ok(document.querySelector("dialog.project-form-dialog[open]"), "the form stays open");
    await key(input, "ArrowDown");
    assert.equal(input.getAttribute("aria-expanded"), "true");
    await settle();
    await key(input, "ArrowDown");
    assert.equal(input.getAttribute("aria-activedescendant"), options()[1].id);
    await key(input, "Enter");
    assert.match(text(field()!), /Winter Series/);
    assert.ok(!picker(), "the search box gives way to the chosen Project");
    assert.match(text(field()!), /项目创建后即关联。关联失败时项目仍会创建，可重新关联。/);
  });

  it("searches by name after a pause and says what to do when nothing matches", async () => {
    routes[`GET ${api}/candidates`] = call => ({ status: 200, body: { candidates: call.query.includes("q=") ? [] : [candidate()], truncated: false } });
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "nothing like it");
    await settle();
    assert.equal(calls.at(-1)!.query, "?clientId=c1&q=nothing%20like%20it");
    assert.match(text(field()!), /没有名称匹配的 HubSpot 项目。可输入 Project ID 直接读取。/);
  });

  it("says so when the customer has no Project in progress", async () => {
    routes[`GET ${api}/candidates`] = listed([]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    assert.match(text(field()!), /未找到该客户进行中的 HubSpot 项目。可输入 Project ID。/);
  });

  it("clears the chosen Project when the customer changes, and says that it did", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    assert.match(text(field()!), /Spring Campaign/);
    await chooseCustomer("c2");
    assert.doesNotMatch(text(field()!), /Spring Campaign/);
    assert.match(text(field()!), /已更换客户，所选的 HubSpot 项目已清空。/);
    assert.ok(picker(), "the search box is back");
    // The list of the previous customer is gone at once, not when the new one arrives.
    let release = () => {};
    routes[`GET ${api}/candidates`] = () => new Promise(resolve => { release = () => resolve({ status: 200, body: { candidates: [], truncated: false } }); });
    await chooseCustomer("c1");
    await chooseCustomer("c2");
    await React.act(async () => { picker()!.focus(); picker()!.click(); });
    await flush();
    assert.deepEqual(options(), [], "no candidate of the other customer is on screen while this one's are read");
    release();
    await settle();
  });

  // 2026-12-18 (Gemini review): the confirmation names each Ticket by its title and language where it may be told.
  it("names the Tickets of a first link by title, language and due date, and a hidden one by number only", async () => {
    routes[`GET ${api}/candidates`] = listed([firstLink({ ticketFacts: { "7001": { subject: "Thai cut", stage: "In Progress", language: "Thai", dueDate: "2027-01-07" }, "7002": { hidden: true } } })]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Autumn Launch");
    const items = [...confirmDialog()!.querySelectorAll(".hs-pl-tickets.is-named")[0].querySelectorAll("li")].map(item => item.textContent);
    assert.deepEqual(items.slice(0, 3), ["#7001Thai cut · 泰语 · 2027-01-07 截止", "#7002", "#7003"]);
  });

  it("asks before the first link, listing five of the Tickets already there and folding the rest", async () => {
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Autumn Launch");
    const dialog = confirmDialog();
    assert.ok(dialog, "the first link is confirmed in a dialog");
    assert.equal(dialog.querySelector("h2")?.textContent, "关联到「Autumn Launch」");
    assert.match(text(dialog), /该 HubSpot 项目下已有 7 张工单/);
    const lists = [...dialog.querySelectorAll(".hs-pl-tickets")];
    assert.deepEqual([...lists[0].querySelectorAll("li")].map(item => item.textContent), ["#7001", "#7002", "#7003", "#7004", "#7005"]);
    assert.equal(dialog.querySelector("details summary")?.textContent, "其余 2 张");
    assert.deepEqual([...dialog.querySelectorAll("details li")].map(item => item.textContent), ["#7006", "#7007"]);
    assert.match(text(dialog), /以上工单本次不作处理，也不会关联到本项目。如其中包含即将在本项目添加的视频，请勿在 AIGC 重复添加。/);
    assert.equal(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, true, "a new project starts with automatic Tickets on");
    assert.deepEqual([...dialog.querySelectorAll("footer button")].map(item => item.textContent), ["暂不关联", "确认关联"]);

    await click("暂不关联", dialog);
    assert.ok(!confirmDialog());
    assert.ok(picker(), "nothing was chosen");
    assert.doesNotMatch(text(field()!), /Autumn Launch/);

    // Escape (the dialog's cancel event) closes the confirmation only: the form behind it is not asked to close.
    let asked = 0;
    const realConfirm = window.confirm;
    window.confirm = () => { asked += 1; return true; };
    try {
      await openPicker();
      await choose("Autumn Launch");
      await React.act(async () => { confirmDialog()!.dispatchEvent(new window.Event("cancel", { cancelable: true })); });
      await flush();
      assert.ok(!confirmDialog());
      assert.equal(asked, 0, "the form was not asked whether to discard its input");
      assert.ok(document.querySelector("dialog.project-form-dialog[open]"), "the form stays open");
      assert.ok(picker(), "nothing was chosen");
    } finally { window.confirm = realConfirm; }

    await openPicker();
    await choose("Autumn Launch");
    await click("确认关联", confirmDialog()!);
    assert.ok(!confirmDialog());
    assert.match(text(field()!), /Autumn Launch/);
    assert.match(text(field()!), /首次关联：已有的 7 张工单不作处理。/);
    assert.deepEqual(calls.filter(call => call.method !== "GET"), [], "nothing is written until the project is created");
  });

  it("D06: an ID lookup must not open a ticket confirmation or fetch candidates for the next sign-in", async () => {
    const recording = later<Reply>();
    routes[`GET ${api}/candidates`] = listed([]);
    routes[`POST ${api}/ingest`] = () => recording.promise;
    await render(createDialog().node);
    await chooseCustomer("c1");
    await setValue(await openPicker(), "501000002");
    await settle();
    await click("从 HubSpot 读取 #501000002");
    freshPage();
    const count = calls.length;
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    recording.release({ status: 200, body: { linkId: "link-2" } });
    await flush(6);
    assert.deepEqual(calls.slice(count), []);
    assert.ok(!confirmDialog());
  });

  it("reads a Project by its ID from HubSpot and offers it", async () => {
    let recorded = false;
    routes[`GET ${api}/candidates`] = call => ({ status: 200, body: { candidates: recorded && call.query.includes("id=501000002") ? [firstLink()] : [], truncated: false } });
    routes[`POST ${api}/ingest`] = () => { recorded = true; return { status: 200, body: { linkId: "link-2" } }; };
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "501000002");
    await settle();
    assert.match(text(field()!), /台账里没有 Project #501000002。/);
    await click("从 HubSpot 读取 #501000002");
    await flush(6);
    assert.deepEqual(calls.find(call => call.method === "POST")?.body, { externalProjectId: "501000002" });
    assert.equal(confirmDialog()?.querySelector("h2")?.textContent, "关联到「Autumn Launch」");
  });

  it("explains under the field when the ID cannot be read, or is another customer's", async () => {
    routes[`GET ${api}/candidates`] = listed([]);
    routes[`POST ${api}/ingest`] = call => call.body?.externalProjectId === "501000009" ? { status: 404, body: { error: "Not found" } } : { status: 200, body: { linkId: "link-8" } };
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "501000009");
    await settle();
    await click("从 HubSpot 读取 #501000009");
    await flush(6);
    assert.match(field()!.querySelector('[role="alert"]')?.textContent ?? "", /读取不到可关联的 HubSpot Project #501000009。请核对 ID，并确认它处于规划中、执行中或审核中。/);
    await setValue(input, "501000008");
    await settle();
    await click("从 HubSpot 读取 #501000008");
    await flush(6);
    assert.match(field()!.querySelector('[role="alert"]')?.textContent ?? "", /HubSpot Project #501000008 不属于所选客户，不能关联到此客户的项目。/);
  });

  it("creates the project once, then links it in one request, with automatic Tickets on for the versions it was created with", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    // The form here plans its videos later, and the answer to the create is made up to name two language versions: this
    // checks what the form sends for the number it was given. That a real project's versions are counted the same by the
    // server is checked in the browser against MySQL (tests/hubspot-linking-uat-isolated.mjs, "from the form to the Tickets").
    const { node, made, done } = createDialog({ result: { projectId: "p-new", languageIds: ["l1", "l2"], requestId: "r-new" } });
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await fillAndSubmit();
    assert.deepEqual(made.map(item => item.action), ["project.create"]);
    const writes = calls.filter(call => call.method !== "GET");
    // The attempt is opened first, for the version a new project has (design §6.5); then the link is sent for it.
    assert.deepEqual(writes.map(call => `${call.method} ${call.url}`), [`POST ${opsPath}`, `POST ${api}/link-1/bindings`], "the switch is written with the link, never after it");
    const { operationId, ...opening } = writes[0].body!;
    assert.match(String(operationId), /^[A-Za-z0-9-]{8,64}$/);
    assert.deepEqual(opening, { linkId: "link-1", projectIds: ["p-new"], versions: { "p-new": 0 } });
    assert.deepEqual(writes[1].body, { operationId, revision: 7, projectIds: ["p-new"], autoTicket: true, confirmedCandidates: 2, firstLink: null });
    assert.equal(calls.at(-2)!.query, "?clientId=c1&id=501000001", "the Project is read again just before linking, by its ID");
    assert.deepEqual(done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"]);
  });

  it("leaves automatic Tickets off when the PM unticks them", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(false);
    const { node, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    const auto = [...field()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(item => /自动创建工单/.test(text(item.closest("label")!)));
    await toggle(auto);
    assert.match(text(field()!), /不自动创建工单。/);
    assert.doesNotMatch(text(field()!), /「HubSpot 项目」页/, "no pointing to a page that cannot change it yet (Codex review 4, F03)");
    await fillAndSubmit();
    assert.deepEqual(binds().map(sentLink), [{ revision: 7, projectIds: ["p-new"], autoTicket: false, firstLink: null }]);
    assert.equal(done.length, 1);
  });

  it("has the PM confirm a company that is not the customer's by the settings, and sends that confirmation", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate({ needsCompanyConfirmation: true, clientId: null, clientName: null })]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    const { node, made } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    const confirm = [...field()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(item => /确认 HubSpot 公司「Acme Ltd」属于客户「Acme」（必选）/.test(text(item.closest("label")!)));
    assert.ok(confirm?.required);
    await setValue(document.querySelector('input[name="name"]'), "Aurora");
    await setValue(document.querySelector('input[name="dueDate"]'), tomorrow);
    await click("下一步");
    assert.equal(document.querySelector('[data-form-step="0"]')!.hasAttribute("hidden"), false, "the form does not move on while the company is unconfirmed");
    await toggle(confirm);
    await fillAndSubmit();
    assert.equal(made.length, 1);
    assert.deepEqual(sentLink(binds()[0]), { revision: 7, projectIds: ["p-new"], confirmCompanyId: "9001", autoTicket: true, confirmedCandidates: 0, firstLink: null });
  });

  it("keeps the project when linking fails and retries only the link", async () => {
    let attempts = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => { attempts += 1; return attempts === 1 ? { status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } } : bindOk(true)(call); };
    const { node, made, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await fillAndSubmit();
    assert.deepEqual(done, [], "the form stays open");
    const alert = document.querySelector('.project-form-dialog [role="alert"]');
    assert.match(text(alert!), /项目已创建，但尚未关联到 HubSpot 项目。/);
    assert.match(text(alert!), /暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。/);
    assert.doesNotMatch(text(alert!), /HubSpot is unavailable|HUBSPOT_/, "the server's own words are not shown");
    assert.ok(button("重新关联"), "the form's main button retries the link");
    assert.ok(button("暂不关联，完成"));

    await click("重新关联");
    await flush(8);
    assert.equal(made.length, 1, "the project is not created again");
    assert.equal(attempts, 2);
    assert.deepEqual(done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"]);
  });

  // After a project is created the workspace may be read again from scratch, which takes the form away mid-link.
  it("still tells the PM how the link ended when the form was taken away while linking", async () => {
    for (const [answer, expected] of [
      [bindOk(true), ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。", "success"]],
      [() => ({ status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } }),
        ["项目已创建，但尚未关联到 HubSpot 项目。暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。可在项目列表中选择「更多 → 编辑项目」重新关联。", "error"]],
    ] as const) {
      let release = () => {};
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = call => new Promise(resolve => { release = () => resolve(answer(call)); });
      const { node, made, done, announced, refreshed } = createDialog();
      await render(node);
      await chooseCustomer("c1");
      await openPicker();
      await choose("Spring Campaign");
      await fillAndSubmit();
      assert.equal(made.length, 1);
      await React.act(async () => root.render(null));
      release();
      await flush(8);
      assert.deepEqual(done, [], "the form is gone: it reports nothing itself");
      assert.deepEqual(announced, [expected]);
      assert.equal(refreshed.length, 1, "the list is read again, to show the link");
    }
  });

  it("lets the PM finish without the link after a failure, leaving the project unlinked", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 409, body: { error: "On hold.", code: "HUBSPOT_PROJECT_ON_HOLD" } });
    const { node, made, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await fillAndSubmit();
    assert.match(text(document.querySelector('.project-form-dialog [role="alert"]')!), /该 HubSpot 项目正在等待复核，暂时不能关联新的项目。/);
    await click("暂不关联，完成");
    assert.equal(made.length, 1);
    assert.deepEqual(done, ["项目已创建，尚未关联 HubSpot 项目。"]);
  });

  it("retries a failed document upload without creating or linking again", async () => {
    let uploads = 0, binds = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => { binds += 1; return bindOk(true)(call); };
    routes["POST /api/request-documents"] = () => { uploads += 1; return uploads === 1 ? { status: 500, body: { ok: false, error: "Upload failed." } } : { status: 200, body: { ok: true, id: "doc-1" } }; };
    const { node, made, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await setValue(document.querySelector('input[name="name"]'), "Aurora");
    await setValue(document.querySelector('input[name="dueDate"]'), tomorrow);
    await click("下一步");
    await setValue(document.querySelector('textarea[name="requirements"]'), "Three short videos.");
    const file = document.querySelector<HTMLInputElement>('.project-form-dialog input[type="file"]')!;
    await React.act(async () => {
      Object.defineProperty(file, "files", { configurable: true, value: [new window.File(["brief"], "brief.txt", { type: "text/plain" })] });
      file.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await click("下一步");
    await toggle(document.querySelector(".project-planning-toggle input"));
    await click("确认创建项目");
    await flush(10);
    assert.deepEqual(done, []);
    assert.match(text(document.querySelector('.project-form-dialog [role="alert"]')!), /项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 0 份文档，1 份上传失败。/);
    await click("重试失败文档");
    await flush(10);
    assert.equal(made.length, 1, "the project is not created again");
    assert.equal(binds, 1, "the link is not made again");
    assert.equal(uploads, 2);
    assert.equal(done.length, 1);
  });

  // ---- Codex review 1 ----
  it("F05: sends what was confirmed for a first link, and asks again when the Tickets changed since", async () => {
    let attempts = 0;
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    routes[`POST ${api}/link-2/bindings`] = call => { attempts += 1; return attempts === 1
      ? { status: 409, body: { error: "Changed.", code: "HUBSPOT_BIND_FIRST_LINK_CHANGED", rejected: [], reasons: [], company: null,
          firstLink: { ticketCount: 9, ticketIds: ["7001", "7002", "7003", "7004", "7005", "7006", "7007", "7008"], ticketsElsewhere: 1, digest: digest(8) } } }
      : bindOk(true, { first: true, linkId: "link-2" })(call); };
    const { node, made, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Autumn Launch");
    await click("确认关联", confirmDialog()!);
    await fillAndSubmit();
    assert.equal(made.length, 1);
    const sent = () => binds().map(call => call.body?.firstLink);
    assert.deepEqual(sent(), [{ baselineCount: 7, digest: digest(7) }]);
    // The project exists; the confirmation comes back with what HubSpot has now.
    const dialog = confirmDialog();
    assert.ok(dialog, "the first link is confirmed again");
    assert.match(text(dialog), /该 HubSpot 项目的工单已变更，请重新确认。/);
    assert.match(text(dialog), /该 HubSpot 项目下已有 9 张工单/);
    assert.match(text(dialog), /其中 1 张属于 AIGC 的其他项目或需求，不在此列出。/);
    assert.equal(dialog.querySelector("details summary")?.textContent, "其余 3 张");
    await click("确认关联", dialog);
    assert.deepEqual(done, []);
    await click("重新关联");
    await flush(8);
    assert.equal(made.length, 1, "the project is not created again");
    assert.deepEqual(sent()[1], { baselineCount: 8, digest: digest(8) }, "what the server gave with the Tickets it showed");
    assert.equal(done.length, 1);
  });

  it("F05: a Project that had AIGC projects when it was chosen and has none now is confirmed as a first link before it is linked", async () => {
    let attempts = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => { attempts += 1; return attempts === 1
      ? { status: 409, body: { error: "Changed.", code: "HUBSPOT_BIND_FIRST_LINK_CHANGED", rejected: [], reasons: [], company: null, firstLink: { ticketCount: 2, ticketIds: ["7001", "7002"], ticketsElsewhere: 0, digest: digest(2) } } }
      : bindOk(true, { first: true, linkId: "link-2" })(call); };
    const { node, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    assert.ok(!confirmDialog(), "it has projects: nothing to confirm yet");
    await fillAndSubmit();
    const dialog = confirmDialog();
    assert.ok(dialog);
    assert.deepEqual([...dialog.querySelectorAll(".hs-pl-tickets li")].map(item => item.textContent), ["#7001", "#7002"]);
    // Leaving it: the project stays, unlinked.
    await click("暂不关联", dialog);
    assert.ok(!confirmDialog());
    assert.match(text(document.querySelector('.project-form-dialog [role="alert"]')!), /项目已创建，尚未关联 HubSpot 项目。/);
    assert.deepEqual(done, []);
    assert.equal(attempts, 1);
  });

  it("F01: Tickets of other AIGC projects are counted in the confirmation, never listed, and are not part of what is confirmed", async () => {
    routes[`GET ${api}/candidates`] = listed([firstLink({ ticketIds: ["7001", "7002", "7003", "7004", "7005"], ticketsElsewhere: 2 })]);
    routes[`POST ${api}/link-2/bindings`] = bindOk(true, { first: true, linkId: "link-2" });
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Autumn Launch");
    const dialog = confirmDialog()!;
    assert.match(text(dialog), /该 HubSpot 项目下已有 7 张工单/);
    assert.match(text(dialog), /其中 2 张属于 AIGC 的其他项目或需求，不在此列出。/);
    assert.ok(!dialog.querySelector("details"), "five can be named, and five are");
    await click("确认关联", dialog);
    assert.match(text(field()!), /首次关联：已有的 5 张工单不作处理。/);
    await fillAndSubmit();
    assert.deepEqual(binds()[0]?.body?.firstLink, { baselineCount: 5, digest: digest(7) });
  });

  // ---- Codex review 2: how a link ended is one of four things, and each is said as what it is (N06, N07, N08) ----
  const alreadyLinked = () => ({ status: 409, body: { error: "Refused.", code: "HUBSPOT_BIND_REFUSED", rejected: [{ projectId: "p-new", code: "ALREADY_LINKED" }], reasons: [], company: null } });
  const alertText = () => document.querySelector('.project-form-dialog [role="alert"]')?.textContent ?? "";
  const posts = () => calls.filter(call => call.method === "POST" && call.url.endsWith("/bindings")).length;
  const chosen = async (form: ReturnType<typeof createDialog>, name = "Spring Campaign") => { await render(form.node); await chooseCustomer("c1"); await openPicker(); await choose(name); };
  const takeAway = async () => { await React.act(async () => root.render(null)); await flush(); };
  const held = <T,>() => { let release!: (value: T) => void, fail!: (cause: unknown) => void; const promise = new Promise<T>((resolve, reject) => { release = resolve; fail = reject; }); return { promise, release, fail }; };
  const unknown = "项目已创建。网络异常或超时，暂时无法确认是否已关联到 HubSpot 项目「Spring Campaign」。请点击「重新核对」。";

  // ---- Codex review 3 (N07): a link that was not answered is settled, not looked for ----
  // Settling asks the server one thing about the attempt and gets one answer: the link is there, or the attempt is voided
  // and its link can no longer be written (design §6.5). Reading "this project's link to this Project" changes nothing,
  // and is what is asked after the server said that the project already has a link.
  const linkOf = `${api}/link-1/bindings/p-new`;
  const settles = settlings;
  const lost = () => { throw new Error("network"); };
  const ended = "项目已创建，但尚未关联到 HubSpot 项目。已核对：尚未关联到 HubSpot 项目「Spring Campaign」，此前未收到响应的关联请求已作废。";

  it("N07: when the answer to the link is lost, the request is settled at once, and a link that was made is a success", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = settledAs(true);
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"]);
    assert.equal(posts(), 1);
    assert.deepEqual(settles().map(call => [call.url, call.body]), [[settleOf(0), { projectId: "p-new" }]], "settled for the attempt the link was sent for");
  });

  it("N07: settled and not there: the request is ended, the form says so, and the PM links again or leaves it", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = settledAs(false);
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), ended);
    assert.ok(button("重新关联") && button("暂不关联，完成"), "it is known: the PM links again or leaves it");
    assert.ok(!button("重新核对"));
    assert.deepEqual(settles().map(call => [call.url, call.body]), [[settleOf(0), { projectId: "p-new" }]]);
    // Linking again makes it, with the revision the Project has now.
    routes[`GET ${api}/candidates`] = listed([candidate({ revision: 8 })]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    await click("重新关联");
    await flush(8);
    assert.equal(form.made.length, 1, "the project is not created again");
    assert.equal(calls.filter(call => call.method === "POST" && call.url.endsWith("/bindings")).at(-1)?.body?.revision, 8);
    assert.deepEqual(opens().map(call => (call.body?.versions as Row)["p-new"]), [0, ops[0].openedMs], "the next attempt goes on from the version the first one made (D03)");
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"]);
  });

  it("N07: when settling is not answered either, nobody knows: the form says exactly that, and cannot be finished as not linked", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), unknown);
    assert.ok(button("重新核对"), "the form's main button settles again");
    assert.ok(!button("重新关联") && !button("暂不关联，完成"), "unknown is not turned into not linked");
    assert.equal(field()!.querySelector<HTMLButtonElement>("[data-hs-pl-clear]")!.disabled, true, "the choice stays as it was sent");
    assert.match(text(field()!), /是否已关联尚未确认，请先重新核对。/);
    // Still not answered (a gateway error says nothing about the request): still unknown.
    routes[SETTLE] = () => ({ status: 502, body: null, raw: "<html>Bad gateway</html>" });
    await click("重新核对");
    await flush(8);
    assert.equal(alertText(), unknown);
    assert.ok(button("重新核对") && !button("重新关联"));
    // Answered: not there, and ended.
    routes[SETTLE] = settledAs(false);
    await click("重新核对");
    await flush(8);
    assert.equal(alertText(), ended);
    assert.ok(button("重新关联") && button("暂不关联，完成"));
    assert.equal(posts(), 1, "the link itself was sent once");
    assert.deepEqual(settles().map(call => [call.url, call.body]), Array.from({ length: 3 }, () => [settleOf(0), { projectId: "p-new" }]), "always for the attempt that was sent");
  });

  it("N07: \"this project already has a link\" is read, never settled: linked here, linked elsewhere, not linked, or not known", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = alreadyLinked;
    // The server says where: another HubSpot Project.
    routes[`GET ${linkOf}`] = readAs(false, { elsewhere: true });
    let form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.deepEqual(form.announced, [["项目已创建。本项目已关联到另一个 HubSpot 项目，没有关联到「Spring Campaign」。请在项目列表查看。", "error"]]);
    assert.deepEqual(form.done, [], "it stays on the page until it is read");
    // Which Project it is of cannot be read: said as that, and read again.
    routes[`GET ${linkOf}`] = lost;
    form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), "项目已创建。本项目已有 HubSpot 项目关联，但暂时无法核实是否为「Spring Campaign」。请点击「重新核对」。");
    assert.ok(button("重新核对") && !button("重新关联"));
    routes[`GET ${linkOf}`] = readAs(true);
    await click("重新核对");
    await flush(8);
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"]);
    // Read, and there is no link after all (it was taken off meanwhile): not linked, as checked.
    routes[`GET ${linkOf}`] = readAs(false);
    form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), "项目已创建，但尚未关联到 HubSpot 项目。已核对：尚未关联到 HubSpot 项目「Spring Campaign」。");
    // Nothing was sent that could still arrive: which link the project has is read, never settled. Each refused attempt is
    // only ended (voided where the server left it open), once.
    assert.deepEqual(settles().map(call => call.url), opens().map((_, n) => settleOf(n)));
    assert.equal(calls.filter(call => call.method === "GET" && call.url === linkOf).length, 4, "which link it is, read");
  });

  it("N06: a link that is found with another setting for automatic Tickets is reported with the setting it has, and never changed from here", async () => {
    for (const [post, how] of [[lost, "settled"], [alreadyLinked, "read"]] as const) {
      calls = [];
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = post;
      delete routes[`GET ${linkOf}`]; delete routes[SETTLE];
      if (how === "settled") routes[SETTLE] = settledAs(true, { autoTicket: false }); else routes[`GET ${linkOf}`] = readAs(true, { autoTicket: false });
      routes[`PATCH ${linkOf}`] = () => ({ status: 200, body: { autoTicket: true } });
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      // The attempt, the link, what settles or ends the attempt, and nothing after: the setting is never changed from here.
      assert.deepEqual(calls.filter(call => call.method !== "GET").map(call => call.url), [opsPath, `${api}/link-1/bindings`, settleOf(0)], how);
      assert.deepEqual(form.done, [], "a setting that is not as chosen is not a passing confirmation");
      // What it is, and nothing about a page that cannot change it yet.
      assert.deepEqual(form.announced, [["项目已创建。已关联到 HubSpot 项目「Spring Campaign」，但自动创建工单目前是关闭的，与所选不同。", "error"]]);
    }
  });

  it("N08: a link answered with a success that is not the answer is settled, not guessed, and the documents are still uploaded", async () => {
    let uploads = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes["POST /api/request-documents"] = () => { uploads += 1; return { status: 200, body: { ok: true, id: "doc-1" } }; };
    const answers: Reply[] = [
      { status: 200, body: null, raw: '{"linkId":"link-1","revis' },
      { status: 200, body: null },
      { status: 200, body: { linkId: "link-1", revision: 8, bound: [] } },
      { status: 200, body: { linkId: "link-1", revision: 8, bound: [{ projectId: "p-other", autoTicket: true }] } },
      { status: 200, body: { linkId: "link-1", revision: 8, bound: [{ projectId: "p-new" }] } },
      { status: 200, body: { linkId: "link-1", revision: 8, bound: [null] } },
      { status: 200, body: { linkId: "link-1", revision: 8, bound: "p-new" } },
    ];
    for (const [index, answer] of answers.entries()) {
      calls = []; uploads = 0;
      routes[`POST ${api}/link-1/bindings`] = () => answer;
      routes[SETTLE] = settledAs(true);
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit(["brief.txt"]);
      assert.equal(settles().length, 1, `answer ${index} is not taken for a link`);
      assert.equal(uploads, 1);
      assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。1 份文档已上传。"], `answer ${index}`);
    }
    // What settles it is held to the same: "linked" without its setting, a state that is not one, an attempt said to be
    // still open, or a version that is not one, is no answer.
    const as = (call: Call) => settledBody(settled(call)!);
    for (const [label, body] of [["linked without its setting", (call: Call) => ({ ...as(call), operationState: "linked", current: { status: "linked" } })],
      ["a state that is not one", (call: Call) => ({ ...as(call), operationState: "done" })], ["still open", (call: Call) => ({ ...as(call), operationState: "open" })],
      ["a version that is not one", (call: Call) => ({ ...as(call), version: -1 })], ["nothing", () => ({})], ["no body", () => null]] as const) {
      calls = [];
      routes[`POST ${api}/link-1/bindings`] = lost;
      routes[SETTLE] = call => ({ status: 200, body: body(call) });
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.equal(alertText(), unknown, label);
      assert.deepEqual(form.done, []);
    }
  });

  it("N08: a failure that says nothing of the request (500, 502, 504 without a code) is settled; a refusal with its reason is a refusal", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    for (const status of [500, 502, 504]) {
      calls = [];
      routes[`POST ${api}/link-1/bindings`] = () => ({ status, body: null, raw: "<html>error</html>" });
      routes[SETTLE] = settledAs(false);
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.equal(settles().length, 1, String(status));
      assert.equal(alertText(), ended, String(status));
    }
    // The server answered, with its reason: nothing is left to settle.
    for (const [status, code, said] of [[503, "HUBSPOT_UNAVAILABLE", "暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。"], [503, "HUBSPOT_BUSY", "系统正忙，项目尚未关联。请稍后重新关联。"],
      [409, "HUBSPOT_CONFLICT", "该 HubSpot 项目已变更，请根据最新信息重新关联。"]] as const) {
      calls = [];
      routes[`POST ${api}/link-1/bindings`] = () => ({ status, body: { error: "Refused.", code } });
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.deepEqual(settles().map(call => call.url), [settleOf(0)], `${code}: the refused attempt is ended; nothing is looked for`);
      assert.equal(alertText(), "项目已创建，但尚未关联到 HubSpot 项目。" + said);
    }
  });

  it("N08: a list of Projects that cannot be read is an error with a way to read again, not an empty list and not a broken page", async () => {
    for (const body of [{}, { candidates: [null], truncated: false }, { candidates: [{ id: "link-1" }], truncated: false }, { candidates: [candidate({ revision: "7" })], truncated: false },
      { candidates: [candidate({ binding: "mine" })], truncated: false }, { candidates: [candidate()] }]) {
      routes[`GET ${api}/candidates`] = () => ({ status: 200, body });
      await render(createDialog().node);
      await chooseCustomer("c1");
      await openPicker();
      assert.equal(field()!.querySelector('[role="alert"]')?.textContent?.includes("网络异常或超时，未能读取 HubSpot。请重试。"), true, JSON.stringify(body));
      assert.ok(button("重新读取", field()!));
      assert.deepEqual(options(), []);
    }
    // Read again, and it is there.
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    await click("重新读取", field()!);
    await settle();
    assert.equal(options().length, 1);
  });

  it("N08: a Project taken in by its ID without an answer that names it is not chosen", async () => {
    routes[`GET ${api}/candidates`] = listed([]);
    for (const body of [{ linkId: "" }, { linkId: 7 }, {}]) {
      routes[`POST ${api}/ingest`] = () => ({ status: 200, body });
      await render(createDialog().node);
      await chooseCustomer("c1");
      const input = await openPicker();
      await setValue(input, "501000008");
      await settle();
      const reads = calls.filter(call => call.url.endsWith("/candidates")).length;
      await click("从 HubSpot 读取 #501000008");
      await flush(6);
      assert.equal(field()!.querySelector(".hs-pl-error")?.textContent, "网络异常或超时，未能读取 HubSpot。请重试。", JSON.stringify(body));
      assert.equal(calls.filter(call => call.url.endsWith("/candidates")).length, reads, "nothing is looked up for an answer that names no Project");
      assert.ok(picker(), "nothing was chosen");
    }
  });

  it("N04/N08: when the Project cannot be read again before the link, nothing is sent, the project is said to be not linked, and the documents are still uploaded", async () => {
    let uploads = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes["POST /api/request-documents"] = () => { uploads += 1; return { status: 200, body: { ok: true, id: "doc-1" } }; };
    const form = createDialog();
    await chosen(form);
    // Read again before the link: an answer that is not a list of Projects.
    routes[`GET ${api}/candidates`] = () => ({ status: 200, body: { candidates: [null], truncated: false } });
    await fillAndSubmit(["brief.txt"]);
    assert.equal(uploads, 1);
    assert.equal(posts(), 0);
    assert.deepEqual(settles().map(call => call.url), [settleOf(0)], "nothing was sent: the attempt opened for it is voided, so that it holds nothing");
    assert.equal(alertText(), "项目已创建，但尚未关联到 HubSpot 项目。网络异常或超时，未能读取该 HubSpot 项目。");
    assert.ok(button("重新关联") && !button("重新核对"));
  });

  it("M01: looking again only settles the link: no document is uploaded by it, and the ones that failed are retried by their own button", async () => {
    let uploads = 0, uploadOk = false;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    routes["POST /api/request-documents"] = () => { uploads += 1; return uploadOk ? { status: 200, body: { ok: true, id: "doc-1" } } : { status: 500, body: { ok: false, error: "Upload failed." } }; };
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit(["brief.txt"]);
    assert.equal(alertText().replace("brief.txt", ""), unknown + "已上传 0 份文档，1 份上传失败。");
    assert.equal(uploads, 1);
    // Still unknown: the same one request, and no upload.
    let before = calls.length;
    await click("重新核对");
    await flush(8);
    assert.deepEqual(calls.slice(before).filter(call => call.method !== "GET").map(call => [call.method, call.url]), [["POST", settleOf(0)]]);
    assert.equal(uploads, 1);
    // Found made: still no upload. The form now offers the documents.
    routes[SETTLE] = settledAs(true);
    uploadOk = true;
    before = calls.length;
    await click("重新核对");
    await flush(8);
    assert.deepEqual(calls.slice(before).filter(call => call.method !== "GET").map(call => [call.method, call.url]), [["POST", settleOf(0)]]);
    assert.equal(uploads, 1, "looking again uploads nothing");
    assert.deepEqual(form.done, []);
    assert.equal(alertText().replace("brief.txt", ""), "项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 0 份文档，1 份上传失败。");
    await click("重试失败文档");
    await flush(8);
    assert.equal(uploads, 2);
    assert.equal(posts(), 1);
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。1 份文档已上传。"]);
  });

  it("M02: when the form is gone and the sign-in changed while the Project was being read again, no link is sent", async () => {
    const { resetTabSession } = await import("../lib/tab-session.ts");
    const again = held<Reply>();
    let uploads = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    routes["POST /api/request-documents"] = () => { uploads += 1; return { status: 200, body: { ok: true, id: "doc-1" } }; };
    // The form is gone and the sign-in is the same: the link is made (as before).
    let form = createDialog();
    await chosen(form);
    routes[`GET ${api}/candidates`] = () => again.promise;
    await fillAndSubmit(["brief.txt"]);
    await takeAway();
    again.release(listed([candidate()])());
    await flush(10);
    assert.deepEqual([posts(), uploads, form.announced.length], [1, 1, 1]);
    // Gone, and another sign-in by the time the Project was read: nothing is sent or said for the one that left.
    calls = []; uploads = 0;
    const second = held<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    form = createDialog();
    await chosen(form);
    routes[`GET ${api}/candidates`] = () => second.promise;
    await fillAndSubmit(["brief.txt"]);
    await takeAway();
    resetTabSession();
    second.release(listed([candidate()])());
    await flush(10);
    assert.deepEqual(calls.filter(call => call.method !== "GET").map(call => call.url), [opsPath], "the attempt was opened before the Project was read: then no link, nothing settled, no upload");
    assert.deepEqual([uploads, form.announced, form.done], [0, [], []]);
  });

  it("M02: a link that is not answered is not settled for another sign-in either", async () => {
    const { resetTabSession } = await import("../lib/tab-session.ts");
    const bind = held<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => bind.promise;
    routes[SETTLE] = settledAs(true);
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    await takeAway();
    resetTabSession();
    bind.release({ status: 502, body: null, raw: "<html>Bad gateway</html>" });
    await flush(10);
    assert.deepEqual(settles(), []);
    assert.deepEqual([form.announced, form.done], [[], []]);
  });

  it("M02 (review 7): signed in again on the same page (the tab's proof unchanged, its sign-in new) is another sign-in too: nothing more is sent or said", async () => {
    for (const at of ["while the Project is read again", "after the link was sent"] as const) {
      calls = [];
      freshPage();
      let uploads = 0;
      const late = held<Reply>();
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = at === "after the link was sent" ? () => late.promise : bindOk(true);
      routes[SETTLE] = settledAs(true);
      routes["POST /api/request-documents"] = () => { uploads += 1; return { status: 200, body: { ok: true, id: "doc-1" } }; };
      const form = createDialog();
      await chosen(form);
      if (at === "while the Project is read again") routes[`GET ${api}/candidates`] = () => late.promise;
      await fillAndSubmit(["brief.txt"]);
      await takeAway();
      const sent = calls.filter(call => call.method !== "GET").length;
      // The page comes back and is signed in again with a password: the proof is as it was, the sign-in is new.
      session.beginTabSignIn(); session.confirmTabSession();
      late.release(at === "after the link was sent" ? { status: 502, body: null, raw: "<html>Bad gateway</html>" } : listed([candidate()])());
      await flush(10);
      assert.deepEqual(calls.filter(call => call.method !== "GET").slice(sent), [], `${at}: no link, nothing settled, no upload`);
      assert.deepEqual([uploads, form.announced, form.done], [0, [], []], at);
    }
  });

  it("M06: a document answered without a receipt that can be read is not counted as uploaded, is named, and is not sent again by itself", async () => {
    const unsure: Reply[] = [{ status: 200, body: { ok: true } }, { status: 200, body: null, raw: '{"ok":true,"id":"do' }, { status: 200, body: { ok: false } }];
    for (const [index, answer] of unsure.entries()) {
      let uploads = 0;
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = bindOk(true);
      routes["POST /api/request-documents"] = () => { uploads += 1; return uploads === 2 ? answer : { status: 200, body: { ok: true, id: "doc" } }; };
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit(["a.txt", "b.txt", "c.txt"]);
      assert.equal(uploads, 3, "the documents after it are still uploaded");
      assert.deepEqual(form.done, [], `answer ${index}: not everything is known to be uploaded`);
      assert.equal(alertText(), "项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 2 份文档，1 份上传结果未确认：b.txt。请先在项目的需求文档中核对，勿直接重复上传。");
      // Nothing failed, so there is nothing to retry: the PM reads it and finishes.
      await click("完成");
      await flush(8);
      assert.equal(uploads, 3, "it is not sent again");
      assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 2 份文档，1 份上传结果未确认：b.txt。请先在项目的需求文档中核对，勿直接重复上传。"]);
    }
    // With one that failed too: both are said, and only the failed one is retried.
    let uploads = 0;
    routes["POST /api/request-documents"] = () => { uploads += 1; return uploads === 1 ? { status: 200, body: { ok: true } } : uploads === 2 ? { status: 500, body: { ok: false, error: "Upload failed." } } : { status: 200, body: { ok: true, id: "doc" } }; };
    let form = createDialog();
    await chosen(form);
    await fillAndSubmit(["a.txt", "b.txt"]);
    assert.equal(alertText().replace(/b\.txt$/, ""), "项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 0 份文档，1 份上传失败，1 份上传结果未确认：a.txt。请先在项目的需求文档中核对，勿直接重复上传。");
    await click("重试失败文档");
    await flush(8);
    assert.equal(uploads, 3, "only the one that failed");
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 1 份文档，1 份上传结果未确认：a.txt。请先在项目的需求文档中核对，勿直接重复上传。"]);
    // The form is gone: the page says it, as something still to do.
    const upload = held<Reply>();
    routes["POST /api/request-documents"] = () => upload.promise;
    form = createDialog();
    await chosen(form);
    await fillAndSubmit(["brief.txt"]);
    await takeAway();
    upload.release({ status: 200, body: { ok: true } });
    await flush(10);
    assert.deepEqual(form.announced, [["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。1 份需求文档的上传结果未确认：brief.txt。请先在项目的需求文档中核对，勿直接重复上传。", "error"]]);
  });

  it("N03: a creation that ended after the form was taken away is said once through the page, as failed only when the server refused it, and is not sent again", async () => {
    const failed = (why: string) => `项目「Aurora」未能创建：${why}所选的 HubSpot 项目未关联，需求文档未上传。`;
    const unknownCreate = "项目「Aurora」的创建结果尚未确认。请先在项目列表核对是否已创建，勿重复提交；所选的 HubSpot 项目尚未关联，需求文档尚未上传。";
    // As the page's own action reports them: `status` is the HTTP status (none when no answer came), `code` the server's
    // code, and where the server gave none, RESULT_UNKNOWN.
    const cases: [number | undefined, string, string][] = [
      // Refused before anything was written.
      [409, "CLIENT_DISABLED", failed("该客户已停用。")],
      [422, "RESULT_UNKNOWN", failed("该客户已停用。")],
      [403, "FORBIDDEN", failed("该客户已停用。")],
      // No answer.
      [undefined, "RESULT_UNKNOWN", unknownCreate],
      // The server itself says it does not know (the write may have been made): whatever the status.
      [400, "SUBMISSION_UNCONFIRMED", unknownCreate],
      [409, "SUBMISSION_UNCONFIRMED", unknownCreate],
      // A failure of the server or of what stands before it says nothing of the write.
      [500, "RESULT_UNKNOWN", unknownCreate],
      [502, "RESULT_UNKNOWN", unknownCreate],
      [503, "SERVER_BUSY", unknownCreate],
    ];
    for (const [status, code, expected] of cases) {
      calls = [];
      const create = held<Row | null>();
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      const form = createDialog({ mutate: () => create.promise });
      await chosen(form);
      await fillAndSubmit(["brief.txt"]);
      await takeAway();
      create.fail(Object.assign(new Error("该客户已停用。"), { status, code }));
      await flush(8);
      assert.deepEqual(form.announced, [[expected, "error"]], `${status} ${code}`);
      assert.equal(form.made.length, 1, "not created again");
      assert.deepEqual(calls.filter(call => call.method !== "GET"), [], "nothing is linked, settled or uploaded for a project that is not known to exist");
      assert.equal(form.refreshed.length, 1, "the list is read again, to check");
    }
    // Signed out meanwhile (the page's action answers nothing and deals with the sign-in itself): nothing more is done.
    calls = [];
    const create = held<Row | null>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    const form = createDialog({ mutate: () => create.promise });
    await chosen(form);
    await fillAndSubmit(["brief.txt"]);
    await takeAway();
    create.release(null);
    await flush(8);
    assert.deepEqual([form.announced, form.made.length, calls.filter(call => call.method !== "GET")], [[], 1, []]);
  });

  it("N03: the same failure is shown in the form while the form is there; a form without a HubSpot Project says nothing once it is gone, as before", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    let form = createDialog({ mutate: async () => { throw Object.assign(new Error("该客户已停用。"), { status: 409 }); } });
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), "该客户已停用。");
    assert.deepEqual(form.announced, []);
    const create = held<Row | null>();
    form = createDialog({ mutate: () => create.promise });
    await render(form.node);
    await chooseCustomer("c1");
    await fillAndSubmit();
    await takeAway();
    create.fail(new Error("x"));
    await flush(8);
    assert.deepEqual(form.announced, []);
  });

  it("N04: a creation answered after the form was taken away is still linked and its documents uploaded, and all of it is said once", async () => {
    const create = held<Row | null>();
    let uploads = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    routes["POST /api/request-documents"] = () => { uploads += 1; return { status: 200, body: { ok: true, id: "doc-1" } }; };
    const form = createDialog({ mutate: () => create.promise });
    await chosen(form);
    await fillAndSubmit(["brief.txt"]);
    await takeAway();
    create.release({ ok: true, projectId: "p-new", languageIds: [], requestId: "r-new" });
    await flush(12);
    assert.deepEqual([posts(), uploads], [1, 1]);
    assert.deepEqual(form.announced, [["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。", "success"]]);
    assert.deepEqual(form.done, []);
  });

  it("N04: with three documents and the form taken away during the first, all three are handled and the one that failed is named", async () => {
    const first = held<Reply>();
    let uploads = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    routes["POST /api/request-documents"] = () => { uploads += 1; return uploads === 1 ? first.promise : uploads === 2 ? { status: 500, body: { ok: false, error: "Upload failed." } } : { status: 200, body: { ok: true, id: "doc" } }; };
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit(["a.txt", "b.txt", "c.txt"]);
    assert.equal(uploads, 1);
    await takeAway();
    first.release({ status: 200, body: { ok: true, id: "doc" } });
    await flush(12);
    assert.equal(uploads, 3);
    assert.deepEqual(form.announced, [["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。1 份需求文档未能上传：b.txt。请重新上传。", "error"]]);
  });

  it("N04: a link that failed and a document that failed are said together, in one message", async () => {
    const bind = held<Reply>();
    let uploads = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => bind.promise;
    routes["POST /api/request-documents"] = () => { uploads += 1; return uploads === 2 ? { status: 500, body: { ok: false, error: "Upload failed." } } : { status: 200, body: { ok: true, id: "doc" } }; };
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit(["a.txt", "b.txt"]);
    await takeAway();
    bind.release({ status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } });
    await flush(12);
    assert.equal(uploads, 2);
    assert.deepEqual(form.announced, [["项目已创建，但尚未关联到 HubSpot 项目。暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。可在项目列表中选择「更多 → 编辑项目」重新关联。1 份需求文档未能上传：b.txt。请重新上传。", "error"]]);
  });

  it("N04: a first link that must be confirmed again is asked for once the documents are done, not while they are uploading", async () => {
    const upload = held<Reply>();
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    routes[`POST ${api}/link-2/bindings`] = () => ({ status: 409, body: { error: "Changed.", code: "HUBSPOT_BIND_FIRST_LINK_CHANGED", rejected: [], reasons: [], company: null,
      firstLink: { ticketCount: 8, ticketIds: ["7001", "7002", "7003", "7004", "7005", "7006", "7007", "7008"], ticketsElsewhere: 0, digest: digest(8) } } });
    routes["POST /api/request-documents"] = () => upload.promise;
    const form = createDialog();
    await render(form.node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Autumn Launch");
    await click("确认关联", confirmDialog()!);
    await fillAndSubmit(["brief.txt"]);
    assert.ok(!confirmDialog(), "nothing can be confirmed or dropped under a submission that is still running");
    upload.release({ status: 200, body: { ok: true, id: "doc" } });
    await flush(10);
    assert.ok(confirmDialog(), "asked once the documents are done");
    assert.match(text(confirmDialog()!), /该 HubSpot 项目下已有 8 张工单/);
  });

  it("N01: a Project whose Tickets cannot be told apart yet is listed with the reason and cannot be chosen; a link is not sent for one", async () => {
    const unsettled = firstLink({ blocked: "tickets_unsettled", ticketIds: [], ticketsElsewhere: 0, baselineDigest: undefined });
    routes[`GET ${api}/candidates`] = listed([unsettled]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    assert.equal(options()[0].getAttribute("aria-disabled"), "true");
    assert.match(text(options()[0]), /有工单正在创建，稍后可关联/);
    await choose("Autumn Launch");
    assert.ok(!confirmDialog() && picker(), "nothing was chosen");
    // Chosen while it could be, and a Ticket is being created by the time the project exists.
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    const form = createDialog();
    await render(form.node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Autumn Launch");
    await click("确认关联", confirmDialog()!);
    routes[`GET ${api}/candidates`] = listed([unsettled]);
    await fillAndSubmit();
    assert.equal(alertText(), "项目已创建，但尚未关联到 HubSpot 项目。该 HubSpot 项目下有工单正在创建，尚无法确定归属。请稍后重新关联。");
    assert.equal(posts(), 0);
  });

  it("N10: a number HubSpot could not have given as an ID is a word of a name, and is not read from HubSpot", async () => {
    routes[`GET ${api}/candidates`] = listed([]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "0600123");
    await settle();
    assert.ok(!button(/从 HubSpot 读取/, field()!));
    assert.match(text(field()!), /没有名称匹配的 HubSpot 项目。/);
    await setValue(input, "6001234");
    await settle();
    assert.ok(button("从 HubSpot 读取 #6001234", field()!));
  });

  it("N10: a short number is searched as a word of a name, and can be read from HubSpot as an ID when the PM asks for exactly that", async () => {
    let taken = false;
    const byName = candidate({ id: "link-7", externalProjectId: "501000007", name: "Batch 5001 follow-up" });
    const byId = firstLink({ id: "link-5", externalProjectId: "5001", name: "Small Portal Project", ticketCount: 0, ticketIds: [], baselineDigest: digest(0) });
    routes[`GET ${api}/candidates`] = call => {
      const asked = new URLSearchParams(call.query);
      if (asked.get("id") === "5001") return { status: 200, body: { candidates: taken ? [byId] : [], truncated: false } };
      return { status: 200, body: { candidates: asked.get("q") === "5001" ? [byName] : [], truncated: false } };
    };
    routes[`POST ${api}/ingest`] = () => { taken = true; return { status: 200, body: { linkId: "link-5", created: true } }; };
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "5001");
    await settle();
    // The Projects named with the number are listed, and under them the way to read the Project of that ID.
    assert.deepEqual(options().map(option => /Batch 5001 follow-up/.test(text(option))), [true]);
    assert.match(text(field()!), /以上是名称含「5001」的项目。/);
    assert.ok(button("从 HubSpot 读取 #5001", field()!), "the ID can be read on request");
    await click("从 HubSpot 读取 #5001");
    await flush(8);
    assert.deepEqual(calls.filter(call => call.method === "POST").map(call => [call.url, call.body]), [[`${api}/ingest`, { externalProjectId: "5001" }]]);
    assert.equal(new URLSearchParams(calls.filter(call => call.url.endsWith("/candidates")).at(-1)!.query).get("id"), "5001", "then that Project is asked for by its ID, not by name");
    assert.match(text(confirmDialog() ?? field()!), /Small Portal Project/, "and it is the one chosen");
  });

  it("N10: a number that is already listed under its own ID needs no reading, and a number HubSpot could not have given offers none", async () => {
    routes[`GET ${api}/candidates`] = call => ({ status: 200, body: { candidates: new URLSearchParams(call.query).get("q") === "5001" ? [candidate({ id: "link-5", externalProjectId: "5001", name: "Small Portal Project" })] : [], truncated: false } });
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "5001");
    await settle();
    assert.equal(options().length, 1);
    assert.ok(!button(/从 HubSpot 读取/, field()!), "it is in the list: it is chosen from there");
    // Nothing by that name and no Project of that ID yet: said, with the way to read it.
    await setValue(input, "77");
    await settle();
    assert.match(text(field()!), /台账里没有 Project #77。/);
    assert.ok(button("从 HubSpot 读取 #77", field()!));
    for (const word of ["0600123", "12a", "5001 x"]) {
      await setValue(input, word);
      await settle();
      assert.ok(!button(/从 HubSpot 读取/, field()!), word);
      assert.match(text(field()!), /没有名称匹配的 HubSpot 项目。/);
    }
  });

  it("N11: a Project being read by its ID is not chosen after the PM left the list", async () => {
    const ingest = held<Reply>();
    let taken = false;
    routes[`GET ${api}/candidates`] = () => ({ status: 200, body: { candidates: taken ? [firstLink({ externalProjectId: "501000008" })] : [], truncated: false } });
    routes[`POST ${api}/ingest`] = () => { taken = true; return ingest.promise; };
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "501000008");
    await settle();
    await click("从 HubSpot 读取 #501000008");
    const reads = calls.filter(call => call.url.endsWith("/candidates")).length;
    await key(input, "Escape");
    assert.equal(input.getAttribute("aria-expanded"), "false");
    ingest.release({ status: 200, body: { linkId: "link-2" } });
    await flush(8);
    assert.ok(picker(), "nothing was chosen");
    assert.ok(!confirmDialog(), "and no confirmation opened by itself");
    assert.equal(calls.filter(call => call.url.endsWith("/candidates")).length, reads, "what was being read for the list is dropped");
  });

  it("F09: a company HubSpot reports at the link is confirmed once, even while the list still shows the old one", async () => {
    let attempts = 0;
    routes[`GET ${api}/candidates`] = listed([candidate({ needsCompanyConfirmation: true, clientId: null, clientName: null })]);
    routes[`POST ${api}/link-1/bindings`] = call => { attempts += 1; return call.body?.confirmCompanyId === "9002" ? bindOk(true)(call)
      : { status: 409, body: { error: "Confirm.", code: "HUBSPOT_BIND_CONFIRM_COMPANY", rejected: [], reasons: [], company: { id: "9002", name: "Acme Holdings" } } }; };
    const { node, made, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    const company = () => [...field()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(item => /确认 HubSpot 公司/.test(text(item.closest("label")!)))!;
    await toggle(company());
    await fillAndSubmit();
    assert.match(text(company().closest("label")!), /确认 HubSpot 公司「Acme Holdings」属于客户「Acme」/);
    assert.equal(company().checked, false);
    await toggle(company());
    await click("重新关联");
    await flush(8);
    assert.equal(attempts, 2, "the company the PM just confirmed is the one sent, not the stale one of the list");
    assert.equal(made.length, 1);
    assert.equal(done.length, 1);
  });

  it("F07: nothing can be chosen while the words in the box are not the ones the list answers", async () => {
    routes[`GET ${api}/candidates`] = call => ({ status: 200, body: { candidates: call.query.includes("q=") ? [] : [candidate()], truncated: false } });
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    assert.equal(options().length, 1);
    // Typed and confirmed at once, before the new list is read: the old first row is not taken.
    await setValue(input, "501000777");
    assert.equal(options().length, 0, "the old rows are not offered for the new words");
    await key(input, "Enter");
    assert.ok(picker(), "nothing was chosen");
    assert.doesNotMatch(text(field()!), /Spring Campaign/);
    await settle();
    assert.match(text(field()!), /台账里没有 Project #501000777。/);
  });

  it("F07: a Project being read by its ID for one customer is not offered after the customer was changed", async () => {
    let release = () => {};
    routes[`GET ${api}/candidates`] = call => ({ status: 200, body: { candidates: call.query.includes("id=501000002") && call.query.includes("clientId=c1") && release === done ? [firstLink()] : [], truncated: false } });
    const done = () => {};
    routes[`POST ${api}/ingest`] = () => new Promise(resolve => { release = () => { release = done; resolve({ status: 200, body: { linkId: "link-2" } }); }; });
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    await setValue(input, "501000002");
    await settle();
    await click("从 HubSpot 读取 #501000002");
    await chooseCustomer("c2");
    release();
    await flush(8);
    assert.ok(!confirmDialog(), "no confirmation for a Project of the customer that was left");
    assert.doesNotMatch(text(field()!), /Autumn Launch/);
    assert.ok(picker());
  });

  it("F08: reads a long Project ID, and tells a failed read apart from a Project of another customer", async () => {
    let failing = true;
    routes[`GET ${api}/candidates`] = call => call.query.includes("id=") && failing && calls.filter(item => item.url.endsWith("/ingest")).length
      ? { status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } } : { status: 200, body: { candidates: [], truncated: false } };
    routes[`POST ${api}/ingest`] = () => ({ status: 200, body: { linkId: "link-8" } });
    await render(createDialog().node);
    await chooseCustomer("c1");
    const input = await openPicker();
    const long = "5010000080000000000000001";
    await setValue(input, long);
    await settle();
    await click(`从 HubSpot 读取 #${long}`);
    await flush(6);
    const alert = field()!.querySelector('[role="alert"].hs-pl-error')!;
    assert.match(text(alert), /暂时无法读取 HubSpot 数据/);
    assert.doesNotMatch(text(alert), /不属于所选客户/);
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.ok(input.getAttribute("aria-describedby")!.split(" ").includes(alert.id), "the error is read with the field");
    failing = false;
  });

  it("F13: the list closes when the keyboard leaves it, Escape on one of its buttons stays in the form, and an input-method Enter chooses nothing", async () => {
    routes[`GET ${api}/candidates`] = call => call.query.includes("q=") ? { status: 503, body: { error: "x", code: "HUBSPOT_UNAVAILABLE" } } : { status: 200, body: { candidates: [candidate()], truncated: false } };
    let asked = 0;
    const realConfirm = window.confirm;
    window.confirm = () => { asked += 1; return true; };
    try {
      await render(createDialog().node);
      await chooseCustomer("c1");
      const input = await openPicker();
      // Enter that only confirms a word of an input method.
      await React.act(async () => { input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })); });
      await flush();
      assert.ok(picker(), "nothing was chosen");
      // Escape while the focus is on a button of the list.
      await setValue(input, "spring");
      await settle();
      const again = button("重新读取", field()!)!;
      const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await React.act(async () => { again.focus(); again.dispatchEvent(escape); });
      await flush();
      assert.equal(input.getAttribute("aria-expanded"), "false");
      assert.equal(escape.defaultPrevented, true, "the form's own dialog does not take this Escape");
      assert.ok(document.activeElement === input);
      assert.equal(asked, 0);
      // The keyboard moves on to another field.
      await openPicker();
      assert.equal(input.getAttribute("aria-expanded"), "true");
      await React.act(async () => { input.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true, relatedTarget: document.querySelector('input[name="name"]') })); });
      await flush();
      assert.equal(input.getAttribute("aria-expanded"), "false");
    } finally { window.confirm = realConfirm; }
  });

  it("F13: dropping the chosen Project puts the keyboard back in the search box", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await click("暂不关联", field()!);
    await settle();
    assert.ok(document.activeElement === picker());
  });

  it("F02: with a document chosen, the upload is still made after the form was taken away, and all of it is reported through the page", async () => {
    for (const [uploadOk, expected] of [
      [true, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。", "success"]],
      [false, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。1 份需求文档未能上传：brief.txt。请重新上传。", "error"]],
    ] as const) {
      let release = () => {}, uploads = 0;
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = call => new Promise(resolve => { release = () => resolve(bindOk(true)(call)); });
      routes["POST /api/request-documents"] = () => { uploads += 1; return uploadOk ? { status: 200, body: { ok: true, id: "doc-1" } } : { status: 500, body: { ok: false, error: "Upload failed." } }; };
      const { node, done, announced, refreshed } = createDialog();
      await render(node);
      await chooseCustomer("c1");
      await openPicker();
      await choose("Spring Campaign");
      await setValue(document.querySelector('input[name="name"]'), "Aurora");
      await setValue(document.querySelector('input[name="dueDate"]'), tomorrow);
      await click("下一步");
      await setValue(document.querySelector('textarea[name="requirements"]'), "Three short videos.");
      const file = document.querySelector<HTMLInputElement>('.project-form-dialog input[type="file"]')!;
      await React.act(async () => {
        Object.defineProperty(file, "files", { configurable: true, value: [new window.File(["brief"], "brief.txt", { type: "text/plain" })] });
        file.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await click("下一步");
      await toggle(document.querySelector(".project-planning-toggle input"));
      await click("确认创建项目");
      await flush(8);
      await React.act(async () => root.render(null));
      release();
      await flush(12);
      assert.equal(uploads, 1, "the document is not dropped with the form");
      assert.deepEqual(done, []);
      assert.deepEqual(announced, [expected]);
      assert.equal(refreshed.length, 1);
    }
  });

  it("F02: a failure the form was showing is told through the page when the form is taken away, and not when the PM closes it", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } });
    let form = createDialog();
    await render(form.node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await fillAndSubmit();
    assert.ok(button("重新关联"));
    assert.deepEqual(form.announced, []);
    await React.act(async () => root.render(null));
    await flush();
    assert.deepEqual(form.announced, [["项目已创建，但尚未关联到 HubSpot 项目。暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。可在项目列表中选择「更多 → 编辑项目」重新关联。", "error"]]);
    // The PM finishes without the link: that was their choice, and nothing more is said.
    form = createDialog();
    await render(form.node);
    await chooseCustomer("c1");
    await openPicker();
    await choose("Spring Campaign");
    await fillAndSubmit();
    await click("暂不关联，完成");
    await React.act(async () => root.render(null));
    await flush();
    assert.deepEqual(form.announced, []);
  });

  // ---- Codex review 4 ----
  it("N08 (review 4): a settling answer for another HubSpot Project or another project, or one that names neither, is no answer", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    const as = (call: Call) => settledBody(settled(call)!);
    for (const body of [(call: Call) => ({ ...as(call), operationId: "op-another-01" }), (call: Call) => ({ ...as(call), projectId: "p-other" }),
      (call: Call) => { const rest: Row = { ...as(call) }; delete rest.operationId; delete rest.projectId; return rest; }, (call: Call) => ({ ...as(call), current: { status: "unlinked", autoTicket: true } }),
      (call: Call) => ({ ...as(call), current: { status: "linked", autoTicket: true }, target: { linkId: "link 1", externalProjectId: "501000001", name: null } }),
      (call: Call) => ({ ...as(call), current: { status: "nowhere" } })]) {
      calls = [];
      routes[SETTLE] = call => ({ status: 200, body: body(call) });
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.equal(alertText(), unknown, String(body));
      assert.ok(button("重新核对") && !button("重新关联"), String(body));
      assert.deepEqual(form.done, []);
    }
  });

  it("N08 (review 4): a link answer names this HubSpot Project and this project, once; anything else is settled", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    const answers = [
      { linkId: "link-9", revision: 8, bound: [{ projectId: "p-new", autoTicket: true }] },
      { revision: 8, bound: [{ projectId: "p-new", autoTicket: true }] },
      { linkId: "link-1", revision: 8, bound: [{ projectId: "p-new", autoTicket: false }, { projectId: "p-new", autoTicket: true }] },
      { linkId: "link-1", revision: 8, bound: [{ projectId: "p-other", autoTicket: true }, { projectId: "p-new", autoTicket: true }] },
    ];
    for (const [index, body] of answers.entries()) {
      calls = [];
      routes[`POST ${api}/link-1/bindings`] = () => ({ status: 200, body });
      routes[SETTLE] = settledAs(true);
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.equal(settles().length, 1, `answer ${index} is settled`);
      assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"], `answer ${index}`);
    }
  });

  it("N08 (review 4): a listed Project with a field of the wrong kind makes the list unreadable, not the page; a first link comes with all it would leave alone", async () => {
    const unreadable = async (body: unknown, label: string) => {
      routes[`GET ${api}/candidates`] = () => ({ status: 200, body });
      await render(createDialog().node);
      await chooseCustomer("c1");
      await openPicker();
      assert.equal(field()!.querySelector('[role="alert"]')?.textContent?.includes("网络异常或超时，未能读取 HubSpot。请重试。"), true, label);
      assert.deepEqual(options(), [], label);
    };
    for (const bad of [{ ownerEmail: { value: "pm@example.test" } }, { stage: 3 }, { serviceType: ["x"] }, { companyName: {} }, { companyId: 9001 }, { name: 7 },
      { revision: 0 }, { revision: 1.5 }, { ticketCount: -1 }, { bindingCount: "2" }, { ownBindingCount: null }, { blocked: "later" }, { id: "link 1" }])
      await unreadable({ candidates: [candidate(bad)], truncated: false }, JSON.stringify(bad));
    // A first link names every Ticket it leaves alone, up to 50, with what stands for all of them.
    for (const bad of [{ ticketIds: undefined }, { ticketIds: ["7001", "7002"] }, { baselineDigest: "abc" }, { ticketsElsewhere: -1 }, { ticketsElsewhere: 9 },
      { ticketIds: ["7001", 7002, "7003", "7004", "7005", "7006", "7007"] }])
      await unreadable({ candidates: [firstLink(bad)], truncated: false }, JSON.stringify(bad));
    // Fifty named of sixty that it leaves alone, two more being another project's: as the server sends it.
    routes[`GET ${api}/candidates`] = () => ({ status: 200, body: { candidates: [firstLink({ ticketCount: 62, ticketsElsewhere: 2, ticketIds: Array.from({ length: 50 }, (_, i) => String(7100 + i)) })], truncated: false } });
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    assert.equal(options().length, 1);
  });

  it("F04: a server failure with a code it does not give for a link that was not written (a gateway's, or its default) is settled", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    for (const [status, code] of [[502, "BAD_GATEWAY"], [504, "UPSTREAM_TIMEOUT"], [500, "INVALID_OPERATION"], [503, "INVALID_OPERATION"]] as const) {
      calls = [];
      routes[`POST ${api}/link-1/bindings`] = () => ({ status, body: { error: "Failed.", code } });
      routes[SETTLE] = settledAs(false);
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.equal(settles().length, 1, `${status} ${code}`);
      assert.equal(alertText(), ended, `${status} ${code}`);
    }
  });

  it("a settling the server refuses (the project or the HubSpot Project cannot be reached now) leaves it unknown, and says why", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    for (const [status, code] of [[403, "FORBIDDEN"], [404, "HUBSPOT_NOT_FOUND"], [422, "HUBSPOT_INVALID_FIELD"]] as const) {
      calls = [];
      routes[SETTLE] = () => ({ status, body: { error: "Refused.", code } });
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.equal(alertText(), "项目已创建。暂时无法核实是否已关联到 HubSpot 项目「Spring Campaign」：本项目或该 HubSpot 项目当前无法访问（可能已删除或权限已变更）。请点击「重新核对」。", String(status));
      assert.ok(button("重新核对") && !button("重新关联"), String(status));
    }
  });

  it("F02: a link nobody could answer for outlives the form: the page says where to settle it, and the project's edit form settles it first", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), unknown);
    await takeAway();
    // Said once through the page, naming the AIGC project only (design §6.5, D05).
    assert.deepEqual(form.announced, [["项目「Aurora」已创建，关联结果未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。", "error"]]);
    // The project's edit form (the list has no link for it): the server says that the attempt is not settled, and it is
    // settled before anything else.
    const project = { id: "p-new", client_id: "c1", client_name: "Acme", name: "Aurora", status: "制作中" };
    await render(React.createElement("div", { className: "modal-grid" }, React.createElement(L.HubSpotProjectLinkEditor, { locale: "zh", summary: summary(), project, languages: [], canLink: true, refresh: () => {} })));
    assert.ok(!picker());
    assert.match(text(field()!), /上次关联到 HubSpot 项目「Spring Campaign」的结果尚未确认。/);
    routes[SETTLE] = settledAs(false);
    await click("重新核对");
    await flush(6);
    assert.deepEqual(settles().map(call => [call.url, call.body]), [[settleOf(0), { projectId: "p-new" }], [settleOf(0), { projectId: "p-new" }]]);
    assert.match(text(field()!), /已核对：尚未关联到 HubSpot 项目「Spring Campaign」，此前未收到响应的关联请求已作废。/);
    assert.ok(picker());
  });

  it("M06 (review 4): an upload the upload panel reports as not confirmed is not confirmed here either; a refusal is a failure, as before", async () => {
    const unsure: [string, () => Reply][] = [["UPLOAD_UNCONFIRMED", () => ({ status: 409, body: { error: "Upload outcome unconfirmed.", code: "UPLOAD_UNCONFIRMED" } })],
      ["no answer", lost], ["an ID that is no ID", () => ({ status: 200, body: { ok: true, id: {} } })], ["an empty ID", () => ({ status: 200, body: { ok: true, id: " " } })]];
    for (const [label, answer] of unsure) {
      let uploads = 0;
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = bindOk(true);
      routes["POST /api/request-documents"] = () => { uploads += 1; return answer(); };
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit(["a.txt"]);
      assert.equal(alertText(), "项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 0 份文档，1 份上传结果未确认：a.txt。请先在项目的需求文档中核对，勿直接重复上传。", label);
      assert.ok(button("完成") && !button("重试失败文档"), `${label}: nothing to retry`);
      assert.equal(uploads, 1, label);
    }
    // Refused with its reason (a 4xx): failed, and retried by its own button.
    let uploads = 0;
    routes["POST /api/request-documents"] = () => { uploads += 1; return uploads === 1 ? { status: 400, body: { ok: false, error: "Not allowed." } } : { status: 200, body: { ok: true, id: "doc" } }; };
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit(["a.txt"]);
    assert.equal(alertText().replace("a.txt", ""), "项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 0 份文档，1 份上传失败。");
    await click("重试失败文档");
    await flush(8);
    assert.equal(uploads, 2);
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。1 份文档已上传。"]);
  });

  // ---- Codex review 5 ----
  it("N08 (review 5): a first-link refusal whose new list of Tickets is not complete is not put before the PM: the Project is chosen again", async () => {
    const broken: Row[] = [{ ticketCount: 2, ticketsElsewhere: 0, digest: digest(2) }, { ticketCount: 2, ticketsElsewhere: 0, ticketIds: ["7001", "7001"], digest: digest(2) },
      { ticketCount: 3, ticketsElsewhere: 0, ticketIds: ["7001", "7002"], digest: digest(3) }, { ticketCount: 2, ticketsElsewhere: 0, ticketIds: ["7001", "7002"] },
      { ticketCount: "2", ticketsElsewhere: 0, ticketIds: ["7001", "7002"], digest: digest(2) }, { ticketCount: 2, ticketsElsewhere: 3, ticketIds: ["7001", "7002"], digest: digest(2) }];
    for (const [index, facts] of broken.entries()) {
      calls = [];
      routes[`GET ${api}/candidates`] = listed([firstLink({ ticketCount: 0, ticketIds: [], baselineDigest: digest(0) })]);
      routes[`POST ${api}/link-2/bindings`] = () => ({ status: 409, body: { error: "Changed.", code: "HUBSPOT_BIND_FIRST_LINK_CHANGED", rejected: [], reasons: [], company: null, firstLink: facts } });
      const form = createDialog();
      await render(form.node);
      await chooseCustomer("c1");
      await openPicker();
      await choose("Autumn Launch");
      await click("确认关联", confirmDialog()!);
      await fillAndSubmit();
      assert.ok(!confirmDialog(), `refusal ${index}: nothing is put up to confirm`);
      assert.equal(alertText(), "项目已创建，但尚未关联到 HubSpot 项目。该 HubSpot 项目的工单已变更，未能读取完整清单。请重新选择该 HubSpot 项目。", `refusal ${index}`);
      assert.ok(picker(), `refusal ${index}: the Project is chosen again, from a list read afresh`);
    }
  });

  it("F02 (review 5): closing the form by its own button while a link is not known says, once, where it is settled", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), unknown);
    await React.act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="关闭项目表单"]')!.click());
    await flush();
    await takeAway();
    assert.deepEqual(form.announced, [["项目「Aurora」已创建，关联结果未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。", "error"]]);
  });

  it("F02 (decision B): the tab's storage plays no part: with writes to it refused, a link nobody could answer for is said the same way, and nothing of it is stored", async () => {
    const setItem = window.Storage.prototype.setItem, written: string[] = [];
    window.Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      written.push(key);
      if (/hubspot|lineage/i.test(key)) throw new Error("QuotaExceededError");
      return setItem.call(this, key, value);
    };
    try {
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = lost;
      routes[SETTLE] = lost;
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      await takeAway();
      assert.deepEqual(form.announced, [["项目「Aurora」已创建，关联结果未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。", "error"]]);
      assert.deepEqual(written.filter(key => /hubspot|lineage/i.test(key)), [], "nothing of a link or a sign-in is written to the tab");
      assert.equal(ops[0].state, "open", "the server keeps the attempt, for the edit form to settle");
    } finally { window.Storage.prototype.setItem = setItem; }
  });

  // ---- Decision B (2026-12-16): the server records each attempt before its link is sent (design §6.5) ----
  it("D06: a mounted create form cannot send its previous sign-in's link or files", async () => {
    const creating = later<Row | null>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    const form = createDialog({ mutate: () => creating.promise });
    await chosen(form);
    await fillAndSubmit(["brief.txt"]);
    freshPage();
    const count = calls.length;
    creating.release({ ok: true, projectId: "p-new", requestId: "old-request" });
    await flush(10);
    assert.deepEqual(calls.slice(count), []);
    assert.deepEqual([...form.announced, ...form.done], []);
  });

  it("D05: a well-formed settlement for a different target cannot confirm the original choice", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    for (const other of [target("link-9"), { ...target("link-1"), externalProjectId: "501000009" }]) {
      routes[SETTLE] = call => ({ status: 200, body: { ...settledBody(settled(call)!), operationState: "linked", current: { status: "linked", autoTicket: true }, target: other } });
      const form = createDialog();
      await chosen(form);
      await fillAndSubmit();
      assert.deepEqual(form.done, []);
      assert.equal(alertText(), unknown);
    }
  });

  it("D03: a reread with the same ledger ID but another external Project cannot be linked", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    const form = createDialog();
    await chosen(form);
    routes[`GET ${api}/candidates`] = listed([candidate({ externalProjectId: "501000009" })]);
    await fillAndSubmit();
    assert.deepEqual(binds(), []);
    assert.equal(ops[0].state, "voided");
    assert.deepEqual(form.done, []);
  });

  it("D05: a timeout page followed by a lost settlement keeps a created project unknown", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 408, raw: "<html>timeout</html>", body: null });
    routes[SETTLE] = lost;
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(alertText(), unknown);
    assert.ok(button("重新核对"));
  });

  it("D06: an unknown create receipt is not announced to a new sign-in on unmount", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.ok(button("重新核对"));
    freshPage();
    await takeAway();
    assert.deepEqual(form.announced, []);
  });

  it("D05: a newer link during document upload suppresses the old success after close", async () => {
    const upload = later<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    routes["POST /api/request-documents"] = () => upload.promise;
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit(["brief.txt"]);
    await takeAway();
    assert.equal(ops[0].state, "linked");
    opened({ projectId: "p-new", linkId: "link-9", state: "linked" });
    serverLinks["p-new"] = { linkId: "link-9", autoTicket: false };
    upload.release({ status: 200, body: { ok: true, id: "doc" } });
    await flush(10);
    assert.doesNotMatch(JSON.stringify(form.announced), /Spring Campaign|已关联|尚未关联/);
  });

  it("D05: two lost opens cannot adopt a newer attempt's version or say its project is unlinked", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${opsPath}`] = call => { openAttempt(call); throw Error("lost"); };
    routes[SETTLE] = call => {
      end(settled(call), "voided");
      opened({ projectId: "p-new", linkId: "link-9", state: "linked" });
      serverLinks["p-new"] = { linkId: "link-9", autoTicket: false };
      return settleAttempt(call);
    };
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(ops.length, 2);
    assert.deepEqual(form.done, ["项目已创建。"]);
    assert.ok(!button("重新关联"));
  });

  it("D01: an opening whose answer is lost is sent once more as the same attempt; lost again, that attempt is voided and the next one goes on from its version", async () => {
    let opening = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${opsPath}`] = call => { opening += 1; const answer = openAttempt(call); if (opening <= 2) throw new Error("network"); return answer; };
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit();
    assert.equal(opens().length, 2);
    assert.equal(opens()[0].body?.operationId, opens()[1].body?.operationId, "the same attempt, sent again");
    assert.equal(ops.length, 1, "recorded once");
    assert.equal(ops[0].state, "voided", "voided: it holds nothing");
    assert.deepEqual(binds(), []);
    assert.equal(alertText(), "项目已创建，但尚未关联到 HubSpot 项目。网络异常或超时，未能开始关联，没有发出关联请求。请稍后重试。");
    await click("重新关联");
    await flush(8);
    assert.equal((opens()[2].body?.versions as Row)["p-new"], ops[0].openedMs, "from the version the voided attempt made");
    assert.deepEqual(form.done, ["项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。"]);
  });

  it("D03: a new project's link is not opened once another form opened one for the project; the form that is gone says nothing of the link", async () => {
    const create = later<Row | null>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    const form = createDialog({ mutate: () => create.promise });
    await chosen(form);
    await fillAndSubmit();
    await takeAway();
    // Meanwhile the project's edit form, in another tab, opened an attempt for it and settled it.
    opened({ projectId: "p-new", state: "voided" });
    create.release({ ok: true, projectId: "p-new", languageIds: [], requestId: "r-new" });
    await flush(12);
    assert.equal(opens().length, 1);
    assert.deepEqual(binds(), [], "no link for a choice that is not the latest");
    assert.deepEqual(form.announced, [["项目已创建。", "success"]], "the creation is told, and nothing of a link");
  });

  it("M06 (review 5): the upload service's own \"not confirmed\" wins over a receipt that also says the document was stored", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = bindOk(true);
    routes["POST /api/request-documents"] = () => ({ status: 200, body: { ok: true, id: "doc-1", code: "UPLOAD_UNCONFIRMED" } });
    const form = createDialog();
    await chosen(form);
    await fillAndSubmit(["a.txt"]);
    assert.equal(alertText(), "项目已创建，并已关联到 HubSpot 项目「Spring Campaign」。已上传 0 份文档，1 份上传结果未确认：a.txt。请先在项目的需求文档中核对，勿直接重复上传。");
    assert.deepEqual(form.done, []);
  });

  // ---- Codex review 6 ----
  it("N08 (review 6): a first link that can be chosen comes with all it would leave alone, or the list cannot be read", async () => {
    for (const bad of [{ baselineDigest: undefined }, { baselineDigest: undefined, ticketIds: ["7001", "7001"] }, { baselineDigest: undefined, ticketIds: undefined }]) {
      routes[`GET ${api}/candidates`] = () => ({ status: 200, body: { candidates: [firstLink(bad)], truncated: false } });
      await render(createDialog().node);
      await chooseCustomer("c1");
      await openPicker();
      assert.equal(field()!.querySelector('[role="alert"]')?.textContent?.includes("网络异常或超时，未能读取 HubSpot。请重试。"), true, JSON.stringify(bad));
      assert.deepEqual(options(), []);
    }
    // One that waits for its Tickets to be settled, as the server sends it, is listed, and cannot be chosen.
    routes[`GET ${api}/candidates`] = listed([firstLink({ blocked: "tickets_unsettled", ticketIds: [], ticketsElsewhere: 0, baselineDigest: undefined })]);
    await render(createDialog().node);
    await chooseCustomer("c1");
    await openPicker();
    assert.equal(options().length, 1);
  });

  it("creates the project as usual when HubSpot cannot be read", async () => {
    routes[`GET ${api}/candidates`] = () => ({ status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } });
    const { node, made, done } = createDialog();
    await render(node);
    await chooseCustomer("c1");
    await openPicker();
    assert.match(field()!.querySelector('[role="alert"]')?.textContent ?? "", /暂时无法读取 HubSpot 数据/);
    assert.ok(button("重新读取", field()!));
    await fillAndSubmit();
    assert.equal(made.length, 1);
    assert.deepEqual(done, ["项目已创建。"]);
  });

  it("reads in English without machine codes", async () => {
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    await render(createDialog({ locale: "en" }).node);
    await chooseCustomer("c1");
    assert.match(text(field()!), /HubSpot project \(optional\)/);
    await openPicker();
    assert.match(text(options()[0]), /Owner: owner@example\.test/);
    assert.match(text(options()[0]), /7 existing tickets/);
    await choose("Autumn Launch");
    const dialog = confirmDialog()!;
    assert.equal(dialog.querySelector("h2")?.textContent, 'Link to "Autumn Launch"');
    assert.deepEqual([...dialog.querySelectorAll("footer button")].map(item => item.textContent), ["Do not link", "Confirm link"]);
    assert.doesNotMatch(text(dialog), /[一-鿿]|unlinked|on_hold/);
  });
});

/* ---------- the edit form of an existing project ---------- */
describe("edit project: the HubSpot Project of an existing project", () => {
  const project = { id: "p1", client_id: "c1", client_name: "Acme", name: "Aurora", status: "制作中" };
  const languages = [{ id: "a", project_id: "p1", status: "制作中" }, { id: "b", project_id: "p1", status: "待分配" }];
  const editor = (hubspot: Summary, extra: Row = {}) => {
    const refreshed: number[] = [];
    const node = React.createElement("div", { className: "modal-grid" }, React.createElement(L.HubSpotProjectLinkEditor, { locale: "zh", summary: hubspot, project, languages, canLink: true, refresh: () => { refreshed.push(1); }, ...extra }));
    return { node, refreshed };
  };

  it("shows the linked Project and offers no change here", async () => {
    serverLinks.p1 = { linkId: "link-1", autoTicket: true };
    await render(editor(summary({ projectLinks: [projectLink({ boundProjects: [{ projectId: "p1", autoTicket: true }], bindingCount: 2 })] })).node);
    assert.match(text(field()!), /Spring Campaign/);
    assert.match(text(field()!), /Project #501000001/);
    assert.match(text(field()!), /自动创建工单：开/);
    assert.match(text(field()!), /目前不能在此解除关联或调整自动创建工单。/);
    assert.doesNotMatch(text(field()!), /「HubSpot 项目」页/, "no pointing to a page that cannot change it yet (Codex review 4, F03)");
    assert.ok(!picker());
  });

  it("offers nothing to an account that may not link this project", async () => {
    await render(editor(summary(), { canLink: false }).node);
    assert.ok(!field());
    await render(editor(summary({ sharedBinding: undefined })).node);
    assert.ok(!field());
  });

  it("links at once with its own button; a project that already has language versions starts with automatic Tickets off", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => ({ status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: String((call.body?.projectIds as string[])[0]), autoTicket: false }], baselineTicketIds: [] } });
    const { node, refreshed } = editor(summary());
    await render(node);
    await openPicker();
    await choose("Spring Campaign");
    const auto = field()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    assert.equal(auto.checked, false);
    await toggle(auto);
    assert.match(text(field()!), /将为 2 个语言版本创建工单/);
    await toggle(auto);
    await click("确认关联");
    await flush(6);
    // The field read the project from the server before anything else; the attempt goes on from the version read (D03, D05).
    assert.deepEqual([calls[0].method, calls[0].url, calls[0].query], ["GET", opsPath, "?projectId=p1"]);
    assert.deepEqual(calls.filter(call => call.method !== "GET").map(call => call.url), [opsPath, `${api}/link-1/bindings`]);
    assert.deepEqual(opens()[0].body?.versions, { p1: 0 });
    assert.deepEqual(sentLink(binds()[0]), { revision: 7, projectIds: ["p1"], autoTicket: false, firstLink: null });
    assert.equal(refreshed.length, 1);
    assert.match(text(field()!), /已关联。/);
  });

  it("R8-02: the open edit form shows the first link when the refreshed summary arrives", async () => {
    routes[`GET ${api}/candidates`] = listed([firstLink({ needsCompanyConfirmation: true })]);
    routes[`POST ${api}/link-2/bindings`] = () => ({ status: 200, body: { linkId: "link-2", revision: 4, first: true, bound: [{ projectId: "p1", autoTicket: true }], baselineTicketIds: [] } });
    await render(editor(summary(), { languages: [] }).node);
    await openPicker();
    await choose("Autumn Launch");
    const dialog = confirmDialog()!;
    await toggle([...dialog.querySelectorAll("label")].find(label => text(label).includes("确认 HubSpot 公司"))?.querySelector("input"));
    await click("确认关联", dialog);
    await flush(6);
    assert.match(text(field()!), /关联已生效。/);

    const pending = later<void>();
    routes[`GET ${opsPath}`] = async call => { await pending.promise; return readAttempts(call); };
    const linked = summary({ projectLinks: [projectLink({ id: "link-2", ...targets["link-2"], revision: 4, boundProjects: [{ projectId: "p1", autoTicket: true }], bindingCount: 1 })] });
    // Keep the editor mounted, as on a workbench refresh. The render helper unmounts it first.
    await React.act(async () => root.render(editor(linked, { languages: [] }).node));
    assert.match(text(field()!), /关联已生效。/);
    assert.doesNotMatch(text(field()!), /尚未关联/);
    await React.act(async () => pending.release());
    await flush(6);
    assert.match(text(field()!), /目前不能在此解除关联或调整自动创建工单。/);
    assert.match(text(field()!), /Autumn Launch.*Project #501000002.*自动创建工单：开.*已关联。/);
  });

  it("confirms a first link in the dialog, and keeps a refusal there with its reason", async () => {
    let attempts = 0;
    routes[`GET ${api}/candidates`] = listed([firstLink()]);
    routes[`POST ${api}/link-2/bindings`] = () => { attempts += 1; return attempts === 1
      ? { status: 409, body: { error: "Refused.", code: "HUBSPOT_BIND_REFUSED", rejected: [{ projectId: "p1", code: "PROJECT_PAUSED" }] } }
      : { status: 200, body: { linkId: "link-2", revision: 4, first: true, bound: [{ projectId: "p1", autoTicket: false }], baselineTicketIds: ["7001"] } }; };
    const { node, refreshed } = editor(summary());
    await render(node);
    await openPicker();
    await choose("Autumn Launch");
    const dialog = confirmDialog()!;
    assert.equal(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, false);
    await click("确认关联", dialog);
    await flush(6);
    assert.match(confirmDialog()!.querySelector('[role="alert"]')?.textContent ?? "", /本项目已暂停，恢复后才能关联。/);
    assert.equal(refreshed.length, 0);
    await click("确认关联", confirmDialog()!);
    await flush(6);
    assert.ok(!confirmDialog());
    assert.equal(refreshed.length, 1);
  });

  it("links nothing and asks again when the number of Tickets to create changed in the meantime", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => call.body?.confirmedCandidates === 5
      ? { status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: "p1", autoTicket: true }], baselineTicketIds: [] } }
      : { status: 409, body: { error: "Changed.", code: "HUBSPOT_TICKET_PREVIEW_CHANGED", candidates: 5 } };
    const { node, refreshed } = editor(summary());
    await render(node);
    await openPicker();
    await choose("Spring Campaign");
    await toggle(field()!.querySelector('input[type="checkbox"]'));
    await click("确认关联");
    await flush(6);
    assert.equal(refreshed.length, 0, "nothing was linked");
    assert.match(field()!.querySelector('[role="alert"]')?.textContent ?? "", /待创建的工单数已变为 5 张。请核对后重新关联。/);
    assert.match(text(field()!), /将为 5 个语言版本创建工单/);
    await click("确认关联");
    await flush(6);
    assert.deepEqual(binds().map(call => call.body?.confirmedCandidates), [2, 5]);
    assert.deepEqual(opens().map(call => (call.body?.versions as Row).p1), [0, ops[0].openedMs], "the second attempt goes on from the version the first one made");
    assert.equal(refreshed.length, 1);
    assert.match(text(field()!), /已关联。/);
  });

  // Codex review 1, F04: the default follows the language versions the project has, not the Tickets still to create.
  it("starts with automatic Tickets off for a project whose language versions are all delivered", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: "p1", autoTicket: false }], baselineTicketIds: [] } });
    await render(editor(summary(), { languages: [{ id: "a", project_id: "p1", status: "已交付" }, { id: "b", project_id: "p1", status: "已交付" }] }).node);
    await openPicker();
    await choose("Spring Campaign");
    assert.equal(field()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, false);
    await click("确认关联");
    await flush(6);
    assert.equal(binds()[0]?.body?.autoTicket, false);
    // Only terminated versions: the project has none that count, as on the server. (Another project, as far as the server
    // is concerned.)
    calls = [];
    freshServer();
    await render(editor(summary(), { languages: [{ id: "a", project_id: "p1", status: "已终止" }] }).node);
    await openPicker();
    await choose("Spring Campaign");
    assert.equal(field()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, true);
  });

  // F10: the link is its own action inside the project's edit form.
  it("does not hold the edit form back with its company confirmation, and reports through the page when the form is closed while linking", async () => {
    let release = () => {};
    routes[`GET ${api}/candidates`] = listed([candidate({ needsCompanyConfirmation: true, clientId: null, clientName: null })]);
    routes[`POST ${api}/link-1/bindings`] = () => new Promise(resolve => { release = () => resolve({ status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } }); });
    const announced: [string, string | undefined][] = [];
    await render(editor(summary(), { announce: (message: string, kind?: string) => { announced.push([message, kind]); } }).node);
    await openPicker();
    await choose("Spring Campaign");
    const confirm = [...field()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(item => /确认 HubSpot 公司/.test(text(item.closest("label")!)))!;
    assert.equal(confirm.required, false, "saving the project's own fields is not blocked by a link that was not confirmed");
    assert.equal(confirm.getAttribute("aria-required"), "true");
    assert.match(text(confirm.closest("label")!), /仅对该 HubSpot 项目生效，不改动客户与公司的对应设置。/);
    assert.equal(button("确认关联")!.disabled, true);
    await toggle(confirm);
    await click("确认关联");
    await React.act(async () => root.render(null));
    release();
    await flush(8);
    assert.deepEqual(announced, [["项目「Aurora」尚未关联到 HubSpot 项目。暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。", "error"]]);
  });
});


/* ---------- the edit form: Codex review 2 ---------- */
describe("edit project: how a link ended is never guessed (N06, N07, N08)", () => {
  const project = { id: "p1", client_id: "c1", client_name: "Acme", name: "Aurora", status: "制作中" };
  const languages = [{ id: "a", project_id: "p1", status: "制作中" }];
  const editor = (extra: Row = {}) => {
    const refreshed: number[] = [], announced: [string, string | undefined][] = [];
    const node = React.createElement("div", { className: "modal-grid" }, React.createElement(L.HubSpotProjectLinkEditor, { locale: "zh", summary: summary(), project, languages, canLink: true,
      refresh: () => { refreshed.push(1); }, announce: (message: string, kind?: string) => { announced.push([message, kind]); }, ...extra }));
    return { node, refreshed, announced };
  };
  const linkOf = `${api}/link-1/bindings/p1`;
  const settles = settlings;
  const lost = () => { throw new Error("network"); };
  const alert = () => field()!.querySelector('[role="alert"]')?.textContent ?? "";
  const writes = () => calls.filter(call => call.method !== "GET").map(call => [call.method, call.url]);

  it("D05: a stale positive summary cannot name a previous target or override the server's automatic ticket setting", async () => {
    const old = summary({ projectLinks: [projectLink({ boundProjects: [{ projectId: "p1", autoTicket: true }] })] });
    await render(editor({ summary: old }).node);
    assert.ok(picker());
    assert.doesNotMatch(text(field()!), /Spring Campaign/);
    serverLinks.p1 = { linkId: "link-1", autoTicket: false };
    await render(editor({ summary: old }).node);
    assert.match(text(field()!), /自动创建工单：关/);
    const op = opened({ projectId: "p1", linkId: "link-9" });
    await render(editor({ summary: { ...old, sharedBinding: false }, owned: true, canLink: false }).node);
    assert.ok(button("重新核对"));
    assert.doesNotMatch(text(field()!), /Spring Campaign/);
    end(op, "voided");
    routes[`GET ${opsPath}`] = lost;
    await render(editor({ summary: old }).node);
    assert.ok(button("重新读取"));
    assert.doesNotMatch(text(field()!), /Spring Campaign/);
  });

  it("D06: changing sign-in during refusal cleanup stops the follow-up lookup and reread", async () => {
    const cleanup = later<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 409, body: { code: "HUBSPOT_BIND_REFUSED", rejected: [{ projectId: "p1", code: "ALREADY_LINKED" }] } });
    routes[SETTLE] = () => cleanup.promise;
    await render(editor().node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    assert.equal(settles().length, 1);
    freshPage();
    const count = calls.length;
    cleanup.release(settleAttempt(settles()[0]));
    await flush(8);
    assert.deepEqual(calls.slice(count), []);
  });

  it("D06: an unknown result queued for closing is private to the sign-in that submitted it", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    const form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    assert.ok(button("重新核对"));
    freshPage();
    await render(null);
    assert.deepEqual(form.announced, []);
  });

  it("D05: a delayed success after close cannot name the project that has since been replaced", async () => {
    const response = later<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => response.promise;
    const form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await render(null);
    end(ops[0], "linked");
    opened({ projectId: "p1", linkId: "link-9", state: "linked" });
    serverLinks.p1 = { linkId: "link-9", autoTicket: true };
    response.release({ status: 200, raw: JSON.stringify({ linkId: "link-1", bound: [{ projectId: "p1", autoTicket: false }] }), body: null });
    await flush(8);
    assert.deepEqual(form.announced, []);
  });

  it("D05: an unrecognizable rejection and a lost settlement cannot be called unlinked", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 408, raw: "<html>timeout</html>", body: null });
    routes[SETTLE] = lost;
    await render(editor().node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.ok(button("重新核对"));
    assert.ok(!button("确认关联"));
  });

  it("D05: a delayed refusal cannot announce unlinked after settlement reports a newer choice", async () => {
    const response = later<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => response.promise;
    const form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await render(null);
    end(ops[0], "refused");
    opened({ projectId: "p1", linkId: "link-9", state: "linked" });
    serverLinks.p1 = { linkId: "link-9", autoTicket: true };
    response.release({ status: 503, body: { code: "HUBSPOT_UNAVAILABLE", error: "Unavailable" } });
    await flush(8);
    assert.deepEqual(form.announced, []);
  });

  it("D05: a rejected response cannot override a committed link found by settlement", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 503, body: { code: "HUBSPOT_BUSY", error: "Busy" } });
    routes[SETTLE] = settledAs(true, { autoTicket: false });
    await render(editor().node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(8);
    assert.match(text(field()!), /已关联。/);
    assert.doesNotMatch(text(field()!), /尚未关联/);
  });

  it("D05: a recovered attempt has no remembered automatic ticket choice to compare with", async () => {
    opened({ projectId: "p1" });
    routes[SETTLE] = settledAs(true, { autoTicket: false });
    await render(editor().node);
    await click("重新核对");
    await flush(6);
    assert.doesNotMatch(text(field()!), /与所选不同/);
    assert.match(text(field()!), /自动创建工单.*关/);
  });

  it("an attempt that nobody can answer for is settled again by the PM; the field is not left busy, and the choice is not dropped as if it were not linked", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 200, body: null, raw: "{" });
    routes[SETTLE] = lost;
    const { node, refreshed } = editor();
    await render(node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.match(alert(), /网络异常或超时，暂时无法确认是否已关联到 HubSpot 项目「Spring Campaign」。请点击「重新核对」。/);
    assert.doesNotMatch(alert(), /尚未关联/);
    assert.equal(button("重新核对", field()!)!.disabled, false, "the field is released");
    assert.equal(field()!.querySelector<HTMLButtonElement>("[data-hs-pl-clear]")!.disabled, true);
    assert.equal(refreshed.length, 0);
    // It was made.
    routes[SETTLE] = settledAs(true);
    await click("重新核对");
    await flush(6);
    assert.match(text(field()!), /已关联。/);
    assert.deepEqual(writes(), [["POST", opsPath], ["POST", `${api}/link-1/bindings`], ["POST", settleOf(0)], ["POST", settleOf(0)]], "the attempt, the link once, and what settles it");
    assert.deepEqual(settles().map(call => call.body), [{ projectId: "p1" }, { projectId: "p1" }]);
    assert.equal(refreshed.length, 1);
  });

  it("settled and not there: said as checked and ended at once, and the PM links again or drops the choice", async () => {
    let attempts = 0;
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => { attempts += 1; if (attempts === 1) throw new Error("network");
      return { status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: String((call.body?.projectIds as string[])[0]), autoTicket: false }], baselineTicketIds: [] } }; };
    routes[SETTLE] = settledAs(false);
    const { node, refreshed } = editor();
    await render(node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.equal(alert(), "已核对：尚未关联到 HubSpot 项目「Spring Campaign」，此前未收到响应的关联请求已作废。");
    assert.ok(!button("重新核对", field()!) && button("确认关联", field()!));
    assert.equal(field()!.querySelector<HTMLButtonElement>("[data-hs-pl-clear]")!.disabled, false);
    await click("确认关联");
    await flush(6);
    assert.equal(attempts, 2);
    assert.match(text(field()!), /已关联。/);
    assert.equal(refreshed.length, 1);
  });

  it("\"already linked\" is read, never settled: linked elsewhere, not known, or found with another setting, each said as it is", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 409, body: { error: "Refused.", code: "HUBSPOT_BIND_REFUSED", rejected: [{ projectId: "p1", code: "ALREADY_LINKED" }], reasons: [], company: null } });
    routes[`GET ${linkOf}`] = readAs(false, { elsewhere: true });
    let form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.match(alert(), /本项目已关联到另一个 HubSpot 项目，没有关联到「Spring Campaign」。请刷新后查看。/);
    // Codex review 4 (F01): until the list has that link, nothing else is offered, and nothing says it is not linked.
    assert.ok(!picker() && !button("确认关联", field()!), "nothing to link here");
    assert.doesNotMatch(text(field()!), /尚未关联/);
    assert.equal(form.refreshed.length, 1);
    // Not readable: nothing is said about where it is linked.
    routes[`GET ${linkOf}`] = () => ({ status: 200, body: { linked: false, elsewhere: "yes" } });
    form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.equal(alert(), "本项目已有 HubSpot 项目关联，但暂时无法核实是否为「Spring Campaign」。请点击「重新核对」。");
    // The PM chose automatic Tickets off (the default for a project with language versions); the link that is there has them on.
    calls = [];
    routes[`GET ${linkOf}`] = readAs(true, { autoTicket: true });
    await click("重新核对");
    await flush(6);
    assert.match(text(field()!), /已关联到 HubSpot 项目「Spring Campaign」，但自动创建工单目前是开启的，与所选不同。/);
    assert.doesNotMatch(text(field()!), /「HubSpot 项目」页/, "no pointing to a page that cannot change it yet");
    assert.deepEqual(writes(), [], "reading again writes nothing");
  });

  it("M04: once the link is made the field no longer says that the project is not linked, even before the list is read again", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = call => ({ status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: "p1", autoTicket: Boolean(call.body?.autoTicket) }], baselineTicketIds: [] } });
    // The list is not read again (or that read fails): the summary still has no link for the project.
    const { node } = editor();
    await render(node);
    assert.match(text(field()!), /该项目尚未关联 HubSpot 项目。/);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.match(text(field()!), /已关联。/);
    assert.doesNotMatch(text(field()!), /尚未关联/);
    assert.ok(!picker(), "nothing more is chosen for a project that is linked");
    assert.match(text(field()!), /Spring Campaign/, "what it was linked to stays in view");
    // The list is read again and has the link (Codex review 4, F03): shown as linked, with no page to go to.
    await render(editor({ summary: summary({ projectLinks: [projectLink({ boundProjects: [{ projectId: "p1", autoTicket: false }], bindingCount: 1 })] }) }).node);
    assert.match(text(field()!), /自动创建工单：关/);
    assert.doesNotMatch(text(field()!), /「HubSpot 项目」页|尚未关联/);
  });

  it("F02 (decision B): an attempt nobody could answer for is settled first in the edit form, from any form or sign-in of the same account; another account is told only until when it holds the project", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    let form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.ok(button("重新核对", field()!));
    // Closed, signed out and in again as the same account, and opened again: the server keeps the attempt, and nothing can
    // be chosen before it is settled.
    await React.act(async () => root.render(null));
    session.resetTabSession();
    freshPage();
    form = editor();
    await render(form.node);
    assert.ok(!picker(), "nothing to choose while the last link is not settled");
    assert.match(text(field()!), /上次关联到 HubSpot 项目「Spring Campaign」的结果尚未确认。/);
    assert.match(text(field()!), /Project #501000001/);
    routes[SETTLE] = settledAs(true);
    await click("重新核对");
    await flush(6);
    assert.match(text(field()!), /已关联/);
    assert.deepEqual(settles().map(call => [call.url, call.body]), [[settleOf(0), { projectId: "p1" }], [settleOf(0), { projectId: "p1" }]], "settled for the attempt that was sent");
    assert.equal(form.refreshed.length, 1);
    // Opened again before the list has the link: the server says it is linked, and nothing is offered.
    form = editor();
    await render(form.node);
    assert.ok(!picker() && !button("重新核对"));
    assert.match(text(field()!), /本项目已有 HubSpot 项目关联，刷新后可在此查看。/);
    // Another account's attempt holds the project (its manager changed since): only until when, and nothing to choose.
    freshServer();
    opened({ projectId: "p1", mine: false });
    form = editor();
    await render(form.node);
    assert.ok(!picker() && !button("重新核对"));
    assert.match(text(field()!), /本项目有一次关联尚未返回结果，请于 \d{2}:\d{2} 之后重试。/);
    assert.doesNotMatch(text(field()!), /Spring Campaign/, "another account's HubSpot Project is not named");
  });

  it("D05: an attempt left open by a page that is gone holds its project only until it expires: then the project is linked from the version it made", async () => {
    const gone = opened({ projectId: "p1", openedMs: clock - 700_000, expiresMs: clock - 100_000 });
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: "p1", autoTicket: false }], baselineTicketIds: [] } });
    await render(editor().node);
    assert.ok(picker(), "an attempt that expired holds nothing: the project can be linked");
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.match(text(field()!), /已关联。/);
    assert.deepEqual(opens()[0].body?.versions, { p1: gone.openedMs });
    assert.equal(gone.state, "voided", "the expired attempt is voided by the next opening");
  });

  it("D05: the field goes by what the server says, read first: until it is read nothing can be chosen, and a read that fails or is not the answer offers to read again", async () => {
    const reading = later<Reply>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`GET ${opsPath}`] = () => reading.promise;
    await render(editor().node);
    assert.match(text(field()!), /正在读取本项目的 HubSpot 关联…/);
    assert.ok(!picker(), "nothing to choose before the server is read");
    reading.release({ status: 503, body: null, raw: "<html>busy</html>" });
    await flush(4);
    assert.match(alert(), /未能读取本项目的 HubSpot 关联情况，暂时不能关联。/);
    assert.ok(!picker());
    delete routes[`GET ${opsPath}`];
    await click("重新读取", field()!);
    await flush(4);
    assert.ok(picker());
    for (const body of [{ projectId: "p2", current: { status: "unlinked" }, version: 0, operation: null }, { projectId: "p1", current: { status: "linked" }, version: 0, operation: null },
      { projectId: "p1", current: { status: "unlinked" }, version: -1, operation: null }, { projectId: "p1", current: { status: "unlinked" }, version: 0, operation: { state: "open", mine: true, live: true, expiresMs: 1, endedMs: null } },
      { projectId: "p1", current: { status: "unlinked" }, version: 0, operation: { state: "voided", mine: false, live: true, expiresMs: 1, endedMs: 1 } }]) {
      routes[`GET ${opsPath}`] = () => ({ status: 200, body });
      await render(editor().node);
      assert.ok(!picker(), JSON.stringify(body));
      assert.ok(button("重新读取", field()!), JSON.stringify(body));
    }
  });

  it("D05: where linking is off or the project can take no new link, an attempt of this account's own that has no result yet is still settled here, and nothing else is shown", async () => {
    await render(editor({ canLink: false, owned: true }).node);
    assert.ok(!field());
    await render(editor({ summary: summary({ sharedBinding: undefined }) }).node);
    assert.ok(!field());
    opened({ projectId: "p1" });
    for (const extra of [{ canLink: false, owned: true }, { summary: summary({ sharedBinding: undefined }) }]) {
      await render(editor(extra).node);
      assert.match(text(field()!), /上次关联到 HubSpot 项目「Spring Campaign」的结果尚未确认。/, Object.keys(extra).join());
    }
    routes[SETTLE] = settledAs(false);
    await click("重新核对");
    await flush(6);
    assert.equal(alert(), "已核对：尚未关联到 HubSpot 项目「Spring Campaign」，此前未收到响应的关联请求已作废。");
    assert.ok(!picker(), "settled, and still nothing to link here");
  });

  it("D03: an attempt opened elsewhere since the field read the project is the latest choice: this one is not opened, and the field shows what the server has now", async () => {
    for (const elsewhere of ["linked", "voided"] as const) {
      calls = [];
      freshServer();
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      await render(editor().node);
      await openPicker();
      await choose("Spring Campaign");
      // Another form of this account links the project, or tries and leaves it, meanwhile.
      opened({ projectId: "p1", state: elsewhere });
      if (elsewhere === "linked") serverLinks.p1 = { linkId: "link-1", autoTicket: false };
      await click("确认关联");
      await flush(6);
      assert.deepEqual(binds(), [], `${elsewhere}: nothing is linked for a choice that is not the latest`);
      assert.equal(opens().length, 1, elsewhere);
      if (elsewhere === "linked") assert.match(text(field()!), /本项目已有 HubSpot 项目关联，刷新后可在此查看。/);
      else {
        assert.equal(alert(), "本项目的关联状态已变更，列表已刷新。请重新选择。");
        assert.ok(picker(), "chosen again, from the version read now");
      }
    }
  });

  it("F02 (decision B): an attempt holds its project from the moment it is opened: a form opened meanwhile offers only to settle it, and a form closed before its link is sent voids it and sends nothing", async () => {
    const reading = later<Reply>();
    let reads = 0;
    routes[`GET ${api}/candidates`] = () => { reads += 1; return reads === 2 ? reading.promise : listed([candidate()])(); };
    routes[`POST ${api}/link-1/bindings`] = lost;
    await render(editor().node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    // A is opened and reads the Project again; its form is closed meanwhile.
    await React.act(async () => root.render(null));
    await render(editor().node);
    assert.ok(!picker(), "nothing to choose while A holds the project");
    assert.match(text(field()!), /上次关联到 HubSpot 项目「Spring Campaign」的结果尚未确认。/);
    // A's read ends: its form is gone, so A is voided and no link is sent.
    reading.release(listed([candidate()])());
    await flush(10);
    assert.deepEqual(binds(), [], "no link is sent by a form that was closed before sending it");
    assert.deepEqual(settles().map(call => call.url), [settleOf(0)], "A is voided");
    assert.equal(ops[0].state, "voided");
    // The form that is open settles A: ended, not linked, and the project can be linked.
    await click("重新核对");
    await flush(6);
    assert.equal(alert(), "已核对：尚未关联到 HubSpot 项目「Spring Campaign」，此前未收到响应的关联请求已作废。");
    assert.ok(picker());
  });

  it("D03: a form closed while its attempt is being opened reads nothing more and sends no link: the attempt is voided at once", async () => {
    const opening = later<void>();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${opsPath}`] = async call => { await opening.promise; return openAttempt(call); };
    routes[`POST ${api}/link-1/bindings`] = lost;
    const form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    const reads = calls.filter(call => call.url === `${api}/candidates`).length;
    await React.act(async () => root.render(null));
    opening.release();
    await flush(8);
    assert.equal(calls.filter(call => call.url === `${api}/candidates`).length, reads, "the Project is not read again for a form that is gone");
    assert.deepEqual(binds(), []);
    assert.deepEqual(settles().map(call => call.url), [settleOf(0)], "the attempt is voided");
    assert.equal(ops[0].state, "voided");
    assert.deepEqual(form.announced, [], "nothing to say: nothing was sent");
  });

  it("F02 (decision B): a link answered late after its attempt was settled from another form changes nothing and says nothing; the newer attempt is the one that is settled", async () => {
    for (const late of ["refused", "no answer", "502"] as const) {
      calls = [];
      freshServer();
      const first = later<Reply>();
      let sent = 0;
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = () => { sent += 1; if (sent === 1) return first.promise; throw new Error("network"); };
      routes[SETTLE] = settledAs(false);
      // A is sent, and its edit form is closed while A is on its way.
      const a = editor();
      await render(a.node);
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联");
      await flush(4);
      await React.act(async () => root.render(null));
      // Another form settles A (voided), and sends B at the revision the Project has now: not answered, nor its settling.
      let form = editor();
      await render(form.node);
      await click("重新核对");
      await flush(6);
      routes[`GET ${api}/candidates`] = listed([candidate({ revision: 8 })]);
      routes[SETTLE] = lost;
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联");
      await flush(6);
      assert.equal(ops[1].state, "open", late);
      // A's own answer comes late: A has ended, so its link is refused as ended, or nothing is answered. What A asks then
      // names A, and is answered with B's version: A is not the latest, and says nothing.
      routes[SETTLE] = settledAs(false);
      const before = settles().length;
      if (late === "refused") first.release({ status: 409, body: { error: "Changed.", code: "HUBSPOT_CONFLICT" } });
      else if (late === "502") first.release({ status: 502, body: { error: "Bad gateway." } }); else first.fail(new Error("network"));
      await flush(8);
      assert.deepEqual(a.announced, [], `${late}: nothing is said for A`);
      assert.deepEqual(settles().slice(before).map(call => call.url), [settleOf(0)], `${late}: what A asks names A`);
      assert.equal(ops[1].state, "open", `${late}: B is untouched`);
      form = editor();
      await render(form.node);
      assert.match(text(field()!), /上次关联到 HubSpot 项目「Spring Campaign」的结果尚未确认。/, `${late}: B is still to be settled`);
      await click("重新核对");
      await flush(6);
      assert.equal(settles().at(-1)?.url, settleOf(1), `${late}: it is B that is settled`);
      assert.ok(picker());
    }
  });

  it("F02 (decision B): after signing out and in, what the sign-in before had going sends nothing more and says nothing", async () => {
    for (const late of ["the link", "its settling"] as const) {
      calls = [];
      freshServer();
      const answer = later<Reply>();
      let posts = 0, settling = 0;
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = () => { posts += 1; if (posts === 1 && late === "the link") return answer.promise; throw new Error("network"); };
      routes[SETTLE] = call => { settling += 1; return settling === 1 && late === "its settling" ? answer.promise.then(() => settledAs(false)(call)) : settledAs(false)(call); };
      const first = editor();
      await render(first.node);
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联");
      await flush(4);
      await React.act(async () => root.render(null));
      session.resetTabSession();
      freshPage();
      const sent = writes().length;
      answer.release({ status: 409, body: { error: "Changed.", code: "HUBSPOT_CONFLICT" } });
      await flush(8);
      assert.deepEqual(writes().slice(sent), [], `${late}: nothing more is sent`);
      assert.deepEqual(first.announced, [], `${late}: nothing is said for the sign-in before`);
      // The account's new sign-in goes by what the server says.
      await render(editor().node);
      assert.ok(picker(), `${late}: the attempt has ended, and the project can be linked`);
    }
  });

  it("F02 (decision B): an edit form closed while its link is not known says once where it is settled, naming the AIGC project only", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = lost;
    const form = editor();
    await render(form.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.ok(button("重新核对", field()!));
    assert.deepEqual(form.announced, []);
    await React.act(async () => root.render(null));
    await flush();
    assert.deepEqual(form.announced, [["项目「Aurora」的关联结果尚未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。", "error"]]);
    // Checked again in the form (ended): closing it says nothing more.
    freshServer();
    const again = editor();
    await render(again.node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    routes[SETTLE] = settledAs(false);
    await click("重新核对");
    await flush(6);
    await React.act(async () => root.render(null));
    await flush();
    assert.deepEqual(again.announced, [], "known in the form: nothing more is said when it is closed");
  });

  it("F02 (decision B): the tab's storage plays no part: with writes to it refused, an attempt still holds its project and is settled in the edit form, and nothing of it is stored", async () => {
    const setItem = window.Storage.prototype.setItem, written: string[] = [];
    window.Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      written.push(key);
      if (/hubspot|lineage/i.test(key)) throw new Error("QuotaExceededError");
      return setItem.call(this, key, value);
    };
    try {
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = lost;
      routes[SETTLE] = lost;
      await render(editor().node);
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联");
      await flush(6);
      await React.act(async () => root.render(null));
      await render(editor().node);
      assert.match(text(field()!), /上次关联到 HubSpot 项目「Spring Campaign」的结果尚未确认。/, "held by the server, whatever the tab could keep");
      assert.equal(binds().length, 1, "one link was sent");
      routes[SETTLE] = settledAs(false);
      await click("重新核对");
      await flush(6);
      assert.equal(alert(), "已核对：尚未关联到 HubSpot 项目「Spring Campaign」，此前未收到响应的关联请求已作废。");
      assert.deepEqual(written.filter(key => /hubspot|lineage/i.test(key)), [], "nothing of a link or a sign-in is written to the tab");
      assert.deepEqual(Object.keys(sessionStorage).filter(key => /hubspot|lineage/i.test(key)), []);
    } finally { window.Storage.prototype.setItem = setItem; }
  });

  it("F03 (review 5): a link found with another setting, then the list read again: the setting it has, and no page to go to", async () => {
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = lost;
    routes[SETTLE] = settledAs(true, { autoTicket: true });
    await render(editor().node);
    await openPicker();
    await choose("Spring Campaign");
    await click("确认关联");
    await flush(6);
    assert.match(text(field()!), /已关联到 HubSpot 项目「Spring Campaign」，但自动创建工单目前是开启的，与所选不同。/);
    await render(editor({ summary: summary({ projectLinks: [projectLink({ boundProjects: [{ projectId: "p1", autoTicket: true }], bindingCount: 1 })] }) }).node);
    assert.match(text(field()!), /自动创建工单：开/);
    assert.doesNotMatch(text(field()!), /「HubSpot 项目」页|尚未关联/);
  });

  // ---- Codex review 6 ----
  // ---- Codex review 7 ----
  it("F02 (review 7): the first-link confirmation stays the same dialog, with the focus in it, while the Project is read again", async () => {
    let release!: (value: Reply) => void;
    const reading = new Promise<Reply>(resolve => { release = resolve; });
    let reads = 0;
    routes[`GET ${api}/candidates`] = () => { reads += 1; return reads === 2 ? reading : listed([firstLink()])(); };
    routes[`POST ${api}/link-2/bindings`] = () => ({ status: 200, body: { linkId: "link-2", revision: 4, first: true, bound: [{ projectId: "p1", autoTicket: false }], baselineTicketIds: [] } });
    await render(editor().node);
    await openPicker();
    await choose("Autumn Launch");
    const dialog = confirmDialog();
    assert.ok(dialog, "the first link is confirmed in its dialog");
    for (const box of dialog.querySelectorAll('input[type="checkbox"]')) await toggle(box);
    await click("确认关联", dialog);
    assert.equal(confirmDialog(), dialog, "the same dialog, not one made again");
    assert.ok(dialog.contains(document.activeElement), "the focus is still in it");
    release(listed([firstLink()])());
    await flush(8);
    assert.ok(!confirmDialog());
    assert.match(text(field()!), /已关联/);
  });

  it("F02 (review 7): signed in again on the same page (the tab's proof unchanged, its sign-in new): an operation of the sign-in before sends nothing more and says nothing", async () => {
    for (const at of ["while the Project is read again", "after it was sent"] as const) {
      calls = [];
      freshPage();
      freshServer();
      let release!: (value: Reply) => void;
      const late = new Promise<Reply>(resolve => { release = resolve; });
      let reads = 0;
      routes[`GET ${api}/candidates`] = () => { reads += 1; return reads === 2 && at === "while the Project is read again" ? late : listed([candidate()])(); };
      routes[`POST ${api}/link-1/bindings`] = () => late;
      routes[SETTLE] = lost;
      const first = editor();
      await render(first.node);
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联");
      await flush(4);
      await React.act(async () => root.render(null));
      const sent = writes().length;
      // The page comes back and is signed in again with a password: the proof is as it was, the sign-in is new.
      session.beginTabSignIn(); session.confirmTabSession();
      release(at === "after it was sent" ? { status: 502, body: { error: "Bad gateway." } } : listed([candidate()])());
      await flush(8);
      assert.deepEqual(writes().slice(sent), [], `${at}: nothing more is sent`);
      assert.deepEqual(first.announced, [], `${at}: nothing is said`);
    }
  });

  it("M02: closed, and another sign-in by the time the Project was read again: no link is sent and nothing is said", async () => {
    const { resetTabSession } = await import("../lib/tab-session.ts");
    const again = (() => { let release!: (value: Reply) => void; const promise = new Promise<Reply>(resolve => { release = resolve; }); return { promise, release }; })();
    routes[`GET ${api}/candidates`] = listed([candidate()]);
    routes[`POST ${api}/link-1/bindings`] = () => ({ status: 200, body: { linkId: "link-1", revision: 8, first: false, bound: [{ projectId: "p1", autoTicket: false }], baselineTicketIds: [] } });
    const { node, announced, refreshed } = editor();
    await render(node);
    await openPicker();
    await choose("Spring Campaign");
    routes[`GET ${api}/candidates`] = () => again.promise;
    await click("确认关联");
    await React.act(async () => root.render(null));
    resetTabSession();
    again.release(listed([candidate()])());
    await flush(8);
    // The attempt was opened before the Project was read; then nothing more is sent (no link, and no settling for a
    // sign-in that is not the one that opened it) and nothing is said.
    assert.deepEqual([writes(), announced, refreshed], [[["POST", opsPath]], [], []]);
  });
});

/* ---------- the project's own page ---------- */
describe("project detail: the HubSpot Project it belongs to (R5.2)", () => {
  const project = { id: "p1", client_id: "c1", name: "Aurora", status: "制作中", project_owner_email: "pm@example.test" };
  const bar = (hubspot: Summary) => React.createElement(P.HubSpotProjectLinks, { summary: hubspot, project, languages: [], locale: "zh", refresh: () => {}, accountEmail: "pm@example.test" });
  it("shows the Project's name next to its ID, for a shared and for a one-to-one link", async () => {
    await render(bar(summary({ projectLinks: [projectLink({ boundProjects: [{ projectId: "p1", autoTicket: true }], bindingCount: 2 })] })));
    assert.match(text(document.querySelector(".hs-summary")!), /HubSpot 项目\s*Spring Campaign\s*#501000001/);
    await render(bar(summary({ projectLinks: [projectLink({ projectId: "p1", bindingModel: undefined, boundProjects: undefined, bindingCount: undefined, name: "Deseret Title" })] })));
    assert.match(text(document.querySelector(".hs-summary")!), /Deseret Title/);
  });
  it("N12: where linking is not switched on, a one-to-one link is shown as before, by its ID only", async () => {
    await render(bar(summary({ sharedBinding: undefined, projectLinks: [projectLink({ projectId: "p1", bindingModel: undefined, boundProjects: undefined, bindingCount: undefined, name: "Deseret Title" })] })));
    assert.ok(!document.querySelector(".hs-project-name"));
    assert.match(text(document.querySelector(".hs-summary")!), /HubSpot 项目\s*#501000001/);
    // A shared link is only there once linking was on: it keeps its name for whoever may see it.
    await render(bar(summary({ sharedBinding: undefined, projectLinks: [projectLink({ boundProjects: [{ projectId: "p1", autoTicket: true }], bindingCount: 2 })] })));
    assert.match(text(document.querySelector(".hs-project-name")!), /Spring Campaign/);
  });
  it("shows no name while a change of company waits for a review", async () => {
    await render(bar(summary({ projectLinks: [projectLink({ name: null, syncState: "pending_review", flags: ["ownership_changed"], boundProjects: [{ projectId: "p1", autoTicket: true }] })] })));
    const facts = document.querySelector(".hs-summary")!;
    assert.match(text(facts), /HubSpot 项目\s*#501000001/);
    assert.ok(!facts.querySelector(".hs-project-name"));
  });
});

/* ---------- the project list ---------- */
describe("project list: the HubSpot Project of each project", () => {
  const platform = (hubspot: Summary | null) => ({
    account: { email: "pm@example.test", name: "PM", access: "project" }, permissions: { "projects.manage": true },
    projects: [
      { id: "p1", name: "Aurora", client_id: "c1", client_name: "Acme", status: "制作中", project_owner_email: "pm@example.test", due_date: "2027-01-10" },
      { id: "p2", name: "Borealis Intro", client_id: "c1", client_name: "Acme", status: "制作中", project_owner_email: "pm@example.test", due_date: "2027-01-11", specification: "Three short videos." },
      { id: "p3", name: "Cascade", client_id: "c2", client_name: "Borealis", status: "制作中", project_owner_email: "pm@example.test", due_date: "2027-01-12" },
    ],
    videos: [], clients, languages: [], team: [], checkpoints: [], checkpointFiles: [], assignmentHistory: [], handovers: [], fileRecords: [], fileVersions: [], folders: [], audit: [], workflowStatuses: [], hubspot,
  }) as unknown as ComponentProps<typeof Workspace>["platform"];
  const list = (hubspot: Summary | null) => { const data = platform(hubspot);
    return React.createElement(Workspace, { platform: data, refreshPlatform: async () => data, locale: "zh", onOpen: () => {}, onBack: () => {}, toast: () => {}, renderFile: () => null, mutate: async () => ({ ok: true }) }); };
  const rows = () => [...document.querySelectorAll(".pm-project-table tbody tr")].map(row => text(row.querySelector("td:nth-child(2)")!));
  const linked = (name = "Spring Campaign") => summary({ projectLinks: [
    projectLink({ name, boundProjects: [{ projectId: "p1", autoTicket: true }], bindingCount: 3 }),
    projectLink({ id: "link-9", externalProjectId: "501000009", name: "Deseret Title", projectId: "p3", bindingModel: "exclusive", boundProjects: undefined, bindingCount: undefined }),
  ] });

  // ---- Codex review 2, N09: the edit form around the field ----
  const held = <T,>() => { let release!: (value: T) => void; const promise = new Promise<T>(resolve => { release = resolve; }); return { promise, release }; };
  const workspace = (extra: Row = {}) => { const data = platform(linked()), toasts: [string, string | undefined][] = [];
    const node = React.createElement(Workspace, { platform: data, refreshPlatform: async () => data, locale: "zh", onOpen: () => {}, onBack: () => {}, toast: (message: string, kind?: string) => { toasts.push([message, kind]); },
      renderFile: () => null, mutate: async () => ({ ok: true }), ...extra } as never);
    return { node, toasts: () => toasts.filter(([message]) => message.includes("HubSpot")) }; };
  const edit = async (name: string) => { const row = [...document.querySelectorAll(".pm-project-table tbody tr")].find(item => text(item).includes(name)); assert.ok(row, `missing row ${name}`);
    // 2026-12-18 (layout B): 「编辑项目」 is in the row's 「更多」 menu.
    const trigger = row.querySelector<HTMLButtonElement>(".row-menu-trigger"); assert.ok(trigger, "missing row menu"); await React.act(async () => trigger.click()); await flush();
    await click("编辑项目", document.querySelector(".floating-row-menu") ?? document); };

  it("N09: what is ticked in the first-link confirmation is not an unsaved change of the edit form", async () => {
    let asked = 0;
    const realConfirm = window.confirm;
    window.confirm = () => { asked += 1; return true; };
    try {
      for (const end of ["cancel", "link"] as const) {
        routes[`GET ${api}/candidates`] = listed([firstLink({ needsCompanyConfirmation: true, clientId: null, clientName: null })]);
        routes[`POST ${api}/link-2/bindings`] = () => ({ status: 200, body: { linkId: "link-2", revision: 4, first: true, bound: [{ projectId: "p2", autoTicket: false }], baselineTicketIds: [] } });
        await render(workspace().node);
        await edit("Borealis Intro");
        await openPicker();
        await choose("Autumn Launch");
        const dialog = confirmDialog();
        assert.ok(dialog, "the first link is confirmed in its dialog");
        for (const box of dialog.querySelectorAll('input[type="checkbox"]')) await toggle(box);
        if (end === "cancel") await click("暂不关联", dialog); else { await click("确认关联", dialog); await flush(6); }
        assert.ok(!confirmDialog());
        await click("取消");
        assert.equal(asked, 0, `nothing of the form itself was changed (${end})`);
        assert.ok(!field(), "the form closed");
      }
    } finally { window.confirm = realConfirm; }
  });

  it("N09: a link that fails while the form is being saved is told once the save closes the form, whichever answer comes first", async () => {
    const failed = { status: 503, body: { error: "HubSpot is unavailable.", code: "HUBSPOT_UNAVAILABLE" } };
    const told = [["项目「Borealis Intro」尚未关联到 HubSpot 项目。暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。", "error"]];
    for (const order of ["link first", "save first", "save fails"] as const) {
      const save = held<Row | null>(), bind = held<Reply>();
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = () => bind.promise;
      const page = workspace({ mutate: () => save.promise });
      await render(page.node);
      await edit("Borealis Intro");
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联", field()!);
      await click("保存");
      if (order === "save first") {
        save.release({ ok: true });
        await flush(6);
        assert.ok(!field(), "the form closed");
        assert.deepEqual(page.toasts(), []);
        bind.release(failed);
        await flush(6);
        assert.deepEqual(page.toasts(), told, order);
        continue;
      }
      bind.release(failed);
      await flush(6);
      assert.ok(field(), "the form is still there, with the failure in it");
      assert.deepEqual(page.toasts(), []);
      save.release(order === "link first" ? { ok: true } : null);
      await flush(6);
      if (order === "link first") { assert.ok(!field(), "the form closed"); assert.deepEqual(page.toasts(), told, order); continue; }
      // The save failed: the form stays, the PM reads the failure there, and closing it says nothing more.
      assert.match(text(field()!), /暂时无法读取 HubSpot 数据，项目尚未关联。/);
      const realConfirm = window.confirm;
      window.confirm = () => true;
      try { await click("取消"); } finally { window.confirm = realConfirm; }
      assert.ok(!field());
      assert.deepEqual(page.toasts(), [], order);
    }
  });

  it("M04: a link found with another setting while the form is being saved is still told once the save closes the form", async () => {
    // The answer to the link is lost; settled, it is there, with automatic Tickets off (the PM chose on).
    const told = [["项目「Borealis Intro」已关联到 HubSpot 项目「Spring Campaign」，但自动创建工单目前是关闭的，与所选不同。", "error"]];
    for (const order of ["link first", "save first", "save fails"] as const) {
      freshServer();
      const save = held<Row | null>(), bind = held<Reply>();
      routes[`GET ${api}/candidates`] = listed([candidate()]);
      routes[`POST ${api}/link-1/bindings`] = () => bind.promise;
      routes[SETTLE] = settledAs(true, { autoTicket: false });
      const page = workspace({ mutate: () => save.promise });
      await render(page.node);
      await edit("Borealis Intro");
      await openPicker();
      await choose("Spring Campaign");
      await click("确认关联", field()!);
      await click("保存");
      const lostAnswer = { status: 200, body: null, raw: "{" };
      if (order === "save first") {
        save.release({ ok: true });
        await flush(6);
        assert.ok(!field(), "the form closed");
        bind.release(lostAnswer);
        await flush(8);
        assert.deepEqual(page.toasts(), told, order);
        continue;
      }
      bind.release(lostAnswer);
      await flush(8);
      assert.ok(field(), "the form is still there, with the note in it");
      assert.match(text(field()!), /自动创建工单目前是关闭的，与所选不同。/);
      assert.deepEqual(page.toasts(), []);
      save.release(order === "link first" ? { ok: true } : null);
      await flush(6);
      if (order === "link first") { assert.ok(!field(), "the form closed"); assert.deepEqual(page.toasts(), told, order); continue; }
      // The save failed: the form stays, the PM reads the note there, and closing it says nothing more.
      assert.match(text(field()!), /自动创建工单目前是关闭的，与所选不同。/);
      const realConfirm = window.confirm;
      window.confirm = () => true;
      try { await click("取消"); } finally { window.confirm = realConfirm; }
      assert.ok(!field());
      assert.deepEqual(page.toasts(), [], order);
    }
  });

  it("names the HubSpot Project under the project's name, and marks the others quietly", async () => {
    await render(list(linked()));
    const [first, second, third] = rows();
    assert.match(first, /HubSpot：Spring Campaign/);
    assert.match(second, /未关联 HubSpot/);
    assert.match(third, /HubSpot：Deseret Title/);
    const quiet = [...document.querySelectorAll(".pm-hubspot-line")][1];
    assert.equal(quiet.className, "pm-hubspot-line is-unlinked");
    assert.equal(quiet.querySelector("svg, img, .hs-pill"), null, "an unlinked project is not flagged");
    assert.doesNotMatch(text(document.querySelector(".pm-project-table")!), /需要处理|请关联/);
  });

  // R6.5: a PM is not told which HubSpot Project another PM's project belongs to. The list shows that project (as it
  // always did), so it says nothing about HubSpot there: "not linked" would be a claim the page cannot make.
  it("says nothing about HubSpot for a project another PM manages", async () => {
    const data = platform(linked());
    (data.projects as Row[]).push({ id: "p4", name: "Delta", client_id: "c1", client_name: "Acme", status: "制作中", project_owner_email: "other@example.test", due_date: "2027-01-13" });
    await render(React.createElement(Workspace, { platform: data, refreshPlatform: async () => data, locale: "zh", onOpen: () => {}, onBack: () => {}, toast: () => {}, renderFile: () => null, mutate: async () => ({ ok: true }) }));
    const delta = rows().find(row => row.includes("Delta"))!;
    assert.doesNotMatch(delta, /HubSpot/);
    await moreFilters();
    await setValue(document.querySelector('select[aria-label="所属 HubSpot 项目筛选"]'), "hubspot:unlinked");
    assert.deepEqual(rows().map(row => row.includes("Delta")), [false], "「未关联」 lists the PM's own unlinked projects only");
    assert.match(rows()[0], /Borealis Intro/);
  });

  it("shows none of it while linking is not switched on", async () => {
    const off = { ...linked(), sharedBinding: undefined };
    await render(list(off));
    assert.equal(document.querySelector(".pm-hubspot-line"), null);
    assert.equal(document.querySelector('[aria-label="所属 HubSpot 项目筛选"]'), null);
    await render(list(null));
    assert.equal(document.querySelector(".pm-hubspot-line"), null);
  });

  it("searches by the HubSpot Project's name, and follows it when the Project is renamed", async () => {
    await render(list(linked()));
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')!;
    assert.match(search.placeholder, /HubSpot/);
    assert.match(search.title, /HubSpot 项目/);
    await setValue(search, "spring camp");
    assert.equal(rows().length, 1);
    assert.match(rows()[0], /Aurora/);
    await React.act(async () => root.render(list(linked("Summer Campaign"))));
    await flush();
    assert.equal(rows().length, 0, "the old name no longer finds it");
    await setValue(document.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')!, "summer");
    assert.match(rows()[0], /HubSpot：Summer Campaign/);
  });

  it("filters by HubSpot Project, and by 「未关联」", async () => {
    await render(list(linked()));
    await moreFilters();
    const filter = document.querySelector<HTMLSelectElement>('select[aria-label="所属 HubSpot 项目筛选"]');
    assert.ok(filter, "missing filter");
    assert.deepEqual([...filter.options].map(option => option.textContent), ["全部", "未关联", "Deseret Title", "Spring Campaign"]);
    await setValue(filter, "link-1");
    assert.deepEqual(rows().map(row => /Aurora/.test(row)), [true]);
    await setValue(filter, lookups.HUBSPOT_FILTER_UNLINKED);
    assert.equal(rows().length, 1);
    assert.match(rows()[0], /Borealis Intro/);
    await click("重置筛选");
    assert.equal(rows().length, 3);
  });
});
