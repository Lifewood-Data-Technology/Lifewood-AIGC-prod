import {createPublicKey,verify} from "node:crypto";
import type {PoolConnection,RowDataPacket} from "mysql2/promise";
import {PublicError} from "../lib/security-controls.ts";
import {hubspotProjectSql as psql} from "./hubspot-project-sql.ts";
import {hubspotSql as sql} from "./hubspot-sql.ts";
import {advanceHubSpotHead,hsConnection,hsNow,hsRows,hsWrite,one,type HubSpotConfig,type HubSpotDatabase} from "./hubspot-integration.ts";

type Mode="off"|"readonly_poll"|"controlled_bidirectional";
export interface HubSpotPolicyProposal {
  portalId:string;pipelineId:string;executor:string;revision:number;
  previousMode:Mode;previousMask:number;mode:Mode;mask:number;
  reason:string;nonce:string;issuedAt:number;expiresAt:number;
}
interface Approval {email:string;signature:string}
const modes=new Set(["off","readonly_poll","controlled_bidirectional"]);
const invalid=()=>new PublicError("Invalid Ticket connection change.",422);
const denied=()=>new PublicError("Two independent approvals are required.",403);
const fields=["portalId","pipelineId","executor","revision","previousMode","previousMask","mode","mask","reason","nonce","issuedAt","expiresAt"] as const;
function record(value:unknown):value is Record<string,unknown> {return !!value && typeof value==="object" && !Array.isArray(value)}
function exactKeys(v:Record<string,unknown>,keys:readonly string[]) {return Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k))}
const safeEmail=(v:unknown):v is string=>typeof v==="string" && v.length<=254 && /^[^\s@]+@[^\s@]+$/.test(v) && v===v.toLowerCase().trim();
export function parseHubSpotApproval(input:unknown) {
  if(!record(input) || !exactKeys(input,["proposal","approvals"]) || !record(input.proposal) || !exactKeys(input.proposal,fields) || !Array.isArray(input.approvals) || input.approvals.length!==2) throw invalid();
  const v=input.proposal;
  if(!safeEmail(v.executor) || ![v.portalId,v.pipelineId].every(x=>typeof x==="string" && /^[1-9]\d{0,254}$/.test(x)) ||
    !Number.isSafeInteger(v.revision) || Number(v.revision)<1 || !modes.has(String(v.previousMode)) || !modes.has(String(v.mode)) ||
    ![0,1].includes(v.mask as number) || ![0,1,2,3,4,5,6,7].includes(v.previousMask as number) ||
    v.previousMode===v.mode && v.previousMask===v.mask || typeof v.reason!=="string" || !v.reason.trim() || v.reason.length>500 ||
    typeof v.nonce!=="string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v.nonce) ||
    !Number.isSafeInteger(v.issuedAt) || !Number.isSafeInteger(v.expiresAt) || Number(v.expiresAt)<=Number(v.issuedAt) || Number(v.expiresAt)-Number(v.issuedAt)>300000) throw invalid();
  const approvals:Approval[]=input.approvals.map(x=>{
    if(!record(x) || !exactKeys(x,["email","signature"]) || !safeEmail(x.email) || typeof x.signature!=="string" || !/^[\w-]{86}$/.test(x.signature)) throw invalid();
    return {email:x.email,signature:x.signature};
  });
  return {proposal:v as unknown as HubSpotPolicyProposal,approvals};
}
/** Offline signing bytes. Identities are exact lowercase account emails, signatures are base64url Ed25519. */
export function hubspotApprovalBytes(p:HubSpotPolicyProposal,email:string) {
  return Buffer.from(JSON.stringify(["lifewood.hubspot.connection.v1",...fields.map(k=>p[k]),email]),"utf8");
}
export function verifyHubSpotApprovals(parsed:ReturnType<typeof parseHubSpotApproval>,executor:string,publicKeys:Readonly<Record<string,string>>,now:number) {
  const {proposal:p,approvals}=parsed;
  if(executor!==p.executor || now<p.issuedAt || now>=p.expiresAt || approvals[0].email===approvals[1].email) throw denied();
  verifyPair(approvals,publicKeys,email=>hubspotApprovalBytes(p,email));
}
function verifyPair(approvals:Approval[],publicKeys:Readonly<Record<string,string>>,bytes:(email:string)=>Buffer) {
  if(approvals.length!==2 || approvals[0].email===approvals[1].email) throw denied();
  const fingerprints=new Set<string>();
  for(const a of approvals) {
    if(!Object.hasOwn(publicKeys,a.email)) throw denied();
    let ok=false;
    try {
      const key=createPublicKey(publicKeys[a.email]);
      const pub=key.export({format:"der",type:"spki"}).toString("hex");
      ok=key.asymmetricKeyType==="ed25519" && !fingerprints.has(pub) && verify(null,bytes(a.email),key,Buffer.from(a.signature,"base64url"));
      fingerprints.add(pub);
    } catch {throw denied()}
    if(!ok) throw denied();
  }
}
export async function changeHubSpotPolicy(db:HubSpotDatabase,config:HubSpotConfig,executor:string,input:unknown,publicKeys:Readonly<Record<string,string>>,authorize:(c:PoolConnection)=>Promise<void>) {
  const parsed=parseHubSpotApproval(input),p=parsed.proposal;
  return db.transaction(async c=>{
    const conn=await hsConnection(c,config),now=await hsNow(c);
    await authorize(c);
    verifyHubSpotApprovals(parsed,executor,publicKeys,now);
    if(conn.portal_id!==p.portalId || conn.pipeline_id!==p.pipelineId || Number(conn.revision)!==p.revision || conn.mode!==p.previousMode || Number(conn.outbound_milestones)!==p.previousMask)
      throw new PublicError("Ticket connection changed. Obtain fresh approvals.",409);
    const completionRevoked=p.previousMode==="controlled_bidirectional" && (p.previousMask&1)===1 && (p.mode!=="controlled_bidirectional" || (p.mask&1)===0);
    const nextRevoked=completionRevoked ? p.revision+1 : Number(conn.completion_revoked_revision||0);
    one(await hsWrite(c,sql.C03,p.mode,p.mask,nextRevoked,conn.id,p.revision));
    const stopAll=p.previousMode==="controlled_bidirectional" && p.mode!=="controlled_bidirectional";
    // D-SYNC-1: unsent Project writes are frozen as well; re-enabling writes re-queues them only after a fresh check.
    if(stopAll) await hsWrite(c,psql.P39,conn.id);
    if(stopAll) {
      let after="";
      while(true) {
        const links=await hsRows(c,sql.L03,conn.id,after);
        for(const row of links) {
          if(row.head_sequence_no==null) continue;
          const [link]=await hsRows(c,sql.L02,row.id);
          await hsWrite(c,sql.J06,link.id);
          await hsWrite(c,sql.J09,link.id);
          await advanceHubSpotHead(c,link);
        }
        if(links.length<50) break;
        after=String(links[links.length-1].id);
      }
    }
    const result={revision:p.revision+1,mode:p.mode,outboundMilestones:p.mask};
    await hsWrite(c,"INSERT INTO audit_logs (action,actor_email,subject,details,created_at) VALUES (?,?,?,?,?)","hubspot.connection.changed",executor,p.nonce,
      JSON.stringify({proposal:p,approvedBy:parsed.approvals.map(a=>a.email),result}),new Date(now).toISOString());
    return result;
  });
}

export function readHubSpotApproverKeys(values:NodeJS.ProcessEnv=process.env):Readonly<Record<string,string>> {
  let keys:unknown;
  try {keys=JSON.parse(values.HUBSPOT_POLICY_APPROVERS||"null")} catch {throw denied()}
  if(!record(keys) || Object.keys(keys).length<2 || Object.entries(keys).some(([email,key])=>!safeEmail(email) || typeof key!=="string" || !key.startsWith("-----BEGIN PUBLIC KEY-----"))) throw denied();
  return keys as Record<string,string>;
}
export interface HubSpotNonApplication {
  linkId:string;sequence:string;dispatchedMs:number;oldResultCode:string;portalId:string;pipelineId:string;executor:string;
  operation:"patch"|"create"|"note"|"update";certificateId:string;evidenceSha256:string;terminalResolution:"REJECTED_WITHOUT_COMMIT";lateDelivery:"IMPOSSIBLE";
  issuedAt:number;expiresAt:number;nonce:string;
}
const evidenceKeys=["linkId","sequence","dispatchedMs","oldResultCode","portalId","pipelineId","executor","operation","certificateId","evidenceSha256","terminalResolution","lateDelivery","issuedAt","expiresAt","nonce"] as const;
/** Sign only after inspecting the provider's definitive rejection for this dispatch and ruling out delayed processing. */
export function hubspotNonApplicationBytes(p:HubSpotNonApplication,email:string) {
  return Buffer.from(JSON.stringify(["lifewood.hubspot.terminal-nonapplication.v1",...evidenceKeys.map(k=>p[k]),email]),"utf8");
}
export async function adjudicateHubSpotNonApplication(db:HubSpotDatabase,config:HubSpotConfig,executor:string,input:unknown,publicKeys:Readonly<Record<string,string>>,authorizeLink:(c:PoolConnection,link:RowDataPacket)=>Promise<void>):Promise<{sequence:string;state:"not_applied";receiptId:string}> {
  if(!record(input) || !exactKeys(input,["proposal","approvals"]) || !record(input.proposal) || !exactKeys(input.proposal,evidenceKeys) || !Array.isArray(input.approvals) || input.approvals.length!==2) throw invalid();
  const p=input.proposal as unknown as HubSpotNonApplication;
  if(!safeEmail(p.executor) || typeof p.linkId!=="string" || !p.linkId.trim() || p.linkId.length>255 || typeof p.sequence!=="string" || !/^[1-9]\d{0,18}$/.test(p.sequence) ||
    !Number.isSafeInteger(p.dispatchedMs) || p.dispatchedMs<0 || typeof p.oldResultCode!=="string" || !/^[A-Z0-9_]{1,64}$/.test(p.oldResultCode) ||
    !["patch","create","note","update"].includes(p.operation) || typeof p.certificateId!=="string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{4,127}$/.test(p.certificateId) ||
    typeof p.evidenceSha256!=="string" || !/^[a-f0-9]{64}$/.test(p.evidenceSha256) || p.terminalResolution!=="REJECTED_WITHOUT_COMMIT" || p.lateDelivery!=="IMPOSSIBLE" ||
    typeof p.nonce!=="string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(p.nonce) ||
    !Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expiresAt) || p.expiresAt<=p.issuedAt || p.expiresAt-p.issuedAt>300000 || p.dispatchedMs>p.issuedAt) throw invalid();
  const approvals:Approval[]=input.approvals.map(a=>{
    if(!record(a) || !exactKeys(a,["email","signature"]) || !safeEmail(a.email) || typeof a.signature!=="string" || !/^[\w-]{86}$/.test(a.signature)) throw invalid();
    return {email:a.email,signature:a.signature};
  });
  return db.transaction(async c=>{
    const conn=await hsConnection(c,config),now=await hsNow(c);
    if(executor!==p.executor || conn.portal_id!==p.portalId || conn.pipeline_id!==p.pipelineId || now<p.issuedAt || now>=p.expiresAt) throw denied();
    verifyPair(approvals,publicKeys,email=>hubspotNonApplicationBytes(p,email));
    const [link]=await hsRows(c,sql.L02,p.linkId);
    if(!link || link.connection_id!==conn.id) throw new PublicError("Ticket link unavailable.",404);
    await authorizeLink(c,link);
    const [j]=(await hsRows(c,sql.J10,link.id)).filter(row=>String(row.sequence_no)===p.sequence);
    if(!j || String(link.head_sequence_no)!==p.sequence || j.operation!==p.operation || Number(j.dispatched_ms)!==p.dispatchedMs || j.result_code!==p.oldResultCode) throw new PublicError("Dispatched operation changed.",409);
    // HubSpot returned an object for this create; reconcile it instead of certifying it as not applied.
    if(j.operation==="create" && j.remote_object_id) throw new PublicError("HubSpot returned an object for this write. Reconcile it instead.",409);
    one(await hsWrite(c,sql.J11,"not_applied",null,"CERTIFIED_NOT_APPLIED",p.sequence,link.id,p.dispatchedMs,p.oldResultCode));
    await hsWrite(c,"INSERT INTO audit_logs (action,actor_email,subject,details,created_at) VALUES (?,?,?,?,?)","hubspot.nonapplication.certified",executor,p.nonce,JSON.stringify({proposal:p,approvedBy:approvals.map(a=>a.email),result:"not_applied"}),new Date(now).toISOString());
    await advanceHubSpotHead(c,link);
    return {sequence:p.sequence,state:"not_applied",receiptId:p.nonce};
  });
}

