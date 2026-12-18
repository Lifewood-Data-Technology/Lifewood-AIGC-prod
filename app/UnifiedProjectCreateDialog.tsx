"use client";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { HubSpotPlatformSummary } from "../lib/hubspot-contract";
import { uploadOutcome, uploadWithFeedback } from "../lib/upload-activity";
import { HubSpotProjectField, recheckHubSpotLink, hubspotLinkUnknownText, hubspotSignInMark, linkNoticeCurrent, linkProjectToHubSpot, useHubSpotLinkChoice, type HubSpotLinkAttempt, type HubSpotLinkChoice, type HubSpotLinkOutcome } from "./HubSpotProjectLinking";
import ProjectFormDialog from "./ProjectFormDialog";
import RequestDocumentPicker from "./RequestDocumentPicker";
import SelectControl from "./SelectControl";
import { VideoPlanEditor, flattenVideoPlans, newVideoPlan, serializeVideoPlans, videoPlanIssue, videoPlanIssueText } from "./VideoPlanEditor";

type Row = Record<string, unknown>;
type Props = {
  locale: "zh" | "en";
  clients: Row[];
  ownerName: (email: unknown) => string;
  mutate: (action: string, payload: Record<string, string>) => Promise<Row | null>;
  onClose: () => void;
  onCreated: (message: string) => void;
  /** Many-to-one Spec §11.3: with `sharedBinding` the form offers the HubSpot Project the new project belongs to. */
  hubspot?: HubSpotPlatformSummary | null;
  /**
   * A new project changes what the account may see, and the workspace may then be read again from scratch, which takes
   * this form away. With a HubSpot Project chosen, what was started is still finished (the link, the documents), and how
   * it ended is told through the page (`announce`): a creation that failed or whose result is not known, the link, the
   * documents; so is a failure the form was showing when it was taken away. The list is then read again (`refresh`).
   * Without a HubSpot Project the form behaves as it always did.
   */
  announce?: (message: string, kind?: "success" | "error") => void;
  refresh?: () => void;
};
/** What exists once the project was created. A retry never creates it again, links only while the link is not made and a
 * Project is still chosen, and uploads only the documents that failed. `link`: how the link stands (`none`: not asked
 * for, or dropped by the PM; the others as in HubSpotLinkOutcome); `tried`: a link was asked for, so the form keeps the
 * HubSpot field in view until it is made or dropped; `linkText`: why it is not made, or what is not known. */
/** `pending`: documents that were not uploaded and are sent again. `unsure`: documents whose upload was answered as a
 * success without a receipt that can be read: they may be stored, so they are named and not sent again by themselves.
 * `attempt`: a link that was sent and is not settled yet. `version`: the project's version once its last attempt to link
 * was opened (0 before any: the project is new), sent with the next attempt (design §6.5, D03). */
type Receipt = { name: string; requestId: string; projectId: string; dueCount: number; pending: File[]; unsure: File[];
  link: "none" | "linked" | "refused" | "unknown" | "elsewhere"; tried: boolean; linked: string; linkNote: string; linkText: string; already: boolean; attempt: HubSpotLinkAttempt | null;
  version: number; linkId?: string; autoTicket?: boolean };
/** How one upload ended, read as the upload panel reads it (Codex reviews 3–4, M06). `ok` only with a receipt that names
 * the stored document by an ID. `unsure` where it may have been stored: a success without such a receipt, the upload
 * service's own "not confirmed" (UPLOAD_UNCONFIRMED, whatever its status), or no answer at all. `failed`: the server
 * answered that it was not stored, a refusal or one of its own failures; as before this round, that one is sent again by
 * the form's own button (tests/pm-prototype-ui.test.mjs keeps that rule for a 503). */
async function uploadDocument(file: File, requestId: string): Promise<"ok" | "failed" | "unsure"> {
  const body = new FormData();
  body.set("file", file);
  body.set("requestId", requestId);
  let response: Response;
  try { response = await uploadWithFeedback("/api/request-documents", { method: "POST", body }, file); }
  catch { return "unsure"; }
  // Read as the upload panel reads it (uploadOutcome); only a failure the server answered stays a failure here.
  const outcome = uploadOutcome(response, await response.clone().json().catch(() => null) as { ok?: unknown; id?: unknown; code?: unknown } | null);
  return outcome === "completed" ? "ok" : outcome === "unconfirmed" ? "unsure" : "failed";
}

export default function UnifiedProjectCreateDialog({ locale, clients, ownerName, mutate, onClose, onCreated, hubspot, announce, refresh }: Props) {
  const t = (zh: string, en: string) => locale === "zh" ? zh : en;
  const [clientId, setClientId] = useState("");
  const [videos, setVideos] = useState(() => [newVideoPlan()]);
  const [files, setFiles] = useState<File[]>([]);
  const [deferred, setDeferred] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const link = useHubSpotLinkChoice(), choice = link.choice, setChoice = link.set;
  const linking = hubspot?.sharedBinding === true;
  const active = useRef(true), lock = useRef(false);
  const [signIn] = useState(hubspotSignInMark);
  const same = () => hubspotSignInMark() === signIn;
  /** The receipt as it is now, for what runs after the form is gone; `closed`: the PM closed the form, or it finished. */
  const latest = useRef<Receipt | null>(null), closed = useRef(false), left = useRef<() => void>(() => {});
  const unlinked = t("项目已创建，尚未关联 HubSpot 项目。", "Project created, not linked to a HubSpot project.");
  const names = (list: File[]) => list.map(file => file.name).join(locale === "zh" ? "、" : ", ");
  /** What became of the documents, when not all of them are known to be uploaded. */
  const uploadNote = (failed: number, unsure: File[] = []) => {
    if (!failed && !unsure.length) return "";
    const done = files.length - failed - unsure.length;
    return t(`已上传 ${done} 份文档`, `${done} documents uploaded`) + (failed ? t(`，${failed} 份上传失败`, `, ${failed} failed`) : "")
      + (unsure.length ? t(`，${unsure.length} 份上传结果未确认：${names(unsure)}。请先在项目的需求文档中核对，勿直接重复上传。`,
        `, ${unsure.length} not confirmed: ${names(unsure)}. Check the project's requirement documents before uploading again.`) : t("。", "."));
  };
  /** The receipt is the submission's own; the form shows it only while the form is there. */
  const show = (made: Receipt) => { latest.current = made; if (active.current) setReceipt(made); return made; };
  /** How the link stands, in one sentence that says no more than is known. */
  const linkLine = (made: Receipt) => made.link === "linked" ? made.linkNote ? t(`项目已创建。${made.linkNote}`, `Project created. ${made.linkNote}`)
      : t(`项目已创建，并已关联到 HubSpot 项目「${made.linked}」。`, `Project created and linked to the HubSpot project "${made.linked}".`)
    : made.link === "refused" ? t(`项目已创建，但尚未关联到 HubSpot 项目。${made.linkText}`, `The project is created but not linked to a HubSpot project yet. ${made.linkText}`)
    : made.link === "unknown" || made.link === "elsewhere" ? t(`项目已创建。${made.linkText}`, `Project created. ${made.linkText}`)
    : made.tried ? unlinked : t("项目已创建。", "Project created.");
  /** Where the PM goes on from, when the form is no longer there. */
  const onward = (made: Receipt) => made.link === "refused" ? t("可在项目列表中选择「更多 → 编辑项目」重新关联。", ' In the project list, select “More → Edit project” to link it.')
    // Not known: the server keeps the attempt, and the project's edit form settles it (design §6.5). The list alone cannot
    // say it ended.
    : made.link === "unknown" ? !made.attempt ? t("请在项目列表查看。", " See the project list.")
      : t("请在项目列表中选择「更多 → 编辑项目 → 重新核对」。", ' In the project list, select “More → Edit project → Check again”.')
    : made.link === "elsewhere" ? t("请在项目列表查看。", " See the project list.")
    : made.link === "none" && made.tried ? t("可在项目列表中选择「更多 → 编辑项目」关联。", ' In the project list, select “More → Edit project” to link it.') : "";
  const settled = (made: Receipt) => (made.link === "linked" && !made.linkNote) || (made.link === "none" && !made.tried);
  /** The form is gone: everything that was done, and what is still to do, said once through the page. */
  const tell = async (made: Receipt) => {
    if (!same()) return;
    if (made.tried && made.link !== "unknown" && made.link !== "none" &&
      !await linkNoticeCurrent(made.projectId, made.version, made.link, made.linkId ?? "", made.autoTicket)) {
      // The creation and its documents still matter when this link is no longer current.
      made = { ...made, link: "none", tried: false };
    }
    if (!same()) return;
    const documents = (made.pending.length ? t(`${made.pending.length} 份需求文档未能上传：${names(made.pending)}。请重新上传。`, ` ${made.pending.length} requirement ${made.pending.length === 1 ? "document was" : "documents were"} not uploaded: ${names(made.pending)}. Upload ${made.pending.length === 1 ? "it" : "them"} again.`) : "")
      + (made.unsure.length ? t(`${made.unsure.length} 份需求文档的上传结果未确认：${names(made.unsure)}。请先在项目的需求文档中核对，勿直接重复上传。`,
        ` The upload of ${made.unsure.length} requirement ${made.unsure.length === 1 ? "document" : "documents"} is not confirmed: ${names(made.unsure)}. Check the project's requirement documents before uploading again.`) : "");
    // A link that is not known is told without its HubSpot Project (design §6.5, D05): by the time the page says it, the
    // project may be being linked to another one.
    const line = made.link === "unknown" ? t(`项目「${made.name}」已创建，关联结果未确认。`, `The project "${made.name}" is created; whether it is linked is not known.`) : linkLine(made);
    announce?.(line + onward(made) + documents, settled(made) && !made.pending.length && !made.unsure.length ? "success" : "error");
    refresh?.();
  };
  // Taken away while it was showing a link that is not made or documents that were not uploaded: the page says so. Not
  // when the PM closed it, and not while a submission is running (that one reports when it ends).
  useEffect(() => {
    left.current = () => {
      const made = latest.current;
      if (!closed.current && !lock.current && linking && made && made.tried && (made.link !== "linked" || made.pending.length || made.unsure.length)) tell(made);
    };
  });
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; left.current(); }; }, []);
  const finish = (message: string) => { closed.current = true; onCreated(message); };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (lock.current || !same()) return;
    const form = new FormData(event.currentTarget);
    const planned = deferred ? [] : videos;
    const issue = receipt || deferred ? "" : planned.length ? videoPlanIssue(planned) : "incomplete";
    if (issue) {
      setError(videoPlanIssueText(issue, locale));
      return;
    }
    lock.current = true;
    setSaving(true);
    setError("");
    // With a HubSpot Project to link, the steps go on after the form is taken away and report through the page.
    // Otherwise, as before this field existed, a form that is gone does nothing more.
    const carry = Boolean(linking && announce && (choice || receipt?.tried));
    const gone = () => !active.current;
    // What goes on without the form goes on for the sign-in that submitted it, and stops when that is no longer the one.
    // A page that came back and was signed in again keeps its proof and is another sign-in all the same (Codex review 7).
    const on = () => same() && (!gone() || carry);
    const name = String(form.get("name")).trim();
    let made = receipt, again: HubSpotLinkChoice | null | undefined;
    // Looking again at a link that is not known only settles the link: no document is sent by it (Codex review 3, M01).
    const checkOnly = receipt?.link === "unknown";
    // The documents that were not confirmed have been read by the PM on an earlier pass.
    const unsureRead = Boolean(receipt?.unsure.length);
    try {
      if (!made) {
        let result: Row | null;
        try {
          result = await mutate("project.create", {
            clientId, name, dueDate: String(form.get("dueDate")),
            requirements: String(form.get("requirements")).trim(), priority: String(form.get("priority")),
            planningOnly: String(deferred), videos: JSON.stringify(serializeVideoPlans(planned)),
            languages: JSON.stringify([...new Set(flattenVideoPlans(planned).flatMap(video => video.languages))]),
          });
        } catch (cause) {
          if (!same()) return;
          const message = cause instanceof Error ? cause.message : t("提交失败，请重试。", "Submission failed. Please retry.");
          if (!gone()) setError(message);
          else if (on()) {
            // The form is gone and nothing else says how the creation ended (the page leaves that to the form). Only a
            // refusal says that nothing was created: a 4xx answer, unless the server itself says it does not know
            // (SUBMISSION_UNCONFIRMED, whatever its status). No answer, or a failure of the server or of what stands
            // before it, leaves the creation unknown (Codex review 3, N03).
            const { status, code } = (cause ?? {}) as { status?: unknown; code?: unknown };
            announce?.(typeof status === "number" && status >= 400 && status < 500 && code !== "SUBMISSION_UNCONFIRMED"
              ? t(`项目「${name}」未能创建：${message}所选的 HubSpot 项目未关联，需求文档未上传。`, `The project "${name}" was not created: ${message} The HubSpot project was not linked and no document was uploaded.`)
              : t(`项目「${name}」的创建结果尚未确认。请先在项目列表核对是否已创建，勿重复提交；所选的 HubSpot 项目尚未关联，需求文档尚未上传。`,
                `It is not known whether the project "${name}" was created. Check the project list before submitting again; the HubSpot project is not linked and no document was uploaded.`), "error");
            refresh?.();
          }
          return;
        }
        // No result and no error: the sign-in ended, and the page deals with that.
        if (!on()) return;
        if (!result) { if (!gone()) setError(t("请核对项目列表和提交提示后再重试。", "Check the project list and submission message before retrying.")); return; }
        // From here on the project exists: whatever fails below, a retry starts from this record.
        made = show({ name, requestId: String(result.requestId || ""), projectId: String(result.projectId || ""), dueCount: Array.isArray(result.languageIds) ? result.languageIds.length : 0,
          pending: files, unsure: [], link: "none", tried: false, linked: "", linkNote: "", linkText: "", already: false, attempt: null, version: 0 });
      }
      // R1.4: the link is a second step. When it fails the project stays, unlinked, and only the link is tried again.
      // An attempt that ended unknown is settled (or, where nothing was sent, read), not sent again. Whatever happens
      // here, the documents of a new submission are still uploaded.
      if (linking && choice && made.projectId && made.link !== "linked" && made.link !== "elsewhere") {
        let outcome: HubSpotLinkOutcome;
        try {
          outcome = made.link === "unknown" ? await recheckHubSpotLink(choice, made.projectId, locale, made.attempt, made.already)
            : await linkProjectToHubSpot(choice, clientId, made.projectId, made.dueCount, locale, on, made.version, on);
        } catch { outcome = { ok: false, state: "unknown", text: hubspotLinkUnknownText(choice, locale), ...(made.attempt ? { attempt: made.attempt } : {}) }; }
        if (!on()) return;
        // The project's version this attempt made, for the next one (design §6.5).
        made = { ...made, version: Math.max(made.version, outcome.version ?? 0), linkId: choice.candidate.id, autoTicket: outcome.ok ? outcome.autoTicket : undefined };
        // A newer attempt of the project, or another sign-in: how this one ended is not this form's to tell.
        made = outcome.superseded ? { ...made, tried: false, link: "none", linkText: "", linkNote: "", already: false, attempt: null } : outcome.ok ? { ...made, tried: true, link: "linked", linked: choice.candidate.name || `#${choice.candidate.externalProjectId}`, linkNote: outcome.autoTicketNote ?? "", linkText: "", already: false, attempt: null }
          : { ...made, tried: true, link: outcome.state, linkText: outcome.text, already: Boolean(outcome.already), attempt: outcome.attempt ?? null, ...(outcome.dueCount != null ? { dueCount: outcome.dueCount } : {}) };
        // What is to be confirmed again (a company, a first link) is put back in the field once the documents are done:
        // nothing can be confirmed or dropped while this submission is still running.
        if (outcome.superseded) again = null;
        else if (!outcome.ok) again = outcome.choice;
        latest.current = made;
      } else if (made.link === "refused" && !choice) made = { ...made, link: "none", linkText: "" };
      const failed: File[] = checkOnly ? [...made.pending] : [], unsure: File[] = [];
      for (const file of checkOnly ? [] : made.pending) {
        if (!on()) return;
        const ended = made.requestId ? await uploadDocument(file, made.requestId) : "failed";
        if (ended === "failed") failed.push(file); else if (ended === "unsure") unsure.push(file);
      }
      if (!on()) return;
      made = show({ ...made, pending: failed, unsure: [...made.unsure, ...unsure] });
      if (gone()) { tell(made); return; }
      if (again !== undefined) setChoice(again);
      const plain = t("项目已创建。", "Project created."), created = linkLine(made);
      // Where a document is not confirmed, that is said in place of "all uploaded".
      const uploaded = made.unsure.length ? (locale === "zh" ? "" : " ") + uploadNote(0, made.unsure) : files.length ? t(`${files.length} 份文档已上传。`, ` ${files.length} documents uploaded.`) : "";
      if (made.link === "refused" || made.link === "unknown" || failed.length || unsure.length || (made.unsure.length && !unsureRead)) {
        setError([created + (made.link === "unknown" ? t("请点击「重新核对」。", ' Use "Check again".') : made.link === "elsewhere" ? onward(made) : ""), uploadNote(failed.length, made.unsure)].filter(Boolean).join(locale === "zh" ? "" : " "));
      } else if ((made.link === "elsewhere" || made.linkNote) && announce) {
        // Linked with a setting that is not as chosen, or linked to another Project than the chosen one: that stays on
        // the page until it is read, not in a passing note.
        closed.current = true;
        announce(created + onward(made) + uploaded, "error");
        onClose();
      } else if (!files.length) finish(created + onward(made));
      else finish(created === plain && !made.unsure.length ? t(`项目已创建，${files.length} 份文档已上传。`, `Project created with ${files.length} documents uploaded.`) : created + onward(made) + uploaded);
    } catch (cause) {
      if (!same()) return;
      const message = cause instanceof Error ? cause.message : t("提交失败，请重试。", "Submission failed. Please retry.");
      if (!gone()) setError(message);
      // Gone, with the project created: what is known is still said.
      else if (on() && latest.current) tell(latest.current);
    } finally { lock.current = false; if (active.current) setSaving(false); }
  };
  const client = clients.find(row => row.id === clientId);
  // The project exists and the link it was to get is neither made nor dropped: the field moves to the last step.
  const linkOpen = Boolean(receipt && receipt.tried && receipt.link !== "linked" && receipt.link !== "elsewhere");
  /** Not known whether the link was made: it is looked at again before anything else is chosen or dropped. */
  const checking = linkOpen && receipt?.link === "unknown";
  /** Clearing the choice after a failed link leaves the search box, to choose another Project or to finish without one. */
  const hubspotField = linking && <HubSpotProjectField locale={locale} clientId={clientId} clientName={String(client?.name ?? "")} value={choice} cleared={link.cleared} disabled={saving || checking}
    retry={checking ? "check" : linkOpen} dueCount={receipt ? receipt.dueCount : null}
    onChange={next => {
      setChoice(next);
      if (!next && receipt?.link === "refused") { show({ ...receipt, link: "none", linkText: "" }); setError([unlinked, uploadNote(receipt.pending.length, receipt.unsure)].filter(Boolean).join(locale === "zh" ? "" : " ")); }
    }} />;
  /** Leave the project unlinked: it is created, and the list shows it as not linked. Failed documents are still retried.
   * Not while it is unknown whether the link was made: "not linked" would then be a guess. */
  const dropLink = () => {
    if (saving || !receipt || checking) return;
    if (!receipt.pending.length) { finish(unlinked + (receipt.unsure.length ? (locale === "zh" ? "" : " ") + uploadNote(0, receipt.unsure) : "")); return; }
    setChoice(null); show({ ...receipt, link: "none", linkText: "" });
    setError([unlinked, uploadNote(receipt.pending.length, receipt.unsure)].join(locale === "zh" ? "" : " "));
  };
  return <ProjectFormDialog locale={locale} title={t("新增项目", "Create project")} saving={saving} onSubmit={submit}
    retryLabel={checking ? t("重新核对", "Check again") : linkOpen && choice ? t("重新关联", "Link again") : (linkOpen || receipt?.unsure.length) && !receipt?.pending.length ? t("完成", "Finish") : undefined}
    onClose={() => {
      // Closed by the PM while the link is not known: where it is settled is said once (Codex review 5, F02). Not while a
      // submission runs (it says how it ended), and not for a link the PM chose to leave.
      const made = latest.current;
      if (linking && made?.link === "unknown" && !lock.current) tell(made);
      closed.current = true; onClose();
    }} submitted={Boolean(receipt)} showVideoHelp={!deferred} externalValue={JSON.stringify([videos, deferred, files.map(f => [f.name, f.size, f.lastModified]), choice?.candidate.id ?? ""])}
    basic={<>
      <label><span>{t("客户", "Customer")} *</span><SelectControl locale={locale} required name="clientId" value={clientId} onChange={e => { if (e.target.value !== clientId) link.customerChanged(); setClientId(e.target.value); }}>
        <option value="">{t("请选择客户", "Choose a customer")}</option>{clients.filter(c => c.status !== "Disabled").map(c => <option key={String(c.id)} value={String(c.id)}>{String(c.name)}</option>)}
      </SelectControl></label>
      <label><span>{t("项目名称", "Project name")} *</span><input name="name" required maxLength={80} /></label>
      <label><span>{t("截止日期", "Deadline")} *</span><input type="date" name="dueDate" min={new Date().toISOString().slice(0, 10)} required /></label>
      {/* Display only: no name, so it is never part of the submitted form. */}
      <label className="project-form-owner"><span>{t("负责销售", "Sales owner")}</span>
        <input readOnly aria-readonly="true" autoComplete="off" value={client ? ownerName(client.owner_email) || String(client.owner_email ?? "") : ""}
          placeholder={t("选择客户后显示", "Select a customer first")} />
        <small>{t("沿用该客户已指定的负责销售。", "Uses the sales owner already assigned to this customer.")}</small></label>
      {!receipt && hubspotField}
      <label><span>{t("项目优先级", "Project priority")}</span><SelectControl locale={locale} name="priority" defaultValue="standard">
        <option value="standard">{t("普通", "Normal")}</option><option value="high">{t("高", "High")}</option><option value="urgent">{t("紧急", "Urgent")}</option>
      </SelectControl></label>
    </>}
    requirements={<>
      <label className="full-field"><span>{t("项目需求概要", "Requirement overview")} *</span><textarea name="requirements" rows={4} required /></label>
      <div className="full-field request-document-field"><strong>{t("完整需求文档（可选）", "Full requirement documents (optional)")}</strong>
        <RequestDocumentPicker locale={locale} files={files} onFiles={setFiles} disabled={saving} accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt,.md,.csv,.json,.png,.jpg,.jpeg" /></div>
    </>}
    planning={<>
      {!receipt && <><label className="full-field project-planning-toggle"><input type="checkbox" checked={deferred} onChange={e => { setDeferred(e.target.checked); setError(""); }} />
        {t("暂不拆分视频（先建项目，后续在项目内添加）", "Plan videos later (create the project and add videos afterwards)")}</label>
        {!deferred && <VideoPlanEditor locale={locale} initialLanguages={[]} videos={videos} onChange={setVideos} />}</>}
      {error && <div className="full-field field-error" role="alert">{error}{receipt && receipt.pending.length > 0 && <ul>{receipt.pending.map((file, i) => <li key={i}>{file.name}</li>)}</ul>}</div>}
      {linkOpen && <>{hubspotField}
        {choice && !checking && <div className="full-field hs-pl-actions"><button type="button" className="secondary-button" disabled={saving} onClick={dropLink}>
          {receipt?.pending.length ? t("暂不关联", "Do not link") : t("暂不关联，完成", "Finish without linking")}</button></div>}</>}
    </>} />;
}
