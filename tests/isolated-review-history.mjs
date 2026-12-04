import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {readFile} from "node:fs/promises";
import {parseEnv} from "node:util";
import mysql from "mysql2/promise";
import {mysqlOptions} from "../db/mysql/config.ts";
import {createRun,cleanupRun,runPaths,startApp,stopApp,verifyRun} from "./isolated/manager.mjs";
import {writePrivate} from "./isolated/run-store.mjs";
import {seedFixtureCredentials} from "./mysql-fixture-credentials.mjs";
import {acquireRegressionLease} from "./regression-lease.mjs";
import {regressionTarget} from "../scripts/mysql/regression-target.mjs";
import schema from "../db/mysql/schema-contract.json" with {type:"json"};

const run=await createRun({storage:"offline"});
try {
  await verifyRun({run:run.run});
  const values=parseEnv(await readFile(run.env,"utf8"));
  const target=regressionTarget(values);
  assert.ok(target.disposable && target.offline && target.run===run.run);
  const data=JSON.parse(await readFile(new URL("./fixtures/share-review-historical.json",import.meta.url),"utf8"));
  const c=await mysql.createConnection(mysqlOptions(values));
  try {
    const [[owner]]=await c.query("SELECT id FROM _lifewood_test_run");
    assert.equal(owner.id,run.run);
    await c.beginTransaction();
    for(const [table,rows] of Object.entries(data)){
      assert.ok(Object.hasOwn(schema.tables,table));
      for(const row of rows){
        const keys=Object.keys(row);
        assert.ok(keys.every(key=>Object.hasOwn(schema.tables[table].columns,key)));
        await c.execute("INSERT INTO `"+table+"` ("+keys.map(key=>"`"+key+"`").join(",")+") VALUES ("+keys.map(()=>"?").join(",")+")",Object.values(row));
      }
    }
    await seedFixtureCredentials(c,data.accounts);
    await c.commit();
  } finally {await c.end();}
  const app=await startApp({run:run.run});
  Object.assign(process.env,{LIFEWOOD_ENV_FILE:run.env,LIFEWOOD_REGRESSION_TARGET:target.resource});
  const release=await acquireRegressionLease();
  try {
    writePrivate(runPaths(undefined,run.run).regressionMarker,JSON.stringify({run:run.run,database:target.database,wasabiPrefix:target.prefix,resource:target.resource,bucket:target.bucket,port:values.MYSQL_PORT,mfaKey:randomBytes(32).toString("hex")}));
    Object.assign(process.env,{AIGC_TEST_DB:target.marker,AIGC_TEST_RUN:run.run,AIGC_TEST_DATABASE:"mysql",AIGC_TEST_BASE_URL:app.url});
    await import("./fixture-browser.mjs");
    await import("./share-review-historical-api.test.mjs");
  } finally {await release();}
} finally {try{await stopApp({run:run.run});}finally{await cleanupRun({run:run.run});}}
