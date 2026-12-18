/** Shared wire contract. Stage IDs and property names are case-sensitive. */
export const hubspotStageIds = {
  Draft: "4324594375", "Not Started": "4243065534", "In Progress": "4243065535",
  "Internal Review": "4243065536", "Ready for Delivery": "4243065537", "Client Review": "4243065538",
  Rework: "4247902939", "On Hold": "4243065540", Completed: "4243065539",
} as const;

export type HubSpotStage = keyof typeof hubspotStageIds;

/** D-SYNC-1 (spec §9.2): the AIGC Project pipeline, measured read-only on 2026-12-07. */
export const hubspotProjectPipelineId = "139663aa-09ee-418e-b67d-c8cfcd3e5ce3";
export const hubspotProjectStageIds = {
  Planning: "acc364b5-d367-49f4-a957-cc4fbf7e8e4b", Execution: "c51bb66c-8141-44ef-82ec-703ae9c3a19f",
  Review: "6480a063-31a5-4beb-bce8-12e2edb48f83", Completed: "d742ec1d-2e4d-4e7f-81e7-d33314c0074e",
  "On Hold": "f70c1fd3-a302-4ee2-be4f-33dc703631e7", Cancelled: "7cb8b001-0085-44a7-9ff1-9540614e98f0",
} as const;
export type HubSpotProjectStage = keyof typeof hubspotProjectStageIds;
export function hubspotProjectStageName(id: unknown): HubSpotProjectStage | null {
  for (const [stage, value] of Object.entries(hubspotProjectStageIds)) if (value === id) return stage as HubSpotProjectStage;
  return null;
}
/** Association type IDs (HUBSPOT_DEFINED) used by the Project intake and AIGC-created Tickets. */
export const hubspotAssociationTypes = {ticketToProject: 1241, projectToTicket: 1240, projectToDeal: 1238, projectToCompany: 1236, projectPrimaryCompany: 1299} as const;
export const hubspotProjectPropertyNames = [
  "hs_name","hs_pipeline","hs_pipeline_stage","hs_target_due_date","hs_start_date","hs_description","hubspot_owner_id",
  "language","business_line","aigc_service_type","actual_completion_date",
] as const;
/** Business lines whose Projects belong to AIGC intake (spec §9.3 item 4). */
export const hubspotProjectBusinessLines: ReadonlySet<string> = new Set(["AIGC","AEO / GEO"]);
/** A HubSpot Project whose association list is too long (over 1000 before filtering), or whose shared snapshot was
 * only partially readable. Cleared by the next complete read. While it is set, what the ledger knows of the Project
 * (its company, its Tickets) may be out of date. */
export const hubspotTicketOverflowFlag = "remote_ticket_overflow";
/** Review reasons on a HubSpot Project link that stay until a person resolves them; stage and admission flags are worked out
 * again on every read. The one list: the sync, the review actions and the removal of a link all read it from here. */
export const hubspotProjectReviewFlags: ReadonlySet<string> = new Set(["legacy_ticket_intake","remote_changed_after_acceptance","remote_changed_after_planning",
  "ownership_changed","external_stage_changed","local_request_missing","task_added_after_completion"]);
export function hubspotStageName(id: unknown): HubSpotStage | null {
  for (const [stage, value] of Object.entries(hubspotStageIds)) if (value === id) return stage as HubSpotStage;
  return null;
}
const closeSources: ReadonlySet<string> = new Set(["Not Started", "In Progress", "Ready for Delivery", "Client Review"]);
export const canCloseHubSpotStage = (id: unknown) => closeSources.has(hubspotStageName(id) ?? "");

export const hubspotLanguages = {
  English: "en-US", "Chinese - Mandarin": "zh-CN", "Chinese - Cantonese": "yue-HK",
  Japanese: "ja-JP", Korean: "ko-KR", Malay: "ms-MY", Indonesian: "id-ID", Vietnamese: "vi-VN",
  "Filipino / Tagalog": null, Burmese: null, Khmer: null, Lao: null, Thai: "th-TH",
  Spanish: "es-ES", French: "fr-FR", German: "de-DE", Portuguese: "pt-BR", Italian: "it-IT",
  Dutch: null, Polish: null, Russian: null, Arabic: "ar-SA", Hindi: "hi-IN", Turkish: null, Other: null,
} as const;
const assumedRegions = new Set(["English", "Spanish", "Arabic", "Portuguese"]);
/** Tasks created before Arabic mapped to ar-SA used the region-less "ar" code; they still satisfy an Arabic ticket. */
export const sameHubSpotLanguage = (taskCode: unknown, code: string | null) =>
  code != null && (taskCode === code || (code === "ar-SA" && taskCode === "ar"));
export function mapHubSpotLanguage(source: unknown) {
  const code = typeof source === "string" && Object.hasOwn(hubspotLanguages, source)
    ? hubspotLanguages[source as keyof typeof hubspotLanguages] : null;
  const flag = !code ? "unmapped_language" : assumedRegions.has(String(source)) ? "default_region_assumed" : null;
  return {code, flag} as const;
}
/** The Project `language` property (0-970) uses its own option values, e.g. "Mandarin Chinese" rather than the Ticket's
 * "Chinese - Mandarin". Options without an AIGC production language map to null (unmapped, decided by the PM at acceptance). */
export const hubspotProjectLanguages: Readonly<Record<string,string|null>> = {
  English: "en-US", "Mandarin Chinese": "zh-CN", Cantonese: "yue-HK", Japanese: "ja-JP", Korean: "ko-KR", Malay: "ms-MY",
  Indonesian: "id-ID", Vietnamese: "vi-VN", Thai: "th-TH", Spanish: "es-ES", French: "fr-FR", German: "de-DE",
  Portuguese: "pt-BR", Italian: "it-IT", Arabic: "ar-SA", Hindi: "hi-IN",
  Tagalog: null, Khmer: null, Burmese: null, Lao: null, Bengali: null, Tamil: null, Dutch: null, Polish: null, Russian: null,
  Ukrainian: null, Romanian: null, Hungarian: null, Greek: null, Swedish: null, Norwegian: null, Danish: null, Finnish: null,
  Hebrew: null, Persian: null, Turkish: null, Other: null,
};
/** Project language option → AIGC code. "Not applicable" carries no language; Ticket-style names are accepted as a fallback. */
export function mapHubSpotProjectLanguage(source: unknown) {
  if (source === "Not applicable") return {code: null, flag: null} as const;
  if (typeof source !== "string" || !Object.hasOwn(hubspotProjectLanguages, source)) return mapHubSpotLanguage(source);
  const code = hubspotProjectLanguages[source];
  const flag = !code ? "unmapped_language" : assumedRegions.has(source) ? "default_region_assumed" : null;
  return {code, flag} as const;
}
export function hubspotLanguageForCode(code: string) {
  if (code === "en-GB") return "English";
  if (code === "es-419") return "Spanish";
  if (code === "ar") return "Arabic";
  return Object.entries(hubspotLanguages).find(([, value]) => value === code)?.[0] ?? null;
}

export const hubspotPropertyNames = [
  "hs_pipeline","hs_pipeline_stage","subject","content","hubspot_owner_id","hs_ticket_priority","service_type",
  "aigc_language","aigc_video_duration","aigc_video_style","planned_video_quantity","aigc_start_date",
  "target_completion_date","actual_completion_date","acceptance_status","acceptance_date","aigc_rework_required",
  "rework_reason","rework_status","rework_notes","hold_reason","rework_count","rework_completion_date",
] as const;
export const reworkReasonZh: Record<string, string> = {
  "Client Requirement Change": "客户需求变更", "Quality Issue": "质量问题", "Content Error": "内容错误",
  "Language / Localization Issue": "语言 / 本地化问题", "Style Mismatch": "风格不符", "Technical Issue": "技术问题", Other: "其他",
};
export const reworkReasons = ["Client Requirement Change","Quality Issue","Content Error","Language / Localization Issue","Style Mismatch","Technical Issue","Other"];
const dateProperties = new Set(["aigc_start_date","target_completion_date","actual_completion_date","acceptance_date","rework_completion_date"]);
export type HubSpotProperties = Readonly<Record<string,unknown>>;
function canonicalValue(key: string, value: unknown) {
  if (value == null || value === "") return value ?? null;
  if (key === "rework_reason" && typeof value === "string") {
    const reasons = new Set(value.split(";"));
    return [...reworkReasons.filter(reason=>reasons.has(reason)), ...[...reasons].filter(reason=>!reworkReasons.includes(reason)).sort()];
  }
  if ((key === "planned_video_quantity" || key === "rework_count") && /^\d+$/.test(String(value))) return BigInt(String(value)).toString();
  if (dateProperties.has(key)) {
    const calendar=/^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(String(value));
    if(calendar && (!Number.isFinite(Date.parse(calendar[1])) || new Date(calendar[1]).toISOString().slice(0,10)!==calendar[1]))return value;
    const time = /^\d{13}$/.test(String(value)) ? Number(value) : /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(String(value)) ? Date.parse(String(value)) : NaN;
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return value;
}

export async function hashHubSpotProperties(props: HubSpotProperties, version:1|2=2): Promise<string> {
  const names=version===1 ? hubspotPropertyNames.filter(k=>k!=="rework_count" && k!=="rework_completion_date") : hubspotPropertyNames;
  const fields = names.map(key=>Object.hasOwn(props, key) ? [key,1,canonicalValue(key,props[key])] : [key,0]);
  const bytes = new TextEncoder().encode(JSON.stringify([version,fields]));
  const digest = await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(digest), byte=>byte.toString(16).padStart(2,"0")).join("");
}
export function describeHubSpotTicket(props: HubSpotProperties) {
  const original = typeof props.content === "string" ? props.content : null;
  if (original?.trim()) return {original,text:original,source:"original_content"} as const;
  const display = (key: string) => {
    const raw = String(props[key] ?? "").trim();
    if (key === "service_type" && raw === "video_generation") return "视频制作";
    return raw || "待核定";
  };
  const fields = [["项目","subject"],["服务","service_type"],["语种","aigc_language"],["时长","aigc_video_duration"],
    ["风格","aigc_video_style"],["片数","planned_video_quantity"],["交期","target_completion_date"]];
  const text = fields.map(([label,key])=>label+"："+display(key)).join("；");
  return {original,text:"[系统按结构化字段拼装] "+text,source:"structured_fallback"} as const;
}

export type HubSpotSyncState = "synced"|"pending_review"|"paused_scope_mismatch"|"outbox_pending"|"error"|"history_only"|"paused_recycled"|"staging";
export type HubSpotMode = "off"|"readonly_poll"|"controlled_bidirectional";
export type HubSpotAction = "sync"|"diff"|"resolve"|"bind"|"reconcile";
export interface HubSpotLinkSummary {
  id:string; ticketId:string|null; requestId:string|null; projectId:string|null; languageProjectId:string|null;
  readonly bindingMode:"auto_intake"|"aigc_origin"|"manual_bind";
  readonly clientId:string|null;
  readonly subject:string|null;
  readonly serviceType:string|null;
  readonly sourceLanguage:string|null;
  readonly duration:string|null;
  readonly style:string|null;
  readonly plannedQuantity:number|null;
  readonly startDate:string|null;
  readonly externalDueDate:string|null;
  readonly holdReason:string|null;
  /** Original semicolon-delimited multi-select value. */
  readonly reworkReason:string|null;
  readonly localRework?:boolean;
  readonly reworkStatus:string|null;
  readonly reworkNotes:string|null;
  readonly acceptanceStatus:string|null;
  readonly acceptanceDate:string|null;
  readonly actualCompletionDate:string|null;
  readonly remoteModifiedMs:number|null;
  stage:HubSpotStage|null; syncState:HubSpotSyncState; flags:string[]; revision:number;
  description:ReturnType<typeof describeHubSpotTicket>; actions:HubSpotAction[];
}
/** Many-to-one Spec §10: a HubSpot Project as the "HubSpot Projects" page lists it. "unlinked": no AIGC project yet;
 * "shared": linked to any number of AIGC projects of one customer; "exclusive": the earlier one-to-one link. After a change
 * of its company that nobody reviewed yet, what HubSpot says (name, stage, company, Tickets) is left out. */
export interface HubSpotLedgerProject {
  readonly sharedTicketsPaused?:true;
  readonly matchedClientId?:string|null;
  readonly closedTicketCount?:number;readonly knownTicketCount?:number;readonly nonAigcCount?:number;
  readonly id:string;readonly externalProjectId:string;readonly name:string|null;readonly stage:HubSpotProjectStage|null;readonly serviceType:string|null;
  readonly dueDate:string|null;readonly ownerEmail:string|null;readonly companyId:string|null;readonly companyName:string|null;
  readonly clientId:string|null;readonly clientName:string|null;readonly binding:"unlinked"|"shared"|"exclusive";readonly aigcCreated:boolean;
  /** AIGC projects linked to it, and how many of them this account manages. `ownBindingCount` is counted for the list
   * and the page of HubSpot Projects only: on a candidate (HubSpotProjectCandidate) it is always 0 and says nothing. */
  readonly bindingCount:number;readonly ownBindingCount:number;readonly ticketCount:number;
  readonly syncState:HubSpotSyncState;readonly flags:string[];readonly revision:number;readonly remoteModifiedMs:number|null;
}
/** A HubSpot Project offered when linking a project of one customer. `needsCompanyConfirmation`: its company is not this
 * customer's by the settings, so the PM confirms it. `blocked`: why it cannot take a project right now (`tickets_unsettled`: a Ticket is
 * being created in HubSpot and is not confirmed yet, so which of the Project's Tickets a first link would leave alone is
 * not known; it can be chosen once that is settled). */
export interface HubSpotProjectCandidate extends HubSpotLedgerProject {readonly needsCompanyConfirmation:boolean;readonly blocked:"on_hold"|"stage"|"tickets_unsettled"|null;
  /** Only for a Project no AIGC project is linked to yet: the Tickets it had at its last sync (at most 50), shown before the
   * first link is confirmed (design §11.4), without the Tickets of AIGC projects and requests, which are only counted
   * (`ticketsElsewhere`). A linked Project's Tickets are on its own page. `baselineDigest` stands for all of the Tickets a
   * first link would leave alone, the ones past the 50 that are named included: the page sends it back with the
   * confirmation, and the server compares it with what HubSpot has then. None is sent while linking is switched off. */
  readonly ticketIds?:string[];readonly ticketsElsewhere?:number;readonly baselineDigest?:string;
  /** 2026-12-18: what each of `ticketIds` is, for the first-link confirmation (hidden where it may not be told). */
  readonly ticketFacts?:Record<string,HubSpotTicketMeta>}
/** A typed HubSpot Project ID (design §11.3), as the page, the candidates and taking a Project in read it: a number
 * HubSpot could have given (no leading zero), of 6 to 38 digits. A shorter number is a word of a name. */
export const hubspotProjectIdPattern=/^[1-9]\d{5,37}$/;
/** Many-to-one Spec §10/§11.7: one HubSpot Project with the AIGC projects this account manages on it. Projects of other
 * PMs are only counted. Tickets: `linked` belong to linked AIGC projects (or are being created for one), `baseline` were
 * there before the first link, `added` appeared afterwards and belong to none, `released` are added ones a PM set aside. */
export interface HubSpotClosePreview {
  revision:number;today:string;projects:number;languages:number;delivered:number;
  linked:number;other:number;linkedOpen:number;otherOpen:number;dueDate:string|null;
  warnings:string[];blocked:string|null;recovery:"reload"|"wait"|"reconcile"|null;
}
export interface HubSpotProjectDetail {
  readonly manualClose?:{state:"ready"|"processing"|"blocked"|"uncertain";reason?:string};
  readonly portalId:string;readonly syncedThroughMs:number|null;
  readonly reviewChanges?:HubSpotProjectLinkSummary["reviewChanges"];
  readonly project:HubSpotLedgerProject;
  readonly bindingModel:"shared"|"exclusive";readonly bindingCount:number;readonly hiddenBindingCount:number;
  readonly visibleBindings:{projectId:string;name:string;status:string;autoTicket:boolean;revision:number;boundAt:string;
    languageCount:number;deliveredCount:number;ticketCount:number;
    /** Tickets of this project exist in HubSpot (they stay there when the project is deleted or terminated). */
    remoteTicketsRemain:boolean;
    /** Language versions a Ticket is due for with automatic Tickets on (design §7.1): shown before the switch is turned on. */
    terminatedOpenTickets:number;ticketCandidates:number;unbindBlocked:"HAS_TICKETS"|"OPEN_WRITES"|null}[];
  /** `elsewhere`: Tickets of AIGC projects that are not linked to this HubSpot Project (counted, never named). `unsettled`:
   * a create was sent and its Ticket is not known yet, so the added Tickets cannot be set aside for now. */
  readonly ticketSummary:{total:number;linked:number;elsewhere:number;baseline:number;added:number;released:number;unsettled:boolean;baselineTicketIds:string[];addedTicketIds:string[]};
  /** Tickets of the AIGC projects this account manages. */
  readonly tickets:{ticketId:string;projectId:string;languageProjectId:string|null;syncState:HubSpotSyncState;
    /** 2026-12-18: what the account's own linked Ticket is (none after a change of company). */
    subject?:string|null;stage?:HubSpotStage|null;language?:string;dueDate?:string}[];
  readonly actions:("bind")[];readonly bindBlocked:string|null;
  /** Round 10 (design §11.12.4), shared Projects only: the AIGC projects of other PMs, read only (at most 200 of
   * `otherBindingTotal`). A server before round 10 sends neither: the page then shows `hiddenBindingCount` as before. */
  readonly otherBindings?:HubSpotOtherBindingSummary[];readonly otherBindingTotal?:number;
  /** Videos of each of the account's own linked projects, by project ID (round 10). */
  readonly videoCounts?:Record<string,number>;
  /** Round 10 (design §11.12.5): the title and stage of a baseline or added Ticket, by the ID the detail names. A Ticket
   * with no local snapshot is not listed; one that may not be shown is `{hidden:true}`. */
  readonly ticketMeta?:Record<string,HubSpotTicketMeta>;
  /** 2026-12-18 (Louie, Codex + Gemini review): a Project not linked yet lists its Tickets that belong to nobody, so the PM
   * can tell what it is before linking (titles in `ticketMeta`). `elsewhere`: Tickets of AIGC projects, only counted;
   * `unsettled`: a create is not settled, so none is named; `incomplete`: HubSpot listed more Tickets than were read. */
  readonly preLink?:{readonly ticketIds:string[];readonly elsewhere:number;readonly unsettled:boolean;readonly incomplete:boolean};
}
/** 2026-12-18 (Louie): the language and due date say which language version a Ticket is for; sent when HubSpot has them. */
export type HubSpotTicketMeta={readonly subject:string|null;readonly stage:HubSpotStage|null;readonly language?:string;readonly dueDate?:string}|{readonly hidden:true};
/** Round 10 (design §11.12.3): one AIGC project linked to a HubSpot Project, as the list's expanded row shows it. */
export interface HubSpotOwnBindingSummary {readonly projectId:string;readonly name:string;readonly status:string;
  readonly videoCount:number;readonly languageCount:number;readonly deliveredCount:number}
/** The project of another PM: read only, with its PM's name (never an e-mail), and nothing about its Tickets. */
export interface HubSpotOtherBindingSummary extends HubSpotOwnBindingSummary {readonly ownerName:string|null}
export interface HubSpotProjectBindingSummaries {readonly linkId:string;readonly mine:HubSpotOwnBindingSummary[];readonly others:HubSpotOtherBindingSummary[];
  /** Projects under a deletion lock: counted, not shown. `total`: the projects shown or cut off (at 200), locked ones not. */
  readonly lockedCount:number;readonly total:number;readonly truncated:boolean}
export type HubSpotProjectListView="all"|"linked"|"unlinked"|"dismissed";
export type HubSpotProjectStageFilter="all"|"active"|"completed";
/** D-SYNC-1 §9.3: a HubSpot Project as the intake unit. Raw snapshots never leave the server. */
export interface HubSpotProjectLinkSummary {
  readonly id:string;readonly externalProjectId:string|null;readonly requestId:string|null;readonly projectId:string|null;readonly clientId:string|null;
  readonly name:string|null;readonly stage:HubSpotProjectStage|null;readonly syncState:HubSpotSyncState;readonly flags:string[];
  readonly externalDueDate:string|null;readonly languages:string|null;readonly ticketCount:number;readonly revision:number;
  /** Many-to-one Spec §11.5. "shared": linked to any number of AIGC projects. `projectId` is then null and `boundProjects`
   * lists the linked projects this account manages (a PM) or signs off (Sales); the others are only counted. */
  readonly bindingModel?:"shared";
  readonly boundProjects?:{projectId:string;autoTicket:boolean}[];readonly bindingCount?:number;
  /** Ticket IDs associated with the Project at its last sync (S2 bind candidates). Always empty for a shared Project:
   * its Tickets are read on its own page, sorted by who may see them. */
  readonly ticketIds:string[];
  /** Existing Tickets neither linked nor released: while any remain, AIGC creates no Ticket for the project. */
  readonly pendingTicketIds:string[];
  /** Round 7A (Codex review 3, N02). A Ticket of a project that is linked many-to-one is named to that project's own
   * people only. Where this Project lists such Tickets too, they are left out of `ticketIds` and `pendingTicketIds` and
   * counted here: `ticketsElsewhere` of the first, `pendingElsewhere` of the second (they still wait, and still block).
   * `ticketsUnsettled` / `pendingUnsettled` (Codex review 4): while a create of such a project was sent and knows nothing of
   * its Ticket, a Ticket nobody in AIGC owns may be that one, and is counted here instead. Sent only when above zero. */
  readonly ticketsElsewhere?:number;readonly pendingElsewhere?:number;readonly ticketsUnsettled?:number;readonly pendingUnsettled?:number;
  /** Under review: the Project inputs HubSpot changed since the reviewed base (hidden after an ownership change). */
  readonly reviewChanges?:{field:"hs_name"|"hs_description"|"hs_target_due_date"|"language";before:string|null;after:string|null}[];
  /** Single-slot Project write (S4 completion, S5 Deseret creation); null when none was queued. */
  readonly outbound:{op:"project_create"|"project_complete";state:string;resultCode:string|null}|null;
  /** HubSpot Primary company of the last sync, its name when unmapped, and what a person confirmed in AIGC (plan v2 §4). */
  readonly companyId?:string|null;readonly companyName?:string|null;
  readonly plannedDueDate?:string|null;readonly clientSource?:"mapping"|"project"|null;
  /** Staged Projects only: why it waits and what this account may do about it (plan v2 §6). */
  readonly intake?:HubSpotIntakeState;
  /** A Project a PM set aside as "not handled in AIGC" (sync state history_only): the reason, who and when. */
  readonly dismissed?:{reason:string;by:string|null;at:string|null};
  /** Plan v3 §2.3: a reviewed change of the Project's Primary company and the actions this account may take. */
  readonly companyReview?:{fromCompanyId:string|null;toCompanyId:string|null;fromCompanyName:string|null;toCompanyName:string|null;toKind:"customer"|"shared"|"deseret"|"none";toClientId:string|null;
    sameCustomer:boolean;accepted:boolean;actions:("accept_new_company"|"restore_hubspot"|"reassign_request")[]};
}
/** Plan v2 §6: "due" = customer known, only the due date is missing; "client" = company not matched to a customer; "both";
 * "sales" = customer known without a live sales owner (a customer manager fixes it); "other" = nothing to complete here;
 * "deseret" = made by hand under the Deseret company: a PM confirms it as Deseret Book (never another customer). */
export type HubSpotIntakeSituation="due"|"client"|"both"|"sales"|"other"|"deseret";
export interface HubSpotIntakeState {
  readonly situation:HubSpotIntakeSituation;
  /** Customer already matched through a mapping, with its sales owner (shown read-only). */
  readonly knownClientId:string|null;readonly salesEmail:string|null;
  /** Sales owner suggested from the HubSpot Project owner; a hint only, never the owner of record. */
  readonly suggestedSalesEmail:string|null;
  readonly canComplete:boolean;
  /** The due date is still to be planned (also for "deseret", which may or may not have one). */
  readonly needsDue:boolean;
  /** The company may be remembered for future Projects (not in the environment, not shared, not stored) by this account. */
  readonly canRemember:boolean;readonly shared:boolean;
}
export interface HubSpotPlatformSummary {
  readonly ledger?:true;
  readonly projectLinks?:HubSpotProjectLinkSummary[];
  readonly createEnabled:boolean;
  readonly serverBusinessDate?:string;
  /** The HubSpot account, so a Project number can open its record in HubSpot (HubSpot Projects only). */
  readonly portalId?:string;
  mode:HubSpotMode; completedWriteback:boolean; links:HubSpotLinkSummary[]; actions:HubSpotAction[];
  /** False for a delivery-only (sign-off) view: no requests navigation or intake surfaces. */
  readonly requestsAccess?:boolean;
  /** "project" when HubSpot Projects are the intake unit: sales then submit no requests in AIGC (D-SYNC-1). */
  readonly intakeUnit?:"ticket"|"project";
  /** Manual ticket links require a project in the intake scope. */
  readonly requiresProjectLink?:true;
  /** A dispatched create currently prevents manual binding on shared projects. */
  readonly sharedTicketsUnsettled?:true;
  /** UAT guard: when present, only these local projects (among those visible) are written to HubSpot. */
  readonly writeProjects?:string[];
  /** For a PM with the HubSpot link permission: how many Projects wait in the staged list and how many were set aside,
   * counted in full (each list itself carries at most 200). */
  readonly stagedCounts?:{waiting:number;dismissed:number};
  /** Many-to-one Spec §12: this account may link its projects to a HubSpot Project (the switch is on, HubSpot Projects are
   * only recorded, and the account is a PM with the link permission). Absent otherwise, and the forms then show nothing new. */
  readonly sharedBinding?:true;
}

export interface HubSpotDiffVersions {
  baseHash:string; remoteHash:string; expectedRevision:number; expectedPlanVersion:number; linkRevision:number;
}
export type HubSpotDecision = "keep_local"|"accept_remote";
export interface HubSpotDiffDTO extends HubSpotDiffVersions {
  base:HubSpotProperties; local:HubSpotProperties|null; remote:HubSpotProperties; actions:HubSpotDecision[];
  /** Round 7A, Codex review 7 (N02-B): the Ticket this link's create received or read back is another AIGC project's or
   * request's own. `hidden`: the caller cannot see that one, so neither its number nor its content is given. */
  heldElsewhere?:HubSpotHeldElsewhere;
}
export type HubSpotHeldElsewhere="hidden"|"visible";
export interface HubSpotResolveInput extends HubSpotDiffVersions {decision:HubSpotDecision; receiptId:string}
export interface HubSpotResolutionDTO {
  receiptId:string; decision:HubSpotDecision; revision:number; planVersion:number; linkRevision:number;
  syncState:HubSpotSyncState; changeRequestId?:string;
}
export interface HubSpotBindInput {projectId:string; languageProjectId:string|null; ticketId:string; tombstoneOverrideReason?:string}
export interface HubSpotLookupDTO {
  confirmationTicket:string; expiresAt:number;
  ticket:{id:string;stage:HubSpotStage;subject:string|null;language:string|null;modifiedAt:number};
  overrideReview?:{reason:string;aliases:{externalId:string;deletedAt:string|null}[]};
}
export interface HubSpotConfirmInput extends HubSpotBindInput {confirmationTicket:string}
export interface HubSpotBindingDTO {receiptId:string;linkId:string;linkRevision:number;syncState:HubSpotSyncState}
export interface HubSpotSyncDTO {runId:string}

/** String fields accepted by the existing business action endpoint. */
export interface HubSpotReviseSubmittedInput {
  requestId:string; expectedRevision:string; expectedPlanVersion:string; expectedRecycleRevision:string;
  name:string; requirements:string; dueDate:string; nameZh?:string; nameEn?:string; changeNotes?:string;
}
export interface HubSpotAcceptanceScopeInput {hubspotScope?:"project"; hubspotLanguageProjectId?:string}
export interface HubSpotDeliveryInput {acceptance_status?:"Accepted"|"Partially Accepted"; acceptance_date?:string}
