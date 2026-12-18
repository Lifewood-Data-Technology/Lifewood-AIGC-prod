import { hubspotProjectBusinessLines, hubspotProjectStageIds as stages, hubspotStageIds, hubspotTicketOverflowFlag } from "../lib/hubspot-contract.ts";

/** Fixed statement texts for Project links. Kept apart from the 0014 registry, whose coverage is asserted statement by statement. */
/** An unlinked Project with nothing left to do in AIGC: cancelled or completed in HubSpot, archived, or gone (the Project
 * itself answered "not found"). The link is kept; it is only left out of the queue. Mirrors stagedProjectClosed(). */
const closedInHubSpot = "(JSON_CONTAINS(intake_flags_json,'\"external_cancelled\"') OR JSON_CONTAINS(intake_flags_json,'\"external_completed\"') OR JSON_CONTAINS(intake_flags_json,'\"remote_project_missing\"') OR IFNULL(JSON_CONTAINS(raw_snapshot_json,'true','$.archived'),0)=1)";
const waitingQueue = "connection_id=? AND client_id IS NULL AND request_id IS NULL AND project_id IS NULL AND sync_state IN ('staging','pending_review') AND NOT " + closedInHubSpot;
const dismissedQueue = "connection_id=? AND client_id IS NULL AND request_id IS NULL AND project_id IS NULL AND sync_state='history_only' AND JSON_CONTAINS(intake_flags_json,'\"dismissed_in_aigc\"')";
// Many-to-one Spec §10/§11.6: the "HubSpot Projects" page. A linked Project is a shared one (seen by every PM who may link,
// with only their own AIGC projects listed), or a one-to-one link of a project this PM manages; a Project that AIGC made
// for Deseret is listed only on request. Nothing under a deletion lock is listed.
// After a change of company nobody reviewed, what HubSpot says is not shown (hubspot-api-binding-reads.ts remoteHidden), so
// its name is not searched either.
const projectName = "IF(JSON_CONTAINS(l.intake_flags_json,'\"ownership_changed\"'),'',LOWER(IFNULL(JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.properties.hs_name')),'')))";
// Design §7.1: the language versions (alias lp) of a project linked to a shared HubSpot Project that a Ticket is due for.
// Unlike a one-to-one link, a version still to be assigned or waiting for materials gets one. A version that has a Ticket,
// and any version of a project with a Ticket for the whole project, gets none. Round 6 queues and sends by the same rule.
const dueExcept = (exclude="") => "lp.status NOT IN ('已终止','已暂停','已交付','已归档') AND NOT EXISTS (SELECT 1 FROM hubspot_object_links o WHERE o.project_id=lp.project_id AND (o.language_project_id=lp.id OR o.language_project_id IS NULL)" + exclude + ")";
const ticketDue=dueExcept();
const projectRuns = "p.status NOT IN ('已终止','已暂停','已归档')";
// The connection uses utf8mb4_0900_bin. JSON_UNQUOTE returns utf8mb4_bin even on that connection.
const ticketStage = "JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.hs_pipeline_stage')) COLLATE utf8mb4_0900_bin";
export const ticketWriteBlockers = ["merged_collision","external_hold","external_rework","ownership_changed","unknown_stage","remote_ticket_missing"];
export const ticketUpdateStages:readonly string[] = [hubspotStageIds["Not Started"],hubspotStageIds["In Progress"],
  hubspotStageIds["Internal Review"],hubspotStageIds["Ready for Delivery"],hubspotStageIds["Client Review"]];
const terminatedOpenTickets = `(SELECT COUNT(*) FROM hubspot_object_links o
  JOIN language_projects lp ON lp.project_id=o.project_id AND lp.id=o.language_project_id
  WHERE o.project_id=p.id AND lp.status='已终止' AND o.external_object_id IS NOT NULL
    AND (JSON_CONTAINS(o.intake_flags_json,'"ownership_changed"')
      OR COALESCE(${ticketStage},'')<>'${hubspotStageIds.Completed}')) AS terminated_open_tickets`;
const sharedTasks = `FROM hubspot_project_bindings b
  JOIN hubspot_project_links l ON l.id=b.project_link_id AND l.connection_id=b.connection_id AND l.client_id=b.client_id
  JOIN projects p ON p.id=b.project_id AND p.client_id=b.client_id AND p.deleted_at IS NULL
  JOIN clients cl ON cl.id=p.client_id AND cl.deleted_at IS NULL AND cl.status<>'Disabled'
  JOIN language_projects lp ON lp.project_id=p.id`;
const sharedEligible = `b.connection_id=? AND b.auto_ticket=1 AND l.binding_model='shared' AND l.sync_state='synced' AND (l.complete_requested_by IS NULL OR l.op_state='blocked')
  AND l.external_project_id IS NOT NULL AND l.confirmed_company_id=JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.primaryCompanyId')) COLLATE utf8mb4_0900_bin
  AND JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.properties.hs_pipeline_stage')) COLLATE utf8mb4_0900_bin IN ('${stages.Planning}','${stages.Execution}','${stages.Review}')
  AND NOT JSON_CONTAINS(l.intake_flags_json,'"${hubspotTicketOverflowFlag}"')
  AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',p.client_id)))
  AND ${projectRuns}`;
const linkedView = "l.connection_id=? AND l.external_project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id=CONCAT('customer:',l.client_id) OR d.scope_id=CONCAT('project:',l.project_id)) AND (l.binding_model='shared' OR (l.project_id IS NOT NULL AND l.sync_state<>'paused_recycled' AND (l.origin='hubspot' OR ?='1') AND EXISTS (SELECT 1 FROM projects p WHERE p.id=l.project_id AND p.deleted_at IS NULL AND p.project_owner_email=?)))";
// One definition of a linked AIGC project wherever linked projects are counted or listed (P91, P95, P98, P109, P110): the
// project is not deleted, and the project, its link row and the ledger row are of one customer and one connection. A
// project under a deletion lock is counted and not shown.
// Only aggregate ticket snapshots. An ownership hold hides the moved ticket's stage.
// MySQL rejects JSON_TABLE over outer derived rows (P92/P93). Expand a local base row and correlate only by ID.
const ticketStats = `(SELECT JSON_OBJECT(
  'closed',COUNT(CASE WHEN NOT JSON_CONTAINS(o.intake_flags_json,'"ownership_changed"') AND ${ticketStage}='${hubspotStageIds.Completed}' THEN 1 END),
  'known',COUNT(CASE WHEN NOT JSON_CONTAINS(o.intake_flags_json,'"ownership_changed"') AND ${ticketStage} IN ('${Object.values(hubspotStageIds).join("','")}') THEN 1 END),
  'nonAigc',COUNT(CASE WHEN NOT JSON_CONTAINS(o.intake_flags_json,'"ownership_changed"')
    AND o.binding_mode<>'aigc_origin'
    AND (JSON_TYPE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.aigc_origin_key')) COLLATE utf8mb4_0900_bin='NULL'
      OR JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.aigc_origin_key')) COLLATE utf8mb4_0900_bin='') THEN 1 END))
  FROM hubspot_project_links b
  CROSS JOIN JSON_TABLE(b.raw_snapshot_json,'$.ticketIds[*]' COLUMNS (ticket_id VARCHAR(255) PATH '$')) jt
  JOIN hubspot_object_aliases a ON a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(b.connection_id,'ticket',jt.ticket_id) AS CHAR CHARACTER SET utf8mb4),256))
  JOIN hubspot_object_links o ON o.id=a.link_id
  WHERE b.id=l.id) AS ticket_stats,`;
// The stored mappings include environment imports. Resolve before pagination and keep the existing queue
// predicates on a single row source. Never match a customer by a company still under ownership review.
const waitingSource = `(
  SELECT w.*,c.name AS client_name,(m.company_id IS NULL OR c.id IS NOT NULL) AS mapping_available FROM hubspot_project_links w
  LEFT JOIN hubspot_company_clients m ON m.connection_id=w.connection_id AND m.kind='customer'
    AND NOT JSON_CONTAINS(w.intake_flags_json,'"ownership_changed"')
    AND m.company_id=JSON_UNQUOTE(JSON_EXTRACT(w.raw_snapshot_json,'$.primaryCompanyId')) COLLATE utf8mb4_0900_bin
  LEFT JOIN clients c ON c.id=m.client_id AND c.deleted_at IS NULL AND c.status<>'Disabled'
    AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id=CONCAT('customer:',c.id))
) l`;
const waitingRows = "SELECT l.*," + ticketStats + "0 AS binding_count,0 AS own_count FROM " + waitingSource + " WHERE ";
const waitingName = "CONCAT_WS(' ', " + projectName + ",LOWER(l.client_name),IF(JSON_CONTAINS(l.intake_flags_json,'\"ownership_changed\"'),'',LOWER(JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.primaryCompanyName')))))";
const bindingCount = "(SELECT COUNT(*) FROM hubspot_project_bindings b JOIN projects bp ON bp.id=b.project_id AND bp.client_id=b.client_id AND bp.deleted_at IS NULL WHERE b.project_link_id=l.id AND b.connection_id=l.connection_id AND b.client_id=l.client_id AND l.binding_model='shared') AS binding_count";
// HubSpot Projects an AIGC project of one customer could be linked to (P98, P110).
const candidateRows = "SELECT l.*,(SELECT cl.name FROM clients cl WHERE cl.id=l.client_id) AS client_name," + bindingCount + ",0 AS own_count FROM hubspot_project_links l WHERE l.connection_id=? AND l.origin='hubspot' AND l.external_project_id IS NOT NULL AND ((l.binding_model='shared' AND l.client_id=?) OR (l.binding_model='exclusive' AND l.client_id IS NULL AND l.request_id IS NULL AND l.project_id IS NULL AND l.sync_state='staging' AND NOT " + closedInHubSpot + "))";
// Round 10 (design §11.12.1–2): one definition of a ledger row's stage wherever the list filters or counts by it. After a
// change of company nobody reviewed, HubSpot's stage is not shown (remoteHidden), so it is NULL here too: neither a filter
// nor a count can then tell it.
const visibleStage = "IF(JSON_CONTAINS(l.intake_flags_json,'\"ownership_changed\"'),NULL,JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.properties.hs_pipeline_stage')) COLLATE utf8mb4_0900_bin)";
const stageIn = (...names:(keyof typeof stages)[]) => visibleStage + " IN ('" + names.map(name=>stages[name]).join("','") + "')";
const activeStage = stageIn("Planning","Execution","Review","On Hold"), completedStage = stageIn("Completed","Cancelled");
// Parameters: the stage filter twice ('all', 'active' or 'completed'). A row of no known stage is only under 'all'.
const stageFilter = " AND (?='all' OR IF(?='active'," + activeStage + "," + completedStage + "))";
const jsonEmpty = (path:string) => "IFNULL(JSON_TYPE(JSON_EXTRACT(l.raw_snapshot_json,'" + path + "')) COLLATE utf8mb4_0900_bin='NULL' OR JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'" + path + "')) COLLATE utf8mb4_0900_bin='',1)";
// Design §11.12.2: an unlinked Project that could take a project as last synced (offered() in hubspot-api-binding-reads.ts,
// with what the selector further asks: not on hold for a review, not over the Ticket limit, a primary company). Whether
// this PM has a project to link is not asked (Q15). Parameter: the Project pipeline.
const readyToLink = "(l.mapping_available AND l.sync_state='staging' AND l.origin='hubspot' AND NOT JSON_CONTAINS(l.intake_flags_json,'\"ownership_changed\"')" +
  " AND NOT JSON_CONTAINS(l.intake_flags_json,'\"" + hubspotTicketOverflowFlag + "\"') AND " + stageIn("Planning","Execution","Review") +
  " AND JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.properties.hs_pipeline')) COLLATE utf8mb4_0900_bin=?" +
  " AND JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.properties.business_line')) COLLATE utf8mb4_0900_bin IN ('" + [...hubspotProjectBusinessLines].join("','") + "')" +
  " AND " + jsonEmpty("$.properties.aigc_project_id") + " AND NOT " + jsonEmpty("$.primaryCompanyId") + ")";
const linkedSearch = " AND (?='' OR l.external_project_id=? OR LOCATE(?," + projectName + ")>0 OR LOCATE(?,LOWER(cl.name))>0)";
const waitingSearch = " AND (?='' OR l.external_project_id=? OR LOCATE(?," + waitingName + ")>0)";
const linkedRows = "SELECT l.*," + ticketStats + "cl.name AS client_name," + bindingCount + ",(SELECT COUNT(*) FROM hubspot_project_bindings b JOIN projects p ON p.id=b.project_id AND p.client_id=b.client_id AND p.deleted_at IS NULL WHERE b.project_link_id=l.id AND b.connection_id=l.connection_id AND b.client_id=l.client_id AND l.binding_model='shared' AND p.project_owner_email=?) AS own_count FROM hubspot_project_links l JOIN clients cl ON cl.id=l.client_id AND cl.deleted_at IS NULL WHERE " + linkedView;
// The rows of one page by their IDs (a JSON array), found by primary key: a JSON_CONTAINS test on each row of the connection
// read every row (Codex R07; MySQL 8.4 plan, T10.8: 255 ms over 10,000 rows, 4 ms this way).
const pageIds = " AND l.id IN (SELECT ids.id FROM JSON_TABLE(CAST(? AS JSON),'$[*]' COLUMNS (id VARCHAR(255) COLLATE utf8mb4_0900_bin PATH '$')) ids)";
// Per view: every row, those of an active stage, of a closed stage (and, unlinked, those that could be linked now).
const stageCounts = (prefix:string) => `COUNT(*) AS ${prefix},COUNT(CASE WHEN ${activeStage} THEN 1 END) AS ${prefix}_active,COUNT(CASE WHEN ${completedStage} THEN 1 END) AS ${prefix}_completed`;
// Design §11.12.3: what the list and the detail show of the AIGC projects linked to one HubSpot Project, the projects of
// other PMs included (read only). The videos and language versions are counted per project in one pass each, over the
// projects in `scope` only, and never joined to each other (that would multiply the counts).
const bindingSummary = (scope:string) => `SELECT p.id AS project_id,p.name,p.status,p.project_owner_email,acc.name AS owner_name,
  EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',p.client_id))) AS locked,
  IFNULL(v.video_count,0) AS video_count,IFNULL(lg.language_count,0) AS language_count,IFNULL(lg.delivered_count,0) AS delivered_count
  FROM projects p
  LEFT JOIN accounts acc ON acc.email=p.project_owner_email
  LEFT JOIN (SELECT pv.project_id,COUNT(*) AS video_count FROM project_videos pv WHERE pv.project_id IN (${scope}) GROUP BY pv.project_id) v ON v.project_id=p.id
  LEFT JOIN (SELECT lp.project_id,SUM(lp.status<>'已终止') AS language_count,SUM(lp.status IN ('已交付','已归档')) AS delivered_count
    FROM language_projects lp WHERE lp.project_id IN (${scope}) GROUP BY lp.project_id) lg ON lg.project_id=p.id
  WHERE p.deleted_at IS NULL AND p.id IN (${scope})`;
// As P95: the projects linked to a shared HubSpot Project, of its customer and connection, not deleted.
const sharedScope = "SELECT b.project_id FROM hubspot_project_bindings b JOIN hubspot_project_links hl ON hl.id=b.project_link_id AND hl.connection_id=b.connection_id AND hl.client_id=b.client_id AND hl.binding_model='shared' JOIN projects bp ON bp.id=b.project_id AND bp.client_id=b.client_id AND bp.deleted_at IS NULL WHERE b.project_link_id=?";
// Manual close holds the connection lock. Read ownership, jobs and totals in sets even for large packages.
const closeMembers = `(SELECT project_id FROM hubspot_project_bindings WHERE project_link_id=?
  UNION ALL SELECT project_id FROM hubspot_project_links WHERE id=? AND binding_model='exclusive' AND project_id IS NOT NULL) members`;
export const hubspotProjectSql = {
  P108: `UPDATE hubspot_sync_jobs SET expected_revision=?,payload_json=JSON_SET(payload_json,'$.before',CAST(? AS JSON))
    WHERE link_id=? AND sequence_no=? AND idempotency_key=? AND expected_revision=? AND operation='note'
      AND dispatched_ms IS NULL AND state IN ('pending','retry')`,
  // The Project is locked first. A claimed create without a marker can still withdraw at P42.
  P123: `SELECT j.sequence_no FROM ${closeMembers} JOIN hubspot_object_links o ON o.project_id=members.project_id
    JOIN hubspot_sync_jobs j ON j.link_id=o.id
    WHERE (j.state='uncertain' OR (j.state='running' AND (j.operation<>'create' OR j.dispatched_ms IS NOT NULL)))
    LIMIT 1 FOR UPDATE`,
  P124: `UPDATE hubspot_project_links SET complete_requested_by=?,complete_request_json=?,op='project_complete',op_state='pending',
    op_payload_json=?,op_attempts=0,op_next_ms=?,op_result_code=NULL,op_lease_owner=NULL,op_lease_until_ms=NULL,revision=revision+1
    WHERE id=? AND revision=? AND origin='hubspot' AND sync_state='synced' AND op_dispatched_ms IS NULL
      AND (op IS NULL OR (op='project_complete' AND op_state='blocked' AND complete_requested_by IS NOT NULL))`,
  P125: `SELECT o.external_object_id,a.external_object_id AS alias_id,lp.status FROM ${closeMembers}
    JOIN hubspot_object_links o ON o.project_id=members.project_id
    LEFT JOIN hubspot_object_aliases a ON a.link_id=o.id
    LEFT JOIN language_projects lp ON lp.id=o.language_project_id AND lp.project_id=o.project_id
    WHERE o.external_object_id IS NOT NULL`,
  P126: `SELECT p.id,p.client_id,p.project_owner_email,d.scope_id FROM ${closeMembers}
    JOIN projects p ON p.id=members.project_id AND p.deleted_at IS NULL
    LEFT JOIN business_deletion_locks d ON d.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',p.client_id))
    ORDER BY p.id FOR UPDATE`,
  P127: `SELECT COUNT(*) AS languages,COUNT(CASE WHEN lp.status IN ('已交付','已归档') THEN 1 END) AS delivered
    FROM ${closeMembers} JOIN language_projects lp ON lp.project_id=members.project_id WHERE lp.status<>'已终止'`,
  /** Round 7A: the projects linked to one shared HubSpot Project, with who manages and who signs off each (workbench summary). */
  P109: "SELECT b.project_id,b.auto_ticket,p.project_owner_email,p.sales_email,EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id=CONCAT('project:',p.id)) AS locked FROM hubspot_project_bindings b JOIN hubspot_project_links l ON l.id=b.project_link_id AND l.connection_id=b.connection_id AND l.client_id=b.client_id AND l.binding_model='shared' JOIN projects p ON p.id=b.project_id AND p.client_id=b.client_id AND p.deleted_at IS NULL WHERE b.project_link_id=? ORDER BY b.project_id",
  // Language projects have no created_at. Their system root is inserted with the task, with the same timestamp.
  P103: `SELECT lp.id,p.id AS project_id,p.client_id,l.id AS project_link_id,COALESCE(root.created_at,lp.updated_at) AS created ${sharedTasks}
    LEFT JOIN aigc_folders root ON root.id=CONCAT('folder-language-',lp.id) AND root.language_project_id=lp.id
    WHERE ${sharedEligible} AND ${ticketDue} AND (?='[]' OR JSON_CONTAINS(?,JSON_QUOTE(p.id)))
    AND (COALESCE(root.created_at,lp.updated_at),lp.id)>(?,?)
    ORDER BY created,lp.id LIMIT 20`,
  // Lock the same eligibility at enqueue and dispatch. Only the create's own provisional link may be present.
  P104: `SELECT lp.id ${sharedTasks} WHERE ${sharedEligible} AND p.id=? AND lp.id=? AND l.id=?
    AND ${dueExcept(" AND o.id<>?")} FOR UPDATE`,
  P105: `SELECT o.id FROM hubspot_object_links o JOIN language_projects lp ON lp.id=o.language_project_id AND lp.project_id=o.project_id
    WHERE o.connection_id=? AND o.external_object_id IS NOT NULL AND o.sync_state IN ('synced','outbox_pending')
    AND lp.production_start_date IS NOT NULL
    AND JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.hs_pipeline')) COLLATE utf8mb4_0900_bin=?
    AND JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.service_type')) COLLATE utf8mb4_0900_bin='video_generation'
    AND ${ticketStage} IN ('${ticketUpdateStages.join("','")}')
    AND ${ticketWriteBlockers.map(flag=>`NOT JSON_CONTAINS(o.intake_flags_json,'"${flag}"')`).join(" AND ")}
    AND (?='[]' OR JSON_CONTAINS(?,JSON_QUOTE(o.project_id)))
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.aigc_start_date')) COLLATE utf8mb4_0900_bin,'') IN ('','null')
    AND NOT EXISTS (SELECT 1 FROM hubspot_sync_jobs j WHERE j.link_id=o.id AND j.operation='update'
      AND j.idempotency_key=CONCAT('start:',lp.id,':',lp.production_start_date))
    AND NOT JSON_CONTAINS(?,JSON_QUOTE(o.id)) ORDER BY (o.id<=?),o.id LIMIT 20`,
  P106: `UPDATE hubspot_sync_jobs SET payload_json=JSON_SET(payload_json,'$.delivery',CAST(? AS JSON))
    WHERE link_id=? AND sequence_no=? AND operation='create' AND dispatched_ms IS NOT NULL AND state IN ('running','uncertain')
      AND JSON_EXTRACT(payload_json,'$.sharedProjectLinkId') IS NOT NULL`,
  P107: "UPDATE hubspot_sync_jobs SET state='retry',result_code='FEATURE_DISABLED',next_ms=?,lease_owner=NULL,lease_until_ms=NULL,attempts=GREATEST(attempts-1,0) WHERE sequence_no=? AND state='running' AND lease_owner=? AND lease_until_ms>? AND dispatched_ms IS NULL",
  P01: "SELECT * FROM hubspot_project_links WHERE __uq_external=UNHEX(SHA2(CAST(JSON_ARRAY(?,?) AS CHAR CHARACTER SET utf8mb4),256)) FOR UPDATE",
  P02: "INSERT INTO hubspot_project_links(id,connection_id,external_project_id,origin,client_id,request_id,project_id,sync_state,raw_snapshot_json,intake_flags_json,inbound_sync_hash,remote_modified_ms,base_request_revision,base_plan_version) VALUES(?,?,?,'hubspot',?,?,NULL,?,?,?,?,?,?,?)",
  P03: "UPDATE hubspot_project_links SET client_id=?,request_id=?,sync_state=?,raw_snapshot_json=?,conflict_snapshot_json=?,intake_flags_json=?,inbound_sync_hash=?,remote_modified_ms=?,base_request_revision=?,base_plan_version=?,revision=revision+1 WHERE id=? AND revision=?",
  P04: "UPDATE hubspot_connections SET project_cursor_json=? WHERE id=? AND lease_owner=? AND lease_until_ms>?",
  P05: "SELECT id FROM hubspot_project_links WHERE client_id=? OR request_id=? OR project_id=? ORDER BY id FOR UPDATE",
  P06: "SELECT * FROM hubspot_project_links WHERE id=? FOR UPDATE",
  P07: "UPDATE hubspot_project_links SET client_id=?,request_id=?,project_id=?,sync_state=?,revision=revision+1 WHERE id=? AND revision=?",
  P08: "SELECT * FROM hubspot_project_links WHERE request_id=? FOR UPDATE",
  P09: "UPDATE hubspot_project_links SET project_id=?,sync_state='synced',revision=revision+1 WHERE id=? AND revision=? AND project_id IS NULL AND sync_state='synced'",
  P10: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND client_id=? ORDER BY id",
  /** The intake queue of a binding PM: staged and reviewed Projects still open in HubSpot (2026-12-11: closed ones are left
   * out before the limit, so they can never crowd out a Project that still needs someone). */
  P11: "SELECT * FROM hubspot_project_links WHERE " + waitingQueue + " ORDER BY id LIMIT 200",
  /** Projects a PM set aside ("not handled in AIGC"), read and counted apart from the waiting queue. */
  P66: "SELECT * FROM hubspot_project_links WHERE " + dismissedQueue + " ORDER BY id LIMIT 200",
  /** The next page of the ignored list (after an ID), so every Project that was set aside can be reached and restored. */
  P68: "SELECT * FROM hubspot_project_links WHERE " + dismissedQueue + " AND id>? ORDER BY id LIMIT 200",
  P67: "SELECT (SELECT COUNT(*) FROM hubspot_project_links WHERE " + waitingQueue + ") AS waiting,(SELECT COUNT(*) FROM hubspot_project_links WHERE " + dismissedQueue + ") AS dismissed",
  // D-SYNC-1 §9.11 (S2–S5)
  P12: "INSERT INTO hubspot_project_links(id,connection_id,external_project_id,origin,client_id,request_id,project_id,sync_state,raw_snapshot_json,intake_flags_json,op,op_state,op_payload_json,op_next_ms) VALUES(?,?,NULL,'aigc_origin',?,NULL,?,'outbox_pending','{}','[]','project_create','pending',?,?)",
  P13: "UPDATE hubspot_project_links SET intake_flags_json=?,sync_state=?,conflict_snapshot_json=?,revision=revision+1 WHERE id=? AND revision=?",
  P14: "SELECT * FROM hubspot_project_links WHERE project_id=? FOR UPDATE",
  P69: "SELECT * FROM hubspot_project_bindings WHERE project_id=?",
  P70: "SELECT * FROM hubspot_project_bindings WHERE project_id=? FOR UPDATE",
  P71: "SELECT * FROM hubspot_project_links WHERE project_id=?",
  P72: "SELECT * FROM hubspot_project_links WHERE id=?",
  P73: "SELECT id FROM deseret_project_links WHERE id=?",
  /** Every AIGC project linked to one shared HubSpot Project, locked after its ledger row (the order of hubspotProjectScope). */
  P74: "SELECT * FROM hubspot_project_bindings WHERE project_link_id=? ORDER BY project_id FOR UPDATE",
  /** A shared HubSpot Project has something to resume for while one linked AIGC project is live. */
  P75: "SELECT b.project_id FROM hubspot_project_bindings b JOIN projects p ON p.id=b.project_id WHERE b.project_link_id=? AND p.deleted_at IS NULL AND p.status NOT IN ('已暂停','已终止') LIMIT 1",
  P76: "DELETE FROM hubspot_project_bindings WHERE project_id=? AND revision=?",
  /** The last link of a shared HubSpot Project is gone: the ledger row is an unlinked one again (design §3.3), in one statement,
   * so the shape rule of ck_hs_project_model holds at every moment. Never used while a sent Project write is unresolved. */
  P77: "UPDATE hubspot_project_links SET binding_model='exclusive',client_id=NULL,client_source=NULL,confirmed_company_id=NULL,planned_due_date=NULL,sync_state='staging',conflict_snapshot_json=NULL,intake_flags_json=?,released_ticket_ids='[]',baseline_ticket_ids='[]',complete_requested_by=NULL,complete_request_json=NULL,last_outbound_hash=NULL,op=NULL,op_state=NULL,op_payload_json=NULL,op_attempts=0,op_next_ms=NULL,op_lease_owner=NULL,op_lease_until_ms=NULL,op_dispatched_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=? AND binding_model='shared'",
  /** Unsent work waits (recoverably) instead of being claimed, with the reason as its result code: FEATURE_DISABLED while
   * its switch is off (design §12), PROJECT_ON_HOLD while its shared HubSpot Project waits for a person (design §5).
   * Same form as P45 and P47. */
  P78: "UPDATE hubspot_sync_jobs SET state=IF(state='running','retry',state),lease_owner=NULL,lease_until_ms=NULL,next_ms=?,result_code=? WHERE sequence_no=? AND dispatched_ms IS NULL AND (state IN ('pending','retry') OR (state='running' AND lease_until_ms<=?))",
  P79: "UPDATE hubspot_project_links SET op_next_ms=?,op_result_code='FEATURE_DISABLED' WHERE id=? AND op_state IN ('pending','retry') AND op_dispatched_ms IS NULL",
  /** The set of AIGC projects linked to a shared HubSpot Project changed and the row itself did not: its revision still
   * moves, so the workbench and anyone holding the old revision notice (design §6, "关联、解除…revision 加一"). */
  P81: "UPDATE hubspot_project_links SET revision=revision+1 WHERE id=? AND revision=? AND binding_model='shared'",
  // A claimed job whose shared Project went on hold before anything was sent: it waits like one parked at the claim (P78), and
  // the attempt the claim counted is given back, so waiting for a person never uses up the retries kept for failed reads.
  P82: "UPDATE hubspot_sync_jobs SET state='retry',result_code='PROJECT_ON_HOLD',next_ms=?,lease_owner=NULL,lease_until_ms=NULL,attempts=GREATEST(attempts-1,0) WHERE sequence_no=? AND state='running' AND lease_owner=? AND lease_until_ms>? AND dispatched_ms IS NULL",
  // Many-to-one Spec §6 (round 4): linking AIGC projects to a HubSpot Project, and taking them off again. Every check made
  // while linking is a locking read, so it sees what is committed now and not the transaction's older snapshot.
  /** A project pushed by Deseret is never linked by hand. Its row is written in the transaction that creates the project. */
  P83: "SELECT id FROM deseret_project_links WHERE id=? FOR SHARE",
  /** The Ticket links of one AIGC project, locked last (order: project, ledger row, link rows, Ticket links). */
  P84: "SELECT id,external_object_id,head_sequence_no,language_project_id,revision FROM hubspot_object_links WHERE project_id=? ORDER BY id FOR UPDATE",
  /** Every Ticket ID those links answer to, merged aliases included. */
  P85: "SELECT a.link_id,a.external_object_id FROM hubspot_object_aliases a JOIN hubspot_object_links l ON l.id=a.link_id WHERE l.project_id=? FOR SHARE",
  /** First link: an unlinked ledger row becomes a shared one, in one statement (ck_hs_project_model holds at every moment). */
  P86: "UPDATE hubspot_project_links SET binding_model='shared',client_id=?,client_source=?,confirmed_company_id=?,sync_state='synced',raw_snapshot_json=?,intake_flags_json=?,inbound_sync_hash=?,remote_modified_ms=?,baseline_ticket_ids=?,conflict_snapshot_json=NULL,revision=revision+1 WHERE id=? AND revision=? AND origin='hubspot' AND binding_model='exclusive' AND sync_state='staging' AND client_id IS NULL AND request_id IS NULL AND project_id IS NULL",
  P87: "INSERT INTO hubspot_project_bindings(project_id,project_link_id,connection_id,client_id,auto_ticket,bound_by,bound_at) VALUES(?,?,?,?,?,?,?)",
  P88: "UPDATE hubspot_project_bindings SET auto_ticket=?,revision=revision+1 WHERE project_id=? AND revision=?",
  /** A write of this Ticket link that was sent and whose outcome is still open: never withdrawn, only reconciled. */
  P89: "SELECT sequence_no FROM hubspot_sync_jobs WHERE link_id=? AND dispatched_ms IS NOT NULL AND state IN ('running','uncertain') LIMIT 1",
  /** For how many language versions of a linked project a Ticket is due (design §7.1), as the detail page shows it. */
  P90: "SELECT COUNT(*) AS n FROM language_projects lp JOIN projects p ON p.id=lp.project_id AND p.deleted_at IS NULL WHERE lp.project_id=? AND " + projectRuns + " AND " + ticketDue,
  // The pages of the views (50 rows and one more, to know whether another page follows), and their counts.
  // Parameters of the search: the term, the term as a Project ID, the lower-cased term (twice for the linked view); then
  // the stage filter (twice); for the unlinked view whether only the Projects that could be linked now are asked for, and
  // the Project pipeline.
  P91: linkedRows + linkedSearch + stageFilter + " ORDER BY l.remote_modified_ms DESC,l.id LIMIT 51 OFFSET ?",
  P92: waitingRows + waitingQueue + waitingSearch + stageFilter + " AND (?='0' OR " + readyToLink + ") ORDER BY l.remote_modified_ms DESC,l.id LIMIT 51 OFFSET ?",
  P93: waitingRows + dismissedQueue + waitingSearch + stageFilter + " ORDER BY l.remote_modified_ms DESC,l.id LIMIT 51 OFFSET ?",
  // Design §11.12.2: the rows of each view, of each view by stage, and the unlinked ones that could be linked now. Neither
  // the search nor the stage filter changes them. Parameters: the connection, Deseret, the account (linked); the
  // Project pipeline, the connection (unlinked); the connection (dismissed).
  P94: "SELECT * FROM (SELECT " + stageCounts("linked") + " FROM hubspot_project_links l JOIN clients cl ON cl.id=l.client_id AND cl.deleted_at IS NULL WHERE " + linkedView + ") a" +
    " CROSS JOIN (SELECT " + stageCounts("unlinked") + ",COUNT(CASE WHEN " + readyToLink + " THEN 1 END) AS ready FROM " + waitingSource + " WHERE " + waitingQueue + ") b" +
    " CROSS JOIN (SELECT " + stageCounts("dismissed") + " FROM hubspot_project_links l WHERE " + dismissedQueue + ") c",
  // Design §11.12.1, the "All" view: the linked and the unlinked rows of one page, chosen by ID before anything is counted
  // for them (no row is in both: a linked row has a customer or a project, an unlinked one neither). P117 and P118 then read
  // those rows; the caller keeps this order. Parameters: as P91 without the account of own_count, then as P92 without the
  // ready filter, then the offset.
  P116: "SELECT u.seg,u.id FROM (SELECT 'linked' AS seg,l.id,l.remote_modified_ms FROM hubspot_project_links l JOIN clients cl ON cl.id=l.client_id AND cl.deleted_at IS NULL WHERE " + linkedView + linkedSearch + stageFilter +
    " UNION ALL SELECT 'unlinked' AS seg,l.id,l.remote_modified_ms FROM " + waitingSource + " WHERE " + waitingQueue + waitingSearch + stageFilter + ") u ORDER BY u.remote_modified_ms DESC,u.id LIMIT 51 OFFSET ?",
  P117: linkedRows + pageIds,
  P118: waitingRows + waitingQueue + pageIds,
  // Design §11.12.3: the projects linked to a shared HubSpot Project (the link's ID three times), and the one project of a
  // one-to-one link (its ID three times).
  P119: bindingSummary(sharedScope),
  P120: bindingSummary("SELECT ?"),
  // Design §11.12.5: what the detail shows of each Ticket it names (baseline and added ones only), by the very ID it names:
  // the Ticket link that ID belongs to on this connection, whatever ID the link is known by now. The caller decides whether
  // it may be shown; nothing here filters by owner, and the IDs the Ticket answers to are only compared, never returned.
  P121: `SELECT t.ticket_id,o.connection_id,o.client_id,o.project_id,o.request_id,o.sync_state,o.intake_flags_json,o.external_object_id,
    JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.primaryCompanyId')) AS primary_company_id,
    JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.subject')) AS subject,JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.hs_pipeline_stage')) AS stage_id,
    JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.aigc_language')) AS language,
    COALESCE(o.external_due_date,JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.target_completion_date'))) AS due_date,
    JSON_EXTRACT(o.raw_snapshot_json,'$.projectIds') AS project_ids,(SELECT JSON_ARRAYAGG(x.external_object_id) FROM hubspot_object_aliases x WHERE x.link_id=o.id) AS alias_ids,
    EXISTS (SELECT 1 FROM hubspot_sync_jobs j WHERE j.link_id=o.id AND j.operation='create' AND j.state IN ('pending','retry','running','uncertain')) AS creating
    FROM JSON_TABLE(?,'$[*]' COLUMNS (ticket_id VARCHAR(255) PATH '$')) t
    JOIN hubspot_object_aliases a ON a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,'ticket',t.ticket_id) AS CHAR CHARACTER SET utf8mb4),256))
    JOIN hubspot_object_links o ON o.id=a.link_id`,
  /** The AIGC projects linked to one HubSpot Project, with what the detail page shows of each. The caller lists only the
   * projects its account manages and counts the rest. */
  P95: "SELECT b.project_id,b.auto_ticket,b.revision,b.bound_at,p.name,p.status,p.project_owner_email,EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id=CONCAT('project:',p.id)) AS locked,(SELECT COUNT(*) FROM language_projects lp WHERE lp.project_id=p.id AND lp.status<>'已终止') AS language_count,(SELECT COUNT(*) FROM language_projects lp WHERE lp.project_id=p.id AND lp.status IN ('已交付','已归档')) AS delivered_count,(SELECT COUNT(*) FROM hubspot_object_links o WHERE o.project_id=p.id AND o.external_object_id IS NOT NULL) AS ticket_count," + terminatedOpenTickets + ",(SELECT COUNT(*) FROM language_projects lp WHERE lp.project_id=p.id AND " + projectRuns + " AND " + ticketDue + ") AS candidate_count,(SELECT COUNT(*) FROM hubspot_sync_jobs j JOIN hubspot_object_links o ON o.id=j.link_id WHERE o.project_id=p.id AND j.dispatched_ms IS NOT NULL AND j.state IN ('running','uncertain')) AS open_writes FROM hubspot_project_bindings b JOIN hubspot_project_links hl ON hl.id=b.project_link_id AND hl.connection_id=b.connection_id AND hl.client_id=b.client_id AND hl.binding_model='shared' JOIN projects p ON p.id=b.project_id AND p.client_id=b.client_id AND p.deleted_at IS NULL WHERE b.project_link_id=? ORDER BY b.project_id",
  /** The Tickets of the projects linked to one HubSpot Project, and every ID each answers to (merged ones included). */
  P96: "SELECT o.id,o.external_object_id,o.project_id,o.language_project_id,o.sync_state,o.intake_flags_json,JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.subject')) AS subject,JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.hs_pipeline_stage')) AS stage_id,JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.aigc_language')) AS language,COALESCE(o.external_due_date,JSON_UNQUOTE(JSON_EXTRACT(o.raw_snapshot_json,'$.properties.target_completion_date'))) AS due_date FROM hubspot_object_links o JOIN hubspot_project_bindings b ON b.project_id=o.project_id WHERE b.project_link_id=? AND o.external_object_id IS NOT NULL ORDER BY o.id",
  P97: "SELECT a.link_id,a.external_object_id FROM hubspot_object_aliases a JOIN hubspot_object_links o ON o.id=a.link_id JOIN hubspot_project_bindings b ON b.project_id=o.project_id WHERE b.project_link_id=?",
  /** HubSpot Projects an AIGC project of one customer could be linked to: that customer's shared ones, and unlinked ones
   * still open in HubSpot (whose company the caller then checks). */
  P98: candidateRows + " AND (?='' OR l.external_project_id=? OR LOCATE(?," + projectName + ")>0) ORDER BY (l.binding_model='shared') DESC,l.remote_modified_ms DESC,l.id LIMIT 300 OFFSET ?",
  /** The same, for a typed Project ID (design §11.3): that Project and no other, whatever the names of the rest contain. */
  // By the unique key of (connection, Project ID), as P01 reads it.
  P110: candidateRows + " AND l.__uq_external=UNHEX(SHA2(CAST(JSON_ARRAY(?,?) AS CHAR CHARACTER SET utf8mb4),256)) LIMIT 1",
  // Round 7A, Codex reviews 3–4 (N02): who owns these Ticket IDs, by any ID the Ticket answers to: an AIGC project or
  // request, and whether that project is linked many-to-one. P113: the creates of such projects that are still being
  // confirmed, with what each has been told of its Ticket (as P100) and whether it was sent. P115 (Codex reviews 5–6):
  // for each of these IDs, the Ticket link that holds it as an alias, whose it is (project or request), its own ID and
  // every alias it has: the same Ticket by all the IDs AIGC recorded for it.
  P112: "SELECT t.ticket_id AS external_object_id,o.project_id,o.request_id,EXISTS (SELECT 1 FROM hubspot_project_bindings b WHERE b.project_id=o.project_id) AS bound FROM JSON_TABLE(?,'$[*]' COLUMNS (ticket_id VARCHAR(255) PATH '$')) t JOIN hubspot_object_aliases a ON a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,'ticket',t.ticket_id) AS CHAR CHARACTER SET utf8mb4),256)) JOIN hubspot_object_links o ON o.id=a.link_id WHERE o.project_id IS NOT NULL OR o.request_id IS NOT NULL",
  P113: "SELECT j.remote_object_id,j.dispatched_ms,o.conflict_snapshot_json,o.project_id FROM hubspot_sync_jobs j JOIN hubspot_object_links o ON o.id=j.link_id JOIN hubspot_project_bindings b ON b.project_id=o.project_id WHERE o.connection_id=? AND j.operation='create' AND j.state IN ('running','uncertain')",
  P115: "SELECT t.ticket_id AS claimed_id,o.id AS link_id,o.project_id,o.request_id,o.external_object_id,b.external_object_id AS alias_id FROM JSON_TABLE(?,'$[*]' COLUMNS (ticket_id VARCHAR(255) PATH '$')) t JOIN hubspot_object_aliases a ON a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,'ticket',t.ticket_id) AS CHAR CHARACTER SET utf8mb4),256)) JOIN hubspot_object_links o ON o.id=a.link_id LEFT JOIN hubspot_object_aliases b ON b.link_id=o.id",
  /** The creates that are still being confirmed (P43, for a whole list at once): the Ticket ID HubSpot returned to each,
   * what was read back of that Ticket and kept for the review (the Ticket's own ID and the IDs merged into it can differ
   * from the one returned), and whether the create is of a project linked to the given HubSpot Project (`here`). */
  P100: "SELECT j.remote_object_id,o.conflict_snapshot_json,EXISTS (SELECT 1 FROM hubspot_project_bindings b WHERE b.project_id=o.project_id AND b.project_link_id=?) AS here FROM hubspot_sync_jobs j JOIN hubspot_object_links o ON o.id=j.link_id WHERE j.operation='create' AND j.state IN ('running','uncertain')",
  /** Of a list of Ticket IDs (a JSON array), the ones that are a Ticket of an AIGC project or request, by any ID the Ticket
   * answers to. A Ticket only recorded from HubSpot (no project, no request) belongs to nobody yet and is not returned. */
  P101: "SELECT t.ticket_id AS external_object_id,o.project_id FROM JSON_TABLE(?,'$[*]' COLUMNS (ticket_id VARCHAR(255) PATH '$')) t JOIN hubspot_object_aliases a ON a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,'ticket',t.ticket_id) AS CHAR CHARACTER SET utf8mb4),256)) JOIN hubspot_object_links o ON o.id=a.link_id WHERE o.project_id IS NOT NULL OR o.request_id IS NOT NULL",
  /** A create, of any project of this connection, that was sent and whose Ticket is not known yet. A Ticket nobody owns
   * that is seen under a HubSpot Project meanwhile may be that one, whichever project the create is for: HubSpot is not
   * asked whose it is, so until the create is settled such a Ticket is neither named, set aside nor taken as baseline. */
  P102: "SELECT j.sequence_no FROM hubspot_sync_jobs j JOIN hubspot_object_links o ON o.id=j.link_id WHERE o.connection_id=? AND j.operation='create' AND j.dispatched_ms IS NOT NULL AND j.remote_object_id IS NULL AND j.state IN ('running','uncertain') LIMIT 1",
  P99: "SELECT c.id,c.name FROM clients c WHERE c.id=? AND c.status<>'Disabled' AND c.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d WHERE d.scope_id=CONCAT('customer:',c.id))",
  /** Known Projects that are read again each run. A recycled row is read only while something can resume it. */
  P80: "SELECT id,external_project_id FROM hubspot_project_links WHERE connection_id=? AND id>? AND external_project_id IS NOT NULL AND (sync_state<>'paused_recycled' OR request_id IS NOT NULL OR project_id IS NOT NULL OR binding_model='shared') ORDER BY id LIMIT 50",
  P15: "SELECT id FROM hubspot_object_links WHERE binding_mode='aigc_origin' AND request_id IS NULL AND language_project_id=? ORDER BY id FOR UPDATE",
  P16: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND project_id IS NOT NULL AND external_project_id IS NOT NULL ORDER BY id LIMIT 200",
  P17: "SELECT lp.id FROM language_projects lp WHERE lp.project_id=? AND lp.status NOT IN ('已终止','已暂停','已交付','已归档','待分配','待补充资料') AND NOT EXISTS (SELECT 1 FROM hubspot_object_links l WHERE l.project_id=lp.project_id AND (l.language_project_id=lp.id OR l.language_project_id IS NULL)) ORDER BY lp.id LIMIT 20",
  P18: "UPDATE hubspot_project_links SET op_state='running',op_lease_owner=?,op_lease_until_ms=?,op_attempts=op_attempts+1 WHERE id=? AND op_state IN ('pending','retry') AND op_next_ms<=? AND op_dispatched_ms IS NULL",
  P19: "UPDATE hubspot_project_links SET op_dispatched_ms=? WHERE id=? AND op_state='running' AND op_lease_owner=? AND op_lease_until_ms>? AND op_dispatched_ms IS NULL",
  P20: "UPDATE hubspot_project_links SET op_state=?,op_result_code=?,op_next_ms=?,op_lease_owner=NULL,op_lease_until_ms=NULL WHERE id=? AND op_state='running' AND op_lease_owner=?",
  P21: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND ((op_state IN ('pending','retry') AND op_next_ms<=?) OR (op_state='running' AND op_lease_until_ms<=?) OR (op_state='uncertain' AND op_next_ms<=?)) ORDER BY op_next_ms,id LIMIT 10",
  P21R: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND ((op_state='running' AND op_lease_until_ms<=?) OR (op_state='uncertain' AND op_next_ms<=?)) ORDER BY op_next_ms,id LIMIT 10",
  P22: "UPDATE hubspot_project_links SET op_state=IF(op_dispatched_ms IS NULL,'retry','uncertain'),op_result_code=IF(op_dispatched_ms IS NULL,'LEASE_EXPIRED','REMOTE_OUTCOME_UNKNOWN'),op_lease_owner=NULL,op_lease_until_ms=NULL WHERE id=? AND op_state='running' AND op_lease_until_ms<=?",
  P23: "UPDATE hubspot_project_links SET complete_requested_by=NULL,complete_request_json=NULL,op=?,op_state='pending',op_payload_json=?,op_attempts=0,op_next_ms=?,op_dispatched_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=? AND (op IS NULL OR (complete_requested_by IS NULL AND op_state='applied') OR (complete_requested_by IS NULL AND op_state='blocked' AND op_dispatched_ms IS NULL AND op_result_code IN ('COMPLETION_CHANGED','PREFLIGHT_READ_FAILED')))",
  P24: "UPDATE hubspot_project_links SET external_project_id=?,sync_state=?,raw_snapshot_json=?,inbound_sync_hash=?,last_outbound_hash=?,remote_modified_ms=?,revision=revision+1 WHERE id=? AND revision=?",
  P25: "UPDATE hubspot_project_links SET op_state=?,op_result_code=? WHERE id=? AND op_state='uncertain' AND op_dispatched_ms=?",
  P26: "SELECT d.id FROM deseret_project_links d JOIN projects p ON p.id=d.id JOIN clients cl ON cl.id=p.client_id AND cl.deleted_at IS NULL AND cl.status<>'Disabled' WHERE JSON_UNQUOTE(JSON_EXTRACT(d.state_json,'$.intake')) COLLATE utf8mb4_0900_bin='accepted' AND p.deleted_at IS NULL AND p.status NOT IN ('已暂停','已终止') AND NOT EXISTS (SELECT 1 FROM hubspot_project_links h WHERE h.project_id=p.id) ORDER BY d.id LIMIT 20",
  P27: "SELECT id FROM hubspot_project_links WHERE connection_id=? AND (project_id IS NOT NULL OR binding_model='shared') AND JSON_CONTAINS(JSON_EXTRACT(raw_snapshot_json,'$.ticketIds'),JSON_QUOTE(?)) LIMIT 1",
  P28: "DELETE FROM hubspot_project_links WHERE id=? AND revision=? AND external_project_id IS NULL",
  P29: "SELECT lp.*,v.name AS video_name,v.duration_seconds,v.aspect_ratio FROM language_projects lp LEFT JOIN project_videos v ON v.id=lp.video_id WHERE lp.id=? AND lp.project_id=? FOR UPDATE",
  P30: "SELECT status FROM language_projects WHERE project_id=? AND status<>'已终止'",
  P31: "SELECT l.id FROM hubspot_object_aliases a JOIN hubspot_object_links l ON l.id=a.link_id WHERE a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,'ticket',?) AS CHAR CHARACTER SET utf8mb4),256)) AND (l.request_id IS NOT NULL OR l.project_id IS NOT NULL) LIMIT 1",
  P32: "SELECT external_object_id FROM hubspot_object_links WHERE project_id=? AND external_object_id IS NOT NULL",
  P33: "UPDATE hubspot_project_links SET complete_requested_by=NULL,complete_request_json=NULL,client_id=NULL,request_id=NULL,project_id=NULL,sync_state='paused_recycled',raw_snapshot_json=JSON_OBJECT('id',external_project_id,'deletedAt',?),conflict_snapshot_json=NULL,client_source=NULL,confirmed_company_id=NULL,planned_due_date=NULL,intake_flags_json='[]',released_ticket_ids='[]',inbound_sync_hash=NULL,last_outbound_hash=NULL,remote_modified_ms=NULL,base_request_revision=NULL,base_plan_version=NULL,op=NULL,op_state=NULL,op_payload_json=NULL,op_attempts=0,op_next_ms=NULL,op_lease_owner=NULL,op_lease_until_ms=NULL,op_dispatched_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=?",
  P34: "UPDATE hubspot_project_links SET released_ticket_ids=?,revision=revision+1 WHERE id=? AND revision=?",
  P35: "SELECT DISTINCT pl.* FROM hubspot_project_links pl JOIN language_projects lp ON lp.project_id=pl.project_id WHERE pl.connection_id=? AND pl.id>? AND pl.external_project_id IS NOT NULL AND pl.sync_state='synced' AND (pl.complete_requested_by IS NULL OR pl.op_state='blocked') AND lp.status NOT IN ('已终止','已暂停','已交付','已归档','待分配','待补充资料') AND NOT EXISTS (SELECT 1 FROM hubspot_object_links l WHERE l.project_id=lp.project_id AND (l.language_project_id=lp.id OR l.language_project_id IS NULL)) ORDER BY pl.id LIMIT 50",
  P36: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND project_id IS NOT NULL AND external_project_id IS NOT NULL AND id>? ORDER BY id LIMIT 100",
  P37: "UPDATE hubspot_project_links SET op_state='pending',op_result_code=NULL,op_next_ms=? WHERE id=? AND op='project_create' AND op_state='blocked' AND op_dispatched_ms IS NULL AND sync_state='outbox_pending' AND op_next_ms<=? AND op_result_code IN ('CREATE_OWNER_UNMAPPED','PREFLIGHT_READ_FAILED')",
  P38: "UPDATE hubspot_project_links SET op_next_ms=? WHERE id=? AND op_state='uncertain'",
  P39: "UPDATE hubspot_project_links SET op_state='blocked',op_result_code='POLICY_REVIEW_REQUIRED',op_lease_owner=NULL,op_lease_until_ms=NULL WHERE connection_id=? AND op_state IN ('pending','retry','running') AND op_dispatched_ms IS NULL",
  P40: "UPDATE hubspot_project_links SET intake_flags_json=?,sync_state=?,conflict_snapshot_json=?,base_request_revision=?,base_plan_version=?,revision=revision+1 WHERE id=? AND revision=?",
  P41: "UPDATE hubspot_project_links SET complete_requested_by=NULL,complete_request_json=NULL,op=NULL,op_state=NULL,op_payload_json=NULL,op_attempts=0,op_next_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=? AND op_state='blocked' AND op_dispatched_ms IS NULL",
  /** Task Ticket dispatch marker (as J08) that also records the exact target (Primary company and HubSpot Project). */
  P42: "UPDATE hubspot_sync_jobs SET dispatched_ms=?,remote_object_id=?,payload_json=JSON_SET(payload_json,'$.target',CAST(? AS JSON)) WHERE sequence_no=? AND state='running' AND lease_owner=? AND lease_until_ms>? AND dispatched_ms IS NULL",
  /** Create jobs holding this returned Ticket ID whose outcome is still open: the ID belongs to that create. */
  P43: "SELECT sequence_no FROM hubspot_sync_jobs WHERE operation='create' AND remote_object_id=? AND state IN ('running','uncertain')",
  /** Open create job of a task link: S4 never completes around it. */
  P44: "SELECT sequence_no FROM hubspot_sync_jobs WHERE link_id=? AND operation='create' AND state IN ('pending','retry','running','uncertain') LIMIT 1",
  /** UAT guard: a job outside the write allowlist waits, recoverably, instead of being claimed. */
  P45: "UPDATE hubspot_sync_jobs SET state=IF(state='running','retry',state),lease_owner=NULL,lease_until_ms=NULL,next_ms=?,result_code='WRITE_SCOPE_EXCLUDED' WHERE sequence_no=? AND dispatched_ms IS NULL AND (state IN ('pending','retry') OR (state='running' AND lease_until_ms<=?))",
  /** The ID a Project create POST returned, kept with its dispatch: reconciliation only ever claims that ID. */
  P48: "UPDATE hubspot_project_links SET op_payload_json=JSON_SET(COALESCE(op_payload_json,'{}'),'$.resultId',?) WHERE id=? AND op_dispatched_ms=?",
  /** Every Ticket ID (primary and merged aliases) already bound to a link of this AIGC project. */
  P49: "SELECT a.external_object_id FROM hubspot_object_aliases a JOIN hubspot_object_links l ON l.id=a.link_id WHERE l.project_id=?",
  /** UAT guard: a Project op outside the write allowlist waits, recoverably, before it is claimed. */
  P47: "UPDATE hubspot_project_links SET op_next_ms=?,op_result_code='WRITE_SCOPE_EXCLUDED' WHERE id=? AND op_state IN ('pending','retry') AND op_dispatched_ms IS NULL",
  /** UAT guard: the Deseret candidate query for one allowlisted project (P26 without the shared window). */
  P46: "SELECT d.id FROM deseret_project_links d JOIN projects p ON p.id=d.id JOIN clients cl ON cl.id=p.client_id AND cl.deleted_at IS NULL AND cl.status<>'Disabled' WHERE JSON_UNQUOTE(JSON_EXTRACT(d.state_json,'$.intake')) COLLATE utf8mb4_0900_bin='accepted' AND p.deleted_at IS NULL AND p.status NOT IN ('已暂停','已终止') AND NOT EXISTS (SELECT 1 FROM hubspot_project_links h WHERE h.project_id=p.id) AND p.id=?",
  /** Plan v2 §7: a staged Project completed in AIGC (customer, planned due date) becomes a synced request link. */
  P50: "UPDATE hubspot_project_links SET client_id=?,request_id=?,raw_snapshot_json=?,intake_flags_json=?,inbound_sync_hash=?,remote_modified_ms=?,client_source=?,confirmed_company_id=?,planned_due_date=?,base_request_revision=?,base_plan_version=?,sync_state='synced',conflict_snapshot_json=NULL,revision=revision+1 WHERE id=? AND revision=? AND sync_state='staging' AND request_id IS NULL AND project_id IS NULL",
  /** Plan v3 §3.2: the company settings of the current connection (customer mappings and shared companies). */
  P51: "SELECT m.company_id,m.kind,m.client_id,m.outbound_primary,m.company_name,m.source,m.revision FROM hubspot_company_clients m JOIN hubspot_connections k ON k.id=m.connection_id AND k.singleton=1 ORDER BY m.company_id",
  P52: "SELECT * FROM hubspot_company_clients WHERE company_id=? FOR UPDATE",
  P53: "INSERT INTO hubspot_company_clients(company_id,connection_id,kind,client_id,outbound_primary,company_name,source,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
  /** One outbound primary per customer: the chosen company becomes it, any previous one is cleared. */
  P54: "UPDATE hubspot_company_clients SET outbound_primary=IF(company_id=?,1,0),revision=revision+1 WHERE client_id=? AND (outbound_primary=1 OR company_id=?)",
  /** Permanent customer deletion removes the customer's stored company mappings. */
  P55: "DELETE FROM hubspot_company_clients WHERE client_id=?",
  P57: "UPDATE hubspot_company_clients SET kind=?,client_id=?,outbound_primary=?,updated_by=?,updated_at=?,company_name=COALESCE(?,company_name),revision=revision+1 WHERE company_id=? AND revision=?",
  P58: "SELECT * FROM hubspot_company_clients WHERE client_id=? AND kind='customer' ORDER BY company_id FOR UPDATE",
  P59: "DELETE FROM hubspot_company_clients WHERE company_id=? AND revision=?",
  /** Plan v3 §3.3: the company a Project was taken in for through the mapping (a person's confirmation is kept as written). */
  P56: "UPDATE hubspot_project_links SET client_source=COALESCE(client_source,'mapping'),confirmed_company_id=? WHERE id=? AND confirmed_company_id IS NULL",
  /** Plan v3 §2.3: a reviewed company change accepted for the same customer becomes the link's confirmed company. */
  P60: "UPDATE hubspot_project_links SET confirmed_company_id=?,client_source='mapping',intake_flags_json=?,sync_state=?,conflict_snapshot_json=?,revision=revision+1 WHERE id=? AND revision=? AND sync_state='pending_review'",
  /** Plan v3 §2.3: a request not yet accepted moves to the customer of its new company. */
  P61: "UPDATE hubspot_project_links SET client_id=?,confirmed_company_id=?,client_source=?,intake_flags_json=?,sync_state=?,conflict_snapshot_json=?,base_request_revision=?,revision=revision+1 WHERE id=? AND revision=? AND sync_state='pending_review' AND project_id IS NULL",
  /** Plan v3 review blocker 1: links taken in before 0018 record the company they belong to, once, so a later settings change
   * never silently moves or stops them (they go to review instead). */
  P63: "SELECT id,client_id,raw_snapshot_json FROM hubspot_project_links WHERE connection_id=? AND origin='hubspot' AND confirmed_company_id IS NULL AND client_id IS NOT NULL AND (request_id IS NOT NULL OR project_id IS NOT NULL) ORDER BY id FOR UPDATE",
  P64: "UPDATE hubspot_project_links SET confirmed_company_id=?,client_source=COALESCE(client_source,'mapping') WHERE id=? AND confirmed_company_id IS NULL",
  /** Linked Tickets of a project with the company they carry, for an accepted company change (plan v3 review finding 2). */
  P65: "SELECT external_object_id,raw_snapshot_json FROM hubspot_object_links WHERE project_id=? AND external_object_id IS NOT NULL ORDER BY external_object_id",
  P62: "UPDATE project_requests SET client_id=?,sales_email=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND status='submitted' AND NULLIF(project_id,'') IS NULL AND deleted_at IS NULL",
  B10: "INSERT INTO project_request_revisions(id,request_id,revision_number,title,title_zh,title_en,language_codes,videos_json,requirements,due_date,submitted_by,change_notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'hubspot:project',?,?)",
} as const;
