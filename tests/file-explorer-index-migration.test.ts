import assert from "node:assert/strict";
import test from "node:test";
import {applyExplorerIndexes,explorerIndexes,verifyExplorerIndexes} from "../scripts/mysql/explorer-indexes.mjs";
import {readMigrations} from "../scripts/mysql/migrations.mjs";
import {schemaForVersion} from "../scripts/mysql/verify-schema.mjs";

test("0017 preserves old schema versions and validates every installed index before resuming DDL",async()=>{
  const migration=(await readMigrations()).find(row=>row.version==="0017")!;
  type Schema = {tables:Record<string,{indexes:Record<string,{columns:string[]}>}>};
  const old:Schema=schemaForVersion("0016");
  const current:Schema=schemaForVersion("0017");
  const indexes=new Map<string,Array<Record<string,unknown>>>();
  const shape=(columns: string[])=>columns.map(COLUMN_NAME=>({COLUMN_NAME,COLLATION:"A",NON_UNIQUE:1,SUB_PART:null,INDEX_TYPE:"BTREE",IS_VISIBLE:"YES"}));
  let ddl=0;
  const c={
    execute:async(_query:string,[table,name]:string[])=>[indexes.get(table+"."+name) ?? []],
    query:async(sql:string)=>{
      const [,table,name]=/ALTER TABLE (\w+) ADD INDEX (\w+)/.exec(sql)!;
      assert.match(sql,/ALGORITHM=INPLACE, LOCK=NONE/);
      indexes.set(table+"."+name,shape(current.tables[table].indexes[name].columns));ddl++;
    }
  };
  for(const [table,name] of explorerIndexes) assert.equal(old.tables[table].indexes[name],undefined);
  const [table,name]=explorerIndexes[1];
  indexes.set(table+"."+name,shape(["deleted_at","folder_id"]));
  await assert.rejects(applyExplorerIndexes(c,migration),/Unexpected file explorer index shape/);
  assert.equal(ddl,0);
  indexes.set(table+"."+name,shape(current.tables[table].indexes[name].columns));
  await applyExplorerIndexes(c,migration);
  assert.equal(ddl,2);
  await verifyExplorerIndexes(c);
  await applyExplorerIndexes(c,migration);
  assert.equal(ddl,2);
});
