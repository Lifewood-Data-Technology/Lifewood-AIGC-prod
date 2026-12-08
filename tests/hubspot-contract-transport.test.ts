import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { hubspotLanguages, mapHubSpotLanguage, hubspotLanguageForCode, hashHubSpotProperties, describeHubSpotTicket,
  hubspotStageIds, canCloseHubSpotStage, sameHubSpotLanguage } from "../lib/hubspot-contract.ts";
import { createHubSpotTransport, readHubSpotConfig } from "../runtime/hubspot-transport.ts";
import { HubSpotRejectedWrite } from "../runtime/hubspot-sync.ts";

test("25 language choices, protected unmapped values, four regional assumptions and explicit regional round trips",()=>{
  assert.equal(Object.keys(hubspotLanguages).length,25);
  assert.deepEqual(Object.entries(hubspotLanguages).filter(([,value])=>value===null).map(([key])=>key),
    ["Filipino / Tagalog","Burmese","Khmer","Lao","Dutch","Polish","Russian","Turkish","Other"]);
  for(const [name,code] of Object.entries(hubspotLanguages)){
    assert.equal(mapHubSpotLanguage(name).code,code);
    if(code)assert.equal(hubspotLanguageForCode(code),name);
    else assert.equal(mapHubSpotLanguage(name).flag,"unmapped_language");
  }
  for(const name of ["English","Spanish","Arabic","Portuguese"]) assert.equal(mapHubSpotLanguage(name).flag,"default_region_assumed");
  assert.deepEqual(["English","Spanish","Arabic","Portuguese"].map(name=>mapHubSpotLanguage(name).code),["en-US","es-ES","ar-SA","pt-BR"]);
  assert.deepEqual(["en-GB","es-419","ar","ar-SA","zh-TW"].map(hubspotLanguageForCode),["English","Spanish","Arabic","Arabic",null]);
  // Legacy region-less "ar" tasks still satisfy an Arabic (ar-SA) ticket; nothing else is loosened.
  assert.deepEqual([["ar-SA","ar-SA"],["ar","ar-SA"],["ar-SA","ar"],["en-GB","en-US"],["ar",null],[null,null]].map(([task,code])=>sameHubSpotLanguage(task,code)),
    [true,true,false,false,false,false]);
  assert.equal(mapHubSpotLanguage("Indonesian").code,"id-ID");
  assert.equal(mapHubSpotLanguage("Vietnamese").code,"vi-VN");
  assert.equal(Object.keys(hubspotStageIds).length,9);
  assert.deepEqual(Object.entries(hubspotStageIds).filter(([,id])=>canCloseHubSpotStage(id)).map(([k])=>k),["Not Started","In Progress","Ready for Delivery","Client Review"]);
});
test("digest hashes a fixed presence-aware projection and preserves distinct empty, zero and invalid dates",async()=>{
  const h=hashHubSpotProperties;
  assert.equal(await h({planned_video_quantity:"01",rework_reason:"Other;Content Error;Other"}),await h({planned_video_quantity:1,rework_reason:"Content Error;Other",hs_lastmodifieddate:"unrelated"}));
  assert.notEqual(await h({}),await h({content:null}));
  assert.notEqual(await h({planned_video_quantity:"0"}),await h({planned_video_quantity:""}));
  assert.notEqual(await h({target_completion_date:"2026-02-30"}),await h({target_completion_date:"2026-03-02"}));
  assert.equal(describeHubSpotTicket({content:"  original  "}).text,"  original  ");
  assert.match(describeHubSpotTicket({service_type:"video_generation",planned_video_quantity:0}).text,/^\[系统按结构化字段拼装\].*服务：视频制作.*片数：0/);
  assert.doesNotMatch(describeHubSpotTicket({service_type:"video_generation"}).text,/video_generation/);
});
test("local HTTP Ticket transport checks tenant, caps search, handles optional company access and classifies write rejections",async()=>{
  const config=readHubSpotConfig({HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"12",HUBSPOT_PIPELINE_ID:"34"})!;
  let status=200,primaryDenied=false,primaryMissing=false,body:Record<string,unknown>={},calls=0,errorBody:Record<string,unknown>|null=null;
  const server=createServer(async(req,res)=>{
    calls++;const url=new URL(req.url!,"http://localhost");res.setHeader("content-type","application/json");
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    if(chunks.length)body=JSON.parse(Buffer.concat(chunks).toString());
    if(url.pathname==="/account-info/v3/details")res.end('{"portalId":12}');
    else if(url.pathname.endsWith("/search"))res.end('{"results":[{"id":"123"}]}');
    else if(url.pathname.endsWith("/companies")){
      res.statusCode=primaryMissing?404:primaryDenied?403:200;res.end(JSON.stringify({results:[{toObjectId:"999",associationTypes:[{category:"HUBSPOT_DEFINED",label:"Primary"}]}]}));
    } else if(url.pathname.endsWith("/associations/0-970")){
      // D-SYNC-1: a Ticket read also reads its HubSpot Project associations.
      res.end('{"results":[]}');
    } else if(req.method==="PATCH"){
      res.statusCode=status;res.end(JSON.stringify(errorBody ?? {status:"error",errorType:"RATE_LIMIT",correlationId:"synthetic-attempt"}));
    } else {
      assert.ok(url.searchParams.get("propertiesWithHistory")?.includes("hs_pipeline_stage"));
      res.end(JSON.stringify({id:"123",properties:{hs_pipeline:"34",subject:"Folio"},propertiesWithHistory:{}}));
    }
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const address=server.address();assert.ok(address && typeof address!=="string");
  const local="http://127.0.0.1:"+address.port;
  const send:typeof fetch=(input,init)=>{
    const url=new URL(String(input));assert.equal(url.origin,"https://api.hubapi.com");
    return fetch(local+url.pathname+url.search,init);
  };
  try{
    const transport=createHubSpotTransport(config,"fixture-only",send),signal=AbortSignal.timeout(10000);
    assert.deepEqual(await transport.page({windowStart:0,upper:1,after:null},signal),{ids:["123"],after:null});
    assert.equal(body.limit,50);
    assert.equal((await transport.read("123",signal)).primaryCompanyId,"999");primaryDenied=true;
    assert.equal((await transport.read("123",signal)).primaryCompanyId,null);
    // A company-association list that 404s while the Ticket itself was read is unavailable (502), never a missing Ticket.
    primaryDenied=false;primaryMissing=true;
    await assert.rejects(transport.read("123",signal),{status:502});
    primaryMissing=false;
    status=429;await assert.rejects(transport.complete("123",{hs_pipeline_stage:hubspotStageIds.Completed},signal),HubSpotRejectedWrite);
    status=503;await assert.rejects(transport.complete("123",{},signal),e=>!(e instanceof HubSpotRejectedWrite));
    // UAT S3-W5: HubSpot's 400 for a duplicate unique AIGC key is an identity conflict (resolved by lookup), not a rejection.
    status=400;errorBody={status:"error",category:"VALIDATION_ERROR",correlationId:"synthetic-dup",
      message:"Cannot set PropertyValueCoordinates{portalId=12, objectTypeId=ObjectTypeId{legacyObjectType=TICKET}, propertyName=aigc_origin_key, value=task:t-1} on 2. 1 already has that value."};
    await assert.rejects(transport.complete("123",{},signal),e=>!(e instanceof HubSpotRejectedWrite) && (e as {status?:number}).status===409);
    errorBody={status:"error",category:"VALIDATION_ERROR",correlationId:"synthetic-invalid",message:"Property values were not valid"};
    await assert.rejects(transport.complete("123",{},signal),HubSpotRejectedWrite);
    errorBody=null;
    const before=calls;
    await assert.rejects(createHubSpotTransport({...config,portalId:"99"},"fixture-only",send).read("123",signal),/portal mismatch/);
    assert.equal(calls,before+1);
  }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));}
});
