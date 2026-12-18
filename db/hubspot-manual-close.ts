import type {PoolConnection,RowDataPacket} from "mysql2/promise";
import {capabilityActions} from "../lib/admin-capability-bridge.ts";
import {parseDirectoryRecord,type DirectorySnapshot} from "../lib/admin-directory.ts";
import {hubspotProjectPipelineId,hubspotProjectStageName,hubspotTicketOverflowFlag} from "../lib/hubspot-contract.ts";
import {companyForLink,hsRows,ledgerIntake,validHubSpotId,writeScopeAllows,type HubSpotConfig} from "./hubspot-integration.ts";
import type {HubSpotProject} from "./hubspot-project.ts";
import {hubspotProjectSql as psql} from "./hubspot-project-sql.ts";
import {hubspotSql as sql} from "./hubspot-sql.ts";

export const manualCloseEnabled=(config:HubSpotConfig)=>ledgerIntake(config) && config.manualCloseEnabled===true;
export const manualCloseTarget=(link:RowDataPacket)=>link.origin==="hubspot" && validHubSpotId(link.external_project_id) &&
  (link.binding_model==="shared" || (link.binding_model==="exclusive" && Boolean(link.project_id)));

// A worker has no logged-in session. Check the explicit bind grant, project management denial and
// assigned directory role against current data, including changes made since the request.
async function stillPermitted(c:PoolConnection,email:string) {
  const [account]=await hsRows(c,"SELECT email FROM accounts WHERE email=? AND access_group='project' AND status='active' AND must_change_password=0 FOR UPDATE",email);
  if(!account) return false;
  const grants=await hsRows(c,"SELECT permission_key,allowed FROM account_permissions WHERE account_email=? AND permission_key IN ('integrations.hubspot.bind','projects.manage') FOR UPDATE",email);
  if(grants.some(g=>!Number(g.allowed)) || !grants.some(g=>g.permission_key==="integrations.hubspot.bind" && Number(g.allowed)===1)) return false;
  const [settings]=await hsRows(c,"SELECT value FROM settings WHERE `key`=? FOR UPDATE","admin.directory.v1");
  if(!settings) return true;
  try {
    const directory=JSON.parse(settings.value) as DirectorySnapshot;
    // Match readDirectory's validation before falling back to an unassigned PM's defaults.
    if(!Number.isSafeInteger(directory.revision) || !Array.isArray(directory.memberships) ||
      !Array.isArray(directory.objectDepartments)) return false;
    for(const kind of ["roles","departments","menus","positions"] as const) {
      if(!Array.isArray(directory[kind])) return false;
      directory[kind].forEach(parseDirectoryRecord);
    }
    const member=directory.memberships.find(m=>m.email===email);
    if(!member) return true;
    const role=directory.roles.find(r=>r.id===member.roleId);
    return role?.enabled===true && capabilityActions["integrations.hubspot.bind"].every(action=>role.permissions.includes(action));
  } catch {return false}
}

export async function closeProjectIds(c:PoolConnection,link:RowDataPacket) {
  if(link.binding_model!=="shared") return [String(link.project_id)];
  const bindings=await hsRows(c,psql.P74,link.id);
  if(bindings.some(b=>b.connection_id!==link.connection_id || b.client_id!==link.client_id)) return [];
  return bindings.map(b=>String(b.project_id));
}
export const closeScopeAllows=(config:HubSpotConfig,ids:string[])=>ids.length>0 && ids.every(id=>writeScopeAllows(config,id));

// Caller holds C01 and P06. Never apply Deseret readiness checks to a PM's explicit decision.
export async function manualProjectCompletionAuthorization(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket,email:string,ids:string[]) {
  if(!manualCloseTarget(link) || !ids.length) return "CLOSE_OWNER_CHANGED";
  if(!await stillPermitted(c,email)) return "CLOSE_PERMISSION_CHANGED";
  if(!(await hsRows(c,sql.B06,link.client_id)).length) return "CLOSE_OWNER_CHANGED";
  const projects=await hsRows(c,psql.P126,link.id,link.id);
  if(projects.length!==ids.length || projects.some(p=>p.client_id!==link.client_id) ||
    !projects.some(p=>!p.scope_id && p.project_owner_email===email)) return "CLOSE_OWNER_CHANGED";
  if(link.sync_state!=="synced" || JSON.parse(link.intake_flags_json||"[]").includes(hubspotTicketOverflowFlag)) return "LOCAL_SCOPE_CHANGED";
  if(!closeScopeAllows(config,ids)) return "WRITE_SCOPE_EXCLUDED";
  if((await hsRows(c,psql.P123,link.id,link.id)).length) return "CLOSE_OPEN_WRITES";
  return null;
}

export function closeRemoteReason(config:HubSpotConfig,link:RowDataPacket,live:HubSpotProject,queued?:{
  externalProjectId:string;companyId:string;stage:string;identity:string;clientId:string;
}) {
  const snapshot=JSON.parse(link.raw_snapshot_json) as HubSpotProject;
  const identity=live.properties.aigc_project_id||"";
  if(live.portalId!==config.portalId || live.id!==link.external_project_id ||
    (identity && (link.binding_model==="shared" || identity!==link.project_id)) ||
    identity!==(snapshot.properties?.aigc_project_id||"") ||
    (queued && (queued.externalProjectId!==live.id || queued.identity!==identity))) return "REMOTE_IDENTITY_CHANGED";
  if(live.archived || live.properties.hs_pipeline!==(config.projectPipelineId??hubspotProjectPipelineId) ||
    !validHubSpotId(live.primaryCompanyId) || live.primaryCompanyId!==snapshot.primaryCompanyId ||
    !companyForLink(config,link,live.primaryCompanyId,link.client_id) ||
    (queued && (queued.companyId!==live.primaryCompanyId || queued.clientId!==link.client_id))) return "REMOTE_SCOPE_CHANGED";
  const stage=live.properties.hs_pipeline_stage;
  if(!["Planning","Execution","Review"].includes(hubspotProjectStageName(stage)??"") || (queued && stage!==queued.stage)) return "REMOTE_STAGE_CHANGED";
  return null;
}
