"use client";
import { FileDataBoundary, FileReadNotice, PlatformFilesContext, useFileRead } from "./PlatformFileData";
import { assignmentRoles, reconcileAssignments } from "../lib/assignment-review";
import { personWorkload, workloadDefinition, workloadGroupLabel, workloadText } from "../lib/team-directory";
import type { AssignmentRole } from "../lib/assignment-request";
import {FileVideo, FileAudio, FileDocument, FileImage} from "./DirectFileMedia";
import DeseretProductionPanel from "./DeseretProductionPanel";
import { VideoAspect } from "./VideoAspect";

import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type FormEvent } from "react";
import UploadDropzone from "./UploadDropzone";
import {directTransferEnabled} from "../lib/direct-upload-client";
import {uploadSizeError,uploadSizeLabel} from "../lib/upload-policy";
import {useUploadLimit} from "./useUploadLimit";
import UploadQueue from "./UploadQueue";
import {uploadWithFeedback} from "../lib/upload-activity";
import {ProjectProductionFlow} from "./ProductionFlow";
import SelectControl from "./SelectControl";
import TaskReviewPanel from "./TaskReviewPanel";
import DataList, { DataListTable } from "./DataList";
import RowMenu from "./RowMenu";
import PermanentBusinessDeleteDialog from "./PermanentBusinessDeleteDialog";
import PendingBusinessDeletionButton from "./PendingBusinessDeletionButton";
import ProjectDeadlineSync from "./ProjectDeadlineSync";
import { projectDeadlineSnapshot, type ProjectDeadlineSnapshot } from "../lib/project-date-sync";
import { SearchIcon } from "./ControlIcons";
import { languageLabel, languageLabels } from "../lib/business-locale";
import { groupDailyReports, reportDay } from "../lib/daily-reports";
import { useDraftRisk } from "./useLocalDraft";
import { workspaceFetch } from "../lib/tab-session";
import { makeTextWorkbook } from "../lib/text-workbook";
import type { DeseretWorkspace } from "../lib/deseret-workspace";
import UnifiedProjectCreateDialog from "./UnifiedProjectCreateDialog";
import { HubSpotProjectsWorkspace } from "./HubSpotProjectsWorkspace";
import { HubSpotProjectLinkEditor } from "./HubSpotProjectLinking";
import { reworkReasons, reworkReasonZh, type HubSpotPlatformSummary } from "../lib/hubspot-contract";
import { HUBSPOT_FILTER_UNLINKED, hubspotProjectFilterOptions, hubspotProjectLinkFor, hubspotProjectSearchText, matchesHubSpotProjectFilter } from "../lib/hubspot-project-links";
import { VideoSpecRows, newVideoSpec, type VideoSpecDraft } from "./VideoPlanEditor";
import { duplicateVideoSpecs, expandVideoSpecs, videoAspectRatios } from "../lib/video-specs";
import { editableDirectRequest } from "../lib/intake-queue";
import { publisherReviewStatus, projectStatusLabel, projectStatusTone } from "../lib/project-status";
import { overviewFilterLabel, overviewProjectIds, parseOverviewFilter, portfolioOverview, shanghaiDay, taskProgressStage, type OverviewFilter } from "../lib/project-progress";

type Row = Record<string, unknown>;
type Locale = "zh" | "en";
type Platform = {
  account: { email: string; name: string; access: string }; permissions: Record<string, boolean>;
  projects: Row[]; clients: Row[]; videos: Row[]; languages: Row[]; team: Row[];
  checkpoints: Row[]; checkpointFiles: Row[]; assignmentHistory: Row[]; handovers: Row[];
  fileRecords: Row[]; fileVersions: Row[]; folders: Row[]; audit: Row[]; workflowStatuses: string[];
  projectFinalSubmissions?: Row[];
  customerFeedback?: Row[];
  /** Quality rounds: the dashboard's weekly approval and revision figures are counted from them. */
  quality?: Row[];
  projectRequests?: Row[];
  /** The workbench's HubSpot summary: which projects are linked to which HubSpot Project (rename hint, list, edit form). */
  hubspot?: HubSpotPlatformSummary | null;
};
type Mutation = (action: string, payload: Record<string, string>) => Promise<Row | null>;

function pendingCustomerRevision(data: Platform, task: Row): Row | undefined {
  const project = data.projects.find(row => row.id === task.project_id);
  if (data.account.access !== "project" || !data.permissions["projects.manage"] ||
      project?.project_owner_email !== data.account.email || task.status !== "待最终确认") return;
  return data.customerFeedback?.find(row => row.language_project_id === task.id &&
    row.project_id === task.project_id && row.status === "Pending PM review");
}

export function CustomerRevisionReview({ feedback, task, locale, mutate }: { feedback: Row; task: Row; locale: Locale; mutate: Mutation }) {
  const active = useActiveMaintenanceDialog();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [result, setResult] = useState("");
  const t = (zh: string, en: string) => locale === "zh" ? zh : en;
  const [reasons,setReasons]=useState<string[]>([]);
  const round=Number(task.rework_count ?? 0)+1;
  const resolve = async (outcome: "request_details" | "assign_revision") => {
    if (!active.current || lock.current || result || (outcome === "assign_revision" && !task.editor_email)) return;
    if (outcome==="assign_revision" && !reasons.length) {
      setError(t("请至少选择一个返修原因。","Select at least one rework reason."));
      return;
    }
    lock.current = true; setBusy(true); setError("");
    try {
      const saved = await mutate("project.customer_feedback.resolve", { feedbackId: str(feedback.id), outcome, expectedRevision:str(task.revision),
        ...(outcome==="assign_revision" ? {reworkReasons:reasons.join(";")} : {}) });
      if (!active.current) return;
      if (saved) setResult(outcome === "assign_revision" ? t("客户修改任务已下发剪辑师。", "Customer revision assigned to the editor.") : t("已退回销售补充客户意见。", "Returned to sales for more detail."));
      else setError(t("未能完成审核，请刷新核对后重试。", "Review was not completed. Refresh to check and retry."));
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : t("审核失败，请刷新核对。", "Review failed. Refresh to check."));
    } finally {
      lock.current = false;
      if (active.current) setBusy(false);
    }
  };
  return <section className="pm-detail-card" aria-label={t("客户修改意见待确认", "Customer revision needs confirmation")}>
    <h3>{t("客户修改意见待确认", "Customer revision needs confirmation")}</h3>
    <p>{str(feedback.summary)}</p>
    <small>{str(feedback.owner_name)} · {feedback.created_at ? new Date(str(feedback.created_at)).toLocaleString(locale === "zh" ? "zh-CN" : "en-GB", { timeZone: "Asia/Shanghai" }) : "—"}</small>
    {result ? <p role="status">{result}</p> : <>
      <p>{t("确认后下发剪辑师修改；意见不清楚时退回销售补充。", "Confirm to send revisions to the editor, or return to sales for clarification.")}</p>
      <fieldset className="pm-rework-reasons" disabled={busy}>
        <legend>{t("返修原因（至少选择一个）","Rework reasons (select at least one)")}</legend>
        <p className="pm-rework-round">{t(`这是第 ${round} 次返修`,`Rework round ${round}`)}</p>
        <div className="pm-rework-options">{reworkReasons.map(reason=><label key={reason} className="pm-rework-option">
          <input type="checkbox" checked={reasons.includes(reason)} onChange={event=>{
            const checked=event.target.checked;
            setReasons(previous=>checked?[...previous,reason]:previous.filter(item=>item!==reason));
            setError("");
          }}/>
          {t(reworkReasonZh[reason],reason)}
        </label>)}</div>
      </fieldset>
      <div className="pm-actions">
        <button disabled={busy} onClick={() => void resolve("request_details")}>{t("退回销售补充", "Request more detail")}</button>
        <button className="pm-primary" disabled={busy || !task.editor_email} onClick={() => void resolve("assign_revision")}>{t("确认并下发修改", "Confirm and assign revision")}</button>
      </div>
      {!task.editor_email && <small>{t("请先分配剪辑师，再下发修改。", "Assign an editor before sending revisions.")}</small>}
    </>}
    {error && <InlineError message={error}/>}
  </section>;
}
type Config = { type: "project"; project: Row; video?: never; task?: never } | { type: "video" | "language"; project?: Row; video?: Row; task?: Row };
const str = (value: unknown) => String(value ?? "");
const dueDate = (value: unknown) => {
  const date = str(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : "";
};
const closed = (task: Row) => ["已交付", "已归档", "已终止"].includes(str(task.status));
// 2026-12-20 (Louie): a language version counts as done once it passes quality review, the same as the dashboard
// (lib/project-progress); terminated versions are not counted.
const productionDone = (task: Row) => taskProgressStage(task) === "approved";
const counted = (tasks: Row[]) => tasks.filter(task => taskProgressStage(task) !== "terminated");
const visibleStatus = projectStatusLabel;
const projectStatus = (project: Row) => visibleStatus(project.workflow_status || project.status);
const publisherStatus = (project: Row) => {
  if (project.source_system !== "deseret_book" || closed(project) || project.status === "已暂停") return "";
  const status = projectStatus(project);
  const review = publisherReviewStatus(project.source_system, status, project.deseret_stage);
  if (review) return review;
  if (project.deseret_intake === "pending") return "待受理";
  if (project.deseret_intake === "needsSupplement") return "待出版社补充";
  return "";
};
const stageNames: Record<string, [string, string]> = {
  intake: ["项目受理", "Intake"], production: ["分镜制作", "Scene production"],
  storyboard_review: ["出版社审阅分镜", "Publisher scene review"], revision: ["待分派返修", "Awaiting revision assignment"],
  final_production: ["成片制作", "Final production"], final_review: ["出版社终审", "Publisher final review"],
  delivery: ["交付", "Delivery"], archived: ["已归档", "Archived"],
};
const languageCodes = languageLabels.map(([code]) => code as string);
type ProjectTab = "tasks" | "publisher";
function projectDetailUrl(projectId: string) {
  if (!projectId || typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  return url.pathname.replace(/\/$/, "") === `/projects/${encodeURIComponent(projectId)}` ? url : null;
}
function subscribeProjectTab(update: () => void) {
  window.addEventListener("popstate", update);
  window.addEventListener("pm-project-tab", update);
  return () => {
    window.removeEventListener("popstate", update);
    window.removeEventListener("pm-project-tab", update);
  };
}

const statusEnglish: Record<string, string> = { "进行中":"In progress", "待制作":"Ready for production", "待补充资料":"Awaiting materials", "待出版社审核":"Awaiting publisher review", "待分派返修":"Awaiting revision assignment", "返修中":"Revision in progress", "待受理":"Awaiting intake", "待出版社补充":"Awaiting publisher materials", "待分配":"Unassigned", "制作中":"In production", "待质检":"In review", "质检驳回":"Changes requested", "客户要求修改":"Customer revisions", "待客户预览":"Customer preview", "待最终确认":"Customer confirmation", "已交付":"Delivered", "已归档":"Archived", "已暂停":"Paused", "已终止":"Terminated" };
function Status({ value, locale }: { value: string; locale: Locale }) {
  const status = visibleStatus(value);
  const tone = projectStatusTone(status) || "neutral";
  return <span className={`pm-status pm-status-${tone}`}>{locale === "zh" ? status : statusEnglish[status] || status}</span>;
}
function Progress({ value, locale }: { value: unknown; locale: Locale }) {
  const available = value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
  const percent = Math.max(0, Math.min(100, Number(value) || 0));
  return <span className="pm-progress"><b>{available ? `${percent}%` : locale === "zh" ? "未填报" : "Not reported"}</b><span><i style={{ width: `${percent}%` }} /></span></span>;
}
function InlineError({ message }: { message: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { ref.current?.scrollIntoView?.({ block: "nearest" }); }, [message]);
  return <p ref={ref} className="pm-danger" role="alert">{message}</p>;
}
function useActiveMaintenanceDialog() {
  const active = useRef(true);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  return active;
}
export function ProjectModal({ title, children, footer, onClose, wide = false, busy = false, className = "" }: { title: string; children: ReactNode; footer?: ReactNode; onClose: () => void; wide?: boolean; busy?: boolean; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { const node = ref.current, trigger = document.activeElement; node?.showModal(); return () => { node?.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true }); }; }, []);
  return <dialog ref={ref} className={`pm-modal pm-workspace${wide ? " pm-modal-wide" : ""} ${className}`} aria-labelledby={id} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="pm-modal-head"><h2 id={id}>{title}</h2><button type="button" className="pm-close" aria-label="Close / 关闭" disabled={busy} onClick={onClose}>×</button></header>
    <div className="pm-modal-body">{children}</div>
    <footer className="pm-modal-foot">{footer}</footer>
  </dialog>;
}
function FileList({ files, locale, renderFile }: { files: Row[]; locale: Locale; renderFile: (file: Row) => ReactNode }) {
  return <div className="pm-files">{files.length ? files.map((file, index) => <div key={str(file.current_version_id || file.file_version_id || file.id) + index}><span>{str(file.display_name || file.original_name)}</span>{renderFile(file)}</div>) : <p className="pm-muted">{locale === "zh" ? "暂无附件" : "No files"}</p>}</div>;
}

export function ProjectFileActions({ file, locale }: { file: Row; locale: Locale }) {
  const [preview,setPreview]=useState(false),[text,setText]=useState(""),[error,setError]=useState("");
  const zh=locale==="zh",name=str(file.display_name||file.original_name),mime=str(file.mime_type),id=str(file.current_version_id||file.file_version_id),url=`/api/files?id=${encodeURIComponent(id)}`;
  const kind=mime.startsWith("image/")?"image":mime.startsWith("video/")?"video":mime.startsWith("audio/")?"audio":mime==="application/pdf"?"pdf":/\.(txt|srt|md|csv|json|vtt)$/i.test(name)?"text":"other";
  useEffect(()=>{
    if(!preview||kind!=="text")return;
    const controller=new AbortController();
    void (async()=>{try{const response=await workspaceFetch(url,{signal:controller.signal});if(!response.ok)throw Error("unavailable");const reader=response.body?.getReader();if(!reader)throw Error("unavailable");const chunks:Uint8Array[]=[];let bytes=0;while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>1024*1024){await reader.cancel();throw Error("large");}chunks.push(value);}const merged=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){merged.set(chunk,offset);offset+=chunk.length;}setText(new TextDecoder().decode(merged));}catch(error){if(!controller.signal.aborted)setError(error instanceof Error&&error.message==="large"?(zh?"文本较大，请下载查看。":"Text is too large to preview. Download it instead."):(zh?"文件不可用或已删除，请刷新核对。":"File unavailable or deleted. Refresh to check."));}})();
    return ()=>controller.abort();
  },[preview,kind,url,zh]);
  if(!id)return <small>{zh?"文件不可用":"Unavailable"}</small>;
  return <div className="pm-file-actions"><button className="pm-link" onClick={()=>{setError("");setText("");setPreview(true);}}>{zh?"查看":"View"}</button><a href={`${url}&download=1`}>{zh?"下载":"Download"}</a>{preview&&<ProjectModal title={name} onClose={()=>setPreview(false)} footer={<><a href={`${url}&download=1`}>{zh?"下载原文件":"Download original"}</a><button onClick={()=>setPreview(false)}>{zh?"关闭预览":"Close preview"}</button></>}>{error?<p role="alert" className="pm-danger">{error}</p>:kind==="text"?<pre className="pm-text-preview">{text|| (zh?"加载中…":"Loading…")}</pre>:kind==="image"?

      <FileImage className="pm-media-preview" alt={name} src={url} onError={()=>setError(zh?"预览失败，请下载查看。":"Preview failed. Download the file.")}/>:kind==="video"?<FileVideo className="pm-media-preview" src={url} controls preload="metadata"><track kind="captions"/></FileVideo>:kind==="audio"?<FileAudio className="pm-media-preview" src={url} controls><track kind="captions"/></FileAudio>:kind==="pdf"?<FileDocument className="pm-document-preview" title={name} src={url} sandbox="allow-same-origin"/>:<p className="pm-empty">{zh?"此格式请下载后使用相应软件查看。":"Download this format and open it with the appropriate application."}</p>}</ProjectModal>}</div>;
}

export interface PMListLocation {
  initialClientId: string; search: string; query: string; owner: string; client: string;
  status: string; priority: string; from: string; to: string; sort: string; signal: string; page: number; projectsSelected: string[];
  /** Many-to-one Spec §11.5: "" (all), the ID of a HubSpot Project link, or the "not linked" value. */
  hubspotProject?: string;
  /** The dashboard card the list was opened from, kept while a project is open so 「返回」 restores it. */
  overview?: OverviewFilter | null;
}

export default function ProjectManagementWorkspace({ platform: data, listLocation, onListLocation, locale, selectedProjectId = "", selectedLanguageId = "", initialClientId = "", search = "", onOpen, onBack, onProjectDeleted, mutate, toast, renderFile, projectWorkflow, refreshPlatform, projectExtras, taskTickets, listSection = "projects", onListSection, hubspotQuery = "", onHubSpotLocation, intakeQueue, onOpenDirectBrief, overviewQuery = "" }: {
  listLocation?: PMListLocation | null; onListLocation?: (location: PMListLocation) => void;
  /** Optional project-level panel (for example the HubSpot ticket links). */
  projectExtras?: (project: Row) => ReactNode;
  /** 2026-12-18 (layout B): the HubSpot Ticket of each language version, or null for a project without a HubSpot link. */
  taskTickets?: (project: Row) => ((task: Row) => ReactNode) | null;
  /** List-page sections (TECH_SPEC §7.1): project list and request intake. The URL owns the active section. */
  listSection?: "projects" | "intake" | "hubspot"; onListSection?: (section: "projects" | "intake" | "hubspot") => void;
  hubspotQuery?: string; onHubSpotLocation?: (query: Record<string,string>) => void;
  /** Request intake queue; present only for PMs with projects.manage. `count` = requests awaiting intake. */
  intakeQueue?: { count: number; render: () => ReactNode };
  /** Opens the pm_direct brief of a PM-created project (upload original documents, AI extraction) before assignment (D-IA-3). */
  onOpenDirectBrief?: (requestId: string) => void;
  /** The query of a link from a dashboard card (overview, period, asof): the list shows exactly that card's projects. */
  overviewQuery?: string;
  platform: Platform; refreshPlatform: () => Promise<Platform>; locale: Locale; projectWorkflow?: ReactNode; selectedProjectId?: string; selectedLanguageId?: string; initialClientId?: string; search?: string;
  onOpen: (id: string) => void; onBack: () => void; onProjectDeleted?: (ids?: readonly string[]) => void; mutate: Mutation; toast: (message: string, kind?: "success" | "error") => void; renderFile: (file: Row) => ReactNode;
}) {
  const zh = locale === "zh", t = (a: string, b: string) => zh ? a : b;
  // A dashboard card opens the list on its own projects only: the filters left from an earlier visit do not apply.
  const [arrivedOverview] = useState(() => parseOverviewFilter(overviewQuery, shanghaiDay()));
  const saved = !arrivedOverview && listLocation?.search === search && listLocation.initialClientId === initialClientId ? listLocation : null;
  const [overviewFilter, setOverviewFilter] = useState<OverviewFilter | null>(arrivedOverview ?? saved?.overview ?? null);
  // The same calculation as the dashboard card, on the same data and day, so the list count equals the card.
  const overviewData = useMemo(() => overviewFilter ? portfolioOverview(data.projects, data.languages, data.quality ?? [], data.customerFeedback ?? [], overviewFilter.asOf) : null,
    [overviewFilter, data.projects, data.languages, data.quality, data.customerFeedback]);
  const overviewIds = useMemo(() => overviewData && overviewFilter ? overviewProjectIds(overviewData, overviewFilter) : null, [overviewData, overviewFilter]);
  // Deadline and weekly cards count tasks while the list shows their projects: the tag states the card's task count.
  const overviewTasks = !overviewData || !overviewFilter ? null : overviewFilter.kind === "due" ? overviewData.due.find(day => day.day === overviewFilter.date)?.total ?? 0
    : overviewFilter.kind.startsWith("week-") ? (week => week ? (overviewFilter.kind === "week-approved" ? week.approved : week.revisions) : 0)(overviewData.weeks.find(week => week.start === overviewFilter.date)) : null;
  const [query, setQuery] = useState(saved?.query ?? search), [owner, setOwner] = useState(saved?.owner ?? "");
  const [client, setClient] = useState(saved?.client ?? initialClientId), [status, setStatus] = useState(saved?.status ?? "");
  const [priority, setPriority] = useState(saved?.priority ?? ""), [from, setFrom] = useState(saved?.from ?? ""), [to, setTo] = useState(saved?.to ?? "");
  const [sort, setSort] = useState(saved?.sort ?? "due"), [signal, setSignal] = useState(saved?.signal ?? "all"), [page, setPage] = useState(saved?.page ?? 1);
  const [projectsSelected, setProjectsSelected] = useState<string[]>(saved?.projectsSelected ?? []), [tasksSelected, setTasksSelected] = useState<string[]>([]);
  const [hubspotProject, setHubspotProject] = useState(saved?.hubspotProject ?? "");
  // The workspace stays mounted across its sections and browser history: a card link that comes back applies again.
  const [seenOverviewQuery, setSeenOverviewQuery] = useState(overviewQuery);
  if (seenOverviewQuery !== overviewQuery) {
    setSeenOverviewQuery(overviewQuery);
    const next = parseOverviewFilter(overviewQuery, shanghaiDay());
    if (next) { setOverviewFilter(next); setPage(1); setProjectsSelected([]); }
  }
  useEffect(() => {
    if (!selectedProjectId) onListLocation?.({initialClientId, search, query, owner, client, status, priority, from, to, sort, signal, page, projectsSelected, hubspotProject, overview: overviewFilter});
  }, [selectedProjectId, onListLocation, initialClientId, search, query, owner, client, status, priority, from, to, sort, signal, page, projectsSelected, hubspotProject, overviewFilter]);
  // Many-to-one Spec §11.5: the list names each project's HubSpot Project only for an account that may link projects.
  const hubspotList = data.hubspot?.ledger === true || data.hubspot?.sharedBinding === true ? data.hubspot : null;
  const hubspotOptions = hubspotList ? hubspotProjectFilterOptions(hubspotList, data.projects.map(p => p.id)) : [];
  // A filter on a HubSpot Project that is no longer in the list (taken off, or out of scope) filters nothing.
  const hubspotFilter = hubspotList && (hubspotProject === HUBSPOT_FILTER_UNLINKED || hubspotOptions.some(option => option.id === hubspotProject)) ? hubspotProject : "";
  const [creating, setCreating] = useState(false);
  const [config, setConfig] = useState<Config | null>(null), [taskId, setTaskId] = useState(selectedLanguageId), [tab, setTab] = useState("overview"), [assignment, setAssignment] = useState<string[] | null>(null);
  const [requirementOpen, setRequirementOpen] = useState(false), [moreFilters, setMoreFilters] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false), [member, setMember] = useState(""), [lifecycle, setLifecycle] = useState<Row | null>(null), [feedback, setFeedback] = useState("");
  const [deleteProjectId, setDeleteProjectId] = useState("");
  // One video or one language version; its project stays.
  const [deleteSubitem, setDeleteSubitem] = useState<{ kind: "video" | "language"; id: string } | null>(null);
  // Saved video/language receipts can be checked even after their rows vanished; completion only refreshes data.
  const subitemRecovery = <>
    <PendingBusinessDeletionButton kind="video" locale={locale} label={t("核对上次视频删除","Review previous video deletion")} onDeleted={()=>onProjectDeleted?.()}/>
    <PendingBusinessDeletionButton kind="language" locale={locale} label={t("核对上次语言版本删除","Review previous language deletion")} onDeleted={()=>onProjectDeleted?.()}/>
  </>;
  const [archivePending, setArchivePending] = useState("");
  const [archiveError, setArchiveError] = useState("");
  const archiveLock = useRef(false);
  const archiveActive = useActiveMaintenanceDialog();
  useEffect(()=>{if(!feedback)return;const timer=window.setTimeout(()=>setFeedback(""),3200);return()=>window.clearTimeout(timer);},[feedback]);
  const routeKey=JSON.stringify([selectedProjectId,selectedLanguageId,data.account.email,data.account.access]);
  const [renderedRoute,setRenderedRoute]=useState(routeKey);
  if(renderedRoute!==routeKey){setRenderedRoute(routeKey);setCreating(false);setTaskId(selectedLanguageId);setTasksSelected([]);setConfig(null);setAssignment(null);setLifecycle(null);setTeamOpen(false);}
  const visibleSelectedProjects = projectsSelected.filter(id => data.projects.some(project => str(project.id) === id));
  if (visibleSelectedProjects.length !== projectsSelected.length) setProjectsSelected(visibleSelectedProjects);
  const project = data.projects.find(row => row.id === selectedProjectId);
  const [embeddedTab, setEmbeddedTab] = useState<{route: string; tab: ProjectTab} | null>(null);
  const urlTab = useSyncExternalStore(subscribeProjectTab, () => projectDetailUrl(selectedProjectId)?.searchParams.get("projectTab") ?? null, () => null);
  const detailTab = urlTab === "publisher" || urlTab === "tasks" ? urlTab : embeddedTab?.route === routeKey ? embeddedTab.tab : null;
  function setDetailTab(tab: ProjectTab) {
    const url = projectDetailUrl(selectedProjectId);
    if (!url) {
      setEmbeddedTab({route: routeKey, tab});
      return;
    }
    if (url.searchParams.get("projectTab") === tab) return;
    url.searchParams.set("projectTab", tab);
    window.history.pushState(window.history.state, "", url.pathname + url.search + url.hash);
    window.dispatchEvent(new window.Event("pm-project-tab"));
  }
  const [confirmedIntake, setConfirmedIntake] = useState<DeseretWorkspace["intake"] | null>(null);
  const [intakeContext, setIntakeContext] = useState("");
  const context = JSON.stringify([routeKey, project?.deseret_intake]);
  if (context !== intakeContext) {
    setIntakeContext(context);
    setConfirmedIntake(null);
  }
  const isDeseret = project?.source_system === "deseret_book";
  const intake = confirmedIntake ?? project?.deseret_intake;
  const assignmentReady = !isDeseret || intake === "accepted";
  const activeDetailTab = detailTab ?? (isDeseret && !assignmentReady ? "publisher" : "tasks");
  const showTasks = !isDeseret || activeDetailTab === "tasks";
  const canManage = data.permissions["projects.manage"] === true;
  const availableTask = (id: string) => data.languages.find(row => str(row.id) === id && data.projects.some(parent => parent.id === row.project_id));
  const configAvailable = canManage && (!config?.project || data.projects.some(row => row.id === config.project?.id)) && (!config?.video || data.videos.some(row => row.id === config.video?.id && row.project_id === config.project?.id)) && (!config?.task || Boolean(availableTask(str(config.task.id))));
  const canAssignTask = (target: Row | undefined, allowClosed = false) => {
    const owner = target && data.projects.find(row => row.id === target.project_id);
    if (!target || !owner || (!allowClosed && closed(target))) return false;
    return owner.id === project?.id ? assignmentReady : owner.source_system !== "deseret_book" || owner.deseret_intake === "accepted";
  };
  const assignmentAvailable = canManage && Boolean(assignment?.length) && (assignment ?? []).every(id => canAssignTask(availableTask(id),true));
  const lifecycleAvailable = canManage && Boolean(lifecycle && availableTask(str(lifecycle.id)));
  // Drop revoked targets, including the stored form state, so restoring access cannot reopen them.
  if (creating && !canManage) setCreating(false);
  if (config && !configAvailable) setConfig(null);
  if (assignment && !assignmentAvailable) setAssignment(null);
  if (lifecycle && !lifecycleAvailable) setLifecycle(null);
  // Read the workspace again to show a link just made. A read cancelled by a newer one (the workspace scope changed)
  // rejects; the poll reads again, so that is not an error here.
  const reread = () => { refreshPlatform().catch(() => { /* read again by the poll */ }); };
  const ownsProject = (target: Row) => Boolean(data.account.email.trim()) && str(target.project_owner_email).trim().toLowerCase() === data.account.email.trim().toLowerCase();
  const canDeleteProject = (target: Row) => canManage && data.account.access === "project" && Boolean(data.account.email.trim()) && str(target.project_owner_email).trim().toLowerCase() === data.account.email.trim().toLowerCase();
  const deletingVisibleProject = data.projects.find(target => target.id === deleteProjectId);
  const deletionAccessReviewKey = JSON.stringify([data.account.email, data.account.access, canManage, deletingVisibleProject?.project_owner_email ?? null, deletingVisibleProject?.revision ?? null]);
  const deletionAccessRevoked = !canManage || data.account.access !== "project" || Boolean(deletingVisibleProject && !canDeleteProject(deletingVisibleProject));
  const handleProjectDeleted = (ids: string[]) => { setDeleteProjectId(""); setProjectsSelected(current => current.filter(id => !ids.includes(id))); if (ids.includes(selectedProjectId)) onBack(); onProjectDeleted?.(ids); toast(t("项目已永久删除，关联记录与独占文件已清理。", "Project permanently deleted. Its linked records and exclusive files were removed."), "success"); };
  const tasksOf = (p: Row) => data.languages.filter(task => task.project_id === p.id);
  const videosOf = (p: Row) => data.videos.filter(video => video.project_id === p.id);
  const archiveAction = (target: Row) => {
    if (target.source_system !== "deseret_book" || !canManage || data.account.access !== "project" || !data.account.email.trim() || str(target.project_owner_email).trim().toLowerCase() !== data.account.email.trim().toLowerCase()) return;
    const tasks = tasksOf(target);
    if (!tasks.length || !tasks.every(closed)) return;
    const archived = target.status === "已归档" || tasks.some(task => task.status === "已归档");
    if (archived && !tasks.every(task => ["已归档", "已终止"].includes(str(task.status)))) return;
    return archived ? "project.unarchive" : "project.archive";
  };
  const changeArchive = async (target: Row) => {
    const action = archiveAction(target);
    if (!action || archiveLock.current) return;
    const restoring = action === "project.unarchive";
    const message = restoring
      ? t(`确认取消“${str(target.name)}”的归档？已终止任务仍保持终止。`, `Unarchive “${str(target.name)}”? Terminated tasks stay terminated.`)
      : t(`确认归档“${str(target.name)}”？历史记录与文件会保留，可以取消归档。`, `Archive “${str(target.name)}”? History and files are retained. The archive can be reversed.`);
    if (!window.confirm(message)) return;
    archiveLock.current = true;
    setArchivePending(str(target.id));
    setArchiveError("");
    try {
      const result = await mutate(action, { projectId: str(target.id) });
      if (!archiveActive.current) return;
      if (result) toast(restoring ? t("项目已取消归档。", "Project unarchived.") : t("项目已归档。", "Project archived."));
      else setArchiveError(t("未能更新归档状态，请刷新核对后重试。", "The archive status was not updated. Refresh to check and retry."));
    } catch (error) {
      if (archiveActive.current) setArchiveError(error instanceof Error ? error.message : t("归档操作失败，请刷新核对。", "The archive action failed. Refresh to check."));
    } finally {
      archiveLock.current = false;
      if (archiveActive.current) setArchivePending("");
    }
  };
  const ticketCell = project ? taskTickets?.(project) ?? null : null;
  const projectMore = (target: Row, withEdit = false) => {
    const action = archiveAction(target);
    const edit = withEdit && canManage;
    if (!action && !canDeleteProject(target) && !edit) return null;
    return <RowMenu label={t("更多", "More")}>
      {edit && <button onClick={() => setConfig({type:"project",project:target})}>{t("编辑项目", "Edit project")}</button>}
      {action && <button disabled={Boolean(archivePending)} onClick={() => void changeArchive(target)}>{action === "project.unarchive" ? t("取消归档", "Unarchive") : t("归档（可恢复）", "Archive (reversible)")}</button>}
      {canDeleteProject(target) && <button disabled={Boolean(archivePending)} className="danger-text" onClick={() => setDeleteProjectId(str(target.id))}>{t("永久删除项目…", "Permanently delete project…")}</button>}
    </RowMenu>;
  };
  const today = reportDay();
  const overdue = (p: Row) => Boolean(dueDate(p.due_date)) && !["已交付","已归档","已终止"].includes(projectStatus(p)) && dueDate(p.due_date) < today;
  const weekEnd = new Date(Date.parse(today) + (7 - (new Date(today).getUTCDay() || 7)) * 86400000).toISOString().slice(0,10);
  const matchesSignal = (p: Row, value: string) => value === "all" || (value === "overdue" ? overdue(p) : value === "qc" ? tasksOf(p).some(task => task.status === "待质检") : value === "week" ? !closed({status:projectStatus(p)}) && dueDate(p.due_date) >= today && dueDate(p.due_date) <= weekEnd : tasksOf(p).some(task => ["制作中","质检驳回","客户要求修改"].includes(str(task.status))));
  const filtered = data.projects.filter(p => (!query || `${str(p.name)} ${str(p.client_name)} ${videosOf(p).map(v => v.name).join(" ")} ${hubspotList ? hubspotProjectSearchText(hubspotList, p.id) : ""}`.toLowerCase().includes(query.toLowerCase())) && matchesHubSpotProjectFilter(hubspotList, p.id, hubspotFilter, ownsProject(p)) && (!client || p.client_id === client) && (!owner || p.sales_email === owner) && (!status || (publisherStatus(p) || projectStatus(p)) === status) && (!priority || p.priority === priority) && (!from || dueDate(p.due_date) >= from) && (!to || Boolean(dueDate(p.due_date)) && dueDate(p.due_date) <= to) && matchesSignal(p, signal) && (!overviewIds || overviewIds.has(str(p.id)))).sort((a,b) => {
    if(sort === "name")return str(a.name).localeCompare(str(b.name));
    const left=dueDate(a.due_date),right=dueDate(b.due_date);
    if(!left||!right)return left?-1:right?1:0;
    return (sort === "due-desc" ? -1 : 1) * left.localeCompare(right);
  });
  const pages = Math.max(1, Math.ceil(filtered.length / 8)), currentPage = Math.min(page,pages), visible = filtered.slice((currentPage - 1) * 8,currentPage * 8);
  const task = data.languages.find(row => row.id === taskId);
  const person = (email: unknown) => str(data.team.find(row => row.email === email)?.name || email) || t("未分配","Unassigned");
  const salesName = (project: Row) => str(project.sales_name || data.team.find(row => row.email === project.sales_email)?.name) || t("姓名未设置", "Name unavailable");
  const lang = (task: Row) => languageLabel(task.language_code,task.language,locale);
  /** Under a project's name: its HubSpot Project, or a quiet "not linked" (no icon, no call to act). */
  // R6.5: of a shared HubSpot Project the account is told its own projects only. The list also shows the projects of
  // other PMs, so for those it says nothing: "not linked" would be a claim this page cannot make.
  const canBrowseHubSpot = data.account.access === "project" && data.hubspot?.ledger === true && !!data.hubspot.stagedCounts;
  const hubspotLine = (p: Row) => { const link = hubspotProjectLinkFor(hubspotList, p.id), name = link ? link.name || `#${str(link.externalProjectId)}` : "";
    return link ? <small className="pm-hubspot-line" title={`HubSpot：${name}`}>{canBrowseHubSpot && onHubSpotLocation
      ? <button className="pm-link" onClick={()=>onHubSpotLocation({section:"hubspot",hsId:link.id})}>HubSpot：{name}</button> : <>HubSpot：{name}</>}</small>
      : ownsProject(p) ? <small className="pm-hubspot-line is-unlinked">{t("未关联 HubSpot","Not linked to HubSpot")}</small> : null; };
  // Feedback #25: the same definition as the team workload page and the assignment lists (lib/team-directory).
  const workloadOf = (email: string) => { const row = data.team.find(item => item.email === email); return row ? personWorkload(data.languages, row) : null; };
  const taskRecord = (task: Row) => <div className="pm-record" key={str(task.id)}><b>{str(task.project_name)} / {str(task.video_name)} · {lang(task)}</b><p><Status value={publisherStatus(task) || str(task.status)} locale={locale}/>{Number(task.rework_count)>0 && <small>{t(`返修 ${task.rework_count} 次`,`Rework rounds: ${task.rework_count}`)}</small>} · {str(task.due_date)}</p><button onClick={()=>{setTeamOpen(false);openTask(str(task.id));}}>{t("查看语言版本","View language task")}</button></div>;
  const clearOverview = () => {
    setOverviewFilter(null);
    const url = new URL(window.location.href);
    if (!["overview", "period", "asof"].some(key => url.searchParams.has(key))) return;
    ["overview", "period", "asof"].forEach(key => url.searchParams.delete(key));
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  };
  const overviewLabel = overviewFilter ? `${t("来自概览：","From overview: ")}${overviewFilterLabel(overviewFilter, locale)}${overviewTasks === null ? "" : t(` · ${overviewTasks} 项任务`,` · ${overviewTasks} task${overviewTasks === 1 ? "" : "s"}`)}` : "";
  const overviewTag = overviewFilter ? <button type="button" key="overview" className="pm-filter-tag" aria-label={t(`清除筛选：${overviewLabel}`,`Clear filter: ${overviewLabel}`)} onClick={()=>{clearOverview();setPage(1);setProjectsSelected([]);}}>{overviewLabel}<span aria-hidden="true"> ×</span></button> : null;
  const reset = () => { clearOverview();setQuery("");setOwner("");setClient("");setStatus("");setPriority("");setFrom("");setTo("");setSignal("all");setSort("due");setPage(1);setProjectsSelected([]);setHubspotProject(""); };
  const changed = (setter: (value:string)=>void) => (event: {target:{value:string}}) => { setter(event.target.value);setPage(1);setProjectsSelected([]); };
  // The filters behind 「更多筛选」 that are set, as removable tags: [key, label, clear].
  const extraFilters: [string, string, () => void][] = [
    ...(owner ? [["owner", `${t("销售：","Sales: ")}${salesName(data.projects.find(p=>str(p.sales_email)===owner) ?? {})}`, () => setOwner("")] as [string, string, () => void]] : []),
    ...(hubspotFilter ? [["hubspot", `HubSpot：${hubspotFilter===HUBSPOT_FILTER_UNLINKED ? t("未关联","Not linked") : (()=>{const o=hubspotOptions.find(option=>option.id===hubspotFilter);return o?.name||`#${str(o?.externalProjectId)}`;})()}`, () => setHubspotProject("")] as [string, string, () => void]] : []),
    ...(priority ? [["priority", `${t("紧急程度：","Priority: ")}${priority==="urgent"?t("紧急","Urgent"):priority==="high"?t("高","High"):t("普通","Normal")}`, () => setPriority("")] as [string, string, () => void]] : []),
    ...(from ? [["from", `${t("截止起始：","Due from: ")}${from}`, () => setFrom("")] as [string, string, () => void]] : []),
    ...(to ? [["to", `${t("截止结束：","Due to: ")}${to}`, () => setTo("")] as [string, string, () => void]] : []),
  ];
  const openTask = (id: string, nextTab = "overview") => {setTaskId(id);setTab(nextTab);};
  const exportRows = (selected?: string[]) => {
    const scope = project ? [project] : selected ? data.projects.filter(p => selected.includes(str(p.id))) : filtered;
    const publisherDetail = isDeseret;
    const rows = [[
      t("项目","Project"), t("视频","Video"), t("语言","Language"), t("制作进度","Progress"),
      ...(publisherDetail ? [t("出版社流程","Publisher workflow")] : []),
      t("状态","Status"), t("剪辑师","Editor"), t("质检员","Reviewer"), t("截止日期","Deadline"),
    ], ...scope.flatMap(p => tasksOf(p).map(task => {
      const stage = stageNames[str(p.deseret_stage)];
      const status = publisherStatus(task) || visibleStatus(task.status);
      return [str(p.name), str(task.video_name), lang(task),
        task.production_progress == null || task.production_progress === "" ? t("未填报","Not reported") : `${task.production_progress}%`,
        ...(publisherDetail ? [stage ? t(...stage) : "—"] : []),
        t(status, statusEnglish[status] || status), person(task.editor_email), person(task.reviewer_email), dueDate(task.due_date)];
    }))];
    const csvCell = (value: string) => `"${(/^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" : "") + value.replaceAll('"','""')}"`;
    const content = publisherDetail
      ? new Blob([new Uint8Array(makeTextWorkbook(rows, t("制作进度", "Progress"), [48,42,20,16,26,22,20,20,18]))], {type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"})
      : new Blob(["\uFEFF" + rows.map(row=>row.map(csvCell).join(",")).join("\r\n")], {type:"text/csv;charset=utf-8"});
    const url = URL.createObjectURL(content), link = document.createElement("a");
    link.href = url;
    link.download = publisherDetail ? "project-language-progress.xlsx" : "project-language-progress.csv";
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),20000);
  };
  // Deseret sub-line states who acts next instead of a bare name (the publisher, when it owes materials).
  const publisherNextStep = (p: Row) => {
    const owner = p.project_owner_email ? person(p.project_owner_email) : "";
    switch (publisherStatus(p)) {
      case "待受理": return owner ? t(`待 ${owner} 受理`, `Awaiting intake by ${owner}`) : t("待项目负责人受理", "Awaiting PM intake");
      case "待出版社补充": return t("等待出版社补充资料", "Waiting for publisher materials");
      case "待分派返修": return owner ? t(`待 ${owner} 分派返修`, `Awaiting revision assignment by ${owner}`) : t("待项目负责人分派返修", "Awaiting revision assignment");
      default: return "";
    }
  };
  // Deseret Book briefs live on the publisher tab (D-IA-2); only PM-created projects offer this entry (D-IA-3).
  const directBrief = project && project.source_system !== "deseret_book" ? editableDirectRequest(data.projectRequests ?? [], project.id) : undefined;
  const listSections = !project && !selectedProjectId && intakeQueue ? intakeQueue : null;
  const showLedger = canBrowseHubSpot && !project && !selectedProjectId && listSection === "hubspot";
  const showIntake = Boolean(listSections) && listSection === "intake";
  return <div className="pm-workspace" data-workflow={isDeseret ? "deseret" : undefined}>
    {project && <nav className="pm-breadcrumb" aria-label={t("面包屑导航","Breadcrumb")}><button className="pm-link" onClick={onBack}>{t("项目管理","Project management")}</button><span> / </span><span>{str(project.client_name)}</span><span> / </span><span>{str(project.name)}</span></nav>}
    <div className="page-heading">
      <div><span className="eyebrow">Lifewood AIGC</span><h1>{project ? str(project.name) : t("项目管理","Project management")}</h1></div>
      <div className="pm-actions">
        {project && isDeseret && <button onClick={()=>exportRows()}>{t("导出进度明细","Export progress")}</button>}
        {/* Design §11.13: the HubSpot projects section shows only its own actions. */}
        {!showLedger && !project && <button className="secondary-button" onClick={()=>{setTeamOpen(true);setMember("");}}>{t("人员负载","Team workload")}</button>}
        {canManage && (project ? <>
          {directBrief && onOpenDirectBrief && <button onClick={()=>onOpenDirectBrief(str(directBrief.id))}>{t("原始需求与 AI 提炼","Brief & AI extraction")}</button>}
          <button onClick={()=>setConfig({type:"project",project})}>{t("编辑项目","Edit project")}</button>
          <button className="primary-button" disabled={closed({status:projectStatus(project)})} onClick={()=>setConfig({type:"video",project})}>{t("添加视频","Add video")}</button>
          {projectMore(project)}
        </> : !showLedger && <button className="primary-button" onClick={()=>setCreating(true)}>{t("新增项目","Create project")}</button>)}
      </div>
    </div>
    {archiveError && <InlineError message={archiveError}/>}
    {listSections && <div className="pm-tabs pm-list-sections" role="group" aria-label={t("项目管理分区","Project management sections")}>
      <button type="button" aria-pressed={!showIntake&&!showLedger} onClick={()=>listSection!=="projects"&&onListSection?.("projects")}>{t("项目列表","Projects")}</button>
      <button type="button" aria-pressed={showIntake} onClick={()=>!showIntake&&onListSection?.("intake")}>{t("需求受理","Request intake")}{listSections.count>0&&<b className="pm-section-count">{listSections.count}</b>}</button>
      {canBrowseHubSpot && <button type="button" aria-pressed={showLedger} onClick={()=>!showLedger&&onListSection?.("hubspot")}>{t("HubSpot 项目","HubSpot projects")}</button>}
    </div>}
    {selectedProjectId && !project &&<section className="pm-unavailable" role="status"><b>{t("项目不存在、已删除或您无权访问。","This project does not exist, was deleted, or you do not have access.")}</b><button className="pm-link" onClick={onBack}>{t("返回项目列表","Back to projects")}</button></section>}
    {showLedger && data.hubspot && onHubSpotLocation ? <HubSpotProjectsWorkspace key={data.account.email} summary={data.hubspot} data={data} locale={locale}
      query={hubspotQuery} navigate={onHubSpotLocation} refresh={reread} announce={toast} status={(value)=><Status value={value} locale={locale}/>} openProject={onOpen} /> : listSections && showIntake ? <section className="pm-intake-section" aria-label={t("需求受理","Request intake")}>{listSections.render()}</section> : !project ? <DataList className="pm-project-list" ariaLabel={t("项目列表","Project list")}
      // 2026-12-18 (Louie, layout B): the everyday filters on one line; the rest behind 「更多筛选」, shown as removable tags while set.
      toolbar={<><label className="pm-search"><SearchIcon/><input aria-label={t("搜索项目","Search projects")} placeholder={hubspotList?t("项目、客户、视频或 HubSpot","Project, customer, video or HubSpot"):t("项目、客户或视频名称","Project, customer or video")} title={hubspotList?t("搜索项目、客户、视频或 HubSpot 项目名称","Search project, customer, video or HubSpot project names"):t("搜索项目、客户或视频名称","Search project, customer or video names")} value={query} onChange={changed(setQuery)}/></label><div className="pm-list-filters pm-list-filters-main"><label className="data-list-field"><span>{t("项目范围","Project scope")}</span><SelectControl locale={locale} aria-label={t("项目范围","Project scope")} value={signal} onChange={changed(setSignal)}>{[["all",t("全部","All")],["overdue",t("项目逾期","Overdue")],["qc",t("待质检","In review")],["week",t("本周到期","Due this week")],["making",t("制作中","In production")]].map(([value,label])=><option key={value} value={value}>{label}</option>)}</SelectControl></label><label className="data-list-field"><span>{t("客户","Customer")}</span><SelectControl locale={locale} aria-label={t("客户筛选","Customer")} value={client} onChange={changed(setClient)}><option value="">{t("全部","All")}</option>{data.clients.map(c=><option key={str(c.id)} value={str(c.id)}>{str(c.name)}</option>)}</SelectControl></label><label className="data-list-field"><span>{t("项目状态","Project status")}</span><SelectControl locale={locale} aria-label={t("项目状态筛选","Project status")} value={status} onChange={changed(setStatus)}><option value="">{t("全部","All")}</option>{[...new Set([...data.workflowStatuses.filter(s=>!["待补充资料","待交付"].includes(s)), ...data.projects.map(publisherStatus).filter(Boolean)])].map(s=><option key={s} value={s}>{t(s,statusEnglish[s]||s)}</option>)}</SelectControl></label><label className="data-list-field"><span>{t("排序","Sort")}</span><SelectControl locale={locale} aria-label={t("排序","Sort")} value={sort} onChange={changed(setSort)}><option value="due">{t("截止日期升序","Deadline ascending")}</option><option value="due-desc">{t("截止日期降序","Deadline descending")}</option><option value="name">{t("项目名称","Project name")}</option></SelectControl></label></div><div className="data-list-query-actions"><button type="button" className="pm-link pm-more-filters" aria-expanded={moreFilters} onClick={()=>setMoreFilters(!moreFilters)}>{t("更多筛选","More filters")}{extraFilters.length>0&&<b className="pm-section-count">{extraFilters.length}</b>}</button><button className="pm-link query-reset-button" onClick={reset}>{t("重置筛选","Reset filters")}</button></div></>}
      filters={moreFilters ? <>{overviewTag && <div className="pm-filter-tags">{overviewTag}</div>}<div className="pm-list-filters pm-list-filters-more">
        <label className="data-list-field"><span>{t("销售负责人","Sales owner")}</span><SelectControl locale={locale} aria-label={t("销售负责人筛选","Sales owner")} value={owner} onChange={changed(setOwner)}><option value="">{t("全部","All")}</option>{[...new Map(data.projects.map(p=>[str(p.sales_email),salesName(p)])).entries()].filter(([id])=>id).map(([id,name])=><option key={id} value={id}>{name}</option>)}</SelectControl></label>
        {hubspotList && <label className="data-list-field"><span>{t("所属 HubSpot 项目","HubSpot project")}</span><SelectControl locale={locale} aria-label={t("所属 HubSpot 项目筛选","HubSpot project")} value={hubspotFilter} onChange={changed(setHubspotProject)}><option value="">{t("全部","All")}</option><option value={HUBSPOT_FILTER_UNLINKED}>{t("未关联","Not linked")}</option>{hubspotOptions.map(option=><option key={option.id} value={option.id}>{option.name||`#${str(option.externalProjectId)}`}</option>)}</SelectControl></label>}
        <label className="data-list-field"><span>{t("紧急程度","Priority")}</span><SelectControl locale={locale} aria-label={t("紧急程度筛选","Priority")} value={priority} onChange={changed(setPriority)}><option value="">{t("全部","All")}</option><option value="standard">{t("普通","Normal")}</option><option value="high">{t("高","High")}</option><option value="urgent">{t("紧急","Urgent")}</option></SelectControl></label>
        <label className="data-list-field pm-date"><span>{t("截止起始","Due from")}</span><input aria-label={t("截止起始","Due from")} type="date" value={from} onChange={changed(setFrom)}/></label>
        <label className="data-list-field pm-date"><span>{t("截止结束","Due to")}</span><input aria-label={t("截止结束","Due to")} type="date" min={from} value={to} onChange={changed(setTo)}/></label>
      </div></> : overviewTag || extraFilters.length>0 ? <div className="pm-filter-tags">{overviewTag}{extraFilters.map(([key,label,clear])=><button type="button" key={key} className="pm-filter-tag" aria-label={t(`清除筛选：${label}`,`Clear filter: ${label}`)} onClick={()=>{clear();setPage(1);setProjectsSelected([]);}}>{label}<span aria-hidden="true"> ×</span></button>)}</div> : undefined}
      summary={<><span>{t("项目列表","Project list")} <strong>{filtered.length} / {data.projects.length}</strong></span><span aria-live="polite">{t(`已选 ${projectsSelected.length} 项`,`${projectsSelected.length} selected`)}</span></>}
      resultActions={<><button onClick={()=>exportRows()}>{t("导出 CSV","Export CSV")}</button>{projectsSelected.length>0&&<><button onClick={()=>exportRows(projectsSelected)}>{t("导出所选","Export selected")}</button><button onClick={()=>setProjectsSelected([])}>{t("取消选择","Clear selection")}</button></>}{canManage&&data.account.access==="project"&&<><PendingBusinessDeletionButton kind="project" locale={locale} onDeleted={handleProjectDeleted}/>{subitemRecovery}</>}</>}
      pagination={<div className="pm-pagination"><button disabled={currentPage===1} onClick={()=>{setPage(currentPage-1);setProjectsSelected([]);}}>{t("上一页","Previous")}</button><span>{currentPage} / {pages}</span><button disabled={currentPage===pages} onClick={()=>{setPage(currentPage+1);setProjectsSelected([]);}}>{t("下一页","Next")}</button></div>}>
      <div className="pm-table-scroll"><table className="pm-project-table"><thead><tr><th><input type="checkbox" aria-label={t("选择当前页全部项目","Select this page")} checked={visible.length>0&&visible.every(p=>projectsSelected.includes(str(p.id)))} onChange={e=>setProjectsSelected(e.target.checked?[...new Set([...projectsSelected,...visible.map(p=>str(p.id))])]:projectsSelected.filter(id=>!visible.some(p=>p.id===id)))}/></th>{[t("项目","Project"),t("客户 / 销售","Customer / sales"),t("语言版本完成","Languages done"),t("业务状态","Status"),t("截止日期","Deadline"),t("操作","Actions")].map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{visible.map(p=>{const tasks=tasksOf(p),active=counted(tasks),done=active.filter(productionDone).length;
        const activeLocal = p.source_system !== "deseret_book" && !closed({status:projectStatus(p)}) && !closed(p);
        const planningHint = activeLocal && !videosOf(p).length ? t("待规划视频","Videos to plan")
          : activeLocal && tasks.every(closed) ? t("待添加语言版本","Language versions to add") : "";
        return <tr key={str(p.id)} className={overdue(p)?"pm-overdue-row":""}><td><input type="checkbox" aria-label={`${t("选择项目","Select project")} ${p.name}`} checked={projectsSelected.includes(str(p.id))} onChange={e=>setProjectsSelected(e.target.checked?[...projectsSelected,str(p.id)]:projectsSelected.filter(id=>id!==p.id))}/></td><td><span className="pm-project-title"><button className="pm-link pm-project-name" title={str(p.name)} onClick={()=>onOpen(str(p.id))}>{str(p.name)}</button>{(p.priority==="urgent"||p.priority==="high")&&<span className={`pm-priority pm-priority-${p.priority}`}>{p.priority==="urgent"?t("紧急","Urgent"):t("高","High")}</span>}</span>{hubspotList&&hubspotLine(p)}</td><td><span className="pm-customer-name" title={str(p.client_name)}>{str(p.client_name)}</span><small>{salesName(p)}</small></td><td>{tasks.length?<span className="pm-progress-line" title={t(`质检通过 ${done} / ${active.length} 个语言版本`,`${done} of ${active.length} language versions passed quality review`)}><span className="pm-completion"><i style={{width:`${active.length?done/active.length*100:0}%`}}/></span><b>{done} / {active.length}</b></span>:<span className="pm-progress-empty">{t("暂无语言版本","No language versions")}</span>}{videosOf(p).length>0&&<small>{t(`${videosOf(p).length} 个视频`,`${videosOf(p).length} videos`)}</small>}</td><td><Status value={publisherStatus(p) || projectStatus(p)} locale={locale}/><small>{publisherNextStep(p) || (p.source_system === "deseret_book" && p.deseret_intake === "accepted" && projectStatus(p) === "待分配" ? t("已受理，待分派人员","Accepted, awaiting assignment") : planningHint || (tasks.some(task=>task.status==="待质检")?t(`${tasks.filter(task=>task.status==="待质检").length} 个待质检`,"Awaiting review"):tasks.some(task=>!task.editor_email&&!closed(task))?t("待分配人员","Assignment required"):t("进度正常","On track")))}</small></td><td className={overdue(p)?"pm-danger":""}>{dueDate(p.due_date)||"—"}{overdue(p)&&<small>{t("项目已逾期","Overdue")}</small>}</td><td><div className="pm-row-actions">{canManage?<button className="pm-link" disabled={closed({status:projectStatus(p)})} onClick={()=>setConfig({type:"video",project:p})}>{t("添加视频","Add video")}</button>:<button className="pm-link" onClick={()=>onOpen(str(p.id))}>{t("查看","View")}</button>}{projectMore(p,true)}</div></td></tr>;})}</tbody></table>{!filtered.length&&<div className="pm-empty">{t("没有符合条件的项目，请调整筛选或重置条件。","No matching projects. Adjust or reset the filters.")}</div>}</div>
    </DataList> : <>
      {/* 2026-12-18 (Louie, layout B): one summary line under the title instead of four figure cards and a separate HubSpot card. */}
      <div className="pm-summary-band">
        {projectExtras?.(project)}
        {!projectWorkflow && <span className="pm-summary-facts">{t(`${videosOf(project).length} 个视频 · ${tasksOf(project).length} 个语言版本 · `,`${videosOf(project).length} videos · ${tasksOf(project).length} language versions · `)}<b>{t(`已完成 ${counted(tasksOf(project)).filter(productionDone).length}`,`${counted(tasksOf(project)).filter(productionDone).length} completed`)}</b>{tasksOf(project).some(task=>!task.editor_email&&!closed(task))&&<b className="pm-summary-warn">{t(` · 待分配剪辑师 ${tasksOf(project).filter(task=>!task.editor_email&&!closed(task)).length}`,` · ${tasksOf(project).filter(task=>!task.editor_email&&!closed(task)).length} without an editor`)}</b>}</span>}
        {!projectWorkflow && <span className="pm-summary-due">{t("项目截止","Due")} <b className={overdue(project)?"pm-danger":""}>{dueDate(project.due_date)||"—"}</b></span>}
        {!projectWorkflow && !isDeseret && <button type="button" className="pm-link pm-summary-toggle" aria-expanded={requirementOpen} onClick={()=>setRequirementOpen(!requirementOpen)}>{t("项目要求","Requirements")}<span aria-hidden="true">{requirementOpen?" ▴":" ▾"}</span></button>}
      </div>
      {!projectWorkflow && !isDeseret && requirementOpen && <div className="pm-requirement"><b>{t("项目要求","Project requirements")}</b><span>{str(project.specification)||t("未填写","Not provided")}</span></div>}
      {isDeseret && <>
        <div className="pm-tabs" role="group" aria-label={t("项目详情","Project details")}>
          <button type="button" aria-pressed={activeDetailTab === "publisher"} onClick={()=>setDetailTab("publisher")}>{t("出版社资料与审核","Publisher brief & review")}</button>
          <button type="button" aria-pressed={showTasks} onClick={()=>setDetailTab("tasks")}>{t("任务分派","Task assignments")}</button>
        </div>
        {activeDetailTab === "publisher" && <DeseretProductionPanel key={`${data.account.email}:${str(project.id)}`} projectId={str(project.id)} locale={locale} onIntakeChange={setConfirmedIntake}/>}
        {showTasks && !assignmentReady && <p className="pm-info">{t("接受出版社资料后可分配人员。","Accept the publisher brief before assigning people.")}</p>}
      </>}
      {!projectWorkflow && showTasks && <div className="pm-video-toolbar"><h2>{t("视频与语言版本","Videos & languages")}</h2><div className="pm-bulk-actions">{canDeleteProject(project)&&subitemRecovery}{tasksSelected.length>0?<><span aria-live="polite">{t(`已选 ${tasksSelected.length} 个语言版本`,`${tasksSelected.length} languages selected`)}</span><button className="pm-primary" disabled={!canManage||!assignmentReady} onClick={()=>setAssignment(tasksSelected)}>{t("批量分配 / 调度","Batch assignment")}</button><button onClick={()=>setTasksSelected([])}>{t("取消选择","Clear selection")}</button></>:<>{!isDeseret&&<button onClick={()=>exportRows()}>{t("导出进度明细","Export progress")}</button>}<button onClick={()=>{setTeamOpen(true);setMember("");}}>{t("人员负载","Team workload")}</button></>}</div></div>}
      {showTasks && (projectWorkflow ?? <section className="pm-videos">{videosOf(project).map(video=><section className="pm-video" key={str(video.id)}><header><div><b>{str(video.name)}</b><VideoAspect value={video.aspect_ratio} source={video.aspect_source} locale={locale}/><small>{video.duration_seconds?`${str(video.duration_seconds)}s`:t("时长未设置","Duration not set")} · {data.languages.filter(task=>task.video_id===video.id).length} {t("个语言版本","languages")}</small></div><div className="pm-actions">{canManage&&<button disabled={closed({status:projectStatus(project)})} onClick={()=>setConfig({type:"language",project,video})}>{t("添加语言版本","Add languages")}</button>}{(canManage||canDeleteProject(project))&&<RowMenu label={t("更多","More")}>{canManage&&<button onClick={()=>setConfig({type:"video",project,video})}>{t("编辑视频","Edit video")}</button>}{canDeleteProject(project)&&<button className="danger-text" onClick={()=>setDeleteSubitem({kind:"video",id:str(video.id)})}>{t("永久删除视频…","Permanently delete video…")}</button>}</RowMenu>}</div></header><DataListTable ariaLabel={t("语言版本","Languages")} className="pm-table-scroll"><table className={`pm-task-table${ticketCell?" has-tickets":""}`}><thead><tr>{[t("选择","Select"),t("语言版本","Language"),...(ticketCell?[t("HubSpot 工单","HubSpot ticket")]:[]),t("制作进度","Production progress"),t("业务状态","Status"),t("制作人员","Team"),t("截止日期","Deadline"),t("操作","Actions")].map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{data.languages.filter(task=>task.video_id===video.id).map(task=><tr key={str(task.id)}><td><input type="checkbox" aria-label={`${str(video.name)} ${lang(task)}`} disabled={closed(task)||!canManage||!assignmentReady} checked={tasksSelected.includes(str(task.id))} onChange={e=>setTasksSelected(e.target.checked?[...tasksSelected,str(task.id)]:tasksSelected.filter(id=>id!==task.id))}/></td><td><button className="pm-link" onClick={()=>openTask(str(task.id))}>{lang(task)}</button></td>{ticketCell&&<td className="pm-ticket-cell">{ticketCell(task)}</td>}<td><Progress value={task.production_progress} locale={locale}/><small>{task.production_progress_at?str(task.production_progress_at).slice(0,10):t("尚未填报日报","No daily report")}</small></td><td><Status value={publisherStatus(task) || str(task.status)} locale={locale}/>{Number(task.rework_count)>0 && <small>{t(`返修 ${task.rework_count} 次`,`Rework rounds: ${task.rework_count}`)}</small>}</td><td className="pm-team-cell">{person(task.editor_email)}<small>{t("质检：","QC: ")}{person(task.reviewer_email)}</small></td><td className={!closed(task)&&dueDate(task.due_date)&&dueDate(task.due_date)<today?"pm-danger":""}>{dueDate(task.due_date)||"—"}</td><td><div className="pm-row-actions">{pendingCustomerRevision(data,task)?<button className="pm-primary pm-row-primary" onClick={()=>openTask(str(task.id))}>{t("审核客户修改","Review customer revisions")}</button>:<button className="pm-link" onClick={()=>openTask(str(task.id))}>{t("跟踪进度","Track progress")}</button>}<RowMenu label={t("更多","More")}>{canManage&&<button disabled={closed(task)||!assignmentReady} onClick={()=>setAssignment([str(task.id)])}>{task.editor_email?t("人员调度","Reassign"):t("分配人员","Assign")}</button>}<button onClick={()=>openTask(str(task.id),"history")}>{t("记录","History")}</button>{canDeleteProject(project)&&<button className="danger-text" onClick={()=>setDeleteSubitem({kind:"language",id:str(task.id)})}>{t("永久删除…","Permanently delete…")}</button>}</RowMenu></div></td></tr>)}</tbody></table></DataListTable></section>)}{!videosOf(project).length&&<div className="pm-empty">{t("暂无视频。请点击「添加视频」配置语言版本。","No videos yet. Add a video to configure language versions.")}</div>}</section>)}
    </>}
    {task&&<ProjectTaskDetails key={`${data.account.email}:${str(task.id)}`} mutate={mutate} task={task} data={data} locale={locale} tab={tab} setTab={setTab} renderFile={renderFile} onClose={()=>setTaskId("")} onEdit={()=>{setTaskId("");setConfig({type:"language",task,project:data.projects.find(p=>p.id===task.project_id),video:data.videos.find(v=>v.id===task.video_id)});}} onAssign={()=>{setTaskId("");setAssignment([str(task.id)]);}} onLifecycle={()=>{setTaskId("");setLifecycle(task);}} canManage={canManage} assignmentReady={canAssignTask(task)} currentProject={task.project_id===selectedProjectId} onOpenPublisher={()=>{setTaskId("");if(task.project_id===selectedProjectId)setDetailTab("publisher");else onOpen(str(task.project_id));}}/>}
    {creating && canManage && <UnifiedProjectCreateDialog key={data.account.email} locale={locale} clients={data.clients} ownerName={person} mutate={mutate} hubspot={data.hubspot} announce={toast} refresh={reread}
      onClose={() => { setCreating(false); if (hubspotList) reread(); }} onCreated={message => { setCreating(false); setFeedback(message); if (hubspotList) reread(); }} />}
    {config&&configAvailable&&<ProjectConfig key={`${config.type}:${str(config.project?.id)}:${str(config.video?.id)}:${str(config.task?.id)}`} config={config} data={data} locale={locale} mutate={mutate} refreshPlatform={refreshPlatform} announce={toast} onClose={()=>setConfig(null)} onDone={()=>{setConfig(null);setFeedback(t("配置已保存","Configuration saved"));}}/>}
    {assignment&&assignmentAvailable&&<ProjectAssignment refreshPlatform={refreshPlatform} key={assignment.join(":")} ids={assignment} data={data} locale={locale} mutate={mutate} onClose={()=>setAssignment(null)} onDone={()=>{setAssignment(null);setTasksSelected([]);setFeedback(t("人员安排已保存","Assignment saved"));}}/>}
    {lifecycle&&lifecycleAvailable&&<ProjectLifecycle key={str(lifecycle.id)} task={lifecycle} locale={locale} mutate={mutate} onClose={()=>setLifecycle(null)}/>}
    {deleteSubitem&&<PermanentBusinessDeleteDialog targets={[deleteSubitem]} locale={locale} accessReviewKey={deletionAccessReviewKey} accessRevoked={deletionAccessRevoked} close={()=>setDeleteSubitem(null)} onDeleted={()=>{setDeleteSubitem(null);setTasksSelected([]);onProjectDeleted?.();toast(deleteSubitem.kind==="video"?t("视频已永久删除，其独占内容已清理，项目保留。","Video permanently deleted. Its exclusive content was removed; the project remains."):t("语言版本已永久删除，其独占内容已清理，视频与项目保留。","Language version permanently deleted. Its exclusive content was removed; the video and project remain."));}}/>}
    {deleteProjectId&&<PermanentBusinessDeleteDialog targets={[{kind:"project",id:deleteProjectId}]} locale={locale} accessReviewKey={deletionAccessReviewKey} accessRevoked={deletionAccessRevoked} close={()=>setDeleteProjectId("")} onDeleted={handleProjectDeleted}/>}
    {teamOpen&&<ProjectModal wide title={member?`${person(member)} · ${t("工作明细","Workload details")}`:t("人员负载","Team workload")} onClose={()=>{if(member)setMember("");else setTeamOpen(false);}} footer={<button onClick={()=>{if(member)setMember("");else setTeamOpen(false);}}>{member?t("返回人员列表","Back to team"):t("关闭","Close")}</button>}>{member?(()=>{const load=workloadOf(member);return load?.open.length?<>{load.groups.filter(group=>group.rows.length).map(group=><details className="pm-workload-group" key={group.key} open={group.key==="action"}><summary>{workloadGroupLabel(group.key,locale)} <span>{group.rows.length}</span></summary>{group.rows.map(taskRecord)}</details>)}</>:<p className="pm-empty">{t("暂无未结项","No open work")}</p>;})():<><p className="pm-muted">{workloadDefinition(locale)}</p><div className="pm-table-scroll"><table><thead><tr><th>{t("成员","Member")}</th><th>{t("角色","Role")}</th><th>{t("当前待办","Action required")}</th><th>{t("未结项","Open")}</th><th>{t("查看","View")}</th></tr></thead><tbody>{data.team.filter(person=>["production","quality"].includes(str(person.access_group))).map(person=><tr key={str(person.email)}><td>{str(person.name)}</td><td>{person.access_group==="production"?t("剪辑师","Editor"):t("质检员","Reviewer")}</td>{(()=>{const load=personWorkload(data.languages, person);return <><td>{load.actionable.length}</td><td>{load.open.length}</td></>;})()}<td><button className="pm-link" onClick={()=>setMember(str(person.email))}>{t("查看明细","View details")}</button></td></tr>)}</tbody></table></div></>}</ProjectModal>}
    {feedback&&<div className="pm-feedback" role="status"><span aria-hidden="true">✓</span><b>{feedback}</b><button aria-label={t("关闭提示","Dismiss message")} onClick={()=>setFeedback("")}>×</button></div>}
  </div>;
}

function ProjectConfig({ config, data, locale, mutate, refreshPlatform, announce, onClose, onDone }: { config: Config; data: Platform; locale: Locale; mutate: Mutation; refreshPlatform: () => Promise<Platform>; announce?: (message: string, kind?: "success" | "error") => void; onClose: () => void; onDone: () => void }) {
  const active = useActiveMaintenanceDialog();
  const {type,project,video,task}=config, original=type==="project"?project:type==="video"?video:task;
  const zh=locale==="zh", t=(a:string,b:string)=>zh?a:b, formId=useId();
  // Iteration A (2026-12-10): renaming a HubSpot-linked project or its video is not written back to HubSpot.
  const linkedProjectId=str(project?.id);
  const hubspotLinked=Boolean(original && linkedProjectId && (hubspotProjectLinkFor(data.hubspot,linkedProjectId) || (data.hubspot?.links ?? []).some(link=>link.projectId===linkedProjectId)));
  // Many-to-one Spec §11.3: only the project's own manager, with the link permission, links it, and not once it is closed.
  const canLinkHubSpot=type==="project"&&!!project&&data.hubspot?.sharedBinding===true&&project.project_owner_email===data.account.email&&project.source_system!=="deseret_book"&&!["已终止","已归档","已暂停"].includes(str(project.status));
  // Design §6.5 (round 7A): the PM's own project, linkable now or not: an attempt of it that has no result yet is settled in its edit form.
  const ownsHubSpotProject=type==="project"&&!!project&&project.project_owner_email===data.account.email;
  const [name,setName]=useState(str(original?.name)),[client,setClient]=useState(str(project?.client_id)),[due,setDue]=useState(str(task?.due_date||project?.due_date)),[requirements,setRequirements]=useState(str(task?.requirements||project?.specification)),[priority,setPriority]=useState(str(project?.priority||"standard"));
  const [duration,setDuration]=useState(video?str(video.duration_seconds):"60"),[ratio,setRatio]=useState(video?str(video.aspect_ratio):"16:9"),[languages,setLanguages]=useState<string[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(""),[dirty,setDirty]=useState(false);
  const managed = video?.aspect_source === "deseret" || video?.aspect_source === "deseret_pending";
  const pending = video?.aspect_source === "pending";
  const manualRatios: readonly string[] = videoAspectRatios;
  // Iteration A (2026-12-10): a new video takes one or more specs (aspect ratio + duration → languages); several specs
  // are stored as one video each, created together.
  const [specs,setSpecs]=useState<VideoSpecDraft[]>(()=>[{...newVideoSpec(),durationSeconds:"60"}]);
  const addingVideo=type==="video"&&!original;
  const [dateReview,setDateReview]=useState<ProjectDeadlineSnapshot|null>(null);
  const dateInventory=type==="project"&&project?projectDeadlineSnapshot(str(project.id),data.languages,data.videos):null;
  const dateChanged=type==="project"&&!!project&&due!==str(project.due_date);
  const syncStale=Boolean(dateChanged&&dateReview&&dateReview.token!==dateInventory?.token);
  useDraftRisk(dirty||busy);
  const close=()=>{if(!busy&&(!dirty||window.confirm(t("尚未保存，确定放弃本次修改？","Discard unsaved changes?"))))onClose();};
  const submit=async(event:FormEvent)=>{event.preventDefault();if(!active.current||busy)return;setError("");if(syncStale){setError(t("任务或视频已变化，请重新核对日期同步范围。","Tasks or videos changed. Review the deadline scope again."));return;}if(addingVideo?specs.some(spec=>!spec.languages.length):type!=="project"&&!original&&!languages.length){setError(addingVideo?t("请为每个规格选择至少一种语言","Select at least one language for each spec"):t("请至少选择一个语言版本","Select at least one language"));return;}if(addingVideo&&duplicateVideoSpecs(specs).length){setError(t("同一视频的规格不能重复（画幅和时长相同）。","A video cannot repeat the same aspect ratio and duration."));return;}setBusy(true);try {
    let result:Row|null=null;
    if(type==="project")result=await mutate("project.update",{projectId:str(project?.id),expectedRevision:str(project?.revision),clientId:client,name,dueDate:due,requirements,priority,dueDateSync:dateChanged&&dateReview?"unfinished":"project",...(dateChanged&&dateReview?{dueDateReview:dateReview.token}:{})});
    else if(type==="video" && video) {
      const update: Record<string,string> = {videoId:str(video.id),expectedRevision:str(video.revision),name};
      if (!managed && (!pending || ratio !== str(video.aspect_ratio))) update.aspectRatio = ratio;
      if ((!managed && !pending) || duration !== str(video.duration_seconds)) update.durationSeconds = duration;
      result = await mutate("project.video.update",update);
    }
    else if(type==="video")result=await mutate("project.video.add",{projectId:str(project?.id),name,videos:JSON.stringify(expandVideoSpecs({name,dueDate:due,brief:requirements,priority},specs).map(item=>({...item,durationSeconds:Number(item.durationSeconds)||""})))});
    else if(task)result=await mutate("project.language.update",{languageProjectId:str(task.id),expectedRevision:str(task.revision),dueDate:due,requirements});
    else { const remaining=[...languages]; for(const languageCode of languages){if(!active.current)return;result=await mutate("project.language.add",{projectId:str(project?.id),videoId:str(video?.id),languageCode,dueDate:due,requirements});if(!active.current)return;if(!result){setLanguages(remaining);break;}remaining.splice(remaining.indexOf(languageCode),1);setLanguages([...remaining]);} }
    if(!active.current)return;
    if(result)onDone();else setError(t("未能完成保存，请核对提示。填写内容已保留。","Save was not completed. Review the message; your input is retained."));
  }catch(error){setError(error instanceof Error?error.message:t("保存失败，填写内容已保留。","Save failed. Your input is retained."));}finally{setBusy(false);}};
  return <ProjectModal title={`${original?t("编辑","Edit "):t("新建","New ")}${type==="project"?t("项目","project"):type==="video"?t("视频","video"):t("语言版本","language version")}`} onClose={close} busy={busy} footer={<><button disabled={busy} onClick={close}>{t("取消","Cancel")}</button><button className="pm-primary" form={formId} type="submit" disabled={busy||syncStale}>{busy?t("保存中…","Saving…"):t("保存","Save")}</button></>}><form id={formId} onSubmit={submit} onChangeCapture={event=>{if(!(event.target instanceof Element&&event.target.closest(".hs-pl-field, .hs-pl-confirm")))setDirty(true);}}><fieldset disabled={busy} className="pm-form-fields">{type==="video"&&<div className="pm-info"><b>{t("所属项目：","Project: ")}{str(project?.name)}</b><small>{t("保存后加入此项目，不影响已有视频及其进度。","Existing videos and progress are preserved.")}</small></div>}{type!=="language"&&<label>{type==="project"?t("项目名称","Project name"):t("视频名称","Video name")}<input required maxLength={80} value={name} onChange={e=>setName(e.target.value)}/>{hubspotLinked&&<small className="hs-field-note">{t("本项目已关联 HubSpot。此处改名仅修改 AIGC，不会同步修改 HubSpot 的项目或工单名称；如需保持一致，请同时在 HubSpot 中修改。","This project is linked to HubSpot. Renaming here changes AIGC only; HubSpot project and ticket names are not updated. Rename them in HubSpot too to keep them consistent.")}</small>}</label>}{type==="project"&&<><label>{t("客户","Customer")}<SelectControl locale={locale} required disabled={!!project} value={client} onChange={e=>setClient(e.target.value)}><option value="">{t("请选择已有客户","Choose an existing customer")}</option>{data.clients.filter(c=>c.status!=="Disabled"||c.id===client).map(c=><option key={str(c.id)} value={str(c.id)}>{str(c.name)}</option>)}</SelectControl></label><label>{t("优先级","Priority")}<SelectControl locale={locale} value={priority} onChange={e=>setPriority(e.target.value)}><option value="standard">{t("普通","Normal")}</option><option value="high">{t("高","High")}</option><option value="urgent">{t("紧急","Urgent")}</option></SelectControl></label>{project&&<HubSpotProjectLinkEditor locale={locale} summary={data.hubspot} project={project} languages={data.languages} canLink={canLinkHubSpot} owned={ownsHubSpotProject} announce={announce} saving={busy} refresh={()=>{refreshPlatform().catch(()=>{/* a read cancelled by a newer one is read again by the poll */});}}/>}</>}{type==="video"&&original&&<div className="pm-form-grid"><label>{t("时长（秒）","Duration (seconds)")}<input required={(!managed && !pending) || video?.duration_seconds != null} type="number" min="1" max="7200" value={duration} onChange={e=>setDuration(e.target.value)}/></label>
        <div data-video-aspect="">
          {managed ? <><span>{t("画幅","Aspect ratio")}</span><VideoAspect value={ratio} source={video?.aspect_source} locale={locale}/></> : <>
            <label>{t("画幅","Aspect ratio")}<SelectControl locale={locale} value={ratio} aria-describedby={pending?`${formId}-aspect-note`:undefined} onChange={e=>setRatio(e.target.value)}>
              {pending && !manualRatios.includes(str(video?.aspect_ratio)) && <option value={str(video?.aspect_ratio)}>{str(video?.aspect_ratio).trim() ? str(video?.aspect_ratio) : t("未指定","Not specified")}</option>}
              {manualRatios.map(value=><option key={value}>{value}</option>)}
            </SelectControl></label>
            {/* The select shows the value; only the status follows it (2026-11-28). */}
            {pending && <small id={`${formId}-aspect-note`} className="video-aspect-note">{t("待确认","Pending confirmation")}</small>}
          </>}
        </div></div>}{(type!=="video"||!original)&&<label>{t("截止日期","Deadline")}<input required type="date" value={due} onChange={e=>setDue(e.target.value)}/></label>}{addingVideo&&<VideoSpecRows locale={locale} specs={specs} onChange={next=>{setDirty(true);setSpecs(next);}}/>}{type==="language"&&!original&&<fieldset><legend>{t("语言版本（可多选）","Languages (multiple)")}</legend><div className="pm-checks">{languageCodes.map(code=><label key={code}><input type="checkbox" disabled={type==="language"&&data.languages.some(task=>task.video_id===video?.id&&task.language_code===code)} checked={languages.includes(code)} onChange={e=>setLanguages(e.target.checked?[...languages,code]:languages.filter(value=>value!==code))}/>{languageLabel(code,"",locale)}</label>)}</div></fieldset>}{type!=="video"&&<label>{t("制作要求","Production requirements")}<textarea required={type==="project"} value={requirements} onChange={e=>setRequirements(e.target.value)}/></label>}{dateChanged&&dateInventory&&<ProjectDeadlineSync inventory={dateInventory} reviewed={dateReview} onReview={setDateReview} dueDate={due} projectStatus={str(project?.status)} tasks={data.languages} videos={data.videos} locale={locale}/>}{project&&type==="project"&&<p className="pm-info">{t("客户归属保持不变；日期未改变时不执行同步。","Customer ownership is unchanged. Unchanged dates do not trigger synchronization.")}</p>}{error&&<InlineError message={error}/>}</fieldset></form></ProjectModal>;
}

function ProjectTaskDetails({task,data,locale,tab,setTab,onClose,onEdit,onAssign,onLifecycle,renderFile,canManage,assignmentReady,currentProject,onOpenPublisher,mutate}:{assignmentReady:boolean;currentProject:boolean;onOpenPublisher:()=>void;mutate:Mutation;task:Row;data:Platform;locale:Locale;tab:string;setTab:(tab:string)=>void;onClose:()=>void;onEdit:()=>void;onAssign:()=>void;onLifecycle:()=>void;renderFile:(file:Row)=>ReactNode;canManage:boolean}) {
  const zh=locale==="zh",t=(a:string,b:string)=>zh?a:b;
  const project = data.projects.find(p=>p.id === task.project_id);
  const publisherProject = project?.source_system === "deseret_book";
  const publisherStage = stageNames[str(project?.deseret_stage)];
  const revisionFeedback=pendingCustomerRevision(data,task);
  const reports=groupDailyReports(data.checkpoints.filter(row=>row.language_project_id===task.id));
  const files=data.fileRecords.filter(file=>file.language_project_id===task.id&&!file.deleted_at);
  const attachments=(id:unknown):Row[]=>data.checkpointFiles.filter(file=>file.checkpoint_id===id).map(file=>({...file,current_version_id:file.file_version_id}));
  const finals=(data.projectFinalSubmissions||[]).filter(row=>row.language_project_id===task.id);
  const assignments=data.assignmentHistory.filter(row=>row.language_project_id===task.id),handovers=data.handovers.filter(row=>row.language_project_id===task.id);
  const history=[...assignments.map(row=>({...row,kind:"assignment"})),...handovers.map(row=>({...row,kind:"handover"})),...data.audit.filter(row=>row.subject===task.id&&["project.pause","project.resume","project.terminate"].includes(str(row.action))).map(row=>({...row,kind:"status"}))].sort((a:Row,b:Row)=>str(b.created_at).localeCompare(str(a.created_at))) as Row[];
  const person=(email:unknown)=>str(data.team.find(row=>row.email===email)?.name||email)||t("未分配","Unassigned");
  const handoverFiles=(row:Row):Row[]=>{try{const parsed=JSON.parse(str(row.attachments_json)||"[]");return Array.isArray(parsed)?parsed.filter(file=>file&&typeof file==="object"):[];}catch{return [];}};
  return <ProjectModal wide className="pm-task-dialog" title={`${str(task.video_name)} · ${languageLabel(task.language_code,task.language,locale)}`} onClose={onClose} footer={<>{canManage&&<><button onClick={onEdit}>{t("编辑版本信息","Edit version")}</button><button disabled={closed(task)} onClick={onLifecycle}>{task.status==="已暂停"?t("恢复制作","Resume"):t("暂停 / 终止","Pause / terminate")}</button></>}<span className="pm-grow"/>{canManage&&<button className="pm-primary" disabled={closed(task) || !assignmentReady} onClick={onAssign}>{task.editor_email?t("人员调度","Reassign"):t("分配人员","Assign")}</button>}<button onClick={onClose}>{t("关闭","Close")}</button></>}>
    <div className="pm-task-meta"><div><small>{t("业务状态","Status")}</small><Status value={publisherStatus(task) || str(task.status)} locale={locale}/>{Number(task.rework_count)>0 && <small>{t(`返修 ${task.rework_count} 次`,`Rework rounds: ${task.rework_count}`)}</small>}</div><div><small>{t("制作进度","Progress")}</small><Progress value={task.production_progress} locale={locale}/></div><div><small>{t("剪辑师","Editor")}</small><b>{person(task.editor_email)}</b></div><div><small>{t("质检员","Reviewer")}</small><b>{person(task.reviewer_email)}</b></div><div><small>{t("截止日期","Deadline")}</small><b>{dueDate(task.due_date)||"—"}</b></div></div>

    <div className="pm-tabs" role="tablist">{[["overview",t("概览","Overview")],...(data.account.access==="project"&&canManage?[["review",t("客户审片与讨论","Client review and discussion")]]:[]),["flow",t("制作流程","Production workflow")],["reports",t("工作日报","Daily reports")],["files",t("任务文件","Task files")],["history",t("人员与交接记录","Assignment & handovers")]].map(([id,label])=><button key={id} role="tab" aria-selected={tab===id} onClick={()=>setTab(id)}>{label}</button>)}</div>
    <div role="tabpanel">{tab==="review"&&data.account.access==="project"&&canManage&&<TaskReviewPanel key={data.account.email+":"+str(task.id)} reviewRole="pm" taskId={str(task.id)} locale={locale}/>} {revisionFeedback&&<CustomerRevisionReview key={str(revisionFeedback.id)} feedback={revisionFeedback} task={task} locale={locale} mutate={mutate}/>} {tab==="flow" && (publisherProject
      ? <section className="pm-detail-card"><h3>{publisherStage ? t(...publisherStage) : t("出版社审核","Publisher review")}</h3><button className="pm-link" onClick={onOpenPublisher}>{currentProject ? t("查看出版社资料与审核","View publisher brief & review") : t("打开项目","Open project")}</button></section>
      : <ProjectProductionFlow key={str(task.id)} taskId={str(task.id)} locale={locale}/>)} {tab==="overview"&&<div className="pm-task-overview"><section className="pm-detail-card"><h3>{t("当前制作情况","Current production")}</h3><p>{str(task.requirements)}</p><div className="pm-info">{reports[0]?`${reports[0].date} · ${person(reports[0].latest.editor_email)}：${str(reports[0].latest.completed_work)}`:t("尚未提交工作日报。","No daily reports yet.")}</div></section><section className="pm-detail-card"><h3>{t("成片版本记录","Final versions")}</h3>{finals.length?finals.map(row=><div className="pm-record" key={str(row.id)}><b>v{str(row.version_number)} · {person(row.submitted_by)} · {str(row.submitted_at)}</b><p>{str(row.notes)}</p><FileList locale={locale} renderFile={renderFile} files={[{...row,current_version_id:row.final_version_id}]}/></div>):<p className="pm-muted">{t("尚未提交成片","No final version submitted")}</p>}<small>{t("制作进度来自剪辑师填报，业务状态由制作和质检事件更新。","Reported production progress and workflow status are tracked separately.")}</small></section></div>}
    {tab==="reports"&&<>{reports.length?reports.map(report=><article className="pm-record" key={report.date}><div className="pm-record-head"><b>{report.date} · {person(report.latest.editor_email)}</b><Progress value={report.latest.production_progress} locale={locale}/></div><p>{str(report.latest.completed_work)}</p><FileList files={attachments(report.latest.id)} locale={locale} renderFile={renderFile}/>{report.revisions.length>1&&<details><summary>{t(`查看 ${report.revisions.length-1} 次历史修订`,`View ${report.revisions.length-1} earlier revisions`)}</summary>{report.revisions.filter(row=>row.id!==report.latest.id).reverse().map(row=><div className="pm-record" key={str(row.id)}><b>{str(row.created_at)} · {person(row.editor_email)}</b><Progress value={row.production_progress} locale={locale}/><p>{str(row.completed_work)}</p><FileList files={attachments(row.id)} locale={locale} renderFile={renderFile}/></div>)}</details>}</article>):<p className="pm-empty">{t("暂无工作日报","No daily reports")}</p>}</>}
    {tab==="files"&&<FileDataBoundary locale={locale}><h3>{t("任务文件","Task files")}</h3><FileList files={files} locale={locale} renderFile={renderFile}/><h3>{t("日报与交接附件","Report & handover attachments")}</h3><FileList files={[...new Map(data.checkpointFiles.filter(file=>file.language_project_id===task.id).map(file=>[str(file.file_version_id),{...file,current_version_id:file.file_version_id}])).values()]} locale={locale} renderFile={renderFile}/></FileDataBoundary>}
    {tab==="history"&&<>{history.length?history.map(row=><article className="pm-record" key={`${row.kind}:${row.id}`}><div className="pm-record-head"><b>{row.kind==="assignment"?t("人员分配 / 调度","Assignment"):row.kind==="handover"?t("交接记录","Handover"):t(str(row.action).replace("project.pause","暂停制作").replace("project.resume","恢复制作").replace("project.terminate","终止版本"),str(row.action))}</b><small>{str(row.created_at)} · {person(row.changed_by||row.initiated_by||row.actor_email)}</small></div>{row.kind==="assignment"?<><p>{t("剪辑师：","Editor: ")}{person(row.previous_editor_email)} → {person(row.new_editor_email)}</p><p>{t("质检员：","Reviewer: ")}{person(row.previous_reviewer_email)} → {person(row.new_reviewer_email)}</p></>:row.kind==="handover"?<><p>{person(row.from_user_email)} → {person(row.to_user_email)} · {str(row.status)}</p><p>{str(row.risk_notes)}</p><p>{row.handover_type==="pm_confirmed"?t("项目管理人员确认后已立即生效","Applied immediately after project manager confirmation"):str(row.accept_notes)}</p><FileList files={[...new Map([...attachments(row.checkpoint_id),...handoverFiles(row)].map(file=>[str(file.file_version_id),file])).values()]} locale={locale} renderFile={renderFile}/></>:null}<p>{str(row.reason||row.details)}</p></article>):<p className="pm-empty">{t("暂无人员或交接记录","No assignment or handover records")}</p>}</>}
    </div>
  </ProjectModal>;
}

type RoleDraft = {assignee:string; reason:string; notes:string; selectedFiles:string[]; localFiles:File[]; uploadTask:string; uploaded:{file:File;id:string}[]};
const newRoleDraft = (task:string):RoleDraft => ({assignee:"",reason:"",notes:"",selectedFiles:[],localFiles:[],uploadTask:task,uploaded:[]});
/** Iteration A (2026-12-10): today's business date in Singapore, the default production start day. */
function businessToday(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
function ProjectAssignment({ids,data,locale,mutate,onClose,onDone,refreshPlatform}:{ids:string[];data:Platform;locale:Locale;mutate:Mutation;onClose:()=>void;onDone:()=>void;refreshPlatform:()=>Promise<Platform>}) {
  const active = useActiveMaintenanceDialog(), lock = useRef(false);
  const zh=locale==="zh",t=(a:string,b:string)=>zh?a:b,formId=useId();
  const [tasks,setTasks]=useState(()=>data.languages.filter(task=>ids.includes(str(task.id))));
  const [drafts,setDrafts]=useState(()=>({editor:newRoleDraft(ids[0]),reviewer:newRoleDraft(ids[0])}));
  const [confirm,setConfirm]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[dirty,setDirty]=useState(false);
  const [notice,setNotice]=useState("");
  const [needsRead,setNeedsRead]=useState(false),[done,setDone]=useState(false);
  // Iteration A (2026-12-10): the day production starts, recorded once for tasks this assignment moves into production.
  const today=businessToday(),[startDate,setStartDate]=useState(today);
  const maxUploadLabel=uploadSizeLabel(useUploadLimit());
  const update=(role:AssignmentRole,patch:Partial<RoleDraft>)=>{setDirty(true);setDrafts(old=>({...old,[role]:{...old[role],...patch}}));};
  const selected=assignmentRoles.filter(role=>drafts[role].assignee);
  // 2026-12-10: the table already shows who is assigned, so a first assignment saves from this step. Replacing someone
  // (a handover with a reason, notes and files) keeps its separate confirmation.
  const replacing=selected.some(role=>tasks.some(task=>task[role+"_email"]&&task[role+"_email"]!==drafts[role].assignee));
  const recordedStart=(task:Row)=>/^\d{4}-\d{2}-\d{2}$/.test(str(task.production_start_date))?str(task.production_start_date):"";
  // Not started and no day recorded: the field is shown for these. The day is sent only for those this assignment moves into
  // production (both roles filled once it applies).
  const notStarted=tasks.filter(task=>["待分配","待补充资料"].includes(str(task.status)) && !recordedStart(task));
  const startable=notStarted.filter(task=>Boolean(drafts.editor.assignee||task.editor_email) && Boolean(drafts.reviewer.assignee||task.reviewer_email));
  const startValid=/^\d{4}-\d{2}-\d{2}$/.test(startDate) && startDate>=shiftDay(today,-366) && startDate<=shiftDay(today,366);
  const person=(email:unknown)=>str(data.team.find(row=>row.email===email)?.name||email)||t("未分配","Unassigned");
  const roleName=(role:AssignmentRole)=>role==="editor"?t("剪辑师","Editor"):t("质检员","Reviewer");
  const oneProject=new Set(tasks.map(task=>str(task.project_id))).size<=1;
  const pending=data.handovers.some(row=>ids.includes(str(row.language_project_id))&&row.status==="pending");
  const locked=data.languages.some(task=>ids.includes(str(task.id))&&(closed(task)||closed(data.projects.find(row=>row.id===task.project_id)??{})));
  const fileResource = useContext(PlatformFilesContext)?.details;
  const fileState = useFileRead(fileResource);
  const filesReady = fileState.status === "ready";
  const blocked=locked||pending||tasks.length>20||needsRead||busy||!filesReady||(startable.length>0&&!startValid);
  const attachments:Row[]=[...new Map([...data.fileRecords.filter(file=>ids.includes(str(file.language_project_id))),...data.checkpointFiles.filter(file=>ids.includes(str(file.language_project_id))).map(file=>({...file,current_version_id:file.file_version_id}) as Row)].filter(file=>file.current_version_id).map(file=>[str(file.current_version_id),file])).values()];
  useDraftRisk(!done&&(busy||dirty));
  const close=()=>{if(!lock.current&&(done||!dirty||window.confirm(t("尚未确认，放弃本次人员安排？","Discard this unconfirmed assignment?"))))onClose();};
  const review=async()=>{
    setNeedsRead(true);
    try {
      const snapshot=await refreshPlatform();
      if(!active.current)return;
      const latest=snapshot.languages.filter(task=>ids.includes(str(task.id)));
      if(latest.length!==tasks.length)throw Error();
      const {completed,ownerChanged}=reconcileAssignments(tasks,latest,{editor:drafts.editor.assignee,reviewer:drafts.reviewer.assignee});
      const resolved=completed.map(role=>roleName(role)+" → "+person(drafts[role].assignee)).join(" · ");
      setTasks(latest);setNeedsRead(false);
      for(const role of completed)update(role,{assignee:""});
      if(completed.length===selected.length){setDone(true);setError("");setNotice(t("已生效：","Already assigned: ")+resolved);return;}
      const pendingHandover=snapshot.handovers.some(row=>ids.includes(str(row.language_project_id))&&row.status==="pending");
      if(ownerChanged||pendingHandover||latest.some(closed))setConfirm(false);
      setError("");setNotice((resolved?t("已生效：","Already assigned: ")+resolved+" · ":"")+t("任务信息已更新，请核对最新安排后再次确认。","Task updated. Review the latest assignments before confirming again."));
    } catch {if(active.current)setError(t("刷新失败。填写内容已保留，请手动刷新核对。","Refresh failed. Your input is retained. Refresh to verify."));}
  };
  const save=async()=>{
    if(!active.current||lock.current||blocked||done)return;
    lock.current=true;setBusy(true);setError("");setNotice("");
    try {
      const assignments=[];
      const pendingIds = new Set<string>();
      for(const role of selected){
        const {assignee,reason,notes,selectedFiles,uploaded,localFiles,uploadTask}=drafts[role];
        const remaining = tasks.filter(task => task[role+"_email"] !== assignee);
        if (!remaining.length) continue;
        const targetIds = remaining.map(task => str(task.id));
        targetIds.forEach(id => pendingIds.add(id));
        const change = {role,assigneeEmail:assignee,...(remaining.length === tasks.length ? {} : {targetIds})};
        const reassign=remaining.some(task=>task[role+"_email"]);
        const setUploaded=(uploaded:RoleDraft["uploaded"])=>update(role,{uploaded});
        if(!reassign){assignments.push(change);continue;}
        const saved=[...uploaded];
        for(const file of localFiles.filter(file=>!saved.some(row=>row.file===file))){
          if(!active.current)throw new Error("Dialog closed.");
          const folder=data.folders.find(folder=>folder.language_project_id===uploadTask&&folder.folder_code==="03.local");
          if(!folder)throw Error(t("找不到交接文件目录，请刷新后重试。","The handover folder is unavailable. Refresh and retry."));
          const body=new FormData();body.set("file",file);body.set("languageProjectId",uploadTask);body.set("folderId",str(folder.id));
          const response=await uploadWithFeedback("/api/files",{method:"POST",body},file),result=await response.json() as {id?:string;error?:string};
          if(!active.current)throw new Error("Dialog closed.");
          if(!response.ok||!result.id)throw Error(result.error||t("上传结果未确认，请先核对文件。","Upload unconfirmed. Check the files first."));
          saved.push({file,id:result.id});setUploaded([...saved]);
        }
        assignments.push({...change,reason,notes,attachmentIds:[...new Set([...selectedFiles,...saved.filter(row=>localFiles.includes(row.file)).map(row=>row.id)])]});
      }
      if(!active.current)return;
      const result=await mutate("project.schedule",{targets:JSON.stringify(tasks.filter(task=>pendingIds.has(str(task.id))).map(task=>({id:task.id,revision:Number(task.revision)}))),assignments:JSON.stringify(assignments),...(startable.length?{productionStartDate:startDate}:{})});
      if(!active.current)return;
      if(result)onDone();else await review();
    } catch(error){
      if(!active.current)return;
      if(["ASSIGNMENT_TASK_CHANGED","ASSIGNEE_ALREADY_ASSIGNED","REASSIGNMENT_REQUIRES_HANDOVER","HANDOVER_PENDING","TASK_CLOSED","STALE_RECORD","SUBMISSION_UNCONFIRMED","RESULT_UNKNOWN"].includes(str((error as {code?:string})?.code)))await review();
      else setError(error instanceof Error?error.message:t("保存失败","Save failed"));
    } finally {lock.current=false;if(active.current)setBusy(false);}
  };
  return <ProjectModal wide title={tasks.length>1?t("批量人员安排","Batch personnel assignment"):t("人员安排","Personnel assignment")} onClose={close} busy={busy} footer={done?<button onClick={onDone}>{t("完成","Done")}</button>:<>
    <button type="button" disabled={busy} onClick={confirm?()=>setConfirm(false):close}>{confirm?t("返回修改","Back"):t("取消","Cancel")}</button>
    {/* Each state has its own button element (keys): a click on one must never act as the button that replaces it when
        the state changes inside the click, e.g. "Refresh and verify" turning into the submit button. */}
    {needsRead?<button key="refresh" type="button" disabled={busy} onClick={async()=>{if(lock.current)return;lock.current=true;setBusy(true);try{await review();}finally{lock.current=false;setBusy(false);}}}>{t("刷新核对","Refresh and verify")}</button>:confirm?<button key="confirm" type="button" className="pm-primary" disabled={blocked} onClick={()=>void save()}>{t("确认分配并生效","Confirm assignment")}</button>:<button key="submit" className="pm-primary" type="submit" form={formId} aria-busy={busy||undefined} disabled={blocked||!selected.length}>{replacing?t("下一步：确认安排","Next: confirm assignments"):t("确认分配并生效","Confirm assignment")}</button>}
  </>}>
    <p className="pm-info">{t("按语言版本安排人员，确认后立即生效。原日报、成片和制作进度均保留。","Assignments take effect per language version on confirmation. Reports, finals and progress are retained.")}</p>
    {/* 2026-12-10 (UI pass): an aligned table — task, each role's current → new assignee, progress. */}
    <div className="pm-targets" role="table" aria-label={t("本次安排的语言版本","Language versions in this assignment")}>
      <div className="pm-target-head" role="row">
        <span role="columnheader">{oneProject?<>{str(tasks[0]?.project_name)}<i>{t(` · ${tasks.length} 项`,` · ${tasks.length} ${tasks.length===1?"task":"tasks"}`)}</i></>:t(`语言版本 · ${tasks.length} 项`,`${tasks.length} language versions`)}</span>
        {assignmentRoles.map(role=><span key={role} role="columnheader">{roleName(role)}</span>)}
        <span role="columnheader">{t("制作进度","Progress")}</span>
      </div>
      {tasks.map(task=><div className="pm-target-row" role="row" key={str(task.id)}>
        <div className="pm-target-name" role="cell"><b>{str(task.video_name)} · {languageLabel(task.language_code,task.language,locale)}</b>
          {!oneProject&&<small>{str(task.project_name)}</small>}
          {recordedStart(task)&&<small>{t(`开始制作日期 ${recordedStart(task)}（已记录，不修改）`,`Production started ${recordedStart(task)} (recorded; not changed)`)}</small>}</div>
        {assignmentRoles.map(role=>{
          const current=str(task[role+"_email"]),next=drafts[role].assignee,changing=Boolean(next)&&next!==current;
          return <span key={role} className="pm-target-role" role="cell" data-label={roleName(role)}>
            <span className={current?undefined:"pm-muted"}>{person(current)}</span>
            {changing&&<><span className="pm-target-arrow" role="img" aria-label={t("改为","changes to")}>→</span><b className="pm-target-new">{person(next)}</b></>}
          </span>;
        })}
        <span role="cell" className="pm-target-progress"><Progress value={task.production_progress} locale={locale}/></span>
      </div>)}
    </div>
    {locked&&<p role="alert">{t("任务已关闭，人员安排已锁定。","Closed tasks cannot be reassigned.")}</p>}
    {pending&&<p role="alert">{t("请先处理已有的待确认交接。","Resolve the existing pending handover first.")}</p>}
    {tasks.length>20&&<p role="alert">{t("每次最多选择20项。","Select up to 20 tasks.")}</p>}
    {!filesReady && <FileReadNotice locale={locale} failed={fileState.status === "error"} retry={() => { void fileResource?.read().catch(() => {}); }} />}
    {!done&&filesReady&&<form id={formId} className="pm-assignment-roles" onSubmit={event=>{
      event.preventDefault();
      if (blocked || !selected.length) return;
      for (const role of selected) {
        const draft = drafts[role];
        if (tasks.some(task => task[role+"_email"] && task[role+"_email"] !== draft.assignee) && (!draft.reason.trim() || !draft.notes.trim())) {
          setError(t("请填写变更原因和交接说明。","Enter a reason and handover notes."));return;
        }
      }
      setError("");
      if (replacing) setConfirm(true); else void save();
    }}>

      {assignmentRoles.map(role=>{
        const {assignee,reason,notes,selectedFiles,localFiles,uploaded,uploadTask}=drafts[role];
        if(confirm&&!assignee)return null;
        const field=role+"_email",reassign=tasks.some(task=>task[field]&&task[field]!==assignee);
        const candidates=data.team.filter(person=>person.access_group===(role==="editor"?"production":"quality")&&(!person.status||person.status==="active")&&(person.email===assignee||tasks.every(task=>task[field]!==person.email)));
        const setAssignee=(assignee:string)=>update(role,{assignee}),setReason=(reason:string)=>update(role,{reason}),setNotes=(notes:string)=>update(role,{notes});
        const setSelectedFiles=(selectedFiles:string[])=>update(role,{selectedFiles}),setLocalFiles=(localFiles:File[])=>update(role,{localFiles}),setUploadTask=(uploadTask:string)=>update(role,{uploadTask});
        const replacements = tasks.filter(task=>task[field] && task[field]!==assignee).length;
        return <fieldset key={role} disabled={busy}><legend>{roleName(role)}</legend><div className="pm-card-body">
          {tasks.length>1 && !confirm && <p className="pm-muted">{t(
            `首次分配 ${tasks.filter(task=>!task[field]).length} 项 · 更换 ${replacements} 项`,
            `${tasks.filter(task=>!task[field]).length} initial · ${replacements} replacements`)}
            {replacements>0 && t("。原因和交接说明仅用于更换人员的任务。",". Reason and notes apply only to replacements.")}</p>}
          {confirm?<div className="pm-record"><h3>{reassign?t("交接确认","Confirm handover"):t("分配确认","Confirm assignment")}</h3><p>{role==="editor"?t("剪辑师：","Editor: "):t("质检员：","Reviewer: ")}{person(assignee)}</p>{reassign&&<><p>{t("原因：","Reason: ")}{reason}</p><p>{t("交接说明：","Handover notes: ")}{notes}</p><p>{t(`关联附件 ${selectedFiles.length+localFiles.length} 份；原任务文件和历史记录全部保留。`,`${selectedFiles.length+localFiles.length} attachments; all existing files and history are retained.`)}</p><ul>{attachments.filter(file=>selectedFiles.includes(str(file.current_version_id))).map(file=><li key={str(file.current_version_id)}>{str(file.display_name||file.original_name)}</li>)}{localFiles.map((file,index)=><li key={index}>{file.name}</li>)}</ul></>}<p className="pm-muted">{t("操作人：","Confirmed by: ")}{data.account.name} · {t("立即生效","Effective immediately")}</p></div>:<>      <label>{reassign?t("新负责人","New assignee"):t("负责人","Assignee")}<SelectControl locale={locale} value={assignee} onChange={e=>setAssignee(e.target.value)}><option value="">{t("保持不变","Keep current")}</option>{candidates.map(person=><option key={str(person.email)} value={str(person.email)}>{str(person.name)} · {workloadText(personWorkload(data.languages, person, role), locale)}</option>)}</SelectControl></label>
      {!candidates.length&&<p className="pm-danger">{t("没有可用成员，请调整所选任务或角色。","No available assignees. Adjust the tasks or role.")}</p>}
      {assignee&&reassign&&<><label>{t("变更原因","Reason")}<textarea required value={reason} maxLength={2000} placeholder={role==="editor"?t("例如：原剪辑师请假，由新剪辑师接续制作","The editor is on leave; another editor will continue production."):t("例如：原质检员请假，由新质检员继续审核","The reviewer is on leave; another reviewer will continue review.")} onChange={e=>setReason(e.target.value)}/></label><label>{t("交接说明","Handover notes")}<textarea required value={notes} maxLength={10000} placeholder={role==="editor"?t("已完成内容、剩余工作、工程文件位置、注意事项","Completed work, remaining work, project files and important notes"):t("已审核内容、待审核版本、未解决问题、审核注意事项","Reviewed work, pending versions, unresolved issues and review notes")} onChange={e=>setNotes(e.target.value)}/></label><fieldset><legend>{t("关联现有日报 / 任务附件","Link existing report / task files")}</legend><div className="pm-attachment-choices">{attachments.map(file=><label key={str(file.current_version_id)}><input type="checkbox" checked={selectedFiles.includes(str(file.current_version_id))} onChange={e=>setSelectedFiles(e.target.checked?[...selectedFiles,str(file.current_version_id)]:selectedFiles.filter(id=>id!==file.current_version_id))}/>{str(file.display_name||file.original_name)}</label>)}{!attachments.length&&<p className="pm-muted">{t("暂无可关联附件","No files to link")}</p>}</div></fieldset>{tasks.length>1&&<label>{t("补充文件所属任务","Task for supplemental files")}<SelectControl locale={locale} disabled={localFiles.length>0} value={uploadTask} onChange={e=>setUploadTask(e.target.value)}>{tasks.map(task=><option value={str(task.id)} key={str(task.id)}>{str(task.video_name)} · {languageLabel(task.language_code,task.language,locale)}</option>)}</SelectControl></label>}<UploadDropzone locale={locale} multiple disabled={busy} title={t("补充交接文件","Supplemental handover files")} hint={t(`可多选 · 单文件须为 1 B–${maxUploadLabel}`,`Multiple files · 1 B–${maxUploadLabel} per file`)} onFiles={files=>{const sizeError=files.map(file=>uploadSizeError(file,directTransferEnabled(),locale)).find(Boolean);if(sizeError){setError(sizeError);return;}setLocalFiles([...localFiles,...files]);}}/><small>{t("确认时才上传并保存到任务文件；若人员变更失败，已上传文件仍保留，可继续关联。","Files upload on confirmation. If assignment fails, uploaded files remain available in the task.")}</small>{!busy&&<UploadQueue locale={locale} items={localFiles.map((file,index)=>({id:String(index),name:file.name,size:file.size,progress:0,phase:uploaded.some(row=>row.file===file)?"completed":"queued"}))} describe={item=>item.phase==="completed"?t("已上传 · 待人员安排确认","Uploaded · assignment pending"):t("待上传","Ready to upload")} remove={id=>setLocalFiles(localFiles.filter((_,index)=>String(index)!==id))}/>}</>}
</>}</div></fieldset>;
      })}
      {/* 2026-12-10 (UI pass): the start date is a third card beside the roles — title, count, field, helper text below it. */}
      {confirm
        ? startable.length>0 && <div className="pm-start-date"><span className="pm-card-title">{t("开始制作日期","Production start date")}</span>
            <div className="pm-card-body"><div className="pm-record"><h3>{startDate}</h3><p className="pm-muted">{t(`${startable.length} 项进入制作中`,`${startable.length} entering production`)}</p></div></div></div>
        : notStarted.length>0 && <div className="pm-start-date">
            <span className="pm-card-title">{t("开始制作日期","Production start date")}</span><div className="pm-card-body">
            {tasks.length>1&&<p className="pm-muted">{t(`本次 ${notStarted.length} 项未开始制作`,`${notStarted.length} not started yet`)}</p>}
            <label>{t("日期","Date")}
              <input type="date" required value={startDate} min={shiftDay(today,-366)} max={shiftDay(today,366)} aria-invalid={startable.length>0&&!startValid} onChange={e=>{setDirty(true);setStartDate(e.target.value);}}/></label>
            {startable.length>0&&!startValid&&<small className="pm-danger" role="alert">{t("请选择一年以内的有效日期。","Choose a valid date within a year.")}</small>}
          </div></div>}
    </form>}{notice&&<p className="pm-info" role="status">{notice}</p>}{error&&<InlineError message={error}/>}
  </ProjectModal>;
}

function ProjectLifecycle({task,locale,mutate,onClose}:{task:Row;locale:Locale;mutate:Mutation;onClose:()=>void}) {
  const active = useActiveMaintenanceDialog();
  const zh=locale==="zh",t=(a:string,b:string)=>zh?a:b,id=useId(),pausable=(task.source_system==="deseret_book" && task.status==="待客户预览") || ["待补充资料","待分配","制作中","质检驳回","客户要求修改"].includes(str(task.status));
  const [action,setAction]=useState(task.status==="已暂停"?"project.resume":pausable?"project.pause":"project.terminate"),[reason,setReason]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
  return <ProjectModal title={t("语言版本状态管理","Language task status")} onClose={onClose} busy={busy} footer={<><button disabled={busy} onClick={onClose}>{t("取消","Cancel")}</button><button form={id} type="submit" className="pm-primary" disabled={busy}>{t("确认","Confirm")}</button></>}><form id={id} onSubmit={async event=>{event.preventDefault();if(!active.current||busy)return;setBusy(true);try{const result=await mutate(action,{languageProjectId:str(task.id),notes:reason});if(!active.current)return;if(result)onClose();else setError(t("未能更新，请核对提示后重试。","Update failed. Review the message."));}catch(error){setError(error instanceof Error?error.message:t("未能更新，请重试。","Update failed. Please retry."));}finally{setBusy(false);}}}><p>{str(task.video_name)} · {languageLabel(task.language_code,task.language,locale)}</p><label>{t("操作","Action")}<SelectControl locale={locale} value={action} onChange={e=>setAction(e.target.value)}>{task.status==="已暂停"&&<option value="project.resume">{t("恢复制作","Resume production")}</option>}{pausable&&<option value="project.pause">{t("暂停制作","Pause production")}</option>}<option value="project.terminate">{t("终止版本","Terminate version")}</option></SelectControl></label><label>{t("原因","Reason")}<textarea required value={reason} onChange={e=>setReason(e.target.value)}/></label><p className="pm-info">{action==="project.terminate"?t("终止后锁定人员分配；保留全部历史与文件。","Termination locks assignment; history and files are retained."):t("保留当前进度和人员，恢复后继续原状态。","Progress and assignees are retained; resuming restores the previous status.")}</p>{error&&<InlineError message={error}/>}</form></ProjectModal>;
}
