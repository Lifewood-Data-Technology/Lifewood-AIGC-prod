import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { verifiedWebhookReceipts, type WebhookConfig } from "../lib/hubspot-webhook";
import { issueBindingTicket, verifyBindingTicket } from "../lib/hubspot-bind-ticket";
import { publicRequestContext, type PublicIngress } from "../runtime/public-ingress";
import { verifiedIngress } from "../runtime/verified-ingress";
import { persistWebhookReceipts } from "../db/hubspot-webhook";
import { hubspotSql as sql } from "../db/hubspot-sql";
import type { MySqlDatabase } from "../db/mysql/driver";

const time=1_800_000_000_000,secret="fixture-only-0123456789abcdefghijklmnopqrstuvwxyz",config:WebhookConfig={portalId:"101",appId:"201",secret,mode:"v3"};
const url="https://synthetic.example/api/integrations/hubspot/webhook?x=%2f%253A%20+&x=%3f%2B";
const decodedUrl="https://synthetic.example/api/integrations/hubspot/webhook?x=/%253A%20+&x=?%2B";
const event='[{"objectId":90071992547409939,"portalId":101,"appId":201,"subscriptionId":34,"eventId":1,"subscriptionType":"ticket.propertyChange","propertyValue":"非 ASCII","attemptNumber":0}]';
function delivery(body=Buffer.from(event),mode:"v3"|"v2"="v3",stamp=time) {
  const headers=new Headers({"content-type":"application/json; charset=utf-8"});
  if(mode==="v3") {
    headers.set("x-hubspot-request-timestamp",String(stamp));
    headers.set("x-hubspot-signature-v3",createHmac("sha256",secret).update("POST"+decodedUrl).update(body).update(String(stamp)).digest("base64"));
  } else {
    headers.set("x-hubspot-signature-version","v2");
    headers.set("x-hubspot-signature",createHash("sha256").update(secret+"POST"+url).update(body).digest("hex"));
  }
  return new Request(url,{method:"POST",headers,body:new Uint8Array(body)});
}
test("v3 accepts one exact URI decode and raw UTF-8 at both clock boundaries; retry has identical identity and payload hash",async()=>{
  const [first]=await verifiedWebhookReceipts(delivery(),config,time+300_000);
  const [second]=await verifiedWebhookReceipts(delivery(Buffer.from(event.replace('"attemptNumber":0','"attemptNumber":9'))),config,time-300_000);
  assert.equal(first.objectId,"90071992547409939");
  assert.deepEqual(second,first);
  for(const delta of [-300_001,300_001]) await assert.rejects(verifiedWebhookReceipts(delivery(),config,time+delta),{status:401});
  const withLegacy=delivery();withLegacy.headers.set("x-hubspot-signature-version","v2");withLegacy.headers.set("x-hubspot-signature","unused");
  assert.deepEqual(await verifiedWebhookReceipts(withLegacy,config,time),[first]);
});
test("v2 needs explicit configuration, fixed workflow identity, and cannot substitute for failed v3",async()=>{
  const workflow=Buffer.from('{"portalId":101,"appId":201,"objectType":"ticket","objectId":"4","workflowId":"F1","executionId":"E1"}');
  const legacy={...config,mode:"v2" as const};
  assert.equal((await verifiedWebhookReceipts(delivery(workflow,"v2"),legacy,0))[0].objectId,"4");
  await assert.rejects(verifiedWebhookReceipts(delivery(workflow,"v2"),config,time),{status:401});
  const mixed=delivery(workflow,"v2");mixed.headers.set("x-hubspot-signature-v3","bad");
  await assert.rejects(verifiedWebhookReceipts(mixed,legacy,time),{status:401});
  const absent=Buffer.from(workflow.toString().replace(',"executionId":"E1"',""));
  assert.deepEqual(await verifiedWebhookReceipts(delivery(absent,"v2"),legacy,time),[]);
});
test("signed byte limit, media type, compression, UTF-8 and event scope are enforced",async()=>{
  const large=delivery(Buffer.alloc(1_048_577));await assert.rejects(verifiedWebhookReceipts(large,config,time),{status:413});
  assert.equal(large.bodyUsed,true);
  await assert.rejects(verifiedWebhookReceipts(delivery(Buffer.from([255])),config,time),{status:422});
  for(const [name,value] of [["content-encoding","gzip"],["content-type","application/jsonp"]]) {
    const req=delivery();req.headers.set(name,value);await assert.rejects(verifiedWebhookReceipts(req,config,time),{status:415});assert.equal(req.bodyUsed,false);
  }
  for(const body of [event.replace("ticket.propertyChange","contact.propertyChange"),event.replace('"portalId":101','"portalId":9'),event.replace('"appId":201','"appId":9')])
    await assert.rejects(verifiedWebhookReceipts(delivery(Buffer.from(body)),config,time),{status:422});
  const changed=delivery();changed.headers.set("x-hubspot-signature-v3","A".repeat(44));
  await assert.rejects(verifiedWebhookReceipts(changed,config,time),{status:401});
});
test("trusted ingress rejects duplicate signature headers and keeps concurrent server transport claims isolated",async()=>{
  const ingress:PublicIngress={origin:"https://synthetic.example",host:"synthetic.example",proxyToken:secret};
  for(const header of ["x-hubspot-signature-v3","x-hubspot-signature","x-hubspot-signature-version","x-hubspot-request-timestamp"]) {
    const req={headers:{},socket:{remoteAddress:"127.0.0.1",localAddress:"127.0.0.1"},rawHeaders:[header,"a",header.toUpperCase(),"b"]};
    assert.deepEqual(publicRequestContext(req,ingress),{status:400,message:"Ambiguous proxy headers"});
  }
  assert.equal(verifiedIngress.getStore(),undefined);
  assert.deepEqual(await Promise.all([false,true].map(v=>verifiedIngress.run(v,async()=>{await Promise.resolve();return verifiedIngress.getStore();}))),[false,true]);
});
test("receipt persistence uses a two-second transaction, deduplicates, and durably quarantines a conflicting retry",async()=>{
  const rows=new Map<string,{id:string;payload_hash:Buffer;state:string}>();
  let budget=0;
  const db={async transaction(work:(c:unknown)=>Promise<void>,wait:number) {
    budget=wait; await work({async execute(query:string,args:unknown[]=[]) {
      if(query===sql.K01) return [[{now_ms:time}]];
      if(query===sql.C01) return [[{id:"c",portal_id:"101",pipeline_id:"9",mode:"readonly_poll"}]];
      if(query===sql.E01) {
        const key=String(args[3]);
        if(rows.has(key)) throw Object.assign(Error("duplicate"),{code:"ER_DUP_ENTRY"});
        rows.set(key,{id:String(args[0]),payload_hash:args[4] as Buffer,state:"received"});return [{}];
      }
      if(query===sql.E02) {const r=rows.get(String(args[1]));return [r?[r]:[]];}
      if(query===sql.E04) {for(const row of rows.values()) if(row.id===args[2] && row.state==="received") row.state=String(args[0]);return [{}];}
      throw Error("unexpected query");
    }});
  }} as unknown as MySqlDatabase;
  const [r]=await verifiedWebhookReceipts(delivery(),config,time);
  await persistWebhookReceipts(db,config,"9",[r,r]);assert.equal(rows.size,1);assert.equal(budget,2);
  const changed={...r,hash:Buffer.alloc(32,11)};
  await persistWebhookReceipts(db,config,"9",[changed,changed]);
  assert.deepEqual([...rows.values()].map(v=>v.state),["conflict","conflict"]);
});
test("binding proof is actor/scope/ID bound, tamper evident, and expires at five minutes",()=>{
  const claims={actor:"pm@example.test",portalId:"101",projectId:"P",languageProjectId:null,ticketId:"77",connectionRevision:3,
    projectRevision:1,languageRevision:null,clientRevision:2,identityHash:"b".repeat(64),remoteHash:"a".repeat(64),modifiedAt:time,linkRevision:null};
  const {confirmationTicket,expiresAt}=(()=>{const x=issueBindingTicket(claims,secret,time);return {...x,expiresAt:x.ticket.expiresAt}})();
  const verify=(token:string,actor=claims.actor,scope:{projectId:string;languageProjectId:string|null;ticketId:string}=claims,now=time)=>verifyBindingTicket(token,secret,actor,scope,now);
  assert.equal(verify(confirmationTicket,claims.actor,claims,expiresAt-1).remoteHash,claims.remoteHash);
  for(const fn of [()=>verify(confirmationTicket,claims.actor,claims,expiresAt),()=>verify(confirmationTicket,"other@example.test"),
    ()=>verify(confirmationTicket,claims.actor,{...claims,ticketId:"78"}),()=>verify(confirmationTicket,claims.actor,{...claims,languageProjectId:"L"}),
    ()=>verify(confirmationTicket.replace(/^./,"A"))]) assert.throws(fn,{status:409});
});
