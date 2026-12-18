// Test-only CRM object model for the fake HubSpot server: Projects (0-970), created Tickets, companies, Notes and the
// associations between them. Nothing is forwarded upstream. The seeded-Ticket routes of hubspot-fake-server.mjs keep
// their earlier answers: a route is answered here only for objects this model was told about, or for routes the
// earlier fixture never answered.
import {randomUUID} from 'node:crypto';

/** Single-object reads: asking for history does not select the current property, or vice versa. */
export function selectedObject(object,url,created) {
 const names=(param,defaults=[])=>url.searchParams.has(param)?url.searchParams.getAll(param).flatMap(s=>s.split(',')):defaults;
 const select=(source,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(source,k)).map(k=>[k,source[k]]));
 const properties={hs_object_id:object.id,...object.properties};
 return {id:object.id,archived:object.archived,
  properties:select(properties,names('properties',['hs_object_id',created,'hs_lastmodifieddate'])),
  propertiesWithHistory:select(object.propertiesWithHistory,names('propertiesWithHistory'))};
}

// HubSpot-defined association type IDs, stated here independently of the application's own constants.
export const associationTypes={ticketPrimaryCompany:26,ticketToCompany:339,ticketToProject:1241,projectToTicket:1240,
 projectToDeal:1238,projectToCompany:1236,projectPrimaryCompany:1299,noteToTicket:228};
export const projectPipeline='139663aa-09ee-418e-b67d-c8cfcd3e5ce3';
export const projectStages={Planning:'acc364b5-d367-49f4-a957-cc4fbf7e8e4b',Execution:'c51bb66c-8141-44ef-82ec-703ae9c3a19f',
 Review:'6480a063-31a5-4beb-bce8-12e2edb48f83',Completed:'d742ec1d-2e4d-4e7f-81e7-d33314c0074e',
 'On Hold':'f70c1fd3-a302-4ee2-be4f-33dc703631e7',Cancelled:'7cb8b001-0085-44a7-9ff1-9540614e98f0'};

const ticketRoot='/crm/v3/objects/tickets',projectRoot='/crm/v3/objects/0-970';
const one=root=>new RegExp('^'+root.replaceAll('/','\\/')+'\\/(\\d+)$');
/** Named request kinds a fault can be attached to. */
const kinds={
 'ticket.create':(m,p)=>m==='POST'&&p===ticketRoot,
 'ticket.patch':(m,p)=>m==='PATCH'&&one(ticketRoot).test(p),
 'ticket.read':(m,p)=>m==='GET'&&one(ticketRoot).test(p),
 'project.create':(m,p)=>m==='POST'&&p===projectRoot,
 'project.patch':(m,p)=>m==='PATCH'&&one(projectRoot).test(p),
 'project.read':(m,p)=>m==='GET'&&one(projectRoot).test(p),
 'project.search':(m,p)=>m==='POST'&&p===projectRoot+'/search',
 'project.associations':(m,p)=>m==='GET'&&/^\/crm\/v4\/objects\/0-970\/\d+\/associations\//.test(p),
 'project.company':(m,p)=>m==='PUT'&&/^\/crm\/v4\/objects\/0-970\/\d+\/associations\/companies\/\d+$/.test(p),
 'note.create':(m,p)=>m==='POST'&&p==='/crm/v3/objects/notes',
};
/** Requests that write. A fault that applies the write first can only be queued for one of these. */
const writeKinds=new Set(['ticket.create','ticket.patch','project.create','project.patch','project.company','note.create']);
/** POST routes that only read: never counted as a write, whatever they answer. */
const readRoutes=new Set([ticketRoot+'/search',ticketRoot+'/batch/read',projectRoot+'/search']);
/** Faults that apply the write and then lose the answer, withhold later reads of the object, or both. */
const appliedFaults=['response-lost','readback-unavailable','response-lost-unreadable'];
/** Refusals answered before anything is applied. */
const refusals={
 'rate-limit':[429,'RATE_LIMITS',{'retry-after':'1'}],'forbidden':[403,'MISSING_SCOPES'],'not-found':[404,'OBJECT_NOT_FOUND'],
 'validation':[400,'VALIDATION_ERROR'],'unavailable':[503,'TEMPORARILY_UNAVAILABLE'],
};

/** A request that changes HubSpot. Searches and batch reads are POSTs that only read. */
export const isWrite=(method,path)=>!['GET','HEAD'].includes(method)&&!readRoutes.has(path);

export function createFakeCrm({tickets,writes,identity}) {
 const projects=new Map(),companies=new Map(),notes=new Map();
 const ticketCompanies=new Map(),ticketProjects=new Map(),ticketNotes=new Map();
 const projectCompanies=new Map(),projectDeals=new Map(),projectTickets=new Map();
 const unreadable=new Set(),faults=[];
 const options={uniqueTicketKey:true,uniqueProjectKey:true,keepOtherPrimary:true};
 let nextId=920000001,lastStamp=0;
 const taken=id=>tickets.has(id)||projects.has(id)||notes.has(id);
 // An ID given to a seeded object is never handed out again, and seeding an ID twice is a mistake in the test.
 const newId=()=>{let id;do id=String(nextId++);while(taken(id));return id;};
 const fresh=(map,id,kind)=>{if(map.has(id))throw Error('Fixture '+kind+' '+id+' already exists');return id;};
 // Association IDs go out as the exact numerals HubSpot sends, also beyond 2^53.
 const wireId=id=>{if(!/^\d+$/.test(String(id)))throw Error('Fixture ID must be decimal');return JSON.rawJSON(String(id));};
 // One clock for every write the fixture makes, strictly increasing: no two history entries share an instant and no
 // later write is stamped before an earlier one, as the application's proofs require.
 const stamp=()=>{lastStamp=Math.max(Date.now(),lastStamp+1);return new Date(lastStamp).toISOString();};
 const source=external=>external?{sourceType:'CRM_UI',sourceId:'isolated-user'}:{sourceType:'INTEGRATION',sourceId:identity.source};
 /** Tickets keep the earlier fixture's oldest-first history; every other object lists the newest entry first, as HubSpot does. */
 function setProperties(object,properties,{external=false,at,oldestFirst=false,by=source(external)}={}) {
  // A stamp a test gives (a backdated seed, or one ahead of now) moves the clock with it: the next write is still later.
  if(at===undefined)at=stamp();else lastStamp=Math.max(lastStamp,Date.parse(at));
  for(const [key,value] of Object.entries(properties)) {
   object.properties[key]=value;
   const history=object.propertiesWithHistory[key]??=[],record={value,timestamp:at,...by};
   if(oldestFirst)history.push(record);else history.unshift(record);
  }
  object.properties.hs_lastmodifieddate=at;
  return object;
 }
 const blank=id=>({id,archived:false,properties:{},propertiesWithHistory:{}});
 const labels=(map,from,to)=>{let row=map.get(from);if(!row)map.set(from,row=new Map());let set=row.get(to);if(!set)row.set(to,set=new Set());return set;};
 function linkTicketToProject(ticketId,projectId) {
  let set=ticketProjects.get(ticketId);if(!set)ticketProjects.set(ticketId,set=new Set());set.add(projectId);
  const list=projectTickets.get(projectId)??[];if(!list.includes(ticketId))list.push(ticketId);projectTickets.set(projectId,list);
 }
 /** @param {{id?:string,name?:string,stage?:string,pipeline?:string,companyId?:string|null,otherCompanyIds?:string[],dealIds?:string[],
  *  ticketIds?:string[],properties?:Record<string,string|null>,at?:string}} [input] */
 function seedProject({id=newId(),name='Aurora package',stage='Execution',pipeline=projectPipeline,companyId=identity.company,
   otherCompanyIds=[],dealIds=[],ticketIds=[],properties={},at}={}) {
  const project=blank(fresh(projects,String(id),'Project'));
  setProperties(project,{hs_name:name,hs_pipeline:pipeline,hs_pipeline_stage:projectStages[stage]??stage,hubspot_owner_id:identity.owner,
   business_line:'AIGC',aigc_service_type:'video_generation',language:'English',
   hs_target_due_date:new Date(Date.now()+30*86400000).toISOString().slice(0,10),...properties},{external:true,at});
  project.properties.hs_createdate=project.properties.hs_lastmodifieddate;
  projects.set(project.id,project);
  projectCompanies.set(project.id,new Map());projectDeals.set(project.id,new Set(dealIds.map(String)));projectTickets.set(project.id,[]);
  if(companyId!=null){labels(projectCompanies,project.id,String(companyId)).add(associationTypes.projectToCompany).add(associationTypes.projectPrimaryCompany);}
  for(const other of otherCompanyIds)labels(projectCompanies,project.id,String(other)).add(associationTypes.projectToCompany);
  for(const ticketId of ticketIds)linkTicketToProject(String(ticketId),project.id);
  return project;
 }
 /** A Ticket somebody made in HubSpot: no AIGC identity unless one is given.
  * @param {{id?:string,projectId?:string|null,companyId?:string|null,pipeline?:string,stage?:string,properties?:Record<string,string|null>,at?:string}} [input] */
 function seedTicket({id=newId(),projectId,companyId=identity.company,pipeline=identity.pipeline,stage='4243065534',properties={},at}={}) {
  const ticket=blank(fresh(tickets,String(id),'Ticket'));
  setProperties(ticket,{subject:'Ticket '+id,hs_pipeline:pipeline,hs_pipeline_stage:stage,hubspot_owner_id:identity.owner,
   service_type:'video_generation',hs_merged_object_ids:'',...properties},{external:true,at,oldestFirst:true});
  ticket.properties.createdate=ticket.properties.hs_lastmodifieddate;
  tickets.set(ticket.id,ticket);
  ticketCompanies.set(ticket.id,new Map());ticketProjects.set(ticket.id,new Set());
  if(companyId!=null)labels(ticketCompanies,ticket.id,String(companyId)).add(associationTypes.ticketToCompany).add(associationTypes.ticketPrimaryCompany);
  if(projectId!=null)linkTicketToProject(ticket.id,String(projectId));
  return ticket;
 }
 const store=kind=>kind==='tickets'?tickets:kind==='projects'?projects:kind==='notes'?notes:null;
 const known=(kind,id)=>store(kind)?.get(String(id))??(()=>{throw Error('Unknown fixture '+kind+' '+id);})();

 /** HubSpot's search as the transport uses it: one filter group, EQ and BETWEEN, oldest change first, offset paging. Archived objects are never found. */
 function search(collection,body) {
  const filters=body.filterGroups?.[0]?.filters??[];
  const found=[...collection.values()].filter(object=>!object.archived&&filters.every(f=>{
   const value=object.properties[f.propertyName];
   if(f.operator==='EQ')return value===f.value;
   if(f.operator==='BETWEEN'){const at=Date.parse(value);return at>=Number(f.value)&&at<=Number(f.highValue);}
   throw Error('Unsupported fixture search operator');
  })).sort((a,b)=>Date.parse(a.properties.hs_lastmodifieddate)-Date.parse(b.properties.hs_lastmodifieddate)||(a.id<b.id?-1:1));
  const limit=Math.max(1,Math.min(200,Number(body.limit)||10)),start=Number(body.after)||0;
  return {total:found.length,results:found.slice(start,start+limit).map(object=>({id:object.id,properties:{hs_pipeline_stage:object.properties.hs_pipeline_stage}})),
   ...(start+limit<found.length?{paging:{next:{after:String(start+limit)}}}:{})};
 }

 async function handle({method,path,url,json,req,res,onRecord}) {
  // Every request that writes is recorded exactly once, whether it was applied, refused or its answer lost.
  const writing=isWrite(method,path);
  let recorded=false;
  const send=(status,value,headers={})=>{res.writeHead(status,{'content-type':'application/json',...headers});res.end(value===undefined?undefined:JSON.stringify(value));return true;};
  const problem=(status,category,message,headers,entry={})=>{
   if(writing&&!recorded){writes.push({method,path,outcome:'refused',...entry});recorded=true;onRecord?.();}
   return send(status,{status:'error',category,message,correlationId:randomUUID(),...(status===429?{errorType:'RATE_LIMIT'}:{})},headers);
  };
  const index=faults.findIndex(f=>f.match(method,path));
  let after=null,hold;
  if(index>=0) {
   const fault=faults[index];if(--fault.times<=0)faults.splice(index,1);
   if(refusals[fault.mode]) {
    const [status,category,headers]=refusals[fault.mode];return problem(status,category,'Fixture fault: '+fault.mode,headers);
   }
   after=fault.mode;
   hold=fault.hold;
   if(hold&&after==='before')await hold();
  }
  /** Finish a write that was applied: the answer is lost, or later reads of the object are withheld, when a fault asks. */
  const applied=async(status,value,key)=>{
   if(hold&&after==='after')await hold();
   if(after==='readback-unavailable'||after==='response-lost-unreadable')unreadable.add(key);
   if(after==='response-lost'||after==='response-lost-unreadable'){req.socket.destroy();return true;}
   return send(status,value);
  };
  const record=(entry)=>{writes.push({method,path,outcome:after?.startsWith('response-lost')?'applied-response-lost':'applied',...entry});recorded=true;onRecord?.();};
  const page=(rows)=>{
   const limit=Math.max(1,Math.min(500,Number(url.searchParams.get('limit'))||100)),start=Number(url.searchParams.get('after'))||0;
   return send(200,{results:rows.slice(start,start+limit),...(start+limit<rows.length?{paging:{next:{after:String(start+limit)}}}:{})});
  };
  const rows=(map,typeNames)=>[...(map??new Map())].map(([to,types])=>({toObjectId:wireId(to),
   associationTypes:[...types].map(typeId=>({category:'HUBSPOT_DEFINED',typeId,label:typeNames.includes(typeId)?'Primary':null}))}));
  const plain=(ids,typeId)=>[...ids].map(to=>({toObjectId:wireId(to),associationTypes:[{category:'HUBSPOT_DEFINED',typeId,label:null}]}));
  let match;

  // ---- Tickets -------------------------------------------------------------------------------------------------
  if((match=one(ticketRoot).exec(path))) {
   const id=match[1];
   if(method==='GET'&&unreadable.has('tickets:'+id))return problem(503,'TEMPORARILY_UNAVAILABLE','Fixture read withheld');
   // A plain PATCH stays with the earlier fixture; this model applies it only to carry a queued fault.
   if(method==='PATCH'&&after) {
    const ticket=tickets.get(id);if(!ticket)return problem(404,'OBJECT_NOT_FOUND','No such Ticket');
    const properties=json().properties??{};setProperties(ticket,properties,{oldestFirst:true});
    record({ticketId:id,properties});return applied(200,ticket,'tickets:'+id);
   }
   return false;
  }
  if(method==='POST'&&path===ticketRoot) {
   const body=json(),properties={...(body.properties??{})},id=newId(),key=properties.aigc_origin_key;
   if(options.uniqueTicketKey&&key!=null&&key!=='') {
    const holder=[...tickets.values()].find(t=>!t.archived&&t.properties.aigc_origin_key===key);
    if(holder)return problem(400,'VALIDATION_ERROR',`Cannot set PropertyValueCoordinates{portalId=${identity.portal}, objectTypeId=0-5, propertyName=aigc_origin_key, value=${key}} on ${id}. ${holder.id} already has that value.`,undefined,{kind:'ticket.create',properties});
   }
   const company=new Map(),project=new Set();
   for(const association of body.associations??[]) for(const type of association.types??[]) {
    const to=String(association.to?.id??'');
    if(type.associationCategory!=='HUBSPOT_DEFINED'||!/^\d+$/.test(to))return problem(400,'VALIDATION_ERROR','Invalid association');
    if([associationTypes.ticketPrimaryCompany,associationTypes.ticketToCompany].includes(type.associationTypeId)) {
     let set=company.get(to);if(!set)company.set(to,set=new Set([associationTypes.ticketToCompany]));set.add(type.associationTypeId);
    } else if(type.associationTypeId===associationTypes.ticketToProject) {
     if(!projects.has(to)||projects.get(to).archived)return problem(400,'VALIDATION_ERROR','Association target does not exist');
     project.add(to);
    } else return problem(400,'VALIDATION_ERROR','Unknown association type');
   }
   const ticket=blank(id);
   setProperties(ticket,{hs_merged_object_ids:'',...properties},{oldestFirst:true});
   ticket.properties.createdate=ticket.properties.hs_lastmodifieddate;
   tickets.set(id,ticket);ticketCompanies.set(id,company);ticketProjects.set(id,new Set());
   for(const projectId of project)linkTicketToProject(id,projectId);
   record({kind:'ticket.create',ticketId:id,properties,companyIds:[...company.keys()],projectIds:[...project]});
   return applied(201,{id,properties:ticket.properties,archived:false},'tickets:'+id);
  }
  if(method==='POST'&&path===ticketRoot+'/batch/read') {
   const body=json(),wanted=body.properties??[];
   return send(200,{status:'COMPLETE',results:(body.inputs??[]).map(input=>tickets.get(String(input.id))).filter(Boolean)
    .map(t=>({id:t.id,properties:Object.fromEntries(wanted.map(name=>[name,t.properties[name]??null]))}))});
  }
  if(method==='GET'&&(match=/^\/crm\/v4\/objects\/tickets\/(\d+)\/associations\/(companies|0-970|notes)$/.exec(path))) {
   const [,id,to]=match;
   if(to==='companies')return ticketCompanies.has(id)?page(rows(ticketCompanies.get(id),[associationTypes.ticketPrimaryCompany])):false;
   if(to==='0-970')return ticketProjects.has(id)?page(plain(ticketProjects.get(id),associationTypes.ticketToProject)):false;
   return tickets.has(id)?page(plain(ticketNotes.get(id)??[],associationTypes.noteToTicket)):false;
  }

  // ---- Projects ------------------------------------------------------------------------------------------------
  if((match=one(projectRoot).exec(path))) {
   const id=match[1],project=projects.get(id);
   if(method==='GET') {
    if(unreadable.has('projects:'+id))return problem(503,'TEMPORARILY_UNAVAILABLE','Fixture read withheld');
    // HubSpot answers the archived form only with `archived=true`, and the live form only without it.
    if(!project||project.archived!==(url.searchParams.get('archived')==='true'))return problem(404,'OBJECT_NOT_FOUND','No such Project');
    return send(200,selectedObject(project,url,'hs_createdate'));
   }
   if(method==='PATCH') {
    if(!project||project.archived)return problem(404,'OBJECT_NOT_FOUND','No such Project',undefined,{kind:'project.patch',projectId:id});
    const properties=json().properties??{};setProperties(project,properties);
    record({kind:'project.patch',projectId:id,properties});return applied(200,project,'projects:'+id);
   }
   return false;
  }
  if(method==='POST'&&path===projectRoot+'/search') {
   return send(200,search(projects,json()));
  }
  if(method==='POST'&&path===projectRoot) {
   const body=json(),properties={...(body.properties??{})},id=newId(),key=properties.aigc_project_id;
   if(options.uniqueProjectKey&&key!=null&&key!=='') {
    const holder=[...projects.values()].find(p=>!p.archived&&p.properties.aigc_project_id===key);
    if(holder)return problem(400,'VALIDATION_ERROR',`Cannot set PropertyValueCoordinates{portalId=${identity.portal}, objectTypeId=0-970, propertyName=aigc_project_id, value=${key}} on ${id}. ${holder.id} already has that value.`,undefined,{kind:'project.create',properties});
   }
   const company=new Map(),deals=new Set();
   for(const association of body.associations??[]) for(const type of association.types??[]) {
    const to=String(association.to?.id??'');
    if(type.associationCategory!=='HUBSPOT_DEFINED'||!/^\d+$/.test(to))return problem(400,'VALIDATION_ERROR','Invalid association');
    if([associationTypes.projectPrimaryCompany,associationTypes.projectToCompany].includes(type.associationTypeId)) {
     let set=company.get(to);if(!set)company.set(to,set=new Set([associationTypes.projectToCompany]));set.add(type.associationTypeId);
    } else if(type.associationTypeId===associationTypes.projectToDeal)deals.add(to);
    else return problem(400,'VALIDATION_ERROR','Unknown association type');
   }
   const project=blank(id);setProperties(project,properties);
   project.properties.hs_createdate=project.properties.hs_lastmodifieddate;
   projects.set(id,project);projectCompanies.set(id,company);projectDeals.set(id,deals);projectTickets.set(id,[]);
   record({kind:'project.create',projectId:id,properties,companyIds:[...company.keys()],dealIds:[...deals]});
   return applied(201,{id,properties:project.properties,archived:false},'projects:'+id);
  }
  if(method==='GET'&&(match=/^\/crm\/v4\/objects\/0-970\/(\d+)\/associations\/(companies|deals|tickets)$/.exec(path))) {
   const [,id,to]=match,project=projects.get(id);
   if(!project||project.archived)return problem(404,'OBJECT_NOT_FOUND','No such Project');
   if(to==='companies')return page(rows(projectCompanies.get(id),[associationTypes.projectPrimaryCompany]));
   if(to==='deals')return page(plain(projectDeals.get(id)??[],associationTypes.projectToDeal));
   return page(plain(projectTickets.get(id)??[],associationTypes.projectToTicket));
  }
  if(method==='PUT'&&(match=/^\/crm\/v4\/objects\/0-970\/(\d+)\/associations\/companies\/(\d+)$/.exec(path))) {
   const [,id,companyId]=match,types=json();
   if(!projects.has(id)||projects.get(id).archived)return problem(404,'OBJECT_NOT_FOUND','No such Project',undefined,{kind:'project.company',projectId:id});
   const set=labels(projectCompanies,id,companyId).add(associationTypes.projectToCompany);
   for(const type of Array.isArray(types)?types:[])set.add(type.associationTypeId);
   // HubSpot is not documented to drop the other company's Primary label; the fixture keeps it unless told otherwise.
   if(!options.keepOtherPrimary&&set.has(associationTypes.projectPrimaryCompany))
    for(const [other,otherSet] of projectCompanies.get(id))if(other!==companyId)otherSet.delete(associationTypes.projectPrimaryCompany);
   record({kind:'project.company',projectId:id,companyId});
   return applied(200,{fromObjectTypeId:'0-970',fromObjectId:wireId(id),toObjectTypeId:'0-2',toObjectId:wireId(companyId),labels:[]},'projects:'+id);
  }
  if(method==='POST'&&path==='/crm/v4/associations/0-970/companies/batch/labels/archive') {
   const inputs=json().inputs??[];
   for(const input of inputs)for(const type of input.types??[])projectCompanies.get(String(input.from?.id))?.get(String(input.to?.id))?.delete(type.associationTypeId);
   record({kind:'project.company.unlabel',inputs:inputs.map(i=>({projectId:String(i.from?.id),companyId:String(i.to?.id)}))});
   if(after?.startsWith('response-lost')){req.socket.destroy();return true;}
   res.writeHead(204);res.end();return true;
  }

  // ---- Definitions, companies, Notes ----------------------------------------------------------------------------
  if(method==='GET'&&path==='/crm/v3/properties/tickets/aigc_origin_key')return send(200,{name:'aigc_origin_key',type:'string',hasUniqueValue:options.uniqueTicketKey});
  if(method==='GET'&&path==='/crm/v3/properties/0-970/aigc_project_id')return send(200,{name:'aigc_project_id',type:'string',hasUniqueValue:options.uniqueProjectKey});
  if(method==='GET'&&path==='/crm/v4/associations/tickets/companies/labels')return send(200,{results:[
   {category:'HUBSPOT_DEFINED',typeId:associationTypes.ticketPrimaryCompany,label:'Primary'},
   {category:'HUBSPOT_DEFINED',typeId:associationTypes.ticketToCompany,label:null}]});
  if(method==='GET'&&(match=/^\/crm\/v3\/objects\/companies\/(\d+)$/.exec(path))) {
   const company=companies.get(match[1]);
   return company?send(200,company):problem(404,'OBJECT_NOT_FOUND','No such company');
  }
  if(method==='POST'&&path==='/crm/v3/objects/notes') {
   const body=json(),id=newId(),note=blank(id),ticketIds=[];
   for(const association of body.associations??[]) for(const type of association.types??[]) {
    const to=String(association.to?.id??'');
    if(type.associationTypeId!==associationTypes.noteToTicket||!tickets.has(to))return problem(400,'VALIDATION_ERROR','Invalid Note association');
    ticketIds.push(to);
   }
   setProperties(note,body.properties??{});notes.set(id,note);
   for(const ticketId of ticketIds)ticketNotes.set(ticketId,[...(ticketNotes.get(ticketId)??[]),id]);
   record({kind:'note.create',noteId:id,ticketIds});
   return applied(201,{id,properties:note.properties,archived:false},'notes:'+id);
  }
  if(method==='GET'&&(match=/^\/crm\/v3\/objects\/notes\/(\d+)$/.exec(path))) {
   if(unreadable.has('notes:'+match[1]))return problem(503,'TEMPORARILY_UNAVAILABLE','Fixture read withheld');
   const note=notes.get(match[1]);
   return note?send(200,note):problem(404,'OBJECT_NOT_FOUND','No such Note');
  }
  return false;
 }

 return {handle,search,stamp,isWrite,options,projects,companies,notes,ticketCompanies,ticketProjects,ticketNotes,projectCompanies,projectDeals,projectTickets,
  seedProject,seedTicket,linkTicketToProject,
  seedCompany(id,name){companies.set(String(id),{id:String(id),properties:{name}});},
  /** A change somebody made in HubSpot: its history entry names a person, never this integration. `by` names another
   * source instead, such as a different integration: `{sourceType:'INTEGRATION',sourceId:'another-app'}`. */
  externalEdit(kind,id,properties,{at,by}={}){return setProperties(known(kind,id),properties,{external:true,at,oldestFirst:kind==='tickets',...(by?{by}:{})});},
  archive(kind,id,archived=true){known(kind,id).archived=archived;},
  /** Make a Project's company the Primary one (and drop the label elsewhere), as an edit in HubSpot would. */
  setPrimaryCompany(projectId,companyId){
   for(const set of (projectCompanies.get(String(projectId))??new Map()).values())set.delete(associationTypes.projectPrimaryCompany);
   if(companyId!=null)labels(projectCompanies,String(projectId),String(companyId)).add(associationTypes.projectToCompany).add(associationTypes.projectPrimaryCompany);
  },
  /** Queue a fault for the next `times` requests of a kind (see `kinds`), or for a custom `(method,path)=>boolean`. */
  failNext(kind,mode,times=1){
   const match=typeof kind==='function'?kind:kinds[kind];
   if(!match)throw Error('Unknown fixture request kind '+kind);
   if(!refusals[mode]&&!appliedFaults.includes(mode))throw Error('Unknown fixture fault '+mode);
   if(appliedFaults.includes(mode)&&typeof kind==='string'&&!writeKinds.has(kind))throw Error('Fault '+mode+' needs a request that writes, not '+kind);
   faults.push({match,mode,times});
  },
  holdNext(kind,when='after'){
   if(!writeKinds.has(kind)||!['before','after'].includes(when))throw Error('Expected a write kind and before/after');
   const arrival=Promise.withResolvers(),gate=Promise.withResolvers();
   faults.push({match:kinds[kind],mode:when,times:1,hold(){arrival.resolve();return gate.promise;}});
   return {arrived:arrival.promise,release:()=>gate.resolve()};
  },
  pendingFaults:()=>faults.length,
  clearFaults(){faults.length=0;unreadable.clear();},
  restoreReads(){unreadable.clear();},
 };
}
