"use client";
/* HubSpot Phase 2 (Policy B) touchpoints embedded in the existing workbench.
 * Every component renders nothing when the summary is missing or the connection is off. */
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  hubspotStageName, hubspotTicketOverflowFlag, sameHubSpotLanguage, reworkReasonZh as REWORK_REASONS,
  type HubSpotDecision, type HubSpotDiffDTO, type HubSpotLinkSummary, type HubSpotLookupDTO,
  type HubSpotPlatformSummary, type HubSpotProjectLinkSummary, type HubSpotProjectStage, type HubSpotStage, type HubSpotSyncState,
} from "../lib/hubspot-contract";
import { hubspotPendingProjectTickets, hubspotProjectLinkFor } from "../lib/hubspot-project-links";
import { hubspotCloseReason, languageLabel } from "../lib/business-locale";
import { workspaceFetch } from "../lib/tab-session";
import { browserRandomUUID } from "../lib/browser-crypto";
import DialogSections from "./DialogSections";
import { customerRegionOptions } from "../lib/customer-regions";
import { customerIndustryOptions } from "./customer-industries";

export type HubSpotLocale = "zh" | "en";
type Row = Record<string, unknown>;
type Localize = (message: string) => string;
const s = (value: unknown) => value == null ? "" : String(value);
const pick = (locale: HubSpotLocale, zh: string, en: string) => locale === "zh" ? zh : en;

/* ---------- vocabulary: never show machine codes ---------- */
const STAGES: Record<HubSpotStage, [string, string, string]> = {
  Draft: ["草稿", "Draft", "muted"],
  "Not Started": ["未开始", "Not Started", ""],
  "In Progress": ["进行中", "In Progress", ""],
  "Internal Review": ["内部审核", "Internal Review", ""],
  "Ready for Delivery": ["待交付", "Ready for Delivery", ""],
  "Client Review": ["客户审核", "Client Review", ""],
  Rework: ["外部返修", "External rework", "warn"],
  "On Hold": ["HubSpot 外部挂起", "On hold in HubSpot", "warn"],
  Completed: ["已完成", "Completed", "ok"],
};
const SYNC: Record<HubSpotSyncState, [string, string, string]> = {
  synced: ["已同步", "Synced", "ok"],
  pending_review: ["待核对", "Needs review", "warn"],
  paused_scope_mismatch: ["已移出视频业务范围", "Outside video production scope", "muted"],
  outbox_pending: ["写回排队中", "Writeback queued", ""],
  error: ["同步异常", "Sync error", "bad"],
  history_only: ["仅历史记录", "History only", "muted"],
  paused_recycled: ["关联记录已移除", "Linked record removed", "muted"],
  staging: ["资料待补齐", "Details missing", "warn"],
};
const FLAGS: Record<string, [string, string]> = {
  unmapped_language: ["未映射语种", "Unmapped language"],
  default_region_assumed: ["默认地区待核实", "Confirm default locale"],
  missing_quantity: ["片数待核定", "Quantity to confirm"],
  invalid_quantity: ["片数异常", "Invalid quantity"],
  past_due_date: ["历史交期已保留", "Historical due date kept"],
  missing_due_date: ["缺少交期", "Due date missing"],
  deseret_confirm_required: ["非系统推送 · 待确认", "Manual · to confirm"],
  missing_company: ["缺少客户映射", "Customer not mapped"],
  missing_owner: ["缺少销售归属", "Sales owner missing"],
  missing_language: ["缺少语种", "Language missing"],
  external_rework: ["外部返修", "External rework"],
  external_hold: ["HubSpot 外部挂起", "On hold in HubSpot"],
  merged_collision: ["合并冲突", "Merge conflict"],
  ownership_changed: ["归属已变更", "Ownership changed"],
  unknown_stage: ["未知阶段", "Unknown stage"],
  remote_ticket_missing: ["HubSpot 工单不存在或无权访问", "HubSpot ticket missing or inaccessible"],
  verify_completion_receipt: ["结单回执待核对", "Verify completion receipt"],
  historical_completion: ["历史已完成工单", "Historical completed ticket"],
  partial_acceptance: ["部分验收", "Partially accepted"],
  // D-SYNC-1 (TECH_SPEC §9.3)
  awaiting_project: ["等待所属项目受理", "Waiting for its project"],
  bind_candidate: ["可关联到语言任务", "Ready to link to a task"],
  external_cancelled: ["HubSpot 已取消", "Cancelled in HubSpot"],
  external_completed: ["HubSpot 已完成", "Completed in HubSpot"],
  external_stage_changed: ["HubSpot 阶段已变化", "HubSpot stage changed"],
  remote_changed_after_acceptance: ["受理后 HubSpot 有改动", "Changed in HubSpot after acceptance"],
  remote_changed_after_planning: ["规划后 HubSpot 有改动", "Changed in HubSpot after planning"],
  local_request_missing: ["本地需求已不存在", "Local request missing"],
  customer_locked: ["客户正在删除", "Customer being deleted"],
  existing_tickets_pending: ["存量工单待关联", "Existing tickets to link"],
  task_added_after_completion: ["结项后新增任务", "Task added after completion"],
  legacy_ticket_intake: ["工单已按原流程受理", "Tickets already taken in"],
  remote_project_missing: ["HubSpot 项目不存在或无权访问", "HubSpot project missing or inaccessible"],
  dismissed_in_aigc: ["已忽略", "Ignored"],
  delivered_before_link: ["关联前已交付，请在 HubSpot 结单", "Delivered before linking; close it in HubSpot"],
};
const PROJECT_STAGES: Record<HubSpotProjectStage, [string, string, string]> = {
  Planning: ["规划中", "Planning", ""], Execution: ["执行中", "Execution", ""], Review: ["审核中", "Review", ""],
  Completed: ["已完成", "Completed", "ok"], "On Hold": ["HubSpot 外部挂起", "On hold in HubSpot", "warn"], Cancelled: ["已取消", "Cancelled", "muted"],
};
export const hubspotProjectStageLabel = (stage: HubSpotProjectStage | null | undefined, locale: HubSpotLocale) =>
  stage ? pick(locale, ...PROJECT_STAGES[stage].slice(0, 2) as [string, string]) : pick(locale, "阶段未知", "Unknown stage");
export function HubSpotProjectStageBadge({ stage, locale }: { stage: HubSpotProjectStage | null; locale: HubSpotLocale }) {
  return <span className={`hs-stage ${stage ? PROJECT_STAGES[stage][2] : "muted"}`}><span className="hs-sr">{pick(locale, "HubSpot 项目阶段：", "HubSpot project stage: ")}</span>{hubspotProjectStageLabel(stage, locale)}</span>;
}
const SERVICES: Record<string, [string, string]> = {
  video_generation: ["视频制作", "Video Production"], website_development: ["网站开发", "Website Development"],
  hosting_and_website_care: ["托管与网站维护", "Hosting and Website Care"], seo_aeo_geo: ["SEO/AEO/GEO", "SEO/AEO/GEO"], other: ["其他", "Other"],
};
const LANG_ZH: Record<string, string> = {
  English: "英语", "Chinese - Mandarin": "中文（普通话）", "Chinese - Cantonese": "中文（粤语）", Japanese: "日语", Korean: "韩语",
  Malay: "马来语", Indonesian: "印度尼西亚语", Thai: "泰语", Vietnamese: "越南语", "Filipino / Tagalog": "菲律宾语 / 他加禄语",
  Burmese: "缅甸语", Khmer: "高棉语", Lao: "老挝语", Spanish: "西班牙语", French: "法语", German: "德语", Portuguese: "葡萄牙语",
  Italian: "意大利语", Dutch: "荷兰语", Polish: "波兰语", Russian: "俄语", Arabic: "阿拉伯语", Hindi: "印地语", Turkish: "土耳其语", Other: "其他",
};
const LANG_CODES: Record<string, string | null> = {
  English: "en-US", "Chinese - Mandarin": "zh-CN", "Chinese - Cantonese": "yue-HK", Japanese: "ja-JP", Korean: "ko-KR", Malay: "ms-MY",
  Indonesian: "id-ID", Vietnamese: "vi-VN", Thai: "th-TH", Spanish: "es-ES", French: "fr-FR", German: "de-DE", Portuguese: "pt-BR",
  Italian: "it-IT", Arabic: "ar-SA", Hindi: "hi-IN",
};
const REWORK_STATUS: Record<string, string> = { Pending: "待处理", "In Rework": "返修中", "Rework Completed": "返修完成" };
const STYLES: Record<string, string> = { Corporate: "企业", Lifestyle: "生活方式", Medical: "医疗", UGC: "用户原创", "Social Media": "社交媒体", Promotional: "推广", Educational: "教育", Other: "其他", Custom: "自定义" };

export const hubspotStageLabel = (stage: HubSpotStage | null | undefined, locale: HubSpotLocale) =>
  stage ? pick(locale, ...STAGES[stage].slice(0, 2) as [string, string]) : pick(locale, "阶段未知", "Unknown stage");
export const hubspotSyncLabel = (state: HubSpotSyncState, locale: HubSpotLocale) => pick(locale, ...(SYNC[state] ?? ["待核查", "To check"]).slice(0, 2) as [string, string]);
export const hubspotFlagLabel = (flag: string, locale: HubSpotLocale) => pick(locale, ...(FLAGS[flag] ?? ["其他核查项", "Other check"]));
export const hubspotServiceLabel = (value: string | null | undefined, locale: HubSpotLocale) =>
  value ? pick(locale, ...(SERVICES[value] ?? ["其他", "Other"])) : pick(locale, "未填写", "Not set");
/** Projects may contain a display name instead of a service enumeration. */
export function hubspotProjectService(value: string | null, locale: HubSpotLocale) {
  if (!value) return "—";
  return Object.hasOwn(SERVICES, value) || value.includes("_") ? hubspotServiceLabel(value, locale) : hubspotSanitizeText(value, locale);
}
export const hubspotLanguageLabel = (value: string | null | undefined, locale: HubSpotLocale) =>
  value ? (locale === "zh" ? LANG_ZH[value] ?? value : value) : pick(locale, "未填写", "Not set");
const mappedCode = (value: string | null | undefined) => value ? LANG_CODES[value] ?? null : null;

function sourceLanguageNote(link: HubSpotLinkSummary, locale: HubSpotLocale) {
  if (!link.flags.includes("default_region_assumed")) return hubspotLanguageLabel(link.sourceLanguage, locale);
  const source = hubspotLanguageLabel(link.sourceLanguage, locale);
  const regions: Record<string, [string, string]> = {
    English: ["英语（美国）", "English (US)"], Spanish: ["西班牙语（西班牙）", "Spanish (Spain)"], Portuguese: ["葡萄牙语（巴西）", "Portuguese (Brazil)"],
    Arabic: ["阿拉伯语（沙特阿拉伯）", "Arabic (Saudi Arabia)"],
  };
  const names = regions[link.sourceLanguage || ""];
  if (!names) return source;
  const mapped = pick(locale, ...names);
  return pick(locale, `工单填写「${source}」，当前按「${mapped}」制作，请核对。`, `The ticket specifies ${source}. Confirm the production language is ${mapped}.`);
}

export function hubspotIntakeHint(link: HubSpotLinkSummary, request: Row, locale: HubSpotLocale) {
  if (link.flags.includes("verify_completion_receipt")) return hubspotFlagLabel("verify_completion_receipt", locale);
  if (link.syncState.startsWith("paused_") || link.syncState === "error") return hubspotSyncLabel(link.syncState, locale);
  if ((link.stage === "Rework" && !link.localRework) || link.flags.includes("external_rework")) return pick(locale, "外部返修 · 暂停自动结单", "External rework · automatic completion paused");
  if (link.stage === "On Hold" || link.flags.includes("external_hold")) return pick(locale, "工单已挂起 · 暂停结单", "Ticket on hold · completion paused");
  const blocker = ["remote_ticket_missing", "merged_collision", "ownership_changed", "unknown_stage", "unmapped_language", "missing_language", "missing_company", "missing_owner", "missing_due_date", "invalid_quantity", "missing_quantity"].find(flag => link.flags.includes(flag));
  if (blocker) return hubspotFlagLabel(blocker, locale);
  if (link.flags.some(flag => /^[A-Z][A-Z_0-9]+$/.test(flag))) return pick(locale, "同步受阻，请核对工单", "Sync blocked · review ticket");
  if (link.syncState === "pending_review") return pick(locale, "待核对变更", "Review changes");
  if (request.status === "submitted" && !request.project_id && !link.projectId && link.flags.includes("default_region_assumed")) {
    return hubspotFlagLabel("default_region_assumed", locale);
  }
  return "";
}
const styleLabel = (value: string | null | undefined, locale: HubSpotLocale) => value ? (locale === "zh" ? STYLES[value] ?? value : value) : "";
const reworkReasonLabel = (value: string | null | undefined, locale: HubSpotLocale) =>
  s(value).split(";").map(item => item.trim()).filter(Boolean).map(item => locale === "zh" ? REWORK_REASONS[item] ?? item : item).join(locale === "zh" ? "；" : "; ");
const reworkStatusLabel = (value: string | null | undefined, locale: HubSpotLocale) => value ? (locale === "zh" ? REWORK_STATUS[value] ?? value : value) : "";
export function hubspotModeLabel(mode: HubSpotPlatformSummary["mode"], locale: HubSpotLocale) {
  return mode === "controlled_bidirectional" ? pick(locale, "HubSpot 已连接", "HubSpot connected")
    : mode === "readonly_poll" ? pick(locale, "HubSpot 只读模式", "HubSpot read-only mode") : pick(locale, "HubSpot · 已关闭", "HubSpot · Off");
}
export function hubspotPolicyText(summary: HubSpotPlatformSummary, locale: HubSpotLocale) {
  if (summary.mode === "controlled_bidirectional" && summary.completedWriteback)
    return pick(locale, "客户确认最终交付后，系统会自动将关联的 HubSpot 工单更新为已完成。内部制作与修改不回写。", "Customer approval of final delivery automatically completes the linked HubSpot ticket. Internal production and revisions stay in the workbench.");
  if (summary.mode === "controlled_bidirectional") return pick(locale, "当前仅同步工单信息，自动结单尚未开启。", "Ticket information is synced. Automatic completion is off.");
  return pick(locale, "当前为只读同步，不会写回 HubSpot 工单。", "Read-only sync is active. HubSpot tickets are never updated.");
}
export const hubspotActive = (summary: HubSpotPlatformSummary | null | undefined): summary is HubSpotPlatformSummary =>
  Boolean(summary && summary.mode !== "off");
/** A delivery-only view (requestsAccess === false) never opens the requests/intake surfaces. */
export const hubspotIntakeActive = (summary: HubSpotPlatformSummary | null | undefined): summary is HubSpotPlatformSummary =>
  hubspotActive(summary) && summary.requestsAccess !== false;
/** Sales-only "My project requests" menu. PM intake is a section of project management (TECH_SPEC §7.1). */
/** Sales may submit a request in AIGC only under Ticket intake; under Project intake requests come from HubSpot Projects. */
export const hubspotSalesRequestsEnabled = (summary: HubSpotPlatformSummary | null | undefined) =>
  hubspotIntakeActive(summary) && summary.intakeUnit !== "project";
export const hubspotRequestsNavEnabled = (access: string, summary: HubSpotPlatformSummary | null | undefined) =>
  hubspotIntakeActive(summary) && access === "client";
export const hubspotLinkForRequest = (summary: HubSpotPlatformSummary | null | undefined, requestId: unknown) =>
  hubspotActive(summary) ? summary.links.find(link => link.requestId != null && link.requestId === s(requestId)) ?? null : null;
/** D-SYNC-1: the HubSpot Project a request came from (Project intake mode). */
export const hubspotProjectLinkForRequest = (summary: HubSpotPlatformSummary | null | undefined, requestId: unknown) =>
  hubspotActive(summary) ? (summary.projectLinks ?? []).find(link => link.requestId != null && link.requestId === s(requestId)) ?? null : null;
/** Blocks acceptance while a company change is under review; the review panel itself explains it, so the card hides this line. */
const COMPANY_REVIEW_BLOCK: [string, string] = ["完成下方的 HubSpot 公司核对后才能受理。", "Resolve the HubSpot company review below before accepting."];
/** Plan v3 §2.3: the Project's company changed after confirmation and waits for a PM to review it. */
export const hubspotCompanyReviewPending = (link: HubSpotProjectLinkSummary | null | undefined) =>
  Boolean(link?.companyReview) && link?.syncState === "pending_review";

/** ISO dates from HubSpot can arrive as epoch milliseconds or timestamps. */
export function hubspotDate(value: unknown) {
  const text = s(value).trim();
  if (!text) return "";
  if (/^\d{13}$/.test(text)) return new Date(Number(text)).toISOString().slice(0, 10);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : text;
}
export function businessToday(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
const validIsoDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** Historical server text can still carry raw service codes (for example older assembled briefs). Never display them. */
export function hubspotSanitizeText(value: unknown, locale: HubSpotLocale) {
  return s(value).replace("[系统按结构化字段拼装]", pick(locale, "工单摘要（按字段整理）", "Ticket summary (from fields)")).replace("[系统按项目字段拼装]", pick(locale, "项目摘要（按字段整理）", "Project summary (from fields)")).replace(/\b(video_generation|website_development|hosting_and_website_care|seo_aeo_geo)\b/g, code => pick(locale, ...SERVICES[code]));
}

/* ---------- transport ---------- */
/** `details`: what a refusal carries besides its code (the projects it is about, the company to confirm, a new count). */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string; code?: string; details?: Row };
export async function hubspotRequest<T>(path: string, body?: Record<string, unknown>, method: "POST" | "PATCH" | "DELETE" = "POST"): Promise<ApiResult<T>> {
  try {
    const response = await workspaceFetch(path, body === undefined
      ? { method: "GET", credentials: "same-origin", cache: "no-store" }
      : { method, credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let data: unknown = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) {
      const code = s((data as Row | null)?.code);
      return { ok: false, status: response.status, message: s((data as Row | null)?.error), ...(code ? { code } : {}), ...(data && typeof data === "object" ? { details: data as Row } : {}) };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, message: "" };
  }
}
export function hubspotErrorText(locale: HubSpotLocale, status: number, message = "", localize?: Localize) {
  if (status === 0) return pick(locale, "网络异常或超时，尚未确认结果。请刷新核对后再重试，勿重复提交。", "The network failed or timed out. The result is unconfirmed. Refresh and verify before retrying.");
  if (status === 409) return pick(locale, "工单已变化，请重新载入并核对最新内容。", "The ticket changed. Reload and review the latest version.");
  if (status === 404) return pick(locale, "工单不可用，或不在您的业务范围内。", "The ticket is unavailable or outside your scope.");
  if (status === 403) return pick(locale, "当前账号没有此操作的授权。", "Your account is not authorised for this action.");
  if (status === 429) return pick(locale, "请求过于频繁，请稍后再试。", "Too many requests. Try again shortly.");
  if (status === 503) return pick(locale, "HubSpot 集成暂不可用，请稍后重试。", "The HubSpot integration is temporarily unavailable.");
  if (status === 422 || status === 400) return pick(locale, "提交内容未通过校验，请核对后重试。", "The submission did not pass validation. Check it and try again.");
  return (message && localize?.(message)) || pick(locale, "操作未完成，请稍后重试。", "The action did not complete. Try again.");
}
/** UAT S2-B1: a bind refusal names its actual reason, so the PM knows what to correct; other conflicts keep the generic text. */
export function hubspotBindRefusalText(locale: HubSpotLocale, code: string | undefined, ticketId: string) {
  if (code === "TICKET_NOT_IN_PROJECT") return pick(locale, `HubSpot #${ticketId} 不属于本项目关联的 HubSpot 项目。请先在 HubSpot 中将该工单关联至该项目，待同步完成后再查询。`, `HubSpot #${ticketId} does not belong to this project's HubSpot project. Associate it with that project in HubSpot, wait for sync, then look it up again.`);
  if (code === "TICKET_LANGUAGE_MISMATCH") return pick(locale, `HubSpot #${ticketId} 的语种与所选语言任务不一致（或语种未映射）。请选择对应语种的任务，或先在 HubSpot 更正语种。`, `The language of HubSpot #${ticketId} differs from the selected language task (or is unmapped). Choose the matching task, or correct the language in HubSpot.`);
  if (code === "TICKET_STAGE_MISMATCH") return pick(locale, `HubSpot #${ticketId} 在 HubSpot 中已完成，但对应语言版本尚未交付，暂不能关联。`, `HubSpot #${ticketId} is completed in HubSpot, but its language version is not delivered, so it cannot be linked yet.`);
  if (code === "TICKET_OUT_OF_SCOPE") return pick(locale, "本项目尚未关联同步范围内的 HubSpot 项目，无法关联工单。", "This project is not linked to a HubSpot project in the sync scope, so tickets cannot be bound to it.");
  return pick(locale, "该工单或范围存在冲突：可能已被关联、已放行、范围重叠，或项目与语言任务已变化。请重新加载后再查询。", "The ticket or scope conflicts: it may already be linked or released, overlap another scope, or the project changed. Reload and look it up again.");
}

/* ---------- small building blocks ---------- */
export function HubSpotStageBadge({ stage, locale, english = false, prefixed = true, localRework }: { localRework?:boolean; stage: HubSpotStage | null; locale: HubSpotLocale; english?: boolean; prefixed?: boolean }) {
  const tone = stage ? STAGES[stage][2] : "muted";
  return <span className={`hs-stage ${tone}`}>{prefixed ? <span className="hs-sr">{pick(locale, "HubSpot 阶段：", "HubSpot stage: ")}</span> : null}
    {stage==="Rework" && localRework ? pick(locale,"返修中","Rework") : hubspotStageLabel(stage, locale)}{english && locale === "zh" && stage ? <span className="hs-stage-en">{stage}</span> : null}</span>;
}
export function HubSpotSyncBadge({ state, locale }: { state: HubSpotSyncState; locale: HubSpotLocale }) {
  return <span className={`hs-pill ${(SYNC[state] ?? ["", "", "warn"])[2]}`}>{hubspotSyncLabel(state, locale)}</span>;
}
export function HubSpotFlags({ flags, locale, stage }: { flags: string[]; locale: HubSpotLocale; stage?: HubSpotStage | null }) {
  // The stage badge already says Rework / On Hold; do not repeat it as a check item.
  const shown = [...new Set(flags)].filter(flag => !(flag === "external_rework" && stage === "Rework") && !(flag === "external_hold" && stage === "On Hold"));
  if (!shown.length) return null;
  return <span className="hs-chips">{shown.map(flag => <span key={flag} className="hs-pill warn">{hubspotFlagLabel(flag, locale)}</span>)}</span>;
}
function Dialog({ title, sub, onClose, children, footer, size = "", busy = false, locale }: {
  locale: HubSpotLocale; title: string; sub?: ReactNode; onClose: () => void; children: ReactNode; footer: ReactNode; size?: string; busy?: boolean;
}) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  useEffect(()=>{
    const node=panel.current, previous=document.activeElement;
    if(!node?.closest(".hs-ledger")) return;
    node.focus();
    return ()=>{if(previous instanceof HTMLElement && previous.isConnected)previous.focus();};
  },[]);
  // Dialogs can be rendered inside list rows: keep their clicks and keys from reaching the row handlers.
  return <div className="modal-backdrop hs-backdrop" role="presentation" onClick={event => event.stopPropagation()}
    onKeyDown={event=>{
      event.stopPropagation();
      if(event.key==="Escape" && !busy)onClose();
      if(event.key!=="Tab" || !panel.current?.closest(".hs-ledger"))return;
      const nodes=panel.current.querySelectorAll<HTMLElement>("button:enabled,input:enabled,select:enabled,textarea:enabled,a[href]");
      const end=nodes[nodes.length-1],start=nodes[0];
      if(!start || event.target===panel.current || event.target===(event.shiftKey?start:end)){
        event.preventDefault();(event.shiftKey?end:start)?.focus();
      }
    }}>
    <section ref={panel} tabIndex={-1} className={`modal-card hs-dialog ${size}`} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy || undefined}>
      <DialogSections>
        <header><div><h2 id={titleId}>{title}</h2>{sub ? <p>{sub}</p> : null}</div>
          <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>{pick(locale, "关闭", "Close")}</button></header>
        <div className="hs-dialog-body">{children}</div>
        <footer>{footer}</footer>
      </DialogSections>
    </section>
  </div>;
}
export function Notice({ tone, title, children, alert = false }: { tone: "warn" | "bad" | "info" | "ok"; title: string; children?: ReactNode; alert?: boolean }) {
  return <div className={`hs-notice ${tone}`} role={alert ? "alert" : undefined}><strong>{title}</strong>{children ? <div>{children}</div> : null}</div>;
}
function Loading({ label }: { label: string }) {
  return <p className="hs-loading" role="status"><span className="hs-spin" aria-hidden="true" />{label}</p>;
}

/** Sparse tickets: rebuild the fallback from structured fields in the viewer's language (the server text keeps raw values). */
export function hubspotAssembledDescription(link: HubSpotLinkSummary, locale: HubSpotLocale) {
  const pending = pick(locale, "待核定", "to confirm");
  const parts: [string, string][] = [
    [pick(locale, "项目", "Project"), link.subject ? hubspotSanitizeText(link.subject, locale) : pending],
    [pick(locale, "服务", "Service"), link.serviceType ? hubspotServiceLabel(link.serviceType, locale) : pending],
    [pick(locale, "语种", "Language"), link.sourceLanguage ? hubspotLanguageLabel(link.sourceLanguage, locale) : pending],
    [pick(locale, "时长", "Duration"), link.duration || pending],
    [pick(locale, "风格", "Style"), styleLabel(link.style, locale) || pending],
    [pick(locale, "片数", "Quantity"), link.plannedQuantity != null ? String(link.plannedQuantity) : pending],
    [pick(locale, "交期", "Due"), hubspotDate(link.externalDueDate) || pending],
  ];
  return parts.map(([label, value]) => `${label}${locale === "zh" ? "：" : ": "}${value}`).join(locale === "zh" ? "；" : "; ");
}

/* ---------- touchpoint A: the HubSpot status bar, and the HubSpot queue tab ---------- */
/** One line above the request queue: connection, sync and, for a PM, how many HubSpot items wait and a way to their tab.
 * 2026-12-11: the tables that used to sit here moved into the queue tab, so the page opens on the requests themselves. */
export function HubSpotIntakePanel({ summary, locale, refresh, localize, queue }: {
  summary: HubSpotPlatformSummary | null | undefined; locale: HubSpotLocale; refresh: () => void; localize?: Localize;
  queue?: { waiting: number; onOpen: () => void };
}) {
  const [policyOpen, setPolicyOpen] = useState(false);
  const policyId = useId();
  const policyRef = useRef<HTMLDivElement | null>(null);
  const suppressSpaceClick = useRef(false);
  const [sync, setSync] = useState<{ state: "idle" | "busy" | "done" | "error"; message?: string }>({ state: "idle" });
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  useEffect(() => {
    if (!policyOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setPolicyOpen(false); };
    const onOutside = (event: Event) => {
      if (!policyRef.current?.contains(event.target as Node | null)) setPolicyOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [policyOpen]);
  // Only PMs with stagedCounts can reach the ledger's sync control.
  if (!hubspotIntakeActive(summary) || (summary.ledger && (summary.stagedCounts || !summary.actions.includes("sync")))) return null;
  const canSync = summary.actions.includes("sync");
  const runSync = async () => {
    if (sync.state === "busy") return;
    setSync({ state: "busy" });
    const result = await hubspotRequest<{ runId: string }>("/api/integrations/hubspot/sync", {});
    if (!result.ok) { setSync({ state: "error", message: hubspotErrorText(locale, result.status, result.message, localize) }); return; }
    setSync({ state: "done" });
    refresh();
    timer.current = window.setTimeout(refresh, 4000);
  };
  return <section className="hs-panel" aria-label={pick(locale, "HubSpot 工单同步", "HubSpot ticket sync")}>
    <div className="hs-strip">
      <span className={`hs-conn ${summary.mode === "controlled_bidirectional" ? "" : "off"}`}>{hubspotModeLabel(summary.mode, locale)}</span>
      <div className="hs-policy" ref={policyRef}><button type="button" className="hs-info" aria-label={pick(locale, "同步说明", "Sync information")}
        aria-expanded={policyOpen} aria-controls={policyOpen ? policyId : undefined}
        onClick={() => {
          if (suppressSpaceClick.current) { suppressSpaceClick.current = false; return; }
          setPolicyOpen(open => !open);
        }}
        onBlur={event => {
          suppressSpaceClick.current = false;
          if (!policyRef.current?.contains(event.relatedTarget as Node | null)) setPolicyOpen(false);
        }}
        onKeyDown={event => {
          if (event.key === "Escape") { setPolicyOpen(false); return; }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (event.key === " ") suppressSpaceClick.current = true;
            if (!event.repeat) setPolicyOpen(open => !open);
          }
        }}>ⓘ</button>
        {policyOpen && <p className="hs-policy-note" id={policyId} role="status">{hubspotPolicyText(summary, locale)}</p>}</div>
      {!summary.ledger && queue && queue.waiting > 0 && <button type="button" className="hs-queue-link" onClick={queue.onOpen}>
        {pick(locale, `${queue.waiting} 项待补齐 · 查看`, `${queue.waiting} to complete · Open`)}</button>}
      {canSync && <button type="button" className="secondary-button hs-sync" aria-busy={sync.state === "busy" || undefined}
        aria-disabled={sync.state === "busy" || undefined} onClick={() => void runSync()}>
        {sync.state === "busy" ? <><span className="hs-spin" aria-hidden="true" />{pick(locale, "正在提交同步…", "Requesting sync…")}</> : summary.projectLinks ? pick(locale, "同步 HubSpot", "Sync HubSpot") : pick(locale, "同步 HubSpot 工单", "Sync HubSpot tickets")}
      </button>}
    </div>
    {sync.state === "done" && <p className="hs-status" role="status">{pick(locale, "已请求同步 HubSpot 工单，结果将自动刷新。", "HubSpot ticket sync requested. Results will refresh automatically.")}</p>}
    {sync.state === "error" && <div className="hs-notice bad" role="alert"><strong>{pick(locale, "同步未提交", "Sync was not requested")}</strong><div>{sync.message}</div>
      <button type="button" className="secondary-button" onClick={() => void runSync()}>{pick(locale, "重试", "Retry")}</button></div>}
  </section>;
}

type TicketGroup = "staging" | "review" | "awaiting" | "paused" | "other";
/** What the HubSpot queue holds for this account: staged and reviewed Projects, the ones set aside, and unlinked Tickets.
 * `waiting` and `ignored` are the full counts (the lists themselves carry at most 200 each). */
export function hubspotQueueView(summary: HubSpotPlatformSummary | null | undefined) {
  if (!hubspotIntakeActive(summary) || summary.ledger) return null;
  const projects = summary.projectLinks ?? [];
  const unlinked = (link: HubSpotProjectLinkSummary) => link.clientId == null && link.requestId == null && link.projectId == null;
  const staged = projects.filter(link => unlinked(link) && (link.syncState === "staging" || link.syncState === "pending_review"));
  const dismissed = projects.filter(link => link.dismissed && unlinked(link));
  const groups: Record<TicketGroup, HubSpotLinkSummary[]> = { staging: [], review: [], awaiting: [], paused: [], other: [] };
  for (const link of summary.links) {
    if (link.requestId != null || link.projectId != null) continue;
    const state = link.syncState;
    // D-SYNC-1: in Project intake mode Tickets wait for their Project; they are not missing details.
    const group = state === "staging" && link.flags.includes("awaiting_project") ? "awaiting" : state === "staging" ? "staging" : ["pending_review", "error"].includes(state) ? "review" : state.startsWith("paused_") ? "paused" : "other";
    groups[group].push(link);
  }
  const tickets = Object.values(groups).reduce((count, list) => count + list.length, 0);
  const waiting = (summary.stagedCounts?.waiting ?? staged.length) + groups.staging.length + groups.review.length;
  const ignored = summary.stagedCounts?.dismissed ?? dismissed.length;
  return { staged, dismissed, groups, tickets, waiting, ignored };
}
/** The "HubSpot 待补齐" tab of the request queue: what waits for someone, and what a PM set aside. */
/** Further pages of the ignored list, and the workspace read they were loaded under. */
type IgnoredPages = { version: unknown; rows: HubSpotProjectLinkSummary[]; ended?: boolean };
/** A restored row is known by its link ID and revision: the same Project set aside again is a new row. */
const restoredKey = (link: HubSpotProjectLinkSummary) => `${link.id}:${link.revision}`;
export function HubSpotStagedQueue({ summary, clients, locale, refresh, localize, salesOwners, canCreateCustomer = false, view: givenView, onViewChange, restored: givenRestored, onRestored }: {
  summary: HubSpotPlatformSummary | null | undefined; clients: Row[]; locale: HubSpotLocale; refresh: () => void; localize?: Localize;
  /** Plan v3 §2.2: active sales accounts and customer management, for creating a customer while completing a Project. */
  salesOwners?: Row[]; canCreateCustomer?: boolean;
  /** Which list is shown, when the page holds that choice (so the status bar's "to complete" entry can open the waiting list). */
  view?: "waiting" | "ignored"; onViewChange?: (view: "waiting" | "ignored") => void;
  /** Rows restored on this page (see restoredKey), when the page keeps them so they also outlive leaving the tab. */
  restored?: ReadonlySet<string>; onRestored?: (key: string) => void;
}) {
  const [ownRestored, setOwnRestored] = useState<ReadonlySet<string>>(() => new Set());
  const restored = givenRestored ?? ownRestored;
  const markRestored = (key: string) => { setOwnRestored(current => new Set(current).add(key)); onRestored?.(key); };
  const [pages, setPages] = useState<IgnoredPages>({ version: null, rows: [] });
  const [ownView, setOwnView] = useState<"waiting" | "ignored">("waiting");
  const view = givenView ?? ownView;
  const setView = (next: "waiting" | "ignored") => { setOwnView(next); onViewChange?.(next); };
  const [notice, setNotice] = useState("");
  const queue = hubspotQueueView(summary);
  if (!queue || !summary) return null;
  const projectMode = Boolean(summary.projectLinks);
  const shown = projectMode ? view : "waiting";
  const clientName = (id: string | null) => s(clients.find(client => s(client.id) === id)?.name) || pick(locale, "客户未映射", "Customer not mapped");
  const context = { clients, salesOwners, canCreateCustomer };
  const tab = (id: "waiting" | "ignored", label: string, count: number) => <button type="button" className={shown === id ? "active" : ""} aria-pressed={shown === id}
    onClick={() => { setView(id); setNotice(""); }}>{label} <b className="hs-num">{count}</b></button>;
  return <section className="hs-queue" tabIndex={-1} aria-label={pick(locale, "HubSpot 待补齐", "HubSpot items to complete")}>
    {projectMode && <div className="hs-queue-head">
      <div className="segmented hs-segmented hs-view-switch" role="group" aria-label={pick(locale, "列表", "List")}>
        {tab("waiting", pick(locale, "待补齐", "To complete"), queue.waiting)}{tab("ignored", pick(locale, "已忽略", "Ignored"), queue.ignored)}
      </div>
      <small>{shown === "waiting" ? pick(locale, "补齐后进入待受理", "Moves to Pending intake once completed") : pick(locale, "HubSpot 里的项目不受影响", "The projects in HubSpot are untouched")}</small>
    </div>}
    {notice && <p className="hs-status" role="status">{notice}</p>}
    {shown === "ignored" ? <HubSpotDismissedProjects links={queue.dismissed} total={queue.ignored} version={summary} pages={pages} onPages={setPages} restored={restored} onRestored={markRestored}
      locale={locale} localize={localize} onDone={text => { setNotice(text); refresh(); }} />
    : <>
      {queue.staged.length > 0 && <HubSpotStagedProjects links={queue.staged} total={summary.stagedCounts?.waiting ?? queue.staged.length} context={context} today={summary.serverBusinessDate || businessToday()}
        clientName={clientName} locale={locale} localize={localize} onDone={text => { setNotice(text); refresh(); }} onStart={() => setNotice("")} />}
      {Object.entries(queue.groups).map(([group, links]) => {
      if (!links.length) return null;
      const title = group === "staging" ? pick(locale, "资料待补齐的 HubSpot 工单", "HubSpot tickets missing details")
        : group === "review" ? pick(locale, "需要核对的未关联工单", "Unlinked tickets needing review")
        : group === "awaiting" ? pick(locale, "等待所属项目受理的工单", "Tickets waiting for their project")
        : group === "paused" ? pick(locale, "已暂停记录", "Paused records") : pick(locale, "其他未关联工单", "Other unlinked tickets");
      const heading = <>{title} <b className="hs-num">{links.length}</b></>;
      const table = <div className="hs-table-wrap"><table className="hs-table">
        <thead><tr><th scope="col">{pick(locale, "工单", "Ticket")}</th><th scope="col">{pick(locale, "客户", "Customer")}</th><th scope="col">{pick(locale, "HubSpot 阶段", "HubSpot stage")}</th>
          <th scope="col">{pick(locale, "规格", "Specs")}</th><th scope="col">{pick(locale, "外部交期", "External due date")}</th><th scope="col">{pick(locale, "核查项与操作", "Checks and actions")}</th></tr></thead>
        <tbody>{links.map(link => <tr key={link.id}>
          <td data-label={pick(locale, "工单", "Ticket")}><strong>{link.subject ? hubspotSanitizeText(link.subject, locale) : pick(locale, "未命名工单", "Untitled ticket")}</strong><small className="hs-num">HubSpot #{s(link.ticketId)}</small>
            <details className="hs-desc"><summary>{link.description.source === "original_content" ? pick(locale, "工单原始说明", "Original ticket description") : pick(locale, "工单摘要（按字段整理）", "Ticket summary (from fields)")}</summary>
              <p>{link.description.source === "original_content" ? hubspotSanitizeText(link.description.text, locale) : hubspotAssembledDescription(link, locale)}</p></details></td>
          <td data-label={pick(locale, "客户", "Customer")}>{clientName(link.clientId)}</td>
          <td data-label={pick(locale, "HubSpot 阶段", "HubSpot stage")}><HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} /></td>
          <td data-label={pick(locale, "规格", "Specs")}><span>{hubspotLanguageLabel(link.sourceLanguage, locale)}{mappedCode(link.sourceLanguage) ? <span className="hs-code">{mappedCode(link.sourceLanguage)}</span> : null}</span>
            <small>{[hubspotServiceLabel(link.serviceType, locale), link.duration, styleLabel(link.style, locale), link.plannedQuantity != null ? pick(locale, `${link.plannedQuantity} 片`, `${link.plannedQuantity} videos`) : pick(locale, "片数待核定", "Quantity to confirm")].filter(Boolean).join(" · ")}</small></td>
          <td data-label={pick(locale, "外部交期", "External due date")} className="hs-num">{hubspotDate(link.externalDueDate) || "—"}</td>
          <td data-label={pick(locale, "核查项", "Checks")}><div className="hs-chips">{group !== "staging" && <HubSpotSyncBadge state={link.syncState} locale={locale} />}<HubSpotFlags flags={link.flags} locale={locale} stage={link.stage} /></div><HubSpotLinkActions link={link} locale={locale} refresh={refresh} localize={localize} /></td>
        </tr>)}</tbody></table></div>;
      if (group === "awaiting") return <details key={group} className="hs-staging"><summary>{heading}</summary>
        <p className="hs-status">{pick(locale, "按项目受理后，这些工单在项目内关联到对应的语言任务，不会单独生成需求。", "After their project is accepted, these tickets are linked to language tasks inside it. They never create separate requests.")}</p>{table}</details>;
      if (group === "paused" || group === "other") return <details key={group} className="hs-staging"><summary>{heading}</summary>{table}</details>;
      return <section key={group} className="hs-staging"><div className="hs-section-head"><h3>{heading}</h3>
        {group === "staging" && <small>{pick(locale, "在 HubSpot 补齐语种、交期、客户或销售后自动进入待受理。", "Complete language, deadline, customer or sales owner in HubSpot; they then enter intake.")}</small>}</div>{table}</section>;
    })}
      {!queue.staged.length && !queue.tickets && <p className="hs-empty">{pick(locale, "没有待补齐的 HubSpot 项目。", "Nothing from HubSpot waits to be completed.")}</p>}
    </>}
  </section>;
}

/* ---------- plan v3 (2026-12-09): staged HubSpot Projects, customer choice and company review ---------- */
/** What the workbench lends these forms: its customer list, the active sales accounts (the customer form's list) and
 * whether this account manages customers (`customers.manage`: create a customer, remember a company). */
export type HubSpotCustomerContext = { clients: Row[]; salesOwners?: Row[]; canCreateCustomer?: boolean };
const projectName = (link: HubSpotProjectLinkSummary, locale: HubSpotLocale) => link.name ? hubspotSanitizeText(link.name, locale) : pick(locale, "未命名项目", "Untitled project");
const liveClients = (clients: Row[]) => clients.filter(client => s(client.status) !== "Disabled");
const fold = (value: unknown) => s(value).toLocaleLowerCase().replace(/\s+/g, " ").trim();
const words = (value: string, min: number) => value.split(/[\s,.;:()\-_/&·，。、（）]+/).filter(word => word.length >= min);
/** Plan v3 §2.2: name or legal name, case-insensitive, in both directions ("Harbor Dental" finds "Harbor Dental Group Pte Ltd"
 * and the reverse), and word by word ("dental harbor"). An empty query matches every customer. */
export function hubspotCustomerMatches(client: Row, query: string) {
  const q = fold(query);
  if (!q) return true;
  const qWords = words(q, 1);
  return [client.name, client.legal_name, client.source_name, client.source_legal_name].map(fold).filter(Boolean).some(field => {
    const fieldWords = words(field, 3);
    return field.includes(q) || (field.length >= 2 && q.includes(field)) || (qWords.length > 0 && qWords.every(word => field.includes(word)))
      || (fieldWords.length > 0 && fieldWords.every(word => q.includes(word)));
  });
}
type SalesOwner = { email: string; name: string };
/** Active sales accounts from the workbench; without them, the sales owners of the visible customers. */
function salesOwnerOptions(context: HubSpotCustomerContext): SalesOwner[] {
  const rows = context.salesOwners ?? context.clients.map(client => ({ email: client.owner_email, name: client.owner_name }));
  const byEmail = new Map<string, SalesOwner>();
  for (const row of rows) {
    const email = s(row.email).trim();
    if (email && !byEmail.has(email.toLowerCase())) byEmail.set(email.toLowerCase(), { email, name: s(row.name) || email });
  }
  return [...byEmail.values()].sort((a, b) => a.name.localeCompare(b.name));
}
const ownerName = (owners: SalesOwner[], email: string | null | undefined) => owners.find(owner => owner.email.toLowerCase() === s(email).toLowerCase())?.name || s(email);

type CustomerDraft = { tab: "existing" | "new"; query: string; clientId: string; name: string; legalName: string; salesEmail: string; region: string; industry: string };
type CustomerPayload = { mode: "existing"; clientId: string } | { mode: "new"; name: string; legalName: string; salesEmail: string; region: string; industry: string };
function customerDraft(link: Pick<HubSpotProjectLinkSummary,"companyName">, owners: SalesOwner[], suggested: string | null | undefined): CustomerDraft {
  const hint = suggested ? owners.find(owner => owner.email.toLowerCase() === suggested.toLowerCase()) : undefined;
  const company = s(link.companyName).trim();
  // 2026-12-09: industry starts at "Other" (change it later on the customer); the region is always chosen by hand.
  return { tab: "existing", query: "", clientId: "", name: company, legalName: company, salesEmail: hint?.email ?? "", region: "", industry: "Other" };
}
function customerPayload(draft: CustomerDraft, clients: Row[], canCreate: boolean): CustomerPayload | null {
  if (draft.tab === "new" && canCreate) {
    const value = { name: draft.name.trim(), legalName: draft.legalName.trim(), salesEmail: draft.salesEmail, region: draft.region, industry: draft.industry };
    return Object.values(value).every(Boolean) ? { mode: "new", ...value } : null;
  }
  return clients.some(client => s(client.id) === draft.clientId && s(client.owner_email)) ? { mode: "existing", clientId: draft.clientId } : null;
}

const INTAKE_REFUSALS: Record<string, [string, string]> = {
  missing_owner: ["该客户的负责销售账号已停用或未指定，请客户管理员更换", "This customer's sales owner is inactive or not assigned; a customer manager must change it"],
  customer_locked: ["该客户正在删除，暂无法接收项目", "This customer cannot receive projects while deletion is in progress"],
  external_hold: ["HubSpot 中项目已挂起，恢复为规划中或执行中后再提交", "The project is on hold in HubSpot; submit it once it is in Planning or Execution"],
  external_cancelled: ["HubSpot 中项目已取消", "The project is cancelled in HubSpot"],
  external_completed: ["HubSpot 中项目已完成", "The project is already completed in HubSpot"],
  unknown_stage: ["HubSpot 阶段不是规划中或执行中，恢复后再提交", "The HubSpot stage is not Planning or Execution; submit it once it is"],
  missing_company: ["HubSpot 项目没有设置主公司，请先在 HubSpot 设置", "The HubSpot project has no primary company; set one in HubSpot first"],
  legacy_ticket_intake: ["该项目的工单已按原流程受理，不再生成需求", "Tickets of this project were already taken in the old way; no request is created"],
  remote_project_missing: ["HubSpot 项目不存在或无权访问", "The HubSpot project is missing or inaccessible"],
  missing_due_date: ["缺少交付日期，请填写计划交付日", "The due date is missing; enter a planned due date"],
  past_due_date: ["HubSpot 的客户要求交付日已过", "The customer due date in HubSpot has passed"],
};
/** Plan v3 §2.2: a refusal names its reason in business words ("项目", never machine codes). */
export function hubspotIntakeErrorText(locale: HubSpotLocale, failure: { status: number; message: string; code?: string }, localize?: Localize) {
  const { status, message, code } = failure;
  if (code === "HUBSPOT_INTAKE_BLOCKED") {
    if (/no primary company/i.test(message)) return pick(locale, ...INTAKE_REFUSALS.missing_company) + pick(locale, "。", ".");
    const flags = (/:\s*([a-z_,\s]+)\.?\s*$/.exec(message)?.[1] ?? "").split(",").map(flag => flag.trim()).filter(Boolean);
    const reasons = [...new Set(flags.map(flag => INTAKE_REFUSALS[flag] ? pick(locale, ...INTAKE_REFUSALS[flag]) : ""))].filter(Boolean);
    return reasons.length ? reasons.join(pick(locale, "；", "; ")) + pick(locale, "。", ".")
      : pick(locale, "该项目暂不能进入 PM 待受理，请核对 HubSpot 阶段与客户资料。", "This project cannot go to the PM queue yet. Check its HubSpot stage and customer.");
  }
  if (code === "HUBSPOT_TICKETS_ON_OLD_COMPANY") {
    const others = /(\d+) Tickets? of projects managed by other project managers/.exec(message)?.[1];
    if (others) {
      const mine = /first: ([\d, ]+)\./.exec(message)?.[1];
      return pick(locale, (mine ? `你负责的工单（${mine}）仍在原公司下。` : "") + `其他项目经理负责的项目还有 ${others} 张工单在原公司下。请协调移至新公司，同步后再核对。`,
        (mine ? `Your tickets (${mine}) are still under the previous company. ` : "") + `Other managers have ${others} ticket(s) there. Coordinate the move to the new company, sync and check again.`);
    }
    const tickets = /:\s*([\d,\s]+)\.?\s*$/.exec(message)?.[1]?.trim() ?? "";
    return pick(locale, `该项目已有的 HubSpot 工单（${tickets}）仍关联在原公司下。请先在 HubSpot 中将其改至新公司，再点击「已核对，继续同步」。`,
      `Existing HubSpot tickets of this project (${tickets}) are still under the previous company. Move them to the new company in HubSpot first, then continue.`);
  }
  if (code === "HUBSPOT_WRITES_OFF") return pick(locale, "当前未开启写入 HubSpot，无法从 AIGC 恢复。请直接在 HubSpot 中恢复原公司。", "Writing to HubSpot is switched off. Correct the company in HubSpot directly.");
  if (code === "HUBSPOT_WRITE_REFUSED") return pick(locale, "HubSpot 拒绝了本次修改，可能是集成缺少修改公司关联的权限。请直接在 HubSpot 中恢复原公司，并通知管理员。", "HubSpot refused the change, possibly missing permission to change company associations. Correct it in HubSpot and tell an administrator.");
  if (code === "HUBSPOT_RESTORE_UNVERIFIED") return pick(locale, "已向 HubSpot 提交修改，但未能确认主公司已恢复。请在 HubSpot 中打开该项目核对公司。", "The change was sent but HubSpot did not confirm the primary company. Check the project's companies in HubSpot.");
  if (code === "HUBSPOT_REQUEST_CLOSED") return pick(locale, "该需求已不在待受理状态，无法变更所属客户。", "This request is no longer waiting for acceptance, so its customer cannot change.");
  if (code === "HUBSPOT_PROJECT_ACCEPTED") return pick(locale, "项目已受理，暂不支持转到其他客户，请联系管理员。", "The project is already accepted. Moving it to another customer is not supported yet; contact an administrator.");
  if (code === "CUSTOMER_DUPLICATE") return pick(locale, "已有同名客户，请在「选已有客户」里选择它，或换一个客户名称。", "A customer with this name already exists. Choose it under Existing customer, or use another name.");
  if (code === "HUBSPOT_SALES_INACTIVE") return pick(locale, "所选负责销售账号已停用或不是有效的销售账号，请换一位销售。", "The chosen sales owner is inactive or not a sales account. Choose another one.");
  if (code === "HUBSPOT_COMPANY_LOCKED") return pick(locale, "Deseret Book 是系统对接公司，已锁定，不能修改。", "Deseret Book is a locked system company and cannot be changed.");
  if (status === 409) return pick(locale, "HubSpot 或本地资料已变更，请刷新后重试。", "The record has changed in HubSpot or AIGC. Refresh and try again.");
  if (status === 404) return pick(locale, "项目或客户不可用，或不在您的业务范围内。", "The project or customer is unavailable or outside your scope.");
  if (status === 400) return pick(locale, "新客户资料未通过校验：客户名称不能含 / \\ : * ? \" < > | 等字符，法定名称、地区和行业必填。", "The new customer did not pass validation: the name cannot contain / \\ : * ? \" < > |, and legal name, region and industry are required.");
  return hubspotErrorText(locale, status, message, localize);
}

/** 2026-12-11: a queue row names its Project. The HubSpot Project ID is in the hover text and in both dialogs; the row shows
 * it only where the name alone does not say which Project it is: no name, or the same name twice in this list. */
function HubSpotQueueProject({ link, twin, locale }: { link: HubSpotProjectLinkSummary; twin: boolean; locale: HubSpotLocale }) {
  const id = `HubSpot #${s(link.externalProjectId)}`;
  return <><strong title={id}>{projectName(link, locale)}</strong>{twin || !link.name ? <small className="hs-num">{id}</small> : null}</>;
}
/** Which rows share their Project name with another row of the same list. */
function hubspotNameTwins(links: HubSpotProjectLinkSummary[]) {
  const seen = new Map<string, number>();
  for (const link of links) seen.set(fold(link.name), (seen.get(fold(link.name)) ?? 0) + 1);
  return (link: HubSpotProjectLinkSummary) => (seen.get(fold(link.name)) ?? 0) > 1;
}
/** 2026-12-11: who a queue row belongs to, by name: the AIGC customer once one is matched, otherwise the HubSpot company.
 * The company ID is in the hover text; the row shows it only when there is no name at all. A HubSpot company named
 * differently from its customer is named beneath, so the match can still be read. */
function HubSpotQueueParty({ link, clients, locale }: { link: HubSpotProjectLinkSummary; clients?: Row[]; locale: HubSpotLocale }) {
  if (!link.companyId) return <span>{pick(locale, "HubSpot 未设置主公司", "No primary company in HubSpot")}</span>;
  const company = link.companyName ? hubspotSanitizeText(link.companyName, locale) : "";
  const hint = pick(locale, `HubSpot 公司 #${link.companyId}`, `HubSpot company #${link.companyId}`) + (company ? ` · ${company}` : "");
  const named = company || <span className="hs-num">{pick(locale, `公司 #${link.companyId}`, `Company #${link.companyId}`)}</span>;
  if (link.intake?.shared) return <span className="hs-party" title={hint}>{named}<span className="hs-pill shared">{pick(locale, "共用公司", "Shared")}</span></span>;
  const known = link.intake?.knownClientId, customer = known ? s(clients?.find(client => s(client.id) === known)?.name) : "";
  if (customer) return <><span className="hs-party" title={hint}>{customer}</span>
    {company && fold(company) !== fold(customer) ? <small>{pick(locale, "HubSpot：", "HubSpot: ")}{company}</small> : null}</>;
  const unmapped = link.intake?.situation === "client" || link.intake?.situation === "both";
  return <><span className="hs-party" title={hint}>{named}</span>{unmapped ? <small>{pick(locale, "未关联 AIGC 客户", "Unmapped customer")}</small> : null}</>;
}
/** D-SYNC-1 §9.3 and plan v3 §2.1: HubSpot Projects that cannot enter intake yet. Each row says which Project it is, why it
 * waits and what this person can do now; what AIGC can complete is done here, not in HubSpot. Every row has the same
 * action column, on one line: the one thing to do (or that it waits), then "ignore". */
function HubSpotStagedProjects({ links, total, context, today, clientName, locale, localize, onDone, onStart }: {
  links: HubSpotProjectLinkSummary[]; total: number; context: HubSpotCustomerContext; today: string; clientName: (id: string | null) => string;
  locale: HubSpotLocale; localize?: Localize; onDone: (text: string) => void; onStart: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // 2026-12-11: the dialog keeps the row as it was when opened; if it changed meanwhile the server answers 409.
  const [leaving, setLeaving] = useState<HubSpotProjectLinkSummary | null>(null);
  const active = links.find(link => link.id === open && link.intake?.canComplete);
  const refresh = () => onDone(""), twin = hubspotNameTwins(links);
  // The count is on the switch above; the table follows the toolbar directly and carries its name for assistive technology.
  return <section className="hs-staging" aria-label={pick(locale, "资料待补齐的 HubSpot 项目", "HubSpot projects missing details")}>
    <div className="hs-table-wrap"><table className="hs-table hs-queue-table hs-queue-waiting">
      <thead><tr><th scope="col">{pick(locale, "项目", "Project")}</th><th scope="col">{pick(locale, "客户 / 公司", "Customer / Company")}</th><th scope="col">{pick(locale, "阶段", "Stage")}</th>
        <th scope="col">{pick(locale, "客户要求交付日", "Customer due date")}</th><th scope="col">{pick(locale, "待补事项", "Missing")}</th><th scope="col" className="hs-queue-actions">{pick(locale, "处理", "Action")}</th></tr></thead>
      <tbody>{links.map(link => {
        const waits = link.intake?.canComplete ? null : hubspotStagedReason(link, locale);
        return <tr key={link.id}>
          <td data-label={pick(locale, "项目", "Project")}><HubSpotQueueProject link={link} twin={twin(link)} locale={locale} /></td>
          <td data-label={pick(locale, "客户 / 公司", "Customer / Company")}><HubSpotQueueParty link={link} clients={context.clients} locale={locale} /></td>
          <td data-label={pick(locale, "阶段", "Stage")}><HubSpotProjectStageBadge stage={link.stage} locale={locale} /></td>
          <td data-label={pick(locale, "客户要求交付日", "Customer due date")} className="hs-num">{hubspotDate(link.externalDueDate) || pick(locale, "HubSpot 未提供", "Not in HubSpot")}
            {link.plannedDueDate ? <small>{pick(locale, "PM 计划交付日：", "PM planned: ")}{hubspotDate(link.plannedDueDate)}</small> : null}</td>
          <td data-label={pick(locale, "待补事项", "Missing")}><HubSpotFlags flags={link.flags.filter(flag => flag !== "default_region_assumed")} locale={locale} />
            {waits && link.syncState !== "pending_review" ? <small className="hs-queue-reason">{waits}</small> : null}</td>
          <td data-label={pick(locale, "处理", "Action")} className="hs-queue-actions">{link.syncState === "pending_review"
            ? <HubSpotAcknowledge link={link} context={context} locale={locale} refresh={refresh} localize={localize} />
            : <div className="hs-row-actions"><span className="hs-row-main"><HubSpotIntakeAction link={link} locale={locale} onOpen={() => { onStart(); setOpen(link.id); }} /></span>
              <button type="button" className="hs-quiet-button" onClick={() => { onStart(); setLeaving(link); }}>{pick(locale, "忽略", "Ignore")}</button></div>}</td>
        </tr>;
      })}</tbody></table></div>
    {total > links.length && <p className="hs-muted">{pick(locale, `此处显示前 ${links.length} 项，共 ${total} 项。`, `Showing the first ${links.length} of ${total}.`)}</p>}
    {active && <HubSpotCompleteIntakeDialog link={active} context={context} today={today} clientName={clientName} locale={locale} localize={localize}
      onClose={() => setOpen(null)} onDone={name => { setOpen(null); onDone(pick(locale, `“${name}”已进入 PM 待受理。`, `"${name}" is now in the PM queue.`)); }} />}
    {leaving && <HubSpotDismissDialog link={leaving} locale={locale} localize={localize} onClose={() => setLeaving(null)}
      onDone={name => { setLeaving(null); onDone(pick(locale, `“${name}”已忽略，可在「已忽略」中恢复。`, `"${name}" was ignored. Restore it under Ignored.`)); }} />}
  </section>;
}
/** Projects a PM ignored (set aside in AIGC only), with the reason, and the way back. */
function HubSpotDismissedProjects({ links: first, total, version, pages: more, onPages: setMore, restored, onRestored, locale, localize, onDone }: {
  links: HubSpotProjectLinkSummary[]; total: number;
  /** The workspace summary these rows came from; a new one means the list may have changed. */
  version: unknown;
  /** Kept by the queue, so pages already loaded and "the end was reached" survive a look at the other view. */
  pages: IgnoredPages; onPages: (pages: IgnoredPages) => void;
  restored: ReadonlySet<string>; onRestored: (key: string) => void;
  locale: HubSpotLocale; localize?: Localize; onDone: (text: string) => void;
}) {
  // The workspace carries the first 200; "Load more" reads the next 200 after the last row shown, one request a click.
  // Rows loaded that way belong to the workspace read they were loaded under: when the workspace is read anew (someone
  // restored or set aside a Project) they are dropped, never shown stale, and the button is there to load them again.
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<{ version: unknown; text: string } | null>(null);
  const shownVersion = useRef(version);
  useEffect(() => { shownVersion.current = version; }, [version]);
  const extra = more.version === version ? more.rows : [];
  // A page that brought nothing new: someone restored the rest meanwhile. No further request until the workspace is read anew.
  const ended = more.version === version && more.ended === true;
  const links = [...first, ...extra.filter(link => !first.some(item => item.id === link.id))];
  const error = failed && failed.version === version ? failed.text : "", twin = hubspotNameTwins(links);
  const loadMore = async () => {
    if (loading || ended || !links.length) return;
    const asked = version, known = links;
    setLoading(true); setFailed(null);
    const result = await hubspotRequest<{ links?: HubSpotProjectLinkSummary[] }>(`/api/integrations/hubspot/project-links/dismissed?after=${encodeURIComponent(known[known.length - 1].id)}`);
    setLoading(false);
    // The workspace was read anew while this page was on its way: it continues a list that is no longer shown.
    if (shownVersion.current !== asked) return;
    if (!result.ok) { setFailed({ version: asked, text: hubspotIntakeErrorText(locale, result, localize) }); return; }
    const fresh = (result.data.links ?? []).filter(link => !known.some(item => item.id === link.id));
    setMore({ version: asked, rows: [...known.slice(first.length), ...fresh], ended: fresh.length === 0 });
  };
  if (!links.length) return <p className="hs-empty">{pick(locale, "没有已忽略的项目。", "No ignored projects.")}</p>;
  return <section className="hs-staging"><div className="hs-table-wrap"><table className="hs-table hs-queue-table hs-queue-ignored">
    <thead><tr><th scope="col">{pick(locale, "项目", "Project")}</th><th scope="col">{pick(locale, "客户 / 公司", "Customer / Company")}</th>
      <th scope="col">{pick(locale, "原因", "Reason")}</th><th scope="col" className="hs-queue-actions">{pick(locale, "处理", "Action")}</th></tr></thead>
    <tbody>{links.map(link => <tr key={link.id}>
      <td data-label={pick(locale, "项目", "Project")}><HubSpotQueueProject link={link} twin={twin(link)} locale={locale} /></td>
      <td data-label={pick(locale, "客户 / 公司", "Customer / Company")}><HubSpotQueueParty link={link} locale={locale} /></td>
      <td data-label={pick(locale, "原因", "Reason")}><span className="hs-queue-text">{hubspotSanitizeText(link.dismissed?.reason || "—", locale)}</span>
        <small>{[link.dismissed?.by, hubspotDate(link.dismissed?.at)].filter(Boolean).join(" · ")}</small></td>
      <td data-label={pick(locale, "处理", "Action")} className="hs-queue-actions"><HubSpotRestoreDismissed link={link} restored={restored.has(restoredKey(link))} onRestored={() => onRestored(restoredKey(link))}
        locale={locale} localize={localize} onDone={onDone} /></td>
    </tr>)}</tbody></table></div>
    {ended && total > links.length && <p className="hs-muted">{pick(locale, `已显示全部 ${links.length} 项。`, `All ${links.length} are shown.`)}</p>}
    {((total > links.length && !ended) || error) && <p className="hs-muted hs-more">{pick(locale, `已显示 ${links.length} 项，共 ${total} 项。`, `Showing ${links.length} of ${total}.`)}
      <button type="button" className="secondary-button hs-compact-button" aria-busy={loading || undefined} disabled={loading} onClick={() => void loadMore()}>{loading ? pick(locale, "正在加载…", "Loading…") : error ? pick(locale, "重试", "Retry") : pick(locale, "加载更多", "Load more")}</button>
      {error && <small className="bad" role="alert">{error}</small>}</p>}
  </section>;
}
/** 2026-12-10: ignore a staged Project (set it aside). Only the AIGC list changes; a short reason is required and kept. The
 * request carries the revision the row had when the dialog opened. The subtitle keeps the HubSpot ID, to check against. */
function HubSpotDismissDialog({ link, locale, localize, onClose, onDone }: { link: HubSpotProjectLinkSummary; locale: HubSpotLocale; localize?: Localize; onClose: () => void; onDone: (name: string) => void }) {
  const id = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = projectName(link, locale), ready = reason.trim().length > 0;
  const missingText = pick(locale, "还需：填写原因", "Still needed: a reason");
  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true); setError("");
    const result = await hubspotRequest(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/dismiss`, { revision: link.revision, reason: reason.trim() });
    setBusy(false);
    if (!result.ok) { setError(hubspotIntakeErrorText(locale, result, localize)); return; }
    onDone(name);
  };
  return <Dialog locale={locale} title={pick(locale, "忽略此项目", "Ignore project")} sub={<>{name} · <span className="hs-num">HubSpot #{s(link.externalProjectId)}</span></>} onClose={onClose} busy={busy} size="small"
    footer={<>{ready ? <small className="hs-foot-note">{pick(locale, "之后可在「已忽略」中恢复。", "You can restore it under Ignored.")}</small>
        : <small className="hs-foot-note pending" id={`${id}-missing`} role="status">{missingText}</small>}
      <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>{pick(locale, "取消", "Cancel")}</button>
      <button type="button" className="primary-button" aria-busy={busy || undefined} aria-describedby={ready ? undefined : `${id}-missing`} title={ready ? undefined : missingText} disabled={busy || !ready} onClick={() => void submit()}>
        {busy ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "确认忽略", "Ignore")}</button></>}>
    <p className="hs-muted">{pick(locale, "只从 AIGC 待补齐列表移出，不会修改或删除 HubSpot 里的项目。", "This only removes it from the AIGC list. The project in HubSpot is not changed or deleted.")}</p>
    <label className="hs-field"><span>{pick(locale, "原因 *", "Reason *")}</span>
      <textarea name="dismiss-reason" autoComplete="off" value={reason} rows={3} maxLength={200} required disabled={busy} placeholder={pick(locale, "例如：测试项目；已在线下处理…", "For example: a test project; handled offline…")}
        onChange={event => { setReason(event.target.value); setError(""); }} /></label>
    {error && <Notice tone="bad" alert title={pick(locale, "没有忽略", "Not ignored")}>{error}</Notice>}
  </Dialog>;
}
/** Restoring reads this one Project from HubSpot first (a read only), so the row comes back as it is now. */
function HubSpotRestoreDismissed({ link, restored, onRestored, locale, localize, onDone }: {
  link: HubSpotProjectLinkSummary;
  /** This row (this link at this revision) was restored on this page: it is on its way out and stays inert wherever it is
   * shown again, until the workspace is read anew and replaces it. The same Project set aside again has a new revision. */
  restored: boolean; onRestored: () => void;
  locale: HubSpotLocale; localize?: Localize; onDone: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async () => {
    if (busy || restored) return;
    setBusy(true); setError("");
    const result = await hubspotRequest<{ listed?: boolean }>(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/restore`, { revision: link.revision });
    setBusy(false);
    if (result.ok) onRestored();
    if (!result.ok) {
      setError(result.status === 503 ? pick(locale, "暂时无法读取 HubSpot 数据，未能恢复项目。请稍后重试。", "HubSpot data is unavailable. The project was not restored. Try again later.") : hubspotIntakeErrorText(locale, result, localize));
      return;
    }
    const name = projectName(link, locale);
    onDone(result.data.listed === false
      ? pick(locale, `“${name}”已恢复。它在 HubSpot 已取消、完成或删除，所以不在待补齐显示；HubSpot 重新打开后会自动出现。`, `"${name}" was restored. HubSpot cancelled, completed or deleted it, so it is not listed; it returns when HubSpot reopens it.`)
      : pick(locale, `“${name}”已恢复到待补齐。`, `"${name}" is back in the list.`));
  };
  return <div className="hs-row-actions stacked"><button type="button" className="secondary-button hs-compact-button" aria-busy={busy || undefined} disabled={busy || restored} onClick={() => void run()}>
    {busy ? pick(locale, "正在恢复…", "Restoring…") : restored ? pick(locale, "已恢复", "Restored") : pick(locale, "恢复到待补齐", "Restore to the list")}</button>
    {error && <small className="bad" role="alert">{error}</small>}</div>;
}
function hubspotCompanyLabel(link: HubSpotProjectLinkSummary, locale: HubSpotLocale) {
  if (!link.companyId) return pick(locale, "HubSpot 未设置主公司", "No primary company in HubSpot");
  return link.companyName ? <><span>{hubspotSanitizeText(link.companyName, locale)}</span><small className="hs-num">#{link.companyId}</small></>
    : <><span className="hs-num">#{link.companyId}</span><small>{pick(locale, "HubSpot 公司（未记录名称）", "HubSpot company (name not recorded)")}</small></>;
}
const INTAKE_BUTTONS: Record<"due" | "client" | "both" | "deseret", [string, string]> = { due: ["填写计划交付日", "Enter planned due date"], client: ["确认客户归属", "Confirm customer"], both: ["补齐项目资料", "Complete project details"],
  deseret: ["确认归入 Deseret Book", "Confirm as Deseret Book"] };
type IntakeButton = keyof typeof INTAKE_BUTTONS;
/** 2026-12-11: the same actions as a row names them, short enough to stand beside "ignore" on one line; the dialog a row
 * opens keeps the full title above. */
const INTAKE_ROW_BUTTONS: Record<IntakeButton, [string, string]> = { due: ["填写计划交付日", "Set due date"], client: ["确认客户归属", "Confirm customer"], both: ["补齐项目资料", "Complete details"],
  deseret: ["确认归入 Deseret", "Confirm Deseret"] };
const intakeButton = (situation: string): IntakeButton | null => situation === "due" || situation === "client" || situation === "both" || situation === "deseret" ? situation : null;
/** 2026-12-09: the warning every manual Deseret project carries, in the list and in the dialog. */
export const DESERET_MANUAL_NOTE: [string, string] = ["Deseret 手动建单：提交前请确认该图书未经系统自动推送", "For manual Deseret projects, confirm that Deseret has not already submitted the book."];
/** Plan v3 §2.1: why a staged Project waits when AIGC cannot complete it, and who fixes it where. */
export function hubspotStagedReason(link: HubSpotProjectLinkSummary, locale: HubSpotLocale) {
  if (link.flags.includes("legacy_ticket_intake")) return pick(locale, "该项目的工单已按原流程受理，不再生成需求", "Its tickets were already taken in the old way; no request is created");
  if (link.flags.includes("remote_project_missing")) return pick(locale, "HubSpot 项目不存在或无权访问，请在 HubSpot 核对", "The HubSpot project is missing or inaccessible; check it in HubSpot");
  if (link.flags.includes("customer_locked")) return pick(locale, "该客户正在删除，请在删除完成或撤销后处理", "The customer is being deleted; handle it once the deletion finishes or is undone");
  if (!link.companyId) return pick(locale, "请在 HubSpot 为项目设置主公司", "Set a primary company on the project in HubSpot");
  if (link.stage !== "Planning" && link.stage !== "Execution") return pick(locale, "HubSpot 阶段恢复为规划中或执行中后自动处理", "Continues once the HubSpot stage is Planning or Execution");
  if (link.intake?.situation === "sales") return pick(locale, "待客户管理员指定负责销售", "Waiting for a customer manager to assign the sales owner");
  return null;
}
/** Plan v3 §2.1: the button names what the person does now; a situation AIGC cannot complete says who can. */
function HubSpotIntakeAction({ link, locale, onOpen }: { link: HubSpotProjectLinkSummary; locale: HubSpotLocale; onOpen: () => void }) {
  const button = link.intake ? intakeButton(link.intake.situation) : null;
  if (link.intake?.canComplete && button) return <button type="button" className="primary-button hs-compact-button" onClick={onOpen}>{pick(locale, ...INTAKE_ROW_BUTTONS[button])}</button>;
  // Why it waits is said in the "Missing" column; here a read-only pill names who it waits for and keeps the row's shape.
  return <span className="hs-pill muted hs-wait">{hubspotWaitLabel(link, Boolean(button), locale)}</span>;
}
/** Who a staged row without an action here waits for, in a few words. */
function hubspotWaitLabel(link: HubSpotProjectLinkSummary, completable: boolean, locale: HubSpotLocale) {
  if (link.flags.includes("customer_locked")) return pick(locale, "待客户删除完成", "Customer being deleted");
  if (link.intake?.situation === "sales") return pick(locale, "待指定负责销售", "Needs a sales owner");
  if (completable && !hubspotStagedReason(link, locale)) return pick(locale, "待有权限的 PM 补齐", "For a PM with access");
  if (link.companyId && link.stage !== "Planning" && link.stage !== "Execution" && !link.flags.includes("legacy_ticket_intake")) return pick(locale, "待 HubSpot 恢复", "Waiting on HubSpot");
  return pick(locale, "待 HubSpot 处理", "To fix in HubSpot");
}

/** Plan v3 §2.2 step 1: pick an existing customer (empty search, the choice always shown and dropped when a new search hides
 * it) or, for customer managers, create one. Shared by the completion dialog and "改归" in the company review. */
function HubSpotCustomerChooser({ draft, onChange, context, suggestedSalesEmail, disabled, locale }: {
  draft: CustomerDraft; onChange: (draft: CustomerDraft) => void; context: HubSpotCustomerContext; suggestedSalesEmail?: string | null; disabled: boolean; locale: HubSpotLocale;
}) {
  const id = useId();
  const clients = liveClients(context.clients);
  const owners = salesOwnerOptions(context);
  const creating = draft.tab === "new" && Boolean(context.canCreateCustomer);
  const matches = clients.filter(client => hubspotCustomerMatches(client, draft.query));
  const shown = matches.slice(0, 30);
  const chosen = clients.find(client => s(client.id) === draft.clientId);
  const hint = suggestedSalesEmail ? ownerName(owners, suggestedSalesEmail) : "";
  const setQuery = (query: string) => onChange({ ...draft, query, clientId: chosen && !hubspotCustomerMatches(chosen, query) ? "" : draft.clientId });
  const field = (key: "name" | "legalName" | "salesEmail" | "region" | "industry") => (event: { target: { value: string } }) => onChange({ ...draft, [key]: event.target.value });
  return <div className="hs-chooser">
    {context.canCreateCustomer && <div className="segmented hs-segmented" role="group" aria-label={pick(locale, "客户来源", "Customer source")}>
      <button type="button" className={creating ? "" : "active"} aria-pressed={!creating} disabled={disabled} onClick={() => onChange({ ...draft, tab: "existing" })}>{pick(locale, "选已有客户", "Existing customer")}</button>
      <button type="button" className={creating ? "active" : ""} aria-pressed={creating} disabled={disabled} onClick={() => onChange({ ...draft, tab: "new" })}>{pick(locale, "新建客户", "New customer")}</button>
    </div>}
    {!creating ? <>
      <label className="hs-field"><span>{pick(locale, "搜索客户", "Search customers")}</span>
        <input type="search" value={draft.query} placeholder={pick(locale, "搜索客户名称或法定名称…", "Search name or legal name…")} disabled={disabled} onChange={event => setQuery(event.target.value)} /></label>
      <div className="hs-options" role="radiogroup" aria-label={pick(locale, "客户", "Customer")}>
        {shown.length ? shown.map(client => <label key={s(client.id)} className="hs-option">
          <input type="radio" name={`${id}-client`} value={s(client.id)} checked={draft.clientId === s(client.id)} disabled={disabled} onChange={() => onChange({ ...draft, clientId: s(client.id) })} />
          <span><strong>{s(client.name)}</strong>{s(client.legal_name) && s(client.legal_name) !== s(client.name) ? <small>{s(client.legal_name)}</small> : null}
            <small>{pick(locale, "负责销售：", "Sales owner: ")}{s(client.owner_name) || s(client.owner_email) || pick(locale, "未指定", "Not assigned")}</small></span></label>)
          : <p className="hs-muted">{context.canCreateCustomer ? pick(locale, "没有找到匹配的客户，可以切到「新建客户」。", "No matching customer. Switch to New customer to create one.")
            : pick(locale, "没有找到匹配的客户。新客户请由客户管理员先在「客户」中建立。", "No matching customer. A customer manager must first create it under Customers.")}</p>}
      </div>
      {matches.length > shown.length && <small className="hs-muted">{pick(locale, `另有 ${matches.length - shown.length} 个客户未列出，请输入名称缩小范围。`, `${matches.length - shown.length} more customers are not listed. Type a name to narrow the list.`)}</small>}
      <p className="hs-picked" role="status">{pick(locale, "已选：", "Selected: ")}<strong>{chosen ? s(chosen.name) : pick(locale, "未选择", "None")}</strong></p>
      {chosen && !s(chosen.owner_email) && <Notice tone="warn" title={pick(locale, "该客户尚未指定负责销售，请先由客户管理员指定。", "This customer has no sales owner yet; a customer manager must assign one first.")} />}
    </> : <div className="hs-form">
      <label className="hs-field"><span>{pick(locale, "客户名称 *", "Customer name *")}</span><input value={draft.name} maxLength={255} required disabled={disabled} onChange={field("name")} />
        {s(draft.name) && <small>{pick(locale, "已按 HubSpot 公司名预填，可修改", "Prefilled from the HubSpot company name; you can change it")}</small>}</label>
      <label className="hs-field"><span>{pick(locale, "法定名称 *", "Legal name *")}</span><input value={draft.legalName} maxLength={255} required disabled={disabled} onChange={field("legalName")} /></label>
      <label className="hs-field"><span>{pick(locale, "负责销售 *", "Sales owner *")}</span>
        <select value={draft.salesEmail} required disabled={disabled} onChange={field("salesEmail")}><option value="">{pick(locale, "请选择负责销售", "Select sales owner")}</option>
          {owners.map(owner => <option key={owner.email} value={owner.email}>{owner.name}</option>)}</select>
        {hint && <small>{pick(locale, `HubSpot 项目负责人对应的销售是 ${hint}，仅供参考`, `The HubSpot project owner matches ${hint}; for reference only`)}</small>}</label>
      <label className="hs-field"><span>{pick(locale, "地区 *", "Region *")}</span>
        <select value={draft.region} required disabled={disabled} onChange={field("region")}><option value="">{pick(locale, "请选择", "Select")}</option>
          {customerRegionOptions.map(([value, zh]) => <option key={value} value={value}>{pick(locale, zh, value)}</option>)}</select></label>
      <label className="hs-field"><span>{pick(locale, "行业 *", "Industry *")}</span>
        <select value={draft.industry} required disabled={disabled} onChange={field("industry")}><option value="">{pick(locale, "请选择", "Select")}</option>
          {customerIndustryOptions.map(([value, zh]) => <option key={value} value={value}>{pick(locale, zh, value)}</option>)}</select></label>
      <small className="hs-muted hs-wide">{pick(locale, "联系人等其他资料可以之后在客户资料里补。", "Contact details can be added to the customer record later.")}</small>
    </div>}
  </div>;
}

/** Settings rows as GET /api/integrations/hubspot/companies returns them (plan v3 §2.4). */
export type HubSpotCompanySetting = { companyId: string; companyName: string | null; kind: "customer" | "shared" | "deseret"; clientId: string | null; outboundPrimary: boolean;
  source: "settings" | "intake" | "env_import" | "env" | "deseret"; revision: number | null; editable: boolean };
const SETTINGS_PLACE: [string, string] = ["「客户 › HubSpot 公司与客户」", "Customers › HubSpot companies and customers"];

/** Plan v3 §2.2: confirm the customer (this project only by default; a customer manager may remember the company), enter the
 * planned due date when HubSpot has none, check the summary and submit to the PM queue. The customer and sales owner of an
 * already matched company are shown, never changed. */
function HubSpotCompleteIntakeDialog({ link, context, today, clientName, locale, localize, onClose, onDone }: {
  link: HubSpotProjectLinkSummary; context: HubSpotCustomerContext; today: string; clientName: (id: string | null) => string; locale: HubSpotLocale; localize?: Localize;
  onClose: () => void; onDone: (name: string) => void;
}) {
  const intake = link.intake!;
  const id = useId();
  const needsClient = intake.situation === "client" || intake.situation === "both";
  const deseret = intake.situation === "deseret";
  const needsDue = intake.situation === "due" || intake.situation === "both" || (deseret && intake.needsDue);
  const owners = salesOwnerOptions(context);
  const canCreate = Boolean(context.canCreateCustomer);
  const [draft, setDraft] = useState(() => customerDraft(link, owners, intake.suggestedSalesEmail));
  const [scope, setScope] = useState<"project" | "remember">("project");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [companies, setCompanies] = useState<HubSpotCompanySetting[]>([]);
  useEffect(() => {
    if (!intake.canRemember) return;
    let live = true;
    // Only for the "already has another company" hint; customer managers may read the settings.
    void hubspotRequest<{ companies?: HubSpotCompanySetting[] }>("/api/integrations/hubspot/companies").then(result => { if (live && result.ok) setCompanies(result.data.companies ?? []); });
    return () => { live = false; };
  }, [intake.canRemember]);
  const name = projectName(link, locale);
  const clients = liveClients(context.clients);
  const creating = draft.tab === "new" && canCreate;
  const chosen = needsClient && !creating ? clients.find(client => s(client.id) === draft.clientId) : undefined;
  // Plan v3 §2.2: when a new search hides the chosen customer, the choice and the "remember" option below are cleared.
  const changeDraft = (next: CustomerDraft) => { if (draft.clientId && !next.clientId) setScope("project"); setDraft(next); setError(""); };
  const changeScope = (next: "project" | "remember") => { setScope(next); setError(""); };
  // A refusal is shown below the summary; bring it into view so it is not missed in a long form.
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) errorRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, [error]);
  const payload: CustomerPayload | { mode: "keep" } | null = needsClient ? customerPayload(draft, clients, canCreate) : { mode: "keep" };
  const limit = today ? `${Number(today.slice(0, 4)) + 2}${today.slice(4)}` : "";
  const dueOk = !needsDue || (validIsoDate(due) && (!today || (due >= today && due <= limit)));
  const remember = needsClient && intake.canRemember && scope === "remember";
  const ready = Boolean(payload) && dueOk;
  const company = link.companyName ? hubspotSanitizeText(link.companyName, locale) : `#${s(link.companyId)}`;
  const customerText = !needsClient ? clientName(intake.knownClientId) : creating ? pick(locale, `新建客户「${draft.name.trim()}」`, `new customer "${draft.name.trim()}"`) : s(chosen?.name);
  const salesText = !needsClient ? ownerName(owners, intake.salesEmail) : creating ? ownerName(owners, draft.salesEmail) : s(chosen?.owner_name) || s(chosen?.owner_email);
  const missing = [needsClient && !payload ? (creating ? pick(locale, "填写新客户资料", "complete the new customer") : chosen ? pick(locale, "换一个有负责销售的客户", "choose a customer with a sales owner") : pick(locale, "选择客户", "choose a customer")) : "",
    needsDue && !dueOk ? pick(locale, "填写计划交付日", "enter the planned due date") : ""].filter(Boolean);
  const missingText = pick(locale, "还需：", "Still needed: ") + missing.join(pick(locale, "、", ", "));
  const summary = [pick(locale, `客户 ${customerText}`, `Customer ${customerText}`), pick(locale, `负责销售 ${salesText || "—"}`, `sales owner ${salesText || "—"}`),
    needsDue ? pick(locale, `计划交付日 ${due}`, `planned due date ${due}`) : pick(locale, `客户要求交付日 ${hubspotDate(link.externalDueDate)}`, `customer due date ${hubspotDate(link.externalDueDate)}`),
    needsClient ? remember ? pick(locale, `HubSpot 公司「${company}」今后的项目均归属该客户`, `future projects of HubSpot company "${company}" also go to this customer`) : pick(locale, "仅适用于本项目", "this project only") : ""].filter(Boolean);
  // Plan v3 §2.2: a customer that already has another company keeps its outbound default.
  const owned = chosen ? companies.filter(item => item.kind === "customer" && item.clientId === s(chosen.id) && item.companyId !== link.companyId) : [];
  const primary = owned.find(item => item.outboundPrimary) ?? (owned.length === 1 ? owned[0] : undefined);
  const companyName = (item: HubSpotCompanySetting) => item.companyName ? hubspotSanitizeText(item.companyName, locale) : `#${item.companyId}`;
  const ownedText = owned.map(companyName).join(pick(locale, "、", ", "));
  const submit = async () => {
    if (busy || !ready || !payload) return;
    setBusy(true); setError("");
    const result = await hubspotRequest<{ requestId: string }>(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/complete`, {
      revision: link.revision, client: payload, ...(needsDue ? { plannedDueDate: due } : {}), ...(remember ? { scope: "remember" } : {}),
    });
    setBusy(false);
    if (!result.ok) { setError(hubspotIntakeErrorText(locale, result, localize)); return; }
    onDone(name);
  };
  const numbered = needsClient && needsDue;
  return <Dialog locale={locale} title={pick(locale, ...INTAKE_BUTTONS[intakeButton(intake.situation) ?? "both"])} sub={<>{name} · <span className="hs-num">HubSpot #{s(link.externalProjectId)}</span></>} onClose={onClose} busy={busy} size="mid"
    footer={<>{ready
        ? <small className="hs-foot-note">{pick(locale, "提交后进入 PM 公共池，由 PM 正式受理并建立项目。", "After submitting, the project goes to the PM queue, where a PM accepts it and creates the project.")}</small>
        // 2026-12-10: the reason sits next to the disabled button, so a click that does nothing is never unexplained.
        : <small className="hs-foot-note pending" id={`${id}-missing`} role="status">{missingText}</small>}
      <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>{pick(locale, "取消", "Cancel")}</button>
      <button type="button" className="primary-button" aria-busy={busy || undefined} aria-describedby={ready ? undefined : `${id}-missing`} title={ready ? undefined : missingText} disabled={busy || !ready} onClick={() => void submit()}>
        {busy ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "提交到 PM 待受理", "Submit to the PM queue")}</button></>}>
    {deseret && <Notice tone="warn" title={pick(locale, ...DESERET_MANUAL_NOTE)}>{pick(locale, "AIGC 会自动为 Deseret 系统推送的图书创建 HubSpot 项目，无需确认。此处仅处理系统外的额外制作需求。", "AIGC automatically creates HubSpot projects for books received from Deseret. No confirmation is required. This form covers only additional work outside Deseret.")}</Notice>}
    <dl className="hs-facts">
      <div><dt>{pick(locale, "HubSpot 公司", "HubSpot company")}</dt><dd>{hubspotCompanyLabel(link, locale)}{intake.shared ? <span className="hs-pill shared">{pick(locale, "共用公司", "Shared company")}</span> : null}</dd></div>
      <div><dt>{pick(locale, "HubSpot 阶段", "HubSpot stage")}</dt><dd><HubSpotProjectStageBadge stage={link.stage} locale={locale} /></dd></div>
      <div><dt>{pick(locale, "客户要求交付日", "Customer due date")}</dt><dd>{hubspotDate(link.externalDueDate) || pick(locale, "HubSpot 未提供", "Not in HubSpot")}</dd></div>
      <div><dt>{pick(locale, "语种", "Languages")}</dt><dd>{link.languages ? link.languages.split(";").map(value => hubspotLanguageLabel(value.trim(), locale)).join(pick(locale, "、", ", ")) : pick(locale, "未提供，受理时由 PM 选择", "Not provided; the PM chooses at acceptance")}</dd></div>
      {!needsClient && <div><dt>{pick(locale, "客户", "Customer")}</dt><dd>{clientName(intake.knownClientId)}</dd></div>}
      {!needsClient && <div><dt>{pick(locale, "负责销售", "Sales owner")}</dt><dd>{salesText || "—"}</dd></div>}
    </dl>
    {needsClient && <fieldset className="hs-field hs-step"><legend>{numbered ? "1. " : ""}{pick(locale, "本项目所属客户", "Which customer this project belongs to")}</legend>
      <HubSpotCustomerChooser draft={draft} onChange={changeDraft} context={context} suggestedSalesEmail={intake.suggestedSalesEmail} disabled={busy} locale={locale} />
      {intake.shared ? <Notice tone="info" title={pick(locale, "该公司由多个个人客户共用，本次选择仅适用于本项目。", "Several individual customers share this company; this choice applies to this project only.")} />
        : intake.canRemember ? <fieldset className="hs-choices"><legend>{pick(locale, "归属范围", "Applies to")}</legend>
          <label className="hs-choice"><input type="radio" name={`${id}-scope`} checked={scope === "project"} disabled={busy} onChange={() => changeScope("project")} />
            <span>{pick(locale, "仅适用于本项目", "This project only")}<small>{pick(locale, "该公司今后的项目仍将进入「资料待补齐」。", "Later projects of this company still wait here for a customer.")}</small></span></label>
          <label className="hs-choice"><input type="radio" name={`${id}-scope`} checked={scope === "remember"} disabled={busy || !(creating || chosen)} onChange={() => changeScope("remember")} />
            <span>{pick(locale, `HubSpot 公司「${company}」今后的项目均归属该客户`, `Also assign future projects of HubSpot company "${company}" to this customer`)}
              <small>{pick(locale, `只有客户管理员能选；以后可以在${SETTINGS_PLACE[0]}里改。`, `Customer managers only; change it later under ${SETTINGS_PLACE[1]}.`)}</small></span></label>
          {owned.length > 0 && <Notice tone="info" title={primary
            ? pick(locale, `该客户已有公司 ${ownedText}，AIGC 建单仍默认使用 ${companyName(primary)}，可在${SETTINGS_PLACE[0]}修改。`, `This customer already has ${ownedText}. AIGC-created tickets still use ${companyName(primary)} by default; change it under ${SETTINGS_PLACE[1]}.`)
            : pick(locale, `该客户已有公司 ${ownedText}，AIGC 建单使用的公司请在${SETTINGS_PLACE[0]}指定。`, `This customer already has ${ownedText}. Choose the company for AIGC-created tickets under ${SETTINGS_PLACE[1]}.`)} />}
        </fieldset>
        : <small className="hs-muted">{pick(locale, `本次选择仅适用于本项目。该公司今后项目的所属客户，由客户管理员在${SETTINGS_PLACE[0]}设置。`, `This choice applies to this project only. Customer managers set where this company's future projects go under ${SETTINGS_PLACE[1]}.`)}</small>}
    </fieldset>}
    {needsDue && <fieldset className="hs-field hs-step"><legend>{numbered ? "2. " : ""}{pick(locale, "计划交付日", "Planned due date")}</legend>
      <div className="hs-form">
        <div className="hs-field"><span>{pick(locale, "客户要求交付日", "Customer due date")}</span><div className="hs-readout">{hubspotDate(link.externalDueDate) || pick(locale, "HubSpot 未提供", "Not in HubSpot")}</div></div>
        <label className="hs-field"><span>{pick(locale, "PM 计划交付日 *", "PM planned due date *")}</span>
          <input type="date" value={due} min={today || undefined} max={limit || undefined} required disabled={busy} aria-invalid={(Boolean(due) && !dueOk) || undefined} onChange={event => { setDue(event.target.value); setError(""); }} /></label>
      </div>
      {due && !dueOk ? <small className="bad">{pick(locale, `请选择 ${today} 到 ${limit} 之间的日期。`, `Choose a date from ${today} to ${limit}.`)}</small>
        : <small>{pick(locale, "以后 HubSpot 补上客户要求交付日时，两个日期会一起显示，PM 可以决定要不要调整。", "If HubSpot later gets a customer due date, both dates are shown and the PM decides whether to adjust.")}</small>}
    </fieldset>}
    <p className={ready ? "hs-summary" : "hs-summary pending"}>{ready ? <><strong>{pick(locale, "即将提交：", "About to submit: ")}</strong>{summary.join(" · ")}</>
      : <><strong>{pick(locale, "还需：", "Still needed: ")}</strong>{missing.join(pick(locale, "、", ", "))}</>}</p>
    {error && <div ref={errorRef}><Notice tone="bad" alert title={pick(locale, "没有提交成功", "Not submitted")}>{error}</Notice></div>}
  </Dialog>;
}

type CompanyReview = NonNullable<HubSpotProjectLinkSummary["companyReview"]>;
type ReviewLink = Pick<HubSpotProjectLinkSummary,"id"|"revision"|"flags"|"syncState"|"clientId"|"companyName"|"companyReview"|"reviewChanges"|"outbound">;
type ReviewAction = CompanyReview["actions"][number];
/** Plan v3 §2.3: the Project's Primary company changed in HubSpot after it was confirmed, and sync is paused. A binding PM
 * accepts a company of the same customer, puts HubSpot back (confirmed in the form first) or, before acceptance, moves the
 * request to the new company's customer. An accepted project never moves to another customer here (decision 6). */
function HubSpotCompanyReview({ link, review, context, locale, refresh, localize }: {
  link: ReviewLink; review: CompanyReview; context?: HubSpotCustomerContext; locale: HubSpotLocale; refresh: () => void; localize?: Localize;
}) {
  const ctx = context ?? { clients: [] };
  const [step, setStep] = useState<"" | "restore" | "reassign">("");
  const [draft, setDraft] = useState(() => customerDraft(link, salesOwnerOptions(ctx), null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const clientOf = (id: string | null) => s(ctx.clients.find(client => s(client.id) === s(id))?.name);
  const named = (id: string, name: string | null | undefined) => name ? `${hubspotSanitizeText(name, locale)} (#${id})` : pick(locale, `HubSpot 公司 #${id}`, `HubSpot company #${id}`);
  const from = review.fromCompanyId ? named(review.fromCompanyId, review.fromCompanyName) : pick(locale, "确认时的公司", "the confirmed company");
  const to = review.toCompanyId ? named(review.toCompanyId, review.toCompanyName) : pick(locale, "（没有主公司）", "(no primary company)");
  const fromCustomer = clientOf(link.clientId) || pick(locale, "当前客户", "the current customer");
  const otherCustomer = review.toKind === "customer" || review.toKind === "deseret";
  const toCustomer = clientOf(review.toClientId) || (review.toKind === "deseret" ? "Deseret Book" : pick(locale, "另一个客户", "another customer"));
  const toLine = review.sameCustomer ? pick(locale, `AIGC 客户 ${fromCustomer}（同一客户）`, `AIGC customer ${fromCustomer} (same customer)`)
    : otherCustomer ? pick(locale, `AIGC 客户 ${toCustomer}（不同客户）`, `AIGC customer ${toCustomer} (different customer)`)
    : review.toKind === "shared" ? pick(locale, "共用公司，不固定客户", "Shared company, no fixed customer") : pick(locale, "尚无对应的 AIGC 客户", "No AIGC customer yet");
  // 2026-12-09 UI pass: a short heading; the reason goes in the body under it.
  const title = !review.toCompanyId ? pick(locale, "HubSpot 项目没有主公司，已暂停同步", "The HubSpot project has no primary company; sync is paused")
    : pick(locale, "HubSpot 项目的公司有变动，已暂停同步", "The HubSpot project's company changed; sync is paused");
  const detail = !review.toCompanyId ? pick(locale, "HubSpot 项目的主公司被移除了。请在 HubSpot 为项目设置主公司。", "The HubSpot project lost its primary company. Set one in HubSpot.")
    : review.sameCustomer ? pick(locale, `两家公司均属于 ${fromCustomer}。确认无误后可继续同步，或将 HubSpot 恢复为原公司。`, `Both companies belong to ${fromCustomer}. Continue if that is right, or change HubSpot back.`)
    : otherCustomer ? pick(locale, `新公司属于另一客户「${toCustomer}」，为避免将工单与交付记录写入其他客户名下，请先核对。`, `The new company belongs to another customer, ${toCustomer}. Sync is paused so tickets and deliveries are not written to the wrong customer.`)
    : pick(locale, "该公司未对应固定的 AIGC 客户。", "This company has no fixed AIGC customer.");
  const can = (action: ReviewAction) => review.actions.includes(action);
  const clients = liveClients(ctx.clients);
  const chosenPayload = customerPayload(draft, clients, Boolean(ctx.canCreateCustomer));
  const run = async (action: ReviewAction, client?: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true); setError("");
    const result = await hubspotRequest(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/review`, { revision: link.revision, action, ...(client ? { client } : {}) });
    setBusy(false);
    if (!result.ok) { setError(hubspotIntakeErrorText(locale, result, localize)); return; }
    setStep("");
    setDone(action === "restore_hubspot" ? pick(locale, "已在 HubSpot 中恢复原公司，下次同步确认后将自动恢复同步。", "HubSpot was changed back; sync resumes after the next check.")
      : action === "accept_new_company" ? pick(locale, "已确认新公司，同步已恢复。", "The new company is confirmed and sync resumed.") : pick(locale, "已改归新客户。", "Moved to the new customer."));
    refresh();
  };
  const option = (heading: string, note: string, label: string, onClick: () => void) => <div className="hs-review-option">
    <span><strong>{heading}</strong><small>{note}</small></span>
    <button type="button" className="secondary-button" disabled={busy} onClick={onClick}>{label}</button></div>;
  const confirmBox = (text: string, label: string, onConfirm: () => void, extra?: ReactNode, ready = true) => <div className="hs-card hs-review-confirm" role="group" aria-label={label}>
    <p>{text}</p>{extra}
    <div className="hs-review-buttons"><button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy || !ready} onClick={onConfirm}>{busy ? pick(locale, "正在提交…", "Submitting…") : label}</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => { setStep(""); setError(""); }}>{pick(locale, "取消", "Cancel")}</button></div></div>;
  return <section className="hs-review" aria-label={title}>
    <header className="hs-review-head"><strong>{title}</strong><p className="hs-review-detail">{detail}</p></header>
    <div className="hs-company-change">
      <span><small>{pick(locale, "原来", "Before")}</small><strong className="hs-num">{from}</strong><small>{pick(locale, `AIGC 客户 ${fromCustomer}`, `AIGC customer ${fromCustomer}`)}</small></span>
      <span aria-hidden="true">→</span>
      <span className="now"><small>{pick(locale, "现在", "Now")}</small><strong className="hs-num">{to}</strong><small>{toLine}</small></span>
    </div>
    {done ? <p className="hs-status" role="status">{done}</p> : <>
      {review.actions.length > 0 && <p className="hs-review-ask">{pick(locale, "请选择哪一边是对的：", "Choose which side is right:")}</p>}
      <div className="hs-review-options">
      {can("accept_new_company") && option(pick(locale, "公司已变更，客户不变", "The company changed but the customer is the same"),
        pick(locale, "确认新公司为本项目的确认公司，并恢复同步。", "Confirm the new company for this project and resume sync."),
        pick(locale, "已核对，继续同步", "Reviewed; continue sync"), () => void run("accept_new_company"))}
      {can("restore_hubspot") && (step === "restore"
        ? confirmBox(pick(locale, `将把 HubSpot 项目的主公司从「${to}」恢复为「${from}」。AIGC 将直接修改 HubSpot，完成后自动恢复同步，并记录操作人。`, `The HubSpot project's primary company goes back: "${to}" → "${from}". AIGC writes to HubSpot, sync resumes afterwards, and who did it is recorded.`),
          pick(locale, "确认恢复原公司", "Confirm change back"), () => void run("restore_hubspot"))
        : option(pick(locale, `公司变更有误：将 HubSpot 恢复为「${from}」`, `Sales changed it by mistake: put "${from}" back in HubSpot`),
          pick(locale, "AIGC 将直接修改 HubSpot，完成后自动恢复同步，并记录操作人。", "AIGC writes to HubSpot and sync resumes automatically. Who did it is recorded."),
          pick(locale, "恢复原公司", "Change back in HubSpot"), () => { setError(""); setStep("restore"); }))}
      {can("reassign_request") && (step === "reassign"
        ? otherCustomer
          ? confirmBox(pick(locale, `将把该待受理需求改归「${toCustomer}」，负责销售随之变更为该客户的负责销售，需求将生成新的修订版本。`, `This request moves to ${toCustomer}; its sales owner becomes that customer's sales owner and a new revision is created.`),
            pick(locale, `确认改归 ${toCustomer}`, `Confirm move to ${toCustomer}`), () => void run("reassign_request", { mode: "keep" }))
          : confirmBox(pick(locale, "该公司未对应固定客户，请选择或新建本项目的客户。需求将生成新的修订版本。", "This company has no fixed customer. Choose or create the customer for this project; a new revision is created."),
            pick(locale, "改归所选客户", "Move to the chosen customer"), () => { if (chosenPayload) void run("reassign_request", chosenPayload); },
            <HubSpotCustomerChooser draft={draft} onChange={setDraft} context={ctx} disabled={busy} locale={locale} />, Boolean(chosenPayload))
        : option(otherCustomer ? pick(locale, `项目已变更客户：改归 AIGC 客户「${toCustomer}」`, `The project really changed customer: move it to ${toCustomer}`) : pick(locale, "项目已变更客户：改归其他客户", "The project really changed customer: move it"),
          pick(locale, "尚未受理（待受理），可直接变更。", "Not accepted yet, so it can be moved here."),
          otherCustomer ? pick(locale, `改归 ${toCustomer}`, `Move to ${toCustomer}`) : pick(locale, "改归客户…", "Move to customer…"), () => { setError(""); setStep("reassign"); }))}
      </div>
      {review.accepted && !review.sameCustomer && <Notice tone="info" title={pick(locale, "项目已受理，暂不支持转到其他客户，请联系管理员。", "The project is already accepted. Moving it to another customer is not supported yet; contact an administrator.")} />}
      {!review.actions.length && !(review.accepted && !review.sameCustomer) && <p>{pick(locale, "请在 HubSpot 更正后等待同步。", "Correct it in HubSpot and wait for sync.")}</p>}
    </>}
    {error && <p className="hs-status bad" role="alert">{error}</p>}
  </section>;
}

/** Plan v3 §2.4: "HubSpot 公司与客户" — which AIGC customer each HubSpot company belongs to, shared companies and the company
 * AIGC-created tickets use. Customer managers only; a change affects Projects arriving afterwards. */
export function HubSpotCompanySettings({ clients, locale, localize, onDirtyChange }: { clients: Row[]; locale: HubSpotLocale; localize?: Localize; onDirtyChange?: (dirty: boolean) => void }) {
  const id = useId();
  type Load = { status: "loading" } | { status: "error"; failure: { status: number; message: string; code?: string } } | { status: "ready"; companies: HubSpotCompanySetting[] };
  type Form = { mode: "add" | "edit"; companyId: string; companyName: string; kind: "customer" | "shared"; clientId: string; revision: number | null; start?: string };
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [version, setVersion] = useState(0);
  const [query, setQuery] = useState("");
  const [form, setForm] = useState<Form | null>(null);
  const [removing, setRemoving] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  useEffect(() => {
    let live = true;
    void hubspotRequest<{ companies?: HubSpotCompanySetting[] }>("/api/integrations/hubspot/companies").then(result => {
      if (live) setLoad(result.ok ? { status: "ready", companies: result.data.companies ?? [] } : { status: "error", failure: result });
    });
    return () => { live = false; };
  }, [version]);
  // Unsaved = the open form differs from how it started (an untouched Add form is not unsaved).
  const formKey = (value: Form) => JSON.stringify([value.companyId.trim(), value.companyName.trim(), value.kind, value.clientId]);
  const open = (value: Form) => setForm({ ...value, start: formKey(value) });
  const dirty = Boolean(form && formKey(form) !== form.start);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  const customers = liveClients(clients).slice().sort((a, b) => s(a.name).localeCompare(s(b.name)));
  const customerName = (clientId: string | null) => s(clients.find(client => s(client.id) === s(clientId))?.name);
  const errorText = (failure: { status: number; message: string; code?: string }) => failure.status === 403 ? pick(locale, "需要客户资料管理权限（customers.manage）的项目经理才能查看和修改。", "Only project managers who manage customers can view and change this.")
    : failure.status === 409 && failure.code === "HUBSPOT_CONFLICT" ? pick(locale, "该对应关系已变更（或该公司已有对应关系），列表已刷新，请核对后重试。", "This entry has changed (or the company is already listed). The list was refreshed; check and try again.")
    : failure.status === 422 ? pick(locale, "公司 ID 或客户无效，请核对后重试。", "The company ID or customer is invalid. Check and try again.")
    : hubspotIntakeErrorText(locale, failure, localize);
  const change = async (body: Record<string, unknown>, okText: string) => {
    if (busy) return false;
    setBusy(true); setError(""); setStatus("");
    const result = await hubspotRequest<{ companyId: string }>("/api/integrations/hubspot/companies", body);
    setBusy(false);
    if (!result.ok) { setError(errorText(result)); if (result.status === 409 || result.status === 404) setVersion(value => value + 1); return false; }
    setStatus(okText); setVersion(value => value + 1);
    return true;
  };
  const save = async () => {
    if (!form) return;
    const companyId = form.companyId.trim();
    if (!/^[1-9]\d{0,254}$/.test(companyId)) { setError(pick(locale, "请输入 HubSpot 公司 ID（纯数字）。", "Enter the HubSpot company ID (digits only).")); return; }
    if (form.kind === "customer" && !form.clientId) { setError(pick(locale, "请选择 AIGC 客户。", "Choose an AIGC customer.")); return; }
    const target = form.kind === "customer" ? { clientId: form.clientId } : {};
    const body = form.mode === "add" ? { op: "add", companyId, kind: form.kind, ...target, ...(form.companyName.trim() ? { companyName: form.companyName.trim() } : {}) }
      // 2026-12-11: a company imported without a name (from the server configuration) can be named here; an empty name keeps the stored one.
      : { op: "update", companyId, revision: form.revision, kind: form.kind, ...target, ...(form.companyName.trim() ? { companyName: form.companyName.trim() } : {}) };
    if (await change(body, form.mode === "add" ? pick(locale, "已添加对应。", "Added.") : pick(locale, "已保存修改。", "Saved."))) setForm(null);
  };
  const rows = load.status === "ready" ? load.companies.filter(item => {
    const q = fold(query);
    return !q || [item.companyName, item.companyId, customerName(item.clientId)].some(value => fold(value).includes(q));
  }).sort((a, b) => Number(a.kind === "deseret") - Number(b.kind === "deseret") || Number(a.kind === "shared") - Number(b.kind === "shared")
    || customerName(a.clientId).localeCompare(customerName(b.clientId)) || s(a.companyName || a.companyId).localeCompare(s(b.companyName || b.companyId))) : [];
  const sourceNote = (item: HubSpotCompanySetting) => item.source === "intake" ? pick(locale, "补齐资料时添加", "Added while completing a project")
    : item.source === "env_import" ? pick(locale, "从服务器配置导入", "Imported from server configuration")
    : item.source === "env" ? pick(locale, "服务器配置（启动时自动导入）", "Server configuration (imported at start)") : "";
  const kindBadge = (item: HubSpotCompanySetting) => item.kind === "deseret" ? <span className="hs-pill muted">{pick(locale, "系统对接", "System integration")}</span>
    : item.kind === "shared" ? <span className="hs-pill shared">{pick(locale, "共用公司", "Shared company")}</span> : <span className="hs-pill neutral">{pick(locale, "普通公司", "Regular company")}</span>;
  const errorView = error ? <Notice tone="bad" alert title={error} /> : null;
  const formFields = (value: Form) => <>
    <div className="hs-form">
      {value.mode === "add" && <label className="hs-field"><span>{pick(locale, "HubSpot 公司 ID *", "HubSpot company ID *")}</span>
        <input inputMode="numeric" value={value.companyId} disabled={busy} placeholder={pick(locale, "例如 341576835801", "e.g. 341576835801")} onChange={event => setForm({ ...value, companyId: event.target.value.trim() })} /></label>}
      <label className={value.mode === "add" ? "hs-field" : "hs-field hs-wide"}><span>{pick(locale, "公司名称（选填）", "Company name (optional)")}</span>
        <input name="hubspot-company-name" autoComplete="off" value={value.companyName} maxLength={255} disabled={busy} placeholder={pick(locale, "例如 FITMI Pte Ltd…", "e.g. FITMI Pte Ltd…")} onChange={event => setForm({ ...value, companyName: event.target.value })} /></label>
      <fieldset className="hs-choices hs-choices-row hs-wide"><legend>{pick(locale, "类型", "Type")}</legend>
        <label className="hs-choice"><input type="radio" name={`${id}-kind`} checked={value.kind === "customer"} disabled={busy} onChange={() => setForm({ ...value, kind: "customer" })} />
          <span>{pick(locale, "普通公司", "Regular company")}<small>{pick(locale, "该公司的项目均归属下方所选客户。", "All projects of this company go to the customer below.")}</small></span></label>
        <label className="hs-choice"><input type="radio" name={`${id}-kind`} checked={value.kind === "shared"} disabled={busy} onChange={() => setForm({ ...value, kind: "shared", clientId: "" })} />
          <span>{pick(locale, "共用公司", "Shared company")}<small>{pick(locale, "多个互不相干的个人客户共用，每个项目在补齐资料时单独选客户。", "Several unrelated individual customers share it; each project chooses its customer when completed.")}</small></span></label>
      </fieldset>
      {value.kind === "customer" && <label className="hs-field hs-wide"><span>{pick(locale, "属于 AIGC 客户 *", "AIGC customer *")}</span>
        <select value={value.clientId} disabled={busy} onChange={event => setForm({ ...value, clientId: event.target.value })}><option value="">{pick(locale, "请选择客户", "Select customer")}</option>
          {customers.map(client => <option key={s(client.id)} value={s(client.id)}>{s(client.name)}</option>)}</select></label>}
    </div>
    {errorView}
    <div className="hs-review-buttons"><button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void save()}>{busy ? pick(locale, "正在保存…", "Saving…") : pick(locale, "保存", "Save")}</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => { setForm(null); setError(""); }}>{pick(locale, "取消", "Cancel")}</button></div>
  </>;
  const counts = load.status === "ready" ? { all: load.companies.length, customer: load.companies.filter(item => item.kind === "customer").length, shared: load.companies.filter(item => item.kind === "shared").length } : null;
  const editing = (item: HubSpotCompanySetting) => form?.mode === "edit" && form.companyId === item.companyId;
  return <section className="hs-company-settings" aria-label={pick(locale, "HubSpot 公司与客户", "HubSpot companies and customers")}>
    <div className="hs-settings-bar">
      <label className="hs-field hs-settings-search"><span className="hs-sr">{pick(locale, "搜索公司或客户", "Search companies or customers")}</span>
        <input type="search" value={query} placeholder={pick(locale, "搜索公司名称、ID 或客户…", "Search company name, ID or customer…")} onChange={event => setQuery(event.target.value)} /></label>
      {counts && <span className="hs-settings-count">{pick(locale, `共 ${counts.all} 家 · 普通 ${counts.customer} · 共用 ${counts.shared}`, `${counts.all} companies · ${counts.customer} regular · ${counts.shared} shared`)}</span>}
      {load.status === "ready" && <button type="button" className="primary-button" disabled={busy || Boolean(form)} onClick={() => { setError(""); setStatus(""); setRemoving(""); open({ mode: "add", companyId: "", companyName: "", kind: "customer", clientId: "", revision: null }); }}>{pick(locale, "添加对应", "Add a company")}</button>}
    </div>
    <details className="hs-help"><summary>{pick(locale, "设置生效方式", "How these settings work")}</summary>
      <ul className="hs-notes">
        <li><strong>{pick(locale, "修改的影响：", "Effect of a change: ")}</strong>{pick(locale, "只影响以后进来的项目。已受理的项目以确认时的公司和客户为准；公司在 HubSpot 被改了会进入复核。", "Only projects arriving afterwards. Accepted projects keep the company and customer they were confirmed for; a company change in HubSpot goes to review.")}</li>
        <li><strong>{pick(locale, "建单默认公司：", "Default company for tickets: ")}</strong>{pick(locale, "在 AIGC 直接建需求时，HubSpot 里没有对应的项目，系统要知道把工单挂到哪家公司。客户有多家公司时，标「默认」的那家就是它。", "When a request starts in AIGC there is no HubSpot project, so the system needs to know which company the ticket belongs to. With several companies, the one marked Default is used.")}</li>
        <li><strong>{pick(locale, "共用公司：", "Shared company: ")}</strong>{pick(locale, "例如 Individual 下面挂着很多互不相干的个人客户。标成共用后，系统不会把它整个归给某个客户，每个项目在补齐资料时单独选客户。", "For example, Individual holds many unrelated individual customers. Marked shared, it never belongs to one customer; each project chooses its customer when completed.")}</li>
      </ul></details>
    {form?.mode === "add" && <div className="hs-card hs-settings-form" role="group" aria-label={pick(locale, "添加对应", "Add a company")}>
      <h4 className="hs-card-title">{pick(locale, "添加对应", "Add a company")}</h4>{formFields(form)}</div>}
    {status && <p className="hs-status" role="status">{status}</p>}
    {!form && errorView}
    {load.status === "loading" && <Loading label={pick(locale, "正在载入…", "Loading…")} />}
    {load.status === "error" && <Notice tone="bad" alert title={errorText(load.failure)}>
      <button type="button" className="secondary-button" onClick={() => setVersion(value => value + 1)}>{pick(locale, "重试", "Retry")}</button></Notice>}
    {load.status === "ready" && (rows.length ? <div className="hs-table-wrap"><table className="hs-table hs-settings-table">
      <thead><tr><th scope="col">{pick(locale, "HubSpot 公司", "HubSpot company")}</th><th scope="col">{pick(locale, "属于 AIGC 客户", "AIGC customer")}</th><th scope="col">{pick(locale, "类型", "Type")}</th>
        <th scope="col">{pick(locale, "建单默认", "Default for tickets")}</th><th scope="col" className="hs-col-actions">{pick(locale, "操作", "Actions")}</th></tr></thead>
      <tbody>{rows.map(item => <Fragment key={item.companyId}>
        <tr className={item.kind === "deseret" ? "hs-row-locked" : editing(item) || removing === item.companyId ? "hs-row-active" : undefined}>
          <td data-label={pick(locale, "HubSpot 公司", "HubSpot company")}>{item.companyName ? <strong>{hubspotSanitizeText(item.companyName, locale)}</strong> : <strong className="hs-num">#{item.companyId}</strong>}
            <small>{item.companyName ? `#${item.companyId}` : pick(locale, "未记录名称", "Name not recorded")}{sourceNote(item) ? ` · ${sourceNote(item)}` : ""}</small></td>
          <td data-label={pick(locale, "属于 AIGC 客户", "AIGC customer")}>{item.kind === "shared" ? <small className="hs-inline-muted">{pick(locale, "不固定，每个项目单独选", "Not fixed; chosen per project")}</small>
            : customerName(item.clientId) || (item.kind === "deseret" ? "Deseret Book" : pick(locale, "不在您的客户列表中", "Not in your customer list"))}</td>
          <td data-label={pick(locale, "类型", "Type")}>{kindBadge(item)}</td>
          <td data-label={pick(locale, "建单默认", "Default for tickets")}>{item.kind === "shared" ? <span className="hs-inline-muted">—</span>
            : item.outboundPrimary ? <span className="hs-pill ok">{pick(locale, "默认", "Default")}</span>
            : item.editable && item.revision ? <button type="button" className="row-action" disabled={busy || Boolean(form)} onClick={() => void change({ op: "default", companyId: item.companyId, revision: item.revision }, pick(locale, "已设为默认建单公司。", "Set as the default company."))}>{pick(locale, "设为默认", "Set as default")}</button> : <span className="hs-inline-muted">—</span>}</td>
          <td data-label={pick(locale, "操作", "Actions")} className="hs-col-actions">{!item.editable || !item.revision ? <span className="hs-inline-muted">{pick(locale, "不可修改", "Read only")}</span>
            : <span className="hs-link-actions"><button type="button" className="row-action" disabled={busy || Boolean(form) || Boolean(removing)} onClick={() => { setError(""); setStatus(""); open({ mode: "edit", companyId: item.companyId, companyName: s(item.companyName), kind: item.kind === "shared" ? "shared" : "customer", clientId: s(item.clientId), revision: item.revision }); }}>{pick(locale, "修改", "Edit")}</button>
              <button type="button" className="row-action danger" disabled={busy || Boolean(form) || Boolean(removing)} onClick={() => { setError(""); setStatus(""); setRemoving(item.companyId); }}>{pick(locale, "删除", "Delete")}</button></span>}</td>
        </tr>
        {editing(item) && form && <tr className="hs-inline-row"><td colSpan={5} className="hs-inline-cell">
          <div className="hs-card hs-settings-form" role="group" aria-label={pick(locale, "修改对应", "Edit company")}>
            <h4 className="hs-card-title">{pick(locale, `修改 ${item.companyName ? hubspotSanitizeText(item.companyName, locale) : ""} #${item.companyId}`, `Edit ${item.companyName ? hubspotSanitizeText(item.companyName, locale) : ""} #${item.companyId}`)}</h4>{formFields(form)}</div></td></tr>}
        {removing === item.companyId && item.revision && <tr className="hs-inline-row"><td colSpan={5} className="hs-inline-cell">
          <div className="hs-inline-confirm" role="group" aria-label={pick(locale, "确认删除", "Confirm delete")}>
            <span>{pick(locale, `删除 #${item.companyId} 的对应关系后，该公司今后新增的项目将进入「资料待补齐」；已受理的项目不受影响。`, `After deleting #${item.companyId}, its later projects wait for a customer again; accepted projects are not affected.`)}</span>
            <span className="hs-link-actions"><button type="button" className="danger-button" disabled={busy} onClick={() => void change({ op: "delete", companyId: item.companyId, revision: item.revision }, pick(locale, "已删除对应。", "Deleted.")).then(ok => { if (ok) setRemoving(""); })}>{busy ? pick(locale, "正在删除…", "Deleting…") : pick(locale, "确认删除", "Delete")}</button>
              <button type="button" className="secondary-button" disabled={busy} onClick={() => setRemoving("")}>{pick(locale, "取消", "Cancel")}</button></span></div></td></tr>}
      </Fragment>)}</tbody></table></div>
      : <p className="hs-empty">{query ? pick(locale, "没有匹配的公司。", "No matching company.") : pick(locale, "暂无对应关系。", "No companies yet.")}</p>)}
  </section>;
}
export function HubSpotCompanySettingsDialog({ clients, locale, localize, onClose }: { clients: Row[]; locale: HubSpotLocale; localize?: Localize; onClose: () => void }) {
  // 2026-12-09: a filled-in form closed with Done or × was silently lost; ask first.
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const requestClose = () => { if (dirty) setLeaving(true); else onClose(); };
  const onDirtyChange = useCallback((value: boolean) => { setDirty(value); if (!value) setLeaving(false); }, []);
  return <Dialog locale={locale} size="wide" title={pick(locale, "HubSpot 公司与客户", "HubSpot companies and customers")}
    sub={pick(locale, "每家 HubSpot 公司属于哪个 AIGC 客户。修改会留痕。", "Which AIGC customer each HubSpot company belongs to. Changes are recorded.")}
    onClose={requestClose} footer={leaving
      ? <div className="hs-leave" role="alertdialog" aria-label={pick(locale, "有未保存的修改", "Unsaved changes")}>
        <span>{pick(locale, "表单里还有没保存的内容，关闭后会丢失。", "The form has unsaved changes that will be lost.")}</span>
        <button type="button" className="secondary-button" onClick={() => setLeaving(false)}>{pick(locale, "继续编辑", "Keep editing")}</button>
        <button type="button" className="danger-button" onClick={onClose}>{pick(locale, "放弃并关闭", "Discard and close")}</button></div>
      : <button type="button" className="secondary-button" onClick={requestClose}>{pick(locale, "完成", "Done")}</button>}>
    <HubSpotCompanySettings clients={clients} locale={locale} localize={localize} onDirtyChange={onDirtyChange} />
  </Dialog>;
}

/** Inline badges plus the diff/reconcile entry points that the summary authorises. */
export function HubSpotLinkActions({ link, locale, refresh, localize, badges = false }: {
  link: HubSpotLinkSummary; locale: HubSpotLocale; refresh: () => void; localize?: Localize; badges?: boolean;
}) {
  const [open, setOpen] = useState<"diff" | "reconcile" | null>(null);
  return <span className="hs-link-actions">
    {badges && <><HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} /><HubSpotSyncBadge state={link.syncState} locale={locale} /><HubSpotFlags flags={link.flags} locale={locale} stage={link.stage} /></>}
    {link.actions.includes("diff") && <button type="button" className="row-action" onKeyDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); setOpen("diff"); }}>{pick(locale, "核对差异", "Review diff")}</button>}
    {link.actions.includes("reconcile") && <button type="button" className="row-action" onKeyDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); setOpen("reconcile"); }}>{pick(locale, "核对写入结果", "Review write result")}</button>}
    {open === "diff" && link.actions.includes("diff") && <HubSpotDiffDialog link={link} locale={locale} localize={localize} onClose={() => setOpen(null)} onDone={() => { setOpen(null); refresh(); }} />}
    {open === "reconcile" && link.actions.includes("reconcile") && <HubSpotReconcileDialog link={link} locale={locale} localize={localize} onClose={() => setOpen(null)} onDone={refresh} />}
  </span>;
}

export function HubSpotRequestComparison({ summary, link, localStatus, progress, locale, refresh, localize }: {
  summary: HubSpotPlatformSummary; link: HubSpotLinkSummary; localStatus: string; progress: string;
  locale: HubSpotLocale; refresh: () => void; localize: Localize;
}) {
  return <section className="hs-card hs-comparison" aria-label={pick(locale, "立项与工单对照", "Intake and ticket comparison")}>
    <dl className="hs-facts">
      <div><dt>{pick(locale, "本地立项状态", "Local intake status")}</dt><dd>{localStatus}</dd></div>
      {progress ? <div><dt>{pick(locale, "本地项目进度", "Local project progress")}</dt><dd>{progress}</dd></div> : null}
      <div><dt>{pick(locale, "HubSpot 工单阶段", "HubSpot ticket stage")}</dt><dd><HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} prefixed={false} /></dd></div>
      <div><dt>{pick(locale, "同步情况", "Sync status")}</dt><dd><HubSpotSyncBadge state={link.syncState} locale={locale} /></dd></div>
      <div className="wide"><dt>{pick(locale, "来源语种核对", "Source language check")}</dt><dd>{sourceLanguageNote(link, locale)}</dd></div>
    </dl>
    <p>{hubspotPolicyText(summary, locale)}</p>
    <HubSpotFlags flags={link.flags.filter(flag => flag !== "default_region_assumed")} locale={locale} stage={link.stage} />
    <HubSpotLinkActions link={link} locale={locale} refresh={refresh} localize={localize} />
  </section>;
}

/* ---------- diff / resolve ---------- */
type DiffRow = { key: string; label: string; base: string; local: string | null; remote: string };
export function hubspotDiffRows(dto: HubSpotDiffDTO, locale: HubSpotLocale): DiffRow[] {
  const b = dto.base, r = dto.remote, l = dto.local;
  const lang = (value: unknown) => value ? `${hubspotLanguageLabel(s(value), locale)}${mappedCode(s(value)) ? ` · ${mappedCode(s(value))}` : ""}` : "";
  const codes = (value: unknown) => { try { const list = JSON.parse(s(value) || "[]"); return Array.isArray(list) ? list.join(" / ") : ""; } catch { return ""; } };
  const videos = (value: unknown) => { try { const list = JSON.parse(s(value) || "[]"); return Array.isArray(list) && list.length ? String(list.length) : ""; } catch { return ""; } };
  const stage = (value: unknown) => value ? hubspotStageLabel(hubspotStageName(value), locale) : "";
  const priority = (value: unknown) => { const key = s(value).toUpperCase(); return key ? pick(locale, ...(PRIORITIES[key] ?? [s(value), s(value)])) : ""; };
  const rows: DiffRow[] = [
    { key: "subject", label: pick(locale, "项目名称", "Name"), base: s(b.subject), local: l ? s(l.title) : null, remote: s(r.subject) },
    { key: "content", label: pick(locale, "需求说明", "Brief"), base: s(b.content), local: l ? s(l.requirements) : null, remote: s(r.content) },
    { key: "target_completion_date", label: pick(locale, "目标完成日期", "Target completion date"), base: hubspotDate(b.target_completion_date), local: l ? hubspotDate(l.due_date) : null, remote: hubspotDate(r.target_completion_date) },
    { key: "aigc_language", label: pick(locale, "制作语种", "Language"), base: lang(b.aigc_language), local: l ? codes(l.language_codes) : null, remote: lang(r.aigc_language) },
    { key: "planned_video_quantity", label: pick(locale, "计划片数", "Planned quantity"), base: s(b.planned_video_quantity), local: l ? videos(l.videos_json) : null, remote: s(r.planned_video_quantity) },
    { key: "hs_ticket_priority", label: pick(locale, "优先级", "Priority"), base: priority(b.hs_ticket_priority), local: null, remote: priority(r.hs_ticket_priority) },
    { key: "aigc_video_duration", label: pick(locale, "视频时长", "Video duration"), base: s(b.aigc_video_duration), local: null, remote: s(r.aigc_video_duration) },
    { key: "aigc_video_style", label: pick(locale, "视频风格", "Video style"), base: styleLabel(s(b.aigc_video_style), locale), local: null, remote: styleLabel(s(r.aigc_video_style), locale) },
    { key: "aigc_start_date", label: pick(locale, "开始日期", "Start date"), base: hubspotDate(b.aigc_start_date), local: null, remote: hubspotDate(r.aigc_start_date) },
    { key: "hs_pipeline_stage", label: pick(locale, "HubSpot 阶段", "HubSpot stage"), base: stage(b.hs_pipeline_stage), local: null, remote: stage(r.hs_pipeline_stage) },
    { key: "rework_reason", label: pick(locale, "返修原因", "Rework reason"), base: reworkReasonLabel(s(b.rework_reason), locale), local: null, remote: reworkReasonLabel(s(r.rework_reason), locale) },
    { key: "rework_status", label: pick(locale, "返修状态", "Rework status"), base: reworkStatusLabel(s(b.rework_status), locale), local: null, remote: reworkStatusLabel(s(r.rework_status), locale) },
    { key: "rework_notes", label: pick(locale, "返修说明", "Rework notes"), base: s(b.rework_notes), local: null, remote: s(r.rework_notes) },
    { key: "hold_reason", label: pick(locale, "挂起原因", "Hold reason"), base: s(b.hold_reason), local: null, remote: s(r.hold_reason) },
  ];
  return rows.map(row => ({ ...row, base: hubspotSanitizeText(row.base, locale), remote: hubspotSanitizeText(row.remote, locale), local: row.local == null ? null : hubspotSanitizeText(row.local, locale) }))
    .filter(row => row.base || row.remote || row.local);
}
const PRIORITIES: Record<string, [string, string]> = { LOW: ["低", "Low"], MEDIUM: ["中", "Medium"], HIGH: ["高", "High"], URGENT: ["紧急", "Urgent"] };
/** Round 7A, Codex review 7 (N02-B): the Ticket a create received or read back is another AIGC project's or request's own.
 * Nothing here can confirm it. Which project the Ticket is of is decided in HubSpot, by its administrator (round 7A,
 * decided 2026-12-16; design §11.9). */
function HeldElsewhere({ held, locale }: { held: "hidden" | "visible"; locale: HubSpotLocale }) {
  return <Notice tone="warn" title={pick(locale, "该工单已属于另一个项目", "This ticket belongs to another project")}><p>{pick(locale,
    `HubSpot 为本次建单返回的工单，已由另一个 AIGC 项目或需求关联${held === "hidden" ? "，此处不显示工单编号及内容" : ""}。此处无法确认本次建单结果。请勿重复建单。请联系 HubSpot 管理员处理。`,
    `The ticket returned by HubSpot is already linked to another AIGC project or request${held === "hidden" ? ", so its number and content are not shown here" : ""}. Creation cannot be confirmed here. Do not create a duplicate. Contact the HubSpot administrator.`)}</p></Notice>;
}
export function HubSpotDiffDialog({ link, locale, localize, onClose, onDone }: {
  link: HubSpotLinkSummary; locale: HubSpotLocale; localize?: Localize; onClose: () => void; onDone: () => void;
}) {
  const [state, setState] = useState<{ phase: "loading" | "ready" | "error"; dto?: HubSpotDiffDTO; message?: string }>({ phase: "loading" });
  const [choice, setChoice] = useState<HubSpotDecision | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [reload, setReload] = useState(0);
  const [conflictReload, setConflictReload] = useState(false);
  const submitLock = useRef(false);
  // A timed-out or retried submission must reuse one receipt so the server can recognise the replay.
  const receipt = useRef<{ key: string; id: string } | null>(null);
  useEffect(() => {
    let live = true;
    void hubspotRequest<HubSpotDiffDTO>(`/api/integrations/hubspot/links/${encodeURIComponent(link.id)}/diff`).then(result => {
      if (!live) return;
      setChoice("");
      setState(result.ok ? { phase: "ready", dto: result.data } : { phase: "error", message: hubspotErrorText(locale, result.status, result.message, localize) });
    });
    return () => { live = false; };
  }, [link.id, locale, localize, reload]);
  const dto = state.dto;
  const rework = (link.stage === "Rework" && !link.localRework) || link.flags.includes("external_rework");
  const hold = link.stage === "On Hold" || link.flags.includes("external_hold");
  const projectLinked = Boolean(link.projectId);
  const submit = async () => {
    if (!dto || !choice) { if (!choice) setError(pick(locale, "请选择一项裁决。", "Choose a decision.")); return; }
    if (submitLock.current) return;
    submitLock.current = true;
    setBusy(true); setError(""); setConflictReload(false);
    const key = JSON.stringify([link.id, dto.linkRevision, choice, dto.baseHash, dto.remoteHash, dto.expectedRevision, dto.expectedPlanVersion]);
    if (receipt.current?.key !== key) receipt.current = { key, id: browserRandomUUID() };
    const result = await hubspotRequest<{ syncState: HubSpotSyncState; changeRequestId?: string }>(`/api/integrations/hubspot/links/${encodeURIComponent(link.id)}/resolve`, {
      decision: choice, receiptId: receipt.current.id, baseHash: dto.baseHash, remoteHash: dto.remoteHash,
      expectedRevision: dto.expectedRevision, expectedPlanVersion: dto.expectedPlanVersion, linkRevision: dto.linkRevision,
    });
    submitLock.current = false;
    setBusy(false);
    if (!result.ok) { setError(hubspotErrorText(locale, result.status, result.message, localize)); setConflictReload(result.status === 409); return; }
    setDone(result.data.changeRequestId ? pick(locale, "裁决已记录，并已为已立项项目生成变更申请。", "Decision recorded; a change request was created for the project.")
      : pick(locale, `裁决已记录，当前状态：${hubspotSyncLabel(result.data.syncState, locale)}。`, `Decision recorded. Current state: ${hubspotSyncLabel(result.data.syncState, locale)}.`));
  };
  const options: [HubSpotDecision, string, string][] = [
    ["keep_local", pick(locale, "保留本地内容", "Keep local version"), pick(locale, "远端变化留作记录，本地需求与规划版本不变。", "The remote change is kept on record; the local request and plan stay the same.")],
    ["accept_remote", pick(locale, "采纳 HubSpot 远端内容", "Use HubSpot version"), projectLinked
      ? pick(locale, "项目已立项：生成变更申请，不直接修改项目。", "The project exists: a change request is created instead of editing it.")
      : pick(locale, "按远端更新需求内容，规划版本随之推进。", "The request follows HubSpot and the plan version advances.")],
  ];
  const footer = done ? <button type="button" className="primary-button" onClick={onDone}>{pick(locale, "完成", "Done")}</button> : <>
    <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>{pick(locale, "取消", "Cancel")}</button>
    {dto?.actions.length ? <button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy || state.phase !== "ready"} onClick={() => void submit()}>
      {busy ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "确认裁决", "Confirm decision")}</button> : null}</>;
  return <Dialog locale={locale} size="wide" busy={busy} onClose={onClose} title={rework ? pick(locale, "核对 HubSpot 外部返修", "Review HubSpot rework") : pick(locale, "核对 HubSpot 差异", "Review HubSpot changes")}
    sub={<><span className="hs-num">HubSpot #{s(link.ticketId)}</span>{link.subject ? ` · ${hubspotSanitizeText(link.subject, locale)}` : ""}</>} footer={footer}>
    <div className="hs-chips"><HubSpotSyncBadge state={link.syncState} locale={locale} /><HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} /><HubSpotFlags flags={link.flags} locale={locale} stage={link.stage} /></div>
    {rework && <Notice tone="warn" title={pick(locale, "外部返修只进入核对", "HubSpot rework only enters review")}>
      <p>{pick(locale, "不改变本地规划、质检或签批，也不写回 HubSpot。需要返修时由销售在客户反馈中提交修改意见；远端解除返修前自动结单保持暂停。", "Local planning, QC and sign-off are unchanged and nothing is written to HubSpot. Sales submits revision comments as customer feedback. Auto-close stays paused until HubSpot leaves Rework.")}</p>
      <dl className="hs-facts">{link.reworkReason && <div><dt>{pick(locale, "返修原因", "Rework reason")}</dt><dd>{reworkReasonLabel(link.reworkReason, locale)}</dd></div>}
        {link.reworkStatus && <div><dt>{pick(locale, "返修状态", "Rework status")}</dt><dd>{reworkStatusLabel(link.reworkStatus, locale)}</dd></div>}
        {link.reworkNotes && <div className="wide"><dt>{pick(locale, "返修说明", "Rework notes")}</dt><dd>{link.reworkNotes}</dd></div>}</dl></Notice>}
    {hold && <Notice tone="warn" title={pick(locale, "HubSpot 外部挂起", "On hold in HubSpot")}><p>{pick(locale, "该工单的出站写入与自动结单已暂停。", "Outbound writes and auto-close are paused for this ticket.")}{link.holdReason ? ` ${pick(locale, "挂起原因：", "Reason: ")}${link.holdReason}` : ""}</p></Notice>}
    {state.phase === "loading" && <Loading label={pick(locale, "正在读取三方差异…", "Loading differences…")} />}
    {state.phase === "error" && <div className="hs-notice bad" role="alert"><strong>{pick(locale, "差异读取失败", "Could not load differences")}</strong><div>{state.message}</div>
      <button type="button" className="secondary-button" onClick={() => { setState({ phase: "loading" }); setReload(value => value + 1); }}>{pick(locale, "重新载入", "Reload")}</button></div>}
    {dto?.heldElsewhere && <HeldElsewhere held={dto.heldElsewhere} locale={locale} />}
    {dto && dto.heldElsewhere !== "hidden" && <>
      <div className="hs-table-wrap"><table className="hs-diff">
        <caption className="hs-sr">{pick(locale, "字段差异", "Field differences")}</caption>
        <thead><tr><th scope="col">{pick(locale, "字段", "Field")}</th><th scope="col">{pick(locale, "基线", "Base")}</th><th scope="col">{pick(locale, "AIGC 本地", "AIGC local")}</th><th scope="col">{pick(locale, "HubSpot 远端", "HubSpot remote")}</th></tr></thead>
        <tbody>{hubspotDiffRows(dto, locale).map(row => {
          const remoteChanged = row.remote !== row.base, localChanged = row.local != null && row.local !== row.base && row.key !== "aigc_language" && row.key !== "planned_video_quantity";
          return <tr key={row.key}><th scope="row">{row.label}</th>
            <td data-label={pick(locale, "基线", "Base")}>{row.base || "—"}</td>
            <td data-label={pick(locale, "AIGC 本地", "AIGC local")} className={localChanged ? "changed local" : ""}>{row.local == null ? <span className="hs-muted">{pick(locale, "本地无此字段", "Not stored locally")}</span> : row.local || "—"}</td>
            <td data-label={pick(locale, "HubSpot 远端", "HubSpot remote")} className={remoteChanged ? "changed" : ""}>{row.remote || "—"}{remoteChanged ? <span className="hs-sr">{pick(locale, "（已变更）", "(changed)")}</span> : null}</td></tr>;
        })}</tbody></table></div>
      {done ? <Notice tone="ok" title={done} /> : dto.actions.length ? <fieldset className="hs-choices"><legend>{pick(locale, "裁决 *", "Decision *")}</legend>
        {options.map(([value, label, help]) => { const allowed = dto.actions.includes(value); return <label key={value} className={`hs-choice${allowed ? "" : " off"}`}>
          <input type="radio" name={`hs-decision-${link.id}`} value={value} checked={choice === value} disabled={!allowed || busy} onChange={() => { setChoice(value); setError(""); }} />
          <span>{label}<small>{allowed ? help : pick(locale, "当前不可选。", "Not available now.")}</small></span></label>; })}</fieldset>
        : dto.heldElsewhere ? null : <Notice tone="info" title={pick(locale, "当前没有可执行的裁决", "No decision is available")}><p>{pick(locale, "需要项目负责人权限，或该冲突须先在 HubSpot 侧处理。", "A project manager decides, or the conflict must be handled in HubSpot first.")}</p></Notice>}
    </>}
    {error && <div className="hs-notice bad" role="alert"><strong>{error}</strong>
      {conflictReload && <button type="button" className="secondary-button" onClick={() => { setError(""); setConflictReload(false); setState({ phase: "loading" }); setReload(value => value + 1); }}>
        {pick(locale, "重新加载", "Reload")}</button>}</div>}
  </Dialog>;
}

/* ---------- reconcile in-flight writes ---------- */
type UncertainItem = { sequence: string; operation: "patch" | "create" | "note" | "update"; dispatchedMs: number; resultCode: string | null; remoteObjectId: string | null;
  /** N02-B (Codex review 7): the Ticket this write received is another project's own (`hidden`: not named here). */
  heldElsewhere?: "hidden" | "visible" };
export function HubSpotReconcileDialog({ link, locale, localize, onClose, onDone }: {
  link: HubSpotLinkSummary; locale: HubSpotLocale; localize?: Localize; onClose: () => void; onDone: () => void;
}) {
  const [items, setItems] = useState<UncertainItem[] | null>(null);
  /** N02-B (Codex review 7): what this link's create received or read back is another project's own Ticket. */
  const [held, setHeld] = useState<"hidden" | "visible" | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "reconcile" | "adjudicate">("");
  const [message, setMessage] = useState<{ tone: "ok" | "bad" | "warn"; text: string } | null>(null);
  const [certificate, setCertificate] = useState("");
  const [reload, setReload] = useState(0);
  const base = `/api/integrations/hubspot/links/${encodeURIComponent(link.id)}/uncertain`;
  useEffect(() => {
    let live = true;
    void hubspotRequest<{ items: UncertainItem[]; heldElsewhere?: "hidden" | "visible" }>(base).then(result => {
      if (!live) return;
      if (result.ok) { setItems(result.data.items ?? []); setHeld(result.data.heldElsewhere ?? null); setLoadError(""); } else setLoadError(hubspotErrorText(locale, result.status, result.message, localize));
    });
    return () => { live = false; };
  }, [base, locale, localize, reload]);
  const operation = (value: string) => value === "create" ? pick(locale, "外建工单", "Create ticket") : value === "note" ? pick(locale, "外部备注", "External note") : value === "update" ? pick(locale, "补写开始日期", "Start date update") : pick(locale, "结单写回", "Close writeback");
  const lock = useRef(false);
  const verifyReceiptPending = link.flags.includes("verify_completion_receipt");
  const reconcile = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy("reconcile"); setMessage(null);
    const result = await hubspotRequest<{ reconciled?: number }>(base, {});
    lock.current = false;
    setBusy("");
    if (!result.ok) { setMessage({ tone: "bad", text: hubspotErrorText(locale, result.status, result.message, localize) }); return; }
    if (Number(result.data?.reconciled ?? 0) === 0) {
      // N02-B: a certificate of non-application is no way out for a create that HubSpot answered, so it is not suggested.
      if (held) { setMessage({ tone: "warn", text: pick(locale, "HubSpot 返回的工单已属于另一个项目，本次建单无法通过对账确认，也不能提交未生效证明；请联系 HubSpot 管理员处理。",
        "The ticket HubSpot returned belongs to another project: reconciling cannot confirm this create, and no non-application certificate applies. Ask the HubSpot administrator to resolve it.") }); return; }
      setMessage({ tone: "warn", text: pick(locale, "未找到能证明写入已生效的证据，状态保持「结果未确认」。可稍后再次对账，或在确认 HubSpot 明确拒收后提交未生效证明。",
        "No evidence proves the write took effect, so it stays unconfirmed. Reconcile again later, or submit a non-application certificate once HubSpot's rejection is confirmed.") });
      return;
    }
    setMessage({ tone: "ok", text: pick(locale, "只读对账已确认写入生效，结果已刷新。", "Reconciliation confirmed the write took effect; results were refreshed.") });
    onDone(); setItems(null); setReload(value => value + 1);
  };
  const adjudicate = async () => {
    let parsed: unknown;
    try { parsed = JSON.parse(certificate); } catch { parsed = null; }
    const valid = parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).sort().join() === "approvals,proposal" &&
      Array.isArray((parsed as Row).approvals) && ((parsed as Row).approvals as unknown[]).length === 2 &&
      typeof (parsed as Row).proposal === "object" && s(((parsed as Row).proposal as Row)?.linkId) === link.id;
    if (!valid) { setMessage({ tone: "bad", text: pick(locale, "证明文件格式不符：须为本工单的签批提案与两份独立签名。", "The certificate must contain this ticket's proposal and two independent approvals.") }); return; }
    if (lock.current) return;
    lock.current = true;
    setBusy("adjudicate"); setMessage(null);
    const result = await hubspotRequest<{ receiptId: string }>(`${base}/adjudicate`, parsed as Record<string, unknown>);
    lock.current = false;
    setBusy("");
    if (!result.ok) { setMessage({ tone: "bad", text: hubspotErrorText(locale, result.status, result.message, localize) }); return; }
    setCertificate("");
    setMessage({ tone: "ok", text: pick(locale, "未生效证明已登记，队首已推进。", "Non-application recorded; the queue advanced.") });
    onDone(); setItems(null); setReload(value => value + 1);
  };
  return <Dialog locale={locale} size="wide" busy={Boolean(busy)} onClose={onClose} title={pick(locale, "核对在途写入", "Reconcile in-flight writes")}
    sub={<><span className="hs-num">HubSpot #{s(link.ticketId)}</span>{link.subject ? ` · ${hubspotSanitizeText(link.subject, locale)}` : ""}</>}
    footer={<><button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={onClose}>{pick(locale, "关闭", "Close")}</button>
      <button type="button" className="primary-button" aria-busy={busy === "reconcile" || undefined} disabled={Boolean(busy) || (!items?.length && !verifyReceiptPending)} onClick={() => void reconcile()}>
        {busy === "reconcile" ? pick(locale, "正在对账…", "Reconciling…") : pick(locale, "只读对账", "Reconcile (read only)")}</button></>}>
    <p className="hs-muted">{pick(locale, "以下写入已派发但结果未确认。系统不会自动重发；只读对账会重新读取 HubSpot 并按证据处理。", "These writes were dispatched without a confirmed result. Nothing is resent automatically; reconciliation re-reads HubSpot and acts on evidence.")}</p>
    {held && <HeldElsewhere held={held} locale={locale} />}
    {items === null && !loadError && <Loading label={pick(locale, "正在读取在途写入…", "Loading in-flight writes…")} />}
    {loadError && <div className="hs-notice bad" role="alert"><strong>{pick(locale, "读取失败", "Could not load")}</strong><div>{loadError}</div>
      <button type="button" className="secondary-button" onClick={() => { setLoadError(""); setReload(value => value + 1); }}>{pick(locale, "重新载入", "Reload")}</button></div>}
    {items && !items.length && (verifyReceiptPending
      ? <div className="hs-notice warn" role="status"><strong>{pick(locale, "等待核对外部 Completed 回执", "Awaiting external Completed receipt verification")}</strong>
          <span>{pick(locale, "HubSpot 工单已转为 Completed，且无本地出站记录；点击「只读对账」将按本地最终交付签批回执核对，未核对前保持待复核。", "HubSpot marks this ticket Completed outside our outbox. Reconciling checks it against a signed local delivery receipt; review remains active until verified.")}</span></div>
      : <p className="hs-empty">{pick(locale, "没有待核对的在途写入。", "No in-flight writes need reconciling.")}</p>)}
    {items && items.length > 0 && <div className="hs-table-wrap"><table className="hs-table compact">
      <thead><tr><th scope="col">{pick(locale, "序号", "Sequence")}</th><th scope="col">{pick(locale, "动作", "Action")}</th><th scope="col">{pick(locale, "派发时间", "Dispatched")}</th><th scope="col">{pick(locale, "回执", "Receipt")}</th></tr></thead>
      <tbody>{items.map(item => <tr key={item.sequence}><td className="hs-num" data-label={pick(locale, "序号", "Sequence")}>{item.sequence}</td><td data-label={pick(locale, "动作", "Action")}>{operation(item.operation)}</td>
        <td className="hs-num" data-label={pick(locale, "派发时间", "Dispatched")}>{new Date(item.dispatchedMs).toISOString().slice(0, 16).replace("T", " ")} UTC</td>
        <td data-label={pick(locale, "回执", "Receipt")}>{item.resultCode ? pick(locale, "结果未确认", "Result unconfirmed") : pick(locale, "无回执", "No receipt")}{item.remoteObjectId ? <small className="hs-num">#{item.remoteObjectId}</small> : item.heldElsewhere ? <small>{pick(locale, "已属于另一个项目", "Another project's")}</small> : null}</td></tr>)}</tbody></table></div>}
    {message && <div className={`hs-notice ${message.tone}`} role={message.tone === "ok" ? "status" : "alert"}><strong>{message.text}</strong></div>}
    {items && items.some(item => !(item.operation === "create" && (item.remoteObjectId || item.heldElsewhere))) && <details className="hs-advanced"><summary>{pick(locale, "提交双人签批的未生效证明", "Submit a dual-approved non-application certificate")}</summary>
      <p className="hs-muted">{pick(locale, "仅在已核实 HubSpot 明确拒收且不会迟到生效后使用。粘贴离线签批生成的完整文件。", "Use only after confirming HubSpot definitively rejected the write. Paste the complete offline-signed file.")}</p>
      <label className="hs-field"><span>{pick(locale, "签批文件", "Signed certificate")}</span><textarea rows={4} value={certificate} onChange={event => setCertificate(event.target.value)} spellCheck={false} /></label>
      <button type="button" className="secondary-button" disabled={Boolean(busy) || !certificate.trim()} aria-busy={busy === "adjudicate" || undefined} onClick={() => void adjudicate()}>
        {busy === "adjudicate" ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "提交证明", "Submit certificate")}</button></details>}
  </Dialog>;
}

/* ---------- touchpoint A: PM acceptance scope ---------- */
export type HubSpotAcceptanceValue = { scope: "" | "project" | "task"; taskId: string };
export type HubSpotAcceptanceState = {
  link: HubSpotLinkSummary | null; blocked: string[]; notices: string[]; code: string | null;
  mode: "auto" | "choose"; options: { id: string; label: string }[]; allowProject: boolean;
  /** D-SYNC-1: set when the request came from a HubSpot Project instead of a Ticket. */
  project?: HubSpotProjectLinkSummary;
  /** Iteration A (2026-12-10): what HubSpot gets on acceptance. Tickets are no longer created then: a task gets its Ticket once
   * people are assigned and production starts, unless the Project already has Tickets or creation is off. */
  autoTickets?: { mode: "later" } | { mode: "existing"; count: number } | { mode: "off" };
};
/** Mirrors acceptedHubSpotScope: the ticket binds to one language task or an explicit whole-project scope. */
export function hubspotAcceptance(summary: HubSpotPlatformSummary | null | undefined, request: Row | null, plannedLanguages: string[][], projectTasks: Row[], locale: HubSpotLocale, planningOnly = false): HubSpotAcceptanceState | null {
  if (!request || !hubspotActive(summary)) return null;
  const link = hubspotLinkForRequest(summary, request.id);
  if (!link && request.creation_mode !== "hubspot_intake") return null;
  const blocked: string[] = [], notices: string[] = [];
  // D-SYNC-1 §9.4: a Project-sourced request has no Ticket scope to choose. Its Tickets are linked per language task later.
  const projectLink = link ? null : hubspotProjectLinkForRequest(summary, request.id);
  if (projectLink) {
    // Plan v3 §2.3: while the company change is under review the HubSpot details are withheld, so the stage reads as
    // unknown. Point to the review instead of reporting a stage the PM cannot act on.
    if (projectLink.companyReview && projectLink.syncState === "pending_review") blocked.push(pick(locale, ...COMPANY_REVIEW_BLOCK));
    else if (!["synced", "outbox_pending"].includes(projectLink.syncState)) blocked.push(pick(locale, `HubSpot 项目当前为「${hubspotSyncLabel(projectLink.syncState, locale)}」，请先完成核对。`, `The HubSpot project is "${hubspotSyncLabel(projectLink.syncState, locale)}". Resolve it first.`));
    if (!projectLink.companyReview && projectLink.stage !== "Planning" && projectLink.stage !== "Execution") blocked.push(pick(locale, `HubSpot 项目阶段为「${hubspotProjectStageLabel(projectLink.stage, locale)}」，不能受理。`, `The HubSpot project stage is "${hubspotProjectStageLabel(projectLink.stage, locale)}" and cannot be accepted.`));
    // Iteration A (2026-12-10): a Project may be accepted before its videos are split ("plan videos later").
    if (!plannedLanguages.length && !planningOnly) blocked.push(pick(locale, "请至少核定 1 片视频。", "Confirm at least one video."));
    // Iteration A: one status line replaces the old "already has N tickets" notice. S3 holds new Tickets while the HubSpot
    // Project has unlinked ones, and creates none when creation is off, read-only or limited to an allowlist.
    const autoTickets: HubSpotAcceptanceState["autoTickets"] = !summary.createEnabled ? { mode: "off" }
      : projectLink.ticketCount ? { mode: "existing", count: projectLink.ticketCount }
      : { mode: "later" };
    return { link: null, blocked, notices, code: null, mode: "auto", options: [], allowProject: false, project: projectLink, autoTickets };
  }
  if (!link) return { link: null, blocked: [pick(locale, "未找到对应的 HubSpot 工单，请先同步后再受理。", "The HubSpot ticket is not visible. Sync before accepting.")], notices, code: null, mode: "auto", options: [], allowProject: false };
  if (link.bindingMode === "aigc_origin" && !link.ticketId) return null;
  if (!["synced", "outbox_pending"].includes(link.syncState)) blocked.push(pick(locale, `工单当前为「${hubspotSyncLabel(link.syncState, locale)}」，请先完成核对。`, `The ticket is "${hubspotSyncLabel(link.syncState, locale)}". Resolve it first.`));
  if (!link.stage || ["Draft", "Rework", "On Hold", "Completed"].includes(link.stage)) blocked.push(pick(locale, `HubSpot 阶段为「${hubspotStageLabel(link.stage, locale)}」，不能受理。`, `The HubSpot stage is "${hubspotStageLabel(link.stage, locale)}" and cannot be accepted.`));
  const code = mappedCode(link.sourceLanguage);
  if (!code) blocked.push(pick(locale, `工单语种「${hubspotLanguageLabel(link.sourceLanguage, locale)}」未映射为制作语种，请先在 HubSpot 修正。`, `The ticket language "${hubspotLanguageLabel(link.sourceLanguage, locale)}" has no production mapping. Correct it in HubSpot first.`));
  const planned = plannedLanguages.length;
  if (link.plannedQuantity != null && link.plannedQuantity !== planned) notices.push(pick(locale, `工单计划 ${link.plannedQuantity} 片，本次核定 ${planned} 片，将以核定片数为准。`, `The ticket plans ${link.plannedQuantity} videos; you confirmed ${planned}. The confirmed number is used.`));
  if (link.plannedQuantity == null) notices.push(pick(locale, `工单未填写片数，本次核定 ${planned} 片。`, `The ticket has no quantity; you confirmed ${planned}.`));
  if (!planned) blocked.push(pick(locale, "请至少核定 1 片视频。", "Confirm at least one video."));
  // Mirrors acceptedHubSpotScope (db/hubspot-workflow.ts): the server considers every language task of the project
  // after acceptance (terminated ones included). It binds a whole project only on an explicit "project" choice when all
  // tasks use the ticket language, an explicit eligible task, or the single eligible task when exactly one exists.
  let mode: HubSpotAcceptanceState["mode"] = "auto", options: HubSpotAcceptanceState["options"] = [], allowProject = false;
  if (code && planned) {
    const plannedFlat = plannedLanguages.flat(), plannedMatching = plannedFlat.filter(item => sameHubSpotLanguage(item, code)).length;
    if (!request.project_id) {
      // A new project's tasks are exactly the planned ones; their IDs do not exist until acceptance.
      if (!plannedMatching) blocked.push(pick(locale, `规划中没有工单语种 ${code} 的任务。`, `No planned task uses the ticket language ${code}.`));
      else if (plannedMatching > 1 && plannedMatching === plannedFlat.length) { mode = "choose"; allowProject = true; }
      else if (plannedMatching > 1) blocked.push(pick(locale, `规划中有 ${plannedMatching} 个 ${code} 任务并含其他语种，无法确定工单范围。请拆分立项或只保留一个 ${code} 任务。`, `The plan has ${plannedMatching} ${code} tasks plus other languages, so the ticket scope is ambiguous. Split the project or keep one ${code} task.`));
    } else {
      const tasks = projectTasks.filter(task => s(task.project_id) === s(request.project_id));
      const eligible = tasks.filter(task => sameHubSpotLanguage(s(task.language_code), code));
      options = eligible.map(task => ({ id: s(task.id), label: [s(task.video_name), s(task.language) || s(task.language_code)].filter(Boolean).join(" · ") + (s(task.status) === "已终止" ? pick(locale, "（已终止）", " (terminated)") : "") }));
      allowProject = tasks.length > 0 && eligible.length === tasks.length && plannedFlat.every(item => sameHubSpotLanguage(item, code));
      if (eligible.length) mode = "choose";
      else if (plannedMatching > 1 && plannedMatching === plannedFlat.length && !tasks.length) { mode = "choose"; allowProject = true; }
      else if (plannedMatching !== 1) blocked.push(pick(locale, `项目中没有可绑定的 ${code} 语言任务，无法确定工单范围。`, `The project has no ${code} language task to bind, so the ticket scope is ambiguous.`));
    }
  }
  return { link, blocked, notices, code, mode, options, allowProject };
}
export function hubspotAcceptancePayload(state: HubSpotAcceptanceState | null, value: HubSpotAcceptanceValue): Record<string, string> | null {
  if (!state) return {};
  if (state.blocked.length) return null;
  if (state.mode === "choose") {
    if (value.scope === "project" && state.allowProject) return { hubspotScope: "project" };
    if (value.scope === "task" && state.options.some(option => option.id === value.taskId)) return { hubspotLanguageProjectId: value.taskId };
    return null;
  }
  return {};
}
/** Iteration A (2026-12-10): one line on what happens in HubSpot after acceptance (no Ticket is created at acceptance). */
function HubSpotAutoTickets({ value, locale }: { value: NonNullable<HubSpotAcceptanceState["autoTickets"]>; locale: HubSpotLocale }) {
  return <p className="hs-auto-tickets">{value.mode === "existing"
    ? pick(locale, `HubSpot 已有 ${value.count} 张工单，受理后可在项目页关联到对应语言任务或放行。`, `HubSpot already has ${value.count} tickets; after acceptance, link them to their language tasks or release them on the project page.`)
    : value.mode === "later"
      ? pick(locale, "受理后仅关联 HubSpot 项目，暂不建工单；待项目内拆定任务并分配人员开始制作时，再自动同步新建 HubSpot 工单。", "Acceptance links the HubSpot project only. Tickets are created automatically later, when tasks are planned and people are assigned to start production.")
      : pick(locale, "受理后仅关联 HubSpot 项目，暂不自动建工单。", "Acceptance links the HubSpot project only; tickets are not created automatically.")}</p>;
}
export function HubSpotAcceptanceScope({ state, value, onChange, locale, acknowledge }: {
  state: HubSpotAcceptanceState | null; value: HubSpotAcceptanceValue; onChange: (value: HubSpotAcceptanceValue) => void; locale: HubSpotLocale;
  /** D-SYNC-1: lets the PM keep the local version of a reviewed HubSpot Project right where acceptance is blocked; plan v3
   * §2.3: with the customer context, a changed company is resolved there too (including "改归" before acceptance). */
  acknowledge?: { refresh: () => void; localize?: Localize } & Partial<HubSpotCustomerContext>;
}) {
  if (!state) return null;
  const link = state.link, project = state.project;
  // 2026-12-09 UI pass: under a company review HubSpot details are withheld; show the review only, not "unknown" facts.
  if (project && hubspotCompanyReviewPending(project) && acknowledge) return <section className="full-field hs-accept" aria-label={pick(locale, "HubSpot 项目信息", "HubSpot project")}>
    <div className="hs-section-head"><h3>{pick(locale, "HubSpot 项目", "HubSpot project")} <span className="hs-num hs-inline-muted">#{s(project.externalProjectId)}</span></h3>
      <span className="hs-chips"><span className="hs-pill warn">{pick(locale, "公司待核对", "Company to review")}</span></span>
      <small>{pick(locale, "核对完成后，会重新读取 HubSpot 的阶段和交期，再继续受理。", "After the review, the HubSpot stage and due date are read again before acceptance.")}</small></div>
    {state.blocked.filter(text => text !== pick(locale, ...COMPANY_REVIEW_BLOCK)).map(text => <Notice key={text} tone="bad" alert title={text} />)}
    <HubSpotAcknowledge link={project} context={{ clients: acknowledge.clients ?? [], salesOwners: acknowledge.salesOwners, canCreateCustomer: acknowledge.canCreateCustomer }} locale={locale} refresh={acknowledge.refresh} localize={acknowledge.localize} />
  </section>;
  if (project) return <section className="full-field hs-accept" aria-label={pick(locale, "HubSpot 项目信息", "HubSpot project")}>
    <div className="hs-section-head"><h3>{pick(locale, "关联的 HubSpot 项目", "Linked HubSpot project")}</h3><span className="hs-chips"><HubSpotProjectStageBadge stage={project.stage} locale={locale} /><HubSpotSyncBadge state={project.syncState} locale={locale} /></span></div>
    <dl className="hs-facts">
      <div><dt>{pick(locale, "项目", "Project")}</dt><dd className="hs-num">#{s(project.externalProjectId)}</dd></div>
      <div><dt>{pick(locale, "客户要求交付日", "Customer due date")}</dt><dd className="hs-num">{hubspotDate(project.externalDueDate) || pick(locale, "HubSpot 未提供", "Not in HubSpot")}</dd></div>
      {project.plannedDueDate ? <div><dt>{pick(locale, "PM 计划交付日", "PM planned due date")}</dt><dd className="hs-num">{hubspotDate(project.plannedDueDate)}</dd></div> : null}
      <div><dt>{pick(locale, "已有工单", "Existing tickets")}</dt><dd className="hs-num">{project.ticketCount}</dd></div>
      {project.flags.some(flag => flag !== "default_region_assumed") ? <div className="wide"><dt>{pick(locale, "核查项", "Checks")}</dt><dd><HubSpotFlags flags={project.flags.filter(flag => flag !== "default_region_assumed")} locale={locale} /></dd></div> : null}
    </dl>
    {state.blocked.map(text => <Notice key={text} tone="bad" alert title={text} />)}
    {!state.blocked.length && state.notices.map(text => <Notice key={text} tone="info" title={text} />)}
    {state.autoTickets && <HubSpotAutoTickets value={state.autoTickets} locale={locale} />}
    {/* Iteration A (2026-12-10): names are not written back to HubSpot. */}
    <p className="hs-field-note">{pick(locale, "名称以 AIGC 为准，受理后改名不会同步到 HubSpot。", "Names follow AIGC; later renames are not synced to HubSpot.")}</p>
    {project.syncState === "pending_review" && acknowledge && <HubSpotAcknowledge link={project} context={{ clients: acknowledge.clients ?? [], salesOwners: acknowledge.salesOwners, canCreateCustomer: acknowledge.canCreateCustomer }} locale={locale} refresh={acknowledge.refresh} localize={acknowledge.localize} />}
  </section>;
  return <section className="full-field hs-accept" aria-label={pick(locale, "HubSpot 工单信息", "HubSpot ticket")}>
    <div className="hs-section-head"><h3>{pick(locale, "HubSpot 工单（只读）", "HubSpot ticket (read only)")}</h3>{link && <span className="hs-chips"><HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} /><HubSpotSyncBadge state={link.syncState} locale={locale} /></span>}</div>
    {link && <dl className="hs-facts">
      <div><dt>{pick(locale, "工单", "Ticket")}</dt><dd className="hs-num">#{s(link.ticketId)}</dd></div>
      <div className={link.flags.includes("default_region_assumed") ? "wide" : undefined}><dt>{pick(locale, "原始语种", "Source language")}</dt><dd>{sourceLanguageNote(link, locale)}</dd></div>
      <div><dt>{pick(locale, "服务类型", "Service type")}</dt><dd>{hubspotServiceLabel(link.serviceType, locale)}</dd></div>
      <div><dt>{pick(locale, "计划片数", "Planned quantity")}</dt><dd className="hs-num">{link.plannedQuantity ?? "—"}</dd></div>
      <div><dt>{pick(locale, "外部交期", "External due date")}</dt><dd className="hs-num">{hubspotDate(link.externalDueDate) || "—"}</dd></div>
      {link.flags.some(flag => flag !== "default_region_assumed") ? <div className="wide"><dt>{pick(locale, "核查项", "Checks")}</dt><dd><HubSpotFlags flags={link.flags.filter(flag => flag !== "default_region_assumed")} locale={locale} stage={link.stage} /></dd></div> : null}
    </dl>}
    {state.blocked.map(text => <Notice key={text} tone="bad" alert title={text} />)}
    {!state.blocked.length && state.notices.map(text => <Notice key={text} tone="warn" title={text} />)}
    {!state.blocked.length && state.mode === "choose" && <fieldset className="hs-choices"><legend>{pick(locale, "工单绑定范围 *", "Ticket scope *")}</legend>
      {state.options.map(option => <label key={option.id} className="hs-choice"><input type="radio" name="hs-accept-scope" checked={value.scope === "task" && value.taskId === option.id}
        onChange={() => onChange({ scope: "task", taskId: option.id })} /><span>{option.label}<small>{pick(locale, "绑定到该语言任务", "Bind to this language task")}</small></span></label>)}
      {state.allowProject && <label className="hs-choice"><input type="radio" name="hs-accept-scope" checked={value.scope === "project"} onChange={() => onChange({ scope: "project", taskId: "" })} />
        <span>{pick(locale, "整项目", "Whole project")}<small>{pick(locale, "所有语言任务均为工单语种时可选，与语种级绑定互斥。", "Available when every task uses the ticket language; excludes language-level links.")}</small></span></label>}
    </fieldset>}
  </section>;
}

/* ---------- touchpoint B: sales create + submitted revision ---------- */
export function HubSpotBriefNotice({ summary, locale, directTransfer = false }: { summary: HubSpotPlatformSummary | null | undefined; locale: HubSpotLocale; directTransfer?: boolean }) {
  if (!hubspotActive(summary)) return null;
  return <p className={`full-field hs-notice ${summary.createEnabled ? "ok" : "info"}`} role="note">
    <strong>{summary.createEnabled ? pick(locale, "提交后将同步新建 HubSpot 工单（初始阶段：未开始）", "Submitting also creates a HubSpot ticket (stage: Not Started)")
      : pick(locale, "当前仅保存内部立项，不同步外建 HubSpot 工单", "This saves an internal request only; no HubSpot ticket is created")}</strong>
    <span>{directTransfer ? pick(locale, "文件直传工作台附件库，不会把附件正文发送到 HubSpot。", "Files upload directly to the workbench attachment library. File contents stay out of HubSpot.")
      : pick(locale, "附件保存在 AIGC 工作台，文件正文不会发送到 HubSpot。", "Attachments are stored in the AIGC workbench; file contents never go to HubSpot.")}</span></p>;
}
export function canReviseSubmitted(request: Row, link: HubSpotLinkSummary | null) {
  return Boolean(link && link.ticketId && link.syncState === "synced" && s(request.status) === "submitted" && !request.project_id && s(request.creation_mode) !== "pm_direct");
}
export function HubSpotReviseDialog({ request, link, locale, act, onClose }: {
  request: Row; link: HubSpotLinkSummary; locale: HubSpotLocale; act: (action: string, payload: Record<string, string>) => Promise<boolean>; onClose: () => void;
}) {
  const [name, setName] = useState(s(request.title));
  const [requirements, setRequirements] = useState(s(request.requirements));
  const [dueDate, setDueDate] = useState(s(request.due_date).slice(0, 10));
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (busy) return;
    if (!name.trim() || !requirements.trim() || !validIsoDate(dueDate)) { setError(pick(locale, "请填写项目名称、需求说明和有效日期（YYYY-MM-DD）。", "Enter a name, brief and valid date (YYYY-MM-DD).")); return; }
    setBusy(true); setError("");
    const ok = await act("sales.project_request.revise_submitted", {
      requestId: s(request.id), expectedRevision: s(request.revision || 1), expectedPlanVersion: s(request.plan_version || 0),
      expectedRecycleRevision: s(request.recycle_revision || 0), name: name.trim(), requirements: requirements.trim(), dueDate, changeNotes: notes.trim(),
      // An unchanged name keeps the reviewed bilingual titles instead of overwriting them with the source title.
      ...(name.trim() === s(request.title) ? { ...(s(request.title_zh) ? { nameZh: s(request.title_zh) } : {}), ...(s(request.title_en) ? { nameEn: s(request.title_en) } : {}) } : {}),
    });
    setBusy(false);
    if (ok) onClose();
  };
  return <Dialog locale={locale} busy={busy} onClose={onClose} title={pick(locale, "修订已提交需求", "Revise submitted request")}
    sub={<><span className="hs-num">HubSpot #{s(link.ticketId)}</span> · R{s(request.revision || 1)}</>}
    footer={<><button type="button" className="secondary-button" disabled={busy} onClick={onClose}>{pick(locale, "取消", "Cancel")}</button>
      <button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void submit()}>{busy ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "提交修订", "Submit revision")}</button></>}>
    <Notice tone="info" title={pick(locale, "提交修订不改变 HubSpot 阶段", "Revisions do not change the HubSpot stage")}><p>{pick(locale, "PM 受理前可修订名称、需求与交期；语种与服务类型来自工单，需在 HubSpot 侧单独核对范围。", "Before intake you can revise the name, brief and due date. Language and service type come from the ticket and are reviewed in HubSpot.")}</p></Notice>
    <div className="hs-form">
      <label className="hs-field"><span>{pick(locale, "项目名称 *", "Project name *")}</span><input value={name} onChange={event => setName(event.target.value)} /></label>
      <label className="hs-field"><span>{pick(locale, "目标完成日期 *", "Target completion date *")}</span><input inputMode="numeric" placeholder="YYYY-MM-DD" maxLength={10} value={dueDate} aria-invalid={Boolean(error) && !validIsoDate(dueDate) || undefined} onChange={event => setDueDate(event.target.value.trim())} /></label>
      <label className="hs-field wide"><span>{pick(locale, "需求说明 *", "Brief *")}</span><textarea rows={4} value={requirements} onChange={event => setRequirements(event.target.value)} /></label>
      <div className="hs-field"><span>{pick(locale, "制作语种 · 只读", "Language · read only")}</span><div className="hs-readout">{hubspotLanguageLabel(link.sourceLanguage, locale)}{mappedCode(link.sourceLanguage) ? <span className="hs-code">{mappedCode(link.sourceLanguage)}</span> : null}</div></div>
      <div className="hs-field"><span>{pick(locale, "服务类型 · 只读", "Service type · read only")}</span><div className="hs-readout">{hubspotServiceLabel(link.serviceType, locale)}</div></div>
      <label className="hs-field wide"><span>{pick(locale, "修订说明（选填）", "Revision note (optional)")}</span><textarea rows={2} value={notes} onChange={event => setNotes(event.target.value)} /></label>
    </div>
    {error && <p className="field-error" role="alert">{error}</p>}
  </Dialog>;
}

/* ---------- touchpoint C: final delivery closes the ticket (Completed) ---------- */
export type HubSpotDeliveryKind = "writebackOff" | "done" | "blocked" | "gap" | "ready";
export type HubSpotDeliveryContext = { link: HubSpotLinkSummary; kind: HubSpotDeliveryKind; remaining: Row[]; total: number; reason: string };
/** `""` means not chosen yet: acceptance is always an explicit operator choice. */
export type HubSpotDeliveryValue = { status: "" | "Accepted" | "Partially Accepted"; date: string };
export type HubSpotDeliveryOptions = { allowPartial?: boolean };
const DELIVERED = ["已交付", "已归档"];
export function hubspotDeliveryContext(summary: HubSpotPlatformSummary | null | undefined, language: Row, languages: Row[], locale: HubSpotLocale): HubSpotDeliveryContext | null {
  if (!hubspotActive(summary)) return null;
  const projectId = s(language.project_id), taskId = s(language.id);
  const link = summary.links.find(item => item.projectId === projectId && item.languageProjectId === taskId)
    ?? summary.links.find(item => item.projectId === projectId && item.languageProjectId == null);
  if (!link) return null;
  const scope = link.languageProjectId ? [language] : languages.filter(task => s(task.project_id) === projectId && s(task.status) !== "已终止");
  const remaining = scope.filter(task => s(task.id) !== taskId && !DELIVERED.includes(s(task.status)));
  const pausedState = ["pending_review", "paused_scope_mismatch", "paused_recycled", "error", "history_only", "staging"].includes(link.syncState);
  const pausedStage = !link.stage || (link.stage==="Rework" && !link.localRework) || [ "On Hold", "Draft", "Internal Review"].includes(link.stage);
  const verifyCompletion = link.flags.includes("verify_completion_receipt");
  let kind: HubSpotDeliveryKind = "ready", reason = "";
  if (summary.mode !== "controlled_bidirectional" || !summary.completedWriteback || (summary.writeProjects && !summary.writeProjects.includes(projectId))) kind = "writebackOff";
  // Review states win over "Completed": a Completed stage that does not match our receipt is a conflict, not "done".
  else if (pausedState || verifyCompletion || pausedStage) {
    kind = "blocked";
    reason = verifyCompletion ? pick(locale, "HubSpot 显示已完成，但与本地交付回执不一致，需 PM 核对。", "HubSpot shows Completed, but it does not match the local delivery receipt; the project manager must review it.")
      : link.stage === "On Hold" ? pick(locale, "HubSpot 已将此工单外部挂起（On Hold）。", "HubSpot has this ticket On Hold.")
      : link.stage === "Rework" && !link.localRework ? pick(locale, "HubSpot 已将此工单标记为外部返修（Rework）。", "HubSpot has this ticket in Rework.")
      : pausedState ? pick(locale, `工单当前为「${hubspotSyncLabel(link.syncState, locale)}」。`, `The ticket is "${hubspotSyncLabel(link.syncState, locale)}".`)
      : pick(locale, `HubSpot 阶段「${hubspotStageLabel(link.stage, locale)}」不在自动结单范围内。`, `The HubSpot stage "${hubspotStageLabel(link.stage, locale)}" is outside auto-close.`);
  } else if (link.stage === "Completed") kind = "done";
  else if (remaining.length) kind = "gap";
  return { link, kind, remaining, total: scope.length, reason };
}
/** Server refusals of a final-delivery close, matched before any generic error term (e.g. "required"). */
export const hubspotDeliveryErrorMappings: ReadonlyArray<readonly [string, string]> = [
  ["choose the customer's acceptance status", "请先选择客户验收状态，再同步结单至 HubSpot。"],
  ["acceptance details apply only to a customer approval", "退回修改不能提交验收信息。"],
  ["closes the hubspot ticket only as accepted", "确认客户通过只能以“已验收（Accepted）”结单。"],
  ["confirm acceptance and use a date on or after delivery", "请确认验收状态，验收日期不得早于交付当天。"],
];
export function localizeHubSpotDeliveryError(message: string, locale: HubSpotLocale): string | null {
  if (locale !== "zh") return null;
  const text = message.toLowerCase();
  return hubspotDeliveryErrorMappings.find(([term]) => text.includes(term))?.[1] ?? null;
}
/** Confirmation-prompt addition for a final-delivery close: only an Accepted close writes Completed. */
export function hubspotDeliveryConfirmNote(context: HubSpotDeliveryContext | null, payload: Record<string, string>, locale: HubSpotLocale) {
  if (context?.kind !== "ready") return "";
  if (payload.acceptance_status === "Accepted") return pick(locale, "将同时向 HubSpot 写回 Completed（已完成）。", "This also writes Completed to HubSpot.");
  if (payload.acceptance_status === "Partially Accepted") return pick(locale, "部分验收不会向 HubSpot 写回 Completed，仅记录本地交付并转入项目经理核对。", "Partial acceptance does not write Completed to HubSpot; only the local delivery is recorded and the project manager reviews it.");
  return "";
}
export function hubspotDeliveryPayload(context: HubSpotDeliveryContext | null, value: HubSpotDeliveryValue, today: string, locale: HubSpotLocale, { allowPartial = true }: HubSpotDeliveryOptions = {}):
  { ok: true; payload: Record<string, string> } | { ok: false; field: "status" | "date"; error: string } {
  if (!context || context.kind !== "ready") return { ok: true, payload: {} };
  if (value.status === "Partially Accepted" && !allowPartial) return { ok: false, field: "status", error: pick(locale, "确认客户通过只能以“已验收（Accepted）”结单。", "A customer approval can only close the ticket as Accepted.") };
  if (!["Accepted", "Partially Accepted"].includes(value.status)) return { ok: false, field: "status", error: pick(locale, "请选择验收状态。", "Choose an acceptance status.") };
  if (value.date) {
    if (!validIsoDate(value.date)) return { ok: false, field: "date", error: pick(locale, "请输入有效日期（YYYY-MM-DD）。", "Enter a valid date (YYYY-MM-DD).") };
    if (value.date < today) return { ok: false, field: "date", error: pick(locale, `验收日期不能早于交付当天的业务日期（${today}）。`, `Acceptance date cannot be earlier than the delivery business date (${today}).`) };
  }
  return { ok: true, payload: { acceptance_status: value.status, ...(value.date ? { acceptance_date: value.date } : {}) } };
}
export function HubSpotDeliveryClose({ context, value, onChange, locale, today, error, disabled = false, allowPartial = true }: {
  context: HubSpotDeliveryContext | null; value: HubSpotDeliveryValue; onChange: (value: HubSpotDeliveryValue) => void; locale: HubSpotLocale; today: string;
  error?: { field: "status" | "date"; error: string } | null; disabled?: boolean; allowPartial?: boolean;
}) {
  const statusId = useId(), dateId = useId();
  if (!context) return null;
  const { link, kind } = context;
  const ready = kind === "ready";
  const title = allowPartial ? pick(locale, "同步结单至 HubSpot（Completed）", "Close the ticket in HubSpot (Completed)")
    : pick(locale, "确认客户通过时同步结单至 HubSpot（Completed）", "Close the ticket in HubSpot (Completed) on customer approval");
  const statusHint = error?.field === "status" ? error.error
    : value.status === "Accepted" ? pick(locale, "已验收将写回 Completed。", "Accepted writes Completed.")
    : value.status === "Partially Accepted" ? pick(locale, "部分验收不结单，转入 PM 核对。", "Partial acceptance does not close; PM reviews it.")
    : pick(locale, "必须选择验收状态后才能确认。", "Choose the acceptance status before confirming.");
  const routeLabel = kind === "done" ? pick(locale, "已一致 · 不再写入", "Already matches · no write") : ready ? pick(locale, "直接写入，不补写中间阶段", "Direct write, no intermediate stages")
    : kind === "gap" ? pick(locale, "等待全部交付", "Waiting for all deliveries") : kind === "writebackOff" ? pick(locale, "写回未开启", "Writeback off") : pick(locale, "已暂停 · 转人工核对", "Paused · manual review");
  const scopeText = link.languageProjectId ? pick(locale, "当前语言任务", "This language task") : pick(locale, "整项目", "Whole project");
  return <section className={`hs-close ${ready ? "" : "is-blocked"}`} aria-label={title}>
    <div className="hs-section-head"><h3>{title}</h3></div>
    {kind === "blocked" && <Notice tone="warn" alert title={pick(locale, "远端阻断自动结单，本地仍可确认交付", "HubSpot blocks auto-close; you can still confirm the local delivery")}>
      <p>{context.reason} {pick(locale, "结单请求不会发出，PM 会在核对事项中处理。", "No close request is sent; the project manager reviews it.")}</p>
      {(link.holdReason || link.reworkNotes || link.reworkReason) && <dl className="hs-facts">
        {link.holdReason && <div className="wide"><dt>{pick(locale, "挂起原因", "Hold reason")}</dt><dd>{link.holdReason}</dd></div>}
        {link.reworkReason && <div className="wide"><dt>{pick(locale, "返修原因", "Rework reason")}</dt><dd>{reworkReasonLabel(link.reworkReason, locale)}</dd></div>}
        {link.reworkNotes && <div className="wide"><dt>{pick(locale, "返修说明", "Rework notes")}</dt><dd>{link.reworkNotes}</dd></div>}</dl>}</Notice>}
    <div className={`hs-route ${ready ? "" : kind === "done" ? "same" : "blocked"}`}>
      <span className="hs-route-end"><small>{pick(locale, "远端当前阶段", "Current HubSpot stage")}</small><HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} english /></span>
      <span className="hs-track" aria-hidden="true" /><span className="hs-route-label">{routeLabel}</span><span className="hs-track arrow" aria-hidden="true" />
      <span className="hs-route-end"><small>{pick(locale, "写入目标", "Target")}</small><HubSpotStageBadge stage="Completed" locale={locale} english /></span>
    </div>
    <dl className="hs-facts">
      <div><dt>{pick(locale, "关联工单", "Linked ticket")}</dt><dd className="hs-num">HubSpot #{s(link.ticketId)}</dd></div>
      <div><dt>{pick(locale, "工单范围", "Ticket scope")}</dt><dd>{scopeText}</dd></div>
      <div><dt>{pick(locale, "范围内待交付", "Left to deliver in scope")}</dt><dd className={`hs-num ${context.remaining.length ? "bad" : ""}`}>{pick(locale, `${context.remaining.length} / 共 ${context.total}`, `${context.remaining.length} of ${context.total}`)}</dd></div>
    </dl>
    {kind === "writebackOff" && <Notice tone="info" title={pick(locale, "结单写回未开启，本次只记录本地交付", "Closing writeback is off; only the local delivery is recorded")} />}
    {kind === "done" && <Notice tone="ok" title={pick(locale, "HubSpot 已是已完成，确认交付不会重复写入", "HubSpot already shows Completed; nothing is written again")} />}
    {kind === "gap" && <Notice tone="warn" alert title={pick(locale, `本工单范围还有 ${context.remaining.length} 个语言任务未交付，全部交付后才会结单`, `${context.remaining.length} language task(s) in this ticket's scope are not delivered yet; the ticket closes after all are delivered`)}>
      <ul className="hs-remaining">{context.remaining.map(task => <li key={s(task.id)}>{[s(task.video_name), s(task.language) || s(task.language_code)].filter(Boolean).join(" · ")}</li>)}</ul></Notice>}
    <fieldset className="hs-close-fields" disabled={!ready || disabled}><legend className="hs-sr">{pick(locale, "结单字段", "Close fields")}</legend>
      <div className="hs-field"><span>{pick(locale, "实际完成日期", "Actual Completion Date")}</span><div className="hs-readout hs-num"><strong>{pick(locale, "自动计算", "Automatic")}</strong><small>{pick(locale, `按交付当天服务端业务时区自动计算（今日参考 ${today}）`, `Calculated from the delivery day in the server business time zone (today: ${today})`)}</small></div></div>
      <div className="hs-field"><label htmlFor={statusId}>{pick(locale, "验收状态 *", "Acceptance Status *")}</label>
        <select id={statusId} value={value.status} aria-invalid={error?.field === "status" || undefined} onChange={event => onChange({ ...value, status: event.target.value as HubSpotDeliveryValue["status"] })}>
          <option value="">{pick(locale, "请选择", "Select…")}</option>
          <option value="Accepted">{pick(locale, "已验收（Accepted）", "Accepted")}</option>
          {allowPartial && <option value="Partially Accepted">{pick(locale, "部分验收（转 PM 核对）", "Partially Accepted (PM review)")}</option>}</select>
        <small className={error?.field === "status" ? "bad" : ""}>{statusHint}</small></div>
      <div className="hs-field"><label htmlFor={dateId}>{pick(locale, "验收日期（选填）", "Acceptance Date (YYYY-MM-DD)")}</label>
        <input id={dateId} inputMode="numeric" placeholder="YYYY-MM-DD" maxLength={10} value={value.date} aria-invalid={error?.field === "date" || undefined} onChange={event => onChange({ ...value, date: event.target.value.trim() })} />
        <small className={error?.field === "date" ? "bad" : ""}>{error?.field === "date" ? error.error : pick(locale, `YYYY-MM-DD，不早于 ${today}`, `Optional. Not earlier than ${today}`)}</small></div>
    </fieldset>
  </section>;
}
/** Hook for TaskConclusion: state, validation and the extra project.deliver payload. */
export function useHubSpotDelivery(summary: HubSpotPlatformSummary | null | undefined, language: Row, languages: Row[] | undefined, locale: HubSpotLocale, { allowPartial = true }: HubSpotDeliveryOptions = {}) {
  const [value, setValue] = useState<HubSpotDeliveryValue>({ status: "", date: "" });
  const [error, setError] = useState<{ field: "status" | "date"; error: string } | null>(null);
  const context = hubspotDeliveryContext(summary, language, languages ?? [], locale);
  const today = summary?.serverBusinessDate ?? businessToday();
  return {
    context,
    payload: () => { const result = hubspotDeliveryPayload(context, value, today, locale, { allowPartial }); setError(result.ok ? null : result); return result.ok ? result.payload : null; },
    render: (disabled: boolean) => <HubSpotDeliveryClose context={context} value={value} onChange={next => { setValue(next); setError(null); }} locale={locale} today={today} error={error} disabled={disabled} allowPartial={allowPartial} />,
  };
}

/* ---------- touchpoint D: historical binding on the project page ---------- */
function managesTicketLinks(summary: HubSpotPlatformSummary, project: Row, accountEmail: string) {
  return summary.actions.includes("bind") && !["已终止", "已归档"].includes(s(project.status)) &&
    Boolean(accountEmail) && s(project.project_owner_email) === accountEmail;
}
// Mirror bindState's project checks. Ticket membership and language are verified at lookup.
function acceptsTicketLinks(summary: HubSpotPlatformSummary, link: HubSpotProjectLinkSummary | null) {
  if (summary.requiresProjectLink && (!link || ["paused_recycled", "history_only"].includes(link.syncState))) return false;
  return link?.bindingModel !== "shared" || (link.syncState === "synced" && !summary.sharedTicketsUnsettled &&
    !link.flags.includes(hubspotTicketOverflowFlag) && !link.flags.includes("ownership_changed"));
}
export function HubSpotProjectLinks({ summary, project, languages, locale, refresh, localize, accountEmail, clients = [], openHubSpot }: {
  summary: HubSpotPlatformSummary | null | undefined; project: Row; languages: Row[]; locale: HubSpotLocale; refresh: () => void; localize?: Localize; accountEmail: string;
  /** Plan v3 §2.3: names the customers of a company change under review. */
  clients?: Row[];
  /** Opens the HubSpot Project's page in this workbench. It must not load the page again: the sign-in of a tab survives a
   * reload only, so a link that loads a new page asks for the password again. */
  openHubSpot?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // A person's own open/close holds for the situation they saw; a new or different problem opens the section again.
  const [chosen, setChosen] = useState<{ open: boolean; seen: string } | null>(null);
  const bodyId = useId();
  if (!hubspotActive(summary)) return null;
  const links = summary.links.filter(link => link.projectId === s(project.id));
  const projectLink = hubspotProjectLinkFor(summary, project.id);
  // The server binds only for the project's own manager; hide the entry for everyone else.
  const manages = managesTicketLinks(summary, project, accountEmail);
  const canBind = manages && acceptsTicketLinks(summary, projectLink);
  if (!links.length && !canBind && !projectLink) {
    // Nothing to show: an earlier open/close does not outlive the section.
    if (chosen) setChosen(null);
    return null;
  }
  // D-SYNC-1 §9.12 #11: linked after delivery, so no close-out event will come from AIGC.
  const deliveredOpen = (link: HubSpotLinkSummary) => Boolean(link.languageProjectId) && link.stage !== "Completed" &&
    ["已交付", "已归档"].includes(s(languages.find(item => s(item.id) === link.languageProjectId)?.status));
  const taskOf = (link: HubSpotLinkSummary) => link.languageProjectId ? languages.find(item => s(item.id) === link.languageProjectId) : undefined;
  const startDiffers = (link: HubSpotLinkSummary) => { const local = hubspotDate(taskOf(link)?.production_start_date), remote = hubspotDate(link.startDate); return Boolean(local && remote && local !== remote); };
  const taskName = (id: string | null) => {
    if (!id) return pick(locale, "整项目", "Whole project");
    const task = languages.find(item => s(item.id) === id);
    return task ? [s(task.video_name), s(task.language) || s(task.language_code)].filter(Boolean).join(" · ") : pick(locale, "语言任务", "Language task");
  };
  // 2026-12-11: a review, a paused or failed sync, a write to verify, existing Tickets not yet released, or a delivered task
  // whose Ticket is still open. Round 10: or a start date that differs from HubSpot's.
  const needsPerson = (link: HubSpotLinkSummary) => ["pending_review", "error"].includes(link.syncState) || link.syncState.startsWith("paused_") || link.actions.length > 0 || link.flags.includes("ownership_changed") || deliveredOpen(link) || startDiffers(link);
  const projectNeedsPerson = Boolean(projectLink && (["pending_review", "error"].includes(projectLink.syncState) || projectLink.pendingTicketIds.length + (projectLink.pendingElsewhere ?? 0) + (projectLink.pendingUnsettled ?? 0) > 0 || ["blocked", "uncertain"].includes(projectLink.outbound?.state ?? "")));
  // What needs a person, as a signature: it changes when a problem is added, replaced or resolved.
  const problems = [...links.filter(needsPerson).map(link => `${link.id}:${link.syncState}:${[...link.flags].sort().join("+")}:${link.actions.join("+")}:${deliveredOpen(link) ? "delivered-open" : ""}:${startDiffers(link) ? `start:${hubspotDate(taskOf(link)?.production_start_date)}/${hubspotDate(link.startDate)}` : ""}`),
    ...(projectLink && projectNeedsPerson ? [`project:${projectLink.syncState}:${[...projectLink.flags].sort().join("+")}:${(projectLink.reviewChanges ?? []).map(change => change.field).sort().join("+")}:${projectLink.outbound?.state ?? ""}:${projectLink.outbound?.resultCode ?? ""}:${projectLink.pendingTicketIds.join("+")}${projectLink.pendingElsewhere ? `+${projectLink.pendingElsewhere} elsewhere` : ""}${projectLink.pendingUnsettled ? `+${projectLink.pendingUnsettled} unsettled` : ""}:${projectLink.companyReview?.toCompanyId ?? ""}`] : [])].sort().join("|");
  const attention = problems !== "";
  // Once the situation differs (a problem was added, changed or went away) the choice is forgotten, so the same problem
  // coming back later opens the section again.
  if (chosen && chosen.seen !== problems) setChosen(null);
  const shown = chosen && chosen.seen === problems ? chosen.open : attention;
  // On an accepted project the language notes of intake say nothing any more (the PM chose the languages at acceptance).
  const withoutIntakeNotes = (link: HubSpotLinkSummary): HubSpotLinkSummary => ({ ...link, flags: link.flags.filter(flag => flag !== "missing_language" && flag !== "default_region_assumed") });
  const wholeLink = links.find(link => link.languageProjectId == null);
  // The notes of the HubSpot Project that still say something on a linked project (as HubSpotProjectSource lists them).
  // Collapsed, they stay readable on the summary line; opened, the source below lists them.
  const projectNotes = projectLink ? projectLink.flags.filter(flag => flag !== "existing_tickets_pending" && !INTAKE_ONLY_FLAGS.has(flag)) : [];
  const flagged = links.filter(needsPerson);
  const portal = /^\d+$/.test(summary.portalId ?? "") ? summary.portalId! : "";
  // 2026-12-18 (Louie, layout B): one line in the project summary. Each language version shows its own Ticket in the
  // language table (HubSpotTaskTickets); only what needs a person opens below the line.
  return <>
    <span className="hs-summary" role="group" aria-label={pick(locale, "HubSpot 关联", "HubSpot link")}>
      <span className="hs-summary-label">{projectLink ? pick(locale, "HubSpot 项目", "HubSpot project") : "HubSpot"}</span>
      {/* R5.2: the HubSpot Project by its name and its ID. The name stays hidden while a change of company waits for a review.
          A one-to-one link is shown as before (its ID only) wherever linking is not switched on for the account. */}
      {projectLink && <>{projectLink.name && (projectLink.bindingModel === "shared" || summary.sharedBinding === true) ? <strong className="hs-project-name">{hubspotSanitizeText(projectLink.name, locale)}</strong> : null}
        {portal && s(projectLink.externalProjectId)
          ? <a className="hs-num hs-ext-num" target="_blank" rel="noopener noreferrer" title={pick(locale, "在 HubSpot 打开", "Open in HubSpot")}
            href={`https://app.hubspot.com/contacts/${portal}/record/0-970/${encodeURIComponent(s(projectLink.externalProjectId))}`}>#{s(projectLink.externalProjectId)}<span aria-hidden="true"> ↗</span></a>
          : <span className="hs-num">#{s(projectLink.externalProjectId) || "—"}</span>}
        <HubSpotProjectStageBadge stage={projectLink.stage} locale={locale} />{projectLink.syncState !== "synced" && <HubSpotSyncBadge state={projectLink.syncState} locale={locale} />}</>}
      {!projectLink && <span className="hs-num">{pick(locale, `${links.length} 张工单`, links.length === 1 ? "1 ticket" : `${links.length} tickets`)}</span>}
      {wholeLink && <span className="hs-summary-whole">{pick(locale, "整项目工单", "Whole-project ticket")} <HubSpotTicketNumber id={s(wholeLink.ticketId)} portal={portal} locale={locale} /> <HubSpotStageBadge localRework={wholeLink.localRework} stage={wholeLink.stage} locale={locale} /></span>}
      {!shown && projectNotes.map(flag => <span key={flag} className="hs-pill warn">{hubspotFlagLabel(flag, locale)}</span>)}
      {attention && <button type="button" className="hs-summary-attention" aria-expanded={shown} aria-controls={shown ? bodyId : undefined} onClick={() => setChosen({ open: !shown, seen: problems })}>{pick(locale, "需要处理", "Needs attention")}<span aria-hidden="true">{shown ? " ▴" : " ▾"}</span></button>}
      {projectLink && summary.ledger && summary.stagedCounts && openHubSpot && <button type="button" className="pm-link hs-summary-open"
        onClick={() => openHubSpot(projectLink.id)}>{pick(locale,"查看 HubSpot 项目","View HubSpot project")}</button>}
      {manages && projectLink?.bindingModel === "shared" && summary.sharedTicketsUnsettled &&
        <span className="hs-muted">{pick(locale, "工单正在创建，暂无法关联。", "Tickets are being created. Linking is temporarily unavailable.")}</span>}
      {canBind && !links.length && <button type="button" className="pm-link hs-summary-open" onClick={() => setOpen(true)}>{pick(locale, "关联整项目工单", "Link a whole-project ticket")}</button>}
    </span>
    {shown && <div className="hs-attention" id={bodyId}>
      {projectLink && <HubSpotProjectSource link={projectLink} clients={clients} canRelease={manages} unlinked={projectLink.pendingTicketIds.length + (projectLink.pendingElsewhere ?? 0) + (projectLink.pendingUnsettled ?? 0)} locale={locale} refresh={refresh} localize={localize} />}
      {flagged.length > 0 && <ul className="hs-link-list">{flagged.map(link => <li key={link.id}><span><strong className="hs-num">{link.ticketId ? `HubSpot #${link.ticketId}` : pick(locale, "工单创建中", "Ticket being created")}</strong>
        <TicketSubject link={link} locale={locale} /><small>{taskName(link.languageProjectId)}</small>{deliveredOpen(link) && <small className="hs-warn-text">{pick(locale, "该语言版本已交付，请在 HubSpot 中将此工单改为已完成。", "This language version is delivered; complete this ticket in HubSpot.")}</small>}{startDiffers(link) && <small className="hs-warn-text">{pick(locale, "开始日期不一致", "Start dates differ")} · AIGC {hubspotDate(taskOf(link)?.production_start_date)} · HubSpot {hubspotDate(link.startDate)}</small>}{link.flags.includes("ownership_changed") && <small className="hs-warn-text">{pick(locale, "该工单在 HubSpot 中已移至其他项目或公司，内容已隐藏。请在 HubSpot 中更正归属后等待同步。", "This ticket moved to another project or company in HubSpot, so its content is hidden. Correct it in HubSpot and wait for sync.")}</small>}</span>
        <HubSpotLinkActions link={withoutIntakeNotes(link)} locale={locale} refresh={refresh} localize={localize} badges /></li>)}</ul>}
    </div>}
    {open && canBind && <HubSpotBindDialog summary={summary} project={project} languages={languages} locale={locale} localize={localize} onReload={refresh} fixedTask="project"
      onClose={() => setOpen(false)} onDone={() => { setOpen(false); refresh(); }} />}
  </>;
}
function TicketSubject({ link, locale, clamp = false }: { link: HubSpotLinkSummary; locale: HubSpotLocale; clamp?: boolean }) {
  if (!link.subject || link.flags.includes("ownership_changed")) return null;
  const text = hubspotSanitizeText(link.subject, locale);
  // In the language table the title keeps to one line; the whole of it shows on hover.
  return clamp ? <small className="hs-task-subject" title={text}>{text}</small> : <small>{text}</small>;
}
/** A HubSpot Ticket number, opening the Ticket in HubSpot when the portal is known. */
export function HubSpotTicketNumber({ id, portal, locale }: { id: string; portal: string; locale: HubSpotLocale }) {
  if (!id) return <span>{pick(locale, "工单创建中", "Ticket being created")}</span>;
  return portal ? <a className="hs-num hs-ext-num" target="_blank" rel="noopener noreferrer" title={pick(locale, "在 HubSpot 打开", "Open in HubSpot")}
    href={`https://app.hubspot.com/contacts/${portal}/record/0-5/${encodeURIComponent(id)}`}>#{id}<span aria-hidden="true"> ↗</span></a> : <span className="hs-num">#{id}</span>;
}
/** Keep the ticket column for a manager who can link the first language version. */
export function hubspotTaskTickets({ summary, project, languages, locale, refresh, localize, accountEmail }: {
  summary: HubSpotPlatformSummary | null | undefined; project: Row; languages: Row[]; locale: HubSpotLocale; refresh: () => void; localize?: Localize; accountEmail: string;
}): ((task: Row) => ReactNode) | null {
  if (!hubspotActive(summary)) return null;
  const links = summary.links.filter(link => link.projectId === s(project.id));
  const projectLink = hubspotProjectLinkFor(summary, project.id);
  const canBind = managesTicketLinks(summary, project, accountEmail) && acceptsTicketLinks(summary, projectLink);
  if (!links.length && !projectLink && !canBind) return null;
  return function renderTaskTicket(task: Row) { return <HubSpotTaskTicket key={s(task.id)} summary={summary} project={project} task={task} languages={languages} links={links} canBind={canBind} locale={locale} refresh={refresh} localize={localize} />; };
}
function HubSpotTaskTicket({ summary, project, task, languages, links, canBind, locale, refresh, localize }: {
  summary: HubSpotPlatformSummary; project: Row; task: Row; languages: Row[]; links: HubSpotLinkSummary[]; canBind: boolean; locale: HubSpotLocale; refresh: () => void; localize?: Localize;
}) {
  const [open, setOpen] = useState(false);
  const portal = /^\d+$/.test(summary.portalId ?? "") ? summary.portalId! : "";
  const link = links.find(item => item.languageProjectId === s(task.id));
  if (link) {
    const needs = ["pending_review", "error"].includes(link.syncState) || link.syncState.startsWith("paused_") || link.actions.length > 0 || link.flags.includes("ownership_changed");
    return <span className="hs-task-ticket"><HubSpotTicketNumber id={s(link.ticketId)} portal={portal} locale={locale} />
      <TicketSubject link={link} locale={locale} clamp />
      <small>{link.stage ? <HubSpotStageBadge localRework={link.localRework} stage={link.stage} locale={locale} /> : <HubSpotSyncBadge state={link.syncState} locale={locale} />}</small>
      {needs && <small className="hs-warn-text">{pick(locale, "需要处理，见页面上方", "Needs attention, see above")}</small>}</span>;
  }
  if (links.some(item => item.languageProjectId == null)) return <span className="hs-task-none">{pick(locale, "由整项目工单覆盖", "Covered by the whole-project ticket")}</span>;
  if (!canBind || s(task.status) === "已终止") return <span className="hs-task-none">{pick(locale, "未关联", "Not linked")}</span>;
  return <>
    <button type="button" className="secondary-button hs-task-bind" onClick={() => setOpen(true)}>{pick(locale, "关联工单", "Link ticket")}</button>
    {open && <HubSpotBindDialog summary={summary} project={project} languages={languages} locale={locale} localize={localize} onReload={refresh} fixedTask={s(task.id)}
      onClose={() => setOpen(false)} onDone={() => { setOpen(false); refresh(); }} />}
  </>;
}
/** Notes for taking a HubSpot Project in; once it is linked to an AIGC project they ask for nothing. */
const INTAKE_ONLY_FLAGS = new Set(["deseret_confirm_required", "past_due_date", "missing_due_date", "missing_company", "missing_owner",
  "missing_quantity", "invalid_quantity", "missing_language", "default_region_assumed", "unmapped_language", "customer_locked",
  "awaiting_project", "bind_candidate", "external_hold", "external_cancelled", "external_completed", "dismissed_in_aigc"]);
const OUTBOUND: Record<string, [string, string, string]> = {
  pending: ["排队中", "Queued", ""], running: ["写入中", "Writing", ""], retry: ["稍后重试", "Retrying", "warn"],
  applied: ["已写入", "Written", "ok"], uncertain: ["结果待核对", "Outcome to verify", "warn"], blocked: ["已暂停写入", "Write paused", "bad"],
};
/** D-SYNC-1: the HubSpot Project behind an AIGC project, the existing-ticket gate and the Project write status. */
function HubSpotProjectSource({ link, clients, canRelease, unlinked, locale, refresh, localize }: {
  link: HubSpotProjectLinkSummary; clients: Row[]; canRelease: boolean; unlinked: number; locale: HubSpotLocale; refresh: () => void; localize?: Localize;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** Tickets that wait and are not named here: another project's (linked many-to-one, which other people manage), or one
   * whose owner is not settled yet (a create of such a project is still being confirmed). */
  const hidden = link.pendingElsewhere ?? 0, unsettled = link.pendingUnsettled ?? 0, named = link.pendingTicketIds.length;
  const pending = link.projectId != null && named + hidden + unsettled > 0;
  const parts = [hidden > 0 ? pick(locale, `${hidden} 张属于其他 AIGC 项目`, `${hidden} ${hidden === 1 ? "belongs" : "belong"} to other AIGC projects`) : "",
    unsettled > 0 ? pick(locale, `${unsettled} 张工单归属待确认（有工单正在创建）`, `${unsettled} ${unsettled === 1 ? "is" : "are"} still being settled (a ticket is being created)`) : ""].filter(Boolean);
  const unnamed = !parts.length ? "" : locale === "zh"
    ? `${named ? "另有 " : ""}${parts.join("，")}，暂不显示工单编号。`
    : `${parts.join(", ")}. These ticket IDs are not displayed. `;
  const waitingNames = (separator: string) => link.pendingTicketIds.map(id => "#" + id).join(separator);
  const release = async () => {
    if (busy) return;
    setBusy(true); setError("");
    const result = await hubspotRequest(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/release`, { revision: link.revision });
    setBusy(false);
    if (!result.ok) { setError(hubspotErrorText(locale, result.status, result.message, localize)); return; }
    refresh();
  };
  // A write that went through needs nobody: the stage above already shows its result. Only one that waits or failed is named.
  const outbound = link.outbound && link.outbound.state !== "applied" ? OUTBOUND[link.outbound.state] ?? ["待核查", "To check", "warn"] : null;
  // The Project number, stage and sync state are in the bar above. On a linked project the notes of intake (customer to
  // confirm, due date passed or missing, languages, quantity) say nothing any more: the PM settled them when linking, and
  // nothing here could confirm them again. The stage badge already names a hold, cancellation or completion.
  // Linked one-to-one (`projectId`) or many-to-one (`boundProjects`, with `projectId` null).
  const linked = link.projectId != null || (link.boundProjects?.length ?? 0) > 0;
  const flags = link.flags.filter(flag => flag !== "existing_tickets_pending" && !(linked && INTAKE_ONLY_FLAGS.has(flag)));
  return <div className="hs-project-source">
    {(outbound || flags.length > 0) && <p><span className="hs-chips">
      {outbound && link.outbound && <span className={`hs-pill ${outbound[2]}`}>{link.outbound.op === "project_create" ? pick(locale, "建项目：", "Create project: ") : pick(locale, "结项：", "Completion: ")}{pick(locale, outbound[0], outbound[1])}</span>}
      <HubSpotFlags flags={flags} locale={locale} /></span></p>}
    {pending && <Notice tone="warn" title={pick(locale, `该项目在 HubSpot 有 ${link.ticketCount} 张存量工单，其中 ${unlinked} 张尚未关联。`, `The HubSpot project has ${link.ticketCount} existing tickets; ${unlinked} are not linked yet.`)}>
      {link.pendingTicketIds.length > 0 && pick(locale, `尚未关联：${waitingNames("、")}。`, `Not linked yet: ${waitingNames(", ")}. `)}
      {unnamed}
      {pick(locale, "请在对应语言版本行选择「关联工单」。确认其余工单无需关联后，请点击下方按钮，系统将为尚未关联工单的语言版本自动建单。", "Select “Link ticket” on the corresponding language version row. Confirm below that the remaining tickets need no link to start automatic ticket creation for unlinked language versions.")}
      {canRelease && <div><button type="button" className="secondary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void release()}>
        {busy ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "其余存量工单无需关联，开始自动建单", "Remaining tickets need no link; start creating tickets")}</button></div>}
    </Notice>}
    {(link.syncState === "pending_review" || link.outbound?.state === "blocked") && <HubSpotAcknowledge link={link} context={{ clients }} locale={locale} refresh={refresh} localize={localize} />}
    {error && <Notice tone="bad" alert title={error} />}
  </div>;
}
const REVIEW_FIELDS: Record<string, [string, string]> = {
  hs_name: ["项目名称", "Project name"], hs_description: ["项目描述", "Description"], hs_target_due_date: ["截止日期", "Due date"], language: ["语种", "Languages"],
};
/** UAT S2-B8: what HubSpot changed, so the PM can decide whether the local version stays. */
export function HubSpotReviewChanges({ changes, locale }: { changes: NonNullable<HubSpotProjectLinkSummary["reviewChanges"]>; locale: HubSpotLocale }) {
  const show = (field: string, value: string | null) => {
    if (value === null) return pick(locale, "（空）", "(empty)");
    if (field === "hs_target_due_date") return hubspotDate(value) || value;
    return value.length > 120 ? value.slice(0, 120) + "…" : value;
  };
  return <dl className="hs-review-changes" aria-label={pick(locale, "HubSpot 侧改动", "Changes in HubSpot")}>
    {changes.map(change => <div key={change.field}>
      <dt>{pick(locale, ...(REVIEW_FIELDS[change.field] ?? [change.field, change.field]))}</dt>
      <dd><span className="hs-num">{show(change.field, change.before)}</span> → <strong className="hs-num">{show(change.field, change.after)}</strong></dd>
    </div>)}
  </dl>;
}
const ACKNOWLEDGEABLE = ["remote_changed_after_planning", "remote_changed_after_acceptance", "legacy_ticket_intake", "task_added_after_completion", "external_stage_changed"];
/** D-SYNC-1 §9.12: a PM keeps the local version after checking a reviewed HubSpot Project. */
export function HubSpotAcknowledge({ link, context, locale, refresh, localize }: { link: ReviewLink; context?: HubSpotCustomerContext; locale: HubSpotLocale; refresh: () => void; localize?: Localize }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Plan v3 §2.3: a changed Primary company is resolved with its own actions; "keep local" never applies to it.
  if (link.companyReview && link.syncState === "pending_review") return <HubSpotCompanyReview link={link} review={link.companyReview} context={context} locale={locale} refresh={refresh} localize={localize} />;
  const blocked = link.flags.includes("ownership_changed") || link.flags.includes("local_request_missing") || link.flags.includes("remote_project_missing");
  const frozen = link.syncState !== "pending_review" && link.outbound?.state === "blocked";
  if (!frozen && !link.flags.some(flag => ACKNOWLEDGEABLE.includes(flag)) && !blocked) return null;
  const run = async () => {
    if (busy) return;
    setBusy(true); setError("");
    const result = await hubspotRequest(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/acknowledge`, { revision: link.revision });
    setBusy(false);
    if (!result.ok) { setError(hubspotErrorText(locale, result.status, result.message, localize)); return; }
    refresh();
  };
  return <Notice tone="warn" title={frozen && link.outbound?.op==="project_complete" ? hubspotCloseReason(locale,link.outbound.resultCode??"")
    : frozen ? pick(locale, `HubSpot 写入已暂停（${link.outbound?.resultCode ?? ""}）。核对后可重新检查。`, `The HubSpot write is paused (${link.outbound?.resultCode ?? ""}). Re-check it after review.`)
    : blocked ? pick(locale, "HubSpot 项目的客户已变更、项目已不存在，或本地需求已不存在，请先在 HubSpot 更正。", "The HubSpot project changed customer, no longer exists, or its local request is gone. Correct HubSpot first.")
    : link.flags.includes("legacy_ticket_intake") ? pick(locale, "该项目的工单已按原流程受理，不再生成需求。", "Tickets of this project were already taken in through the old flow; no new request will be created.")
    : pick(locale, "HubSpot 项目已变更，已暂停同步。请核对后决定是否保留本地内容。", "The HubSpot project changed and sync is paused. Review it and keep the local version if correct.")}>
    {!blocked && !frozen && (link.reviewChanges?.length ?? 0) > 0 && <HubSpotReviewChanges changes={link.reviewChanges!} locale={locale} />}
    {!blocked && <div><button type="button" className="secondary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void run()}>
      {busy ? pick(locale, "正在提交…", "Submitting…") : link.flags.includes("legacy_ticket_intake") ? pick(locale, "确认，仅保留为历史记录", "Confirm and keep as history") : pick(locale, "已核对，保留本地内容并继续同步", "Reviewed; keep local and continue")}</button></div>}
    {error && <p className="hs-status" role="alert">{error}</p>}
  </Notice>;
}
type BindError = { text: string; reload: boolean };
export function HubSpotBindDialog({ summary, project, languages, fixedTicket, fixedTask, locale, localize, onClose, onDone, onReload }: {
  /** `initial`: the language version the page suggests for the Ticket (2026-12-18); the PM can still choose another. */
  fixedTicket?: {id:string;projects:Row[];signedIn:()=>boolean;initial?:{projectId:string;languageProjectId:string}};
  /** 2026-12-18 (layout B): opened from a language version ("project": the whole project), so only the Ticket is asked for. */
  fixedTask?: string;
  summary: HubSpotPlatformSummary; project: Row; languages: Row[]; locale: HubSpotLocale; localize?: Localize; onClose: () => void; onDone: () => void; onReload?: () => void;
}) {
  const [selected,setSelected]=useState(fixedTicket?.initial?.projectId ?? s(project.id));
  if(fixedTicket) project=fixedTicket.projects.find(item=>item.id===selected) ?? project;
  const projectId = s(project.id);
  const occupied = summary.links.filter(link => link.projectId === projectId);
  // D-SYNC-1 §9.11 (S2): Tickets of the linked HubSpot Project that are not linked to any task yet.
  const linkedTickets = new Set(summary.links.filter(link => link.projectId != null).map(link => s(link.ticketId)));
  // Only a one-to-one link holds back Tickets (a shared HubSpot Project never does, Spec R11): the lookup says so.
  const candidates = hubspotPendingProjectTickets(summary, projectId).filter(id => !linkedTickets.has(id));
  const wholeTaken = occupied.some(link => link.languageProjectId == null);
  const tasks = languages.filter(task => s(task.project_id) === projectId && s(task.status) !== "已终止");
  const [scope, setScope] = useState<"" | "project" | string>(fixedTask ?? fixedTicket?.initial?.languageProjectId ?? "");
  const [ticketId, setTicketId] = useState(fixedTicket?.id ?? "");
  const [reason, setReason] = useState("");
  const [needsReason, setNeedsReason] = useState(false);
  const [lookup, setLookup] = useState<HubSpotLookupDTO | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState<"" | "lookup" | "confirm">("");
  const [error, setError] = useState<BindError | null>(null);
  const [stale, setStale] = useState(false);
  // 2026-12-18 (Louie): HubSpot says Completed while AIGC has not delivered. The dialog says how to settle it.
  const [mismatch, setMismatch] = useState(false);
  const ticketInput = useRef<HTMLInputElement>(null);
  const mismatchBox = useRef<HTMLDivElement>(null);
  // The guidance sits below the form: bring it into view when it appears.
  useEffect(() => { if (mismatch) mismatchBox.current?.scrollIntoView?.({ block: "start", behavior: "smooth" }); }, [mismatch]);
  const [now, setNow] = useState(() => Date.now());
  // Every edit or new lookup bumps the sequence; a response for an older sequence is discarded.
  const lookupSeq = useRef(0);
  const confirmLock = useRef(false);
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 15000); return () => window.clearInterval(id); }, []);
  const reset = () => {
    lookupSeq.current += 1;
    if (lookup || ack) setStale(true);
    setLookup(null); setAck(false); setError(null); setMismatch(false);
    setBusy(current => current === "lookup" ? "" : current);
  };
  const languageProjectId = scope === "project" ? null : scope;
  const validId = /^[1-9]\d{0,38}$/.test(ticketId);
  const expired = Boolean(lookup && now >= lookup.expiresAt);
  const writebackActive = summary.mode === "controlled_bidirectional" && summary.completedWriteback;
  const historyOnly = lookup?.ticket.stage === "Completed";
  const confirmBy = lookup ? new Date(lookup.expiresAt).toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
  const modeNote = historyOnly
    ? pick(locale, "仅关联历史记录，不更新工单", "Historical link only. The ticket will stay unchanged.")
    : !writebackActive
      ? pick(locale, "自动结单尚未开启。开启后，客户确认最终交付时可自动完成此工单。", "Automatic completion is off. If enabled, customer approval of final delivery can complete this ticket.")
      : pick(locale, "客户确认最终交付后，系统会自动完成此工单。", "Customer approval of final delivery automatically completes this ticket.");
  const input = () => ({ projectId, languageProjectId, ticketId, ...(reason.trim() ? { tombstoneOverrideReason: reason.trim() } : {}) });
  const runLookup = async () => {
    if (fixedTicket && !fixedTicket.signedIn()) return;
    if (!scope || !validId) { setError({reload:false,text:pick(locale,"请选择语言版本后再查询。","Choose a language version before looking up the ticket.")}); return; }
    const mine = ++lookupSeq.current;
    setBusy("lookup"); setError(null); setStale(false); setAck(false); setLookup(null); setMismatch(false);
    const result = await hubspotRequest<HubSpotLookupDTO>("/api/integrations/hubspot/bind/lookup", input());
    if (mine !== lookupSeq.current || (fixedTicket && !fixedTicket.signedIn())) return;
    setBusy("");
    // eslint-disable-next-line react-hooks/purity -- runs in an event handler, never during render (the rule was not reaching this component before round 7A)
    if (result.ok && (!fixedTicket || result.data?.ticket?.id===fixedTicket.id)) { setLookup(result.data); setNow(Date.now()); return; }
    if (result.ok) { setError({reload:true,text:pick(locale,"工单编号已变，请重新读取。","Ticket ID changed. Reload the ticket.")}); return; }
    if (result.code === "TICKET_STAGE_MISMATCH") { setMismatch(true); return; }
    if (result.code === "TOMBSTONE_OVERRIDE_REQUIRED") {
      setNeedsReason(true);
      setError({ reload: false, text: pick(locale, "该工单或其合并别名曾被删除。请填写重新关联已删除工单原因后重新查询。", "This ticket or a merged alias was deleted before. Enter a reason for relinking and look it up again.") });
      return;
    }
    setError({
      reload: result.status === 409,
      text: result.status === 404 ? pick(locale, `未找到 HubSpot #${ticketId}，或它不属于本项目客户与 AIGC 视频制作管线。`, `HubSpot #${ticketId} was not found, or it is outside this customer and the AIGC Video Production Pipeline.`)
        : result.status === 409 ? hubspotBindRefusalText(locale, result.code, ticketId)
        : hubspotErrorText(locale, result.status, result.message, localize),
    });
  };
  const confirm = async () => {
    if (fixedTicket && !fixedTicket.signedIn()) return;
    if (!lookup || !ack || busy || confirmLock.current) { setError({reload:false,text:pick(locale,"请查询工单并勾选核对声明。","Look up the ticket and tick the verification box.")}); return; }
    // eslint-disable-next-line react-hooks/purity -- runs in an event handler, never during render (the rule was not reaching this component before round 7A)
    if (Date.now() >= lookup.expiresAt) { setNow(Date.now()); setAck(false); return; }
    confirmLock.current = true;
    setBusy("confirm"); setError(null);
    const result = await hubspotRequest<{ syncState: HubSpotSyncState; linkId:string; receiptId:string; linkRevision:number }>("/api/integrations/hubspot/bind/confirm", { ...input(), confirmationTicket: lookup.confirmationTicket });
    if (fixedTicket && !fixedTicket.signedIn()) return;
    confirmLock.current = false;
    setBusy("");
    if (fixedTicket && result.ok && (!result.data?.linkId || !result.data.receiptId || !Number.isSafeInteger(result.data.linkRevision))) {
      setLookup(null); setAck(false); setError({text:hubspotErrorText(locale,0),reload:true}); return;
    }
    if (!result.ok && result.code === "TICKET_STAGE_MISMATCH") { lookupSeq.current += 1; setLookup(null); setAck(false); setMismatch(true); return; }
    if (!result.ok) {
      setError({ text: result.status === 409 ? hubspotBindRefusalText(locale, result.code, ticketId) : hubspotErrorText(locale, result.status, result.message, localize), reload: result.status === 409 });
      if (result.status === 409) { lookupSeq.current += 1; setLookup(null); setAck(false); }
      return;
    }
    onDone();
  };
  const reloadAndLookup = () => { onReload?.(); void runLookup(); };
  const stepClass = (done: boolean, current: boolean) => done ? "done" : current ? "now" : "";
  const chosenTask = tasks.find(task => s(task.id) === scope);
  const taskLabel = (task: Row) => [s(task.video_name), fixedTicket ? languageLabel(task.language_code,task.language,locale) : s(task.language) || s(task.language_code)].filter(Boolean).join(" · ");
  const target = scope === "project" ? pick(locale, "整个项目", "The whole project") : chosenTask ? taskLabel(chosenTask) : "";
  // Nothing left to link to: say so, instead of a form whose every choice is switched off.
  const isTaken = (task: Row) => wholeTaken || occupied.some(link => link.languageProjectId === s(task.id));
  const wholeAvailable = !fixedTicket && !occupied.length && (!fixedTask || fixedTask === "project");
  const nothingFree = !wholeAvailable && !tasks.some(task => (!fixedTask || fixedTask === s(task.id)) && !isTaken(task));
  return <Dialog locale={locale} size={nothingFree && !(fixedTicket && fixedTicket.projects.length>1) ? "compact" : "mid"} busy={Boolean(busy)} onClose={onClose}
    title={fixedTicket ? pick(locale,"关联到语言版本","Link to a language version") : fixedTask === "project" ? pick(locale, "关联整项目工单", "Link a whole-project ticket")
      : fixedTask && chosenTask ? pick(locale, `关联工单：${taskLabel(chosenTask)}`, `Link a ticket: ${taskLabel(chosenTask)}`) : pick(locale, "关联 HubSpot 工单", "Link a HubSpot ticket")}
    sub={<>{pick(locale, "本地项目", "Local project")} <strong>{s(project.name)}</strong>{s(project.client_name) ? ` · ${s(project.client_name)}` : ""}</>}
    footer={nothingFree ? <button type="button" className="secondary-button" onClick={onClose}>{pick(locale, "关闭", "Close")}</button> : <>
      <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={onClose}>{pick(locale, "取消", "Cancel")}</button>
      <button type="button" className="primary-button" aria-busy={busy === "confirm" || undefined} disabled={Boolean(busy) || mismatch || (!fixedTicket && (!lookup || !ack || expired))} onClick={() => void confirm()}>
        {busy === "confirm" ? pick(locale, "正在关联…", "Linking…") : pick(locale, "确认关联", "Confirm link")}</button></>}>
    {fixedTicket && fixedTicket.projects.length>1 && <label className="hs-field">{pick(locale,"AIGC 项目","AIGC project")}
      <select value={projectId} disabled={Boolean(busy)} onChange={event=>{setSelected(event.target.value);setScope("");setNeedsReason(false);setReason("");reset();}}>
        {fixedTicket.projects.map(item=><option key={s(item.id)} value={s(item.id)}>{s(item.name)}</option>)}</select></label>}
    {nothingFree ? <p className="hs-muted">{pick(locale, "该项目暂无可关联的范围。", "No eligible link target is available for this project.")}</p> : <>
    <ol className="hs-flow">
      {!fixedTask && <li className={stepClass(Boolean(scope), !scope)}><h4>{pick(locale, "选择关联范围", "Choose the scope")}</h4>
        <fieldset className="hs-choices"><legend className="hs-sr">{pick(locale, "关联范围", "Scope")}</legend>
          {!fixedTicket && <label className={`hs-choice${wholeTaken || occupied.length ? " off" : ""}`}><input type="radio" name="hs-bind-scope" checked={scope === "project"} disabled={wholeTaken || occupied.length > 0}
            onChange={() => { setScope("project"); reset(); }} /><span>{pick(locale, "关联整个项目", "Link the whole project")}
            <small>{occupied.length ? pick(locale, "该项目已有工单关联，无法再关联整个项目。", "This project already has a ticket link; the whole project cannot also be linked.") : pick(locale, "覆盖项目内全部语言任务；与语种级关联互斥，同一项目最多一条。", "Covers every language task; excludes language-level links; one per project.")}</small></span></label>}
          {tasks.map(task => {
            const taken = isTaken(task);
            return <label key={s(task.id)} className={`hs-choice${taken ? " off" : ""}`}>
              <input type="radio" name="hs-bind-scope" checked={scope === s(task.id)} disabled={taken} onChange={() => { setScope(s(task.id)); reset(); }} />
              <span>{taskLabel(task)}<small>{taken ? pick(locale, "已有工单关联", "Already linked") : pick(locale, "关联到该语言版本", "Link to this language version")}</small></span></label>;
          })}
          {!tasks.length && <p className="hs-empty">{pick(locale, "项目没有未终止的语言版本，只能关联整个项目。", "The project has no active language versions; only the whole project can be linked.")}</p>}
        </fieldset></li>}
      <li className={stepClass(Boolean(lookup), Boolean(scope) && !lookup)}><h4>{fixedTicket ? pick(locale, "读取工单", "Read the ticket") : pick(locale, "输入 HubSpot 工单编号", "Enter the HubSpot ticket ID")}</h4>
        <div className="hs-inline"><label className="hs-field"><span>{pick(locale, "HubSpot 工单编号", "HubSpot ticket ID")}</span>
          <input ref={ticketInput} inputMode="numeric" autoComplete="off" readOnly={!!fixedTicket} maxLength={39} value={ticketId} aria-invalid={Boolean(ticketId) && !validId || undefined}
            onChange={event => { setTicketId(event.target.value.trim()); reset(); setNeedsReason(false); setReason(""); }} /></label>
          <button type="button" className="secondary-button" aria-busy={busy === "lookup" || undefined} disabled={Boolean(busy) || (!fixedTicket && (!scope || !validId))} onClick={() => void runLookup()}>
            {busy === "lookup" ? pick(locale, "正在查询…", "Looking up…") : pick(locale, "查询核对", "Look up")}</button></div>
        {!fixedTicket && candidates.length > 0 && <div className="hs-candidates"><small>{pick(locale, "该 HubSpot 项目下尚未关联的工单：", "Unlinked tickets of this HubSpot project:")}</small>
          <span className="hs-chips">{candidates.map(id => <button key={id} type="button" className={`hs-pill${ticketId === id ? " ok" : ""}`} aria-pressed={ticketId === id}
            onClick={() => { setTicketId(id); reset(); setNeedsReason(false); setReason(""); }}>#{id}</button>)}</span></div>}
        {needsReason && <label className="hs-field"><span>{pick(locale, "重新关联已删除工单原因 *", "Reason for relinking a deleted ticket *")}</span>
          <input data-tombstone-reason maxLength={240} value={reason} onChange={event => { setReason(event.target.value); reset(); }} /></label>}
      </li>
      <li className={stepClass(false, Boolean(lookup))}><h4>{pick(locale, "核对后确认", "Check and confirm")}</h4>
        <div aria-live="polite">
          {busy === "lookup" && <Loading label={pick(locale, "正在只读查询 HubSpot…", "Looking up the ticket in HubSpot (read only)…")} />}
          {error && <div className="hs-notice bad" role="alert"><strong>{error.text}</strong>
            {error.reload && <button type="button" className="secondary-button" disabled={!scope || !validId || Boolean(busy)} onClick={reloadAndLookup}>{pick(locale, "重新加载", "Reload")}</button>}</div>}
          {mismatch && busy !== "lookup" && <div className="hs-mismatch" ref={mismatchBox}>
            <div className="hs-compare">
              <div className="hs-compare-side"><small>AIGC</small><strong>{target}</strong>
                <span className="hs-mismatch-state">{scope === "project" ? pick(locale, "尚有语言版本未交付", "Some language versions are not delivered") : pick(locale, "尚未交付", "Not delivered yet")}</span></div>
              <div className="hs-compare-side is-remote"><small>{pick(locale, "HubSpot 工单", "HubSpot ticket")}</small><strong className="hs-num">#{ticketId}</strong>
                <span><HubSpotStageBadge stage="Completed" locale={locale} /></span></div>
            </div>
            <Notice tone="warn" title={pick(locale, "两边状态不一致，暂不能关联", "The states differ, so the ticket cannot be linked yet")}>
              <p>{pick(locale, "该工单在 HubSpot 中已完成，但 AIGC 中的工作尚未交付。为避免后续交付或返修无法同步至 HubSpot，暂不建立关联。请按实际情况处理：",
                "HubSpot has completed this ticket, but the work is not delivered in AIGC. To keep later deliveries and rework in step with HubSpot, it is not linked. Settle it as follows:")}</p>
            </Notice>
            <ul className="hs-mismatch-paths">
              <li><strong>{pick(locale, "工单误标为已完成", "The ticket was completed by mistake")}</strong>
                <span>{pick(locale, "请在 HubSpot 中将工单阶段改回进行中，然后重新查询。", "Move the ticket back to an open stage in HubSpot, then look it up again.")}</span>
                <span className="hs-mismatch-actions">{/^\d+$/.test(summary.portalId ?? "") && <a className="secondary-button" target="_blank" rel="noopener noreferrer"
                  href={`https://app.hubspot.com/contacts/${summary.portalId}/record/0-5/${encodeURIComponent(ticketId)}`}>{pick(locale, "在 HubSpot 中打开工单", "Open the ticket in HubSpot")}<span aria-hidden="true"> ↗</span></a>}
                  <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => void runLookup()}>{pick(locale, "重新查询", "Look up again")}</button></span></li>
              <li><strong>{pick(locale, "工单不属于该语言版本", "The ticket belongs to other work")}</strong>
                <span>{fixedTicket ? pick(locale, "请选择对应的语言版本；如该工单无需由 AIGC 处理，可在「工单」中将其标为无需关联。", "Choose the language version it belongs to. If AIGC need not handle it, mark it as needing no link under Tickets.")
                  : pick(locale, "请更换工单编号。如该工单无需由 AIGC 处理，可在 HubSpot 项目页「工单」中将其标为无需关联。", "Enter another ticket ID. If AIGC need not handle it, mark it as needing no link under Tickets on the HubSpot project page.")}</span>
                {!fixedTicket && <span className="hs-mismatch-actions"><button type="button" className="secondary-button" disabled={Boolean(busy)}
                  onClick={() => { setTicketId(""); reset(); setStale(false); ticketInput.current?.focus(); }}>{pick(locale, "更换工单", "Use another ticket")}</button></span>}</li>
              <li><strong>{pick(locale, "工作已在平台外交付", "The work was delivered outside AIGC")}</strong>
                <span>{pick(locale, "请先在该语言版本的「跟踪进度」中完成交付确认，然后重新查询；确认后将作为历史记录关联。", "First confirm the delivery under Track progress for the language version, then look it up again; it is then linked as history.")}</span></li>
            </ul>
          </div>}
          {!lookup && !error && !mismatch && busy !== "lookup" && <p className="hs-muted">{stale ? pick(locale, "范围或编号已变更，之前的核对已失效，请重新查询。", "The scope or ID changed, so the earlier check no longer applies. Look it up again.")
            : fixedTask ? pick(locale, "查询后在此对照 AIGC 语言版本与 HubSpot 工单，核对一致后方可确认。仅建立关联，不会在 HubSpot 新建工单。", "After the lookup, the language version and the HubSpot ticket are shown side by side here; confirm once they match. This only links; no ticket is created in HubSpot.")
            : pick(locale, "先选择范围并查询，核对无误后方可确认。仅建立关联，不会在 HubSpot 新建工单。", "Choose a scope and look up the ticket first; confirm once the details match. This only links; no ticket is created in HubSpot.")}</p>}
          {lookup && <div className="hs-card">
            {/* 2026-12-18 (layout B): the local target and the HubSpot Ticket side by side, so the PM compares like with like. */}
            <div className="hs-compare">
              <div className="hs-compare-side"><small>{pick(locale, "AIGC 将关联到", "Will link in AIGC")}</small><strong>{target}</strong>
                <span>{s(project.name)}{s(project.client_name) ? ` · ${s(project.client_name)}` : ""}</span></div>
              <div className="hs-compare-side is-remote"><small className="hs-num">HubSpot #{lookup.ticket.id}</small><strong>{lookup.ticket.subject ? hubspotSanitizeText(lookup.ticket.subject, locale) : pick(locale, "未命名工单", "Untitled ticket")}</strong>
                <span><HubSpotStageBadge stage={lookup.ticket.stage} locale={locale} /> · {hubspotLanguageLabel(lookup.ticket.language, locale)}</span></div>
            </div>
            <dl className="hs-facts">
              {s(project.client_name) ? <div><dt>{pick(locale, "客户（已核对映射）", "Customer (mapping verified)")}</dt><dd>{s(project.client_name)}</dd></div> : null}
              <div><dt>{pick(locale, "管线", "Pipeline")}</dt><dd>{pick(locale, "AIGC 视频制作管线", "AIGC Video Production Pipeline")}</dd></div>
              <div><dt>{pick(locale, "远端最后修改", "Last modified in HubSpot")}</dt><dd className="hs-num">{new Date(lookup.ticket.modifiedAt).toISOString().slice(0, 10)}</dd></div>
            </dl>
            <Notice tone={historyOnly ? "info" : "warn"} title={modeNote}>
              {!historyOnly && (lookup.ticket.stage === "On Hold" || lookup.ticket.stage === "Rework") ? <p>{pick(locale, "远端当前为外部挂起或外部返修，关联后会先进入待核对。", "HubSpot currently has the ticket on hold or in rework, so it starts in review after linking.")}</p> : null}
            </Notice>
            {!historyOnly && chosenTask && ["已交付", "已归档"].includes(s(chosenTask.status)) && <Notice tone="warn" title={pick(locale, "该语言版本已交付。关联后，请在 HubSpot 中将此工单改为已完成。", "This language version is already delivered. After linking, complete this ticket in HubSpot.")} />}
            {lookup.overrideReview && <Notice tone="warn" title={pick(locale, "以下工单编号曾被删除，确认后将恢复关联", "These ticket IDs were deleted. Confirming restores their links")}>
              <ul className="hs-remaining">{lookup.overrideReview.aliases.filter(alias => alias.deletedAt).map(alias => <li key={alias.externalId} className="hs-num">#{alias.externalId} · {hubspotDate(alias.deletedAt)}</li>)}</ul></Notice>}
            {expired ? <Notice tone="warn" alert title={pick(locale, "确认时间已过，请重新查询。", "The check expired. Look the ticket up again.")} />
              : <p className="hs-muted hs-num">{pick(locale, `请在 ${confirmBy}（当前时区）前完成确认，超时需重新查询`, `Confirm by ${confirmBy} (local time), or look up the ticket again`)}</p>}
            <label className="hs-check"><input type="checkbox" checked={ack} disabled={expired} onChange={event => setAck(event.target.checked)} />
              <span>{pick(locale, "我已核对客户、管线、阶段与关联范围。仅建立关联，不会重复生成待受理需求。", "I checked the customer, pipeline, stage and scope. This only links; no other intake request is created.")}</span></label>
          </div>}
        </div></li>
    </ol></>}
  </Dialog>;
}
