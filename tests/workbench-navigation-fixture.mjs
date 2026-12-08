// Add one populated, offline library record to a dedicated calibrated navigation fixture.
import { fixtureConnection, pmEmail } from './workbench-perf-seed.mjs';

export const collectionTitle = 'Navigation fixture · Regional documentary';
const date = '2026-12-01T10:00:00.000Z';

export async function prepareNavigationFixture(envFile) {
  const db = await fixtureConnection(envFile);
  try {
    const [[counts]] = await db.query("SELECT COUNT(*) AS total, SUM(id LIKE 'perf-project-%') AS synthetic FROM projects");
    if (counts.total !== 110 || Number(counts.synthetic) !== 110) throw Error('Calibrated synthetic database required');
    const [existing] = await db.execute('SELECT title FROM asset_collections WHERE id=?', ['nav-collection']);
    if (existing[0]?.title === collectionTitle) return;
    await db.beginTransaction();
    const folders = [
      ['nav-collection-root', null, 'library_collection', collectionTitle],
      ['nav-final', 'nav-collection-root', 'library_collection_area', 'Final'],
      ['nav-source', 'nav-collection-root', 'library_collection_area', 'Source']
    ];
    for (const [id, parent, type, name] of folders) {
      await db.execute('INSERT INTO aigc_folders (id,language_project_id,node_type,parent_folder_id,name,path_cache,depth,created_by,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, '', type, parent, name, '/Library/' + name, parent ? 3 : 2, pmEmail, date, date]);
    }
    await db.execute('INSERT INTO asset_collections (id,collection_code,title,description,root_folder_id,final_folder_id,source_folder_id,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ['nav-collection','NAV-001',collectionTitle,'Documentary source notes for the edit.','nav-collection-root','nav-final','nav-source',pmEmail,date,date]);
    await db.execute('INSERT INTO aigc_files (id,language_project_id,folder_id,display_name,file_kind,current_version_id,status,source,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      ['nav-source-notes','','nav-source','navigation-source-notes.txt','text','nav-source-notes-v1','draft','internal',pmEmail,date,date]);
    await db.execute('INSERT INTO aigc_file_versions (id,file_id,version_number,original_name,db_file_name,mime_type,size_bytes,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ['nav-source-notes-v1','nav-source-notes',1,'navigation-source-notes.txt','navigation-source-notes.txt','text/plain',152,pmEmail,date]);
    await db.execute("INSERT INTO asset_collection_files (id,collection_id,file_id,relation_type,category,created_by,created_at) VALUES (?,?,?,'source','project',?,?)",
      ['nav-source-member','nav-collection','nav-source-notes',pmEmail,date]);
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  } finally { await db.end(); }
}

if (process.argv[1]?.endsWith('workbench-navigation-fixture.mjs')) await prepareNavigationFixture(process.argv[2]);
