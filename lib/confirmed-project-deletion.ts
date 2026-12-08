type DataRow = Record<string, unknown>;

const relatedTables = ["files", "folders", "fileRecords", "fileVersions", "deliveredFiles",
  "projectSourceDocuments", "projectConfirmedAnalyses", "projectFinalSubmissions", "checkpoints",
  "checkpointDrafts", "checkpointFiles", "taskMaterialLinks", "handovers", "assignmentHistory",
  "quality", "customerFeedback", "deliveryRecords", "shares", "publications", "recycledFiles",
  "recycledFolders", "standards", "projectRequests", "projectRequestRevisions",
  "projectRequestAnalyses", "projectRequestDocuments", "notifications"] as const;
type RelatedRows = Partial<Record<typeof relatedTables[number], DataRow[]>>;

interface DeletionSnapshot extends RelatedRows {
  projects: DataRow[];
  clients: DataRow[];
  videos: DataRow[];
  languages: DataRow[];
  pendingQuality: DataRow[];
  metrics: {
    activeProjects: number; pendingQuality: number; awaitingCustomerPreview: number; readyToDeliver: number;
    checkpointsMissing?: number; checkpointsDue?: number; pendingHandovers?: number; unreadNotifications?: number;
  };
}

// Project IDs are permanent. The owner of this set is a single authenticated Workspace mount.
export function withoutDeletedProjects<T extends DeletionSnapshot>(snapshot: T, deleted: ReadonlySet<string>): T {
  if (!deleted.size) return snapshot;
  const removed = snapshot.projects.filter(project => deleted.has(String(project.id)));

  const survives = (row: DataRow) => !deleted.has(String(row.project_id));
  const languages = snapshot.languages.filter(survives);
  const pendingQuality = snapshot.pendingQuality.filter(survives);
  const removedLanguages = snapshot.languages.filter(row => !survives(row));
  const clients = snapshot.clients.map(client => {
    const count = removed.filter(project => project.client_id === client.id).length;
    return count && typeof client.project_count === "number"
      ? {...client, project_count: Math.max(0, client.project_count - count)}
      : client;
  });
  const taskIds = new Set(removedLanguages.map(task => task.id));
  const requestIds = new Set(snapshot.projectRequests?.filter(row => !survives(row)).map(row => row.id));
  const notificationTargets = new Set<unknown>([...deleted, ...taskIds, ...requestIds]);
  for (const row of [...snapshot.videos, ...(snapshot.files ?? []), ...(snapshot.fileRecords ?? [])]) {
    if (!survives(row) || taskIds.has(row.language_project_id)) notificationTargets.add(row.id);
  }
  const related: RelatedRows = {};
  for (const key of relatedTables) {
    const rows = snapshot[key];
    if (rows) related[key] = rows.filter(row => survives(row) && !taskIds.has(row.language_project_id)
      && !requestIds.has(row.request_id) && (key !== "notifications" || !notificationTargets.has(row.target_id)));
  }
  const removedReportingTasks = removedLanguages.filter(row => ["制作中", "质检驳回", "客户要求修改"].includes(String(row.status)));
  let missing = 0, overdue = 0;
  for (const task of removedReportingTasks) {
    const latest = snapshot.checkpoints?.find(row => row.language_project_id === task.id && row.status !== "failed");
    if (!latest) missing++;
    else if (Date.now() - Date.parse(String(latest.created_at)) > 86_400_000) overdue++;
  }
  return {
    ...snapshot,
    ...related,
    projects: snapshot.projects.filter(project => !deleted.has(String(project.id))),
    clients, languages, pendingQuality,
    videos: snapshot.videos.filter(survives),
    metrics: {
      ...snapshot.metrics,
      ...(snapshot.metrics.checkpointsDue !== undefined && {checkpointsDue: Math.max(0, snapshot.metrics.checkpointsDue - overdue)}),
      ...(snapshot.metrics.checkpointsMissing !== undefined && {checkpointsMissing: Math.max(0, snapshot.metrics.checkpointsMissing - missing)}),
      ...(related.handovers && {pendingHandovers: related.handovers.filter(row => row.status === "pending").length}),
      ...(related.notifications && {unreadNotifications: related.notifications.filter(row => !Number(row.is_read)).length}),
      activeProjects: Math.max(0, snapshot.metrics.activeProjects - removed.filter(project =>
        !["已交付", "已归档", "已终止"].includes(String(project.workflow_status))).length),
      pendingQuality: pendingQuality.length,
      awaitingCustomerPreview: Math.max(0, snapshot.metrics.awaitingCustomerPreview - removedLanguages.filter(task => task.status === "待客户预览").length),
      readyToDeliver: Math.max(0, snapshot.metrics.readyToDeliver - removedLanguages.filter(task => task.status === "待交付").length),
    },
  };
}
