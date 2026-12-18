import { hubspotAssociationTypes, hubspotProjectPipelineId, hubspotProjectPropertyNames, hubspotPropertyNames } from "../lib/hubspot-contract";
import { validTicketUpdate, type HubSpotConfig, type HubSpotTicket } from "../db/hubspot-integration";
import { HubSpotRejectedWrite, type HubSpotTransport } from "./hubspot-sync";

function mappings(raw: string | undefined): Record<string,string> {
  const data: unknown = JSON.parse(raw || "{}");
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.entries(data).some(([id,value]) => !/^\d+$/.test(id) || typeof value !== "string" || !value.trim()))
    throw Error("Invalid HubSpot ownership mapping");
  return data as Record<string,string>;
}
function optionalId(value:string|undefined,label:string) {
  if(!value) return undefined;
  if(!/^[1-9]\d{0,254}$/.test(value)) throw Error("Invalid HubSpot Deseret "+label+" ID");
  return value;
}
export function readHubSpotConfig(values: Readonly<Record<string,string|undefined>> = process.env): HubSpotConfig | null {
  if (values.HUBSPOT_ENABLED !== "1") return null;
  const portalId = values.HUBSPOT_PORTAL_ID, pipelineId = values.HUBSPOT_PIPELINE_ID;
  if (!portalId || !pipelineId || !/^\d+$/.test(portalId) || !/^\d+$/.test(pipelineId)) throw Error("Invalid HubSpot connection identity");
  const timeZone = values.HUBSPOT_TIME_ZONE || "Asia/Singapore";
  new Intl.DateTimeFormat("en", {timeZone});
  const intakeUnit = values.HUBSPOT_INTAKE_UNIT || "ticket";
  if (intakeUnit !== "ticket" && intakeUnit !== "project") throw Error("Invalid HubSpot intake unit");
  // Many-to-one Spec §5: "ledger" records HubSpot Projects without making requests; unset means the earlier behaviour.
  const projectIntakeMode = values.HUBSPOT_PROJECT_INTAKE_MODE || "request";
  if (projectIntakeMode !== "request" && projectIntakeMode !== "ledger") throw Error("Invalid HubSpot Project intake mode");
  if (projectIntakeMode === "ledger" && intakeUnit !== "project") throw Error("HubSpot Project intake mode ledger requires HUBSPOT_INTAKE_UNIT=project");
  // Many-to-one Spec §12: linking AIGC projects to HubSpot Projects has its own switch, off unless set to "1". It builds
  // on ledger mode: in request mode a HubSpot Project still becomes a request, and one Project would then play two roles.
  const rawBinding = values.HUBSPOT_SHARED_BINDING_ENABLED;
  const rawSharedTicket = values.HUBSPOT_SHARED_TICKET_ENABLED;
  if (rawSharedTicket !== undefined && rawSharedTicket !== "0" && rawSharedTicket !== "1") throw Error("Invalid HUBSPOT_SHARED_TICKET_ENABLED");
  const rawUpdate = values.HUBSPOT_TICKET_UPDATE_ENABLED;
  if (rawUpdate !== undefined && rawUpdate !== "0" && rawUpdate !== "1") throw Error("Invalid HUBSPOT_TICKET_UPDATE_ENABLED");
  if (rawBinding !== undefined && rawBinding !== "0" && rawBinding !== "1") throw Error("Invalid HUBSPOT_SHARED_BINDING_ENABLED");
  if (rawBinding === "1" && projectIntakeMode !== "ledger") throw Error("HUBSPOT_SHARED_BINDING_ENABLED requires HUBSPOT_PROJECT_INTAKE_MODE=ledger");
  const projectPipelineId = values.HUBSPOT_PROJECT_PIPELINE_ID || hubspotProjectPipelineId;
  if (!/^[\w-]{1,64}$/.test(projectPipelineId)) throw Error("Invalid HubSpot Project pipeline");
  // UAT guard: comma-separated local AIGC project IDs; when set, only their links are ever written to HubSpot.
  const rawAllowlist = values.HUBSPOT_WRITE_PROJECT_ALLOWLIST;
  const allowlist = [...new Set((rawAllowlist || "").split(",").map(id => id.trim()).filter(Boolean))];
  // Set but blank (spaces or separators only) is a mistake, never "no allowlist".
  if (allowlist.some(id => !/^[\w-]{1,64}$/.test(id)) || (!allowlist.length && rawAllowlist !== undefined && rawAllowlist !== "")) throw Error("Invalid HubSpot write allowlist");
  // Spec §9.17 intake scope: HubSpot Project IDs (UAT), or a cut-off instant with an explicit offset (go-live).
  const rawIntake = values.HUBSPOT_INTAKE_PROJECT_ALLOWLIST;
  const intakeAllowlist = [...new Set((rawIntake || "").split(",").map(id => id.trim()).filter(Boolean))];
  if (intakeAllowlist.some(id => !/^[1-9]\d{0,19}$/.test(id)) || (!intakeAllowlist.length && rawIntake !== undefined && rawIntake !== "")) throw Error("Invalid HubSpot intake allowlist");
  const rawSince = values.HUBSPOT_PROJECT_INTAKE_SINCE;
  let intakeSince: number | undefined;
  if (rawSince !== undefined && rawSince !== "") {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(rawSince) || !Number.isFinite(Date.parse(rawSince))) throw Error("Invalid HubSpot Project intake cut-off");
    const [y, mo, d] = rawSince.slice(0, 10).split("-").map(Number), hh = Number(rawSince.slice(11, 13)), mi = Number(rawSince.slice(14, 16));
    const day = new Date(Date.UTC(y, mo - 1, d));
    if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || hh > 23 || mi > 59) throw Error("Invalid HubSpot Project intake cut-off");
    intakeSince = Date.parse(rawSince);
  }
  // Many-to-one Spec §5: ledger mode records every Project it is allowed to see, so it must be told which ones (the go-live
  // cut-off or an allowlist). Without either it would take in every old Project that happens to change.
  if (projectIntakeMode === "ledger" && !intakeAllowlist.length && intakeSince === undefined)
    throw Error("HubSpot Project intake mode ledger requires HUBSPOT_PROJECT_INTAKE_SINCE or HUBSPOT_INTAKE_PROJECT_ALLOWLIST");
  // The intake scope is defined on HubSpot Projects: with Ticket intake it would silently do nothing.
  if ((intakeAllowlist.length || intakeSince !== undefined) && intakeUnit !== "project") throw Error("HubSpot intake scope requires HUBSPOT_INTAKE_UNIT=project");
  const sharedCompanies=(values.HUBSPOT_SHARED_COMPANIES ?? "").split(",").map(id=>id.trim()).filter(Boolean);
  if(sharedCompanies.some(id=>!/^[1-9]\d{0,254}$/.test(id))) throw Error("Invalid HubSpot shared company");
  const companyClients=mappings(values.HUBSPOT_COMPANY_CLIENTS);
  return {portalId,pipelineId,timeZone,companyClients,envCompanyIds:Object.keys(companyClients),...(sharedCompanies.length?{sharedCompanies}:{}),
    ownerEmails:mappings(values.HUBSPOT_OWNER_EMAILS),integrationSourceId:values.HUBSPOT_SOURCE_ID,
    createEnabled:values.HUBSPOT_CREATE_ENABLED === "1",uniqueRequestPropertyVerified:values.HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED === "1",
    reworkWriteEnabled:values.HUBSPOT_REWORK_WRITE_ENABLED==="1",
    ticketUpdateEnabled:rawUpdate === "1",
    sharedTicketEnabled:rawSharedTicket === "1",
    noteEnabled:values.HUBSPOT_NOTE_ENABLED === "1",workbenchOrigin:values.LIFEWOOD_PUBLIC_ORIGIN,intakeUnit,projectPipelineId,projectIntakeMode,sharedBindingEnabled:rawBinding === "1",
    manualCloseEnabled:values.HUBSPOT_MANUAL_CLOSE_ENABLED === "1",projectCompleteEnabled:values.HUBSPOT_PROJECT_COMPLETE_ENABLED === "1",deseretProjectEnabled:values.HUBSPOT_DESERET_PROJECT_ENABLED === "1",
    uniqueProjectPropertyVerified:values.HUBSPOT_UNIQUE_PROJECT_ID_VERIFIED === "1",
    ...(allowlist.length ? {writeProjectAllowlist:allowlist} : {}),
    ...(intakeAllowlist.length ? {intakeProjectAllowlist:intakeAllowlist} : {}),...(intakeSince !== undefined ? {projectIntakeSince:intakeSince} : {}),
    deseretCompanyId:optionalId(values.HUBSPOT_DESERET_COMPANY_ID,"company"),deseretDealId:optionalId(values.HUBSPOT_DESERET_DEAL_ID,"deal"),
    deseretClientId:values.LIFEWOOD_DESERET_INTEGRATION_CLIENT_ID || undefined};
}

type PropertyBag = Record<string,string|null>;
type Result = {id:string; archived?:boolean; properties:PropertyBag; propertiesWithHistory?:HubSpotTicket["propertiesWithHistory"]};
type Page<T> = { results:T[]; paging?:{next?:{after:string|number}} };
const decimal = (id: string) => {
  if (!/^\d+$/.test(id)) throw Error("Invalid remote Ticket ID");
  return id;
};

/** A write refused because a unique AIGC identity property already holds this value on another object (observed in production:
 * "Cannot set PropertyValueCoordinates{… propertyName=aigc_origin_key, value=…} on X. Y already has that value."). */
export function isUniqueValueConflict(status:number,error:{category?:string;message?:string}|null|undefined) {
  return (status===400 || status===409) && error?.category==="VALIDATION_ERROR" && typeof error.message==="string" &&
    /propertyName=(aigc_origin_key|aigc_project_id)\b/.test(error.message) && /already has that value/.test(error.message);
}
export function createHubSpotTransport(config:HubSpotConfig, token:string, send:typeof fetch=fetch):HubSpotTransport {
  if (!token.trim()) throw Error("Missing HubSpot server credential");
  let verified = false;
  async function request<T>(path:string, signal:AbortSignal, method="GET", body?:unknown, writing=false, emptyAllowed=false):Promise<T> {
    const response=await send("https://api.hubapi.com"+path,{method,signal,redirect:"error",headers:{
      authorization:"Bearer "+token,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
    if (!response.ok) {
      const error=await response.json().catch(()=>null) as {status?:string;category?:string;errorType?:string;correlationId?:string;message?:string}|null;
      // UAT S3-W5: HubSpot answers a duplicate unique key with 400 VALIDATION_ERROR, not 409. That is not a rejection
      // of the write: an object with this identity exists, so the outcome is resolved by looking it up by the key.
      if(writing && isUniqueValueConflict(response.status,error)) throw Object.assign(Error("HubSpot unique value conflict"),{status:409});
      const categories:Record<number,string[]>={429:["RATE_LIMITS","RATE_LIMIT"],401:["INVALID_AUTHENTICATION","EXPIRED_AUTHENTICATION"],
        403:["MISSING_SCOPES","FORBIDDEN"],400:["VALIDATION_ERROR"],422:["VALIDATION_ERROR"]};
      const category = error?.category ?? (response.status === 429 ? error?.errorType : undefined);
      if(writing && error?.status==="error" && error.correlationId && category && categories[response.status]?.includes(category)) {
        throw new HubSpotRejectedWrite(response.status,category,error.correlationId,response.headers.get("retry-after") || undefined);
      }
      throw Object.assign(Error("HubSpot HTTP request failed"),{status:response.status});
    }
    // A success without a body (204 from the label archive, as HubSpot documents it) carries nothing to parse. Only a call
    // that expects none accepts it; anywhere else a missing body is a malformed answer, reported as such.
    const text=await response.text();
    if(!text.trim()) {
      if(emptyAllowed) return undefined as T;
      throw Object.assign(Error("HubSpot answered without a body"),{emptyResponse:true});
    }
    // The associations API also returns numeric IDs. Preserve their wire tokens.
    return JSON.parse(text,(key:string,value:unknown,ctx?:{source?:string})=>
      ["id","portalId","toObjectId","after"].includes(key) && typeof value==="number" ? ctx?.source : value) as T;
  }
  async function checkIdentity(signal:AbortSignal) {
    if (verified) return;
    // This call is about the token's account, not about the object being read: its failure says so, so that a 404 here is
    // never taken for "this Project is gone" or "this Project could be read only in part".
    const account=await request<{portalId:number|string}>("/account-info/v3/details",signal)
      .catch(error=>{throw typeof error==="object" && error!==null ? Object.assign(error,{accountUnavailable:true}) : error});
    if(String(account.portalId)!==config.portalId) throw Error("HubSpot token portal mismatch");
    verified=true;
  }
  const root="/crm/v3/objects/tickets";
  const fields=[...hubspotPropertyNames,"createdate","hs_merged_object_ids","hs_lastmodifieddate","aigc_origin_key"];
  async function read(id:string,signal:AbortSignal):Promise<HubSpotTicket>{
    await checkIdentity(signal);
    const query=new URLSearchParams({properties:fields.join(","),propertiesWithHistory:[...hubspotPropertyNames,"hs_merged_object_ids"].join(",")});
    const path=root+"/"+decimal(id)+"?"+query;
    let raw:Result;
    try {raw=await request<Result>(path,signal);}
    catch (error) {if((error as {status?:number}).status!==404) throw error; raw=await request<Result>(path+"&archived=true",signal);}
    let primaryCompanyId:string|null=null;
    if(!raw.archived){
      type Association = {toObjectId:string|number;associationTypes:{category:string;label:string|null}[]};
      let after:string|number|undefined;
      const visited=new Set<string>();
      do {
        let page:Page<Association>;
        try {
          page=await request("/crm/v4/objects/tickets/"+decimal(raw.id)+"/associations/companies?limit=100"+(after===undefined?"":"&after="+encodeURIComponent(after)),signal);
        } catch(error) {
          // An association list that 404s while the Ticket itself was read is unavailable, not a missing Ticket.
          if((error as {status?:number}).status===404) throw Object.assign(Error("HubSpot association unavailable"),{status:502});
          if((error as {status?:number}).status!==403)throw error;
          primaryCompanyId=null;
          break;
        }
        for(const row of page.results) if(row.associationTypes.some(type=>type.category==="HUBSPOT_DEFINED"&&type.label==="Primary")){
          if(primaryCompanyId && primaryCompanyId!==String(row.toObjectId)) throw Error("Ambiguous primary company");
          primaryCompanyId=String(row.toObjectId);
        }
        after=page.paging?.next?.after;
        if(after!==undefined && visited.has(String(after))) throw Error("Repeated association cursor");
        if(after!==undefined) visited.add(String(after));
      } while(after!==undefined);
    }
    // D-SYNC-1 review round 2 (#5): the Projects a Ticket belongs to, so a moved Ticket is never closed for the old one.
    // Unknown (fixture or permission gap) stays undefined and fails closed wherever a Project is required.
    let projectIds:string[]|undefined;
    if(!raw.archived) {
      try {projectIds=(await associated("tickets",raw.id,"0-970",signal)).map(row=>decimal(String(row.toObjectId)))}
      catch(error) {if(![403,404].includes(Number((error as {status?:number}).status))) throw error}
    }
    return {id:raw.id,portalId:config.portalId,archived:raw.archived===true,properties:raw.properties,...(projectIds?{projectIds}:{}),
      propertiesWithHistory:raw.propertiesWithHistory ?? {},primaryCompanyId};
  }
  /** Every page of one v4 association list. Cursor loops and oversized lists stop the read. */
  async function associated(fromType:string,id:string,toType:string,signal:AbortSignal) {
    type Association = {toObjectId:string|number;associationTypes:{category:string;typeId:number;label:string|null}[]};
    const rows:Association[]=[],visited=new Set<string>();
    let after:string|number|undefined;
    do {
      let page:Page<Association>;
      try {page=await request("/crm/v4/objects/"+fromType+"/"+decimal(id)+"/associations/"+toType+"?limit=100"+(after===undefined?"":"&after="+encodeURIComponent(after)),signal)}
      // Only the object itself proves absence; a 404 on an association list is an unavailable read (status 502).
      catch(error) {if((error as {status?:number}).status===404 && toType!=="0-970") throw Object.assign(Error("HubSpot association unavailable"),{status:502,associationMissing:true}); throw error}
      rows.push(...page.results);
      after=page.paging?.next?.after;
      if(after!==undefined && visited.has(String(after))) throw Error("Repeated association cursor");
      if(after!==undefined) visited.add(String(after));
      // Marked, so the poll can leave this one object for a person instead of failing the whole run.
      if(rows.length>1000) throw Object.assign(Error("Too many HubSpot associations"),{associationOverflow:true});
    } while(after!==undefined);
    return rows;
  }
  const projectRoot="/crm/v3/objects/0-970";
  const projectFields=[...hubspotProjectPropertyNames,"hs_lastmodifieddate","hs_createdate","aigc_project_id"];
  async function readProject(id:string,signal:AbortSignal,purpose?:"close") {
    await checkIdentity(signal);
    const path=projectRoot+"/"+decimal(id)+"?"+new URLSearchParams({properties:projectFields.join(","),propertiesWithHistory:"hs_pipeline_stage,actual_completion_date"});
    let raw:Result;
    try {raw=await request<Result>(path,signal);}
    catch (error) {
      if((error as {status?:number}).status!==404) throw error;
      // 2026-12-11: only this answer means the Project is gone; a 404 from anything read with it (companies, Tickets) does not.
      try {raw=await request<Result>(path+"&archived=true",signal);}
      catch (missing) {throw (missing as {status?:number}).status===404 ? Object.assign(missing as object,{projectMissing:true}) : missing;}
    }
    let primaryCompanyId:string|null=null,ambiguousPrimary=false;
    const ticketIds:string[]=[],dealIds:string[]=[],ticketStages:Record<string,string>={};
    if(!raw.archived) {
      for(const row of await associated("0-970",raw.id,"companies",signal))
        if(row.associationTypes.some(type=>type.category==="HUBSPOT_DEFINED" && type.typeId===hubspotAssociationTypes.projectPrimaryCompany)) {
          // Two Primary companies (HubSpot left both labelled): no company is trusted. The Project is staged or reviewed on its
          // own instead of failing the whole run (plan v3 review finding 4).
          if(primaryCompanyId && primaryCompanyId!==decimal(String(row.toObjectId))) {ambiguousPrimary=true;continue;}
          primaryCompanyId=decimal(String(row.toObjectId));
        }
      for(const row of await associated("0-970",raw.id,"deals",signal))
        if(row.associationTypes.some(type=>type.category==="HUBSPOT_DEFINED" && type.typeId===hubspotAssociationTypes.projectToDeal)) dealIds.push(decimal(String(row.toObjectId)));
      for(const row of await associated("0-970",raw.id,"tickets",signal)) {
        const ticketId=decimal(String(row.toObjectId));
        if(!ticketIds.includes(ticketId)) ticketIds.push(ticketId);
      }
      // W-3 (2026-12-09): a Project also carries Support, Annual Forecast Plan or Project Progress Update Tickets. Only the
      // AIGC service pipeline can ever be bound, so only those count as the Project's Tickets (existing-Ticket gate,
      // completion, bind candidates). A Ticket whose pipeline is not returned keeps counting, so it can never let a
      // duplicate be created.
      const otherPipeline=new Set<string>();
      for(let i=0;i<ticketIds.length;i+=100) {
        const batch=await request<{results:{id:string;properties:{hs_pipeline?:string|null;hs_pipeline_stage?:string|null}}[]}>("/crm/v3/objects/tickets/batch/read",signal,"POST",
          {inputs:ticketIds.slice(i,i+100).map(id=>({id})),properties:purpose==="close"?["hs_pipeline","hs_pipeline_stage"]:["hs_pipeline"]})
          .catch(error=>{
            // Only close statistics are advisory. Never persist a partial batch in the ledger.
            if(purpose!=="close" || signal.aborted) throw error;
            return {results:[]};
          });
        for(const ticket of batch.results) {
          const id=decimal(String(ticket.id));
          if(ticket.properties.hs_pipeline!=null && String(ticket.properties.hs_pipeline)!==config.pipelineId) otherPipeline.add(id);
          else if(ticket.properties.hs_pipeline===config.pipelineId && ticket.properties.hs_pipeline_stage) ticketStages[id]=ticket.properties.hs_pipeline_stage;
        }
      }
      ticketIds.splice(0,ticketIds.length,...ticketIds.filter(id=>!otherPipeline.has(id)));
    }
    if(ambiguousPrimary) primaryCompanyId=null;
    return {id:decimal(raw.id),portalId:config.portalId,archived:raw.archived===true,properties:raw.properties,primaryCompanyId,ticketIds,dealIds,...(purpose==="close"?{ticketStages}:{}),
      propertiesWithHistory:raw.propertiesWithHistory ?? {}};
  }
  /** Plan v3 §3.4: a company's display name, read only for companies the settings do not know (staged or project-only). */
  async function readCompanyName(id:string,signal:AbortSignal) {
    await checkIdentity(signal);
    try {
      const company=await request<{properties?:{name?:string|null}}>("/crm/v3/objects/companies/"+decimal(id)+"?properties=name",signal);
      const name=company.properties?.name;
      return typeof name==="string" && name.trim() ? name.trim().slice(0,255) : null;
    } catch(error) {if(signal.aborted) throw error;return null;}
  }
  let primaryAssociationType:number|undefined;
  async function prepareCreate(signal:AbortSignal) {
    await checkIdentity(signal);
    if(!config.createEnabled || !config.uniqueRequestPropertyVerified)throw Error("Automatic Ticket creation is disabled");
    const definition=await request<{hasUniqueValue:boolean}>("/crm/v3/properties/tickets/aigc_origin_key",signal);
    if(definition.hasUniqueValue!==true)throw Error("Unique request identity unavailable");
    const labels=await request<{results:{category:string;label:string|null;typeId:number}[]}>("/crm/v4/associations/tickets/companies/labels",signal);
    const primary=labels.results.filter(l=>l.category==="HUBSPOT_DEFINED" && l.label==="Primary");
    if(primary.length!==1 || !Number.isSafeInteger(primary[0].typeId) || primary[0].typeId<=0)throw Error("Primary company relationship unavailable");
    primaryAssociationType=primary[0].typeId;
  }
  return {
    read,
    readProject,
    async projectPage({windowStart,upper,after},signal){
      await checkIdentity(signal);
      const page=await request<Page<{id:string}>>(projectRoot+"/search",signal,"POST",{
        filterGroups:[{filters:[{propertyName:"hs_pipeline",operator:"EQ",value:config.projectPipelineId},
          {propertyName:"hs_lastmodifieddate",operator:"BETWEEN",value:String(windowStart),highValue:String(upper)}]}],
        sorts:["hs_lastmodifieddate"],properties:["hs_pipeline_stage"],limit:50,...(after===null?{}:{after})});
      return {ids:page.results.map(row=>decimal(row.id)),after:page.paging?.next?String(page.paging.next.after):null};
    },
    prepareCreate,
    async page({windowStart,upper,after},signal){
      await checkIdentity(signal);
      const page=await request<Page<{id:string}>>(root+"/search",signal,"POST",{
        filterGroups:[{filters:[{propertyName:"hs_pipeline",operator:"EQ",value:config.pipelineId},
          {propertyName:"hs_lastmodifieddate",operator:"BETWEEN",value:String(windowStart),highValue:String(upper)}]}],
        sorts:["hs_lastmodifieddate"],properties:["hs_pipeline_stage"],limit:50,...(after===null?{}:{after})});
      return {ids:page.results.map(row=>decimal(row.id)),after:page.paging?.next?String(page.paging.next.after):null};
    },
    async update(id,properties,signal) {
      if(config.ticketUpdateEnabled!==true || !validTicketUpdate(properties)) throw Error("Ticket update not allowed");
      if("rework_count" in properties && config.reworkWriteEnabled!==true) throw Error("Ticket rework not allowed");
      await checkIdentity(signal);
      await request(root+"/"+decimal(id),signal,"PATCH",{properties},true);
    },
    async complete(id,properties,signal) {
      await checkIdentity(signal);
      await request(root+"/"+decimal(id),signal,"PATCH",{properties},true);
    },
    async findByRequestId(requestId,signal) {
      await checkIdentity(signal);
      const page=await request<Page<{id:string}>>(root+"/search",signal,"POST",{filterGroups:[{filters:[
        {propertyName:"aigc_origin_key",operator:"EQ",value:requestId}]}],limit:2});
      return Promise.all(page.results.map(row=>read(row.id,signal)));
    },
    async create(properties,signal,primaryCompanyId,projectId) {
      await checkIdentity(signal);
      if(!primaryAssociationType || !config.createEnabled || !config.uniqueRequestPropertyVerified)throw Error("Ticket creation was not verified");
      // D-SYNC-1 §9.5: a Ticket created for a language task also belongs to its HubSpot Project (type 1241).
      const project=projectId?[{to:{id:decimal(projectId)},types:[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:hubspotAssociationTypes.ticketToProject}]}]:[];
      return request<{id:string}>(root,signal,"POST",{properties,associations:[{to:{id:decimal(primaryCompanyId)},
        types:[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:primaryAssociationType}]},...project]},true);
    },
    async findProjectByAigcId(aigcProjectId,signal) {
      await checkIdentity(signal);
      const page=await request<Page<{id:string}>>(projectRoot+"/search",signal,"POST",{filterGroups:[{filters:[
        {propertyName:"aigc_project_id",operator:"EQ",value:aigcProjectId}]}],limit:2});
      return Promise.all(page.results.map(row=>readProject(decimal(row.id),signal)));
    },
    async prepareProjectCreate(signal) {
      // Review round 2: verified before the dispatch marker, so a local refusal never looks like an unknown write.
      await checkIdentity(signal);
      if(!config.deseretProjectEnabled || !config.uniqueProjectPropertyVerified)throw Error("Project creation was not verified");
      const definition=await request<{hasUniqueValue:boolean}>("/crm/v3/properties/0-970/aigc_project_id",signal);
      if(definition.hasUniqueValue!==true)throw Error("Unique Project identity unavailable");
    },
    async createProject(properties,signal,companyId,dealId) {
      await checkIdentity(signal);
      if(!config.deseretProjectEnabled || !config.uniqueProjectPropertyVerified)throw Error("Project creation was not verified");
      return request<{id:string}>(projectRoot,signal,"POST",{properties,associations:[
        {to:{id:decimal(companyId)},types:[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:hubspotAssociationTypes.projectPrimaryCompany}]},
        {to:{id:decimal(dealId)},types:[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:hubspotAssociationTypes.projectToDeal}]}]},true);
    },
    async patchProject(id,properties,signal) {
      await checkIdentity(signal);
      await request(projectRoot+"/"+decimal(id),signal,"PATCH",{properties},true);
    },
    readCompanyName,
    async setProjectPrimaryCompany(projectId,companyId,signal) {
      await checkIdentity(signal);
      const primary=[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:hubspotAssociationTypes.projectPrimaryCompany}];
      await request("/crm/v4/objects/0-970/"+decimal(projectId)+"/associations/companies/"+decimal(companyId),signal,"PUT",primary,true);
      // Review finding 4: HubSpot is not documented to drop the other Primary label on Projects, so any other labelled company
      // loses the label (its plain association stays), and the result is read back.
      const labelled=async()=>(await associated("0-970",decimal(projectId),"companies",signal))
        .filter(row=>row.associationTypes.some(type=>type.category==="HUBSPOT_DEFINED" && type.typeId===hubspotAssociationTypes.projectPrimaryCompany))
        .map(row=>decimal(String(row.toObjectId)));
      const others=(await labelled()).filter(id=>id!==decimal(companyId));
      if(others.length) await request("/crm/v4/associations/0-970/companies/batch/labels/archive",signal,"POST",
        {inputs:others.map(id=>({types:primary,from:{id:decimal(projectId)},to:{id}}))},true,true);
      const after=await labelled();
      if(after.length!==1 || after[0]!==decimal(companyId)) throw Object.assign(Error("HubSpot Primary company not restored"),{status:502});
    },
    async note(ticketId,receiptId,deepLink,signal) {
      await checkIdentity(signal);
      const url=new URL(deepLink);
      if(!config.noteEnabled || !/^[a-zA-Z0-9_-]{1,100}$/.test(receiptId) || url.protocol!=="https:" ||
          url.origin!==config.workbenchOrigin || url.username || url.password || /[<>"'\s]/.test(deepLink))
        throw Error("Invalid controlled timeline reference");
      if(url.pathname!=="/" || url.hash || url.searchParams.size!==2 || url.searchParams.get("receipt")!==receiptId ||
        !/^[\w-]{1,160}$/.test(url.searchParams.get("project") || ""))throw Error("Invalid controlled timeline scope");
      return request<{id:string}>("/crm/v3/objects/notes",signal,"POST",{
        properties:{hs_timestamp:new Date().toISOString(),hs_note_body:receiptId+" "+url.href},
        associations:[{to:{id:decimal(ticketId)},types:[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:228}]}]},true);
    },
    async findNoteReceipt(ticketId,receiptId,signal) {
      await checkIdentity(signal);
      if(!config.noteEnabled || !config.integrationSourceId || !config.workbenchOrigin)return [];
      const found:string[]=[];
      let after:string|undefined;
      const cursors=new Set<string>();
      do {
        const page:Page<{toObjectId:string|number}>=await request("/crm/v4/objects/tickets/"+decimal(ticketId)+"/associations/notes?limit=50"+(after?"&after="+encodeURIComponent(after):""),signal);
        for(const item of page.results){
          const id=decimal(String(item.toObjectId));
          const record=await request<Result>("/crm/v3/objects/notes/"+id+"?properties=hs_note_body&propertiesWithHistory=hs_note_body",signal);
          const body=record.properties.hs_note_body;
          if(record.archived || !body?.startsWith(receiptId+" "))continue;
          const history=record.propertiesWithHistory?.hs_note_body;
          if(history?.length!==1 || history[0].value!==body || history[0].sourceType!=="INTEGRATION" || history[0].sourceId!==config.integrationSourceId)continue;
          const url=URL.parse(body.slice(receiptId.length+1));
          if(url?.origin===config.workbenchOrigin && url.pathname==="/" && !url.hash && url.searchParams.size===2 &&
             url.searchParams.get("receipt")===receiptId && /^[\w-]{1,160}$/.test(url.searchParams.get("project")||""))found.push(id);
        }
        after=page.paging?.next?String(page.paging.next.after):undefined;
        if(after && cursors.has(after))throw Error("Repeated Note association cursor");
        if(after)cursors.add(after);
      } while(after && found.length<2);
      return found;
    },
  };
}
