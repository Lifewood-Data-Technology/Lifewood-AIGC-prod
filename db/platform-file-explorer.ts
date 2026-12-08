import type { RowDataPacket } from "mysql2/promise";
import type { Database, NativeReader } from "./database";
import { businessUnlockedSql, visibleProjectSql } from "./business-visibility";
import { liveFolderSql } from "./file-integrity";
import { categoryId, fileCategories } from "../lib/file-categories";
import { folderTreeUploadPurpose } from "../lib/upload-policy";
import { PublicError } from "../lib/security-controls";

type Row = Record<string, unknown>;
type Query = (sql: string, bindings?: (string | number)[]) => Promise<Row[]>;
type Page = { folders: Row[]; fileRecords: Row[]; breadcrumbs: Row[]; uploadFolders: Row[]; nextOffset: number | null };
const size = 24;
// Hard bounds on nearby pages keep rapid navigation independent of library size.
const nearbyPageBytes = 192 * 1024;
const str = (value: unknown) => String(value ?? "");
const missing = () => new PublicError("The file or folder is unavailable.", 404);
// One prepared statement per lookup shape, independent of pagination or fan-out.
const boundIds = "SELECT value FROM json_each(?)";
const mysqlBoundIds = "SELECT id FROM JSON_TABLE(?, '$[*]' COLUMNS(id VARCHAR(320) PATH '$')) AS bound_ids";
const hidden = ["videos", "video_shared"];
const columns = "id,project_id,client_id,video_id,language_project_id,node_type,parent_folder_id,folder_code,name,name_zh,name_en,path_cache,is_system,sort_order";
const folderCols = (alias: string) => columns.split(",").map(key => alias + "." + key).join(",");
const byCategory = (value: string) => fileCategories.find(category => category.id === value || category.folderCode === value);
const codeCategory = (code: string) => ({ "01":"inputs", "02":"inputs", "03":"production", "04":"quality", "05":"delivery" })[code.split(".")[0]];
function categoryRow(language: Row, key: string) {
  const category = byCategory(key)!;
  return { ...language, id: categoryId(language.language_project_id, key), parent_folder_id: language.id,
    node_type: "category", folder_code: category.folderCode, name: category.en, name_zh: category.zh, name_en: category.en,
    is_system: 1, path_cache: str(language.path_cache) + "/" + category.en };
}
const rootGuard = `((d.node_type='project' AND EXISTS (SELECT 1 FROM projects p WHERE p.id=d.project_id AND ${visibleProjectSql("p")}))
  OR (d.node_type='library_root' AND NULLIF(d.project_id,'') IS NULL))`;
const activeCollection = (id: string) => `NOT EXISTS(SELECT 1 FROM asset_collection_files member JOIN asset_collections collection ON collection.id=member.collection_id WHERE member.file_id=${id} AND collection.status<>'active')`;
const liveCollectionFolder = "(d.node_type<>'library_collection' OR NOT EXISTS(SELECT 1 FROM asset_collections collection WHERE collection.root_folder_id=d.id AND collection.status<>'active'))";
const liveVersion = (alias: string) => `${businessUnlockedSql("version",alias+".id")} AND NOT EXISTS(SELECT 1 FROM project_files old WHERE old.id=${alias}.id AND (old.deleted_at IS NOT NULL OR old.status='deleted'))`;
const taskUnlocked = `${businessUnlockedSql("language","lp.id")} AND ${businessUnlockedSql("video","lp.video_id")}`;
const folderTaskVisible = `${businessUnlockedSql("video","d.video_id")} AND (NULLIF(d.language_project_id,'') IS NULL OR EXISTS(
    SELECT 1 FROM language_projects lp WHERE lp.id=d.language_project_id AND lp.project_id=d.project_id AND ${taskUnlocked}))`;

async function physicalPath(query: Query, where: string, values: string[]) {
  const result = await query(`SELECT * FROM (WITH RECURSIVE chain(id,parent_folder_id) AS (
    SELECT d.id,d.parent_folder_id FROM aigc_folders d WHERE d.id=(
      SELECT d.id FROM aigc_folders d WHERE ${where} AND d.deleted_at IS NULL AND ${liveCollectionFolder} ORDER BY d.id LIMIT 1)
    UNION SELECT d.id,d.parent_folder_id FROM aigc_folders d JOIN chain c ON c.parent_folder_id=d.id
    WHERE d.deleted_at IS NULL AND ${liveCollectionFolder}
  ) SELECT ${folderCols("d")},CASE WHEN ${rootGuard} THEN 1 ELSE 0 END AS root_visible,
      CASE WHEN ${folderTaskVisible} THEN 1 ELSE 0 END AS language_visible
    FROM chain JOIN aigc_folders d ON d.id=chain.id) path_rows`, values);
  if (!result.length) throw missing();
  const byId = new Map(result.map(row => [row.id, row]));
  const referenced = new Set(result.map(row => row.parent_folder_id));
  let at = result.filter(row => !referenced.has(row.id)).sort((a,b) => str(a.id).localeCompare(str(b.id)))[0];
  const path: Row[] = [];
  const visited = new Set();
  while (at && !visited.has(at.id)) {
    path.unshift(at);
    visited.add(at.id);
    if (!at.parent_folder_id) break;
    at = byId.get(at.parent_folder_id)!;
  }
  if (!at || at.parent_folder_id) throw missing();
  const index = path.findIndex(row => row.node_type === "project" || row.node_type === "library_root");
  if (index < 0) throw missing();
  const root = path[index];
  if (!root.root_visible) throw missing();
  const branch = path.slice(index);
  if (branch.some(row => !row.language_visible || row.node_type === "legacy" || str(row.project_id) !== str(root.project_id) ||
    (root.node_type === "library_root" && !str(row.node_type).startsWith("library")))) throw missing();
  return branch.map(row => {
    delete row.root_visible;
    delete row.language_visible;
    return row;
  });
}

function displayPath(path: Row[], virtual: string) {
  const shown: Row[] = [];
  let language: Row | undefined;
  let category = "";
  for (const row of path) {
    if (row.node_type === "language") language = row;
    category = codeCategory(str(row.folder_code)) || category;
    if (hidden.includes(str(row.node_type)) || (category && language)) continue;
    shown.push(row);
  }
  if (language && (virtual || category)) shown.push(categoryRow(language, virtual || category));
  return shown;
}

function rootFilter(params: URLSearchParams, physical: Row[]) {
  if (physical.length) return { clause:"d.id=?", values:[str(physical[0].id)] };
  if (params.has("client")) return { clause:"d.project_id IN (SELECT id FROM projects WHERE client_id=?)", values:[params.get("client")!] };
  return { clause:"1=1", values:[] as string[] };
}

// Project trees can contain hidden video scaffolding and physical 01–05 upload
// destinations. Walk live, same-project edges once in SQL. Carry their visible
// parent and inherited category so arbitrarily nested custom folders work too.
function graph(root: ReturnType<typeof rootFilter>) {
  const category = `CASE WHEN d.language_project_id<>'' THEN CASE
    WHEN d.folder_code IN ('01','02') OR d.folder_code LIKE '01.%' OR d.folder_code LIKE '02.%' THEN 'inputs'
    WHEN d.folder_code='03' OR d.folder_code LIKE '03.%' THEN 'production'
    WHEN d.folder_code='04' OR d.folder_code LIKE '04.%' THEN 'quality'
    WHEN d.folder_code='05' OR d.folder_code LIKE '05.%' THEN 'delivery' END END`;
  return `WITH RECURSIVE tree(id,project_id,parent_id,shown_id,category_key,level_no) AS (
    SELECT d.id,d.project_id,CAST('' AS CHAR(320)),CAST(d.id AS CHAR(320)),CAST('' AS CHAR(16)),0
      FROM aigc_folders d WHERE d.deleted_at IS NULL AND ${root.clause} AND ${rootGuard}
      AND ${liveFolderSql("d.id")}
    UNION ALL
    SELECT d.id,d.project_id,t.shown_id,
      CASE WHEN COALESCE(${category},NULLIF(t.category_key,'')) IS NOT NULL
           THEN CONCAT('category:',d.language_project_id,':',COALESCE(${category},t.category_key))
           WHEN d.node_type IN ('videos','video_shared') THEN t.shown_id ELSE d.id END,
      COALESCE(${category},t.category_key),t.level_no+1
      FROM tree t JOIN aigc_folders d ON d.parent_folder_id=t.id
     WHERE d.deleted_at IS NULL AND d.node_type<>'legacy' AND ${liveCollectionFolder} AND COALESCE(d.project_id,'')=COALESCE(t.project_id,'')
       AND (NULLIF(t.project_id,'') IS NOT NULL OR d.node_type LIKE 'library%')
       AND ${folderTaskVisible}
  )`;
}
const order = "sort_group,position_no,modified_at DESC,LOWER(label),id";
async function hydrate(query: Query, rows: Row[]) {
  const ids = (key: string, include: (row: Row) => boolean) => [...new Set(rows.filter(include).map(row => str(row[key])))];
  const folderIds = ids("physical", row => ["folder","category","document"].includes(str(row.kind)));
  const versions = ids("version_id", row => row.kind === "file" || row.kind === "pinned");
  const docs = ids("logical_id", row => row.kind === "document");
  const folders = folderIds.length ? await query(`SELECT ${folderCols("d")},p.name AS project_name,p.project_code,c.name AS client_name,c.client_code
    FROM aigc_folders d LEFT JOIN projects p ON p.id=d.project_id LEFT JOIN clients c ON c.id=p.client_id WHERE d.id IN (${boundIds})`,[JSON.stringify(folderIds)]) : [];
  const files = versions.length ? await query(`SELECT f.id AS file_id,f.display_name,f.file_kind,f.language_project_id,f.status,f.source,f.created_at,f.created_by,f.updated_at,
    v.id AS current_version_id,v.version_number,v.original_name,v.db_file_name,v.mime_type,v.size_bytes,v.checksum_sha256,v.storage_object_id,v.created_at AS version_created_at,v.created_by AS version_created_by,
    so.object_key,pr.object_key AS thumbnail_object_key,pr.updated_at AS thumbnail_updated_at,
    d.id AS physical_folder_id,d.name AS folder_name,d.folder_code,d.path_cache AS folder_path,d.project_id,d.video_id,lp.language,pv.name AS video_name,
    p.name AS project_name,p.project_code,p.client_id,c.name AS client_name,c.client_code,creator.name AS creator_name,revision_creator.name AS version_creator_name,
    pf.status AS version_status,pf.storage_name AS pinned_name
    FROM aigc_file_versions v JOIN aigc_files f ON f.id=v.file_id JOIN aigc_folders d ON d.id=f.folder_id
    LEFT JOIN projects p ON p.id=d.project_id LEFT JOIN clients c ON c.id=p.client_id LEFT JOIN language_projects lp ON lp.id=f.language_project_id
    LEFT JOIN project_videos pv ON pv.id=d.video_id LEFT JOIN aigc_storage_objects so ON so.id=v.storage_object_id
    LEFT JOIN aigc_file_previews pr ON pr.file_version_id=v.id LEFT JOIN accounts creator ON creator.email=f.created_by
    LEFT JOIN accounts revision_creator ON revision_creator.email=v.created_by
    LEFT JOIN project_files pf ON pf.id=v.id WHERE v.id IN (${boundIds})`,[JSON.stringify(versions)]) : [];
  const documents = docs.length ? await query(`SELECT doc.id AS request_document_id,doc.original_name AS display_name,doc.original_name,doc.mime_type,doc.size_bytes,
    doc.created_at AS updated_at,doc.uploaded_by AS created_by,a.name AS creator_name,'request_document' AS source,
    CASE WHEN doc.mime_type LIKE 'image/%' THEN 'image' ELSE 'document' END AS file_kind
    FROM project_request_documents doc LEFT JOIN accounts a ON a.email=doc.uploaded_by WHERE doc.id IN (${boundIds})`,[JSON.stringify(docs)]) : [];
  const foldersById = new Map(folders.map(row => [row.id,row]));
  const byVersion = new Map(files.map(row => [row.current_version_id,row]));
  const byDocument = new Map(documents.map(row => [row.request_document_id,row]));
  return rows.map(item => {
    let data: Row;
    if (item.kind === "folder") data = {...foldersById.get(item.id),parent_folder_id:item.parent_id || null};
    else if (item.kind === "category") data = categoryRow(foldersById.get(item.physical)!,str(item.category_key));
    else if (item.kind === "document") {
      const folder=foldersById.get(item.physical)!;
      data = {...byDocument.get(item.logical_id),id:item.id,folder_id:item.parent_id,folder_name:folder.name,project_id:folder.project_id};
    }
    else {
      const file = byVersion.get(item.version_id)!;
      const pinned = item.kind === "pinned";
      data = {...file,id:item.id,folder_id:item.parent_id,
        ...(pinned ? { linked_file_id:file.file_id,updated_at:file.version_created_at,created_by:file.version_created_by,
          creator_name:file.version_creator_name,display_name:file.pinned_name || file.original_name,status:file.version_status } : {}),
        delivery_view:pinned || (file.version_status === "delivered" && str(item.parent_id) === categoryId(file.language_project_id,"delivery")) };
    }
    return { item, data };
  });
}

async function resolvePath(query: Query, params: URLSearchParams) {
  const folder = params.get("folder") || "", project = params.get("project") || "", language = params.get("language") || "";
  const code = params.get("code") || "";
  const category = /^category:(.+):([^:]+)$/.exec(folder);
  const virtual = category ? byCategory(category[2]) : byCategory(code);
  if (category && !virtual) throw missing();
  if (virtual && !category && !language && !folder && project) {
    if (params.get("library")==="1") throw missing();
    const root=await physicalPath(query,"d.node_type='project' AND d.project_id=?",[project]);
    const scope=rootFilter(params,root);
    const [match]=await query(`SELECT physical FROM (${entries(graph(scope))}
      SELECT physical FROM items WHERE kind='category' AND category_key=? ORDER BY physical LIMIT 1) first_language`,[...scope.values,virtual.id]);
    if (!match || (params.has("client") && str(root[0].client_id)!==params.get("client"))) throw missing();
    const physical=await physicalPath(query,"d.id=?",[str(match.physical)]);
    return {physical,breadcrumbs:displayPath(physical,virtual.id),virtual:virtual.id};
  }
  let where = "", args: string[] = [];
  if (category || (virtual && language)) {
    where = "d.language_project_id=? AND d.node_type='language'"; args = [category?.[1] || language];
  } else if (folder) { where = "d.id=?"; args = [folder]; }
  else if (code) { where = "d.folder_code=?"; args=[code]; }
  else if (language) { where = "d.language_project_id=? AND d.node_type='language'"; args=[language]; }
  else if (project) { where = "d.node_type='project'"; }
  else if (params.get("library") === "1") { where = "d.node_type='library_root'"; }
  if (!where) return { physical:[] as Row[],breadcrumbs:[] as Row[],virtual:"" };
  if (project) {where += " AND d.project_id=?";args.push(project);}
  if (params.has("client")) {where += " AND EXISTS(SELECT 1 FROM projects p WHERE p.id=d.project_id AND p.client_id=?)";args.push(params.get("client")!);}
  if (params.get("library")==="1") where += " AND d.node_type LIKE 'library%' AND NULLIF(d.project_id,'') IS NULL";
  if (folder && language) {where += " AND d.language_project_id=?";args.push(language);}
  if (code && language && !virtual) {where += " AND d.language_project_id=?";args.push(language);}
  const physical = await physicalPath(query,where,args);
  const breadcrumbs = displayPath(physical,virtual?.id || "");
  return {physical,breadcrumbs,virtual:byCategory(str(breadcrumbs.at(-1)?.folder_code))?.id || ""};
}

async function uploadTargets(query: Query, path: Row[], virtual: string, offset: number) {
  const leaf = path.at(-1);
  const decorate = (row: Row, ancestors: Row[]): Row => {
    const byId = new Map(ancestors.map(item => [item.id,item]));
    let at: Row | undefined = row;
    let root = "";
    const visited = new Set();
    while (at && !visited.has(at.id)) {
      visited.add(at.id);
      if (/^\d{2}$/.test(str(at.folder_code))) {root = str(at.folder_code);break;}
      at=byId.get(at.parent_folder_id);
    }
    return {...row,root_code:root,upload_purpose:folderTreeUploadPurpose(row,ancestors)};
  };
  if (!leaf || !leaf.language_project_id || virtual === "delivery") return {uploadFolders:[] as Row[],nextUploadOffset:null};
  if (!virtual) {
    const target=decorate(leaf,path);
    return {uploadFolders:target.root_code === "05" ? [] : [target],nextUploadOffset:null};
  }
  const lang = str(leaf.language_project_id);
  const scope = {clause:"d.id=?",values:[str(path[0].id)]};
  const targets = await query(`SELECT * FROM (${graph(scope)} SELECT ${folderCols("d")} FROM tree t JOIN aigc_folders d ON d.id=t.id
    WHERE d.language_project_id=? AND t.category_key=? AND NOT EXISTS(SELECT 1 FROM aigc_folders child WHERE child.parent_folder_id=d.id AND child.deleted_at IS NULL)
    ORDER BY CASE WHEN d.folder_code LIKE '02.%' THEN 0 ELSE 1 END,d.sort_order,d.name,d.id LIMIT 65 OFFSET ?) candidates`,[...scope.values,lang,virtual,offset]);
  const visible = targets.slice(0,64);
  if (!visible.length) return {uploadFolders:[] as Row[],nextUploadOffset:null};
  const ids = visible.map(row=>str(row.id));
  const ancestors = await query(`SELECT * FROM (WITH RECURSIVE chain(id,parent_folder_id,folder_code) AS (
    SELECT d.id,d.parent_folder_id,d.folder_code FROM aigc_folders d WHERE d.id IN (${boundIds})
    UNION SELECT d.id,d.parent_folder_id,d.folder_code FROM aigc_folders d JOIN chain c ON c.parent_folder_id=d.id
  ) SELECT * FROM chain) parents`,[JSON.stringify(ids)]);
  return {uploadFolders:visible.map(row=>decorate(row,ancestors)),nextUploadOffset:targets.length>64?offset+64:null};
}

function sliced(hydrated: Awaited<ReturnType<typeof hydrate>>, breadcrumbs: Row[], offset: number, more: boolean): Page {
  const folders: Row[] = [], fileRecords: Row[] = [];
  for (const {item,data} of hydrated.slice(0,size)) {
    (item.kind === "folder" || item.kind === "category" ? folders : fileRecords).push(data);
  }
  return {folders,fileRecords,breadcrumbs,uploadFolders:[],nextOffset:more ? offset+size : null};
}
async function children(query: Query, params: URLSearchParams, offset: number) {
  const {physical,breadcrumbs,virtual} = await resolvePath(query,params);
  const current = breadcrumbs.at(-1);
  const parent = str(current?.id);
  const terms = [...new Set(["q","filter"].map(key=>(params.get(key) || "").trim()).filter(Boolean))];
  const searching = terms.length > 0;
  const scope = rootFilter(params,physical);
  if (!current && !searching) {
    const roots=await query(`SELECT ${folderCols("d")},p.name AS project_name,p.project_code,c.name AS client_name,c.client_code
      FROM aigc_folders d LEFT JOIN projects p ON p.id=d.project_id LEFT JOIN clients c ON c.id=p.client_id
      WHERE d.deleted_at IS NULL AND ${scope.clause} AND ${rootGuard} AND ${liveFolderSql("d.id")}
      ORDER BY CASE WHEN d.node_type='library_root' THEN 0 ELSE 1 END,c.name,p.name,d.name,d.id LIMIT 25 OFFSET ?`,[...scope.values,offset]);
    return {folders:roots.slice(0,size),fileRecords:[] as Row[],breadcrumbs:[],uploadFolders:[] as Row[],prefetched:[],nextUploadOffset:null,nextOffset:roots.length>size?offset+size:null};
  }
  const sql = entries(graph(scope));
  if (virtual && !(await query(`SELECT id FROM (${sql} SELECT id FROM items WHERE kind='category' AND id=? LIMIT 1) available`,[...scope.values,parent])).length) throw missing();
  // During a project open, fetch bounded metadata for nearby first pages in the
  // same consistent read. Window counts distinguish complete and truncated pages.
  const lookahead = !searching && offset === 0 && ["project","video","language","library_root"].includes(str(current?.node_type));
  const opts = searching ? {uploadFolders:[],nextUploadOffset:null} : await uploadTargets(query,physical,virtual,Number(params.get("uploadOffset") || 0));
  let rows: Row[];
  if (lookahead) {
    rows=await query(`SELECT * FROM (${sql}, ranked AS (
      SELECT items.*,ROW_NUMBER() OVER(PARTITION BY parent_id ORDER BY ${order}) AS item_rank,
        COUNT(*) OVER(PARTITION BY parent_id) AS group_size,
        MIN(level_no) OVER(PARTITION BY parent_id) AS group_level FROM items
    ) SELECT * FROM ranked WHERE parent_id<>'' AND item_rank<=25
      ORDER BY CASE WHEN parent_id=? THEN 0 ELSE 1 END,group_level,parent_id,item_rank LIMIT 145) listed`,[...scope.values,parent]);
  } else {
    const nested=searching && current && !["project","library_root"].includes(str(current.node_type));
    // Traverse only folder IDs. Recursing over the union of folders, files,
    // pinned revisions and request documents repeatedly materializes file metadata.
    const branch=nested && !virtual ? `, branch(id) AS (SELECT CAST(? AS CHAR(320))
      UNION ALL SELECT d.id FROM branch b JOIN aigc_folders d ON d.parent_folder_id=b.id AND d.deleted_at IS NULL)` : "";
    const search = searching ? terms.map(()=>"INSTR(LOWER(search_label),LOWER(?))>0").join(" AND ") : "parent_id=?";
    rows=await query(`SELECT * FROM (${sql}${branch} SELECT * FROM items WHERE ${search}
      ${nested ? (virtual ? "AND parent_id=?" : "AND physical IN (SELECT id FROM branch) AND id<>?") : ""}
      ORDER BY ${order} LIMIT 25 OFFSET ?) listed`,[...scope.values,...(branch?[parent]:[]),...(searching ? terms : [parent]),...(nested?[parent]:[]),offset]);
  }
  const hydrated = await hydrate(query,lookahead ? rows : rows.slice(0,size));
  const selected = lookahead ? hydrated.filter(row=>row.item.parent_id===parent) : hydrated;
  const page = sliced(selected,breadcrumbs,offset,lookahead ? selected.length>size : rows.length>size);
  const prefetched: {folderId:string;page:Page}[] = [];
  if (lookahead) {
    const queue = page.folders.map(folder => ({folder,path:[...breadcrumbs,folder]}));
    let bytes = 0;
    for (const {folder,path} of queue) {
      if (prefetched.length>=16) break;
      const items=hydrated.filter(row=>row.item.parent_id===folder.id);
      const expected=Number(items[0]?.item.group_size ?? 0);
      if (!expected || items.length<Math.min(expected,size)) continue;
      const child=sliced(items,path,0,expected>size);
      if (folder.language_project_id) {
        const key=byCategory(str(folder.folder_code))?.id || "";
        const targets=await uploadTargets(query,path,key,0);
        Object.assign(child,targets);
      }
      const weight = Buffer.byteLength(JSON.stringify(child));
      if (bytes + weight > nearbyPageBytes) continue;
      bytes+=weight;
      prefetched.push({folderId:str(folder.id),page:child});
      for (const sub of child.folders) queue.push({folder:sub,path:[...path,sub]});
    }
  }
  return {...page,...opts,prefetched};
}

async function versions(query: Query,id: string,offset: number) {
  const [file]=await query(`SELECT f.folder_id,f.language_project_id,f.source FROM aigc_files f
    WHERE f.id=? AND f.deleted_at IS NULL AND f.status<>'deleted' AND ${activeCollection("f.id")} AND ${businessUnlockedSql("file","f.id")}`,[id]);
  if (!file) throw missing();
  const path=await physicalPath(query,"d.id=?",[str(file.folder_id)]);
  const root=path[0];
  if (root.node_type === "library_root" ? file.source !== "internal" :
    !(await query(`SELECT lp.id FROM language_projects lp WHERE lp.id=? AND lp.project_id=? AND ${taskUnlocked}`,[str(file.language_project_id),str(root.project_id)])).length) throw missing();
  const rows=await query(`SELECT v.id,v.file_id,v.version_number,v.original_name,v.db_file_name,v.storage_object_id,v.mime_type,v.size_bytes,v.checksum_sha256,
    v.created_by,v.created_at,a.name AS creator_name,so.object_key,pf.status AS version_status
    FROM aigc_file_versions v LEFT JOIN accounts a ON a.email=v.created_by LEFT JOIN aigc_storage_objects so ON so.id=v.storage_object_id
    LEFT JOIN project_files pf ON pf.id=v.id WHERE v.file_id=? AND ${liveVersion("v")} ORDER BY v.version_number DESC,v.id LIMIT 25 OFFSET ?`,[id,offset]);
  return {fileVersions:rows.slice(0,size),nextOffset:rows.length>size?offset+size:null};
}

export async function readFileExplorer(db: Database,email:string,params: URLSearchParams) {
  for (const key of ["offset","uploadOffset"]) {
    const value=Number(params.get(key) ?? 0);
    if (!Number.isSafeInteger(value) || value<0) throw new PublicError("Invalid directory offset.");
  }
  if (["q","filter"].some(key=>(params.get(key)?.length ?? 0)>512)) throw new PublicError("Search text is too long.");
  const read = async(reader: Database,native?: NativeReader) => {
    const query: Query = async(sql,bindings=[]) => native
      ? (await native.execute<RowDataPacket[]>(sql.replaceAll(boundIds,()=>mysqlBoundIds),bindings))[0]
      : (await reader.prepare(sql).bind(...bindings).all<Row>()).results;
    const [actor]=await query("SELECT access_group FROM accounts WHERE email=? AND status='active'",[email.toLowerCase()]);
    if (!actor) return null;
    if (actor.access_group!=="project") throw new PublicError("File centre is available to project managers only.",403);
    const offset=Number(params.get("offset") || 0);
    return params.get("view")==="versions" ? versions(query,params.get("file") || "",offset) : children(query,params,offset);
  };
  return db.readSnapshot ? db.readSnapshot(read) : read(db);
}

function entries(graphSql: string) {
  const cats = fileCategories.map((c,i) => `SELECT '${c.id}' AS key_name,'${c.en}' AS en,'${c.zh}' AS zh,${i} AS position_no`).join(" UNION ALL ");
  return `${graphSql}, cats AS (${cats}), logical_files AS (
    SELECT f.id,f.current_version_id,f.display_name,f.updated_at,f.language_project_id,t.id AS physical,t.shown_id,t.level_no
      FROM tree t JOIN aigc_folders d ON d.id=t.id JOIN aigc_files f ON f.folder_id=t.id
     WHERE f.deleted_at IS NULL AND f.status<>'deleted' AND ${activeCollection("f.id")} AND ${businessUnlockedSql("file","f.id")}
       AND ((NULLIF(t.project_id,'') IS NULL AND f.source='internal')
         OR EXISTS(SELECT 1 FROM language_projects lp WHERE lp.id=f.language_project_id AND lp.project_id=t.project_id AND ${taskUnlocked}))
  ), delivered AS (
    SELECT f.*,pf.id AS pinned,pf.created_at AS pinned_at,pf.original_name,pf.storage_name
      FROM logical_files f JOIN aigc_file_versions v ON v.file_id=f.id JOIN project_files pf ON pf.id=v.id
     WHERE pf.status='delivered' AND pf.deleted_at IS NULL AND pf.language_project_id=f.language_project_id AND ${businessUnlockedSql("version","pf.id")}
  ), categories AS (
    SELECT d.language_project_id,t.category_key FROM tree t JOIN aigc_folders d ON d.id=t.id WHERE t.category_key<>''
    UNION SELECT language_project_id,'delivery' FROM delivered
  ), items(id,kind,parent_id,physical,logical_id,version_id,category_key,level_no,sort_group,position_no,modified_at,label,search_label) AS (
    SELECT t.id,'folder',t.parent_id,t.id,'','','',t.level_no,0,d.sort_order,'',d.name,
      CONCAT(d.name,' ',COALESCE(d.name_zh,''),' ',COALESCE(d.name_en,''),' ',COALESCE(p.name,''),' ',COALESCE(p.project_code,''))
      FROM tree t JOIN aigc_folders d ON d.id=t.id LEFT JOIN projects p ON p.id=d.project_id AND d.node_type='project' WHERE t.shown_id=t.id
    UNION ALL SELECT CONCAT('category:',l.language_project_id,':',c.key_name),'category',l.id,l.id,'','',c.key_name,t.level_no+1,0,c.position_no,'',c.en,CONCAT(c.en,' ',c.zh)
      FROM categories k JOIN cats c ON c.key_name=k.category_key JOIN aigc_folders l ON l.node_type='language' AND l.language_project_id=k.language_project_id JOIN tree t ON t.id=l.id
    UNION ALL SELECT f.id,'file',f.shown_id,f.physical,f.id,v.id,'',f.level_no+1,1,0,f.updated_at,f.display_name,CONCAT(f.display_name,' ',v.original_name,' ',v.db_file_name)
      FROM logical_files f JOIN aigc_file_versions v ON v.id=f.current_version_id AND v.file_id=f.id WHERE ${liveVersion("v")}
    UNION ALL SELECT CONCAT(CASE WHEN c.key_name='production' THEN 'production-delivered:' ELSE 'delivered:' END,f.pinned),'pinned',
      CONCAT('category:',f.language_project_id,':',c.key_name),f.physical,f.id,f.pinned,c.key_name,f.level_no+1,2,0,f.pinned_at,f.storage_name,CONCAT(f.storage_name,' ',f.original_name)
      FROM delivered f JOIN categories k ON k.language_project_id=f.language_project_id AND k.category_key IN ('production','delivery')
      JOIN cats c ON c.key_name=k.category_key WHERE f.current_version_id<>f.pinned OR f.shown_id<>CONCAT('category:',f.language_project_id,':',c.key_name)
    UNION ALL SELECT CONCAT('request-document:',doc.id),'document',d.id,d.id,doc.id,'','',t.level_no+1,1,0,doc.created_at,doc.original_name,doc.original_name
      FROM tree t JOIN aigc_folders d ON d.id=t.id AND d.node_type='project_info'
      JOIN project_requests req ON req.project_id=d.project_id AND req.status='accepted' AND req.deleted_at IS NULL
      JOIN project_request_documents doc ON doc.request_id=req.id AND doc.request_revision=req.revision AND doc.deleted_at IS NULL
  )`;
}
