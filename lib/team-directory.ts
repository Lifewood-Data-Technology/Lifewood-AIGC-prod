type Row = Record<string, unknown>;
export const teamRoles = ["client", "project", "production", "quality"];
export function teamDirectory(team: Row[], query = "", role = "", workload = false, tasks: Row[] = []) {
  const search = query.trim().toLocaleLowerCase();
  const loads = new Map(workload ? team.map(person => [person, personWorkload(tasks, person)] as const) : []);
  return team.filter(person => teamRoles.includes(String(person.access_group)) && person.status === "active" &&
    (!workload || ["production", "quality"].includes(String(person.access_group))) &&
    (!role || person.access_group === role) && `${person.name} ${person.email}`.toLocaleLowerCase().includes(search))
    .sort((a, b) => (workload ? compareWorkload(loads.get(a)!, loads.get(b)!) : 0) || String(a.name).localeCompare(String(b.name)));
}

/**
 * One definition of a person's workload, shared by every workload view and assignment list (feedback #25).
 * Only language tasks the person is assigned to in the given role count.
 * - Action required (the first number): editor = 待制作, 制作中, 质检驳回, 客户要求修改 (except a Deseret revision still
 *   waiting for the PM to assign it, 待分派返修); reviewer = 待质检.
 * - Open (the second number): every assigned task not yet closed (已交付, 已归档, 已终止), paused ones included.
 * The open tasks are grouped by stage for the drill-down; the action-required group comes first.
 */
export const closedStatuses: readonly string[] = ["已交付", "已归档", "已终止"];
export type WorkloadRole = "editor" | "reviewer";
export type WorkloadGroupKey = "action" | "editing" | "quality" | "customer" | "confirmation" | "setup" | "paused";
export type Workload = { role: WorkloadRole; actionable: Row[]; open: Row[]; groups: { key: WorkloadGroupKey; rows: Row[] }[] };

const awaitingAssignment = (task: Row) => task.source_system === "deseret_book" && task.status === "客户要求修改" && task.deseret_stage === "revision";
function stageOf(task: Row): Exclude<WorkloadGroupKey, "action"> {
  const status = String(task.status);
  if (status === "已暂停") return "paused";
  if (awaitingAssignment(task) || status === "待分配" || status === "待补充资料") return "setup";
  if (["待制作", "制作中", "质检驳回", "客户要求修改"].includes(status)) return "editing";
  if (status === "待质检") return "quality";
  if (status === "待客户预览") return "customer";
  return "confirmation";
}

export function workloadRole(person: Row): WorkloadRole | null {
  return person.access_group === "production" ? "editor" : person.access_group === "quality" ? "reviewer" : null;
}

/** `role` defaults to the person's account role; pass it when the list is for one role (an assignment field). */
export function personWorkload(tasks: Row[], person: Row, role: WorkloadRole | null = workloadRole(person)): Workload {
  const resolved = role ?? "editor";
  const open = role ? tasks.filter(task => task[role === "editor" ? "editor_email" : "reviewer_email"] === person.email && !closedStatuses.includes(String(task.status))) : [];
  const own = resolved === "editor" ? "editing" : "quality";
  const actionable = open.filter(task => stageOf(task) === own);
  const order: Exclude<WorkloadGroupKey, "action">[] = resolved === "editor" ? ["quality", "customer", "confirmation", "setup", "paused"] : ["editing", "customer", "confirmation", "setup", "paused"];
  return { role: resolved, actionable, open, groups: [{ key: "action" as const, rows: actionable }, ...order.map(key => ({ key, rows: open.filter(task => stageOf(task) === key) }))] };
}

export function workloadText(workload: Workload, locale: "zh" | "en") {
  const zh = locale === "zh";
  const first = workload.role === "editor" ? (zh ? "剪辑待办" : "To edit") : (zh ? "待质检" : "To review");
  return `${first} ${workload.actionable.length} · ${zh ? "未结项" : "Open"} ${workload.open.length}`;
}

export function workloadGroupLabel(key: WorkloadGroupKey, locale: "zh" | "en") {
  const labels: Record<WorkloadGroupKey, [string, string]> = { action: ["待本人处理", "Action required"], editing: ["等待剪辑", "Awaiting editing"], quality: ["等待质检", "Awaiting QA"],
    customer: ["等待客户", "Awaiting customer"], confirmation: ["等待确认与交付", "Awaiting confirmation or delivery"], setup: ["等待安排与资料", "Awaiting assignment or materials"], paused: ["已暂停", "Paused"] };
  return labels[key][locale === "zh" ? 0 : 1];
}

/** The earliest due date among the work the person has to act on now (the first number). */
export function workloadNearestDue(workload: Workload) {
  return workload.actionable.map(task => String(task.due_date || "")).filter(Boolean).sort()[0] || "";
}

/** The one-line definition shown with workload tables. */
export function workloadDefinition(locale: "zh" | "en") {
  return locale === "zh"
    ? "当前待办为本人现阶段需处理的语言版本；未结项为尚未交付的全部语言版本，含已暂停。"
    : "Action required is what the person must handle now; open counts every language version not yet delivered, paused ones included.";
}

/** Busiest first: by the work to act on now, then by open work. */
export function compareWorkload(a: Workload, b: Workload) {
  return b.actionable.length - a.actionable.length || b.open.length - a.open.length;
}
export function currentProjectAssignments(person: Row, tasks: Row[], projectId: string) {
  return tasks.filter(task => task.project_id === projectId && !["已交付", "已归档", "已终止"].includes(String(task.status)) &&
    (person.access_group === "production" ? task.editor_email === person.email : person.access_group === "quality" && task.reviewer_email === person.email));
}
