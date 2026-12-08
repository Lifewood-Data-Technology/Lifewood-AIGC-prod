import type { Database, DatabaseStatement } from "./database";
import { liveFolderSql, liveLogicalFileSql } from "./file-integrity";
import { PublicError } from "../lib/security-controls";

import { assetPageSize as pageSize } from "../lib/asset-library-page";
export const liveAssetFile = (alias: string) => `${alias}.source='internal' AND ${liveLogicalFileSql(alias)}`;
export const activeAsset = `collection.status='active' AND ${liveFolderSql("collection.root_folder_id")}`;
export const cardSelect = `SELECT collection.*, creator.name AS creator_name,
  final_file.id AS resolved_final_file_id, final_file.display_name AS final_name, final_file.file_kind AS final_kind,
  final_file.current_version_id AS final_version_id, version.mime_type AS final_mime_type, version.size_bytes AS final_size_bytes,
  storage.object_key AS final_object_key, preview.object_key AS thumbnail_object_key,
  preview.width AS thumbnail_width, preview.height AS thumbnail_height, preview.updated_at AS thumbnail_updated_at,
  (SELECT COUNT(*) FROM asset_collection_files member JOIN aigc_files src ON src.id=member.file_id
   JOIN aigc_folders dir ON dir.id=src.folder_id WHERE member.collection_id=collection.id AND member.relation_type='source'
   AND ${liveAssetFile("src")}) AS source_count,
  (SELECT COUNT(*) FROM aigc_file_versions history WHERE history.file_id=final_file.id) AS version_count
  FROM asset_collections collection LEFT JOIN accounts creator ON creator.email=collection.created_by
  LEFT JOIN aigc_files final_file ON final_file.id=COALESCE(
    (SELECT final_member.file_id FROM asset_collection_files final_member JOIN aigc_files linked ON linked.id=final_member.file_id
     WHERE final_member.collection_id=collection.id AND final_member.relation_type='final' AND ${liveAssetFile("linked")}
     ORDER BY final_member.created_at DESC,final_member.id LIMIT 1),collection.final_file_id) AND ${liveAssetFile("final_file")}
  LEFT JOIN aigc_file_versions version ON version.id=final_file.current_version_id
  LEFT JOIN aigc_storage_objects storage ON storage.id=version.storage_object_id
  LEFT JOIN aigc_file_previews preview ON preview.file_version_id=version.id`;

export const memberSelect = `SELECT member.*, file.display_name,file.file_kind,file.current_version_id,file.folder_id,file.status,
  file.created_by AS file_created_by, creator.name AS creator_name, version.original_name,version.db_file_name,
  version.mime_type, version.size_bytes, version.created_at AS file_created_at, storage.object_key,
  preview.object_key AS thumbnail_object_key, preview.width AS thumbnail_width, preview.height AS thumbnail_height,
  preview.updated_at AS thumbnail_updated_at FROM asset_collection_files member JOIN aigc_files file ON file.id=member.file_id
  LEFT JOIN accounts creator ON creator.email=file.created_by LEFT JOIN aigc_file_versions version ON version.id=file.current_version_id
  LEFT JOIN aigc_storage_objects storage ON storage.id=version.storage_object_id LEFT JOIN aigc_file_previews preview ON preview.file_version_id=version.id`;

type Row = Record<string, unknown>;
function page(rows: Row[], offset: number) {
  return {items: rows.slice(0, pageSize), nextOffset: rows.length > pageSize ? offset + pageSize : null};
}

async function readStatements(statements: DatabaseStatement[]) {
  return Promise.all(statements.map(statement => statement.all<Row>()));
}

const publicFrom = `FROM aigc_files file JOIN aigc_folders folder ON folder.id=file.folder_id`;
const publicWhere = `${liveAssetFile("file")}
  AND folder.node_type LIKE 'library%' AND folder.folder_code LIKE 'LIB.%' AND folder.folder_code NOT LIKE 'LIB.collection.%'`;
const topCodes = ["LIB.video", "LIB.image", "LIB.audio", "LIB.template", "LIB.ai"];

// Carry a usable first source for at most four visible cards. Hydrate all four in one
// parameterized read; the rest of each collection remains individually pageable.
export async function readAssetPreviews(db: Database, cards: Row[]) {
  const ids = cards.filter(row=>Number(row.source_count)>0).slice(0,4).map(row=>row.id);
  if (!ids.length) return [];
  const rows = await db.prepare(`${memberSelect}
    WHERE member.collection_id IN (SELECT value FROM json_each(?)) AND member.relation_type='source'
    AND member.id=(SELECT candidate.id FROM asset_collection_files candidate
      JOIN aigc_files src ON src.id=candidate.file_id WHERE candidate.collection_id=member.collection_id
      AND candidate.relation_type='source' AND ${liveAssetFile("src")}
      ORDER BY candidate.created_at DESC,candidate.id LIMIT 1)
    ORDER BY member.collection_id`).bind(JSON.stringify(ids)).all<Row>();
  return rows.results;
}

export async function readAssetBrowser(db: Database, account: {email:string; access:string}, params: URLSearchParams, canReadFolder: (path: string) => boolean) {
  if (account.access !== "project" && account.access !== "production") throw new PublicError("Library unavailable.",403);
  const offset = Number(params.get("offset") || 0);
  const term = (params.get("q") || "").trim().toLowerCase();
  if (!Number.isSafeInteger(offset) || offset < 0 || term.length > 256) throw new PublicError("Invalid page.",400);
  const view = params.get("view");
  if (view === "cards") {
    const mine = params.get("mine") === "1" ? account.email : "";
    const matches = ["collection.title","collection.description","collection.tags_json","collection.collection_code","creator.name"]
      .map(column => `INSTR(LOWER(COALESCE(${column}, '')), ?) > 0`).join(" OR ");
    const rows = await db.prepare(`${cardSelect} WHERE ${activeAsset}
      AND (?='' OR collection.created_by=?) AND (?='' OR ${matches})
      ORDER BY collection.updated_at DESC, collection.id LIMIT ? OFFSET ?`)
      .bind(mine,mine,term,term,term,term,term,term,pageSize+1,offset).all<Row>();
    const result = page(rows.results,offset);
    return {...result,previews:await readAssetPreviews(db,result.items)};
  }
  if (view === "public") {
    const code = params.get("category") || "";
    if (code && !topCodes.includes(code)) throw new PublicError("Invalid category.",400);
    // Apply the same visible-folder rule as the full file view before counting or paging.
    const directoryRows = await db.prepare(`SELECT id,name,name_zh,name_en,folder_code,parent_folder_id,path_cache
      FROM aigc_folders folder WHERE node_type LIKE 'library%' AND folder_code LIKE 'LIB.%'
      AND folder_code NOT LIKE 'LIB.collection.%' AND ${liveFolderSql("folder.id")}
      ORDER BY depth,sort_order,name,id`).all<Row>();
    const visible = directoryRows.results.filter(row=>canReadFolder(String(row.path_cache)));
    const allowed = JSON.stringify(visible.map(row=>row.id));
    const folders = visible.filter(row=>[...topCodes,"LIB.audio.music","LIB.audio.sfx","LIB.audio.voice"].includes(String(row.folder_code)));
    const inVisibleFolder = "folder.id IN (SELECT value FROM json_each(?))";
    const [totals, files] = await readStatements([
      db.prepare(`SELECT folder.path_cache,COUNT(*) AS n ${publicFrom} WHERE ${publicWhere} AND ${inVisibleFolder} GROUP BY folder.id,folder.path_cache`).bind(allowed),
      db.prepare(`SELECT file.id,file.folder_id,file.display_name,file.file_kind,file.current_version_id,file.created_by,
        creator.name AS creator_name, folder.name AS folder_name, version.original_name,version.mime_type,version.size_bytes,
        storage.object_key, preview.object_key AS thumbnail_object_key, preview.updated_at AS thumbnail_updated_at
        ${publicFrom} LEFT JOIN accounts creator ON creator.email=file.created_by
        LEFT JOIN aigc_file_versions version ON version.id=file.current_version_id
        LEFT JOIN aigc_storage_objects storage ON storage.id=version.storage_object_id
        LEFT JOIN aigc_file_previews preview ON preview.file_version_id=version.id
        WHERE ${publicWhere} AND ${inVisibleFolder} AND (?='' OR EXISTS (SELECT 1 FROM aigc_folders top_folder
          WHERE top_folder.folder_code=? AND top_folder.node_type LIKE 'library%' AND top_folder.deleted_at IS NULL
          AND INSTR(folder.path_cache,top_folder.path_cache)=1))
        AND (?='' OR INSTR(LOWER(file.display_name),?)>0 OR INSTR(LOWER(version.original_name),?)>0 OR INSTR(LOWER(folder.name),?)>0)
        ORDER BY file.updated_at DESC, file.id LIMIT ? OFFSET ?`).bind(allowed,code,code,term,term,term,term,pageSize+1,offset),
    ]);
    const counts: Record<string,number> = {};
    for (const folder of folders) counts[String(folder.folder_code)] = totals.results.reduce((sum,row) =>
      sum+(String(row.path_cache).startsWith(String(folder.path_cache)) ? Number(row.n) : 0),0);
    return {...page(files.results,offset), uploadFolders:folders, counts, total:totals.results.reduce((sum,row)=>sum+Number(row.n),0)};
  }
  if (view !== "members" && view !== "history" && view !== "card") throw new PublicError("Unknown library view.",400);
  const id = params.get("id");
  if (!id || id.length > 128) throw new PublicError("Invalid collection.",400);
  const collection = await db.prepare(`${cardSelect} WHERE ${activeAsset} AND collection.id=?`).bind(id).first<Row>();
  if (!collection) throw new PublicError("Finished work unavailable.",404);
  if (view === "card") return {item:collection};
  if (view === "history") {
    const versions = await db.prepare(`SELECT version.id, version.version_number, version.created_at FROM aigc_file_versions version
      JOIN aigc_files file ON file.id=version.file_id JOIN aigc_folders folder ON folder.id=file.folder_id
      WHERE file.id=? AND ${liveAssetFile("file")}
      ORDER BY version.version_number DESC, version.id LIMIT ? OFFSET ?`).bind(collection.resolved_final_file_id,pageSize+1,offset).all<Row>();
    return page(versions.results,offset);
  }
  const [members,folders] = await readStatements([
    db.prepare(`${memberSelect} JOIN aigc_folders folder ON folder.id=file.folder_id
      WHERE member.collection_id=? AND member.relation_type='source' AND ${liveAssetFile("file")}
      ORDER BY member.created_at DESC, member.id LIMIT ? OFFSET ?`).bind(id,pageSize+1,offset),
    db.prepare(`SELECT id,folder_code,parent_folder_id FROM aigc_folders
      WHERE id IN (?,?,?) AND node_type LIKE 'library%' AND deleted_at IS NULL`).bind(collection.root_folder_id,collection.final_folder_id,collection.source_folder_id),
  ]);
  return {...page(members.results,offset), collection, uploadFolders:folders.results};
}
