import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {MySqlDatabase} from "../db/mysql/driver";
import {hubSpotPlatformSummary} from "../db/hubspot-platform";
import type {Actor} from "../db/hubspot-api-access";

test("snapshot failures roll back and release, or discard a connection with unknown state", async () => {
  for (const stage of ["setup", "start", "read", "rollback", "commit", "ok"] as const) {
    const actions:string[] = [];
    const failure = new Error(stage);
    const conn = {
      async query(sql:string) {
        actions.push(sql);
        if ((stage==="setup" && sql.startsWith("SET NAMES")) || (stage==="start" && sql.startsWith("START"))) throw failure;
      },
      async rollback() {actions.push("rollback"); if (stage==="rollback") throw Error("rollback failed");},
      async commit() {actions.push("commit"); if (stage==="commit") throw failure;},
      destroy() {actions.push("destroy");},
      release() {actions.push("release");}
    };
    const db = Object.assign(Object.create(MySqlDatabase.prototype) as MySqlDatabase, {pool:{getConnection:async()=>conn}});
    const run = db.readSnapshot(async () => {
      if (stage==="rollback" || stage==="read") throw failure;
      return 42;
    });
    if (stage==="ok") assert.equal(await run, 42);
    else await assert.rejects(run, error=>error===failure);
    assert.deepEqual(actions.filter(a=>["rollback","commit","release","destroy"].includes(a)), {
      setup:["destroy"],start:["destroy"],read:["rollback","release"],rollback:["rollback","destroy"],
      commit:["commit","destroy"],ok:["commit","release"]
    }[stage]);
    assert.ok(actions.every(sql=>!sql.includes("GET_LOCK")));
  }
});

test("HubSpot core reads retain lock-protected visibility predicates and bind values in the read-only snapshot", async () => {
  const actor:Actor = {email:"pm@example.test",role:"project",guards:[{sql:"test_grant",values:[]}]};
  const link = {id:"l", client_id:"c", project_id:"p", request_id:"r", language_project_id:"t",
    external_object_id:"10", connection_id:"h", binding_mode:"auto_intake", sync_state:"synced",
    raw_snapshot_json:JSON.stringify({properties:{subject:"Ticket"}}),intake_flags_json:"[]",revision:1};
  let locked = false, authorized = true;
  function connection(seen: {sql:string;values:unknown[]}[]) {
    return {execute:async(sql:string,values:unknown[] = [])=>{
      seen.push({sql,values});
      const rows = sql.includes("FROM hubspot_connections") ? [{id:"h",mode:"readonly_poll"}]
        : sql.startsWith("SELECT 1 AS ok") ? (authorized ? [{ok:1}] : [])
        : sql.startsWith("SELECT id FROM hubspot_object_links") ? [{id:"l"}]
        : sql.includes("FROM hubspot_object_links") ? [link]
        : sql.includes("FROM project_requests WHERE") ? [{id:"r",client_id:"c",project_id:"p"}]
        : sql.includes("FROM projects WHERE") ? [{id:"p",client_id:"c",project_owner_email:actor.email,status:"active"}]
        : sql.includes("FROM clients WHERE") ? [{id:"c"}]
        : sql.includes("FROM language_projects WHERE") ? [{id:"t",video_id:"v",status:"active"}]
        : sql.includes("FROM business_deletion_locks") ? (locked ? [{scope_id:"project:p"}] : [])
        : assert.fail("Unexpected summary query " + sql);
      return [rows];
    }} as unknown as PoolConnection;
  }
  const legacy:{sql:string;values:unknown[]}[] = [], snapshot:{sql:string;values:unknown[]}[] = [];
  const read = () => hubSpotPlatformSummary(connection(snapshot),actor,["c"],true);
  const expected = await hubSpotPlatformSummary({transaction:work=>work(connection(legacy))},actor,["c"],true);
  assert.deepEqual(await read(), expected);
  assert.equal(expected.links.length,1);
  assert.ok(legacy.some(({sql})=>sql.endsWith("FOR UPDATE")));
  assert.deepEqual(snapshot, legacy.map(({sql,values})=>({sql:sql.replace(/ FOR UPDATE$/, ""),values})));
  locked = true;
  assert.deepEqual((await read()).links, []);
  authorized = false;
  await assert.rejects(read(), {status:403});
});

