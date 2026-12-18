import { PublicError } from "./security-controls";
import {validBusinessTitle} from "./business-title";
export type BusinessLocale = "zh" | "en";
export type BusinessNameKind = "project" | "video" | "request" | "client" | "client_legal" | "contact";
type Row = Record<string, unknown>;
const str = (value: unknown) => String(value ?? "");
export const hasChinese = (value: unknown) => /\p{Script=Han}/u.test(str(value));
export function nameFields(kind: string) {
  const field = kind === "request" ? "title" : kind === "contact" ? "contact_name" : kind === "client_legal" ? "legal_name" : "name";
  return { field, source: `source_${field}`, zh: `${field}_zh`, en: `${field}_en` };
}
export function originalBusinessName(row: Row, kind: string = "project") {
  const keys = nameFields(kind);
  return str(row[keys.source] || row[keys.field]);
}
/** Selectable production languages, in picker order. */
export const languageLabels = [
  ["en-US", "英语（美国）", "English (US)"], ["en-GB", "英语（英国）", "English (UK)"], ["zh-CN", "中文", "Chinese"],
  ["ms-MY", "马来语", "Bahasa Melayu"], ["th-TH", "泰语", "Thai"],
  ["id-ID", "印度尼西亚语", "Indonesian"], ["vi-VN", "越南语", "Vietnamese"],
  ["ja-JP", "日语", "Japanese"], ["ko-KR", "韩语", "Korean"],
  ["yue-HK", "粤语", "Cantonese"], ["es-ES", "西班牙语", "Spanish"],
  ["pt-BR", "葡萄牙语", "Portuguese"], ["ar-SA", "阿拉伯语", "Arabic"],
  ["zh-TW", "繁体中文", "Chinese (Traditional)"], ["es-419", "西班牙语（拉丁美洲）", "Spanish (Latin America)"],
  ["fr-FR", "法语", "French"], ["de-DE", "德语", "German"], ["it-IT", "意大利语", "Italian"],
  ["hi-IN", "印地语", "Hindi"],
] as const;
// Codes no longer offered for selection that historical tasks may still carry.
const legacyLanguageLabels = [["ar", "阿拉伯语", "Arabic"]] as const;
// Earlier labels and codes, resolved to what the picker offers today.
const legacyLanguageAliases: Record<string, string> = {
  english: "en-US", "英语": "en-US", ar: "ar-SA", "arabic (unspecified region)": "ar-SA", "阿拉伯语（未指定地区）": "ar-SA",
};
/** Resolve a code or a current/legacy language name to a selectable code. */
export function selectableLanguageCode(raw: unknown) {
  const value = str(raw).trim().toLowerCase();
  return languageLabels.find(row => row.some(v => v.toLowerCase() === value))?.[0] ?? legacyLanguageAliases[value];
}
export function languageLabel(code: unknown, fallback: unknown, locale: BusinessLocale) {
  const key = str(code).toLowerCase();
  const value = str(fallback).trim().toLowerCase();
  const rows = [...languageLabels, ...legacyLanguageLabels];
  // Code wins over stored names: "Arabic" is both ar-SA's and legacy ar's name.
  const match = rows.find(row => row[0].toLowerCase() === key) ?? (value ? rows.find(row => row.some(v => v.toLowerCase() === value)) : undefined);
  if (match) return match[locale === "zh" ? 1 : 2];
  if (key === "und") return locale === "zh" ? "待确认语言" : "Language needs review";
  return value || str(code);
}

// Detect the old word-replacement fallback only; never use it to generate a title.
const legacyWords: Array<[RegExp, string]> = [
  [/品牌故事/g,"Brand Story"],[/品牌/g,"Brand"],[/故事/g,"Story"],[/产品/g,"Product"],[/教育/g,"Education"],
  [/发布/g,"Launch"],[/宣传片/g,"Campaign Film"],[/招聘片/g,"Hiring Film"],[/短片/g,"Short Film"],
  [/预告片/g,"Trailer"],[/视频/g,"Video"],[/广告/g,"Campaign"],[/春节/g,"Lunar New Year"],
  [/斋月/g,"Ramadan"],[/夏季/g,"Summer"],[/汽车/g,"Automotive"],[/测试/g,"Test"],[/项目/g,"Project"],
];
export function isLegacyTitle(source: string, translation: string) {
  if (!/[\u3400-\u9fff]/.test(source)) return false;
  let old = source;
  for (const [pattern, replacement] of legacyWords) old = old.replace(pattern, ` ${replacement} `);
  old = old.replace(/\s+/g, " ").trim();
  return translation !== source && (translation === old || (/\p{Script=Han}/u.test(old) && /^Project [A-Za-z0-9_-]+$/.test(translation)));
}
export function nameNeedsTranslation(row: Row, kind: BusinessNameKind = "project") {
  const source = originalBusinessName(row, kind);
  if (!hasChinese(source)) return false;
  if (row.translation_status === "generated" || row.translation_status === "confirmed") return false;
  const en = str(row[nameFields(kind).en]).trim();
  return !en || hasChinese(en) || isLegacyTitle(source, en);
}
export function businessTitle(row: Row, locale: BusinessLocale, kind: BusinessNameKind = "project") {
  const source = originalBusinessName(row, kind);
  // Business names translate only Chinese -> English. Existing reverse caches
  // never replace an English original, and Chinese always shows the source.
  if (locale === "zh" || !hasChinese(source)) return source;
  const translated = str(row[nameFields(kind).en]);
  return translated && !hasChinese(translated) && (row.translation_status || !isLegacyTitle(source, translated)) ? translated : source;
}
export function applyNameTranslation(row: Row, kind: string, translations: Row[]) {
  const source = originalBusinessName(row, kind);
  const record = translations.find(t => t.entity_kind === kind && t.entity_id === row.id && t.source_name === source);
  if (!record || !["generated", "confirmed"].includes(str(record.status))) return row;
  const { zh: zhKey, en: enKey } = nameFields(kind);
  // A later manual edit always takes precedence over an older translation.
  if (str(row[zhKey]) !== str(record.base_zh) || str(row[enKey]) !== str(record.base_en)) return row;
  return { ...row, [zhKey]: record.name_zh, [enKey]: record.name_en, translation_status: record.status };
}

const eventNames: Record<string, [string, string]> = {
  "business.delete-customer": ["客户移入回收站", "Customer moved to recycle bin"],
  "business.delete-request": ["待受理项目移入回收站", "Pending project moved to recycle bin"],
  "business.restore-customer": ["客户已恢复", "Customer restored"],
  "business.restore-request": ["待受理项目已恢复", "Pending project restored"],
  project_request: ["项目需求", "Project brief"], assignment: ["任务分配", "Assignment"],
  materials: ["项目资料", "Project materials"], production: ["制作", "Production"], feedback: ["客户反馈", "Customer feedback"],
  status: ["状态更新", "Status update"], notification: ["通知", "Notification"], access: ["访问权限", "Access"],
  name: ["名称", "Name"], translation: ["译名", "Translation"], standards: ["素材标准", "Material standards"],
  submit: ["提交", "Submit"], review_submitted: ["质检已提交", "Review submitted"], render_submitted: ["成片已送审", "Render submitted"],
  accept: ["接受", "Accept"], rejected_login: ["登录被拒绝", "Login denied"], admin_released: ["管理员释放会话", "Session released by administrator"],
  handover: ["制作交接", "Handover"], review: ["质检", "Quality review"], delivery: ["交付", "Delivery"],
  customer_feedback: ["客户反馈", "Customer feedback"], customer_revision: ["客户修改", "Customer revision"],
  materials_required: ["补充资料", "Materials required"], system: ["系统通知", "System notification"],
  session: ["登录会话", "Session"], account: ["账号", "Account"], project: ["项目", "Project"],
  client: ["客户", "Customer"], file: ["文件", "File"], folder: ["文件夹", "Folder"],
  quality: ["质检", "Quality review"], asset: ["素材", "Asset"], language: ["语言任务", "Language task"],
  checkpoint: ["检查点", "Checkpoint"], request: ["项目需求", "Project brief"],
  "production.progress_saved": ["制作进度已保存", "Production progress saved"],
  signed_in: ["登录成功", "Signed in"], signed_out: ["主动退出", "Signed out"],
  created: ["已创建", "Created"], updated: ["已更新", "Updated"], deleted: ["已删除", "Deleted"],
  restored: ["已恢复", "Restored"], enabled: ["已启用", "Enabled"], disabled: ["已停用", "Disabled"],
  delivered: ["已交付", "Delivered"], approved: ["已通过", "Approved"], rejected: ["已驳回", "Rejected"],
  submitted: ["已提交", "Submitted"], confirmed: ["已确认", "Confirmed"], accepted: ["已接手", "Accepted"],
  paused: ["已暂停", "Paused"], resumed: ["已恢复", "Resumed"], terminated: ["已终止", "Terminated"],
  archived: ["已归档", "Archived"], unarchived: ["已取消归档", "Unarchived"],
  version_uploaded: ["新版本已上传", "Version uploaded"], uploaded: ["已上传", "Uploaded"],
  password_reset: ["密码已重置", "Password reset"], password_changed: ["密码已修改", "Password changed"],
  permissions_updated: ["权限已更新", "Permissions updated"], published: ["已发布", "Published"],
  "hubspot.request_submitted": ["HubSpot 同步立项", "HubSpot intake request"],
  "hubspot.request_revised": ["HubSpot 更新立项内容", "HubSpot intake updated"],
  "hubspot.request.revise_submitted": ["修订 HubSpot 立项需求", "HubSpot request revised"],
  "hubspot.bind.lookup": ["HubSpot 补绑查询", "HubSpot link lookup"],
  "hubspot.bind.confirm": ["HubSpot 补绑确认", "HubSpot link confirmed"],
  "hubspot.diff.resolve": ["HubSpot 差异裁决", "HubSpot diff resolved"],
  "hubspot.connection.changed": ["HubSpot 集成模式变更", "HubSpot mode updated"],
  "hubspot.nonapplication.certified": ["HubSpot 在途写回已核定未应用", "HubSpot non-application certified"],
  "hubspot.write_rejected": ["HubSpot 写回被拒绝", "HubSpot write rejected"],
  "hubspot.receipt_verified": ["HubSpot 结单回执已核对", "HubSpot completion receipt verified"],
  "hubspot.reconciled": ["HubSpot 在途写入已对账", "HubSpot write reconciled"],
  "hubspot.remote_missing": ["HubSpot 工单缺失已标记", "HubSpot remote ticket missing"],
  // 2026-12-09: HubSpot company settings and Project intake (D-SYNC-1, plan v3) no longer read as "Other event".
  "hubspot.company.add": ["添加 HubSpot 公司对应", "HubSpot company added"],
  "hubspot.company.update": ["修改 HubSpot 公司对应", "HubSpot company updated"],
  "hubspot.company.default": ["设置建单默认公司", "Default ticket company set"],
  "hubspot.company.delete": ["删除 HubSpot 公司对应", "HubSpot company removed"],
  "hubspot.company.import": ["导入 HubSpot 公司对应", "HubSpot companies imported"],
  "hubspot.project.complete_intake": ["补齐 HubSpot 项目资料", "HubSpot project details completed"],
  "hubspot.project.dismiss": ["HubSpot 项目不在 AIGC 处理", "HubSpot project set aside in AIGC"],
  "hubspot.project.restore": ["HubSpot 项目恢复到待补齐", "HubSpot project restored to the staged list"],
  "hubspot.project.accept_company": ["确认 HubSpot 项目新公司", "HubSpot project company confirmed"],
  "hubspot.project.restore_company": ["改回 HubSpot 项目公司", "HubSpot project company restored"],
  "hubspot.project.reassign_request": ["HubSpot 项目改归客户", "HubSpot project moved to customer"],
  "hubspot.project.acknowledge_review": ["HubSpot 项目复核已确认", "HubSpot project review acknowledged"],
  "hubspot.project.clear_blocked_write": ["解除 HubSpot 项目写入阻塞", "HubSpot project write unblocked"],
  "hubspot.project.release_tickets": ["释放 HubSpot 项目旧工单", "HubSpot project tickets released"],
  "hubspot.project_request_submitted": ["HubSpot 项目同步立项", "HubSpot project intake request"],
  "hubspot.project_request_revised": ["HubSpot 项目更新立项内容", "HubSpot project intake updated"],
  "hubspot.project_accepted": ["HubSpot 项目已受理", "HubSpot project accepted"],
  "hubspot.project_create_queued": ["排队创建 HubSpot 项目", "HubSpot project creation queued"],
  "hubspot.project_complete_queued": ["排队回写 HubSpot 项目完成", "HubSpot project completion queued"],
  "hubspot.project_written": ["HubSpot 项目已写入", "HubSpot project written"],
  "hubspot.project_reconciled": ["HubSpot 项目写入已对账", "HubSpot project write reconciled"],
  "hubspot.project_write_rejected": ["HubSpot 项目写入被拒绝", "HubSpot project write rejected"],
  "hubspot.project_missing": ["HubSpot 项目缺失已标记", "HubSpot project missing"],
};
export function eventLabel(value: unknown, locale: BusinessLocale) {
  const key = str(value);
  const index = locale === "zh" ? 0 : 1;
  if (eventNames[key]) return eventNames[key][index];
  const parts = key.split(".");
  if (parts.every(part => eventNames[part])) return parts.map(part => eventNames[part][index]).join(" · ");
  return locale === "zh" ? "其他操作" : "Other event";
}

export function validateNamePair(source: string, value: unknown, allowTitleSymbols = false) {
  if (!hasChinese(source)) throw new PublicError("Only Chinese original names need translation.");
  if (!value || typeof value !== "object") throw new PublicError("Invalid translated name.");
  const data = value as Row;
  const zh = typeof data.zh === "string" ? data.zh.trim() : "";
  const en = typeof data.en === "string" ? data.en.trim() : "";
  if (allowTitleSymbols) { validBusinessTitle(String(data.zh ?? "")); validBusinessTitle(String(data.en ?? "")); }
  if (!zh || !en || [zh, en].some(v => v.length > 80 || (!allowTitleSymbols && /[\\/:*?"<>|\r\n]/.test(v))) ||
    /[\u3400-\u9fff]/.test(en) || !/[\u3400-\u9fff]/.test(zh))
    throw new PublicError("Invalid translated name.");
  // Original spelling/numbers remain authoritative in the source language.
  return { zh: source, en };
}

// Translate only the application's known default, not employees' free-text notes.
export function customerFeedbackSummary(row: Row, locale: BusinessLocale) {
  const summary = str(row.summary);
  if (row.decision === "confirmed" && (!summary.trim() || ["Customer confirmed the final.", "客户已确认成片。"].includes(summary.trim())))
    return locale === "zh" ? "客户已确认成片。" : "Customer confirmed the final.";
  return summary;
}
export function accountDisplayName(name: unknown, role: unknown, locale: "zh" | "en") {
  const original = String(name ?? "");
  return locale === "en" && role === "system" && original === "系统管理员" ? "System administrator" : original;
}

/** Only localised explanations reach the PM, including for unknown worker results. */
export function hubspotCloseReason(locale:BusinessLocale,reason:string) {
  const messages:Record<string,[string,string]>={
    REMOTE_STAGE_CHANGED:["HubSpot 阶段已变更，请核对后重新读取。只有计划、执行或审查阶段可以结项。","The HubSpot stage changed. Check that it is Planning, Execution or Review and reload."],
    REMOTE_IDENTITY_CHANGED:["项目标识已变更，请核对 HubSpot 中的 AIGC 项目标识后重新读取。","The project identity changed. Verify the AIGC project ID in HubSpot and reload."],
    REMOTE_SCOPE_CHANGED:["请核对 HubSpot 的主公司、管道和归档状态，等待同步后重新读取。","Check the primary company, pipeline and archive status in HubSpot. Reload once synchronization is complete."],
    LOCAL_SCOPE_CHANGED:["项目尚未同步或待复核，请完成复核并等待同步后重试。","Check whether the project requires review. Complete any required review and wait for synchronization before retrying."],
    CLOSE_BUSY:["该项目有其他操作正在处理，请待处理完成后重新读取。","A project operation is in progress. Wait for it to finish and reload."],
    CLOSE_OPEN_WRITES:["系统正在核对该项目在 HubSpot 中的更新结果，请在核对完成后重新读取。","AIGC is verifying a HubSpot update for this project. Reload when verification is complete."],
    CLOSE_OWNER_CHANGED:["提交人已不再负责关联项目，请由当前项目负责人重新提交。","The requester no longer manages a linked project. The current project manager must resubmit the request."],
    CLOSE_PERMISSION_CHANGED:["提交人的权限已变更，请由具备权限的项目负责人重新提交。","The requester's permissions changed. An authorised project manager can retry."],
    CLOSE_WRITES_DISABLED:["系统尚未启用 HubSpot 项目更新功能，请在启用后重试。","Updates to HubSpot projects are disabled. Retry after an administrator enables updates."],
    WRITE_SCOPE_EXCLUDED:["系统未获准更新部分关联项目，请联系管理员核对 HubSpot 更新权限后重试。","AIGC cannot update all linked projects. Ask an administrator to check which projects AIGC may update before retrying."],
    HUBSPOT_CLOSE_DISABLED:["人工结项功能未开启，请刷新页面。","Manual close is disabled. Refresh the page."],
    HUBSPOT_CLOSE_NOT_ELIGIBLE:["项目不符合人工结项条件，请核对关联后重新读取。","Check the project links and reload. This project is ineligible for manual close."],
    PREFLIGHT_READ_FAILED:["未能读取 HubSpot，请检查连接后重试。","Could not read HubSpot. Check the connection and retry."],
    HTTP_403:["HubSpot 拒绝了结项请求，请核对集成权限后重试。","HubSpot denied the closure request. Check integration permissions and retry."],
    HTTP_400:["HubSpot 拒绝了提交内容，请核对阶段和日期后重试。","HubSpot rejected the submitted values. Check the stage and date and retry."],
  };
  const key=reason==="HTTP_401"?"HTTP_403":reason==="HTTP_422"?"HTTP_400":reason;
  return Object.hasOwn(messages,key)?messages[key][locale==="zh"?0:1]:
    locale==="zh"?"结项未完成，请重新读取项目后重试。":"The project was not closed. Reload the project and retry.";
}
