"use client";
// Many-to-one Spec §11.3–§11.5 (round 7A): choosing the HubSpot Project an AIGC project belongs to, in the project forms.
// The field is one control in two places: the "new project" form (the link is made after the project exists) and the
// "edit project" form of a project that has no link yet (the link is made at once, by its own button).
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { type HubSpotPlatformSummary, type HubSpotProjectCandidate, type HubSpotProjectLinkSummary } from "../lib/hubspot-contract";
import { tabHeaders, tabLineage } from "../lib/tab-session";
import { browserRandomUUID } from "../lib/browser-crypto";
import { hubspotProjectAutoTicket, hubspotProjectLinkFor } from "../lib/hubspot-project-links";
import { HubSpotProjectStageBadge, HubSpotSyncBadge, Notice, hubspotErrorText, hubspotLanguageLabel, hubspotRequest, hubspotSanitizeText, type ApiResult, type HubSpotLocale } from "./HubSpotPanels";

type Row = Record<string, unknown>;
const pick = (locale: HubSpotLocale, zh: string, en: string) => locale === "zh" ? zh : en;
const api = "/api/integrations/hubspot/project-links";
const s = (value: unknown) => value == null ? "" : String(value);
const projectLabel = (project: { name: string | null; externalProjectId: string | null }, locale: HubSpotLocale) =>
  project.name ? hubspotSanitizeText(project.name, locale) : pick(locale, `未命名项目 #${s(project.externalProjectId)}`, `Unnamed project #${s(project.externalProjectId)}`);

/** What the PM chose in the field. `candidate` is the Project as the PM saw it: the company and the Tickets that were
 * confirmed are its own, whatever a later read says. `companyConfirmed` is asked only when the Project's company is not
 * this customer's by the settings; `autoTicket` is what the PM wants, whatever the server would default to;
 * `firstConfirmed`: the first-link confirmation was given for the Tickets `candidate` lists. */
export type HubSpotLinkChoice = { candidate: HubSpotProjectCandidate; autoTicket: boolean; companyConfirmed: boolean; firstConfirmed?: boolean };
export const hubspotLinkChoiceReady = (choice: HubSpotLinkChoice | null) => !choice || !choice.candidate.needsCompanyConfirmation || choice.companyConfirmed;
/** A Project no AIGC project is linked to is linked only after its first-link confirmation (R11). */
const awaitsFirstLink = (choice: HubSpotLinkChoice) => choice.candidate.binding === "unlinked" && !choice.firstConfirmed;
/** The Tickets a first link leaves alone: all the Project has, less those of AIGC projects and requests. */
const baselineCount = (candidate: HubSpotProjectCandidate) => Math.max(0, candidate.ticketCount - (candidate.ticketsElsewhere ?? 0));

type CandidateList = { candidates: HubSpotProjectCandidate[]; truncated: boolean };

/** Why a link was refused, in the PM's words. The server's own sentence is never shown. */
export function hubspotLinkRefusalText(locale: HubSpotLocale, failure: { status: number; code?: string; details?: Row }): string {
  const rejected = Array.isArray(failure.details?.rejected) ? (failure.details!.rejected as Row[]) : [];
  const first = s(rejected[0]?.code), reasons = Array.isArray(failure.details?.reasons) ? (failure.details!.reasons as unknown[]).map(s) : [];
  // A read that failed. A link that was sent and not answered is never worded here: see recheckHubSpotLink.
  if (failure.status === 0) return pick(locale, "网络异常或超时，未能读取 HubSpot。请重试。", "The network failed or timed out and HubSpot could not be read. Try again.");
  switch (failure.code) {
    case "linked_one_to_one": return pick(locale, "此项目已按一对一方式关联，请在原 AIGC 项目中查看。", "This is a one-to-one link. See the original AIGC project.");
    case "request_intake": return pick(locale, "该项目已进入需求受理流程，无法在此处关联。", "This project is already in request intake and cannot be linked here.");
    case "set_aside": return pick(locale, "项目已忽略，请在已忽略列表中恢复。", "Restore this project from Ignored.");
    case "recycled": return pick(locale, "此项目的关联记录已回收，当前不能关联。", "This project's link record has been retired and cannot be linked.");
    case "HUBSPOT_NOT_FOUND": return pick(locale, "项目不可用，或不在您的业务范围内。", "The project is unavailable or outside your scope.");
    case "HUBSPOT_BINDING_DISABLED": return pick(locale, "关联 HubSpot 项目的功能尚未开启。", "Linking to HubSpot projects is not switched on.");
    case "HUBSPOT_UNAVAILABLE": return pick(locale, "暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。", "HubSpot data is unavailable. The project was not linked. Try linking again later.");
    case "HUBSPOT_BUSY": return pick(locale, "系统正忙，项目尚未关联。请稍后重新关联。", "The system is busy, so the project is not linked. Link it again shortly.");
    case "HUBSPOT_CONFLICT": return pick(locale, "该 HubSpot 项目已变更，请根据最新信息重新关联。", "The HubSpot project has changed. Link it again using the latest details.");
    case "HUBSPOT_PROJECT_ON_HOLD": return pick(locale, "该 HubSpot 项目正在等待复核，暂时不能关联新的项目。", "The HubSpot project is waiting for a review and cannot take another project for now.");
    case "HUBSPOT_BIND_TICKETS_UNSETTLED": return pick(locale, "该 HubSpot 项目下有工单正在创建，尚无法确定归属。请稍后重新关联。", "A ticket under this HubSpot project is still being created. Link it again shortly.");
    case "HUBSPOT_BIND_COMPANY_MISMATCH": return pick(locale, "该 HubSpot 项目的主公司属于另一位客户，不能关联到本项目。", "The HubSpot project's primary company belongs to another customer, so this project cannot be linked to it.");
    case "HUBSPOT_BIND_CONFIRM_COMPANY": return pick(locale, "该 HubSpot 项目的主公司已变化，请按下方显示的公司重新确认。", "The HubSpot project's primary company changed. Confirm the company shown below.");
    case "HUBSPOT_BIND_FIRST_LINK_CHANGED": return pick(locale, "该 HubSpot 项目的工单已变更，请重新确认。", "The tickets on this HubSpot project have changed. Confirm again.");
    case "HUBSPOT_TICKET_PREVIEW_CHANGED": {
      const now = Number(failure.details?.candidates);
      return Number.isFinite(now) ? pick(locale, `待创建的工单数已变为 ${now} 张。请核对后重新关联。`, `The number of tickets to create is now ${now}. Check it and link again.`)
        : pick(locale, "待创建的工单数量已变更。请核对后重新关联。", "The number of tickets to create changed. Check it and link again.");
    }
    case "HUBSPOT_BIND_PROJECT_INELIGIBLE":
      if (reasons.includes("missing")) return pick(locale, "在 HubSpot 中未找到该项目，无法关联。", "The project could not be found in HubSpot.");
      if (reasons.includes("company_changed")) return pick(locale, "该 HubSpot 项目的主公司已变化，暂时不能关联。", "The primary company changed. This project cannot be linked right now.");
      if (reasons.includes("aigc_created")) return pick(locale, "该项目由 AIGC 创建，不能另行关联。", "This project was created by AIGC and cannot take another link.");
      for (const code of ["linked_one_to_one", "request_intake", "set_aside", "recycled"]) {
        if (reasons.includes(code)) return hubspotLinkRefusalText(locale, { status: 409, code });
      }
      if (reasons.includes("stage")) return pick(locale, "该 HubSpot 项目不在规划中、执行中或审核中阶段，不能关联。", "The HubSpot project is not in Planning, Execution or Review, so it cannot be linked.");
      if (reasons.includes("archived")) return pick(locale, "该 HubSpot 项目已归档，不能关联。", "The HubSpot project is archived and cannot be linked.");
      if (reasons.includes("company")) return pick(locale, "该 HubSpot 项目没有唯一的主公司，不能关联。请先在 HubSpot 设置主公司。", "The HubSpot project has no single primary company. Set one in HubSpot first.");
      if (reasons.includes("business_line") || reasons.includes("pipeline")) return pick(locale, "该 HubSpot 项目不在 AIGC 的同步范围内，不能关联。", "The HubSpot project is outside the AIGC sync scope and cannot be linked.");
      return pick(locale, "该 HubSpot 项目当前不能关联 AIGC 项目。", "The HubSpot project cannot take AIGC projects right now.");
    case "HUBSPOT_BIND_REFUSED":
      if (first === "ALREADY_LINKED") return pick(locale, "本项目已关联到一个 HubSpot 项目。请刷新后查看。", "This project is already linked to a HubSpot project. Refresh to see it.");
      if (first === "PROJECT_PAUSED") return pick(locale, "本项目已暂停，恢复后才能关联。", "This project is paused. Resume it before linking.");
      if (first === "DESERET_PROJECT") return pick(locale, "本项目由 Deseret 系统推送，已有固定的 HubSpot 项目，不能另行关联。", "This project comes from Deseret and already has its own HubSpot project.");
      if (first === "CUSTOMER_MISMATCH") return pick(locale, "本项目的客户与该 HubSpot 项目的客户不同，不能关联。", "This project's customer differs from the HubSpot project's customer.");
      if (first === "FOREIGN_TICKETS") return pick(locale, "本项目的工单已属于其他 HubSpot 项目，无法关联至该项目。", "This project cannot be linked because its tickets belong to another HubSpot project.");
      if (first === "OPEN_WRITES") return pick(locale, "本项目有工单正在创建，请稍后重新关联。", "A ticket of this project is still being created. Link it again shortly.");
      if (first === "PROJECT_UNAVAILABLE") return pick(locale, "本项目不可用，或不在您的业务范围内。", "This project is unavailable or outside your scope.");
      return pick(locale, "本项目当前不能关联。", "This project cannot be linked right now.");
    default: return failure.status === 409 ? pick(locale, "该 HubSpot 项目当前不能关联 AIGC 项目。", "The HubSpot project cannot take AIGC projects right now.")
      : hubspotErrorText(locale, failure.status).replace(/工单/g, "项目").replace(/ticket/g, "project");
  }
}

/** A link that was sent for an attempt the server recorded first (design §6.5): the attempt, the HubSpot Project it is for,
 * and when it was opened, which is the project's version it made. How it ended is asked of the server by the attempt alone,
 * from any form: this page keeps nothing of it beyond the form that runs it. */
export type HubSpotLinkAttempt = { operationId: string; linkId: string; openedMs: number };
/** Which sign-in this page is in: the tab's proof, and this page's own sign-in, which a password sign-in or a sign-out
 * renews in memory only (design §6.5, Codex design review D06). Compared, never sent. */
export const hubspotSignInMark = () => JSON.stringify([tabHeaders(), tabLineage()]);
/** Another attempt of the project holds it (HUBSPOT_LINK_IN_PROGRESS): this account's own, told with its HubSpot Project
 * where it may see it; otherwise only until when it holds the project. */
export type HubSpotHeldAttempt = { operationId: string | null; linkId: string | null; externalProjectId: string | null; name: string | null; expiresMs: number | null };
/** How an attempt to link ended. Linked (`ok`), or one of three things that are not the same and are never said as one
 * another: `refused`: the project is not linked, for the reason in `text`; `unknown`: nobody knows whether the link was
 * made (`attempt`: the attempt that was sent and is not settled yet; `already`: the server said the project has a link,
 * and which HubSpot Project it is of could not be read); `elsewhere`: the project is linked, and not to the chosen
 * Project. `text` says what is known, never what to press. `version`: the project's version once this attempt was opened,
 * for the next one (design §6.5, D03). `superseded`: a newer attempt of the project was opened since, or the sign-in is
 * another: how this one ended is not for a form to tell. */
export type HubSpotLinkOutcome =
  | { ok: true; autoTicket: boolean; groupSettings?: Record<string,boolean>; /** Linked, and automatic Tickets are not as the PM chose: what they are. */ autoTicketNote?: string; superseded?: boolean; version?: number }
  | { ok: false; state: "refused" | "unknown" | "elsewhere"; text: string; already?: boolean; attempt?: HubSpotLinkAttempt; superseded?: boolean; version?: number;
      /** The choice as it should be asked again (a company or a first link to confirm); null: dropped, to be made again from
       * a list read afresh (what was sent back to confirm could not be read in full). */ choice?: HubSpotLinkChoice | null;
      /** The number of Tickets that would be created now, when it is not the number the PM was shown. */ dueCount?: number;
      /** Another attempt of the project holds it. */ held?: HubSpotHeldAttempt;
      rejected?: {projectId:string;code:string}[];
      /** An attempt was opened since the project was read: read it again before anything else. */ reread?: boolean };

/** Language versions of a project that would get a Ticket of their own: not closed, paused or delivered, and no Ticket yet
 * (the server counts the same way before it turns automatic Tickets on). */
export function hubspotTicketDueCount(summary: HubSpotPlatformSummary | null | undefined, projectId: string, languages: readonly Row[]): number {
  const links = (summary?.links ?? []).filter(link => link.projectId === projectId);
  if (links.some(link => link.languageProjectId == null)) return 0;
  return languages.filter(task => s(task.project_id) === projectId && !["已终止", "已暂停", "已交付", "已归档"].includes(s(task.status))
    && !links.some(link => link.languageProjectId === s(task.id))).length;
}

/** A read or a write whose answer is used here. An answer that says it succeeded and cannot be read (the connection broke
 * after the status line) is no answer: it is treated as a failed network, so the result of a write is unknown. */
async function ask<T>(valid: (data: Row) => boolean, path: string, body?: Record<string, unknown>): Promise<ApiResult<T>> {
  const result = await hubspotRequest<T>(path, body);
  return result.ok && !(result.data && typeof result.data === "object" && valid(result.data as Row)) ? { ok: false, status: 0, message: "" } : result;
}
const isRow = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** The name of a row of ours, as the server's own rule has it (localId). */
const localIdPattern = /^[a-zA-Z0-9_.:-]{1,160}$/, hubspotIdPattern = /^[1-9]\d{0,254}$/;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown) => value == null || typeof value === "string";
const blockedReasons: readonly unknown[] = [null, "on_hold", "stage", "tickets_unsettled"];
/** The most Tickets a candidate names; the others a first link leaves alone are counted (the server's limit). */
const namedTicketLimit = 50;
/** An answer is used only when all of it is there and each part is what it says it is (Codex reviews 3 and 4, N08): a
 * list with something else in it, a field of another kind than the page shows, a first link that does not name all the
 * Tickets it would leave alone (up to the limit) with what stands for them, are no answer, however successful the status. */
/** What a first link would leave alone, as the server gives it (with a candidate, or with a refusal that asks again):
 * every Ticket it names, without repeats and up to the limit, and what stands for all of them (Codex reviews 4–5). */
const validFirstLink = (ticketCount: unknown, ticketsElsewhere: unknown, ticketIds: unknown, digest: unknown) =>
  isCount(ticketCount) && (ticketsElsewhere === undefined || (isCount(ticketsElsewhere) && ticketsElsewhere <= ticketCount))
  && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) && Array.isArray(ticketIds) && ticketIds.every(id => typeof id === "string" && hubspotIdPattern.test(id))
  && new Set(ticketIds).size === ticketIds.length && ticketIds.length === Math.min(ticketCount - ((ticketsElsewhere as number | undefined) ?? 0), namedTicketLimit);
const validCandidate = (item: unknown) => isRow(item) && typeof item.id === "string" && localIdPattern.test(item.id)
  && typeof item.externalProjectId === "string" && hubspotIdPattern.test(item.externalProjectId)
  && Number.isSafeInteger(item.revision) && (item.revision as number) >= 1 && (item.binding === "shared" || item.binding === "unlinked" || item.binding === "exclusive")
  && isCount(item.ticketCount) && isCount(item.bindingCount) && (item.ownBindingCount === undefined || isCount(item.ownBindingCount))
  && typeof item.needsCompanyConfirmation === "boolean" && blockedReasons.includes(item.blocked)
  && [item.name, item.stage, item.serviceType, item.dueDate, item.ownerEmail, item.companyId, item.companyName, item.clientId, item.clientName].every(isText)
  && (item.ticketIds === undefined || (Array.isArray(item.ticketIds) && item.ticketIds.every(id => typeof id === "string" && hubspotIdPattern.test(id))))
  && (item.ticketsElsewhere === undefined || (isCount(item.ticketsElsewhere) && item.ticketsElsewhere <= (item.ticketCount as number)))
  && (item.baselineDigest === undefined || validFirstLink(item.ticketCount, item.ticketsElsewhere, item.ticketIds, item.baselineDigest))
  // One that can be chosen for a first link comes with what it would leave alone (Codex review 6).
  && !(item.binding === "unlinked" && item.blocked === null && item.baselineDigest === undefined);
const validCandidates = (data: Row) => Array.isArray(data.candidates) && data.candidates.every(validCandidate) && typeof data.truncated === "boolean";
/** `byId`: that Project and no other, whatever the length of its ID (the search box takes a short number for a word). */
export const readCandidates = (clientId: string, q: string, byId = false) =>
  ask<CandidateList>(validCandidates, `${api}/candidates?clientId=${encodeURIComponent(clientId)}${q ? `&${byId ? "id" : "q"}=${encodeURIComponent(q)}` : ""}`);
/** Why a Project that is listed cannot be chosen now. */
const blockedText = (locale: HubSpotLocale, blocked: HubSpotProjectCandidate["blocked"]) =>
  hubspotLinkRefusalText(locale, { status: 409, code: blocked === "tickets_unsettled" ? "HUBSPOT_BIND_TICKETS_UNSETTLED" : "HUBSPOT_PROJECT_ON_HOLD" });
/** The link was sent and no answer could be read, and what is there could not be read either. */
export const hubspotLinkUnknownText = (choice: HubSpotLinkChoice, locale: HubSpotLocale) => { const name = projectLabel(choice.candidate, locale);
  return pick(locale, `网络异常或超时，暂时无法确认是否已关联到 HubSpot 项目「${name}」。`, `The network failed or timed out, so it is not known whether the project is linked to the HubSpot project "${name}".`); };
/** The server would not settle it for this account (the project or the HubSpot Project cannot be reached now): that says
 * nothing of the request either, so it is still not known (Codex review 4). */
const unreachableText = (choice: HubSpotLinkChoice, locale: HubSpotLocale) => { const name = projectLabel(choice.candidate, locale);
  return pick(locale, `暂时无法核实是否已关联到 HubSpot 项目「${name}」：本项目或该 HubSpot 项目当前无法访问（可能已删除或权限已变更）。`,
    `It cannot be checked now whether the project is linked to the HubSpot project "${name}": this project or the HubSpot project cannot be reached now (it may have been deleted, or access changed).`); };
/** Refusals of a link that say nothing was written (Codex review 4, F04): HubSpot could not be read before anything was
 * written, or the server was too busy to start. Any other failure of the server, or of what stands before it, is settled. */
const unwritten: readonly string[] = ["HUBSPOT_UNAVAILABLE", "HUBSPOT_BUSY"];

type LinkState = { linkId: string; projectId: string; linked: boolean; autoTicket?: boolean; elsewhere?: boolean };
/** An answer for exactly this HubSpot Project and this project (Codex review 4), saying all of what it says, or none. */
const validLinkState = (linkId: string, projectId: string) => (data: Row) => data.linkId === linkId && data.projectId === projectId && typeof data.linked === "boolean"
  && (data.linked ? typeof data.autoTicket === "boolean" && data.elsewhere === undefined : data.autoTicket === undefined && (data.elsewhere === undefined || data.elsewhere === true));
const linkPath = (linkId: string, projectId: string) => `${api}/${encodeURIComponent(linkId)}/bindings/${encodeURIComponent(projectId)}`;

// --- Design §6.5 (round 7A, 2026-12-16): the server records each attempt before its link is sent ---------------------
// The page opens an attempt, reads the HubSpot Project again, and sends the link for that attempt. When the link is not
// answered, the attempt is settled: voided if it is still open, so no request of it can be written after that, and the
// answer says how it ended. Any form, after a reload or a sign-in of the same account, reads the project's latest attempt
// from the server: this page keeps no record of its own (no hold, no copy in the tab).
const operationsPath = `${api}/operations`;
const settlePath = (operationId: string) => `${operationsPath}/${encodeURIComponent(operationId)}/settle`;
const operationStates: readonly unknown[] = ["open", "linked", "refused", "voided"];
type Opened = { operationId: string; linkId: string; projectIds: string[]; state: string; openedMs: number; expiresMs: number };
/** An opening answered for exactly this attempt, this HubSpot Project and this project. */
const sameIds = (actual: unknown, expected: string[]) => Array.isArray(actual) && actual.length===expected.length
  && new Set(actual).size===expected.length && expected.every(id=>actual.includes(id));
const validOpened = (operationId: string, linkId: string, projectIds: string[]) => (data: Row) => data.operationId === operationId && data.linkId === linkId
  && sameIds(data.projectIds, projectIds) && operationStates.includes(data.state)
  && isCount(data.openedMs) && isCount(data.expiresMs);
type Target = { linkId: string; externalProjectId: string; name: string | null };
const validTarget = (target: unknown): target is Target => isRow(target) && typeof target.linkId === "string" && localIdPattern.test(target.linkId)
  && typeof target.externalProjectId === "string" && hubspotIdPattern.test(target.externalProjectId) && isText(target.name);
type Settled = { operationId: string; projectId: string; operationState: "linked" | "refused" | "voided"; version: number;
  current: { status: "linked" | "elsewhere" | "unlinked"; autoTicket?: boolean }; target?: Target };
/** A settling answered for exactly this attempt and project: how it ended (never still open), what the project has now in
 * respect of the attempt's HubSpot Project, and the project's version. */
const validSettled = (operationId: string, projectId: string) => (data: Row) => data.operationId === operationId && data.projectId === projectId
  && ["linked", "refused", "voided"].includes(data.operationState as string) && isCount(data.version) && isRow(data.current)
  && (data.current.status === "linked" ? typeof data.current.autoTicket === "boolean" : (data.current.status === "elsewhere" || data.current.status === "unlinked") && data.current.autoTicket === undefined)
  && (data.target === undefined || validTarget(data.target));
/** What the project's edit form goes by (design §6.5, D05). */
export type HubSpotLinkRead = { projectId: string; current: { status: "linked" | "unlinked"; autoTicket?: boolean; linkId?: string }; version: number;
  operation: null | { state: "open" | "linked" | "refused" | "voided"; mine: boolean; live: boolean; expiresMs: number; endedMs: number | null; operationId?: string; target?: Target } };
const validRead = (projectId: string) => (data: Row) => {
  const current = data.current, operation = data.operation;
  return data.projectId === projectId && isCount(data.version) && isRow(current)
    && (current.status === "linked" ? typeof current.autoTicket === "boolean" && (current.linkId === undefined || (typeof current.linkId === "string" && localIdPattern.test(current.linkId)))
      : current.status === "unlinked" && current.autoTicket === undefined && current.linkId === undefined)
    && (operation === null || (isRow(operation) && operationStates.includes(operation.state) && typeof operation.mine === "boolean" && typeof operation.live === "boolean"
      && isCount(operation.expiresMs) && (operation.endedMs === null || isCount(operation.endedMs)) && !(operation.live && operation.state !== "open")
      && (operation.mine ? typeof operation.operationId === "string" && operationIdText.test(operation.operationId) : operation.operationId === undefined && operation.target === undefined)
      && (operation.target === undefined || validTarget(operation.target))));
};
const operationIdText = /^[A-Za-z0-9-]{8,64}$/;
/** Reads what the server says of the project: what it is linked to now, its version, its latest attempt. */
export const readHubSpotLinkOperation = (projectId: string) => ask<HubSpotLinkRead>(validRead(projectId), `${operationsPath}?projectId=${encodeURIComponent(projectId)}`);
/** A closed form can outlive another link, an unlink or a settings change, even after its own
 * success was committed. Recheck at notification time, including after a document upload. */
export async function linkNoticeCurrent(projectId: string, version: number | undefined, state: "linked" | "elsewhere" | "refused", linkId: string, autoTicket?: boolean) {
  if (!version) return false;
  const read = await readHubSpotLinkOperation(projectId);
  if (!read.ok || read.data.version !== version || !read.data.operation?.mine || read.data.operation.live) return false;
  const { current, operation } = read.data;
  if (state === "refused") return current.status === "unlinked";
  if (current.status !== "linked" || !operation.target || operation.target.linkId !== linkId) return false;
  return state === "elsewhere" ? current.linkId !== undefined && current.linkId !== linkId
    : current.linkId === linkId && current.autoTicket === autoTicket;
}
/** Ends an attempt that will not be sent (the Project could not be read again, or changed): nothing of it can arrive later. */
const abandonAttempt = (attempt: HubSpotLinkAttempt, projectId: string) => ask<Settled>(validSettled(attempt.operationId, projectId), settlePath(attempt.operationId), { projectId }).catch(() => null);

/** Whether the project is linked to the chosen HubSpot Project, as the server says. With `attempt` (a link that was sent
 * and not answered) the question settles that attempt: the link is there, or the attempt is voided, so that no request of
 * it can be written any more. "Not linked" is then final and not a guess (Codex review 3, N07; design §6.5). Without
 * `attempt` nothing was sent that could still arrive, and the server is only read (`already`: it had said that the project
 * has a link). A link that is found with another setting for automatic Tickets than the PM chose is reported with the
 * setting it has: it may be the choice of another action, and is never overwritten from here. An answer that says a newer
 * attempt of the project was opened since is `superseded` (D05). */
export async function recheckHubSpotLink(choice: HubSpotLinkChoice, projectId: string, locale: HubSpotLocale, attempt: HubSpotLinkAttempt | null, already = false, settled?: Settled): Promise<HubSpotLinkOutcome> {
  const name = projectLabel(choice.candidate, locale);
  const linked = (autoTicket: boolean): HubSpotLinkOutcome => autoTicket === choice.autoTicket ? { ok: true, autoTicket } : { ok: true, autoTicket, autoTicketNote: autoTicket
    ? pick(locale, `已关联到 HubSpot 项目「${name}」，但自动创建工单目前是开启的，与所选不同。`, `Linked to the HubSpot project "${name}", but automatic tickets are on, which is not what was chosen.`)
    : pick(locale, `已关联到 HubSpot 项目「${name}」，但自动创建工单目前是关闭的，与所选不同。`, `Linked to the HubSpot project "${name}", but automatic tickets are off, which is not what was chosen.`) };
  const elsewhere: HubSpotLinkOutcome = { ok: false, state: "elsewhere", text: pick(locale, `本项目已关联到另一个 HubSpot 项目，没有关联到「${name}」。`, `This project is already linked to another HubSpot project, not to "${name}".`) };
  if (!attempt) {
    const answer = await ask<LinkState>(validLinkState(choice.candidate.id, projectId), linkPath(choice.candidate.id, projectId));
    if (!answer.ok) return { ok: false, state: "unknown", already, text: already
      ? pick(locale, `本项目已有 HubSpot 项目关联，但暂时无法核实是否为「${name}」。`, `This project has a HubSpot project link, and it could not be verified whether that is "${name}".`)
      : [403, 404, 422].includes(answer.status) ? unreachableText(choice, locale) : hubspotLinkUnknownText(choice, locale) };
    if (answer.data.linked) return linked(Boolean(answer.data.autoTicket));
    if (answer.data.elsewhere) return elsewhere;
    return { ok: false, state: "refused", text: pick(locale, `已核对：尚未关联到 HubSpot 项目「${name}」。`, `Checked: it is not linked to the HubSpot project "${name}".`) };
  }
  const answer = settled ? { ok: true as const, data: settled } : await ask<Settled>(validSettled(attempt.operationId, projectId), settlePath(attempt.operationId), { projectId });
  if (!answer.ok) return { ok: false, state: "unknown", text: [403, 404, 422].includes(answer.status) ? unreachableText(choice, locale) : hubspotLinkUnknownText(choice, locale), attempt };
  const target = answer.data.target;
  if (target && ((attempt.linkId && target.linkId !== attempt.linkId)
    || (choice.candidate.externalProjectId && target.externalProjectId !== choice.candidate.externalProjectId)))
    return { ok: false, state: "unknown", text: hubspotLinkUnknownText(choice, locale), attempt };
  const { operationState, current, version } = answer.data, told = (outcome: HubSpotLinkOutcome): HubSpotLinkOutcome =>
    ({ ...outcome, version, ...(version !== attempt.openedMs ? { superseded: true } : {}) });
  if (current.status === "linked") return told(linked(Boolean(current.autoTicket)));
  if (current.status === "elsewhere") return told(elsewhere);
  return told({ ok: false, state: "refused", text: operationState === "linked"
    ? pick(locale, `已核对：本次关联曾生效，但本项目当前未关联至 HubSpot 项目「${name}」。`, `Checked: this link was made, but the project is not linked to the HubSpot project "${name}" now.`)
    : pick(locale, `已核对：尚未关联到 HubSpot 项目「${name}」，此前未收到响应的关联请求已作废。`, `Verification complete. The project is not linked to the HubSpot project "${name}". The unanswered link request has been invalidated.`) });
}

type Bound = { linkId: string; revision: number; first: boolean; bound: { projectId: string; autoTicket: boolean }[]; baselineTicketIds: string[] };
/** Link one existing AIGC project to the chosen HubSpot Project (design §6.1, §6.5). The attempt is opened first, so the
 * server knows of it before anything can be sent; then the Project is read again, so a retry never sends a stale revision;
 * then the link is sent for that attempt, with what the PM confirmed (the company, the Tickets of a first link) and the
 * choice for automatic Tickets, written together or not at all. `dueCount`: the language versions the PM was told a Ticket
 * would be created for. `version`: the project's version as this page read it (its latest attempt; 0 for a new project),
 * so that an attempt opened since is the latest choice and this one is not opened (D03). Nothing here creates or changes
 * the AIGC project. When the link is not answered (no answer, an answer that is not one, a failure that says nothing of
 * the request, or the attempt has ended) the attempt is settled at once (recheckHubSpotLink): made, or ended.
 * `still`: whether to go on sending (asked before the attempt is opened and before the link is sent; once it says no,
 * an attempt opened is voided and nothing more is sent). `signedIn`: whether it is still the sign-in that asked (asked
 * before the attempt is settled; once it says no, nothing more is sent and what is returned is not for anybody to read).
 * `own` is told the attempt once it is opened. */
export async function linkProjectToHubSpot(choice: HubSpotLinkChoice, clientId: string, projectId: string, dueCount: number, locale: HubSpotLocale, still: () => boolean = () => true,
  version = 0, signedIn: () => boolean = still, own?: (attempt: HubSpotLinkAttempt) => void,
  groupVersions?: Record<string, number>, previousSnapshot = choice.candidate): Promise<HubSpotLinkOutcome> {
  const seen = choice.candidate, refused = (text: string, more: Partial<Extract<HubSpotLinkOutcome, { ok: false }>> = {}): HubSpotLinkOutcome => ({ ok: false, state: "refused", text, ...more });
  const quiet = (outcome: HubSpotLinkOutcome): HubSpotLinkOutcome => ({ ...outcome, superseded: true });
  if (!still()) return quiet(refused(""));
  // 1. The attempt, recorded by the server before anything is sent. An answer that was lost is asked for again with the same
  // attempt: it is never opened twice (D01).
  // The first member is the settlement key. Opening, linking and voiding are atomic for all members.
  const versions = groupVersions ?? { [projectId]: version }, projectIds = Object.keys(versions);
  if (!projectIds.includes(projectId) || projectIds.length>20) return quiet(refused(""));
  const operationId = browserRandomUUID(), opening = { operationId, linkId: seen.id, projectIds, versions };
  const uncertainOpen = (failure: {status:number;code?:string}) => failure.status === 0 || failure.status === 408 || !failure.code
    || (failure.status >= 500 && !unwritten.includes(s(failure.code)));
  const open = () => ask<Opened>(validOpened(operationId, seen.id, projectIds), operationsPath, opening);
  let opened = await open();
  if (!opened.ok && uncertainOpen(opened) && still()) opened = await open();
  if (!opened.ok) {
    if (opened.code === "HUBSPOT_LINK_IN_PROGRESS") {
      const held = isRow(opened.details?.operation) ? opened.details!.operation as Row : null, until = opened.details?.expiresMs;
      return refused(pick(locale, "本项目另有一次关联尚未返回结果，请稍后在项目列表中选择「更多 → 编辑项目」查看。", 'Another link request for this project is pending. In the project list, select “More → Edit project” to check its status later.'), { held: {
        operationId: held && typeof held.operationId === "string" ? held.operationId : null, linkId: held && typeof held.linkId === "string" ? held.linkId : null,
        externalProjectId: held && typeof held.externalProjectId === "string" ? held.externalProjectId : null, name: held && typeof held.name === "string" ? held.name : null,
        expiresMs: isCount(until) ? until : null } });
    }
    // An attempt of the project was opened since this form read it: this one is not the latest choice (D03). The form that
    // is still there reads the project again; one that is gone says nothing.
    if (opened.code === "HUBSPOT_LINK_SUPERSEDED") return quiet(refused(pick(locale, "本项目的关联状态已变更，列表已刷新。请重新选择。", "The project link has changed. The list has been refreshed. Select again."), { reread: true }));
    if (uncertainOpen(opened)) {
      // The attempt may have been recorded all the same: it is voided, so that it holds nothing, and the version it made is
      // the one to go on from. Nothing of a link was sent.
      const voided = signedIn() ? await abandonAttempt({ operationId, linkId: seen.id, openedMs: 0 }, projectId) : null;
      // We never received our opening time. The version in a settlement is the latest
      // project's version, which can already be another form's. Verify the ID before adopting it.
      if (groupVersions) {
        if (!voided?.ok || !signedIn() || (voided.data.target && (voided.data.target.linkId!==seen.id || voided.data.target.externalProjectId!==seen.externalProjectId))) return quiet(refused("",{reread:true}));
        const checks=await Promise.all(projectIds.map(readHubSpotLinkOperation));
        if (!signedIn() || !checks.every(read=>read.ok && read.data.operation?.operationId===operationId && !read.data.operation.live
          && read.data.current.status==="unlinked" && read.data.version===voided.data.version)) return quiet(refused("",{reread:true}));
      } else if (voided?.ok && signedIn()) {
        const read = await readHubSpotLinkOperation(projectId);
        if (!read.ok || read.data.operation?.operationId !== operationId || read.data.version !== voided.data.version || read.data.current.status !== "unlinked")
          return quiet(refused("", { reread: true }));
      }
      return refused(pick(locale, "网络异常或超时，未能开始关联，没有发出关联请求。请稍后重试。", "The network failed or timed out: the link was not started and nothing was sent. Try again shortly."),
        { reread: true, ...(voided?.ok ? { version: voided.data.version } : {}) });
    }
    return refused(hubspotLinkRefusalText(locale, opened));
  }
  // The same attempt ended already (it cannot be, for a new one): nothing is sent for it.
  if (opened.data.state !== "open") return refused(pick(locale, "本次关联已结束，未发出关联请求。", "This link has ended; nothing was sent."), { reread: true });
  const attempt: HubSpotLinkAttempt = { operationId, linkId: seen.id, openedMs: opened.data.openedMs }, mark = { version: attempt.openedMs };
  own?.(attempt);
  /** What ends before the link is sent voids the attempt, so that nothing of it can arrive later: for the sign-in that
   * opened it only. Another sign-in sends nothing more, and is told nothing. */
  const before = async (outcome: HubSpotLinkOutcome): Promise<HubSpotLinkOutcome> => {
    if (!signedIn()) return quiet({ ...outcome, ...mark });
    const result = await abandonAttempt(attempt, projectId);
    if (!signedIn() || (result?.ok && result.data.version !== attempt.openedMs)) return quiet({ ...outcome, ...mark });
    if (result?.ok && result.data.current.status !== "unlinked") return recheckHubSpotLink(choice, projectId, locale, attempt, false, result.data);
    return { ...outcome, ...mark };
  };
  let sent = false;
  try {
    // 2. The Project, read again: what is sent is what it is now. A read that fails leaves the project not linked.
    if (!still()) return quiet(await before(refused("")));
    const fresh = await readCandidates(clientId, seen.externalProjectId, true);
    if (!still()) return quiet(await before(refused("")));
    if (!fresh.ok) return await before(refused(fresh.status === 0 ? pick(locale, "网络异常或超时，未能读取该 HubSpot 项目。", "The network failed or timed out and the HubSpot project could not be read.") : hubspotLinkRefusalText(locale, fresh)));
    const candidate = fresh.data.candidates.find(item => item.id === seen.id && item.externalProjectId === seen.externalProjectId);
    if (!candidate) return await before(refused(pick(locale, "该 HubSpot 项目已不能关联到此客户的项目。请重新选择。", "The HubSpot project can no longer take this customer's projects. Choose again.")));
    if (candidate.blocked) return await before(refused(blockedText(locale, candidate.blocked)));
    // A live refusal can be newer than the stored snapshot. The user can confirm that newer company / baseline
    // while the snapshot is unchanged. A third version requires a fresh choice.
    if (groupVersions && ![seen,previousSnapshot].some(snapshot=>candidate.binding===snapshot.binding && candidate.companyId===snapshot.companyId &&
        candidate.needsCompanyConfirmation===snapshot.needsCompanyConfirmation && candidate.baselineDigest===snapshot.baselineDigest))
      return await before(refused(pick(locale,"公司、关联或已有工单已变化，请重新读取并确认。","The company, link or tickets changed. Reload and confirm again."),{reread:true}));
    if (seen.needsCompanyConfirmation && !choice.companyConfirmed) return await before(refused(hubspotLinkRefusalText(locale, { status: 409, code: "HUBSPOT_BIND_CONFIRM_COMPANY" }), { choice }));
    // What was confirmed for a first link: the number of Tickets it leaves alone, and what the server gave for all of them.
    const first = seen.binding === "unlinked" && choice.firstConfirmed && seen.baselineDigest ? { baselineCount: baselineCount(seen), digest: seen.baselineDigest } : null;
    // 3. The link, for that attempt. The answer is for this HubSpot Project and names this project, once, with its setting;
    // or it is no answer (review 4).
    sent = true;
    const bound = await ask<Bound>(data => data.linkId === candidate.id && Array.isArray(data.bound)
      && data.bound.every(item=>isRow(item) && typeof item.autoTicket==="boolean") && sameIds(data.bound.map(item=>item.projectId),projectIds),
      `${api}/${encodeURIComponent(candidate.id)}/bindings`, { operationId, revision: candidate.revision, projectIds,
        ...(seen.needsCompanyConfirmation && seen.companyId ? { confirmCompanyId: seen.companyId } : {}), ...(groupVersions ? {} : {autoTicket: choice.autoTicket, ...(choice.autoTicket ? { confirmedCandidates: dueCount } : {})}), firstLink: first });
    if (bound.ok) return { ok: true, autoTicket: bound.data.bound.find(item=>item.projectId===projectId)!.autoTicket, ...mark,
      ...(groupVersions ? {groupSettings:Object.fromEntries(bound.data.bound.map(item=>[item.projectId,item.autoTicket]))} : {}),
      ...(signedIn() ? {} : { superseded: true }) };
    // Not answered (no answer at all, or a failure of the server or of what stands before it that is not one of the
    // refusals that say nothing was written: F04), or the attempt has ended (settled from another form, or another request
    // of it): the attempt is settled, never guessed.
    if (bound.status === 0 || !bound.code || bound.status === 408 || (bound.status >= 500 && !unwritten.includes(s(bound.code))) || bound.code === "HUBSPOT_LINK_OPERATION_ENDED")
      return signedIn() ? await recheckHubSpotLink(choice, projectId, locale, attempt) : quiet({ ok: false, state: "unknown", text: hubspotLinkUnknownText(choice, locale), attempt, ...mark });
    if (!signedIn()) return quiet(refused(""));
    // Refused, with its reason: nothing of this attempt was written, and it ends here. The server ends it with a refusal of
    // its own; one it left open (refused before the attempt was looked at) is voided, so that it holds nothing.
    const result = await abandonAttempt(attempt, projectId);
    if (!signedIn() || (result?.ok && result.data.version !== attempt.openedMs)) return quiet(refused(""));
    if (result?.ok && result.data.current.status !== "unlinked") return recheckHubSpotLink(choice, projectId, locale, attempt, false, result.data);
    if (groupVersions) {
      if (!result?.ok || (result.data.target && (result.data.target.linkId!==seen.id || result.data.target.externalProjectId!==seen.externalProjectId)))
        return {ok:false,state:"unknown",text:hubspotLinkUnknownText(choice,locale),attempt,...mark};
      const rejected=Array.isArray(bound.details?.rejected) ? bound.details.rejected.filter(isRow)
        .filter(row=>projectIds.includes(s(row.projectId))).map(row=>({projectId:s(row.projectId),code:s(row.code)})) : [];
      const refusal=answered(bound);
      return refusal.ok ? refusal : {...refusal,rejected,...mark};
    }
    // The project is said to have a link already (one whose answer was lost before, or one made elsewhere): nothing was
    // written by this request, so which Project the link is of is read.
    if (bound.code === "HUBSPOT_BIND_REFUSED" && Array.isArray(bound.details?.rejected) && s((bound.details!.rejected as Row[])[0]?.code) === "ALREADY_LINKED")
      return { ...(await recheckHubSpotLink(choice, projectId, locale, null, true)), ...mark };
    return { ...answered(bound), ...mark };
  } catch {
    if (!sent) return await before(refused(pick(locale, "未能读取该 HubSpot 项目，没有发出关联请求。", "The HubSpot project could not be read; nothing was sent.")));
    return { ok: false, state: "unknown", text: hubspotLinkUnknownText(choice, locale), attempt, ...mark, ...(signedIn() ? {} : { superseded: true }) };
  }
  /** A refusal that was answered, with what it asks the PM to confirm again. */
  function answered(bound: Extract<ApiResult<Bound>, { ok: false }>): HubSpotLinkOutcome {
  const text = hubspotLinkRefusalText(locale, bound);
  if (bound.code === "HUBSPOT_BIND_CONFIRM_COMPANY") {
    const company = bound.details?.company as { id?: unknown; name?: unknown } | undefined;
    // The company HubSpot has now is the one to confirm, and the one sent next time, whatever the stored list still says.
    return refused(text, company ? { choice: { ...choice, companyConfirmed: false, candidate: { ...seen, companyId: s(company.id) || null, companyName: s(company.name) || null, needsCompanyConfirmation: true } } } : {});
  }
  if (bound.code === "HUBSPOT_BIND_FIRST_LINK_CHANGED") {
    const facts = bound.details?.firstLink as Row | undefined;
    // Only a complete list is put before the PM again, held to the rule of the candidates (Codex review 5): one that is
    // not complete is read afresh, by choosing the Project again.
    if (!facts || !validFirstLink(facts.ticketCount, facts.ticketsElsewhere, facts.ticketIds, facts.digest))
      return refused(pick(locale, "该 HubSpot 项目的工单已变更，未能读取完整清单。请重新选择该 HubSpot 项目。",
        "The ticket list has changed and could not be retrieved in full. Select the HubSpot project again."), { choice: null });
    return refused(text, { choice: { ...choice, firstConfirmed: false, candidate: { ...seen, binding: "unlinked", bindingCount: 0, ownBindingCount: 0, ticketCount: facts.ticketCount as number,
      ticketIds: facts.ticketIds as string[], ticketsElsewhere: (facts.ticketsElsewhere as number | undefined) ?? 0, baselineDigest: facts.digest as string } } });
  }
  if (bound.code === "HUBSPOT_TICKET_PREVIEW_CHANGED") {
    const now = Number(bound.details?.candidates);
    return refused(text, Number.isFinite(now) ? { dueCount: now } : {});
  }
  return refused(text);
  }
}

function CandidateFacts({ candidate, locale }: { candidate: HubSpotProjectCandidate; locale: HubSpotLocale }) {
  return <span className="hs-pl-facts">
    <span>{pick(locale, "所有者：", "Owner: ")}{candidate.ownerEmail || pick(locale, "未指定", "Unassigned")}</span>
    <span>{pick(locale, `已有工单 ${candidate.ticketCount} 张`, `${candidate.ticketCount} existing ${candidate.ticketCount === 1 ? "ticket" : "tickets"}`)}</span>
    <span>{pick(locale, `已关联 ${candidate.bindingCount} 个 AIGC 项目`, `${candidate.bindingCount} linked AIGC ${candidate.bindingCount === 1 ? "project" : "projects"}`)}</span>
  </span>;
}
function CandidateTitle({ candidate, locale }: { candidate: HubSpotProjectCandidate; locale: HubSpotLocale }) {
  return <span className="hs-pl-title"><strong>{projectLabel(candidate, locale)}</strong>
    <HubSpotProjectStageBadge stage={candidate.stage} locale={locale} />
    {candidate.serviceType ? <span className="hs-pill muted">{hubspotSanitizeText(candidate.serviceType, locale)}</span> : null}
    {candidate.blocked ? <span className="hs-pill warn">{candidate.blocked === "tickets_unsettled" ? pick(locale, "有工单正在创建，稍后可关联", "A ticket is being created, link shortly")
      : pick(locale, "待复核，暂不能关联", "Under review, cannot be linked")}</span> : null}</span>;
}

/** The search-and-choose control (design §11.3): a combobox over the customer's HubSpot Projects, or one read by its ID. */
export const validProjectId = (value:string) => /^[1-9]\d{0,37}$/.test(value);
export const ingestProject = (asked:string) => ask<{linkId:string}>(data=>typeof data.linkId==="string" && localIdPattern.test(data.linkId)
  && (data.project===undefined || (isRow(data.project) && data.project.id===data.linkId && data.project.externalProjectId===asked)),`${api}/ingest`,{externalProjectId:asked});
export const ingestError = (locale:HubSpotLocale,asked:string,taken:Extract<ApiResult<unknown>,{ok:false}>) =>
  taken.status === 404 || taken.code === "HUBSPOT_BIND_PROJECT_INELIGIBLE" || taken.code === "HUBSPOT_OUT_OF_SCOPE"
        ? pick(locale, `读取不到可关联的 HubSpot Project #${asked}。请核对 ID，并确认它处于规划中、执行中或审核中。`, `HubSpot project #${asked} cannot be read or linked. Check the ID and that it is in Planning, Execution or Review.`)
        : hubspotLinkRefusalText(locale, taken);
function CandidateCombobox({ locale, clientId, disabled, labelId, describedBy, onChoose }: {
  locale: HubSpotLocale; clientId: string; disabled: boolean; labelId: string; describedBy: string; onChoose: (candidate: HubSpotProjectCandidate) => void;
}) {
  const listId = useId(), errorId = useId();
  const [signIn] = useState(hubspotSignInMark);
  const same = () => hubspotSignInMark() === signIn;
  const [query, setQuery] = useState(""), [open, setOpen] = useState(false), [active, setActive] = useState(0);
  /** `term`: the words the list was read for. */
  const [load, setLoad] = useState<{ state: "idle" | "loading" | "ready" | "error"; term: string; list: HubSpotProjectCandidate[]; truncated: boolean; error: string }>({ state: "idle", term: "", list: [], truncated: false, error: "" });
  const [reading, setReading] = useState(false), [idError, setIdError] = useState("");
  const sequence = useRef(0), alive = useRef(true), box = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), popup = useRef<HTMLDivElement>(null);
  // This control is replaced when the customer changes: a read it started for the previous customer ends here.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const term = query.trim();
  /** A number HubSpot could have given as an ID, of any length. A short one is searched as a word of a name (so is every
   * number while linking is off), and is read from HubSpot as an ID only when the PM asks for exactly that (N10). */
  const numeric = validProjectId(term);
  // The list answers the words that are in the box now. While other words are being typed or read, nothing of the old
  // list is shown or can be chosen.
  const answered = load.term === term && (load.state === "ready" || load.state === "error");
  const ready = answered && load.state === "ready", list = ready ? load.list : [];
  // The list opens inside a scrolling form: bring all of it into view once its rows are there.
  const rows = list.length;
  useEffect(() => { if (open && answered) popup.current?.scrollIntoView?.({ block: "nearest" }); }, [open, answered, rows]);
  const fetchList = (q: string) => {
    if (!same()) return;
    const turn = ++sequence.current;
    setLoad(current => ({ ...current, state: "loading", error: "" }));
    void readCandidates(clientId, q).then(result => {
      if (!same() || !alive.current || turn !== sequence.current) return;
      setLoad(result.ok ? { state: "ready", term: q, list: result.data.candidates, truncated: result.data.truncated, error: "" }
        : { state: "error", term: q, list: [], truncated: false, error: hubspotLinkRefusalText(locale, result) });
      setActive(0);
    });
  };
  // Opening reads the candidates; typing reads again after a short pause. A later answer never replaces a newer one.
  useEffect(() => {
    if (!open || !clientId) return;
    const timer = window.setTimeout(() => fetchList(term), term ? 250 : 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetchList reads the current customer and query
  }, [open, clientId, term]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (box.current && !box.current.contains(event.target as Node)) { sequence.current += 1; setReading(false); setOpen(false); } };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  const selectable = list.filter(item => !item.blocked);
  /** The Project of the typed ID is not in the list: it can be read from HubSpot. */
  const readable = ready && numeric && !list.some(item => item.externalProjectId === term);
  /** Closing the list (Escape, Tab, a press elsewhere, the next step of the form) ends what was being read for it: a
   * Project that is still being read by its ID is not chosen after the PM has left the list. */
  function close() { sequence.current += 1; setReading(false); setOpen(false); }
  const choose = (candidate: HubSpotProjectCandidate) => { if (candidate.blocked) return; setOpen(false); setQuery(""); setIdError(""); onChoose(candidate); };
  /** Design §11.3: a typed Project ID is read from HubSpot, recorded, and offered as the only candidate. */
  const readById = async () => {
    if (reading || !same()) return;
    // Its answer is for these words and this customer: other words typed meanwhile, or another customer, end it.
    const asked = term, turn = ++sequence.current, stale = () => !same() || !alive.current || turn !== sequence.current;
    const fail = (message: string) => { setReading(false); setIdError(message); };
    setReading(true); setIdError("");
    const taken = await ingestProject(asked);
    if (stale()) { if (alive.current) setReading(false); return; }
    if (!taken.ok) {
      fail(ingestError(locale,asked,taken));
      return;
    }
    const found = await readCandidates(clientId, asked, true);
    if (stale()) { if (alive.current) setReading(false); return; }
    // Not read is not the same as not this customer's.
    if (!found.ok) { fail(hubspotLinkRefusalText(locale, found)); return; }
    const match = found.data.candidates.find(item => item.externalProjectId === asked);
    if (!match) { fail(pick(locale, `HubSpot Project #${asked} 不属于所选客户，不能关联到此客户的项目。`, `HubSpot project #${asked} does not belong to the selected customer.`)); return; }
    if (match.blocked) { fail(blockedText(locale, match.blocked)); return; }
    setReading(false);
    choose(match);
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    // A key that only confirms a word of an input method is not a choice.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      if (selectable.length) setActive(current => (current + (event.key === "ArrowDown" ? 1 : selectable.length - 1)) % selectable.length);
      return;
    }
    if (event.key === "Enter") {
      // Never let Enter in this field move the surrounding form on.
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      if (selectable[active]) choose(selectable[active]);
      else if (readable) void readById();
    }
  };
  /** Escape anywhere in the control, its buttons included, closes the list and nothing else: the form behind stays. */
  const onEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault(); event.stopPropagation();
    close(); input.current?.focus();
  };
  const activeId = open && selectable[active] ? `${listId}-${selectable[active].id}` : undefined;
  // The arrow keys move through a list longer than its box: the option they are on stays in view.
  useEffect(() => { if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" }); }, [activeId]);
  // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the keyboard and focus of the combobox and its list, handled where they meet
  return <div className="hs-pl-combo" ref={box} onKeyDown={onEscape}
    // The keyboard left the control (Tab): its list does not stay open over the next field.
    onBlur={event => { if (!box.current?.contains(event.relatedTarget as Node | null)) close(); }}>
    <input ref={input} type="text" role="combobox" autoComplete="off" spellCheck={false} disabled={disabled || !clientId} value={query}
      aria-labelledby={labelId} aria-describedby={idError ? `${describedBy} ${errorId}` : describedBy} aria-invalid={idError ? true : undefined}
      aria-expanded={open} aria-controls={open ? listId : undefined} aria-autocomplete="list" aria-activedescendant={activeId}
      placeholder={clientId ? pick(locale, "搜索名称，或输入 Project ID…", "Search by name, or enter a project ID…") : pick(locale, "请先选择客户", "Choose a customer first")}
      // Focus alone does not open the list (it also returns here by script, after the confirmation is closed): a click,
      // typing or the arrow keys do.
      onClick={() => { if (clientId) setOpen(true); }}
      onChange={event => {
        // Other words: whatever is being read for the old ones is no longer wanted.
        if (event.target.value.trim() !== term) sequence.current += 1;
        setQuery(event.target.value); setIdError(""); setReading(false); setOpen(true);
      }} onKeyDown={onKey} />
    {/* A press inside the list never takes the focus from the box (the list would close under the pointer). */}
    {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- keeps the focus in the combobox; the rows and buttons handle the press */}
    {open && <div className="hs-pl-popup" ref={popup} onMouseDown={event => event.preventDefault()}>
      {!answered && <ul className="hs-pl-skeleton" aria-hidden="true">{[0, 1, 2].map(i => <li key={i}><span /><span /></li>)}</ul>}
      {!answered && <p className="hs-sr" role="status">{pick(locale, "正在读取 HubSpot 项目…", "Loading HubSpot projects…")}</p>}
      {answered && load.state === "error" && <div className="hs-pl-message" role="alert"><span>{load.error}</span>
        <button type="button" className="secondary-button hs-compact-button" onClick={() => fetchList(term)}>{pick(locale, "重新读取", "Read again")}</button></div>}
      <ul role="listbox" id={listId} aria-labelledby={labelId} hidden={!list.length}>
        {list.map(candidate => {
          const index = selectable.indexOf(candidate);
          return <li key={candidate.id} id={`${listId}-${candidate.id}`} role="option" aria-selected={index === active && !candidate.blocked} aria-disabled={candidate.blocked ? true : undefined}
            className={index === active && !candidate.blocked ? "is-active" : undefined} onMouseEnter={() => { if (index >= 0) setActive(index); }}
            // mousedown, not click: the input must not lose focus before the choice is taken.
            onMouseDown={event => { event.preventDefault(); choose(candidate); }}>
            <CandidateTitle candidate={candidate} locale={locale} /><CandidateFacts candidate={candidate} locale={locale} /></li>;
        })}
      </ul>
      {ready && !list.length && !numeric && <p className="hs-pl-message">{term
        ? pick(locale, "没有名称匹配的 HubSpot 项目。可输入 Project ID 直接读取。", "No HubSpot project matches. Enter a project ID to read it directly.")
        : pick(locale, "未找到该客户进行中的 HubSpot 项目。可输入 Project ID。", "No active HubSpot project was found for this customer. You can enter a project ID.")}</p>}
      {readable && <div className="hs-pl-message"><span>{list.length ? pick(locale, `以上是名称含「${term}」的项目。`, `These projects have "${term}" in their name.`)
        : pick(locale, `台账里没有 Project #${term}。`, `Project #${term} is not recorded yet.`)}</span>
        <button type="button" className="secondary-button hs-compact-button" aria-busy={reading || undefined} disabled={reading} onClick={() => void readById()}>
          {reading ? <><span className="hs-spin" aria-hidden="true" />{pick(locale, "正在读取…", "Reading…")}</> : pick(locale, `从 HubSpot 读取 #${term}`, `Read #${term} from HubSpot`)}</button></div>}
      {ready && load.truncated && <p className="hs-pl-message hs-pl-more">{pick(locale, "项目较多，未全部列出。请输入名称关键字缩小范围，或输入 Project ID。", "There are more projects than listed. Type part of the name, or enter a project ID.")}</p>}
    </div>}
    {idError && <p id={errorId} className="field-error hs-pl-error" role="alert">{idError}</p>}
  </div>;
}

const companyLabel = (candidate: HubSpotProjectCandidate) => candidate.companyName || "#" + s(candidate.companyId);
/** `required`: in the new-project form the confirmation is part of the form's own check. In the edit form the link is its
 * own action, and a link that was not confirmed never stops the project's fields from being saved. */
function CompanyCheck({ locale, choice, clientName, disabled, required = false, onChange }: { locale: HubSpotLocale; choice: HubSpotLinkChoice; clientName: string; disabled: boolean; required?: boolean; onChange: (choice: HubSpotLinkChoice) => void }) {
  if (!choice.candidate.needsCompanyConfirmation) return null;
  return <label className="hs-choice hs-pl-check"><input type="checkbox" checked={choice.companyConfirmed} disabled={disabled} required={required} aria-required="true"
    onChange={event => onChange({ ...choice, companyConfirmed: event.target.checked })} />
    <span>{pick(locale, `确认 HubSpot 公司「${companyLabel(choice.candidate)}」属于客户「${clientName}」（必选）`,
      `Confirm that the HubSpot company "${companyLabel(choice.candidate)}" belongs to the customer "${clientName}" (required)`)}
      <small>{pick(locale, "仅对该 HubSpot 项目生效，不改动客户与公司的对应设置。", "This applies to this HubSpot project only; the customer's company settings are not changed.")}</small></span></label>;
}
/** `dueCount` null: the project does not exist yet, so its language versions are not known. */
function AutoTicketCheck({ locale, choice, dueCount, disabled, onChange }: { locale: HubSpotLocale; choice: HubSpotLinkChoice; dueCount: number | null; disabled: boolean; onChange: (choice: HubSpotLinkChoice) => void }) {
  const on = choice.candidate.sharedTicketsPaused ? pick(locale,
    "系统已暂停自动建单。此设置会保存，恢复后按届时符合条件的语言版本建单。"+(dueCount==null?"":`当前符合条件的语言版本有 ${dueCount} 个。`),
    "Automatic ticket creation is paused. This setting is saved and applies to eligible versions when creation resumes."+(dueCount==null?"":` Currently eligible: ${dueCount}.`))
    : dueCount == null ? pick(locale, "项目创建后，为本项目的每个语言版本在该 HubSpot 项目下创建工单；之后添加的也一样。", "Once the project is created, each of its language versions gets a ticket under this HubSpot project, and so do versions added later.")
    : dueCount > 0 ? pick(locale, `将为 ${dueCount} 个语言版本创建工单；之后添加的语言版本也会自动创建。`, `Tickets will be created for ${dueCount} language ${dueCount === 1 ? "version" : "versions"}, and for versions added later.`)
    : pick(locale, "之后添加的语言版本会自动在该 HubSpot 项目下创建工单。", "Language versions added later get a ticket under this HubSpot project.");
  return <label className="hs-choice hs-pl-check"><input type="checkbox" checked={choice.autoTicket} disabled={disabled} onChange={event => onChange({ ...choice, autoTicket: event.target.checked })} />
    <span>{pick(locale, "自动创建工单", "Create tickets automatically")}
      <small>{choice.autoTicket ? on : pick(locale, "不自动创建工单。", "No tickets are created.")}</small></span></label>;
}

/** Design §11.4 (R11): the first AIGC project on a HubSpot Project. Lists the Tickets already there, which are left alone.
 * Tickets of other AIGC projects and requests are counted, never named. */
export function FirstLinkDialog({ group = false, locale, host, choice, clientName, dueCount, note = "", busy, error, onChange, onConfirm, onCancel }: {
  /** Where the dialog is put: the application shell (for its colours), outside the form it was opened from. */
  group?:boolean; locale: HubSpotLocale; host: Element; choice: HubSpotLinkChoice; clientName: string; dueCount: number | null;
  /** When the link is not made by this dialog's button: what makes it. */
  note?: string; busy: boolean; error: string;
  onChange: (choice: HubSpotLinkChoice) => void; onConfirm: () => void; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), title = useRef<HTMLHeadingElement>(null), titleId = useId(), noteId = useId();
  useEffect(() => {
    const node = dialog.current, previous = document.activeElement;
    node?.showModal();
    // Start at the title: the dialog is read from its top, and neither the folded Ticket list nor a button that
    // commits the link takes the first key press.
    title.current?.focus();
    return () => { node?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const { candidate } = choice, named = candidate.ticketIds ?? [], elsewhere = candidate.ticketsElsewhere ?? 0, left = baselineCount(candidate), name = projectLabel(candidate, locale);
  // 2026-12-18 (Gemini review): each Ticket by its title and language where they may be told, so the PM can check them.
  const facts = candidate.ticketFacts ?? {}, titled = named.some(id => { const item = facts[id]; return Boolean(item && !("hidden" in item) && item.subject); });
  const ticketItem = (id: string) => { const item = facts[id], known = item && !("hidden" in item) ? item : null;
    const extra = [known?.subject ? hubspotSanitizeText(known.subject, locale) : "", known?.language ? hubspotLanguageLabel(known.language, locale) : "", known?.dueDate ? pick(locale, `${known.dueDate} 截止`, `due ${known.dueDate}`) : ""].filter(Boolean).join(" · ");
    return <li key={id}><span className="hs-num">#{id}</span>{extra && <span className="hs-pl-ticket-facts">{extra}</span>}</li>; };
  // React events of a portal still reach the form the dialog was opened from, Escape (cancel) and a ticked box included:
  // they stop here, or closing this dialog would also ask the form behind it to close, and ticking would mark it changed.
  // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- containment only; the dialog's own controls handle input
  return createPortal(<dialog ref={dialog} className="modal-card hs-dialog hs-pl-confirm" aria-labelledby={titleId} aria-describedby={noteId} aria-busy={busy || undefined}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) onCancel(); }} onClose={event => event.stopPropagation()}
    onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <header><div><h2 id={titleId} ref={title} tabIndex={-1}>{pick(locale, `关联到「${name}」`, `Link to "${name}"`)}</h2>
      <p>{pick(locale, "这是该 HubSpot 项目第一次关联 AIGC 项目。", "This HubSpot project is being linked to an AIGC project for the first time.")}
        <span className="hs-num"> Project #{candidate.externalProjectId}</span></p></div></header>
    <div className="hs-dialog-body">
      {/* Why it is asked again comes first: it is what changed. */}
      {error && <Notice tone="bad" alert title={error} />}
      <div id={noteId} className="hs-pl-first">
        {candidate.ticketCount > 0 ? <>
          <strong>{pick(locale, `该 HubSpot 项目下已有 ${candidate.ticketCount} 张工单`, `This HubSpot project already has ${candidate.ticketCount} ${candidate.ticketCount === 1 ? "ticket" : "tickets"}`)}</strong>
          {named.length > 0 && <ul className={titled ? "hs-pl-tickets is-named" : "hs-pl-tickets"}>{named.slice(0, 5).map(ticketItem)}</ul>}
          {left > 5 && <details><summary>{pick(locale, `其余 ${left - 5} 张`, `${left - 5} more`)}</summary>
            <ul className={titled ? "hs-pl-tickets is-named" : "hs-pl-tickets"}>{named.slice(5).map(ticketItem)}</ul>
            {left > named.length && <p>{pick(locale, `另有 ${left - named.length} 张未列出，可在 HubSpot 查看。`, `${left - named.length} more are not listed; see them in HubSpot.`)}</p>}</details>}
          {elsewhere > 0 && <p>{pick(locale, `其中 ${elsewhere} 张属于 AIGC 的其他项目或需求，不在此列出。`, `${elsewhere} of them ${elsewhere === 1 ? "belongs" : "belong"} to other AIGC projects or requests and ${elsewhere === 1 ? "is" : "are"} not listed here.`)}</p>}
          {left > 0 && <p>{pick(locale, "以上工单本次不作处理，也不会关联到本项目。如其中包含即将在本项目添加的视频，请勿在 AIGC 重复添加。",
            "These tickets are left as they are and are not linked to this project. If any of them is for a video you are about to add here, do not add it again in AIGC.")}</p>}
        </> : <strong>{pick(locale, "该 HubSpot 项目下目前没有工单。", "This HubSpot project has no tickets yet.")}</strong>}
      </div>
      <CompanyCheck locale={locale} choice={choice} clientName={clientName} disabled={busy} onChange={onChange} />
      {!group && <AutoTicketCheck locale={locale} choice={choice} dueCount={dueCount} disabled={busy} onChange={onChange} />}
    </div>
    <footer>{note && <span className="hs-foot-note">{note}</span>}
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>{pick(locale, "暂不关联", "Do not link")}</button>
      <button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy || (!group && !hubspotLinkChoiceReady(choice))} onClick={onConfirm}>
        {busy ? <><span className="hs-spin" aria-hidden="true" />{pick(locale, "正在关联…", "Linking…")}</> : pick(locale, "确认关联", "Confirm link")}</button></footer>
  </dialog>, host);
}

/** The chosen Project and its two choices, in the form. */
function ChoiceReview({ locale, choice, clientName, dueCount, disabled, required = false, onChange, onClear, actions }: {
  locale: HubSpotLocale; choice: HubSpotLinkChoice; clientName: string; dueCount: number | null; disabled: boolean; required?: boolean;
  onChange: (choice: HubSpotLinkChoice) => void; onClear: () => void; actions?: ReactNode;
}) {
  const { candidate } = choice, left = baselineCount(candidate);
  return <div className="hs-pl-choice">
    <div className="hs-pl-chosen"><div><CandidateTitle candidate={candidate} locale={locale} />
      <span className="hs-pl-facts"><span className="hs-num">Project #{candidate.externalProjectId}</span></span><CandidateFacts candidate={candidate} locale={locale} />
      {candidate.binding === "unlinked" && <span className="hs-pl-facts"><span>{left > 0
        ? pick(locale, `首次关联：已有的 ${left} 张工单不作处理。`, `First link: the ${left} existing ${left === 1 ? "ticket is" : "tickets are"} left as they are.`)
        : pick(locale, "首次关联。", "First link.")}</span></span>}</div>
      <button type="button" className="secondary-button hs-compact-button" data-hs-pl-clear disabled={disabled} onClick={onClear}>{pick(locale, "暂不关联", "Do not link")}</button></div>
    <CompanyCheck locale={locale} choice={choice} clientName={clientName} disabled={disabled} required={required} onChange={onChange} />
    <AutoTicketCheck locale={locale} choice={choice} dueCount={dueCount} disabled={disabled} onChange={onChange} />
    {actions}
  </div>;
}

const appShell = (node: Element) => node.closest(".app-shell") ?? document.body;
/** After a choice the search box is gone: keep the keyboard on the chosen Project's own button. */
const focusChosen = (field: HTMLElement | null) => window.setTimeout(() => field?.querySelector<HTMLElement>("[data-hs-pl-clear]")?.focus(), 0);
/** After the chosen Project is dropped its button is gone: the keyboard goes back to the search box. */
const focusPicker = (field: HTMLElement | null) => window.setTimeout(() => field?.querySelector<HTMLElement>('input[role="combobox"]')?.focus(), 0);
const askAgain = (locale: HubSpotLocale) => hubspotLinkRefusalText(locale, { status: 409, code: "HUBSPOT_BIND_FIRST_LINK_CHANGED" });

/** The choice of the new-project form. Design §11.3: a Project of one customer never survives a change of customer, and
 * the form says that it was cleared. */
export function useHubSpotLinkChoice() {
  const [state, setState] = useState<{ choice: HubSpotLinkChoice | null; cleared: boolean }>({ choice: null, cleared: false });
  return { choice: state.choice, cleared: state.cleared,
    set: (choice: HubSpotLinkChoice | null) => setState({ choice, cleared: false }),
    customerChanged: () => setState(current => ({ choice: null, cleared: current.choice != null })) };
}

/** "所属 HubSpot 项目（选填）" in the new-project form. The parent keeps the choice and links after the project exists. */
export function HubSpotProjectField({ locale, clientId, clientName, value, onChange, cleared = false, disabled = false, retry = false, dueCount = null }: {
  locale: HubSpotLocale; clientId: string; clientName: string; value: HubSpotLinkChoice | null; onChange: (choice: HubSpotLinkChoice | null) => void;
  /** The customer was changed and the Project chosen for the previous one was dropped. */
  cleared?: boolean; disabled?: boolean;
  /** The project exists and its link failed: the same choice is shown again, to confirm, change or drop. `check`: it is
   * not known whether the link was made, and the choice stays as it is until that was looked at. */
  retry?: boolean | "check";
  /** Once the project exists: the language versions a Ticket would be created for. */
  dueCount?: number | null;
}) {
  const labelId = useId(), hintId = useId(), [field, setField] = useState<HTMLDivElement | null>(null);
  /** A Project just picked whose first link is being confirmed; nothing is chosen until it is. */
  const [asking, setAsking] = useState<HubSpotLinkChoice | null>(null);
  // The link came back to be confirmed as a first link (its Tickets changed, or it was not a first link when chosen).
  // Not while the form is being submitted: nothing is confirmed or dropped under a submission that is still running.
  const again = !asking && !disabled && value && awaitsFirstLink(value) ? value : null, shown = asking ?? again;
  const take = (choice: HubSpotLinkChoice) => { setAsking(null); onChange(choice); focusChosen(field); };
  const drop = () => { setAsking(null); onChange(null); focusPicker(field); };
  return <div className="full-field hs-pl-field" ref={setField}>
    <span className="hs-pl-label" id={labelId}>{pick(locale, "所属 HubSpot 项目（选填）", "HubSpot project (optional)")}</span>
    {value ? <ChoiceReview locale={locale} choice={value} clientName={clientName} dueCount={dueCount} disabled={disabled} required onChange={onChange} onClear={drop} />
      // Keyed by the customer: the candidates of one customer are never shown, even for a moment, under another.
      : <CandidateCombobox key={clientId} locale={locale} clientId={clientId} disabled={disabled} labelId={labelId} describedBy={hintId}
          onChoose={candidate => { const choice = { candidate, autoTicket: true, companyConfirmed: false, firstConfirmed: false }; if (candidate.binding === "unlinked") setAsking(choice); else take(choice); }} />}
    <small id={hintId}>{!clientId ? pick(locale, "请先选择客户。", "Choose a customer first.")
      : retry === "check" ? pick(locale, "项目已创建。是否已关联尚未确认，请先重新核对。", "The project is created. Whether it is linked is not known yet: check again first.")
      : retry ? pick(locale, "项目已创建。可重新关联、改选其他 HubSpot 项目，或暂不关联。", "The project is created. Link it again, choose another HubSpot project, or leave it unlinked.")
      : value ? pick(locale, "项目创建后即关联。关联失败时项目仍会创建，可重新关联。", "The project is linked once it is created. If linking fails the project is still created and can be linked again.")
      : pick(locale, "列出该客户处于规划中、执行中、审核中的 HubSpot 项目。可留空，之后再关联。", "Lists this customer's HubSpot projects in Planning, Execution or Review. You can leave this empty and link later.")}</small>
    {cleared && !value && <p className="hs-pl-cleared" role="status">{pick(locale, "已更换客户，所选的 HubSpot 项目已清空。", "The customer changed, so the chosen HubSpot project was cleared.")}</p>}
    {shown && field && <FirstLinkDialog locale={locale} host={appShell(field)} choice={shown} clientName={clientName} dueCount={dueCount} busy={false} error={again ? askAgain(locale) : ""}
      note={retry ? pick(locale, "确认后，点击「重新关联」完成关联。", "After confirming, use “Link again” to make the link.") : pick(locale, "项目创建后才会关联。", "The link is made once the project is created.")}
      onChange={choice => { if (asking) setAsking(choice); else onChange(choice); }} onConfirm={() => take({ ...shown, firstConfirmed: true })} onCancel={() => { if (asking) setAsking(null); else drop(); }} />}
  </div>;
}

/** The HubSpot Project of an existing AIGC project, in its edit form. Linked: shown, not editable here (taking a project off
 * is done on the HubSpot Project's page). Not linked, and the account may link: the same field, with its own button.
 * Design §6.5 (round 7A, 2026-12-16): the field goes by what the server says of the project (what it is linked to now, and
 * its latest attempt), read when the field opens and after each step; until that is read nothing can be linked. An attempt
 * of this account's own that still holds the project is settled first ("Check again"), and nothing else can be chosen. */
export function HubSpotProjectLinkEditor({ locale, summary, project, languages, canLink, owned = canLink, refresh, announce, saving = false }: {
  locale: HubSpotLocale; summary: HubSpotPlatformSummary | null | undefined; project: Row; languages: readonly Row[];
  /** The project is this account's to link (its manager, with the link permission) and is not closed. */
  canLink: boolean;
  /** The project is this account's own, whether or not it can be linked now: an attempt of it that has no result yet is
   * still settled here, with linking switched off too (design §6.5, D05). */
  owned?: boolean;
  refresh: () => void;
  /** The link is its own action: when the edit form is closed or saved while it is being made, how it ended is told here. */
  announce?: (message: string, kind?: "success" | "error") => void;
  /** The edit form around this field is being saved (it closes when that succeeds). */
  saving?: boolean;
}) {
  const labelId = useId(), hintId = useId(), [field, setField] = useState<HTMLDivElement | null>(null), alive = useRef(true);
  const projectId = s(project.id), clientId = s(project.client_id), clientName = s(project.client_name);
  const link = hubspotProjectLinkFor<HubSpotProjectLinkSummary>(summary, projectId);
  const [choice, setChoice] = useState<HubSpotLinkChoice | null>(null), [asking, setAsking] = useState(false), [busy, setBusy] = useState(false);
  /** `done`: the link was made here: what is said of it, and the Project it was made to (shown until the list has it). */
  const [error, setError] = useState(""), [done, setDone] = useState<{ text: string; name: string; externalProjectId: string } | null>(null), [dueNow, setDueNow] = useState<number | null>(null);
  /** The last link of this form ended unknown: the button settles its attempt (or reads again where nothing was sent), and
   * the choice is not changed meanwhile. */
  const [check, setCheck] = useState<{ already: boolean; attempt: HubSpotLinkAttempt | null } | null>(null);
  /** The project turned out to be linked to another HubSpot Project (F01): said until the list has that link. */
  const [elsewhere, setElsewhere] = useState("");
  /** What the server says of the project (D05). */
  const [server, setServer] = useState<{ state: "loading" } | { state: "error" } | { state: "none" } | { state: "ready"; read: HubSpotLinkRead }>({ state: "loading" });
  /** The latest version of the project this form knows: what the server said, or what its own attempt made (D03). */
  const reads = useRef(0), knownVersion = useRef(0);
  const [signIn] = useState(hubspotSignInMark);
  const same = () => hubspotSignInMark() === signIn;
  const linking = Boolean(summary?.sharedBinding), asks = Boolean(summary) && owned;
  const readServer = async () => {
    if (!same()) return;
    const turn = ++reads.current;
    const answer = await readHubSpotLinkOperation(projectId);
    if (!same() || !alive.current || turn !== reads.current) return;
    // With linking switched off, an account that may not ask has nothing to settle here.
    if (answer.ok) knownVersion.current = answer.data.version;
    setServer(answer.ok ? { state: "ready", read: answer.data } : !linking && [403, 404, 409, 503].includes(answer.status) ? { state: "none" } : { state: "error" });
  };
  // When the summary catches up, verify its link against a fresh read while keeping the success message visible.
  useEffect(() => { if (asks) void readServer(); }, [asks, projectId, link?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- refresh only when the project or its link changes or reads become available
  /** A link that did not end as chosen (not linked, or linked with another setting) while the form was being saved: if
   * that save closes the form, the PM has not read it, and the page says it. It is dropped once the save is over and the
   * form is still there. */
  const savingNow = useRef(false), unread = useRef<(() => void) | null>(null);
  /** A link of this form whose result is not known: closing the form says, once, where it is settled (design §6.5). */
  const unknownLink = useRef<(() => void) | null>(null);
  useEffect(() => { savingNow.current = saving; if (!saving) unread.current = null; }, [saving]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; (unread.current ?? unknownLink.current)?.(); }; }, []);
  if (!summary) return null;
  const label = pick(locale, "所属 HubSpot 项目", "HubSpot project");
  const snapshot = server.state === "ready" ? server.read : null;
  if (link && (!asks || (snapshot?.current.linkId === link.id && !snapshot.operation?.live))) {
    if (!linking) return null;
    const auto = link.bindingModel === "shared" && snapshot ? snapshot.current.autoTicket : hubspotProjectAutoTicket(link, projectId);
    return <div className="full-field hs-pl-field"><span className="hs-pl-label">{label}</span>
      <div className="hs-pl-chosen"><div><span className="hs-pl-title"><strong>{projectLabel(link, locale)}</strong><HubSpotProjectStageBadge stage={link.stage} locale={locale} />
        {link.syncState !== "synced" ? <HubSpotSyncBadge state={link.syncState} locale={locale} /> : null}</span>
        <span className="hs-pl-facts"><span className="hs-num">Project #{s(link.externalProjectId)}</span>
          {auto != null && <span>{auto ? pick(locale, "自动创建工单：开", "Automatic tickets: on") : pick(locale, "自动创建工单：关", "Automatic tickets: off")}</span>}</span></div></div>
      {/* Just linked: say so. Where the link is taken off or its tickets switched is not pointed to until that page can do it (F03). */}
      {done ? <p className="hs-pl-cleared" role="status">{done.text}</p> : null}
      <small>{link.bindingModel === "shared" ? pick(locale, "目前不能在此解除关联或调整自动创建工单。", "The link and its automatic tickets cannot be changed here for now.")
          : pick(locale, "该项目与 HubSpot 项目一对一关联，不能在此更改。", "This project has a one-to-one HubSpot link, which cannot be changed here.")}</small>
    </div>;
  }
  // Linked a moment ago and the list does not have it yet (or could not be read again): the project is linked, so the
  // field says that and offers nothing more to choose (Codex review 3, M04).
  if (done) return <div className="full-field hs-pl-field"><span className="hs-pl-label">{label}</span>
    <div className="hs-pl-chosen"><div><span className="hs-pl-title"><strong>{done.name}</strong></span>
      <span className="hs-pl-facts"><span className="hs-num">Project #{done.externalProjectId}</span></span></div></div>
    <p className="hs-pl-cleared" role="status">{done.text}</p>
    <small>{pick(locale, "关联已生效。", "The link is in effect.")}</small>
  </div>;
  // Linked to another HubSpot Project, and the list does not have it yet: nothing is offered to link, and nothing says
  // that the project is not linked (Codex review 4, F01).
  if (elsewhere) return <div className="full-field hs-pl-field"><span className="hs-pl-label">{label}</span>
    <Notice tone="bad" alert title={elsewhere} />
    <small>{pick(locale, "本项目已有 HubSpot 项目关联，刷新后可在此查看。", "This project already has a HubSpot project link. Refresh to see it here.")}</small>
  </div>;
  // Where nothing can be linked here (linking is off, or the project can take no new link), the field shows only an attempt
  // of this account's own that still holds the project, and says nothing until the server says there is one (D05).
  const offers = linking && canLink;
  if (!asks || server.state === "none" || (!offers && server.state !== "ready")) return null;
  // Until the server is read nothing can be linked; a read that failed is said, with a way to read again (D05).
  if (server.state === "loading" || server.state === "error") return <div className="full-field hs-pl-field" ref={setField}>
    <span className="hs-pl-label">{label}</span>
    {server.state === "loading" ? <p className="hs-pl-cleared" role="status"><span className="hs-spin" aria-hidden="true" />{pick(locale, "正在读取本项目的 HubSpot 关联…", "Reading this project's HubSpot link…")}</p>
      : <div className="hs-pl-message" role="alert"><span>{pick(locale, "未能读取本项目的 HubSpot 关联情况，暂时不能关联。", "This project's HubSpot link could not be read, so it cannot be linked for now.")}</span>
        <button type="button" className="secondary-button hs-compact-button" onClick={() => { setServer({ state: "loading" }); void readServer(); }}>{pick(locale, "重新读取", "Read again")}</button></div>}
  </div>;
  const read = server.read, held = read.operation;
  // The server says the project is linked, and the list does not have it yet: nothing is offered (D05).
  if (read.current.status === "linked" && !held?.live) return !offers ? null : <div className="full-field hs-pl-field"><span className="hs-pl-label">{label}</span>
    <p className="hs-pl-cleared" role="status">{pick(locale, "本项目已有 HubSpot 项目关联，刷新后可在此查看。", "This project already has a HubSpot project link. Refresh to see it here.")}</p>
  </div>;
  /** How a link ended, for the page: the form that asked for it is gone. A result that is not known names the AIGC project
   * only (design §6.5, D05): the form's HubSpot Project may not be the one the project is being linked to by now. */
  const told = (outcome: HubSpotLinkOutcome, sent: HubSpotLinkChoice): [string, "success" | "error"] => {
    const name = s(project.name);
    if (outcome.ok) return [outcome.autoTicketNote ? pick(locale, `项目「${name}」${outcome.autoTicketNote}`, `Project "${name}": ${outcome.autoTicketNote}`)
      : pick(locale, `项目「${name}」已关联到 HubSpot 项目「${projectLabel(sent.candidate, locale)}」。`, `Project "${name}" is linked to the HubSpot project "${projectLabel(sent.candidate, locale)}".`), outcome.autoTicketNote ? "error" : "success"];
    if (outcome.state === "refused") return [pick(locale, `项目「${name}」尚未关联到 HubSpot 项目。${outcome.text}`, `Project "${name}" is not linked to a HubSpot project. ${outcome.text}`), "error"];
    if (outcome.state === "unknown") return [pick(locale, `项目「${name}」的关联结果尚未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。`,
      `Whether the project "${name}" was linked is not known. In the project list, select “More → Edit project → Check again”.`), "error"];
    return [pick(locale, `项目「${name}」：${outcome.text}请在项目列表查看。`, `Project "${name}": ${outcome.text} See the project list.`), "error"];
  };
  const notify = async (outcome: HubSpotLinkOutcome, sent: HubSpotLinkChoice) => {
    if (!announce || !same() || outcome.superseded) return;
    const state = outcome.ok ? "linked" : outcome.state;
    if (state !== "unknown" && !await linkNoticeCurrent(projectId, outcome.version, state,
      sent.candidate.id, outcome.ok ? outcome.autoTicket : undefined)) return;
    if (same()) announce(...told(outcome, sent));
  };
  /** After a step that changed or may have changed the project's attempts: what the server says is read again. */
  const after = () => { if (alive.current) void readServer(); };
  // An attempt of this account's own that still holds the project: settled first, nothing else can be chosen until then.
  if (held?.live && held.mine && held.operationId) {
    const target = held.target, attempt: HubSpotLinkAttempt = { operationId: held.operationId, linkId: target?.linkId ?? "", openedMs: read.version };
    const choiceOf: HubSpotLinkChoice = { candidate: { id: target?.linkId ?? "", externalProjectId: target?.externalProjectId ?? "", name: target?.name ?? null } as HubSpotProjectCandidate,
      autoTicket: true, companyConfirmed: true, firstConfirmed: true };
    const name = target ? projectLabel(choiceOf.candidate, locale) : pick(locale, "一个 HubSpot 项目", "a HubSpot project");
    const settleHeld = async () => {
      if (busy || !same()) return;
      setBusy(true); setError("");
      unknownLink.current = null;
      let outcome: HubSpotLinkOutcome;
      try { outcome = await recheckHubSpotLink(choiceOf, projectId, locale, attempt); }
      catch { outcome = { ok: false, state: "unknown", text: hubspotLinkUnknownText(choiceOf, locale), attempt }; }
      if (!same()) return;
      // A recovered attempt carries no original automatic-ticket choice. Report the actual
      // setting without comparing it with the placeholder used to format the target.
      if (outcome.ok) outcome = { ...outcome, autoTicketNote: undefined };
      if (!alive.current) { if (!outcome.superseded) { void notify(outcome, choiceOf); if (outcome.ok || outcome.state !== "refused") refresh(); } return; }
      setBusy(false);
      unknownLink.current = null;
      if (!outcome.ok && outcome.state === "unknown") {
        setError(outcome.text + pick(locale, "请点击「重新核对」。", ' Use "Check again".'));
        if (announce) unknownLink.current = () => void notify(outcome, choiceOf);
        return;
      }
      if (outcome.ok && !outcome.superseded) {
        setDone({ text: outcome.autoTicket ? pick(locale, "已关联。自动创建工单：开", "Linked. Automatic tickets: on")
          : pick(locale, "已关联。自动创建工单：关", "Linked. Automatic tickets: off"), name, externalProjectId: target?.externalProjectId ?? "" });
        refresh(); return;
      }
      if (!outcome.ok && outcome.state === "elsewhere" && !outcome.superseded) { setElsewhere(outcome.text + pick(locale, "请刷新后查看。", " Refresh to see it.")); refresh(); return; }
      // Ended, not linked: the field starts again from what the server says now, with what was found said.
      if (!outcome.ok && !outcome.superseded) setError(outcome.text);
      after();
    };
    return <div className="full-field hs-pl-field" ref={setField}>
      <span className="hs-pl-label">{label}</span>
      {target && <div className="hs-pl-chosen"><div><span className="hs-pl-title"><strong>{name}</strong></span>
        <span className="hs-pl-facts"><span className="hs-num">Project #{target.externalProjectId}</span></span></div></div>}
      <Notice tone="warn" alert title={error || pick(locale, `上次关联到 HubSpot 项目「${name}」的结果尚未确认。请先点击「重新核对」。`,
        `Whether the last link to the HubSpot project "${name}" was made is not known yet. Use "Check again" first.`)} />
      <div className="hs-pl-actions"><button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy} onClick={() => void settleHeld()}>
        {busy ? <><span className="hs-spin" aria-hidden="true" />{pick(locale, "正在核对…", "Checking…")}</> : pick(locale, "重新核对", "Check again")}</button></div>
      <small>{pick(locale, "核对之前不能改选或重新关联。", "Nothing else can be chosen or linked before this is checked.")}</small>
    </div>;
  }
  // Another account's attempt that still holds the project (its manager changed since): only until when.
  if (held?.live && !held.mine) return !offers ? null : <div className="full-field hs-pl-field"><span className="hs-pl-label">{label}</span>
    <Notice tone="warn" title={pick(locale, `本项目有一次关联尚未返回结果，请于 ${new Date(held.expiresMs).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 之后重试。`,
      `A link of this project has no result yet. Try again after ${new Date(held.expiresMs).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.`)} />
  </div>;
  // Nothing can be linked here: what settling found is said, and nothing more is shown.
  if (!offers) return error ? <div className="full-field hs-pl-field"><span className="hs-pl-label">{label}</span><Notice tone="bad" alert title={error} /></div> : null;
  // The number the server last gave, when it was not the number shown; otherwise the number counted here.
  const dueCount = dueNow ?? hubspotTicketDueCount(summary, projectId, languages);
  // Design §6.3: a project that already has language versions (any that is not terminated) starts with automatic Tickets
  // off, whether or not a Ticket is still due for one of them. The server's own default follows the same rule.
  const hasVersions = languages.some(task => s(task.project_id) === projectId && s(task.status) !== "已终止");
  const submit = async () => {
    if (busy || !same() || !choice || !hubspotLinkChoiceReady(choice)) return;
    // The dialog's own button is the first-link confirmation.
    const sent = asking ? { ...choice, firstConfirmed: true } : choice;
    setBusy(true); setError("");
    // The link goes on only while this form is there and it is the same sign-in; once it was sent, how it ended is still
    // asked and told for that sign-in (design §6.5, D03, D06).
    const still = () => alive.current && same();
    unknownLink.current = null;
    unread.current = null;
    let outcome: HubSpotLinkOutcome;
    // Whatever goes wrong while asking, the field is released and the result is said to be unknown, never guessed.
    try { outcome = check ? await recheckHubSpotLink(sent, projectId, locale, check.attempt, check.already) : await linkProjectToHubSpot(sent, clientId, projectId, dueCount, locale, still, knownVersion.current, same); }
    catch { outcome = { ok: false, state: "unknown", text: hubspotLinkUnknownText(sent, locale), ...(check?.attempt ? { attempt: check.attempt } : {}) }; }
    if (!same()) return;
    if (outcome.version != null) knownVersion.current = Math.max(knownVersion.current, outcome.version);
    if (!alive.current) {
      // Not for anybody any more: another sign-in, a newer attempt of the project, or a link this form stopped before sending.
      if (!same() || outcome.superseded) return;
      // The edit form was closed or saved meanwhile: the link is told through the page.
      void notify(outcome, sent);
      if (outcome.ok || outcome.state !== "refused") refresh();
      return;
    }
    setBusy(false);
    unknownLink.current = null;
    // Not this form's any more (a newer attempt of the project, or another sign-in): the field starts again from what the
    // server says now.
    if (outcome.superseded) { setChoice(null); setAsking(false); setCheck(null); setError(!outcome.ok && outcome.reread ? outcome.text : ""); setServer({ state: "loading" }); after(); return; }
    if (outcome.ok) {
      setDone({ text: outcome.autoTicketNote ?? pick(locale, "已关联。", "Linked."), name: projectLabel(sent.candidate, locale), externalProjectId: s(sent.candidate.externalProjectId) });
      setChoice(null); setAsking(false); setCheck(null);
      // Linked, and not with the setting the PM chose: if the form is being saved and that closes it, the page says so.
      if (outcome.autoTicketNote && savingNow.current && announce) unread.current = () => void notify(outcome, sent);
      refresh();
      return;
    }
    // Shown in the form; if the form is being saved and that closes it, the page says it instead.
    if (savingNow.current && announce) unread.current = () => void notify(outcome, sent);
    if (outcome.state === "unknown") {
      // Out of the confirmation, with what was confirmed kept: the next step is to look again.
      setChoice(sent); setAsking(false); setCheck({ already: Boolean(outcome.already), attempt: outcome.attempt ?? null });
      if (outcome.attempt && announce) unknownLink.current = () => void notify(outcome, sent);
      setError(outcome.text + pick(locale, "请点击「重新核对」。", ' Use "Check again".'));
      return;
    }
    setCheck(null);
    if (outcome.state === "elsewhere") {
      setChoice(null); setAsking(false); setElsewhere(outcome.text + pick(locale, "请刷新后查看。", " Refresh to see it."));
      refresh();
      return;
    }
    // Another attempt holds the project, or one was opened since this field read it: the field shows what the server says
    // now (its own attempt to settle first, or the latest state), with why this one was not made.
    if (outcome.held) { setChoice(null); setAsking(false); setError(""); after(); return; }
    if (outcome.reread) { setChoice(null); setAsking(false); setError(outcome.text); after(); return; }
    setError(outcome.text);
    if (outcome.dueCount != null) setDueNow(outcome.dueCount);
    if (outcome.choice) { setChoice(outcome.choice); setAsking(awaitsFirstLink(outcome.choice)); }
    else if (outcome.choice === null) { setChoice(null); setAsking(false); }
    // The attempt ended with this answer: the version is the one it made, for the next attempt.
    after();
  };
  const drop = () => { setChoice(null); setAsking(false); setError(""); setCheck(null); focusPicker(field); };
  return <div className="full-field hs-pl-field" ref={setField}>
    <span className="hs-pl-label" id={labelId}>{pick(locale, "所属 HubSpot 项目（选填）", "HubSpot project (optional)")}</span>
    {choice && !asking ? <ChoiceReview locale={locale} choice={choice} clientName={clientName} dueCount={dueCount} disabled={busy || Boolean(check)} onChange={setChoice} onClear={drop}
        actions={<div className="hs-pl-actions"><button type="button" className="primary-button" aria-busy={busy || undefined} disabled={busy || !hubspotLinkChoiceReady(choice)} onClick={() => void submit()}>
          {busy ? <><span className="hs-spin" aria-hidden="true" />{check ? pick(locale, "正在核对…", "Checking…") : pick(locale, "正在关联…", "Linking…")}</>
            : check ? pick(locale, "重新核对", "Check again") : pick(locale, "确认关联", "Confirm link")}</button></div>} />
      : <CandidateCombobox locale={locale} clientId={clientId} disabled={busy} labelId={labelId} describedBy={hintId}
          onChoose={candidate => { setError(""); setDueNow(null); setCheck(null); setChoice({ candidate, autoTicket: !hasVersions, companyConfirmed: false, firstConfirmed: false });
            setAsking(candidate.binding === "unlinked"); if (candidate.binding !== "unlinked") focusChosen(field); }} />}
    <small id={hintId}>{choice && !asking ? pick(locale, "关联立即生效，不随本表单的保存。", "The link takes effect at once, independently of saving this form.")
      : pick(locale, "该项目尚未关联 HubSpot 项目。关联立即生效，不随本表单的保存。", "This project is not linked to a HubSpot project. A link takes effect at once, independently of saving this form.")}</small>
    {error && !asking && <Notice tone="bad" alert title={error} />}
    {choice && asking && field && <FirstLinkDialog locale={locale} host={appShell(field)} choice={choice} clientName={clientName} dueCount={dueCount} busy={busy} error={error}
      onChange={setChoice} onConfirm={() => void submit()} onCancel={drop} />}
  </div>;
}
