"use client";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { uploadWithFeedback } from "../lib/upload-activity";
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
};

export default function UnifiedProjectCreateDialog({ locale, clients, ownerName, mutate, onClose, onCreated }: Props) {
  const t = (zh: string, en: string) => locale === "zh" ? zh : en;
  const [clientId, setClientId] = useState("");
  const [videos, setVideos] = useState(() => [newVideoPlan()]);
  const [files, setFiles] = useState<File[]>([]);
  const [deferred, setDeferred] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<{ requestId: string; pending: File[] } | null>(null);
  const active = useRef(true), lock = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (lock.current) return;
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
    try {
      let requestId = receipt?.requestId;
      if (!receipt) {
        const result = await mutate("project.create", {
          clientId, name: String(form.get("name")).trim(), dueDate: String(form.get("dueDate")),
          requirements: String(form.get("requirements")).trim(), priority: String(form.get("priority")),
          planningOnly: String(deferred), videos: JSON.stringify(serializeVideoPlans(planned)),
          languages: JSON.stringify([...new Set(flattenVideoPlans(planned).flatMap(video => video.languages))]),
        });
        if (!active.current) return;
        if (!result) { setError(t("请核对项目列表和提交提示后再重试。", "Check the project list and submission message before retrying.")); return; }
        requestId = String(result.requestId || "");
      }
      const failed: File[] = [];
      for (const file of receipt?.pending ?? files) {
        if (!active.current) return;
        const body = new FormData();
        body.set("file", file);
        body.set("requestId", requestId || "");
        try {
          if (!requestId || !(await uploadWithFeedback("/api/request-documents", { method: "POST", body }, file)).ok) failed.push(file);
        } catch { failed.push(file); }
      }
      if (!active.current) return;
      if (failed.length) {
        setReceipt({ requestId: requestId || "", pending: failed });
        setError(t(`项目已创建。已上传 ${files.length - failed.length} 份文档，${failed.length} 份上传失败。`, `Project created. ${files.length - failed.length} documents uploaded, ${failed.length} failed.`));
      } else {
        onCreated(files.length ? t(`项目已创建，${files.length} 份文档已上传。`, `Project created with ${files.length} documents uploaded.`) : t("项目已创建。", "Project created."));
      }
    } catch (cause) {
      if (active.current) setError(cause instanceof Error ? cause.message : t("提交失败，请重试。", "Submission failed. Please retry."));
    } finally { lock.current = false; if (active.current) setSaving(false); }
  };
  const client = clients.find(row => row.id === clientId);
  return <ProjectFormDialog locale={locale} title={t("新增项目", "Create project")} saving={saving} onSubmit={submit}
    onClose={onClose} submitted={Boolean(receipt)} showVideoHelp={!deferred} externalValue={JSON.stringify([videos, deferred, files.map(f => [f.name, f.size, f.lastModified])])}
    basic={<>
      <label><span>{t("客户", "Customer")} *</span><SelectControl locale={locale} required name="clientId" value={clientId} onChange={e => setClientId(e.target.value)}>
        <option value="">{t("请选择客户", "Choose a customer")}</option>{clients.filter(c => c.status !== "Disabled").map(c => <option key={String(c.id)} value={String(c.id)}>{String(c.name)}</option>)}
      </SelectControl></label>
      <label><span>{t("项目名称", "Project name")} *</span><input name="name" required maxLength={80} /></label>
      <label><span>{t("截止日期", "Deadline")} *</span><input type="date" name="dueDate" min={new Date().toISOString().slice(0, 10)} required /></label>
      {/* Display only: no name, so it is never part of the submitted form. */}
      <label className="project-form-owner"><span>{t("负责销售", "Sales owner")}</span>
        <input readOnly aria-readonly="true" autoComplete="off" value={client ? ownerName(client.owner_email) || String(client.owner_email ?? "") : ""}
          placeholder={t("选择客户后显示", "Select a customer first")} />
        <small>{t("沿用该客户已指定的负责销售。", "Uses the sales owner already assigned to this customer.")}</small></label>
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
      {error && <div className="full-field field-error" role="alert">{error}{receipt && <ul>{receipt.pending.map((file, i) => <li key={i}>{file.name}</li>)}</ul>}</div>}
    </>} />;
}
