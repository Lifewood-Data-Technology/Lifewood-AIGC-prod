import { apiError, authenticatedEmail } from "../../_auth";
import { consumeRateLimit, PublicError, readBoundedJson } from "../../../../lib/security-controls";
import { bindTicket } from "../../../../db/hubspot-api-bind";
import { acknowledgeProjectReview, dismissStagedProject, releaseExistingTickets, restoreDismissedProject } from "../../../../db/hubspot-api-project";
import { completeProjectIntake } from "../../../../db/hubspot-api-intake";
import { dismissedProjectPage } from "../../../../db/hubspot-platform";
import { resolveCompanyChange } from "../../../../db/hubspot-api-review";
import { diffTicket, resolveTicket, uncertainJobs } from "../../../../db/hubspot-api-diff";
import { actorFor, invalidField, localId, recheck, syncScope, visibleLink } from "../../../../db/hubspot-api-access";
import { env } from "../../../../runtime/node-environment";
import { adjudicateHubSpotNonApplication, readHubSpotApproverKeys } from "../../../../db/hubspot-policy";
import { getHubSpotConfig, readHubSpotProjectLive, reconcileHubSpotLink, refreshStoredCompanyClients, requestHubSpotSync, setHubSpotProjectPrimaryCompany } from "../../../../runtime/hubspot-sync";

type Operation="sync"|"diff"|"resolve"|"lookup"|"confirm"|"uncertain"|"reconcile"|"adjudicate"|"release"|"acknowledge"|"complete"|"review"|"dismiss"|"restore"|"dismissed";
const validFields:Record<Operation,readonly string[]>={
  sync:[],diff:[],uncertain:[],reconcile:[],adjudicate:["proposal","approvals"],release:["revision"],acknowledge:["revision"],
  complete:["revision","client","plannedDueDate","scope"],review:["revision","action","client"],dismiss:["revision","reason"],restore:["revision"],dismissed:[],
  lookup:["projectId","languageProjectId","ticketId","tombstoneOverrideReason"],confirm:["projectId","languageProjectId","ticketId","confirmationTicket","tombstoneOverrideReason"],
  resolve:["decision","receiptId","baseHash","remoteHash","expectedRevision","expectedPlanVersion","linkRevision"],
};
export async function hubspotEndpoint(request:Request,op:Operation,linkId?:string) {
  try {
    const email=authenticatedEmail(request);
    const reads=op==="diff" || op==="uncertain" || op==="dismissed";
    if(!reads && request.headers.get("origin")!==new URL(request.url).origin) throw new PublicError("Same-origin request required.",403);
    let input:Record<string,unknown>={};
    if(!reads) {
      if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json") throw new PublicError("JSON metadata required.",415);
      const decoded=await readBoundedJson(request);
      if(!decoded || typeof decoded!=="object" || Array.isArray(decoded) || Object.keys(decoded).some(k=>!validFields[op].includes(k))) throw invalidField();
      input=decoded as Record<string,unknown>;
    }
    // Plan v3 §2.2: a new customer or a remembered company also needs customer management (rechecked in the transaction).
    const newCustomer=typeof input.client==="object" && input.client!==null && (input.client as {mode?:unknown}).mode==="new";
    const customerDecision=(op==="complete" && (input.scope==="remember" || newCustomer)) || (op==="review" && newCustomer);
    const actor=await actorFor(email,op==="sync" || op==="diff"?"read":op==="resolve"?"manage":"bind",undefined,customerDecision?["customers.manage"]:[]);
    if(!reads) await consumeRateLimit(env.DB,"hubspot."+op,email,op==="sync"?4:30,60_000);
    let result:unknown;
    switch(op) {
      case "sync":
        await env.DB.transaction(async c=>{await recheck(c,actor);await syncScope(c,actor);});
        result=await requestHubSpotSync();
        break;
      case "diff": result=await diffTicket(actor,localId(linkId));break;
      case "resolve": result=await resolveTicket(actor,localId(linkId),input);break;
      case "uncertain": result=await uncertainJobs(actor,localId(linkId));break;
      case "adjudicate": {
        const id=localId(linkId);
        if(!input.proposal || typeof input.proposal!=="object" || !("linkId" in input.proposal) || input.proposal.linkId!==id) throw invalidField();
        result=await adjudicateHubSpotNonApplication(env.DB,getHubSpotConfig(),email,input,readHubSpotApproverKeys(),async(c,link)=>{
          if(link.id!==id) throw invalidField();
          await recheck(c,actor);
          await visibleLink(c,actor,id);
        });
        break;
      }
      case "reconcile":
        result=await reconcileHubSpotLink(localId(linkId),async(c,link)=>{
          await recheck(c,actor);
          await visibleLink(c,actor,link.id);
        });
        break;
      case "release": result=await releaseExistingTickets(actor,localId(linkId),input);break;
      case "acknowledge": result=await acknowledgeProjectReview(actor,localId(linkId),input);break;
      case "complete":
        result=await completeProjectIntake(actor,localId(linkId),input,{db:env.DB,config:getHubSpotConfig(),readProject:readHubSpotProjectLive,canManageCustomers:customerDecision,
          createCustomer:async(c,actorEmail,customer,now)=>(await import("../../../../db/backend")).createCustomerInTransaction(c,actorEmail,customer,now)});
        // Committed: a failed refresh only delays the new setting to the next run, it never fails the completed request.
        if(input.scope==="remember") await refreshStoredCompanyClients().catch(error=>console.warn("HubSpot company settings refresh deferred",{error:String(error)}));
        break;
      case "review":
        result=await resolveCompanyChange(actor,localId(linkId),input,{db:env.DB,config:getHubSpotConfig(),canManageCustomers:customerDecision,
          setPrimaryCompany:setHubSpotProjectPrimaryCompany,wake:requestHubSpotSync,
          createCustomer:async(c,actorEmail,customer,now)=>(await import("../../../../db/backend")).createCustomerInTransaction(c,actorEmail,customer,now)});
        break;
      // 2026-12-10: a staged Project is set aside in AIGC only, or put back in the staged list. Neither writes HubSpot nor
      // starts a sync run (a run also sends queued writes); restoring reads that one Project.
      // The next page of the ignored list (a read): ?after=<link id>.
      case "dismissed": {
        const after=new URL(request.url).searchParams.get("after") ?? "";
        result=await dismissedProjectPage(env.DB,actor,getHubSpotConfig(),after===""?"":localId(after));
        break;
      }
      case "dismiss": result=await dismissStagedProject(actor,localId(linkId),input,{db:env.DB,config:getHubSpotConfig()});break;
      case "restore": result=await restoreDismissedProject(actor,localId(linkId),input,{db:env.DB,config:getHubSpotConfig(),readProject:readHubSpotProjectLive});break;
      case "lookup":
      case "confirm": result=await bindTicket(actor,input,op==="confirm");break;
    }
    return Response.json(result,{status:op==="sync"?202:200,headers:{"cache-control":"private, no-store"}});
  } catch(error) {
    const status=(error as {status?:number})?.status;
    if(!(error instanceof PublicError) && (status===503 || status===409 || status===404 || (error as {code?:string})?.code==="ER_DUP_ENTRY"))
      return apiError(new PublicError(status===503?"Ticket integration is unavailable.":status===404?"Ticket not found.":"The Ticket changed. Reload and review.",status ?? 409),"Ticket action failed.");
    return apiError(error,"Ticket action failed.");
  }
}
