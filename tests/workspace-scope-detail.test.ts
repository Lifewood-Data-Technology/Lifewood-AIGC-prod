// 2026-12-10: after a person's own action the workspace refreshes in place when its scope only gained records (a request
// just accepted, a project just created). Anything that takes a record or a permission away still clears the workspace at
// once. These tests hold the server's scope detail to the scope token, and the "only gained" decision to both.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { crc32 } from "node:zlib";
import { businessFixture, email, lifecycle } from "./business-deletion-fixture.mjs";
import { uiModule } from "./ui-module.mjs";
import { heldScope, scopeOnlyWidened } from "../lib/platform-sync.ts";

type Detail = { email: string; access: string; scopeToken: string; grant: string; items: string[] };
type Api = { getWorkspaceScopeState(email: string): Promise<{ scopeToken: string }>; getWorkspaceScopeDetail(email: string): Promise<Detail>;
  getPlatformData(email: string, view?: string): Promise<{ scopeToken: string }>;
  getWorkspaceSyncState(email: string, view?: string): Promise<{ coreToken: string; scopeToken: string }> };

// The same extraction as tests/business-visibility.test.mjs, plus the scope detail reader.
const functions = ["liveSalesFinalSql", "getPlatformData", "readPlatformData", "getWorkspaceScopeState", "getWorkspaceScopeDetail", "workspaceMembership", "workspaceMembershipStatements",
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
  const roles = { client: email, project: "pm@fixture.example.test", production: "editor@fixture.example.test", quality: "qc@fixture.example.test" };
  for (const [access, address] of Object.entries(roles)) if (access !== "client")
    await f.seed("accounts", { id: access, email: address, access_group: access, name: access, status: "active", must_change_password: 0, management_revision: 1 });
  await f.db.prepare("UPDATE language_projects SET editor_email=?,reviewer_email=? WHERE id='task'").bind(roles.production, roles.quality).run();
  const getAccount = async (address: string) => {
    const row = await f.db.prepare("SELECT * FROM accounts WHERE email=?").bind(address).first() as { name: string; access_group: string } | null;
    return row ? { email: address, name: row.name, access: row.access_group, mustChangePassword: false } : null;
  };
  const capabilities: Record<string, boolean> = { "customers.manage": true, "projects.manage": true };
  const deps: Record<string, unknown> = { ...(await import("../db/asset-browser.ts")), ...(await import("../db/customer-access.ts")), ...(await import("../db/deseret-brief-projection.ts")),
    ...(await import("../db/deseret-video-aspect.ts")), ...Object.assign({}, ...modules), ...lifecycle, database: () => f.db, workflowSubmissionDatabase: () => f.db, getAccount,
    accountCapabilities: async () => ({ ...capabilities }), requireCapability: async () => {}, getManagedAccounts: async () => [], storageLocation: () => ({ provider: "local-fixture" }), zhipuRuntime: () => ({ models: [] }) };
  const api = new Function(...Object.keys(deps), code + "\nreturn {getPlatformData,getWorkspaceScopeState,getWorkspaceScopeDetail,getWorkspaceSyncState};")(...Object.values(deps)) as Api;
  const detail = async (address: string) => {
    const value = await api.getWorkspaceScopeDetail(address);
    // The detail always describes exactly the scope the probe and the workspace read report.
    assert.equal(value.scopeToken, (await api.getWorkspaceScopeState(address)).scopeToken);
    assert.equal(value.scopeToken, (await api.getPlatformData(address, "core")).scopeToken);
    return value;
  };
  const widened = (before: Detail, after: Detail) => scopeOnlyWidened(heldScope(before), heldScope(after), after.scopeToken);
  return { ...f, api, roles, capabilities, detail, widened };
}

test("a PM's scope that only gained records is recognised; a lost request, project or customer right is not", async t => {
  const f = await fixture();
  t.after(f.close);
  const pm = f.roles.project, sales = f.roles.client, other = "other@fixture.example.test";
  await f.seed("project_requests", { id: "intake", client_id: "client", sales_email: sales, pm_email: null, status: "submitted" });
  const before = await f.detail(pm);
  assert.deepEqual({ email: before.email, access: before.access }, { email: pm, access: "project" });
  assert.ok(before.items.includes("business:request:intake:0") && before.items.includes("business:project:project:1"), before.items.join());
  assert.equal(f.widened(before, before), true, "an unchanged scope keeps everything");

  // The PM accepts the request: it is now theirs and a project they own exists.
  await f.db.prepare("UPDATE project_requests SET pm_email=?,status='accepted' WHERE id='intake'").bind(pm).run();
  await f.seed("projects", { id: "created", client_id: "client", project_owner_email: pm, sales_email: sales, status: "制作中" });
  const accepted = await f.detail(pm);
  assert.notEqual(accepted.scopeToken, before.scopeToken);
  assert.equal(accepted.grant, before.grant);
  assert.ok(accepted.items.includes("business:project:created:1"));
  assert.equal(f.widened(before, accepted), true, "own acceptance only adds records");
  // Another request reaching the pool is a gain as well.
  await f.seed("project_requests", { id: "second", client_id: "client", sales_email: sales, pm_email: null, status: "submitted" });
  assert.equal(f.widened(accepted, await f.detail(pm)), true);

  // Anything taken away is never a widening, even when something else was gained at the same moment.
  await f.db.prepare("UPDATE project_requests SET pm_email=? WHERE id='second'").bind(other).run();
  const claimed = await f.detail(pm);
  assert.equal(f.widened(accepted, claimed), true, "a request gained after `accepted` and lost again takes nothing from it");
  await f.seed("projects", { id: "gain", client_id: "client", project_owner_email: pm, sales_email: sales, status: "制作中" });
  await f.db.prepare("UPDATE projects SET project_owner_email=? WHERE id='created'").bind(other).run();
  const reassigned = await f.detail(pm);
  assert.ok(reassigned.items.includes("business:project:gain:1") && !reassigned.items.includes("business:project:created:1"));
  assert.equal(f.widened(accepted, reassigned), false, "a project moved to another PM");
  await f.db.prepare("UPDATE project_requests SET pm_email=? WHERE id='intake'").bind(other).run();
  assert.equal(f.widened(before, await f.detail(pm)), false, "a request claimed by another PM");
});

test("a permission, role-policy or account change is never a widening, whatever the records do", async t => {
  const f = await fixture();
  t.after(f.close);
  const pm = f.roles.project;
  const before = await f.detail(pm);
  await f.seed("projects", { id: "created", client_id: "client", project_owner_email: pm, sales_email: f.roles.client, status: "制作中" });
  f.capabilities["integrations.hubspot.bind"] = true;
  const granted = await f.detail(pm);
  assert.notEqual(granted.grant, before.grant);
  assert.equal(f.widened(before, granted), false, "a permission change, even a grant, reloads the workspace");
  f.capabilities["customers.manage"] = false;
  assert.equal(f.widened(granted, await f.detail(pm)), false, "a revoked permission");
  const stable = await f.detail(pm);
  await f.db.prepare("UPDATE accounts SET management_revision=management_revision+1 WHERE email=?").bind(pm).run();
  const managed = await f.detail(pm);
  assert.deepEqual(managed.items, stable.items);
  assert.equal(f.widened(stable, managed), false, "an account management change with the same records");
});

test("Sales and editors: a lost customer right or task is not a widening; a gained task is", async t => {
  const f = await fixture();
  t.after(f.close);
  const sales = f.roles.client, editor = f.roles.production, other = "other@fixture.example.test";
  const salesBefore = await f.detail(sales);
  assert.ok(salesBefore.items.includes("project:project") && salesBefore.items.includes("task:task"), salesBefore.items.join());
  assert.ok(salesBefore.items.includes("business:customer:client:1"));
  await f.db.prepare("UPDATE clients SET owner_email=? WHERE id='client'").bind(other).run();
  const readOnly = await f.detail(sales);
  assert.ok(readOnly.items.includes("business:customer:client:0"), "the customer stays visible but is no longer theirs");
  assert.equal(f.widened(salesBefore, readOnly), false, "a customer right that changed hands");

  const editorBefore = await f.detail(editor);
  assert.deepEqual(editorBefore.items, ["project:project", "task:task"]);
  await f.seed("language_projects", { id: "second-task", project_id: "project", editor_email: editor, status: "制作中" });
  const assigned = await f.detail(editor);
  assert.equal(f.widened(editorBefore, assigned), true, "a task gained");
  await f.db.prepare("UPDATE language_projects SET editor_email=NULL WHERE id='task'").run();
  assert.equal(f.widened(assigned, await f.detail(editor)), false, "a task taken away");
});

test("a change the sync makes to a HubSpot Project without a customer refreshes an open PM page, and nobody else's", async t => {
  const f = await fixture();
  t.after(f.close);
  const pm = f.roles.project, others = [f.roles.client, f.roles.production, f.roles.quality];
  const versions = async () => {
    const read: Record<string, { coreToken: string; scopeToken: string }> = {};
    for (const address of [pm, ...others]) read[address] = await f.api.getWorkspaceSyncState(address, "core");
    return read;
  };
  const before = await versions();
  // The sync stages a Project (no customer yet).
  await f.seed("hubspot_project_links", { id: "staged", connection_id: "conn", external_project_id: "9012", origin: "hubspot", client_id: null, sync_state: "staging", revision: 1 });
  const staged = await versions();
  assert.notEqual(staged[pm].coreToken, before[pm].coreToken, "a newly staged Project");
  // HubSpot cancels it (its flags change and the revision moves), then a PM sets it aside: each reaches the open page.
  await f.db.prepare("UPDATE hubspot_project_links SET revision=revision+1 WHERE id='staged'").run();
  const changed = await versions();
  assert.notEqual(changed[pm].coreToken, staged[pm].coreToken, "a staged Project that changed");
  await f.db.prepare("UPDATE hubspot_project_links SET sync_state='history_only',revision=revision+1 WHERE id='staged'").run();
  const last = await versions();
  assert.notEqual(last[pm].coreToken, changed[pm].coreToken, "a Project set aside");
  for (const address of others) assert.equal(last[address].coreToken, before[address].coreToken, address + " never sees the PM intake queue");
  // Only the data version moves: the scope (what the account may see) is untouched.
  for (const address of [pm, ...others]) assert.equal(last[address].scopeToken, before[address].scopeToken, address);
});

test("the decision is closed: a missing, malformed or outdated answer never keeps the workspace", () => {
  const held = heldScope({ scopeToken: "t1", grant: "g", items: ["a", "b"] });
  assert.ok(held);
  const next = (patch: Record<string, unknown> = {}) => heldScope({ scopeToken: "t2", grant: "g", items: ["a", "b", "c"], ...patch });
  assert.equal(scopeOnlyWidened(held, next(), "t2"), true);
  assert.equal(scopeOnlyWidened(held, next(), "t3"), false, "the scope changed again after the detail was read");
  assert.equal(scopeOnlyWidened(held, next({ items: ["a", "c"] }), "t2"), false);
  assert.equal(scopeOnlyWidened(held, next({ items: [] }), "t2"), false);
  assert.equal(scopeOnlyWidened(held, next({ grant: "other" }), "t2"), false);
  assert.equal(scopeOnlyWidened(null, next(), "t2"), false, "no recorded scope for the displayed workspace");
  assert.equal(scopeOnlyWidened(held, null, "t2"), false, "the detail could not be read");
  for (const malformed of [null, undefined, "x", {}, { scopeToken: "t2", grant: "g" }, { scopeToken: "t2", grant: "", items: [] }, { scopeToken: "", grant: "g", items: [] },
    { scopeToken: "t2", grant: "g", items: "a,b" }, { scopeToken: "t2", grant: "g", items: ["a", 1] }, { scopeToken: 2, grant: "g", items: [] }])
    assert.equal(heldScope(malformed), null, JSON.stringify(malformed));
});

test("the workbench clears on every scope change except a proven widening right after the person's own action", async () => {
  const source = await readFile(new URL("../app/WorkbenchClient.tsx", import.meta.url), "utf8");
  const route = await readFile(new URL("../app/api/sync/route.ts", import.meta.url), "utf8");
  assert.match(route, /view === "scope-detail" \? await getWorkspaceScopeDetail\(email\)/);
  // The check runs only with a recorded scope, a real change and a fresh own action; its answer must match the observed token.
  assert.match(source, /let widened = false;\s*if \(heldScopeRef\.current && scopeRef\.current\.token && body\.scopeToken !== scopeRef\.current\.token &&\s*Date\.now\(\) - ownRefreshAt\.current < OWN_REFRESH_WINDOW_MS\) \{\s*widened = scopeOnlyWidened\(heldScopeRef\.current, await readScopeDetail\(signal\), body\.scopeToken\);\s*if \(!current \|\| signal\.aborted\) return;\s*\}/);
  // The in-flight read is still cancelled and the core version forgotten; only the clearing is skipped.
  assert.match(source, /if \(changed\) \{\s*platformController\.current\?\.abort\(SCOPE_CHANGED_ABORT\);\s*if \(!widened\) setPlatform\(null\);\s*syncTokenRef\.current = "";\s*\}/);
  assert.equal(source.match(/setPlatform\(null\)/g)?.length, 4, "sign-out, access change and revocation still clear unconditionally");
  assert.equal(source.match(/if \(!widened\) setPlatform\(null\)/g)?.length, 1);
  // Only a person's own refresh opens the window, and only for a short time.
  assert.match(source, /useEffect\(\(\) => \{\s*if \(!refreshKey\) return;[\s\S]{0,160}ownRefreshAt\.current = Date\.now\(\);\s*void refreshPlatform\(\)\.catch\(\(\) => \{\}\);\s*\}, \[refreshKey, refreshPlatform\]\);/);
  assert.match(source, /const refresh = \(\) => setRefreshKey\(\(value\) => value \+ 1\);/);
  assert.equal(source.match(/ownRefreshAt\.current = /g)?.length, 1);
  assert.match(source, /const OWN_REFRESH_WINDOW_MS = 10_000;\s*const SCOPE_DETAIL_TIMEOUT_MS = 3_000;/);
  // The recorded scope belongs to the displayed snapshot: same token, and no other scope seen since.
  assert.match(source, /if \(heldScopeRef\.current\?\.token !== body\.scopeToken\) \{[\s\S]{0,260}heldScopeRef\.current = null;\s*void readScopeDetail\(\)\.then\(detail => \{\s*if \(detail\?\.token === token && scopeRef\.current\.token === token\) heldScopeRef\.current = detail;/);
  // The detail is refused for another account or role, on any failure and after its time limit.
  assert.match(source, /if \(!response\.ok\) return null;\s*const body = await response\.json\(\) as \{ email\?: string; access\?: string \};\s*return body\.email === account\.email && body\.access === account\.access \? heldScope\(body\) : null;\s*\} catch \{ return null; \}/);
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
