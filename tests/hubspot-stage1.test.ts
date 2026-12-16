import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {startFakeServices,storageHost} from "./isolated/hubspot-fake-server.mjs";
import {optionalLiveReadonly} from "./isolated/hubspot-browser.mjs";
import {createHubSpotTransport,readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {provesCompletion} from "../runtime/hubspot-jobs.ts";
import {storedMultipartIntegrity} from "../runtime/direct-upload-integrity.ts";
import {readPublicIngress} from "../runtime/public-ingress.ts";
import {parseEnv} from "node:util";

test("deployment template matches the 26 runtime variables and defaults deny writes",()=>{
 const template=readFileSync(new URL("../docs/config/hubspot.env.example",import.meta.url),"utf8");
 const names=[...template.matchAll(/^(HUBSPOT_[A-Z_]+)=/gm)].map(match=>match[1]);
 const files=["runtime/hubspot-transport.ts","lib/hubspot-webhook.ts","lib/hubspot-bind-ticket.ts","db/hubspot-policy.ts","db/hubspot-api-bind.ts"];
 const source=files.map(file=>readFileSync(new URL("../"+file,import.meta.url),"utf8")).join("\n");
 const required=[...new Set(source.match(/\bHUBSPOT_(?:ENABLED|PORTAL_ID|PIPELINE_ID|TIME_ZONE|SOURCE_ID|ACCESS_TOKEN|WEBHOOK_MODE|WEBHOOK_SECRET|APP_ID|BIND_HMAC_KEY|COMPANY_CLIENTS|SHARED_COMPANIES|OWNER_EMAILS|CREATE_ENABLED|UNIQUE_REQUEST_ID_VERIFIED|NOTE_ENABLED|POLICY_APPROVERS)\b/g))];
 // ACCESS_TOKEN is consumed by the runtime server, independent of config parsing.
 assert.equal(names.length,26);assert.match(template,/^HUBSPOT_WRITE_PROJECT_ALLOWLIST=$/m);for(const name of required)assert.ok(names.includes(name));
 for(const name of ["ENABLED","CREATE_ENABLED","UNIQUE_REQUEST_ID_VERIFIED","NOTE_ENABLED","PROJECT_COMPLETE_ENABLED","DESERET_PROJECT_ENABLED","UNIQUE_PROJECT_ID_VERIFIED"])assert.match(template,new RegExp("^HUBSPOT_"+name+"=0$","m"));
 assert.equal(readHubSpotConfig({HUBSPOT_ENABLED:"0"}),null);
 // D-SYNC-1: Ticket intake stays the default until Project intake is chosen explicitly.
 assert.match(template,/^HUBSPOT_INTAKE_UNIT=ticket$/m);
 // Any defined LIFEWOOD_PUBLIC_ORIGIN (even a placeholder) switches public ingress on; the template keeps it commented.
 assert.match(template,/^# LIFEWOOD_PUBLIC_ORIGIN=$/m);assert.doesNotMatch(template,/^LIFEWOOD_PUBLIC_ORIGIN=/m);
 assert.equal(readPublicIngress(parseEnv(template) as NodeJS.ProcessEnv),null);
 assert.match(template,/HUBSPOT_SOURCE_ID[\s\S]*controlled_bidirectional|controlled_bidirectional[\s\S]*HUBSPOT_SOURCE_ID/);
});

test("live readonly never reads a credential or calls network by default, and requires explicit input",async()=>{
 let calls=0;const send=(async()=>{calls++;throw Error("Unexpected network");}) as typeof fetch;
 assert.deepEqual(await optionalLiveReadonly(false,{NODE_ENV:"test",HUBSPOT_UAT_API_KEY_FILE:"does-not-exist"},send),{enabled:false});
 await assert.rejects(optionalLiveReadonly(true,{NODE_ENV:"test"},send),/Explicit absolute/);
 assert.equal(calls,0);
});

test("actual HubSpot transport reaches only local HTTP, resolves Primary and proves a terminal write",async()=>{
 const fixture=await startFakeServices();
 try {
  const config={portalId:"700",pipelineId:"31",timeZone:"Asia/Singapore",companyClients:{"22":"client"},ownerEmails:{"91":"sales"},integrationSourceId:"isolated-transport"};
  const destinations:string[]=[];
  const send:typeof fetch=async(input,init)=>{
   const url=new URL(String(input));assert.equal(url.origin,"https://api.hubapi.com");
   const local=fixture.origin+"/hubspot"+url.pathname+url.search;destinations.push(new URL(local).hostname);
   const headers=new Headers(init?.headers);headers.delete("authorization");return fetch(local,{...init,headers,redirect:"error"});
  };
  const transport=createHubSpotTransport(config,"synthetic-transport-token",send),signal=AbortSignal.timeout(5000);
  const page=await transport.page({windowStart:0,upper:Date.now(),after:null},signal);assert.deepEqual(page.ids,["910000001"]);
  const before=await transport.read(page.ids[0],signal);assert.equal(before.primaryCompanyId,"22");
  const proof={actualCompletionDate:"2026-12-06",acceptanceStatus:"Accepted"} as const,at=Date.now();
  await transport.complete(before.id,{hs_pipeline_stage:"4243065539",actual_completion_date:"2026-12-06",acceptance_status:"Accepted"},signal);
  const after=await transport.read(before.id,signal);assert.equal(provesCompletion(before,after,proof,config,at),true);
  assert.equal(fixture.writes.length,1);assert.ok(destinations.length>3&&destinations.every(host=>host==="127.0.0.1"));
 } finally {await fixture.close();}
});

test("lost response retains remote write and withholds readback until explicit recovery",async()=>{
 const fixture=await startFakeServices();
 try {
  fixture.setFault("response-lost");
  const url=fixture.origin+"/hubspot/crm/v3/objects/tickets/910000001";
  await assert.rejects(fetch(url,{method:"PATCH",body:JSON.stringify({properties:{hs_pipeline_stage:"4243065539"}})}));
  assert.equal((await fetch(url)).status,503);assert.equal(fixture.writes.length,1);
  fixture.setFault(null);assert.equal((await (await fetch(url+"?properties=hs_pipeline_stage")).json()).properties.hs_pipeline_stage,"4243065539");
  assert.equal(fixture.writes.length,1);
 } finally {await fixture.close();}
});

test("local storage requires owned bucket/key, verifies actual part bytes and reports the real COMPOSITE multipart checksum",async()=>{
 const fixture=await startFakeServices();
 try {
  const Bucket="lifewood-isolated-offline",Key="lifewood-audit/runs/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/video.mp4",bytes=Buffer.from("owned fixture bytes");
  const command=(name:string,input:object)=>fetch(fixture.origin+"/storage/command",{method:"POST",body:JSON.stringify({command:name,input})});
  assert.equal((await command("HeadObjectCommand",{Bucket:"production",Key})).status,500);
  assert.equal((await command("HeadObjectCommand",{Bucket,Key})).status,404);
  const {UploadId}=await (await command("CreateMultipartUploadCommand",{Bucket,Key,Metadata:{"lifewood-upload-session":"owned-session"}})).json();
  const source=`https://${Bucket}.s3.ap-southeast-1.wasabisys.com/${Key}?uploadId=${UploadId}&partNumber=1`;
  assert.equal(storageHost(new URL(source)),true);assert.equal(storageHost(new URL("https://production.s3.ap-southeast-1.wasabisys.com/key")),false);
  const sha256=createHash("sha256").update(bytes).digest("base64");
  const put=(hash:string)=>fetch(fixture.origin+"/storage/browser?url="+encodeURIComponent(source),{method:"PUT",body:bytes,headers:{"x-amz-checksum-sha256":hash}});
  assert.equal((await put("bad-checksum")).status,500);assert.equal((await put(sha256)).status,200);
  const {Parts}=await (await command("ListPartsCommand",{Bucket,Key,UploadId})).json();assert.equal(Parts[0].Size,bytes.length);
  assert.equal((await command("CompleteMultipartUploadCommand",{Bucket,Key,UploadId,MultipartUpload:{Parts}})).status,200);
  const head=await (await command("HeadObjectCommand",{Bucket,Key})).json();assert.equal(head.ContentLength,bytes.length);assert.equal(head.Metadata["lifewood-upload-session"],"owned-session");
  // The application's own integrity check must accept what the fixture reports.
  const composite=createHash("sha256").update(Buffer.from(sha256,"base64")).digest("base64")+"-1";
  assert.equal(head.ChecksumSHA256,composite);assert.equal(head.ChecksumType,"COMPOSITE");
  assert.match(storedMultipartIntegrity(bytes.length,{"1":sha256},{checksumSha256:head.ChecksumSHA256,checksumType:head.ChecksumType}),/^wasabi-sha256-parts-v1:[a-f0-9]{64}$/);
  assert.throws(()=>storedMultipartIntegrity(bytes.length,{"1":sha256},{checksumSha256:sha256,checksumType:"FULL_OBJECT"}),{code:"UPLOAD_CHECKSUM_MISMATCH"});
 } finally {await fixture.close();}
});
