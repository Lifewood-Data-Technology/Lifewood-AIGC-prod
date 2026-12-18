import { apiError, authenticatedEmail } from "../../_auth";
import { consumeRateLimit, PublicError, readBoundedJson } from "../../../../lib/security-controls";
import { closeHubSpotProject, HubSpotCloseChanged } from "../../../../db/hubspot-api-close";
import { bindTicket } from "../../../../db/hubspot-api-bind";
import { acknowledgeProjectReview, dismissStagedProject, releaseExistingTickets, restoreDismissedProject } from "../../../../db/hubspot-api-project";
import { completeProjectIntake } from "../../../../db/hubspot-api-intake";
import { bindProjects, HubSpotBindRefused, HubSpotPreviewChanged, setProjectAutoTicket, unbindProject,projectLinkState,openLinkOperation,settleLinkOperation,linkOperationOf } from "../../../../db/hubspot-api-bindings";
import { HubSpotLinkInProgress, HubSpotLinkOperationEnded } from "../../../../db/hubspot-link-operations";
import { hubspotProjectDetail, hubspotProjectList, ingestProjectById, projectBindingSummaries, projectCandidates } from "../../../../db/hubspot-api-binding-reads";
import { dismissedProjectPage } from "../../../../db/hubspot-platform";
import { resolveCompanyChange } from "../../../../db/hubspot-api-review";
import { diffTicket, resolveTicket, uncertainJobs } from "../../../../db/hubspot-api-diff";
import { actorFor, invalidField, localId, recheck, syncScope, visibleLink } from "../../../../db/hubspot-api-access";
import { env } from "../../../../runtime/node-environment";
import { adjudicateHubSpotNonApplication, readHubSpotApproverKeys } from "../../../../db/hubspot-policy";
import { getHubSpotConfig, readHubSpotProjectLive, reconcileHubSpotLink, refreshStoredCompanyClients, requestHubSpotSync, setHubSpotProjectPrimaryCompany } from "../../../../runtime/hubspot-sync";

type Operation="sync"|"diff"|"resolve"|"lookup"|"confirm"|"uncertain"|"reconcile"|"adjudicate"|"release"|"acknowledge"|"complete"|"review"|"dismiss"|"restore"|"dismissed"
  // Many-to-one Spec §10: the HubSpot Projects page and linking AIGC projects to a HubSpot Project.
  |"projects"|"project"|"candidates"|"ingest"|"link"|"unlink"|"autoTicket"|"linkState"
  // Round 10 (design §11.12.3): the linked projects of one HubSpot Project, as the list's expanded row shows them.
  |"summaryBindings"|"close"
  // Design §6.5 (round 7A, 2026-12-16): link attempts recorded by the server.
  |"linkOpen"|"linkOperation"|"linkSettle";
const validFields:Record<Operation,readonly string[]>={
  sync:[],diff:[],uncertain:[],reconcile:[],adjudicate:["proposal","approvals"],release:["revision","ticketIds"],acknowledge:["revision"],
  projects:[],project:[],summaryBindings:[],candidates:[],ingest:["externalProjectId"],link:["operationId","revision","projectIds","confirmCompanyId","autoTicket","confirmedCandidates","firstLink"],unlink:["revision"],autoTicket:["revision","autoTicket","confirmedCandidates"],
  linkState:[],linkOpen:["operationId","linkId","projectIds","versions"],linkOperation:[],linkSettle:["projectId"],
  close:["mode","requestId","revision","actualCompletionDate","note","acknowledgedWarnings"],
  complete:["revision","client","plannedDueDate","scope"],review:["revision","action","client"],dismiss:["revision","reason"],restore:["revision"],dismissed:[],
  lookup:["projectId","languageProjectId","ticketId","tombstoneOverrideReason"],confirm:["projectId","languageProjectId","ticketId","confirmationTicket","tombstoneOverrideReason"],
  resolve:["decision","receiptId","baseHash","remoteHash","expectedRevision","expectedPlanVersion","linkRevision"],
};
export async function hubspotEndpoint(request:Request,op:Operation,linkId?:string,projectId?:string) {
  try {
    const email=authenticatedEmail(request);
    const reads=op==="diff" || op==="uncertain" || op==="dismissed";
    // Many-to-one Spec §10: the list, the detail and the candidates are reads as well (no body, no rate limit).
    const query=reads || op==="projects" || op==="project" || op==="candidates" || op==="linkState" || op==="linkOperation" || op==="summaryBindings";
    if(!query && request.headers.get("origin")!==new URL(request.url).origin) throw new PublicError("Same-origin request required.",403);
    let input:Record<string,unknown>={};
    if(!query) {
      if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json") throw new PublicError("JSON metadata required.",415);
      const decoded=await readBoundedJson(request);
      if(!decoded || typeof decoded!=="object" || Array.isArray(decoded) || Object.keys(decoded).some(k=>!validFields[op].includes(k))) throw invalidField();
      input=decoded as Record<string,unknown>;
    }
    // Plan v3 §2.2: a new customer or a remembered company also needs customer management (rechecked in the transaction).
    const newCustomer=typeof input.client==="object" && input.client!==null && (input.client as {mode?:unknown}).mode==="new";
    const customerDecision=(op==="complete" && (input.scope==="remember" || newCustomer)) || (op==="review" && newCustomer);
    const actor=await actorFor(email,op==="sync" || op==="diff"?"read":op==="resolve"?"manage":"bind",undefined,customerDecision?["customers.manage"]:[]);
    if(!query) await consumeRateLimit(env.DB,"hubspot."+op,email,op==="sync"?4:30,60_000);
    let result:unknown;
    const binding=()=>({db:env.DB,config:getHubSpotConfig(),readProject:readHubSpotProjectLive});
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
      case "close": result=await closeHubSpotProject(actor,localId(linkId),input,{...binding(),readProject:id=>readHubSpotProjectLive(id,"close")});break;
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
      // Many-to-one Spec §10. None of these writes HubSpot or starts a sync run; linking and taking a Project in by its ID
      // read that one Project.
      case "projects": {
        const search=new URL(request.url).searchParams;
        result=await hubspotProjectList(actor,{view:search.get("view") ?? undefined,stage:search.get("stage") ?? undefined,ready:search.get("ready") ?? undefined,
          q:search.get("q") ?? undefined,page:search.get("page") ?? undefined,deseret:search.get("deseret") ?? undefined},binding());
        break;
      }
      case "project": result=await hubspotProjectDetail(actor,localId(linkId),binding());break;
      case "summaryBindings": result=await projectBindingSummaries(actor,localId(linkId),binding());break;
      case "candidates": {
        const search=new URL(request.url).searchParams;
        result=await projectCandidates(actor,{clientId:search.get("clientId") ?? undefined,q:search.get("q") ?? undefined,id:search.get("id") ?? undefined},binding());
        break;
      }
      case "ingest": result=await ingestProjectById(actor,input,binding());break;
      case "link": result=await bindProjects(actor,localId(linkId),input,binding());break;
      case "unlink": result=await unbindProject(actor,localId(linkId),localId(projectId),input,binding());break;
      case "autoTicket": result=await setProjectAutoTicket(actor,localId(linkId),localId(projectId),input,binding());break;
      // Round 7A, Codex review 3 (N07): whether one project is linked to one HubSpot Project. The read changes nothing;
      // settling ends a link that was sent and not answered. Neither reads nor writes HubSpot.
      case "linkState": result=await projectLinkState(actor,localId(linkId),localId(projectId),binding());break;
      // Design §6.5: an attempt is opened before the link is sent, read by the project's edit form, and settled when its
      // result is not known. None of these reads or writes HubSpot.
      case "linkOpen": result=await openLinkOperation(actor,input,binding());break;
      case "linkOperation": {
        const search=new URL(request.url).searchParams;
        result=await linkOperationOf(actor,{projectId:search.get("projectId") ?? undefined},binding());
        break;
      }
      case "linkSettle": result=await settleLinkOperation(actor,String(linkId ?? ""),input,binding());break;
    }
    return Response.json(result,{status:op==="sync"?202:200,headers:{"cache-control":"private, no-store"}});
  } catch(error) {
    // A refused link says which AIGC projects, or what about the HubSpot Project, stands in the way (R7.5).
    if(error instanceof HubSpotBindRefused)
      return Response.json({error:error.message,code:error.code,rejected:error.rejected,reasons:error.reasons,company:error.company,...(error.firstLink ? {firstLink:error.firstLink} : {})},{status:error.status,headers:{"cache-control":"no-store"}});
    // Design §6.5: an attempt that has ended says how; another attempt that is open says until when, and which one only
    // where it is the account's own and its HubSpot Project can be seen.
    if(error instanceof HubSpotLinkOperationEnded)
      return Response.json({error:error.message,code:error.code,operationState:error.operationState},{status:error.status,headers:{"cache-control":"no-store"}});
    if(error instanceof HubSpotLinkInProgress)
      return Response.json({error:error.message,code:error.code,expiresMs:error.expiresMs,...(error.operation ? {operation:error.operation} : {})},{status:error.status,headers:{"cache-control":"no-store"}});
    // Turning automatic Tickets on for a number that is no longer the number: the new one goes back, to be confirmed.
    if(error instanceof HubSpotCloseChanged)
      return Response.json({error:error.message,code:error.code,preview:error.preview},{status:error.status,headers:{"cache-control":"no-store"}});
    if(error instanceof HubSpotPreviewChanged)
      return Response.json({error:error.message,code:error.code,candidates:error.candidates},{status:error.status,headers:{"cache-control":"no-store"}});
    const status=(error as {status?:number})?.status,driver=String((error as {code?:string})?.code);
    // The application's one-at-a-time transaction lock was not free in time: nothing was done, and it can be tried again.
    if(driver==="MYSQL_BATCH_BUSY") return apiError(new PublicError("The server is busy. Try again in a moment.",503,"HUBSPOT_BUSY"),"Ticket action failed.");
    // Two requests on the same rows: the one MySQL stopped is told to reload, like any other change underneath a request.
    if(!(error instanceof PublicError) && (status===503 || status===409 || status===404 || driver==="ER_DUP_ENTRY" || driver==="ER_LOCK_DEADLOCK" || driver==="ER_LOCK_WAIT_TIMEOUT"))
      return apiError(new PublicError(status===503?"Ticket integration is unavailable.":status===404?"Ticket not found.":"The Ticket changed. Reload and review.",status ?? 409),"Ticket action failed.");
    return apiError(error,"Ticket action failed.");
  }
}
