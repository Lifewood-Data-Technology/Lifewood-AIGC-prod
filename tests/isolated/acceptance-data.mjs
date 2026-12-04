// Synthetic acceptance data for one disposable isolated run (tests/isolated). Shared by the HTTP
// acceptance and by the signed-in browser checks:
//   node tests/isolated/acceptance-data.mjs seed --run <uuid>
// The CLI generates a per-run password, keeps it only in the run directory (browser-password, private)
// and prints no credential. All accounts use the synthetic @lifewood-aigc.demo domain.
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import schema from '../../db/mysql/schema-contract.json' with { type: 'json' };
import { OFFLINE_BUCKET, runPaths, verifyRun } from './manager.mjs';
import { writePrivate } from './run-store.mjs';

export const people = { pm: ['iso-pm@lifewood-aigc.demo', 'project'], otherPm: ['iso-pm2@lifewood-aigc.demo', 'project'], editor: ['iso-editor@lifewood-aigc.demo', 'production'], otherEditor: ['iso-editor2@lifewood-aigc.demo', 'production'], qc: ['iso-qc@lifewood-aigc.demo', 'quality'], sales: ['iso-sales@lifewood-aigc.demo', 'client'] };
const email = key => people[key][0];
const iso = ms => new Date(ms).toISOString(), now = () => iso(Date.now()), ago = m => iso(Date.now() - m * 60000), later = m => iso(Date.now() + m * 60000);
export { email };

/** Seeds the scenario through the given connection (the run's least-privilege account). */
/** Inserts one row, filling required columns without defaults the way the SQLite fixture does. */
export async function insertInto(db, table, values) {
  const row = { ...values };
  for (const column of Object.values(schema.tables[table].columns))
    if (!(column.name in row) && column.notNull && !('default' in column) && !column.autoincrement) row[column.name] = column.type === 'integer' || column.type === 'real' ? 1 : column.name.endsWith('_at') ? now() : '';
  const keys = Object.keys(row);
  await db.query(`INSERT INTO \`${table}\` (${keys.map(k => `\`${k}\``).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map(k => row[k]));
}

export async function seedAcceptanceData(db, password, derivePasswordHash, { bucket = OFFLINE_BUCKET } = {}) {
  const insert = (table, values) => insertInto(db, table, values);
  {
    for (const [key, [address, access]] of Object.entries(people)) {
      await insert('accounts', { id: `iso-${key}`, email: address, name: `Isolated ${key}`, initials: key.slice(0, 2).toUpperCase(), access_group: access, status: 'active', must_change_password: 0, management_revision: 1 });
      const salt = randomBytes(16);
      await insert('account_credentials', { email: address, password_hash: await derivePasswordHash(password, salt, 600000), password_salt: salt.toString('hex'), iterations: 600000, updated_at: now() });
    }
    await insert('clients', { id: 'iso-client', name: 'Isolated customer', owner_email: email('sales'), status: 'Active', revision: 1 });
    const project = (id, name, status = '制作中') => insert('projects', { id, client_id: 'iso-client', name, project_owner_email: email('pm'), sales_email: email('sales'), status, revision: 1 });
    const task = (id, projectId, status = '制作中', language = ['English', 'en']) => insert('language_projects', { id, project_id: projectId, video_id: `${projectId}-video`, language: language[0], language_code: language[1], status, editor_email: email('editor'), reviewer_email: email('qc'), revision: 1 });
    for (const [id, name, status] of [['iso-p-del', 'Undelivered deletion project'], ['iso-p-delivered', 'Delivered project', '已交付'], ['iso-p-obj', 'Project with stored objects'], ['iso-p-files', 'Version deletion project']]) {
      await project(id, name, status === '已交付' ? '已交付' : '制作中');
      await insert('project_videos', { id: `${id}-video`, project_id: id, video_code: 'V1', name: 'Video' });
    }
    // Task creation also creates the language folder; audit/test storage names staged files from it.
    const languageFolder = (taskId, projectId) => insert('aigc_folders', { id: `folder-language-${taskId}`, language_project_id: taskId, project_id: projectId, client_id: 'iso-client', video_id: `${projectId}-video`, node_type: 'language', name: 'en_English', name_zh: '英语', name_en: 'English', path_cache: `/Project/${projectId}/en_English`, parent_folder_id: null });
    await task('iso-t-del', 'iso-p-del'); await task('iso-t-delivered', 'iso-p-delivered', '已交付'); await task('iso-t-obj', 'iso-p-obj'); await task('iso-t-files', 'iso-p-files'); await task('iso-t-files-2', 'iso-p-files', '制作中', ['French', 'fr']); for (const [taskId, projectId] of [['iso-t-obj', 'iso-p-obj'], ['iso-t-files', 'iso-p-files']]) {
      await languageFolder(taskId, projectId);
      // The production-script directory that confirmed materials of category "script" are filed into.
      await insert('aigc_folders', { id: `folder-language-${taskId}-03-script`, language_project_id: taskId, project_id: projectId, client_id: 'iso-client', video_id: `${projectId}-video`, node_type: 'directory', folder_code: '03.script', name: 'Script', name_zh: '脚本', name_en: 'Script', path_cache: `/Project/${projectId}/en_English/Script`, parent_folder_id: `folder-language-${taskId}` });
    }
    await insert('production_checkpoints', { id: 'iso-cp-del', language_project_id: 'iso-t-del', status: 'submitted', version_number: 1, editor_email: email('editor') });
    // A stored object and a share link in the object project; purging it needs storage.
    await insert('aigc_folders', { id: 'iso-f-obj', language_project_id: 'iso-t-obj', project_id: 'iso-p-obj', client_id: 'iso-client', node_type: 'custom', name: 'Cut', path_cache: '/Project/03_项目制作/Cut', parent_folder_id: null });
    await insert('aigc_storage_objects', { id: 'iso-so-obj', provider: 'wasabi', bucket_name: bucket, region_name: 'ap-southeast-1', endpoint_url: 'https://s3.ap-southeast-1.wasabisys.com', object_key: 'owned/obj.mp4' });
    await insert('aigc_file_versions', { id: 'iso-o1', file_id: 'iso-lo1', storage_object_id: 'iso-so-obj', version_number: 1, original_name: 'obj.mp4', created_by: email('editor') });
    await insert('project_files', { id: 'iso-o1', project_id: 'iso-p-obj', language_project_id: 'iso-t-obj', directory: '03_项目制作', original_name: 'obj.mp4', object_key: 'owned/obj.mp4', uploader_email: email('editor'), status: 'available', source: 'project', version: 1 });
    await insert('aigc_files', { id: 'iso-lo1', language_project_id: 'iso-t-obj', folder_id: 'iso-f-obj', display_name: 'obj.mp4', file_kind: 'video', current_version_id: 'iso-o1', source: 'project', status: 'available', created_by: email('editor') });
    await insert('share_links', { id: 'iso-share', project_id: 'iso-p-obj', file_id: 'iso-o1', kind: 'preview', token: 'iso-share-token', enabled: 1, expires_at: later(1440), creator_email: email('pm') });
    // Version deletion: V1 referenced by a submitted daily report, V2 unreferenced, V3 current; W1 a whole file.
    await insert('aigc_folders', { id: 'iso-f-files', language_project_id: 'iso-t-files', project_id: 'iso-p-files', client_id: 'iso-client', node_type: 'custom', name: 'Script', path_cache: '/Project/03_项目制作/Script', parent_folder_id: null });
    for (const n of [1, 2, 3]) {
      await insert('aigc_file_versions', { id: `iso-v${n}`, file_id: 'iso-logical', version_number: n, original_name: `cut-v${n}.mp4`, created_by: email('editor') });
      await insert('project_files', { id: `iso-v${n}`, project_id: 'iso-p-files', language_project_id: 'iso-t-files', directory: '03_项目制作', original_name: `cut-v${n}.mp4`, object_key: `owned/v${n}.mp4`, uploader_email: email('editor'), status: 'available', source: 'project', version: n });
    }
    await insert('aigc_files', { id: 'iso-logical', language_project_id: 'iso-t-files', folder_id: 'iso-f-files', display_name: 'cut.mp4', file_kind: 'video', current_version_id: 'iso-v3', source: 'project', status: 'available', created_by: email('editor') });
    await insert('production_checkpoints', { id: 'iso-report', language_project_id: 'iso-t-files', status: 'submitted', version_number: 1, editor_email: email('editor') });
    await insert('production_checkpoint_files', { id: 'iso-report-v1', checkpoint_id: 'iso-report', file_version_id: 'iso-v1', file_role: 'project' });
    await insert('aigc_file_versions', { id: 'iso-w1', file_id: 'iso-whole', version_number: 1, original_name: 'whole.mp4', created_by: email('editor') });
    await insert('project_files', { id: 'iso-w1', project_id: 'iso-p-files', language_project_id: 'iso-t-files', directory: '03_项目制作', original_name: 'whole.mp4', object_key: 'owned/w1.mp4', uploader_email: email('editor'), status: 'available', source: 'project', version: 1 });
    await insert('aigc_files', { id: 'iso-whole', language_project_id: 'iso-t-files', folder_id: 'iso-f-files', display_name: 'whole.mp4', file_kind: 'video', current_version_id: 'iso-w1', source: 'project', status: 'available', created_by: email('editor') });
    // Temporary files and an idle direct upload in the version-deletion project.
    const staged = (id, values = {}) => insert('production_staged_files', { id, actor_email: email('editor'), language_project_id: 'iso-t-files', purpose: 'checkpoint', category: 'script', original_name: `${id}.txt`, mime_type: 'text/plain', file_kind: 'document', size_bytes: 5, checksum_sha256: 'a'.repeat(64), object_key: `owned/${id}.txt`, state: 'ready', expires_at: later(6 * 1440), ...values });
    await staged('iso-temp'); await staged('iso-temp-neighbour'); await staged('iso-temp-other-task', { language_project_id: 'iso-t-files-2' }); await staged('iso-temp-other-user', { actor_email: email('otherEditor') });
    const uploadId = randomUUID(), bytes = Buffer.from('idle upload'), sha = createHash('sha256').update(bytes).digest('hex');
    const input = { id: uploadId, endpoint: '/api/files', fields: { languageProjectId: 'iso-t-files', folderId: 'iso-f-files' }, file: { name: 'idle.mov', type: 'video/quicktime', size: bytes.length, sha256: sha } };
    await insert('direct_upload_sessions', { id: uploadId, registration_id: randomUUID(), actor_email: email('editor'), request_hash: 'a'.repeat(64), payload_json: JSON.stringify(input), assets_json: JSON.stringify([{ ...input.file, slot: 'file', key: `direct-upload-temporary/${uploadId}/file`, handle: '', parts: {} }]), scopes_json: JSON.stringify(['project:iso-p-files', 'customer:iso-client']), authority_json: 'null', state: 'uploading', created_at: ago(180), updated_at: ago(120), expires_at: later(6 * 1440), lease_expires_at: ago(105), size_bytes: bytes.length });
    return { uploadId };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [command, flag, run] = process.argv.slice(2);
  if (command !== 'seed' || flag !== '--run' || !run) throw Error('Usage: node tests/isolated/acceptance-data.mjs seed --run <uuid>');
  await verifyRun({ run });
  const { default: mysql } = await import('mysql2/promise');
  const { mysqlOptions } = await import('../../db/mysql/config.ts');
  const { uiModule } = await import('../ui-module.mjs');
  const { derivePasswordHash } = await import(await uiModule(new URL('../../db/password-kdf.ts', import.meta.url)));
  const paths = runPaths(undefined, run), password = `Iso-${randomBytes(9).toString('base64url')}-7!`;
  const db = await mysql.createConnection(mysqlOptions(parseEnv(readFileSync(paths.env, 'utf8'))));
  try { const seeded = await seedAcceptanceData(db, password, derivePasswordHash); writePrivate(join(paths.dir, 'browser-password'), password); console.log(JSON.stringify({ run, seeded, accounts: Object.values(people).map(([address, role]) => ({ address, role })), password: 'stored in the run directory as browser-password' })); }
  finally { await db.end(); }
}
