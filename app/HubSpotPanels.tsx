"use client";
/* HubSpot Phase 2 (Policy B) touchpoints embedded in the existing workbench.
 * Every component renders nothing when the summary is missing or the connection is off. */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  hubspotStageName, sameHubSpotLanguage,
  type HubSpotDecision, type HubSpotDiffDTO, type HubSpotLinkSummary, type HubSpotLookupDTO,
  type HubSpotPlatformSummary, type HubSpotProjectLinkSummary, type HubSpotProjectStage, type HubSpotStage, type HubSpotSyncState,
} from "../lib/hubspot-contract";
import { workspaceFetch } from "../lib/tab-session";
import { browserRandomUUID } from "../lib/browser-crypto";
import DialogSections from "./DialogSections";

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
  legacy_ticket_intake: ["工单已按旧方式受理", "Tickets already taken in"],
  remote_project_missing: ["HubSpot 项目不存在或无权访问", "HubSpot project missing or inaccessible"],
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
const REWORK_REASONS: Record<string, string> = {
  "Client Requirement Change": "客户需求变更", "Quality Issue": "质量问题", "Content Error": "内容错误",
  "Language / Localization Issue": "语言或本地化问题", "Style Mismatch": "风格不符", "Technical Issue": "技术问题", Other: "其他",
};
const REWORK_STATUS: Record<string, string> = { Pending: "待处理", "In Rework": "返修中", "Rework Completed": "返修完成" };
const STYLES: Record<string, string> = { Corporate: "企业", Lifestyle: "生活方式", Medical: "医疗", UGC: "用户原创", "Social Media": "社交媒体", Promotional: "推广", Educational: "教育", Other: "其他", Custom: "自定义" };

export const hubspotStageLabel = (stage: HubSpotStage | null | undefined, locale: HubSpotLocale) =>
  stage ? pick(locale, ...STAGES[stage].slice(0, 2) as [string, string]) : pick(locale, "阶段未知", "Unknown stage");
export const hubspotSyncLabel = (state: HubSpotSyncState, locale: HubSpotLocale) => pick(locale, ...(SYNC[state] ?? ["待核查", "To check"]).slice(0, 2) as [string, string]);
export const hubspotFlagLabel = (flag: string, locale: HubSpotLocale) => pick(locale, ...(FLAGS[flag] ?? ["其他核查项", "Other check"]));
export const hubspotServiceLabel = (value: string | null | undefined, locale: HubSpotLocale) =>
  value ? pick(locale, ...(SERVICES[value] ?? ["其他", "Other"])) : pick(locale, "未填写", "Not set");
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
  if (link.stage === "Rework" || link.flags.includes("external_rework")) return pick(locale, "外部返修 · 暂停自动结单", "External rework · automatic completion paused");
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
type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string; code?: string };
export async function hubspotRequest<T>(path: string, body?: Record<string, unknown>): Promise<ApiResult<T>> {
  try {
    const response = await workspaceFetch(path, body === undefined
      ? { method: "GET", credentials: "same-origin", cache: "no-store" }
      : { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let data: unknown = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) {
      const code = s((data as Row | null)?.code);
      return { ok: false, status: response.status, message: s((data as Row | null)?.error), ...(code ? { code } : {}) };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, message: "" };
  }
}
export function hubspotErrorText(locale: HubSpotLocale, status: number, message = "", localize?: Localize) {
  if (status === 0) return pick(locale, "网络异常或超时，尚未确认结果。请刷新核对后再重试，勿重复提交。", "The network failed or timed out. The result is unconfirmed. Refresh and verify before retrying.");
  if (status === 409) return pick(locale, "工单已变化，请重新载入并核对最新内容。", "The ticket changed. Reload and review the latest version.");
  if (status === 404) return pick(locale, "工单不可用，或不在你的业务范围内。", "The ticket is unavailable or outside your scope.");
  if (status === 403) return pick(locale, "当前账号没有此操作的授权。", "Your account is not authorised for this action.");
  if (status === 429) return pick(locale, "请求过于频繁，请稍后再试。", "Too many requests. Try again shortly.");
  if (status === 503) return pick(locale, "HubSpot 集成暂不可用，请稍后重试。", "The HubSpot integration is temporarily unavailable.");
  if (status === 422 || status === 400) return pick(locale, "提交内容未通过校验，请核对后重试。", "The submission did not pass validation. Check it and try again.");
  return (message && localize?.(message)) || pick(locale, "操作未完成，请稍后重试。", "The action did not complete. Try again.");
}
/** UAT S2-B1: a bind refusal names its actual reason, so the PM knows what to correct; other conflicts keep the generic text. */
export function hubspotBindRefusalText(locale: HubSpotLocale, code: string | undefined, ticketId: string) {
  if (code === "TICKET_NOT_IN_PROJECT") return pick(locale, `HubSpot #${ticketId} 不属于本项目关联的 HubSpot 项目。请先在 HubSpot 中把该工单关联到这个项目，等同步后再查询。`, `HubSpot #${ticketId} does not belong to this project's HubSpot project. Associate it with that project in HubSpot, wait for sync, then look it up again.`);
  if (code === "TICKET_LANGUAGE_MISMATCH") return pick(locale, `HubSpot #${ticketId} 的语种与所选语言任务不一致（或语种未映射）。请选择对应语种的任务，或先在 HubSpot 更正语种。`, `The language of HubSpot #${ticketId} differs from the selected language task (or is unmapped). Choose the matching task, or correct the language in HubSpot.`);
  if (code === "TICKET_OUT_OF_SCOPE") return pick(locale, "本项目没有关联到同步范围内的 HubSpot 项目，不能补绑工单。", "This project is not linked to a HubSpot project in the sync scope, so tickets cannot be bound to it.");
  return pick(locale, "该工单或范围存在冲突：可能已被关联、已放行、范围重叠，或项目与语言任务已变化。请重新加载后再查询。", "The ticket or scope conflicts: it may already be linked or released, overlap another scope, or the project changed. Reload and look it up again.");
}

/* ---------- small building blocks ---------- */
export function HubSpotStageBadge({ stage, locale, english = false, prefixed = true }: { stage: HubSpotStage | null; locale: HubSpotLocale; english?: boolean; prefixed?: boolean }) {
  const tone = stage ? STAGES[stage][2] : "muted";
  return <span className={`hs-stage ${tone}`}>{prefixed ? <span className="hs-sr">{pick(locale, "HubSpot 阶段：", "HubSpot stage: ")}</span> : null}
    {hubspotStageLabel(stage, locale)}{english && locale === "zh" && stage ? <span className="hs-stage-en">{stage}</span> : null}</span>;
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
  // Dialogs can be rendered inside list rows: keep their clicks and keys from reaching the row handlers.
  return <div className="modal-backdrop hs-backdrop" role="presentation" onClick={event => event.stopPropagation()}
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape" && !busy) onClose(); }}>
    <section className={`modal-card hs-dialog ${size}`} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy || undefined}>
      <DialogSections>
        <header><div><h2 id={titleId}>{title}</h2>{sub ? <p>{sub}</p> : null}</div>
          <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>{pick(locale, "关闭", "Close")}</button></header>
        <div className="hs-dialog-body">{children}</div>
        <footer>{footer}</footer>
      </DialogSections>
    </section>
  </div>;
}
function Notice({ tone, title, children, alert = false }: { tone: "warn" | "bad" | "info" | "ok"; title: string; children?: ReactNode; alert?: boolean }) {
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

/* ---------- touchpoint A: connection strip, sync and staging ---------- */
export function HubSpotIntakePanel({ summary, clients, locale, refresh, localize, showStaging }: {
  summary: HubSpotPlatformSummary | null | undefined; clients: Row[]; locale: HubSpotLocale; refresh: () => void; localize?: Localize; showStaging: boolean;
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
  if (!hubspotIntakeActive(summary)) return null;
  const unlinked = summary.links.filter(link => link.requestId == null && link.projectId == null);
  const groups: Record<"staging" | "review" | "awaiting" | "paused" | "other", HubSpotLinkSummary[]> = { staging: [], review: [], awaiting: [], paused: [], other: [] };
  for (const link of unlinked) {
    const state = link.syncState;
    // D-SYNC-1: in Project intake mode Tickets wait for their Project; they are not missing details.
    const group = state === "staging" && link.flags.includes("awaiting_project") ? "awaiting" : state === "staging" ? "staging" : ["pending_review", "error"].includes(state) ? "review" : state.startsWith("paused_") ? "paused" : "other";
    groups[group].push(link);
  }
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
  const clientName = (id: string | null) => s(clients.find(client => s(client.id) === id)?.name) || pick(locale, "客户未映射", "Customer not mapped");
  const stagedProjects = (summary.projectLinks ?? []).filter(link => link.requestId == null && link.projectId == null && (link.syncState === "staging" || link.syncState === "pending_review"));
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
      {canSync && <button type="button" className="secondary-button hs-sync" aria-busy={sync.state === "busy" || undefined}
        aria-disabled={sync.state === "busy" || undefined} onClick={() => void runSync()}>
        {sync.state === "busy" ? <><span className="hs-spin" aria-hidden="true" />{pick(locale, "正在提交同步…", "Requesting sync…")}</> : summary.projectLinks ? pick(locale, "同步 HubSpot", "Sync HubSpot") : pick(locale, "同步 HubSpot 工单", "Sync HubSpot tickets")}
      </button>}
    </div>
    {sync.state === "done" && <p className="hs-status" role="status">{pick(locale, "已请求同步 HubSpot 工单，结果将自动刷新。", "HubSpot ticket sync requested. Results will refresh automatically.")}</p>}
    {sync.state === "error" && <div className="hs-notice bad" role="alert"><strong>{pick(locale, "同步未提交", "Sync was not requested")}</strong><div>{sync.message}</div>
      <button type="button" className="secondary-button" onClick={() => void runSync()}>{pick(locale, "重试", "Retry")}</button></div>}
    {showStaging && stagedProjects.length > 0 && <HubSpotStagedProjects links={stagedProjects} clientName={clientName} locale={locale} refresh={refresh} localize={localize} />}
    {showStaging && Object.entries(groups).map(([group, links]) => {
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
          <td data-label={pick(locale, "HubSpot 阶段", "HubSpot stage")}><HubSpotStageBadge stage={link.stage} locale={locale} /></td>
          <td data-label={pick(locale, "规格", "Specs")}><span>{hubspotLanguageLabel(link.sourceLanguage, locale)}{mappedCode(link.sourceLanguage) ? <span className="hs-code">{mappedCode(link.sourceLanguage)}</span> : null}</span>
            <small>{[hubspotServiceLabel(link.serviceType, locale), link.duration, styleLabel(link.style, locale), link.plannedQuantity != null ? pick(locale, `${link.plannedQuantity} 片`, `${link.plannedQuantity} videos`) : pick(locale, "片数待核定", "Quantity to confirm")].filter(Boolean).join(" · ")}</small></td>
          <td data-label={pick(locale, "外部交期", "External due date")} className="hs-num">{hubspotDate(link.externalDueDate) || "—"}</td>
          <td data-label={pick(locale, "核查项", "Checks")}><div className="hs-chips">{group !== "staging" && <HubSpotSyncBadge state={link.syncState} locale={locale} />}<HubSpotFlags flags={link.flags} locale={locale} stage={link.stage} /></div><HubSpotLinkActions link={link} locale={locale} refresh={refresh} localize={localize} /></td>
        </tr>)}</tbody></table></div>;
      if (group === "awaiting") return <details key={group} className="hs-staging"><summary>{heading}</summary>
        <p className="hs-status">{pick(locale, "按项目受理后，这些工单在项目内关联到对应的语言任务，不会单独生成需求。", "After their project is accepted, these tickets are linked to language tasks inside it. They never create separate requests.")}</p>{table}</details>;
      if (group === "paused" || group === "other") return <details key={group} className="hs-staging"><summary>{heading}</summary>{table}</details>;
      return <section key={group} className="hs-staging"><div className="hs-section-head"><h3>{heading}</h3>
        {group === "staging" && <small>{pick(locale, "这些工单缺少语种、交期、客户或销售归属，在 HubSpot 补齐后会自动进入待受理队列。", "Complete the missing language, deadline, customer or sales owner in HubSpot. The tickets then enter intake automatically.")}</small>}</div>{table}</section>;
    })}
  </section>;
}

/** D-SYNC-1 §9.3: HubSpot Projects that cannot enter intake yet (missing customer, sales owner or due date, or not active). */
function HubSpotStagedProjects({ links, clientName, locale, refresh, localize }: { links: HubSpotProjectLinkSummary[]; clientName: (id: string | null) => string; locale: HubSpotLocale; refresh: () => void; localize?: Localize }) {
  return <section className="hs-staging"><div className="hs-section-head"><h3>{pick(locale, "资料待补齐的 HubSpot 项目", "HubSpot projects missing details")} <b className="hs-num">{links.length}</b></h3>
    <small>{pick(locale, "这些项目缺少客户映射、销售归属或交期，或不在规划中、执行中阶段。在 HubSpot 补齐后会自动进入待受理队列。", "These projects lack a customer mapping, sales owner or due date, or are not in Planning or Execution. Once completed in HubSpot they enter intake automatically.")}</small></div>
    <div className="hs-table-wrap"><table className="hs-table">
      <thead><tr><th scope="col">{pick(locale, "项目", "Project")}</th><th scope="col">{pick(locale, "客户", "Customer")}</th><th scope="col">{pick(locale, "HubSpot 阶段", "HubSpot stage")}</th>
        <th scope="col">{pick(locale, "已有工单", "Tickets")}</th><th scope="col">{pick(locale, "外部交期", "External due date")}</th><th scope="col">{pick(locale, "核查项", "Checks")}</th></tr></thead>
      <tbody>{links.map(link => <tr key={link.id}>
        <td data-label={pick(locale, "项目", "Project")}><strong>{link.name ? hubspotSanitizeText(link.name, locale) : pick(locale, "未命名项目", "Untitled project")}</strong><small className="hs-num">HubSpot #{s(link.externalProjectId)}</small></td>
        <td data-label={pick(locale, "客户", "Customer")}>{clientName(link.clientId)}</td>
        <td data-label={pick(locale, "HubSpot 阶段", "HubSpot stage")}><HubSpotProjectStageBadge stage={link.stage} locale={locale} /></td>
        <td data-label={pick(locale, "已有工单", "Tickets")} className="hs-num">{link.ticketCount}</td>
        <td data-label={pick(locale, "外部交期", "External due date")} className="hs-num">{hubspotDate(link.externalDueDate) || "—"}</td>
        <td data-label={pick(locale, "核查项", "Checks")}><HubSpotFlags flags={link.flags} locale={locale} />{link.syncState === "pending_review" && <HubSpotAcknowledge link={link} locale={locale} refresh={refresh} localize={localize} />}</td>
      </tr>)}</tbody></table></div></section>;
}

/** Inline badges plus the diff/reconcile entry points that the summary authorises. */
export function HubSpotLinkActions({ link, locale, refresh, localize, badges = false }: {
  link: HubSpotLinkSummary; locale: HubSpotLocale; refresh: () => void; localize?: Localize; badges?: boolean;
}) {
  const [open, setOpen] = useState<"diff" | "reconcile" | null>(null);
  return <span className="hs-link-actions">
    {badges && <><HubSpotStageBadge stage={link.stage} locale={locale} /><HubSpotSyncBadge state={link.syncState} locale={locale} /><HubSpotFlags flags={link.flags} locale={locale} stage={link.stage} /></>}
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
      <div><dt>{pick(locale, "HubSpot 工单阶段", "HubSpot ticket stage")}</dt><dd><HubSpotStageBadge stage={link.stage} locale={locale} prefixed={false} /></dd></div>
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
  const rework = link.stage === "Rework" || link.flags.includes("external_rework");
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
    <div className="hs-chips"><HubSpotSyncBadge state={link.syncState} locale={locale} /><HubSpotStageBadge stage={link.stage} locale={locale} /><HubSpotFlags flags={link.flags} locale={locale} stage={link.stage} /></div>
    {rework && <Notice tone="warn" title={pick(locale, "外部返修只进入核对", "HubSpot rework only enters review")}>
      <p>{pick(locale, "不改变本地规划、质检或签批，也不写回 HubSpot。需要返修时由销售在客户反馈中提交修改意见；远端解除返修前自动结单保持暂停。", "Local planning, QC and sign-off are unchanged and nothing is written to HubSpot. Sales submits revision comments as customer feedback. Auto-close stays paused until HubSpot leaves Rework.")}</p>
      <dl className="hs-facts">{link.reworkReason && <div><dt>{pick(locale, "返修原因", "Rework reason")}</dt><dd>{reworkReasonLabel(link.reworkReason, locale)}</dd></div>}
        {link.reworkStatus && <div><dt>{pick(locale, "返修状态", "Rework status")}</dt><dd>{reworkStatusLabel(link.reworkStatus, locale)}</dd></div>}
        {link.reworkNotes && <div className="wide"><dt>{pick(locale, "返修说明", "Rework notes")}</dt><dd>{link.reworkNotes}</dd></div>}</dl></Notice>}
    {hold && <Notice tone="warn" title={pick(locale, "HubSpot 外部挂起", "On hold in HubSpot")}><p>{pick(locale, "该工单的出站写入与自动结单已暂停。", "Outbound writes and auto-close are paused for this ticket.")}{link.holdReason ? ` ${pick(locale, "挂起原因：", "Reason: ")}${link.holdReason}` : ""}</p></Notice>}
    {state.phase === "loading" && <Loading label={pick(locale, "正在读取三方差异…", "Loading differences…")} />}
    {state.phase === "error" && <div className="hs-notice bad" role="alert"><strong>{pick(locale, "差异读取失败", "Could not load differences")}</strong><div>{state.message}</div>
      <button type="button" className="secondary-button" onClick={() => { setState({ phase: "loading" }); setReload(value => value + 1); }}>{pick(locale, "重新载入", "Reload")}</button></div>}
    {dto && <>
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
        : <Notice tone="info" title={pick(locale, "当前没有可执行的裁决", "No decision is available")}><p>{pick(locale, "需要项目负责人权限，或该冲突须先在 HubSpot 侧处理。", "A project manager decides, or the conflict must be handled in HubSpot first.")}</p></Notice>}
    </>}
    {error && <div className="hs-notice bad" role="alert"><strong>{error}</strong>
      {conflictReload && <button type="button" className="secondary-button" onClick={() => { setError(""); setConflictReload(false); setState({ phase: "loading" }); setReload(value => value + 1); }}>
        {pick(locale, "重新加载", "Reload")}</button>}</div>}
  </Dialog>;
}

/* ---------- reconcile in-flight writes ---------- */
type UncertainItem = { sequence: string; operation: "patch" | "create" | "note"; dispatchedMs: number; resultCode: string | null; remoteObjectId: string | null };
export function HubSpotReconcileDialog({ link, locale, localize, onClose, onDone }: {
  link: HubSpotLinkSummary; locale: HubSpotLocale; localize?: Localize; onClose: () => void; onDone: () => void;
}) {
  const [items, setItems] = useState<UncertainItem[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "reconcile" | "adjudicate">("");
  const [message, setMessage] = useState<{ tone: "ok" | "bad" | "warn"; text: string } | null>(null);
  const [certificate, setCertificate] = useState("");
  const [reload, setReload] = useState(0);
  const base = `/api/integrations/hubspot/links/${encodeURIComponent(link.id)}/uncertain`;
  useEffect(() => {
    let live = true;
    void hubspotRequest<{ items: UncertainItem[] }>(base).then(result => {
      if (!live) return;
      if (result.ok) { setItems(result.data.items ?? []); setLoadError(""); } else setLoadError(hubspotErrorText(locale, result.status, result.message, localize));
    });
    return () => { live = false; };
  }, [base, locale, localize, reload]);
  const operation = (value: string) => value === "create" ? pick(locale, "外建工单", "Create ticket") : value === "note" ? pick(locale, "外部备注", "External note") : pick(locale, "结单写回", "Close writeback");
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
        <td data-label={pick(locale, "回执", "Receipt")}>{item.resultCode ? pick(locale, "结果未确认", "Result unconfirmed") : pick(locale, "无回执", "No receipt")}{item.remoteObjectId ? <small className="hs-num">#{item.remoteObjectId}</small> : null}</td></tr>)}</tbody></table></div>}
    {message && <div className={`hs-notice ${message.tone}`} role={message.tone === "ok" ? "status" : "alert"}><strong>{message.text}</strong></div>}
    {items && items.some(item => !(item.operation === "create" && item.remoteObjectId)) && <details className="hs-advanced"><summary>{pick(locale, "提交双人签批的未生效证明", "Submit a dual-approved non-application certificate")}</summary>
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
};
/** Mirrors acceptedHubSpotScope: the ticket binds to one language task or an explicit whole-project scope. */
export function hubspotAcceptance(summary: HubSpotPlatformSummary | null | undefined, request: Row | null, plannedLanguages: string[][], projectTasks: Row[], locale: HubSpotLocale): HubSpotAcceptanceState | null {
  if (!request || !hubspotActive(summary)) return null;
  const link = hubspotLinkForRequest(summary, request.id);
  if (!link && request.creation_mode !== "hubspot_intake") return null;
  const blocked: string[] = [], notices: string[] = [];
  // D-SYNC-1 §9.4: a Project-sourced request has no Ticket scope to choose. Its Tickets are linked per language task later.
  const projectLink = link ? null : hubspotProjectLinkForRequest(summary, request.id);
  if (projectLink) {
    if (!["synced", "outbox_pending"].includes(projectLink.syncState)) blocked.push(pick(locale, `HubSpot 项目当前为「${hubspotSyncLabel(projectLink.syncState, locale)}」，请先完成核对。`, `The HubSpot project is "${hubspotSyncLabel(projectLink.syncState, locale)}". Resolve it first.`));
    if (projectLink.stage !== "Planning" && projectLink.stage !== "Execution") blocked.push(pick(locale, `HubSpot 项目阶段为「${hubspotProjectStageLabel(projectLink.stage, locale)}」，不能受理。`, `The HubSpot project stage is "${hubspotProjectStageLabel(projectLink.stage, locale)}" and cannot be accepted.`));
    if (!plannedLanguages.length) blocked.push(pick(locale, "请至少核定 1 片视频。", "Confirm at least one video."));
    if (projectLink.ticketCount) notices.push(pick(locale, `该项目在 HubSpot 已有 ${projectLink.ticketCount} 张工单，受理后可在项目内关联到对应语言任务，避免重复建单。`, `The project already has ${projectLink.ticketCount} HubSpot tickets. After acceptance, link them to their language tasks to avoid duplicates.`));
    return { link: null, blocked, notices, code: null, mode: "auto", options: [], allowProject: false, project: projectLink };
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
export function HubSpotAcceptanceScope({ state, value, onChange, locale, acknowledge }: {
  state: HubSpotAcceptanceState | null; value: HubSpotAcceptanceValue; onChange: (value: HubSpotAcceptanceValue) => void; locale: HubSpotLocale;
  /** D-SYNC-1: lets the PM keep the local version of a reviewed HubSpot Project right where acceptance is blocked. */
  acknowledge?: { refresh: () => void; localize?: Localize };
}) {
  if (!state) return null;
  const link = state.link, project = state.project;
  if (project) return <section className="full-field hs-accept" aria-label={pick(locale, "HubSpot 项目信息", "HubSpot project")}>
    <div className="hs-section-head"><h3>{pick(locale, "HubSpot 项目（只读）", "HubSpot project (read only)")}</h3><span className="hs-chips"><HubSpotProjectStageBadge stage={project.stage} locale={locale} /><HubSpotSyncBadge state={project.syncState} locale={locale} /></span></div>
    <dl className="hs-facts">
      <div><dt>{pick(locale, "项目", "Project")}</dt><dd className="hs-num">#{s(project.externalProjectId)}</dd></div>
      <div><dt>{pick(locale, "原始语种", "Source languages")}</dt><dd>{project.languages ? project.languages.split(";").map(value => hubspotLanguageLabel(value.trim(), locale)).join(pick(locale, "、", ", ")) : pick(locale, "未填写，受理时核定", "Not set; confirm at acceptance")}</dd></div>
      <div><dt>{pick(locale, "外部交期", "External due date")}</dt><dd className="hs-num">{hubspotDate(project.externalDueDate) || "—"}</dd></div>
      <div><dt>{pick(locale, "已有工单", "Existing tickets")}</dt><dd className="hs-num">{project.ticketCount}</dd></div>
      {project.flags.some(flag => flag !== "default_region_assumed") ? <div className="wide"><dt>{pick(locale, "核查项", "Checks")}</dt><dd><HubSpotFlags flags={project.flags.filter(flag => flag !== "default_region_assumed")} locale={locale} /></dd></div> : null}
    </dl>
    {state.blocked.map(text => <Notice key={text} tone="bad" alert title={text} />)}
    {!state.blocked.length && state.notices.map(text => <Notice key={text} tone="info" title={text} />)}
    {project.syncState === "pending_review" && acknowledge && <HubSpotAcknowledge link={project} locale={locale} refresh={acknowledge.refresh} localize={acknowledge.localize} />}
  </section>;
  return <section className="full-field hs-accept" aria-label={pick(locale, "HubSpot 工单信息", "HubSpot ticket")}>
    <div className="hs-section-head"><h3>{pick(locale, "HubSpot 工单（只读）", "HubSpot ticket (read only)")}</h3>{link && <span className="hs-chips"><HubSpotStageBadge stage={link.stage} locale={locale} /><HubSpotSyncBadge state={link.syncState} locale={locale} /></span>}</div>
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
  const pausedStage = !link.stage || ["Rework", "On Hold", "Draft", "Internal Review"].includes(link.stage);
  const verifyCompletion = link.flags.includes("verify_completion_receipt");
  let kind: HubSpotDeliveryKind = "ready", reason = "";
  if (summary.mode !== "controlled_bidirectional" || !summary.completedWriteback || (summary.writeProjects && !summary.writeProjects.includes(projectId))) kind = "writebackOff";
  // Review states win over "Completed": a Completed stage that does not match our receipt is a conflict, not "done".
  else if (pausedState || verifyCompletion || pausedStage) {
    kind = "blocked";
    reason = verifyCompletion ? pick(locale, "HubSpot 显示已完成，但与本地交付回执不一致，需 PM 核对。", "HubSpot shows Completed, but it does not match the local delivery receipt; the project manager must review it.")
      : link.stage === "On Hold" ? pick(locale, "HubSpot 已将此工单外部挂起（On Hold）。", "HubSpot has this ticket On Hold.")
      : link.stage === "Rework" ? pick(locale, "HubSpot 已将此工单标记为外部返修（Rework）。", "HubSpot has this ticket in Rework.")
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
      <span className="hs-route-end"><small>{pick(locale, "远端当前阶段", "Current HubSpot stage")}</small><HubSpotStageBadge stage={link.stage} locale={locale} english /></span>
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
export function HubSpotProjectLinks({ summary, project, languages, locale, refresh, localize, accountEmail }: {
  summary: HubSpotPlatformSummary | null | undefined; project: Row; languages: Row[]; locale: HubSpotLocale; refresh: () => void; localize?: Localize; accountEmail: string;
}) {
  const [open, setOpen] = useState(false);
  if (!hubspotActive(summary)) return null;
  const links = summary.links.filter(link => link.projectId === s(project.id));
  const projectLink = (summary.projectLinks ?? []).find(link => link.projectId === s(project.id)) ?? null;
  // The server binds only for the project's own manager; hide the entry for everyone else.
  const canBind = summary.actions.includes("bind") && !["已终止", "已归档"].includes(s(project.status)) && Boolean(accountEmail) && s(project.project_owner_email) === accountEmail;
  if (!links.length && !canBind && !projectLink) return null;
  // D-SYNC-1 §9.12 #11: linked after delivery, so no close-out event will come from AIGC.
  const deliveredOpen = (link: HubSpotLinkSummary) => Boolean(link.languageProjectId) && link.stage !== "Completed" &&
    ["已交付", "已归档"].includes(s(languages.find(item => s(item.id) === link.languageProjectId)?.status));
  const taskName = (id: string | null) => {
    if (!id) return pick(locale, "整项目", "Whole project");
    const task = languages.find(item => s(item.id) === id);
    return task ? [s(task.video_name), s(task.language) || s(task.language_code)].filter(Boolean).join(" · ") : pick(locale, "语言任务", "Language task");
  };
  return <section className="hs-project" aria-label={pick(locale, "HubSpot 工单关联", "HubSpot ticket links")}>
    <div className="hs-section-head"><h3>{pick(locale, "HubSpot 工单关联", "HubSpot ticket links")}</h3>
      {canBind && <button type="button" className="secondary-button" onClick={() => setOpen(true)}>{pick(locale, "补绑历史 HubSpot 工单", "Link historical HubSpot ticket")}</button>}</div>
    {projectLink && <HubSpotProjectSource link={projectLink} canRelease={canBind} unlinked={projectLink.pendingTicketIds.length} locale={locale} refresh={refresh} localize={localize} />}
    {links.length ? <ul className="hs-link-list">{links.map(link => <li key={link.id}><span><strong className="hs-num">HubSpot #{s(link.ticketId)}</strong><small>{taskName(link.languageProjectId)}{link.subject ? ` · ${hubspotSanitizeText(link.subject, locale)}` : ""}</small>{deliveredOpen(link) && <small className="hs-warn-text">{pick(locale, "该语言任务已交付，请在 HubSpot 把这张工单改为已完成。", "This task is delivered; complete this ticket in HubSpot.")}</small>}{link.flags.includes("ownership_changed") && <small className="hs-warn-text">{pick(locale, "该工单在 HubSpot 已移到其他项目或公司，内容已隐藏。请在 HubSpot 更正归属后等待同步。", "This ticket moved to another project or company in HubSpot, so its content is hidden. Correct it in HubSpot and wait for sync.")}</small>}</span>
      <HubSpotLinkActions link={link} locale={locale} refresh={refresh} localize={localize} badges /></li>)}</ul>
      : <p className="hs-empty">{pick(locale, "尚未关联 HubSpot 工单。", "No HubSpot ticket is linked yet.")}</p>}
    {open && <HubSpotBindDialog summary={summary} project={project} languages={languages} locale={locale} localize={localize} onReload={refresh}
      onClose={() => setOpen(false)} onDone={() => { setOpen(false); refresh(); }} />}
  </section>;
}
const OUTBOUND: Record<string, [string, string, string]> = {
  pending: ["排队中", "Queued", ""], running: ["写入中", "Writing", ""], retry: ["稍后重试", "Retrying", "warn"],
  applied: ["已写入", "Written", "ok"], uncertain: ["结果待核对", "Outcome to verify", "warn"], blocked: ["已暂停写入", "Write paused", "bad"],
};
/** D-SYNC-1: the HubSpot Project behind an AIGC project, the existing-ticket gate and the Project write status. */
function HubSpotProjectSource({ link, canRelease, unlinked, locale, refresh, localize }: {
  link: HubSpotProjectLinkSummary; canRelease: boolean; unlinked: number; locale: HubSpotLocale; refresh: () => void; localize?: Localize;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = link.projectId != null && link.pendingTicketIds.length > 0;
  const release = async () => {
    if (busy) return;
    setBusy(true); setError("");
    const result = await hubspotRequest(`/api/integrations/hubspot/project-links/${encodeURIComponent(link.id)}/release`, { revision: link.revision });
    setBusy(false);
    if (!result.ok) { setError(hubspotErrorText(locale, result.status, result.message, localize)); return; }
    refresh();
  };
  const outbound = link.outbound ? OUTBOUND[link.outbound.state] ?? ["待核查", "To check", "warn"] : null;
  return <div className="hs-project-source">
    <p><strong>{pick(locale, "来自 HubSpot 项目", "From HubSpot project")} <span className="hs-num">#{s(link.externalProjectId) || "—"}</span></strong>
      <span className="hs-chips"><HubSpotProjectStageBadge stage={link.stage} locale={locale} /><HubSpotSyncBadge state={link.syncState} locale={locale} />
        {outbound && link.outbound && <span className={`hs-pill ${outbound[2]}`}>{link.outbound.op === "project_create" ? pick(locale, "建项目：", "Create project: ") : pick(locale, "结项：", "Completion: ")}{pick(locale, outbound[0], outbound[1])}</span>}
        <HubSpotFlags flags={link.flags.filter(flag => flag !== "existing_tickets_pending")} locale={locale} /></span></p>
    {pending && <Notice tone="warn" title={pick(locale, `该项目在 HubSpot 有 ${link.ticketCount} 张存量工单，其中 ${unlinked} 张尚未关联。`, `The HubSpot project has ${link.ticketCount} existing tickets; ${unlinked} are not linked yet.`)}>
      {pick(locale, `尚未关联：${link.pendingTicketIds.map(id => "#" + id).join("、")}。请先用「补绑历史 HubSpot 工单」把需要的工单关联到对应语言任务；其余确认不需要关联的，点击下方按钮，系统随后才为未关联工单的语言任务自动建单，避免重复。`, `Not linked yet: ${link.pendingTicketIds.map(id => "#" + id).join(", ")}. Link the ones you need to their language tasks; confirm the rest below. Only then are tickets created for tasks without one, avoiding duplicates.`)}
      {canRelease && <div><button type="button" className="secondary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void release()}>
        {busy ? pick(locale, "正在提交…", "Submitting…") : pick(locale, "其余存量工单无需关联，开始自动建单", "Remaining tickets need no link; start creating tickets")}</button></div>}
    </Notice>}
    {(link.syncState === "pending_review" || link.outbound?.state === "blocked") && <HubSpotAcknowledge link={link} locale={locale} refresh={refresh} localize={localize} />}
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
function HubSpotAcknowledge({ link, locale, refresh, localize }: { link: HubSpotProjectLinkSummary; locale: HubSpotLocale; refresh: () => void; localize?: Localize }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
  return <Notice tone="warn" title={frozen ? pick(locale, `HubSpot 写入已暂停（${link.outbound?.resultCode ?? ""}）。核对后可重新检查。`, `The HubSpot write is paused (${link.outbound?.resultCode ?? ""}). Re-check it after review.`)
    : blocked ? pick(locale, "HubSpot 项目的客户已变更、项目已不存在，或本地需求已不存在，请先在 HubSpot 更正。", "The HubSpot project changed customer, no longer exists, or its local request is gone. Correct HubSpot first.")
    : link.flags.includes("legacy_ticket_intake") ? pick(locale, "该项目的工单已按旧方式受理过，不会再生成需求。", "Tickets of this project were already taken in through the old flow; no new request will be created.")
    : pick(locale, "HubSpot 项目有变化，已暂停同步。请核对后决定是否保留本地内容。", "The HubSpot project changed and sync is paused. Review it and keep the local version if correct.")}>
    {!blocked && !frozen && (link.reviewChanges?.length ?? 0) > 0 && <HubSpotReviewChanges changes={link.reviewChanges!} locale={locale} />}
    {!blocked && <div><button type="button" className="secondary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void run()}>
      {busy ? pick(locale, "正在提交…", "Submitting…") : link.flags.includes("legacy_ticket_intake") ? pick(locale, "确认，仅保留为历史记录", "Confirm and keep as history") : pick(locale, "已核对，保留本地内容并继续同步", "Reviewed; keep local and continue")}</button></div>}
    {error && <p className="hs-status" role="alert">{error}</p>}
  </Notice>;
}
type BindError = { text: string; reload: boolean };
export function HubSpotBindDialog({ summary, project, languages, locale, localize, onClose, onDone, onReload }: {
  summary: HubSpotPlatformSummary; project: Row; languages: Row[]; locale: HubSpotLocale; localize?: Localize; onClose: () => void; onDone: () => void; onReload?: () => void;
}) {
  const projectId = s(project.id);
  const occupied = summary.links.filter(link => link.projectId === projectId);
  // D-SYNC-1 §9.11 (S2): Tickets of the linked HubSpot Project that are not linked to any task yet.
  const linkedTickets = new Set(summary.links.filter(link => link.projectId != null).map(link => s(link.ticketId)));
  const candidates = ((summary.projectLinks ?? []).find(link => link.projectId === projectId)?.pendingTicketIds ?? []).filter(id => !linkedTickets.has(id));
  const wholeTaken = occupied.some(link => link.languageProjectId == null);
  const tasks = languages.filter(task => s(task.project_id) === projectId && s(task.status) !== "已终止");
  const [scope, setScope] = useState<"" | "project" | string>("");
  const [ticketId, setTicketId] = useState("");
  const [reason, setReason] = useState("");
  const [needsReason, setNeedsReason] = useState(false);
  const [lookup, setLookup] = useState<HubSpotLookupDTO | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState<"" | "lookup" | "confirm">("");
  const [error, setError] = useState<BindError | null>(null);
  const [stale, setStale] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // Every edit or new lookup bumps the sequence; a response for an older sequence is discarded.
  const lookupSeq = useRef(0);
  const confirmLock = useRef(false);
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 15000); return () => window.clearInterval(id); }, []);
  const reset = () => {
    lookupSeq.current += 1;
    if (lookup || ack) setStale(true);
    setLookup(null); setAck(false); setError(null);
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
    if (!scope || !validId) return;
    const mine = ++lookupSeq.current;
    setBusy("lookup"); setError(null); setStale(false); setAck(false); setLookup(null);
    const result = await hubspotRequest<HubSpotLookupDTO>("/api/integrations/hubspot/bind/lookup", input());
    if (mine !== lookupSeq.current) return;
    setBusy("");
    if (result.ok) { setLookup(result.data); setNow(Date.now()); return; }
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
    if (!lookup || !ack || busy || confirmLock.current) return;
    if (Date.now() >= lookup.expiresAt) { setNow(Date.now()); setAck(false); return; }
    confirmLock.current = true;
    setBusy("confirm"); setError(null);
    const result = await hubspotRequest<{ syncState: HubSpotSyncState }>("/api/integrations/hubspot/bind/confirm", { ...input(), confirmationTicket: lookup.confirmationTicket });
    confirmLock.current = false;
    setBusy("");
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
  const target = scope === "project" ? pick(locale, "关联整个项目", "Link the whole project") : [s(chosenTask?.video_name), s(chosenTask?.language)].filter(Boolean).join(" · ");
  return <Dialog locale={locale} size="mid" busy={Boolean(busy)} onClose={onClose} title={pick(locale, "补绑历史 HubSpot 工单", "Link historical HubSpot ticket")}
    sub={<>{pick(locale, "本地项目", "Local project")} <strong>{s(project.name)}</strong>{s(project.client_name) ? ` · ${s(project.client_name)}` : ""}</>}
    footer={<><small className="hs-foot-note">{pick(locale, "需要项目管理与专项补绑授权", "Requires project management and linking access")}</small>
      <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={onClose}>{pick(locale, "取消", "Cancel")}</button>
      <button type="button" className="primary-button" aria-busy={busy === "confirm" || undefined} disabled={!lookup || !ack || expired || Boolean(busy)} onClick={() => void confirm()}>
        {busy === "confirm" ? pick(locale, "正在绑定…", "Linking…") : pick(locale, "确认绑定", "Confirm link")}</button></>}>
    <ol className="hs-flow">
      <li className={stepClass(Boolean(scope), !scope)}><h4>{pick(locale, "选择绑定范围", "Choose the scope")}</h4>
        <fieldset className="hs-choices"><legend className="hs-sr">{pick(locale, "绑定范围", "Scope")}</legend>
          <label className={`hs-choice${wholeTaken || occupied.length ? " off" : ""}`}><input type="radio" name="hs-bind-scope" checked={scope === "project"} disabled={wholeTaken || occupied.length > 0}
            onChange={() => { setScope("project"); reset(); }} /><span>{pick(locale, "关联整个项目", "Link the whole project")}
            <small>{occupied.length ? pick(locale, "该项目已有工单关联，无法再关联整个项目。", "This project already has a ticket link; the whole project cannot also be linked.") : pick(locale, "覆盖项目内全部语言任务；与语种级关联互斥，同一项目最多一条。", "Covers every language task; excludes language-level links; one per project.")}</small></span></label>
          {tasks.map(task => {
            const taken = wholeTaken || occupied.some(link => link.languageProjectId === s(task.id));
            return <label key={s(task.id)} className={`hs-choice${taken ? " off" : ""}`}>
              <input type="radio" name="hs-bind-scope" checked={scope === s(task.id)} disabled={taken} onChange={() => { setScope(s(task.id)); reset(); }} />
              <span>{[s(task.video_name), s(task.language) || s(task.language_code)].filter(Boolean).join(" · ")}<small>{taken ? pick(locale, "已有工单关联", "Already linked") : pick(locale, "绑定到该语言任务", "Bind to this language task")}</small></span></label>;
          })}
          {!tasks.length && <p className="hs-empty">{pick(locale, "项目没有未终止的语言任务，只能选择关联整个项目。", "The project has no active language tasks; only the whole project can be linked.")}</p>}
        </fieldset></li>
      <li className={stepClass(Boolean(lookup), Boolean(scope) && !lookup)}><h4>{pick(locale, "输入工单号并只读查询", "Enter the ticket ID and look it up")}</h4>
        <div className="hs-inline"><label className="hs-field"><span>{pick(locale, "HubSpot 工单编号", "HubSpot ticket ID")}</span>
          <input inputMode="numeric" autoComplete="off" maxLength={39} value={ticketId} aria-invalid={Boolean(ticketId) && !validId || undefined}
            onChange={event => { setTicketId(event.target.value.trim()); reset(); setNeedsReason(false); setReason(""); }} /></label>
          <button type="button" className="secondary-button" aria-busy={busy === "lookup" || undefined} disabled={!scope || !validId || Boolean(busy)} onClick={() => void runLookup()}>
            {busy === "lookup" ? pick(locale, "正在查询…", "Looking up…") : pick(locale, "查询核对", "Look up")}</button></div>
        {candidates.length > 0 && <div className="hs-candidates"><small>{pick(locale, "该 HubSpot 项目下尚未关联的工单：", "Unlinked tickets of this HubSpot project:")}</small>
          <span className="hs-chips">{candidates.map(id => <button key={id} type="button" className={`hs-pill${ticketId === id ? " ok" : ""}`} aria-pressed={ticketId === id}
            onClick={() => { setTicketId(id); reset(); setNeedsReason(false); setReason(""); }}>#{id}</button>)}</span></div>}
        {needsReason && <label className="hs-field"><span>{pick(locale, "重新关联已删除工单原因 *", "Reason for relinking a deleted ticket *")}</span>
          <input data-tombstone-reason maxLength={240} value={reason} onChange={event => { setReason(event.target.value); reset(); }} /></label>}
      </li>
      <li className={stepClass(false, Boolean(lookup))}><h4>{pick(locale, "核对详情并确认", "Check details and confirm")}</h4>
        <div aria-live="polite">
          {busy === "lookup" && <Loading label={pick(locale, "正在只读查询 HubSpot…", "Looking up the ticket in HubSpot (read only)…")} />}
          {error && <div className="hs-notice bad" role="alert"><strong>{error.text}</strong>
            {error.reload && <button type="button" className="secondary-button" disabled={!scope || !validId || Boolean(busy)} onClick={reloadAndLookup}>{pick(locale, "重新加载", "Reload")}</button>}</div>}
          {!lookup && !error && busy !== "lookup" && <p className="hs-muted">{stale ? pick(locale, "范围或编号已变更，之前的核对已失效，请重新查询。", "The scope or ID changed, so the earlier check no longer applies. Look it up again.")
            : pick(locale, "先选择范围并查询，核对无误后才能确认。仅关联已有项目，不会重复生成待受理需求。", "Choose a scope and look up the ticket first. This links an existing project without creating another intake request.")}</p>}
          {lookup && <div className="hs-card">
            <div className="hs-section-head"><span><small className="hs-num">HubSpot #{lookup.ticket.id}</small><strong>{lookup.ticket.subject ? hubspotSanitizeText(lookup.ticket.subject, locale) : pick(locale, "未命名工单", "Untitled ticket")}</strong></span><HubSpotStageBadge stage={lookup.ticket.stage} locale={locale} /></div>
            <dl className="hs-facts">
              {s(project.client_name) ? <div><dt>{pick(locale, "客户（已核对映射）", "Customer (mapping verified)")}</dt><dd>{s(project.client_name)}</dd></div> : null}
              <div><dt>{pick(locale, "管线", "Pipeline")}</dt><dd>{pick(locale, "AIGC 视频制作管线", "AIGC Video Production Pipeline")}</dd></div>
              <div><dt>{pick(locale, "原始语种", "Source language")}</dt><dd>{hubspotLanguageLabel(lookup.ticket.language, locale)}</dd></div>
              <div><dt>{pick(locale, "远端最后修改", "Last modified in HubSpot")}</dt><dd className="hs-num">{new Date(lookup.ticket.modifiedAt).toISOString().slice(0, 10)}</dd></div>
              <div className="wide"><dt>{pick(locale, "将关联到", "Will link to")}</dt><dd>{s(project.name)} · {target}</dd></div>
            </dl>
            <Notice tone={historyOnly ? "info" : "warn"} title={modeNote}>
              {!historyOnly && (lookup.ticket.stage === "On Hold" || lookup.ticket.stage === "Rework") ? <p>{pick(locale, "远端当前为外部挂起或外部返修，绑定后会先进入待核对。", "HubSpot currently has the ticket on hold or in rework, so it starts in review after linking.")}</p> : null}
            </Notice>
            {!historyOnly && chosenTask && ["已交付", "已归档"].includes(s(chosenTask.status)) && <Notice tone="warn" title={pick(locale, "该语言任务已交付。绑定后，请在 HubSpot 把这张工单改为已完成。", "This language task is already delivered. After linking, complete this ticket in HubSpot.")} />}
            {lookup.overrideReview && <Notice tone="warn" title={pick(locale, "以下工单编号曾被删除，确认后将恢复关联", "These ticket IDs were deleted. Confirming restores their links")}>
              <ul className="hs-remaining">{lookup.overrideReview.aliases.filter(alias => alias.deletedAt).map(alias => <li key={alias.externalId} className="hs-num">#{alias.externalId} · {hubspotDate(alias.deletedAt)}</li>)}</ul></Notice>}
            {expired ? <Notice tone="warn" alert title={pick(locale, "确认时间已过，请重新查询。", "The check expired. Look the ticket up again.")} />
              : <p className="hs-muted hs-num">{pick(locale, `请在 ${confirmBy}（当前时区）前完成确认，超时需重新查询`, `Confirm by ${confirmBy} (local time), or look up the ticket again`)}</p>}
            <label className="hs-check"><input type="checkbox" checked={ack} disabled={expired} onChange={event => setAck(event.target.checked)} />
              <span>{pick(locale, "我已核对客户、管线、阶段与关联范围。仅关联已有项目，不会重复生成待受理需求。", "I checked the customer, pipeline, stage and scope. This links the existing project without creating another intake request.")}</span></label>
          </div>}
        </div></li>
    </ol>
  </Dialog>;
}
