// 2026-12-11 (iteration A+): what moves an open workbench, and what its full-page loading line says. A scope change clears the
// workspace at once, exactly as before; refreshing in place when a scope only gained records was taken out again after review
// and is left to a later, separately reviewed design.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { crc32 } from "node:zlib";
import { businessFixture, email, lifecycle } from "./business-deletion-fixture.mjs";
import { uiModule } from "./ui-module.mjs";

type Api = { getWorkspaceSyncState(email: string, view?: string): Promise<{ coreToken: string; scopeToken: string }> };

// The same extraction as tests/business-visibility.test.mjs.
const functions = ["liveSalesFinalSql", "getPlatformData", "readPlatformData", "getWorkspaceScopeState", "workspaceMembership", "workspaceMembershipStatements",
  "workspaceRequestScope", "readPlatformFileDetails", "getPlatformFiles", "getPlatformDirectory", "workspaceScopeToken", "getWorkspaceSyncState", "readWorkspaceSyncState", "sha256",
  "canAccessProject", "canAccessLanguage", "projectScope", "languageScope", "clientScope", "clientScopeIncludingRecycled", "normalizedWorkflowStatus", "aggregateWorkflowStatus",
  "workflowStatuses", "projectDirectories", "projectDirectoryDefinitions", "folderAreaVisible", "folderArea", "fileRecord", "publicShareRow", "directProjectRequestEditableSql"];
async function extracted(path: string, names: string[]) {
  const source = await readFile(new URL(path, import.meta.url), "utf8"), ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const named = (node: ts.Statement) => ts.isFunctionDeclaration(node) ? node.name?.text : ts.isVariableStatement(node) ? (node.declarationList.declarations[0]?.name as ts.Identifier)?.text : "";
  return ts.transpileModule(ast.statements.filter(node => names.includes(named(node) ?? "")).map(node => node.getText(ast).replace(/^export\s+/, "")).join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}
const code = await extracted("../db/backend.ts", functions);
const modules = await Promise.all(["../lib/upload-policy.ts", "../db/business-visibility.ts", "../db/file-integrity.ts", "../lib/security-controls.ts", "../db/production-file-access.ts",
  "../lib/task-file-access.ts", "../db/mutation-guard.ts"].map(async path => import(await uiModule(new URL(path, import.meta.url)))));
async function fixture() {
  const f = await businessFixture();
  f.sqlite.function("CRC32", value => crc32(value as string));
  // Three PMs: one with the HubSpot link permission, one without it, and one who holds it but may not manage projects.
  const roles = { client: email, project: "pm@fixture.example.test", binder: "pm-bind@fixture.example.test", unmanaged: "pm-unmanaged@fixture.example.test", production: "editor@fixture.example.test", quality: "qc@fixture.example.test" };
  for (const [key, address] of Object.entries(roles)) if (key !== "client")
    await f.seed("accounts", { id: key, email: address, access_group: key === "binder" || key === "unmanaged" ? "project" : key, name: key, status: "active", must_change_password: 0, management_revision: 1 });
  const getAccount = async (address: string) => {
    const row = await f.db.prepare("SELECT * FROM accounts WHERE email=?").bind(address).first() as { name: string; access_group: string } | null;
    return row ? { email: address, name: row.name, access: row.access_group, mustChangePassword: false } : null;
  };
  const deps: Record<string, unknown> = { ...(await import("../db/asset-browser.ts")), ...(await import("../db/customer-access.ts")), ...(await import("../db/deseret-brief-projection.ts")),
    ...(await import("../db/deseret-video-aspect.ts")), ...Object.assign({}, ...modules), ...lifecycle, database: () => f.db, workflowSubmissionDatabase: () => f.db, getAccount,
    // Only one of the two PMs holds the HubSpot link permission.
    accountCapabilities: async (account: { email: string }) => ({ "customers.manage": true, ...(account.email === roles.unmanaged ? {} : { "projects.manage": true }),
      ...(account.email === roles.binder || account.email === roles.unmanaged ? { "integrations.hubspot.bind": true } : {}) }),
    requireCapability: async () => {}, getManagedAccounts: async () => [], storageLocation: () => ({ provider: "local-fixture" }), zhipuRuntime: () => ({ models: [] }) };
  const api = new Function(...Object.keys(deps), code + "\nreturn {getWorkspaceSyncState};")(...Object.values(deps)) as Api;
  const versions = async () => {
    const read: Record<string, { coreToken: string; scopeToken: string }> = {};
    for (const address of Object.values(roles)) read[address] = await api.getWorkspaceSyncState(address, "core");
    return read;
  };
  return { ...f, roles, versions };
}

test("a change to a HubSpot Project without a customer refreshes the open page of PMs with the HubSpot link permission, and nobody else's", async t => {
  const f = await fixture();
  t.after(f.close);
  const { binder } = f.roles, others = Object.values(f.roles).filter(address => address !== binder);
  await f.seed("hubspot_connections", { id: "conn", singleton: 1, portal_id: "700", pipeline_id: "31", mode: "controlled_bidirectional", cursor_json: "{}", revision: 1 });
  const before = await f.versions();
  // The sync stages a Project (no customer yet).
  await f.seed("hubspot_project_links", { id: "staged", connection_id: "conn", external_project_id: "9012", origin: "hubspot", client_id: null, sync_state: "staging", revision: 1 });
  const staged = await f.versions();
  assert.notEqual(staged[binder].coreToken, before[binder].coreToken, "a newly staged Project");
  // HubSpot cancels it (its flags change and the revision moves), then a PM sets it aside: each reaches the open page.
  await f.db.prepare("UPDATE hubspot_project_links SET revision=revision+1 WHERE id='staged'").run();
  const changed = await f.versions();
  assert.notEqual(changed[binder].coreToken, staged[binder].coreToken, "a staged Project that changed");
  await f.db.prepare("UPDATE hubspot_project_links SET sync_state='history_only',revision=revision+1 WHERE id='staged'").run();
  const last = await f.versions();
  assert.notEqual(last[binder].coreToken, changed[binder].coreToken, "a Project set aside");
  // A PM without the permission never sees that queue, so their page is left alone; so are Sales, editors and reviewers.
  for (const address of others) assert.equal(last[address].coreToken, before[address].coreToken, address);
  // Only the data version moves: the scope (what the account may see) is untouched.
  for (const address of Object.values(f.roles)) assert.equal(last[address].scopeToken, before[address].scopeToken, address);
  // Switching the connection off reaches every PM and Sales page (their HubSpot bar and tab go away), and nobody else's.
  await f.db.prepare("UPDATE hubspot_connections SET mode='off' WHERE id='conn'").run();
  const off = await f.versions();
  for (const address of [binder, f.roles.project, f.roles.client]) assert.notEqual(off[address].coreToken, last[address].coreToken, address);
  for (const address of [f.roles.production, f.roles.quality]) assert.equal(off[address].coreToken, last[address].coreToken, address);
  // A connection that is off counts nothing.
  await f.db.prepare("UPDATE hubspot_project_links SET revision=revision+1 WHERE id='staged'").run();
  assert.equal((await f.versions())[binder].coreToken, off[binder].coreToken);
});

test("a scope change clears the workspace at once, with nothing awaited in between (the production rule)", async () => {
  const source = await readFile(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
  const production = /const accepted = scopeRef\.current\.observePoll\(body\.scopeToken, scopeAtStart, changed => \{\s*filesCache\.observe\(body\.scopeToken, body\.filesToken\);\s*if \(changed\) \{\s*platformController\.current\?\.abort\(SCOPE_CHANGED_ABORT\);\s*setPlatform\(null\);\s*syncTokenRef\.current = "";\s*\}\s*\}\);/;
  assert.match(source, production);
  // From the checked poll answer to that call there is no await: the first answer that shows a new scope clears the page.
  const from = source.indexOf('throw Error("Invalid sync state.");'), to = source.indexOf("const accepted = scopeRef.current.observePoll(");
  assert.ok(from > 0 && to > from);
  assert.doesNotMatch(source.slice(from, to), /await/);
  assert.equal(source.match(/setPlatform\(null\)/g)?.length, 4);
  for (const gone of ["scope-detail", "scopeOnlyWidened", "heldScope", "OWN_REFRESH_WINDOW_MS", "ownRefreshAt"]) assert.equal(source.includes(gone), false, gone);
  const sync = await readFile(new URL("../lib/platform-sync.ts", import.meta.url), "utf8"), route = await readFile(new URL("../app/api/sync/route.ts", import.meta.url), "utf8");
  assert.equal(/scopeOnlyWidened|HeldScope/.test(sync), false);
  assert.equal(/scope-detail|getWorkspaceScopeDetail/.test(route), false);
  assert.equal((await readFile(new URL("../db/backend.ts", import.meta.url), "utf8")).includes("getWorkspaceScopeDetail"), false);
});

test("the loading line says what is happening: signed in, reloading the page, or refreshing a workspace already shown", async () => {
  const source = await readFile(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
  assert.match(source, /\{workspaceShown \? \(locale === "zh" \? "工作台数据已更新，正在刷新…" : "Your workspace changed\. Refreshing…"\)\s*: signedInNow \? \(locale === "zh" \? "登录已成功，正在加载工作台…" : "Signed in\. Loading your workspace…"\)\s*: \(locale === "zh" \? "正在加载工作台…" : "Loading your workspace…"\)\}/);
  assert.equal(source.match(/登录已成功/g)?.length, 1);
  assert.match(source, /setPlatform\(body\);\s*setWorkspaceShown\(true\);/);
  // A sign-in on this page sets the flag; a signed-in session found on page load clears it.
  assert.match(source, /setAccountEpoch\(checkId\);\s*setSignedInNow\(true\);\s*setAccount\(nextAccount\);/);
  assert.match(source, /setAccountEpoch\(checkId\);\s*setSignedInNow\(false\);\s*setAccount\(body\.account\);/);
  assert.match(source, /logout=\{logoutForAccount\} signedInNow=\{signedInNow\} \/>/);
});

test("the intake button names the project only while videos are planned later", async () => {
  const source = await readFile(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
  assert.match(source, /return planningOnly \? \(locale === "zh" \? "受理需求并创建项目" : "Accept & create project"\) : acceptRequestLabel;/);
  assert.match(source, /const acceptRequestLabel = requestAcceptLabel\(locale, selected, planningOnly\);/);
  // "Plan videos later" is never offered for a request that already has a project, so the update wording is unaffected.
  assert.match(source, /const planningOnlyAllowed = Boolean\(selected\) && !selected\?\.project_id && !selectedLink;/);
});

test("the PM request page opens on the requests: HubSpot is a status line above and a tab among them", async () => {
  const source = await readFile(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
  assert.match(source, /: \[submittedTab, \.\.\.\(hubspotTab \? \[hubspotTab\] : \[\]\), supplementTab, acceptedTab, allTab\];/);
  assert.match(source, /const hubspotQueue = sales \? null : hubspotQueueView\(platform\.hubspot\);/);
  assert.match(source, /<HubSpotIntakePanel summary=\{platform\.hubspot\} locale=\{locale\} refresh=\{refresh\} localize=\{message => localizedError\(message, locale\)\}\s*queue=\{hubspotTab \? \{ waiting: hubspotTab\.count, onOpen: openHubspotQueue \} : undefined\} \/>/);
  // The entry in the status bar always lands on the waiting list, also from the ignored view, and moves the keyboard there.
  assert.match(source, /const openHubspotQueue = \(\) => \{\s*setTab\("hubspot"\); setHubspotView\("waiting"\);\s*window\.setTimeout\(\(\) => document\.querySelector<HTMLElement>\("\.hs-queue"\)\?\.focus\(\), 0\);\s*\};/);
  assert.match(source, /\{hubspotOpen \? <HubSpotStagedQueue summary=\{platform\.hubspot\}[^\n]*view=\{hubspotView\} onViewChange=\{setHubspotView\}/);
  // Sales never get the tab or the reminder; a tab that is gone falls back to the pending requests.
  assert.match(source, /const hubspotOpen = tab === "hubspot" && Boolean\(hubspotTab\);/);
  assert.match(source, /\(\(tab === "submitted" \|\| tab === "hubspot"\) && item\.status === "submitted"\)/);
});
