// The fake HubSpot CRM model, driven through the application's real transport: what later suites rely on when they test
// Project binding, Ticket creation and updates, manual close and their failure paths.
import test from "node:test";
import assert from "node:assert/strict";
import {startFakeServices,fixtureIdentity} from "./isolated/hubspot-fake-server.mjs";
import {associationTypes,projectPipeline,projectStages} from "./isolated/hubspot-fake-crm.mjs";
import {createHubSpotTransport} from "../runtime/hubspot-transport.ts";
import {HubSpotRejectedWrite,provesCompletion} from "../runtime/hubspot-jobs.ts";
import {hubspotAssociationTypes,hubspotProjectPipelineId,hubspotProjectStageIds} from "../lib/hubspot-contract.ts";

const config={portalId:"700",pipelineId:"31",timeZone:"Asia/Singapore",companyClients:{"22":"client"},ownerEmails:{"91":"sales"},
  integrationSourceId:"isolated-transport",createEnabled:true,uniqueRequestPropertyVerified:true,noteEnabled:true,
  workbenchOrigin:"https://hubspot-isolated.example.test",projectPipelineId:projectPipeline,projectCompleteEnabled:true,
  deseretProjectEnabled:true,uniqueProjectPropertyVerified:true};

async function withFixture(run:(fixture:Awaited<ReturnType<typeof startFakeServices>>,transport:ReturnType<typeof createHubSpotTransport>,signal:AbortSignal)=>Promise<void>,ticketUpdateEnabled=false) {
  const fixture=await startFakeServices();
  try {
    const send:typeof fetch=async(input,init)=>{
      const url=new URL(String(input));assert.equal(url.origin,"https://api.hubapi.com");
      const headers=new Headers(init?.headers);headers.delete("authorization");
      return fetch(fixture.origin+"/hubspot"+url.pathname+url.search,{...init,headers,redirect:"error"});
    };
    await run(fixture,createHubSpotTransport({...config,ticketUpdateEnabled},"synthetic-transport-token",send),AbortSignal.timeout(20000));
  } finally {await fixture.close();}
}
const ticketProperties=(key:string)=>({aigc_origin_key:key,subject:"Aurora film - English",hubspot_owner_id:"91",service_type:"video_generation",
  hs_pipeline:"31",hs_pipeline_stage:"4243065534",target_completion_date:"2027-01-15",aigc_language:"English"});

test("the fixture states HubSpot's identifiers independently, and they agree with the application's contract",()=>{
  assert.equal(projectPipeline,hubspotProjectPipelineId);
  assert.deepEqual(projectStages,hubspotProjectStageIds);
  for(const [name,id] of Object.entries(hubspotAssociationTypes)) assert.equal(associationTypes[name as keyof typeof associationTypes],id,name);
});

test("a seeded Ticket reads exactly as before: Primary company 22 and no known Project",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const ticket=await transport.read("910000001",signal);
    assert.equal(ticket.primaryCompanyId,"22");
    assert.equal(ticket.projectIds,undefined);
    assert.deepEqual((await transport.page({windowStart:0,upper:Date.now(),after:null},signal)).ids,["910000001"]);
    assert.equal(fixture.writes.length,0);
  });
});

test("single-object reads select properties and history independently, with only ID and timestamps by default",async()=>{
  await withFixture(async fixture=>{
    const ticket=fixture.crm.seedTicket(),project=fixture.crm.seedProject();
    for(const [kind,id,created,field] of [["tickets",ticket.id,"createdate","subject"],["0-970",project.id,"hs_createdate","hs_name"]]) {
      const url=fixture.origin+"/hubspot/crm/v3/objects/"+kind+"/"+id;
      const defaults=await (await fetch(url)).json();
      assert.deepEqual(Object.keys(defaults.properties).sort(),[created,"hs_lastmodifieddate","hs_object_id"].sort());
      assert.equal(defaults.properties.hs_object_id,id);
      assert.deepEqual(defaults.propertiesWithHistory??{},{});
      const selected=await (await fetch(url+"?properties="+field+",hs_pipeline&propertiesWithHistory=hs_pipeline_stage")).json();
      assert.deepEqual(Object.keys(selected.properties).sort(),[field,"hs_pipeline"].sort());
      assert.deepEqual(Object.keys(selected.propertiesWithHistory),["hs_pipeline_stage"]);
    }
  });
});

for(const first of ["create","patch"] as const) test("release concurrent Ticket and Project writes in either order: "+first,async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000005"});
    await transport.prepareCreate!(signal);
    const gates=fixture.holdCloseRace();
    const requests={
      create:transport.create!(ticketProperties("task:race"),signal,"22",project.id),
      patch:transport.patchProject!(project.id,{hs_pipeline_stage:projectStages.Completed,actual_completion_date:"2026-12-14"},signal)
    };
    try {
      await Promise.race([Promise.all([gates.create.arrived,gates.patch.arrived]),...Object.values(requests).map(r=>r.then(()=>assert.fail("early reply")))]);
      assert.equal(fixture.writes.length,0);
      gates[first].release();
      await requests[first];
      assert.deepEqual(fixture.writes.map(w=>w.kind),[first==="patch"?"project.patch":"ticket.create"]);
    } finally {gates.create.release();gates.patch.release()}
    await Promise.all(Object.values(requests));
    assert.equal(fixture.writes.length,2);
    assert.equal((await transport.readProject!(project.id,signal,"close")).ticketStages?.[(await requests.create).id],"4243065534");
  });
});

test("transport requests Ticket origin, Start Date, merged IDs and Project identity",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const fields={aigc_origin_key:"task:read",aigc_start_date:"2026-12-14",hs_merged_object_ids:"123;456"};
    const ticket=fixture.crm.seedTicket({properties:fields}),read=await transport.read(ticket.id,signal);
    for(const [name,value] of Object.entries(fields)) assert.equal(read.properties[name],value,name);
    for(const key of ["aigc_start_date","hs_merged_object_ids"]) assert.equal(read.propertiesWithHistory![key].length,1);
    const project=fixture.crm.seedProject({properties:{aigc_project_id:"project-1"}});
    assert.equal((await transport.readProject!(project.id,signal)).properties.aigc_project_id,"project-1");
  });
});

test("archived Tickets require the transport's archived fallback for legacy, seeded and created records",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    await transport.prepareCreate!(signal);
    const created=await transport.create!(ticketProperties("task:archived"),signal,"22");
    for(const id of ["910000001",fixture.crm.seedTicket().id,created.id]) {
      fixture.crm.archive("tickets",id);
      const path="/crm/v3/objects/tickets/"+id;
      assert.equal((await fetch(fixture.origin+"/hubspot"+path)).status,404);
      const start=fixture.calls.length,read=await transport.read(id,signal);
      assert.deepEqual([read.id,read.archived,read.primaryCompanyId],[id,true,null]);
      assert.deepEqual(fixture.calls.slice(start).filter(call=>call.path===path).map(call=>new URLSearchParams(call.search).get("archived")),[null,"true"]);
    }
  });
});

test("a Project reads with its Primary company, its Deals and only its service-pipeline Tickets",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000001",name:"Jiarui package B",dealIds:["555"],otherCompanyIds:["23"]});
    fixture.crm.seedTicket({id:"920100001",projectId:project.id});
    fixture.crm.seedTicket({id:"920100002",projectId:project.id,pipeline:"77"});
    const read=await transport.readProject!(project.id,signal);
    assert.equal(read.primaryCompanyId,"22");
    assert.deepEqual(read.dealIds,["555"]);
    assert.deepEqual(read.ticketIds,["920100001"]);
    assert.equal(read.properties.hs_name,"Jiarui package B");
    assert.equal(read.properties.hs_pipeline_stage,projectStages.Execution);
    // The other-pipeline Ticket never enters the service-pipeline poll either.
    assert.deepEqual((await transport.page({windowStart:0,upper:Date.now()+1000,after:null},signal)).ids.sort(),["910000001","920100001"]);
    assert.deepEqual((await transport.read("920100001",signal)).projectIds,[project.id]);
    assert.deepEqual((await transport.projectPage!({windowStart:0,upper:Date.now()+1000,after:null},signal)).ids,[project.id]);
  });
});

test("an archived Project is read in its archived form, and one that is gone is reported missing",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000002"});
    fixture.crm.archive("projects",project.id);
    const read=await transport.readProject!(project.id,signal);
    assert.equal(read.archived,true);assert.deepEqual(read.ticketIds,[]);
    await assert.rejects(transport.readProject!("930000099",signal),(error:{status?:number;projectMissing?:boolean})=>error.status===404 && error.projectMissing===true);
    assert.deepEqual((await transport.projectPage!({windowStart:0,upper:Date.now()+1000,after:null},signal)).ids,[]);
  });
});

test("two Primary companies leave the Project without a trusted company; a company moved in HubSpot is read as the new one",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000003",otherCompanyIds:["23"]});
    fixture.crm.projectCompanies.get(project.id)!.get("23")!.add(associationTypes.projectPrimaryCompany);
    assert.equal((await transport.readProject!(project.id,signal)).primaryCompanyId,null);
    fixture.crm.setPrimaryCompany(project.id,"23");
    assert.equal((await transport.readProject!(project.id,signal)).primaryCompanyId,"23");
    // Restoring the reviewed company when no other company holds the label is one association write.
    fixture.crm.setPrimaryCompany(project.id,null);
    await transport.setProjectPrimaryCompany!(project.id,"22",signal);
    assert.equal((await transport.readProject!(project.id,signal)).primaryCompanyId,"22");
    assert.deepEqual(fixture.writes.map(write=>write.kind),["project.company"]);
  });
});

// Found while writing this fixture (round 0, 2026-12-14) and fixed in round 3 (Spec tasks, T3.12): the fixture answers the label
// archive with 204 and no body, as HubSpot documents it, and the transport used to parse every successful answer as JSON, so
// the label was dropped in HubSpot and the call then threw. The real API's answer is still to be confirmed (no HubSpot access).
test("restoring a Project's company drops the Primary label another company still holds",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000011",otherCompanyIds:["23"]});
    fixture.crm.projectCompanies.get(project.id)!.get("23")!.add(associationTypes.projectPrimaryCompany);
    await transport.setProjectPrimaryCompany!(project.id,"22",signal);
    assert.equal((await transport.readProject!(project.id,signal)).primaryCompanyId,"22");
    assert.deepEqual(fixture.writes.map(write=>write.kind),["project.company","project.company.unlabel"]);
    // The other company keeps its plain association.
    assert.deepEqual([...fixture.crm.projectCompanies.get(project.id)!.get("23")!],[associationTypes.projectToCompany]);
  });
});

test("a created Ticket carries the unique key, the Primary company and its Project; a second create for the key is a conflict",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000004"});
    await transport.prepareCreate!(signal);
    const created=await transport.create!(ticketProperties("task:lp-1"),signal,"22",project.id);
    const read=await transport.read(created.id,signal);
    assert.equal(read.primaryCompanyId,"22");assert.deepEqual(read.projectIds,[project.id]);
    assert.equal(read.properties.aigc_origin_key,"task:lp-1");
    assert.equal(read.propertiesWithHistory!.hs_pipeline_stage[0].sourceType,"INTEGRATION");
    assert.equal(read.propertiesWithHistory!.hs_pipeline_stage[0].sourceId,fixtureIdentity.source);
    assert.deepEqual((await transport.findByRequestId!("task:lp-1",signal)).map(ticket=>ticket.id),[created.id]);
    assert.deepEqual((await transport.readProject!(project.id,signal)).ticketIds,[created.id]);
    await assert.rejects(transport.create!(ticketProperties("task:lp-1"),signal,"22",project.id),(error:{status?:number})=>error.status===409);
    assert.equal(fixture.tickets.size,2);
    assert.deepEqual(fixture.writes.map(write=>[write.kind,write.outcome]),[["ticket.create","applied"],["ticket.create","refused"]]);
  });
});

for(const when of ["before","after"] as const) test("hold a matching create "+when+" applying it, then release once",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const hold=fixture.crm.holdNext("ticket.create",when);
    await transport.prepareCreate!(signal);
    assert.equal(fixture.crm.pendingFaults(),1);
    let answered=false;
    const request=transport.create!(ticketProperties("task:hold"),signal,"22").then(t=>{answered=true;return t});
    try {
      await Promise.race([hold.arrived,request.then(()=>assert.fail("answered before release"))]);
      assert.equal((await transport.findByRequestId!("task:hold",signal)).length,when==="after"?1:0);
      assert.equal(answered,false);
      assert.equal(fixture.crm.pendingFaults(),0);
    } finally {hold.release()}
    assert.ok(fixture.tickets.has((await request).id));
    assert.equal(fixture.writes.length,1);
  });
});

test("a create whose answer is lost still made one Ticket, found again by its key",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000005"});
    await transport.prepareCreate!(signal);
    fixture.crm.failNext("ticket.create","response-lost");
    await assert.rejects(transport.create!(ticketProperties("task:lp-2"),signal,"22",project.id),(error:unknown)=>error instanceof TypeError && !(error instanceof HubSpotRejectedWrite));
    const found=await transport.findByRequestId!("task:lp-2",signal);
    assert.equal(found.length,1);assert.deepEqual(found[0].projectIds,[project.id]);
    assert.deepEqual(fixture.writes.map(write=>write.outcome),["applied-response-lost"]);
    assert.equal(fixture.crm.pendingFaults(),0);
  });
});

test("a create is refused without the unique key definition, and a creation into a missing Project is refused",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    fixture.crm.options.uniqueTicketKey=false;
    await assert.rejects(transport.prepareCreate!(signal),/Unique request identity unavailable/);
    fixture.crm.options.uniqueTicketKey=true;
    await transport.prepareCreate!(signal);
    await assert.rejects(transport.create!(ticketProperties("task:lp-3"),signal,"22","930000098"),(error:unknown)=>error instanceof HubSpotRejectedWrite && error.status===400);
    assert.equal(fixture.tickets.size,1);
    // A refused write is still a write that was sent: suites that count writes see it.
    assert.deepEqual(fixture.writes.map(write=>[write.method,write.outcome]),[["POST","refused"]]);
  });
});

test("rate limiting and missing scopes are refusals that apply nothing",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000006"});
    await transport.prepareCreate!(signal);
    fixture.crm.failNext("ticket.create","rate-limit");
    await assert.rejects(transport.create!(ticketProperties("task:lp-4"),signal,"22",project.id),
      (error:unknown)=>error instanceof HubSpotRejectedWrite && error.status===429 && error.retryAfter==="1");
    fixture.crm.failNext("project.patch","forbidden");
    await assert.rejects(transport.patchProject!(project.id,{hs_pipeline_stage:projectStages.Completed},signal),
      (error:unknown)=>error instanceof HubSpotRejectedWrite && error.status===403);
    assert.equal(fixture.tickets.size,1);
    assert.equal((await transport.readProject!(project.id,signal)).properties.hs_pipeline_stage,projectStages.Execution);
    assert.deepEqual(fixture.writes.map(write=>write.outcome),["refused","refused"]);
  });
});

test("this integration's Ticket write is proven by history; a person's later edit is told apart",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000007"});
    await transport.prepareCreate!(signal);
    const created=await transport.create!(ticketProperties("task:lp-5"),signal,"22",project.id);
    const before=await transport.read(created.id,signal),at=Date.now();
    await transport.complete(created.id,{hs_pipeline_stage:"4243065539",actual_completion_date:"2026-12-14",acceptance_status:"Accepted"},signal);
    const after=await transport.read(created.id,signal),proof={actualCompletionDate:"2026-12-14",acceptanceStatus:"Accepted"} as const;
    assert.equal(provesCompletion(before,after,proof,config,at),true);
    fixture.crm.externalEdit("tickets",created.id,{hs_pipeline_stage:"4247902939"});
    const reworked=await transport.read(created.id,signal);
    assert.equal(reworked.properties.hs_pipeline_stage,"4247902939");
    assert.equal(reworked.propertiesWithHistory!.hs_pipeline_stage.at(-1)!.sourceType,"CRM_UI");
    assert.equal(provesCompletion(before,reworked,proof,config,at),false);
  });
});

test("transport.update refuses impossible dates before any request and accepts a real leap day",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const id="910000001";
    for(const day of ["2026-02-31","2026-13-01","2026-02-29"]) {
      await assert.rejects(transport.update!(id,{aigc_start_date:day+"T00:00:00.000Z"},signal),/Ticket update not allowed/);
      assert.deepEqual(fixture.calls,[]);
    }
    const properties={aigc_start_date:"2028-02-29T00:00:00.000Z"};
    await transport.update!(id,properties,signal);
    assert.deepEqual(fixture.writes,[{method:"PATCH",ticketId:id,properties}]);
  },true);
});

test("transport.update refuses disabled and foreign fields before any request and PATCHes only Start Date",async()=>{
  const properties={aigc_start_date:"2026-12-14T00:00:00.000Z"};
  for(const enabled of [false,true]) await withFixture(async(fixture,transport,signal)=>{
    const id="910000001";
    await assert.rejects(transport.update!(id,enabled?{...properties,subject:"foreign"}:properties,signal));
    assert.deepEqual(fixture.calls,[]);
    if(enabled) {
      await transport.update!(id,properties,signal);
      assert.deepEqual(fixture.writes,[{method:"PATCH",ticketId:id,properties}]);
      assert.equal((await transport.read(id,signal)).properties.aigc_start_date,properties.aigc_start_date);
    }
  },enabled);
});

test("a Ticket write can succeed while its read-back is withheld, until reads are restored",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const ticket=fixture.crm.seedTicket({id:"920100003"});
    fixture.crm.failNext("ticket.patch","readback-unavailable");
    await transport.complete(ticket.id,{aigc_start_date:"2026-12-14"},signal);
    await assert.rejects(transport.read(ticket.id,signal),(error:{status?:number})=>error.status===503);
    fixture.crm.restoreReads();
    assert.equal((await transport.read(ticket.id,signal)).properties.aigc_start_date,"2026-12-14");
    assert.equal(fixture.writes.length,1);
  });
});

test("a Project is created once per AIGC project ID, completed by this integration, and found again by its ID",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    await transport.prepareProjectCreate!(signal);
    const properties={hs_name:"Deseret book 12",hs_pipeline:projectPipeline,hs_pipeline_stage:projectStages.Execution,aigc_project_id:"aigc-project-1"};
    const created=await transport.createProject!(properties,signal,"22","555");
    await assert.rejects(transport.createProject!(properties,signal,"22","555"),(error:{status?:number})=>error.status===409);
    const found=await transport.findProjectByAigcId!("aigc-project-1",signal);
    assert.equal(found.length,1);assert.equal(found[0].id,created.id);assert.equal(found[0].primaryCompanyId,"22");assert.deepEqual(found[0].dealIds,["555"]);
    fixture.crm.failNext("project.patch","response-lost");
    await assert.rejects(transport.patchProject!(created.id,{hs_pipeline_stage:projectStages.Completed,actual_completion_date:"2026-12-14"},signal));
    const completed=await transport.readProject!(created.id,signal);
    assert.equal(completed.properties.hs_pipeline_stage,projectStages.Completed);
    const latest=completed.propertiesWithHistory!.hs_pipeline_stage[0];
    assert.equal(latest.sourceType,"INTEGRATION");assert.equal(latest.sourceId,fixtureIdentity.source);
    // A person reopening it in HubSpot becomes the latest source.
    fixture.crm.externalEdit("projects",created.id,{hs_pipeline_stage:projectStages.Execution});
    assert.equal((await transport.readProject!(created.id,signal)).propertiesWithHistory!.hs_pipeline_stage[0].sourceType,"CRM_UI");
  });
});

test("a Project's Ticket list is paged, and more than a thousand stops the read as it does today",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const paged=fixture.crm.seedProject({id:"930000008"});
    const ids=Array.from({length:250},(_,i)=>String(921000000+i));
    for(const id of ids) fixture.crm.seedTicket({id,projectId:paged.id});
    assert.deepEqual((await transport.readProject!(paged.id,signal)).ticketIds,ids);
    const asked=fixture.calls.filter(call=>call.kind==="hubspot");
    assert.equal(asked.filter(call=>call.path.endsWith("/associations/tickets")).length,3);
    assert.equal(asked.filter(call=>call.path.endsWith("/tickets/batch/read")).length,3);
    const huge=fixture.crm.seedProject({id:"930000009"});
    for(let i=0;i<1001;i++) fixture.crm.linkTicketToProject(String(922000000+i),huge.id);
    await assert.rejects(transport.readProject!(huge.id,signal),/Too many HubSpot associations/);
  });
});

test("a failed association read is an unavailable read, never a missing Project",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000010"});
    fixture.crm.failNext("project.associations","not-found");
    await assert.rejects(transport.readProject!(project.id,signal),(error:{status?:number;projectMissing?:boolean})=>error.status===502 && error.projectMissing!==true);
    fixture.crm.failNext("project.read","unavailable");
    await assert.rejects(transport.readProject!(project.id,signal),(error:{status?:number})=>error.status===503);
    assert.equal((await transport.readProject!(project.id,signal)).id,project.id);
  });
});

test("a Note is written once for a receipt and recognised as this integration's own",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const link=config.workbenchOrigin+"/?receipt=receipt-1&project=aigc-project-1";
    assert.deepEqual(await transport.findNoteReceipt!("910000001","receipt-1",signal),[]);
    const note=await transport.note!("910000001","receipt-1",link,signal);
    assert.deepEqual(await transport.findNoteReceipt!("910000001","receipt-1",signal),[note.id]);
    assert.deepEqual(fixture.writes.map(write=>write.kind),["note.create"]);
  });
});

// ---- Review round 0 (Codex): the fixture's own guarantees ---------------------------------------------------------------

test("a completion made by a person, or by another integration, with the very same values proves nothing",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const values={hs_pipeline_stage:"4243065539",actual_completion_date:"2026-12-14",acceptance_status:"Accepted"};
    const proof={actualCompletionDate:"2026-12-14",acceptanceStatus:"Accepted"} as const;
    for(const [id,by] of [["920100010",undefined],["920100011",{sourceType:"INTEGRATION",sourceId:"another-app"}]] as const) {
      fixture.crm.seedTicket({id});
      const before=await transport.read(id,signal),at=Date.now();
      fixture.crm.externalEdit("tickets",id,values,by?{by}:{});
      const after=await transport.read(id,signal);
      assert.equal(after.properties.hs_pipeline_stage,"4243065539");
      assert.equal(provesCompletion(before,after,proof,config,at),false);
    }
    // The same values written by this integration are proof.
    fixture.crm.seedTicket({id:"920100012"});
    const before=await transport.read("920100012",signal),at=Date.now();
    await transport.complete("920100012",values,signal);
    assert.equal(provesCompletion(before,await transport.read("920100012",signal),proof,config,at),true);
  });
});

test("a write right after many seeded objects is still stamped after them, so its proof holds",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    for(let i=0;i<150;i++) fixture.crm.seedTicket({id:String(923000000+i)});
    const id="923000149",before=await transport.read(id,signal),at=Date.now();
    await transport.complete(id,{hs_pipeline_stage:"4243065539",actual_completion_date:"2026-12-14",acceptance_status:"Accepted"},signal);
    const after=await transport.read(id,signal);
    assert.ok(Date.parse(after.properties.hs_lastmodifieddate!)>Date.parse(before.properties.hs_lastmodifieddate!));
    assert.equal(provesCompletion(before,after,{actualCompletionDate:"2026-12-14",acceptanceStatus:"Accepted"},config,at),true);
  });
});

test("the Ticket search honours the change window, the page size and the order, and never finds an archived Ticket",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const ids=Array.from({length:120},(_,i)=>String(924000000+i));
    for(const id of ids) fixture.crm.seedTicket({id});
    assert.deepEqual((await transport.page({windowStart:0,upper:1,after:null},signal)).ids,[]);
    const upper=Date.now()+60000,seen:string[]=[];
    let after:string|null=null,pages=0;
    do {
      const page=await transport.page({windowStart:0,upper,after},signal);
      assert.ok(page.ids.length<=50);seen.push(...page.ids);after=page.after;pages++;
    } while(after!==null);
    assert.equal(pages,3);
    // The seeded Ticket of the earlier fixture is the oldest change, then the new ones in the order they were made.
    assert.deepEqual(seen,["910000001",...ids]);
    fixture.crm.archive("tickets",ids[0]);
    assert.equal((await transport.page({windowStart:0,upper,after:null},signal)).ids.includes(ids[0]),false);
    // A failed search is a read: it is never counted as a write.
    fixture.crm.failNext("project.search","unavailable");
    await assert.rejects(transport.projectPage!({windowStart:0,upper,after:null},signal),(error:{status?:number})=>error.status===503);
    assert.equal(fixture.writes.length,0);
  });
});

test("an archived Ticket no longer holds its unique key in a search",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000012"});
    await transport.prepareCreate!(signal);
    const created=await transport.create!(ticketProperties("task:lp-6"),signal,"22",project.id);
    fixture.crm.archive("tickets",created.id);
    assert.deepEqual(await transport.findByRequestId!("task:lp-6",signal),[]);
  });
});

test("IDs beyond 2^53 cross the wire exactly, a new object never takes a seeded ID, and an ID is seeded once",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const project=fixture.crm.seedProject({id:"930000013",dealIds:["9007199254740995"]});
    fixture.crm.seedTicket({id:"9007199254740993",projectId:project.id});
    const read=await transport.readProject!(project.id,signal);
    assert.deepEqual(read.ticketIds,["9007199254740993"]);assert.deepEqual(read.dealIds,["9007199254740995"]);
    // The first automatic ID is taken by a Ticket somebody made: the created Ticket gets the next one.
    const manual=fixture.crm.seedTicket({id:"920000001",properties:{subject:"Made by hand"}});
    await transport.prepareCreate!(signal);
    const created=await transport.create!(ticketProperties("task:lp-7"),signal,"22",project.id);
    assert.notEqual(created.id,manual.id);
    assert.equal(fixture.tickets.get(manual.id)!.properties.subject,"Made by hand");
    assert.throws(()=>fixture.crm.seedTicket({id:manual.id}),/already exists/);
    assert.throws(()=>fixture.crm.seedProject({id:project.id}),/already exists/);
  });
});

test("a write can be applied, lose its answer and stay unreadable until reads are restored; a fault that cannot apply is refused",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const ticket=fixture.crm.seedTicket({id:"920100020"});
    fixture.crm.failNext("ticket.patch","response-lost-unreadable");
    await assert.rejects(transport.complete(ticket.id,{aigc_start_date:"2026-12-14"},signal),(error:unknown)=>error instanceof TypeError);
    await assert.rejects(transport.read(ticket.id,signal),(error:{status?:number})=>error.status===503);
    assert.equal(fixture.crm.pendingFaults(),0);
    fixture.crm.restoreReads();
    assert.equal((await transport.read(ticket.id,signal)).properties.aigc_start_date,"2026-12-14");
    assert.deepEqual(fixture.writes.map(write=>write.outcome),["applied-response-lost"]);
    assert.throws(()=>fixture.crm.failNext("project.read","response-lost"),/needs a request that writes/);
    assert.throws(()=>fixture.crm.failNext("ticket.create","no-such-fault"),/Unknown fixture fault/);
  });
});

test("every write that was sent is counted once, also when it names nothing that exists or cannot be read",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    await assert.rejects(transport.complete("999999999",{hs_pipeline_stage:"4243065539"},signal),(error:{status?:number})=>error.status===404);
    const base=fixture.origin+"/hubspot/crm/v3/objects/tickets";
    assert.equal((await fetch(base+"/910000001",{method:"PATCH",body:"{not json"})).status,500);
    assert.equal((await fetch(base,{method:"POST",body:JSON.stringify({properties:{},associations:{}})})).status,500);
    assert.deepEqual(fixture.writes.map(write=>[write.method,write.outcome]),[["PATCH","refused"],["PATCH","refused"],["POST","refused"]]);
    assert.equal(fixture.tickets.size,1);
    // A write whose body is too large to read is counted as well.
    assert.equal((await fetch(base+"/910000001",{method:"PATCH",body:Buffer.alloc(33*1024*1024,32)}).catch(()=>({status:500}))).status,500);
    assert.deepEqual(fixture.writes.at(-1),{method:"PATCH",path:"/crm/v3/objects/tickets/910000001",outcome:"refused"});
    fixture.writes.pop();
    // A read that fails the same way is not a write.
    assert.equal((await fetch(base+"/search",{method:"POST",body:"{not json"})).status,500);
    assert.equal(fixture.writes.length,3);
  });
});

test("a write after an object stamped by the test, even ahead of now, is still later than it",async()=>{
  await withFixture(async(fixture,transport,signal)=>{
    const values={hs_pipeline_stage:"4243065539",actual_completion_date:"2026-12-14",acceptance_status:"Accepted"};
    for(const [id,offset] of [["920100030",0],["920100031",60000]] as const) {
      fixture.crm.seedTicket({id,at:new Date(Date.now()+offset).toISOString()});
      const before=await transport.read(id,signal);
      await transport.complete(id,values,signal);
      const after=await transport.read(id,signal);
      assert.ok(Date.parse(after.properties.hs_lastmodifieddate!)>Date.parse(before.properties.hs_lastmodifieddate!),"offset "+offset);
    }
  });
});
