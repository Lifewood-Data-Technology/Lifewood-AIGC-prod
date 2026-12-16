import test from "node:test";
import assert from "node:assert/strict";
import type { NativeReader } from "../db/database.ts";
import { hubspotProjectSql as sql } from "../db/hubspot-project-sql.ts";
import { HubSpotScopeConflict, hubspotProjectScope } from "../db/hubspot-project-scope.ts";

const exclusive={id:"one",project_id:"p",connection_id:"conn",binding_model:"exclusive"};
const shared={id:"many",project_id:null,connection_id:"conn",binding_model:"shared"};
const binding={project_id:"p",project_link_id:"many",connection_id:"conn",revision:1};

function fixture(direct:boolean,bindings:(typeof binding|null)[],target:typeof shared|null=shared) {
  const statements:string[]=[];
  const c={async execute(query:string,args:string[]) {
    statements.push(query);
    if(query===sql.P69 || query===sql.P70) {
      assert.deepEqual(args,["p"]);
      assert.ok(bindings.length,"unexpected binding read");
      const row=bindings.shift();
      return [row?[row]:[]];
    }
    if(query===sql.P14 || query===sql.P71) {
      assert.deepEqual(args,["p"]);
      return [direct?[exclusive]:[]];
    }
    if(query===sql.P06 || query===sql.P72) return [target?[{...target,id:args[0]}]:[]];
    throw Error(query);
  }} as unknown as NativeReader;
  return {statements,read:(lock:boolean)=>hubspotProjectScope(c,"p",{lock})};
}
const conflict=(e:unknown)=>e instanceof HubSpotScopeConflict && e.projectId==="p" && e.code==="HUBSPOT_SCOPE_CONFLICT";

for(const lock of [false,true]) {
  test("scope resolves absent, exclusive and shared rows, lock="+lock,async()=>{
    for(const shape of ["none","exclusive","shared"]) {
      const b=shape==="shared"?binding:null;
      const locked=b && {...b,revision:2};
      const {read,statements}=fixture(shape==="exclusive",[b,locked]);
      assert.deepEqual(await read(lock),shape==="none"?null:{
        projectId:"p",bindingModel:shape,projectLink:b?shared:exclusive,binding:lock?locked:b,
      });
      if(lock) {
        assert.deepEqual(statements,[sql.P69,sql.P14,...(b?[sql.P06]:[]),sql.P70]);
        assert.doesNotMatch(statements[0],/FOR (UPDATE|SHARE)/i);
        for(const q of statements.slice(1)) assert.match(q,/FOR UPDATE$/i);
      } else for(const q of statements) assert.doesNotMatch(q,/FOR\s+(UPDATE|SHARE)/i);
    }
  });
  test("scope rejects double, dangling, exclusive-target and cross-connection bindings, lock="+lock,async()=>{
    await assert.rejects(fixture(true,[binding,binding]).read(lock),conflict);
    for(const target of [null,{...shared,binding_model:"exclusive"},{...shared,connection_id:"other"}])
      await assert.rejects(fixture(false,[binding,binding],target).read(lock),conflict);
  });
}

test("scope locks the current ledger when a binding appears or moves after the snapshot",async()=>{
  for(const hint of [null,binding]) {
    const locked={...binding,project_link_id:"new",revision:2};
    const {read,statements}=fixture(false,[hint,locked]);
    assert.deepEqual(await read(true),{
      projectId:"p",bindingModel:"shared",binding:locked,projectLink:{...shared,id:"new"},
    });
    assert.deepEqual(statements,[sql.P69,sql.P14,...(hint?[sql.P06]:[]),sql.P70,sql.P06]);
  }
});

test("scope uses only the direct ledger when a binding disappears after the snapshot",async()=>{
  for(const direct of [false,true]) {
    const {read,statements}=fixture(direct,[binding,null]);
    assert.deepEqual(await read(true),direct?{
      projectId:"p",bindingModel:"exclusive",binding:null,projectLink:exclusive,
    }:null);
    assert.deepEqual(statements,[sql.P69,sql.P14,sql.P06,sql.P70]);
  }
});

test("scope rejects a newly visible binding alongside an exclusive ledger",async()=>{
  const {read,statements}=fixture(true,[null,binding]);
  await assert.rejects(read(true),conflict);
  assert.deepEqual(statements,[sql.P69,sql.P14,sql.P70]);
});
