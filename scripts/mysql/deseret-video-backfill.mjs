import { producerAspectFormat, producerFieldMap } from '../../lib/deseret-producer-brief.ts';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function parse(value) {
  try { return JSON.parse(value); } catch { return undefined; }
}
const validId = value => typeof value === 'string' && value.trim().length > 0;
const validVersion = value => Number.isSafeInteger(value) && value > 0;

function initialMapping(link, history, events) {
  const atCreation = history.filter(h => h.received_at === link.created_at);
  if (atCreation.length !== 1 || !validId(link.created_at)) return;
  const [first] = atCreation;
  if (!validId(first.source_revision) || !validVersion(first.submission_version) ||
      history.some(h => h !== first && (!validVersion(h.submission_version) || h.submission_version <= first.submission_version))) return;
  // The owner's subsequent intake.accept action can emit another project.accepted at the same instant.
  const atStart = events.filter(e => e.project_id === link.id && e.event_type === 'project.accepted' && e.created_at === link.created_at)
    .map(e => ({ row: e, body: parse(e.body_json) }))
    .filter(({ body }) => body?.payload?.intakeState !== 'accepted');
  if (atStart.length !== 1) return;
  const [{ row, body }] = atStart;
  const payload = body?.payload;
  if (row.source_revision !== first.source_revision || body?.type !== row.event_type ||
      body.projectId !== link.deseret_project_id || body.sourceRevision !== row.source_revision || body.occurredAt !== row.created_at ||
      payload?.aigcProjectId !== link.id || payload.submissionVersion !== first.submission_version || payload.intakeState !== 'pending' ||
      !Array.isArray(payload.videoIds) || payload.videoIds.length !== 1 || !validId(payload.videoIds[0]) ||
      !Array.isArray(payload.languageTaskIds) || !payload.languageTaskIds.length || !payload.languageTaskIds.every(validId) ||
      new Set(payload.languageTaskIds).size !== payload.languageTaskIds.length) return;
  return { id: payload.videoIds[0], taskIds: payload.languageTaskIds };
}

function frozenRatio(link, history) {
  if (!validVersion(link.submission_version) || history.some(h => h.submission_version > link.submission_version)) return;
  const latest = history.filter(h => h.submission_version === link.submission_version);
  if (latest.length !== 1 || latest[0].source_revision !== link.source_revision || latest[0].snapshot_json !== link.snapshot_json) return;
  const snapshot = parse(link.snapshot_json);
  if (snapshot?.submissionVersion !== link.submission_version || !record(snapshot.brief)) return;
  const brief = snapshot.brief;
  if (brief.requirements != null) {
    const groups = brief.requirements.definition?.groups;
    if (!Array.isArray(groups) || !groups.every(g => Array.isArray(g?.fields) && g.fields.every(f => record(f) && validId(f.id))) ||
        !record(brief.requirements.answers)) return;
  } else if (!record(brief.project) || !producerFieldMap.requirements.some(([binding]) => Object.hasOwn(brief.project, binding.split('.')[1]))) {
    return;
  }
  // Same rule as the handoff (2026-11-28): only what the production brief shows as one plain text answer is proven.
  const format = producerAspectFormat(brief);
  if (format.confirmed) return format.text;
}

export function decideLegacyVideoAspect(link, histories, acceptedEvents, videos, manualIds, tasks = []) {
  const history = histories.filter(h => h.project_id === link.id);
  const mapping = initialMapping(link, history, acceptedEvents);
  const owned = videos.filter(v => v.project_id === link.id);
  const unknown = { imported: [], pending: [...new Set(owned.map(v => v.id).filter(id => !manualIds.has(id)))].sort(), correction: null };
  if (!mapping || tasks.some(t => mapping.taskIds.includes(t.id) && (t.video_id !== mapping.id || t.project_id !== link.id))) return unknown;
  const video = videos.find(v => v.id === mapping.id);
  if (!video) return { ...unknown, pending: [] }; // The original no longer exists. Never choose its successor.
  if (video.project_id !== link.id) return unknown;
  if (manualIds.has(video.id)) return { ...unknown, pending: [...new Set([...unknown.pending, video.id])].sort() };
  const known = { imported: [video.id], pending: [], correction: null };
  const ratio = frozenRatio(link, history);
  if (ratio === video.aspect_ratio) return known;
  if (ratio === undefined || video.aspect_ratio !== '16:9') return { ...known, pending: [video.id] };
  return { ...known, correction: { id: video.id, ratio, revision: Number(video.revision) } };
}

async function backfillProject(c, id) {
  const [[link]] = await c.execute('SELECT id,deseret_project_id,submission_version,source_revision,snapshot_json,created_at,imported_video_ids,pending_aspect_video_ids FROM deseret_project_links WHERE id=? FOR UPDATE', [id]);
  if (!link || link.imported_video_ids !== null || link.pending_aspect_video_ids !== null) return;
  const [videos] = await c.execute('SELECT id,project_id,aspect_ratio,revision FROM project_videos WHERE project_id=? ORDER BY id FOR UPDATE', [id]);
  const [history] = await c.execute('SELECT project_id,source_revision,submission_version,snapshot_json,received_at FROM deseret_handoff_history WHERE project_id=?', [id]);
  const [accepted] = await c.execute("SELECT project_id,source_revision,event_type,body_json,created_at FROM deseret_outbox WHERE project_id=? AND event_type='project.accepted' ORDER BY `sequence`", [id]);
  const [audits] = await c.execute("SELECT a.subject FROM audit_logs a JOIN project_videos v ON v.id=a.subject WHERE v.project_id=? AND a.action='project.video_added'", [id]);
  const mapping = initialMapping(link, history, accepted);
  let tasks = [];
  if (mapping) {
    [tasks] = await c.query('SELECT id,project_id,video_id FROM language_projects WHERE id IN (?)', [mapping.taskIds]);
    if (!videos.some(v => v.id === mapping.id)) {
      const [elsewhere] = await c.execute('SELECT id,project_id FROM project_videos WHERE id=?', [mapping.id]);
      videos.push(...elsewhere);
    }
  }
  const { imported, pending, correction } = decideLegacyVideoAspect(link, history, accepted, videos, new Set(audits.map(a => a.subject)), tasks);
  if (correction) {
    const [update] = await c.execute('UPDATE project_videos SET aspect_ratio=?,revision=revision+1,updated_at=? WHERE id=? AND project_id=? AND revision=?',
      [correction.ratio, new Date().toISOString(), correction.id, id, correction.revision]);
    if (update.affectedRows !== 1) throw Error('Video changed during 0012 backfill');
  }
  const [mark] = await c.execute('UPDATE deseret_project_links SET imported_video_ids=?,pending_aspect_video_ids=? WHERE id=? AND imported_video_ids IS NULL AND pending_aspect_video_ids IS NULL',
    [JSON.stringify(imported), JSON.stringify(pending), id]);
  if (mark.affectedRows !== 1) throw Error('Provenance changed during 0012 backfill');
}

export async function backfillDeseretVideoAspects(c) {
  let lastId;
  for (;;) {
    const after = lastId === undefined ? '' : ' AND id>?';
    const [rows] = await c.execute('SELECT id FROM deseret_project_links WHERE imported_video_ids IS NULL AND pending_aspect_video_ids IS NULL' + after + ' ORDER BY id LIMIT 100',
      lastId === undefined ? [] : [lastId]);
    if (!rows.length) return;
    for (const { id } of rows) {
      await c.beginTransaction();
      try {
        await backfillProject(c, id);
        await c.commit();
      } catch (error) {
        await c.rollback();
        throw error;
      }
    }
    lastId = rows.at(-1).id;
  }
}
