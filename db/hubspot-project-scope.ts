import type { RowDataPacket } from "mysql2/promise";
import type { NativeReader } from "./database.ts";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";

export type HubSpotProjectScope = {
  projectId: string;
  projectLink: RowDataPacket;
  bindingModel: "exclusive" | "shared";
  binding: RowDataPacket | null;
};

export class HubSpotScopeConflict extends Error {
  readonly code = "HUBSPOT_SCOPE_CONFLICT";
  readonly projectId: string;
  constructor(projectId: string, detail: string) {
    super(`HubSpot scope conflict for ${projectId}: ${detail}`);
    this.projectId=projectId;
  }
}

/** A worker must distinguish a conflict (false) from a legitimately unlinked project (null). */
export function scopeUnavailable(error:unknown):false {
  if(error instanceof HubSpotScopeConflict) return false;
  throw error;
}

export async function hubspotProjectScope(c:NativeReader,projectId:string,{lock}:{lock:boolean}):Promise<HubSpotProjectScope|null> {
  const read=async (sql:string,id:string)=>(await c.execute<RowDataPacket[]>(sql,[id]))[0][0];
  const hint=await read(psql.P69,projectId);
  const direct=await read(lock?psql.P14:psql.P71,projectId);
  const hinted=hint ? await read(lock?psql.P06:psql.P72,hint.project_link_id) : undefined;
  const binding=lock ? await read(psql.P70,projectId) : hint;
  if(!binding) return direct ? {projectId,projectLink:direct,bindingModel:"exclusive",binding:null} : null;
  if(direct) throw new HubSpotScopeConflict(projectId,"both exclusive and shared links");
  // Normally we lock the ledger first. A stale REPEATABLE READ hint requires locking the
  // current target after the binding, which can cause a transient MySQL deadlock.
  const target=hint?.project_link_id===binding.project_link_id ? hinted : await read(psql.P06,binding.project_link_id);
  if(!target || target.binding_model!=="shared" || target.connection_id!==binding.connection_id)
    throw new HubSpotScopeConflict(projectId,"invalid shared ledger target");
  return {projectId,projectLink:target,bindingModel:"shared",binding};
}
