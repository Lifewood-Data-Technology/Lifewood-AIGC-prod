// Add real local media metadata and stored posters for the specific displayed folder.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';
import {prepareNavigationFixture} from './workbench-navigation-fixture.mjs';
const [envFile,mp4,jpg]=process.argv.slice(2);
await prepareNavigationFixture(envFile);
const db=await fixtureConnection(envFile);
const bytes=readFileSync(mp4),poster=readFileSync(jpg),sha=createHash('sha256').update(bytes).digest('hex');
try{
 const [rows]=await db.query("SELECT f.current_version_id id,s.object_key FROM aigc_files f JOIN aigc_file_versions v ON v.id=f.current_version_id JOIN aigc_storage_objects s ON s.id=v.storage_object_id WHERE f.folder_id='perf-video-4-0-en-media'");
 await db.beginTransaction();
 // Preserve the same first 24 records in the dense control folder when total volume triples.
 const originalIds=new Set(Array.from({length:2000},(_,i)=>'media-'+createHash('sha256').update('workbench-shape-20261208/file'+i).digest('hex').slice(0,12)));
 const [dense]=await db.execute("SELECT id FROM aigc_files WHERE folder_id='perf-video-0-0-en-media'");
 const additional=dense.map(r=>r.id).filter(id=>!originalIds.has(id));
 if(additional.length)await db.query("UPDATE aigc_files SET updated_at='2026-11-30T10:00:00.000Z' WHERE id IN (?)",[additional]);
 // The general growth seed omits legacy stream rows. Real UI previews authorize through this mapping.
 await db.execute(`INSERT IGNORE INTO project_files (id,project_id,language_project_id,directory,original_name,storage_name,object_key,mime_type,size_bytes,version,uploader_email,status,created_at)
   SELECT v.id,d.project_id,f.language_project_id,d.name,v.original_name,v.db_file_name,s.object_key,v.mime_type,v.size_bytes,v.version_number,v.created_by,f.status,v.created_at
   FROM aigc_files f JOIN aigc_folders d ON d.id=f.folder_id JOIN aigc_file_versions v ON v.id=f.current_version_id
   JOIN aigc_storage_objects s ON s.id=v.storage_object_id WHERE f.folder_id='perf-video-4-0-en-media'`);
 for(const {id,object_key:key} of rows){
  await db.execute('UPDATE aigc_file_versions SET size_bytes=?,checksum_sha256=? WHERE id=?',[bytes.length,sha,id]);
  await db.execute('UPDATE project_files SET size_bytes=? WHERE id=?',[bytes.length,id]);
  await db.execute('INSERT IGNORE INTO aigc_file_previews (file_version_id,object_key,mime_type,size_bytes,width,height,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',[id,key+'.jpg','image/jpeg',poster.length,320,180,pmEmail,'2026-12-01','2026-12-01']);
 }
 await db.commit();
}finally{await db.end();}
