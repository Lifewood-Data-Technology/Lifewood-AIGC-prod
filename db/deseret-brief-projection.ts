import { producerBoundValue, producerBoundValues, projectDeseretBrief } from "../lib/deseret-producer-brief";
import type { Database } from "./database";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const records = (value: unknown): Row[] => Array.isArray(value) ? value.filter(record) : [];

// Moved to the library on 2026-11-28 so the aspect-ratio rule can apply it too; kept exported here for existing callers.
export { projectDeseretBrief };

export function productionRequirements(brief: unknown, fallbackTitle: string) {
  const source = record(brief) ? brief : {};
  const project = record(source.project) ? source.project : {};
  const creative = record(source.creative) ? source.creative : {};
  const paragraphs = [...producerBoundValues(source,"book.synopsis", source.story), producerBoundValue(source,"project.conceptNotes"),
    ...producerBoundValues(source,"direction.coreMessage", project.coreMessage, creative.coreMessage),
    producerBoundValue(source,"direction.requiredScenes"), producerBoundValue(source,"direction.authorPreferences"),
    producerBoundValue(source,"direction.avoidContent"), producerBoundValue(source,"direction.closingMessage"),
    producerBoundValue(source,"direction.vision"), producerBoundValue(source,"book.sellingPoint")]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(value => value.trim());
  return [...new Set(paragraphs)].join("\n\n") || fallbackTitle;
}

function snapshotSummary(snapshot: Row) {
  const title = record(snapshot.project) && typeof snapshot.project.title === "string" ? snapshot.project.title : "";
  return productionRequirements(projectDeseretBrief(snapshot.brief), title);
}

export function readableDeseretRequirements(value: unknown, snapshots: unknown[]) {
  if (typeof value !== "string") return value;
  const known = snapshots.find(snapshot => record(snapshot) && record(snapshot.brief) && JSON.stringify(snapshot.brief) === value);
  return record(known) ? snapshotSummary(known) : value;
}

/** Query only projects in the authorized result set. The exact frozen JSON identifies historical native copies. */
export async function projectReadableDeseretRequirements(db: Database, rows: Row[], projectColumn: string, field: string, includeVideos = false) {
  const ids = new Set<string>();
  for (const row of rows) {
    const value = row[field];
    if (row[projectColumn] && (typeof value === "string" && value.startsWith("{") ||
        includeVideos && typeof row.videos_json === "string" && row.videos_json.trimStart().startsWith("["))) {
      ids.add(String(row[projectColumn]));
    }
  }
  if (!ids.size) return;
  const idList = JSON.stringify([...ids]);
  const snapshots = (await db.prepare(`SELECT project_id,snapshot_json FROM deseret_handoff_history
    WHERE project_id IN (SELECT value FROM json_each(?))
    UNION ALL SELECT id AS project_id,snapshot_json FROM deseret_project_links
    WHERE id IN (SELECT value FROM json_each(?))`).bind(idList, idList).all<{ project_id: string; snapshot_json: string }>()).results;
  const byProject = new Map<string, Map<string, string>>();
  for (const { project_id, snapshot_json } of snapshots) {
    let snapshot: unknown;
    try { snapshot = JSON.parse(snapshot_json); } catch { continue; }
    if (!record(snapshot) || !record(snapshot.brief)) continue;
    const bytes = JSON.stringify(snapshot.brief);
    const summaries = byProject.get(project_id) ?? new Map<string, string>();
    if (!summaries.has(bytes)) summaries.set(bytes, snapshotSummary(snapshot));
    byProject.set(project_id, summaries);
  }
  for (const row of rows) {
    const summaries = byProject.get(String(row[projectColumn]));
    if (!summaries) continue;
    const value = row[field];
    if (typeof value === "string" && summaries.has(value)) row[field] = summaries.get(value);
    if (!includeVideos || typeof row.videos_json !== "string") continue;
    let videos: unknown;
    try { videos = JSON.parse(row.videos_json); } catch { continue; }
    let changed = false;
    for (const video of records(videos)) {
      if (typeof video.brief !== "string" || !summaries.has(video.brief)) continue;
      video.brief = summaries.get(video.brief);
      changed = true;
    }
    if (changed) row.videos_json = JSON.stringify(videos);
  }
}
