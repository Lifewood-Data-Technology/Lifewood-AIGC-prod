/** Shared wire contract. Stage IDs and property names are case-sensitive. */
export const hubspotStageIds = {
  Draft: "4324594375", "Not Started": "4243065534", "In Progress": "4243065535",
  "Internal Review": "4243065536", "Ready for Delivery": "4243065537", "Client Review": "4243065538",
  Rework: "4247902939", "On Hold": "4243065540", Completed: "4243065539",
} as const;

export type HubSpotStage = keyof typeof hubspotStageIds;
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
  "rework_reason","rework_status","rework_notes","hold_reason",
] as const;
const reworkReasons = ["Client Requirement Change","Quality Issue","Content Error","Language / Localization Issue","Style Mismatch","Technical Issue","Other"];
const dateProperties = new Set(["aigc_start_date","target_completion_date","actual_completion_date","acceptance_date"]);
export type HubSpotProperties = Readonly<Record<string,unknown>>;
function canonicalValue(key: string, value: unknown) {
  if (value == null || value === "") return value ?? null;
  if (key === "rework_reason" && typeof value === "string") {
    const reasons = new Set(value.split(";"));
    return [...reworkReasons.filter(reason=>reasons.has(reason)), ...[...reasons].filter(reason=>!reworkReasons.includes(reason)).sort()];
  }
  if (key === "planned_video_quantity" && /^\d+$/.test(String(value))) return BigInt(String(value)).toString();
  if (dateProperties.has(key)) {
    const calendar=/^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(String(value));
    if(calendar && (!Number.isFinite(Date.parse(calendar[1])) || new Date(calendar[1]).toISOString().slice(0,10)!==calendar[1]))return value;
    const time = /^\d{13}$/.test(String(value)) ? Number(value) : /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(String(value)) ? Date.parse(String(value)) : NaN;
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return value;
}

export async function hashHubSpotProperties(props: HubSpotProperties): Promise<string> {
  const fields = hubspotPropertyNames.map(key=>Object.hasOwn(props, key) ? [key,1,canonicalValue(key,props[key])] : [key,0]);
  const bytes = new TextEncoder().encode(JSON.stringify([1,fields]));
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
  readonly reworkStatus:string|null;
  readonly reworkNotes:string|null;
  readonly acceptanceStatus:string|null;
  readonly acceptanceDate:string|null;
  readonly actualCompletionDate:string|null;
  readonly remoteModifiedMs:number|null;
  stage:HubSpotStage|null; syncState:HubSpotSyncState; flags:string[]; revision:number;
  description:ReturnType<typeof describeHubSpotTicket>; actions:HubSpotAction[];
}
export interface HubSpotPlatformSummary {
  readonly createEnabled:boolean;
  readonly serverBusinessDate?:string;
  mode:HubSpotMode; completedWriteback:boolean; links:HubSpotLinkSummary[]; actions:HubSpotAction[];
  /** False for a delivery-only (sign-off) view: no requests navigation or intake surfaces. */
  readonly requestsAccess?:boolean;
}

export interface HubSpotDiffVersions {
  baseHash:string; remoteHash:string; expectedRevision:number; expectedPlanVersion:number; linkRevision:number;
}
export type HubSpotDecision = "keep_local"|"accept_remote";
export interface HubSpotDiffDTO extends HubSpotDiffVersions {
  base:HubSpotProperties; local:HubSpotProperties|null; remote:HubSpotProperties; actions:HubSpotDecision[];
}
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
