import { hubspotPropertyNames } from "../lib/hubspot-contract";
import type { HubSpotConfig, HubSpotTicket } from "../db/hubspot-integration";
import { HubSpotRejectedWrite, type HubSpotTransport } from "./hubspot-sync";

function mappings(raw: string | undefined): Record<string,string> {
  const data: unknown = JSON.parse(raw || "{}");
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.entries(data).some(([id,value]) => !/^\d+$/.test(id) || typeof value !== "string" || !value.trim()))
    throw Error("Invalid HubSpot ownership mapping");
  return data as Record<string,string>;
}
export function readHubSpotConfig(values: Readonly<Record<string,string|undefined>> = process.env): HubSpotConfig | null {
  if (values.HUBSPOT_ENABLED !== "1") return null;
  const portalId = values.HUBSPOT_PORTAL_ID, pipelineId = values.HUBSPOT_PIPELINE_ID;
  if (!portalId || !pipelineId || !/^\d+$/.test(portalId) || !/^\d+$/.test(pipelineId)) throw Error("Invalid HubSpot connection identity");
  const timeZone = values.HUBSPOT_TIME_ZONE || "Asia/Singapore";
  new Intl.DateTimeFormat("en", {timeZone});
  return {portalId,pipelineId,timeZone,companyClients:mappings(values.HUBSPOT_COMPANY_CLIENTS),
    ownerEmails:mappings(values.HUBSPOT_OWNER_EMAILS),integrationSourceId:values.HUBSPOT_SOURCE_ID,
    createEnabled:values.HUBSPOT_CREATE_ENABLED === "1",uniqueRequestPropertyVerified:values.HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED === "1",
    noteEnabled:values.HUBSPOT_NOTE_ENABLED === "1",workbenchOrigin:values.LIFEWOOD_PUBLIC_ORIGIN};
}

type PropertyBag = Record<string,string|null>;
type Result = {id:string; archived?:boolean; properties:PropertyBag; propertiesWithHistory?:HubSpotTicket["propertiesWithHistory"]};
type Page<T> = { results:T[]; paging?:{next?:{after:string|number}} };
const decimal = (id: string) => {
  if (!/^\d+$/.test(id)) throw Error("Invalid remote Ticket ID");
  return id;
};

export function createHubSpotTransport(config:HubSpotConfig, token:string, send:typeof fetch=fetch):HubSpotTransport {
  if (!token.trim()) throw Error("Missing HubSpot server credential");
  let verified = false;
  async function request<T>(path:string, signal:AbortSignal, method="GET", body?:unknown, writing=false):Promise<T> {
    const response=await send("https://api.hubapi.com"+path,{method,signal,redirect:"error",headers:{
      authorization:"Bearer "+token,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
    if (!response.ok) {
      const error=await response.json().catch(()=>null) as {status?:string;category?:string;errorType?:string;correlationId?:string}|null;
      const categories:Record<number,string[]>={429:["RATE_LIMITS","RATE_LIMIT"],401:["INVALID_AUTHENTICATION","EXPIRED_AUTHENTICATION"],
        403:["MISSING_SCOPES","FORBIDDEN"],400:["VALIDATION_ERROR"],422:["VALIDATION_ERROR"]};
      const category = error?.category ?? (response.status === 429 ? error?.errorType : undefined);
      if(writing && error?.status==="error" && error.correlationId && category && categories[response.status]?.includes(category)) {
        throw new HubSpotRejectedWrite(response.status,category,error.correlationId,response.headers.get("retry-after") || undefined);
      }
      throw Object.assign(Error("HubSpot HTTP request failed"),{status:response.status});
    }
    // The associations API also returns numeric IDs. Preserve their wire tokens.
    return JSON.parse(await response.text(),(key:string,value:unknown,ctx?:{source?:string})=>
      ["id","portalId","toObjectId","after"].includes(key) && typeof value==="number" ? ctx?.source : value) as T;
  }
  async function checkIdentity(signal:AbortSignal) {
    if (verified) return;
    const account=await request<{portalId:number|string}>("/account-info/v3/details",signal);
    if(String(account.portalId)!==config.portalId) throw Error("HubSpot token portal mismatch");
    verified=true;
  }
  const root="/crm/v3/objects/tickets";
  const fields=[...hubspotPropertyNames,"createdate","hs_merged_object_ids","hs_lastmodifieddate",...(config.uniqueRequestPropertyVerified?["aigc_request_id"]:[])];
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
    return {id:raw.id,portalId:config.portalId,archived:raw.archived===true,properties:raw.properties,
      propertiesWithHistory:raw.propertiesWithHistory ?? {},primaryCompanyId};
  }
  let primaryAssociationType:number|undefined;
  async function prepareCreate(signal:AbortSignal) {
    await checkIdentity(signal);
    if(!config.createEnabled || !config.uniqueRequestPropertyVerified)throw Error("Automatic Ticket creation is disabled");
    const definition=await request<{hasUniqueValue:boolean}>("/crm/v3/properties/tickets/aigc_request_id",signal);
    if(definition.hasUniqueValue!==true)throw Error("Unique request identity unavailable");
    const labels=await request<{results:{category:string;label:string|null;typeId:number}[]}>("/crm/v4/associations/tickets/companies/labels",signal);
    const primary=labels.results.filter(l=>l.category==="HUBSPOT_DEFINED" && l.label==="Primary");
    if(primary.length!==1 || !Number.isSafeInteger(primary[0].typeId) || primary[0].typeId<=0)throw Error("Primary company relationship unavailable");
    primaryAssociationType=primary[0].typeId;
  }
  return {
    read,
    prepareCreate,
    async page({windowStart,upper,after},signal){
      await checkIdentity(signal);
      const page=await request<Page<{id:string}>>(root+"/search",signal,"POST",{
        filterGroups:[{filters:[{propertyName:"hs_pipeline",operator:"EQ",value:config.pipelineId},
          {propertyName:"hs_lastmodifieddate",operator:"BETWEEN",value:String(windowStart),highValue:String(upper)}]}],
        sorts:["hs_lastmodifieddate"],properties:["hs_pipeline_stage"],limit:50,...(after===null?{}:{after})});
      return {ids:page.results.map(row=>decimal(row.id)),after:page.paging?.next?String(page.paging.next.after):null};
    },
    async complete(id,properties,signal) {
      await checkIdentity(signal);
      await request(root+"/"+decimal(id),signal,"PATCH",{properties},true);
    },
    async findByRequestId(requestId,signal) {
      await checkIdentity(signal);
      const page=await request<Page<{id:string}>>(root+"/search",signal,"POST",{filterGroups:[{filters:[
        {propertyName:"aigc_request_id",operator:"EQ",value:requestId}]}],limit:2});
      return Promise.all(page.results.map(row=>read(row.id,signal)));
    },
    async create(properties,signal,primaryCompanyId) {
      await checkIdentity(signal);
      if(!primaryAssociationType || !config.createEnabled || !config.uniqueRequestPropertyVerified)throw Error("Ticket creation was not verified");
      return request<{id:string}>(root,signal,"POST",{properties,associations:[{to:{id:decimal(primaryCompanyId)},
        types:[{associationCategory:"HUBSPOT_DEFINED",associationTypeId:primaryAssociationType}]}]},true);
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
