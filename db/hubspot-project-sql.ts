/** Fixed statement texts for Project links. Kept apart from the 0014 registry, whose coverage is asserted statement by statement. */
/** An unlinked Project with nothing left to do in AIGC: cancelled or completed in HubSpot, archived, or gone (the Project
 * itself answered "not found"). The link is kept; it is only left out of the queue. Mirrors stagedProjectClosed(). */
const closedInHubSpot = "(JSON_CONTAINS(intake_flags_json,'\"external_cancelled\"') OR JSON_CONTAINS(intake_flags_json,'\"external_completed\"') OR JSON_CONTAINS(intake_flags_json,'\"remote_project_missing\"') OR IFNULL(JSON_CONTAINS(raw_snapshot_json,'true','$.archived'),0)=1)";
const waitingQueue = "connection_id=? AND client_id IS NULL AND request_id IS NULL AND project_id IS NULL AND sync_state IN ('staging','pending_review') AND NOT " + closedInHubSpot;
const dismissedQueue = "connection_id=? AND client_id IS NULL AND request_id IS NULL AND project_id IS NULL AND sync_state='history_only' AND JSON_CONTAINS(intake_flags_json,'\"dismissed_in_aigc\"')";
export const hubspotProjectSql = {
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
  P15: "SELECT id FROM hubspot_object_links WHERE binding_mode='aigc_origin' AND request_id IS NULL AND language_project_id=? ORDER BY id FOR UPDATE",
  P16: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND project_id IS NOT NULL AND external_project_id IS NOT NULL ORDER BY id LIMIT 200",
  P17: "SELECT lp.id FROM language_projects lp WHERE lp.project_id=? AND lp.status NOT IN ('已终止','已暂停','已交付','已归档','待分配','待补充资料') AND NOT EXISTS (SELECT 1 FROM hubspot_object_links l WHERE l.project_id=lp.project_id AND (l.language_project_id=lp.id OR l.language_project_id IS NULL)) ORDER BY lp.id LIMIT 20",
  P18: "UPDATE hubspot_project_links SET op_state='running',op_lease_owner=?,op_lease_until_ms=?,op_attempts=op_attempts+1 WHERE id=? AND op_state IN ('pending','retry') AND op_next_ms<=? AND op_dispatched_ms IS NULL",
  P19: "UPDATE hubspot_project_links SET op_dispatched_ms=? WHERE id=? AND op_state='running' AND op_lease_owner=? AND op_lease_until_ms>? AND op_dispatched_ms IS NULL",
  P20: "UPDATE hubspot_project_links SET op_state=?,op_result_code=?,op_next_ms=?,op_lease_owner=NULL,op_lease_until_ms=NULL WHERE id=? AND op_state='running' AND op_lease_owner=?",
  P21: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND ((op_state IN ('pending','retry') AND op_next_ms<=?) OR (op_state='running' AND op_lease_until_ms<=?) OR (op_state='uncertain' AND op_next_ms<=?)) ORDER BY op_next_ms,id LIMIT 10",
  P21R: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND ((op_state='running' AND op_lease_until_ms<=?) OR (op_state='uncertain' AND op_next_ms<=?)) ORDER BY op_next_ms,id LIMIT 10",
  P22: "UPDATE hubspot_project_links SET op_state=IF(op_dispatched_ms IS NULL,'retry','uncertain'),op_result_code=IF(op_dispatched_ms IS NULL,'LEASE_EXPIRED','REMOTE_OUTCOME_UNKNOWN'),op_lease_owner=NULL,op_lease_until_ms=NULL WHERE id=? AND op_state='running' AND op_lease_until_ms<=?",
  P23: "UPDATE hubspot_project_links SET op=?,op_state='pending',op_payload_json=?,op_attempts=0,op_next_ms=?,op_dispatched_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=? AND (op IS NULL OR op_state='applied' OR (op_state='blocked' AND op_dispatched_ms IS NULL AND op_result_code IN ('COMPLETION_CHANGED','PREFLIGHT_READ_FAILED')))",
  P24: "UPDATE hubspot_project_links SET external_project_id=?,sync_state=?,raw_snapshot_json=?,inbound_sync_hash=?,last_outbound_hash=?,remote_modified_ms=?,revision=revision+1 WHERE id=? AND revision=?",
  P25: "UPDATE hubspot_project_links SET op_state=?,op_result_code=? WHERE id=? AND op_state='uncertain' AND op_dispatched_ms=?",
  P26: "SELECT d.id FROM deseret_project_links d JOIN projects p ON p.id=d.id JOIN clients cl ON cl.id=p.client_id AND cl.deleted_at IS NULL AND cl.status<>'Disabled' WHERE JSON_UNQUOTE(JSON_EXTRACT(d.state_json,'$.intake')) COLLATE utf8mb4_0900_bin='accepted' AND p.deleted_at IS NULL AND p.status NOT IN ('已暂停','已终止') AND NOT EXISTS (SELECT 1 FROM hubspot_project_links h WHERE h.project_id=p.id) ORDER BY d.id LIMIT 20",
  P27: "SELECT id FROM hubspot_project_links WHERE connection_id=? AND project_id IS NOT NULL AND JSON_CONTAINS(JSON_EXTRACT(raw_snapshot_json,'$.ticketIds'),JSON_QUOTE(?)) LIMIT 1",
  P28: "DELETE FROM hubspot_project_links WHERE id=? AND revision=? AND external_project_id IS NULL",
  P29: "SELECT lp.*,v.name AS video_name,v.duration_seconds,v.aspect_ratio FROM language_projects lp LEFT JOIN project_videos v ON v.id=lp.video_id WHERE lp.id=? AND lp.project_id=? FOR UPDATE",
  P30: "SELECT status FROM language_projects WHERE project_id=? AND status<>'已终止'",
  P31: "SELECT l.id FROM hubspot_object_aliases a JOIN hubspot_object_links l ON l.id=a.link_id WHERE a.__uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,'ticket',?) AS CHAR CHARACTER SET utf8mb4),256)) AND (l.request_id IS NOT NULL OR l.project_id IS NOT NULL) LIMIT 1",
  P32: "SELECT external_object_id FROM hubspot_object_links WHERE project_id=? AND external_object_id IS NOT NULL",
  P33: "UPDATE hubspot_project_links SET client_id=NULL,request_id=NULL,project_id=NULL,sync_state='paused_recycled',raw_snapshot_json=JSON_OBJECT('id',external_project_id,'deletedAt',?),conflict_snapshot_json=NULL,client_source=NULL,confirmed_company_id=NULL,planned_due_date=NULL,intake_flags_json='[]',released_ticket_ids='[]',inbound_sync_hash=NULL,last_outbound_hash=NULL,remote_modified_ms=NULL,base_request_revision=NULL,base_plan_version=NULL,op=NULL,op_state=NULL,op_payload_json=NULL,op_attempts=0,op_next_ms=NULL,op_lease_owner=NULL,op_lease_until_ms=NULL,op_dispatched_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=?",
  P34: "UPDATE hubspot_project_links SET released_ticket_ids=?,revision=revision+1 WHERE id=? AND revision=?",
  P35: "SELECT DISTINCT pl.* FROM hubspot_project_links pl JOIN language_projects lp ON lp.project_id=pl.project_id WHERE pl.connection_id=? AND pl.id>? AND pl.external_project_id IS NOT NULL AND pl.sync_state='synced' AND lp.status NOT IN ('已终止','已暂停','已交付','已归档','待分配','待补充资料') AND NOT EXISTS (SELECT 1 FROM hubspot_object_links l WHERE l.project_id=lp.project_id AND (l.language_project_id=lp.id OR l.language_project_id IS NULL)) ORDER BY pl.id LIMIT 50",
  P36: "SELECT * FROM hubspot_project_links WHERE connection_id=? AND project_id IS NOT NULL AND external_project_id IS NOT NULL AND id>? ORDER BY id LIMIT 100",
  P37: "UPDATE hubspot_project_links SET op_state='pending',op_result_code=NULL,op_next_ms=? WHERE id=? AND op='project_create' AND op_state='blocked' AND op_dispatched_ms IS NULL AND sync_state='outbox_pending' AND op_next_ms<=? AND op_result_code IN ('CREATE_OWNER_UNMAPPED','PREFLIGHT_READ_FAILED')",
  P38: "UPDATE hubspot_project_links SET op_next_ms=? WHERE id=? AND op_state='uncertain'",
  P39: "UPDATE hubspot_project_links SET op_state='blocked',op_result_code='POLICY_REVIEW_REQUIRED',op_lease_owner=NULL,op_lease_until_ms=NULL WHERE connection_id=? AND op_state IN ('pending','retry','running') AND op_dispatched_ms IS NULL",
  P40: "UPDATE hubspot_project_links SET intake_flags_json=?,sync_state=?,conflict_snapshot_json=?,base_request_revision=?,base_plan_version=?,revision=revision+1 WHERE id=? AND revision=?",
  P41: "UPDATE hubspot_project_links SET op=NULL,op_state=NULL,op_payload_json=NULL,op_attempts=0,op_next_ms=NULL,op_result_code=NULL,revision=revision+1 WHERE id=? AND revision=? AND op_state='blocked' AND op_dispatched_ms IS NULL",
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
