import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { validCalendarDate } from "../lib/employee-workflow";
import { calendarDay, type HubSpotCompletion } from "./hubspot-integration";

/** A receipt is created only by the guarded final-delivery action. It must still
 * identify the current, signed version of every required active language task. */
export async function readHubSpotDeliveryProof(c:PoolConnection,projectId:string,languageProjectId:string|null,acceptanceDate?:string,receiptId?:string):Promise<HubSpotCompletion|null> {
  const [tasks] = await c.execute<RowDataPacket[]>(`SELECT lp.id,lp.status,
    EXISTS(SELECT 1 FROM business_deletion_locks b WHERE b.scope_id IN
      (CONCAT('project:',p.id),CONCAT('customer:',cl.id),CONCAT('language:',lp.id),CONCAT('video:',lp.video_id))) AS locked,
    (SELECT MAX(d.delivered_at) FROM deliveries d
      JOIN project_files pf ON pf.id=d.file_id AND pf.language_project_id=lp.id AND pf.status='delivered' AND pf.deleted_at IS NULL
      JOIN aigc_files af ON af.current_version_id=pf.id AND af.language_project_id=lp.id AND af.file_kind='video'
        AND af.deleted_at IS NULL AND af.status='delivered'
      WHERE d.project_id=p.id AND d.language_project_id=lp.id AND d.status='Delivered'
        ${receiptId ? "AND d.id=?" : ""}
        AND pf.id=(SELECT latest.id FROM project_files latest JOIN aigc_files current_file ON current_file.current_version_id=latest.id
          WHERE latest.language_project_id=lp.id AND latest.project_id=p.id AND latest.deleted_at IS NULL
            AND latest.status IN ('qc_approved','final','customer_revision_requested','delivered')
            AND current_file.file_kind='video' AND current_file.deleted_at IS NULL
          ORDER BY latest.version DESC,latest.created_at DESC,latest.id DESC LIMIT 1)) AS signed_at
    FROM projects p JOIN clients cl ON cl.id=p.client_id
    JOIN language_projects lp ON lp.project_id=p.id
    WHERE p.id=? AND p.deleted_at IS NULL AND cl.deleted_at IS NULL AND cl.status<>'Disabled'
      AND p.status NOT IN ('已暂停','已终止') AND lp.status<>'已终止' AND (? IS NULL OR lp.id=?)`,[...(receiptId?[receiptId]:[]),projectId,languageProjectId,languageProjectId]);
  if(!tasks.length || tasks.some(row=>Number(row.locked) || !["已交付","已归档"].includes(row.status) || !row.signed_at)) return null;
  const latest = tasks.map(row=>String(row.signed_at)).sort().at(-1)!;
  const actualCompletionDate = calendarDay(latest,process.env.HUBSPOT_TIME_ZONE || "Asia/Singapore");
  if(!actualCompletionDate || acceptanceDate && (!validCalendarDate(acceptanceDate) || acceptanceDate<actualCompletionDate)) return null;
  return {actualCompletionDate,acceptanceStatus:"Accepted",...(acceptanceDate?{acceptanceDate}:{})};
}
