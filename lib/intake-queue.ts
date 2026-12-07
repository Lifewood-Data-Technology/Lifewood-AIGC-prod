// PM request-intake queue (TECH_SPEC §7.1, D-IA-2 / D-IA-3): one row per item that goes through an
// intake decision, whatever its source. Sales/HubSpot briefs come from project_requests; Deseret Book
// projects are created on arrival, so their intake state lives on the integration and is merged in here.
// The pm_direct rows that project.create writes never go through intake and are left out (D-IA-3);
// they stay in the database and PM-created projects reach theirs from the project page.
// Pure presentation logic: no server data is changed.

type Row = Record<string, unknown>;
const str = (value: unknown) => (value == null ? "" : String(value));

/** Project statuses that leave the actionable queue (mirrors ProjectManagementWorkspace `closed` + paused). */
const inactiveProjectStatuses = new Set(["已交付", "已归档", "已终止", "已暂停"]);

export type DeseretIntakeRow = Row & {
  id: string;
  intake_source: "deseret";
  project_id: string;
  status: "submitted" | "needs_supplement" | "accepted" | "inactive";
  project_status: string;
  deseret_intake: string;
};

export const isDeseretIntakeRow = (row: Row): row is DeseretIntakeRow => row.intake_source === "deseret";

/** The editable pm_direct brief of a PM-created project, opened from the project page (D-IA-3). */
export const editableDirectRequest = (requests: Row[], projectId: unknown): Row | undefined =>
  requests.find(request => request.creation_mode === "pm_direct" && str(request.project_id) === str(projectId) && Number(request.direct_editable) === 1);

function deseretQueueStatus(project: Row): DeseretIntakeRow["status"] {
  const intake = str(project.deseret_intake);
  if (intake === "accepted") return "accepted";
  if (inactiveProjectStatuses.has(str(project.workflow_status || project.status))) return "inactive";
  if (intake === "needsSupplement") return "needs_supplement";
  return "submitted";
}

/**
 * Merge Deseret Book projects into the PM queue and leave out every `pm_direct` request row: for a
 * Deseret project it would show a pending publisher brief as "accepted" (D-IA-2); for a PM-created
 * project it only duplicates the project list (D-IA-3).
 */
export function pmIntakeQueue(requests: Row[], projects: Row[], languages: Row[] = []): Row[] {
  const deseret = projects.filter(project => project.source_system === "deseret_book");
  const kept = requests.filter(request => request.creation_mode !== "pm_direct");
  const rows: DeseretIntakeRow[] = deseret.map(project => {
    const id = str(project.id);
    return {
      ...project,
      id: `deseret:${id}`,
      intake_source: "deseret",
      project_id: id,
      title: project.name,
      title_zh: project.name_zh,
      title_en: project.name_en,
      requirements: project.specification,
      status: deseretQueueStatus(project),
      project_status: str(project.workflow_status || project.status),
      deseret_intake: str(project.deseret_intake),
      language_codes: JSON.stringify([...new Set(languages.filter(task => str(task.project_id) === id).map(task => str(task.language_code)).filter(Boolean))]),
      // The intake decision time, not unrelated project edits, orders the queue.
      updated_at: project.deseret_updated_at || project.updated_at,
    };
  });
  return [...kept, ...rows];
}
