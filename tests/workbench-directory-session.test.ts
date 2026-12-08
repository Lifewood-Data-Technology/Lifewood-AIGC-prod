import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { authenticatedResponse } from "../lib/server-auth";
import { contractDatabase } from "./support/contract-database";

const address = "directory-test@example.test";
const proof = "directory-tab", token = "directory-cookie";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function setup(t: TestContext) {
  const db = contractDatabase();
  t.after(() => db.sqlite.close());
  const lastSeen = new Date(Date.now() - 60_000).toISOString();
  db.insert("accounts", { id: "pm", email: address, status: "active", access_group: "project", must_change_password: 0 });
  db.insert("account_sessions", { token_hash: sha256(token), account_email: address, tab_hash: sha256(proof), last_seen_at: lastSeen,
    expires_at: new Date(Date.now() + 60_000).toISOString(), tab_released_at: "", revoked_reason: "" });
  const statements: string[] = [];
  let beforeTouch = () => {};
  const pool = { async execute(sql: string, bindings: string[]) {
    statements.push(sql);
    const statement = db.sqlite.prepare(sql);
    if (sql.trimStart().startsWith("SELECT")) return [statement.all(...bindings)];
    beforeTouch();
    return [{ affectedRows: statement.run(...bindings).changes }];
  }} as unknown as Pool;
  const run = (path = "/api/platform/files?view=directory", tab = proof) => authenticatedResponse(
    new Request("http://localhost" + path, { headers: { cookie: "lifewood_session=" + token,
      "x-lifewood-tab": tab, "x-lifewood-actor-role": "system", "x-lifewood-actor-email": "untrusted@example.test" } }),
    Object.assign(db, { pool }), "127.0.0.1", async request => Response.json({
      email: request.headers.get("x-lifewood-actor-email"), role: request.headers.get("x-lifewood-actor-role"),
    }),
  );
  return { db, statements, run, lastSeen, beforeTouch: (callback: () => void) => { beforeTouch = callback; } };
}

test("a directory read touches its live tab-bound session and receives the authenticated PM identity", async t => {
  const f = setup(t);
  assert.deepEqual(await (await f.run()).json(), { email: address, role: "project" });
  assert.equal(f.statements.length, 2);
  assert.ok(String(f.db.sqlite.prepare("SELECT last_seen_at FROM account_sessions").get()?.last_seen_at) > f.lastSeen);
  f.statements.length = 0;
  assert.equal((await f.run("/api/platform/files")).status, 200);
  assert.equal(f.statements.length, 0, "other routes retain their existing adapter path");
});

for (const [condition, code] of [
  ["expires_at='2000-01-01'", "SESSION_EXPIRED"],
  ["last_seen_at='2000-01-01'", "SESSION_EXPIRED"],
  ["tab_released_at='2000-01-01'", "SESSION_EXPIRED"],
  ["revoked_reason='replaced'", "SESSION_REPLACED"],
  ["revoked_reason='permissions'", "SESSION_POLICY_CHANGED"],
  ["tab_hash=''", "SESSION_POLICY_CHANGED"],
] as const) test("directory session rejects " + condition, async t => {
  const f = setup(t);
  f.db.sqlite.exec("UPDATE account_sessions SET " + condition);
  const result = await f.run();
  assert.equal(result.status, 401);
  assert.equal((await result.json()).code, code);
  assert.equal(f.statements.length, 1);
});

test("a foreign tab or disabled actor cannot touch a directory session", async t => {
  const f = setup(t);
  assert.equal((await f.run(undefined, "foreign-tab")).status, 401);
  f.db.sqlite.exec("UPDATE accounts SET status='disabled'");
  assert.equal((await f.run()).status, 401);
  assert.equal(f.statements.length, 2);
  assert.equal(f.db.sqlite.prepare("SELECT last_seen_at FROM account_sessions").get()?.last_seen_at, f.lastSeen);
});

test("the scope watchdog checks tab proof, block, role and session replacement without extending idle time", async t => {
  const f = setup(t), path = "/api/sync?view=scope";
  assert.deepEqual(await (await f.run(path)).json(), { email: address, role: "project" });
  assert.equal((await f.run(path, "foreign-tab")).status, 401);
  f.db.sqlite.exec("UPDATE accounts SET status='disabled'");
  assert.equal((await f.run(path)).status, 401);
  f.db.sqlite.exec("UPDATE accounts SET status='active', access_group='production'");
  assert.deepEqual(await (await f.run(path)).json(), { email: address, role: "production" });
  f.db.sqlite.exec("UPDATE account_sessions SET revoked_reason='replaced'");
  assert.equal((await (await f.run(path)).json()).code, "SESSION_REPLACED");
  assert.equal(f.statements.length, 5);
  assert.ok(f.statements.every(sql => sql.trimStart().startsWith("SELECT")));
  assert.equal(f.db.sqlite.prepare("SELECT last_seen_at FROM account_sessions").get()?.last_seen_at, f.lastSeen);
});

test("replacement between directory session read and guarded touch returns the current revocation reason", async t => {
  const f = setup(t);
  f.beforeTouch(() => f.db.sqlite.exec("UPDATE account_sessions SET revoked_reason='replaced'"));
  const result = await f.run();
  assert.equal(result.status, 401);
  assert.equal((await result.json()).code, "SESSION_REPLACED");
  assert.equal(f.statements.length, 3);
  assert.equal(f.db.sqlite.prepare("SELECT last_seen_at FROM account_sessions").get()?.last_seen_at, f.lastSeen);
});


test("folder, file and library projections keep the live-session checks on the single-row path", async t => {
  const f=setup(t);
  for(const path of ["/api/platform/files?view=children","/api/platform/files?view=versions","/api/platform/assets?view=members","/api/files?id=x&access=1"]) {
    f.statements.length=0;
    assert.equal((await f.run(path)).status,200);
    assert.equal(f.statements.length,2);
  }
  f.db.sqlite.exec("UPDATE account_sessions SET revoked_reason='permissions'");
  assert.equal((await f.run("/api/files?id=x&access=1")).status,401);
});
