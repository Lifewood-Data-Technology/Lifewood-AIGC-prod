import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {adjudicateHubSpotNonApplication,changeHubSpotPolicy,hubspotApprovalBytes,hubspotNonApplicationBytes,parseHubSpotApproval,verifyHubSpotApprovals,type HubSpotNonApplication,type HubSpotPolicyProposal} from "../db/hubspot-policy.ts";

const now=Date.parse("2026-01-01T01:00:00Z"),executor="operator@example.test";
const signers=["first@example.test","second@example.test"].map(email=>({email,...generateKeyPairSync("ed25519")}));
const keys=Object.fromEntries(signers.map(a=>[a.email,a.publicKey.export({format:"pem",type:"spki"}).toString()]));
const cfg={portalId:"10",pipelineId:"20",timeZone:"Asia/Singapore",ownerEmails:{},companyClients:{}};
const p:HubSpotPolicyProposal={portalId:"10",pipelineId:"20",executor,revision:3,previousMode:"controlled_bidirectional",previousMask:1,mode:"readonly_poll",mask:0,reason:"Disable controlled writes",nonce:"11111111-1111-1111-1111-111111111111",issuedAt:now-1000,expiresAt:now+10000};
const signatures=(bytes:(email:string)=>Buffer)=>signers.map(a=>({email:a.email,signature:sign(null,bytes(a.email),a.privateKey).toString("base64url")}));
const grant={proposal:p,approvals:signatures(email=>hubspotApprovalBytes(p,email))};
function policyDb(mode=p.previousMode,revision=3) {
  const statements:{stmt:string;args:unknown[]}[]=[];
  const tx={async execute(stmt:string,args:unknown[]){
    statements.push({stmt,args});
    if(stmt===sql.C01) return [[{id:"conn",portal_id:"10",pipeline_id:"20",mode,revision,outbound_milestones:1}]];
    if(stmt===sql.K01) return [[{now_ms:now}]];
    if(stmt===sql.L03 || stmt===sql.L02) return [[{id:"link",connection_id:"conn",head_sequence_no:5,sync_state:"outbox_pending"}]];
    if(stmt===sql.J10) return [[{sequence_no:5,operation:"patch",dispatched_ms:now-2000,result_code:"PATCH_READBACK"}]];
    if(stmt.startsWith("SELECT")) return [[]];
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  return {db:{transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},statements};
}
test("C03 offline grants bind both signer identities, revision, expiry, exact mask and executor",()=>{
  const good=parseHubSpotApproval(grant);
  verifyHubSpotApprovals(good,executor,keys,now);
  for(const edit of [{mask:1},{reason:"other"},{revision:4},{portalId:"11"}]) {
    assert.throws(()=>verifyHubSpotApprovals({...good,proposal:{...p,...edit}},executor,keys,now));
  }
  assert.throws(()=>verifyHubSpotApprovals(good,"other@example.test",keys,now));
  assert.throws(()=>verifyHubSpotApprovals(good,executor,keys,p.expiresAt));
  assert.throws(()=>verifyHubSpotApprovals({...good,approvals:[good.approvals[0],good.approvals[0]]},executor,keys,now));
  assert.throws(()=>verifyHubSpotApprovals(good,executor,{...keys,[signers[1].email]:keys[signers[0].email]},now));
  for(const mask of [-1,2,3,4,5,6,7,8,"1"]) assert.throws(()=>parseHubSpotApproval({...grant,proposal:{...p,mask}}));
});
test("C03 refuses stale policy or denied executor and records a successful downgrade with its queue dispositions",async()=>{
  const latch=policyDb();let checked=false;
  assert.deepEqual(await changeHubSpotPolicy(latch.db,cfg,executor,grant,keys,async()=>{checked=true}),{mode:"readonly_poll",outboundMilestones:0,revision:4});
  assert.ok(checked);
  assert.ok([sql.C03,sql.J06,sql.J09,sql.L11].every(text=>latch.statements.some(s=>s.stmt===text)));
  const audit=latch.statements.find(s=>s.args[0]==="hubspot.connection.changed")!;
  assert.deepEqual(JSON.parse(String(audit.args[3])).approvedBy,signers.map(k=>k.email));
  for(const [fx,authorize] of [[policyDb("readonly_poll",4),async()=>{}],[policyDb(),async()=>{throw Error("denied")}]] as const) {
    await assert.rejects(changeHubSpotPolicy(fx.db,cfg,executor,grant,keys,authorize));
    assert.ok(!fx.statements.some(s=>s.stmt===sql.C03));
  }
});
test("terminal nonapplication needs provider evidence attested for the exact uncertain dispatch; GET absence cannot advance head",async()=>{
  const proposal:HubSpotNonApplication={executor,portalId:"10",pipelineId:"20",linkId:"link",sequence:"5",operation:"patch",dispatchedMs:now-2000,oldResultCode:"PATCH_READBACK",certificateId:"provider-confirmation-unit-1",evidenceSha256:"0".repeat(64),
    terminalResolution:"REJECTED_WITHOUT_COMMIT",lateDelivery:"IMPOSSIBLE",issuedAt:p.issuedAt,expiresAt:p.expiresAt,nonce:p.nonce};
  const approved=(q:HubSpotNonApplication)=>({proposal:q,approvals:signatures(email=>hubspotNonApplicationBytes(q,email))});
  const fx=policyDb();
  assert.deepEqual(await adjudicateHubSpotNonApplication(fx.db,cfg,executor,approved(proposal),keys,async()=>{}),{state:"not_applied",receiptId:p.nonce,sequence:"5"});
  const outcome=fx.statements.find(s=>s.stmt===sql.J11)!;
  assert.deepEqual(outcome.args,["not_applied",null,"CERTIFIED_NOT_APPLIED","5","link",now-2000,"PATCH_READBACK"]);
  for(const edit of [{sequence:"6"},{dispatchedMs:now-2001},{oldResultCode:"OTHER"},{terminalResolution:"GET_NOT_FOUND"},{lateDelivery:"UNKNOWN"}]) {
    const fx=policyDb(),body=approved({...proposal,...edit} as HubSpotNonApplication);
    await assert.rejects(adjudicateHubSpotNonApplication(fx.db,cfg,executor,body,keys,async()=>{}));
    assert.ok(!fx.statements.some(s=>s.stmt===sql.J11));
  }
});
