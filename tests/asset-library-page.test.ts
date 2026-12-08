import assert from "node:assert/strict";
import test from "node:test";
import { readAssetBrowser } from "../db/asset-browser";
import { contractDatabase } from "./support/contract-database";

test("asset pages keep current versions, scoped sources, search, permissions and stable ties", async t => {
  const db = contractDatabase();
  t.after(()=>db.sqlite.close());
  const actor={email:"pm@test",access:"project"};
  for (const [id,code] of [["media","LIB.video"],["shared","LIB.audio"],["source","LIB.collection.src"]]) {
    db.insert("aigc_folders",{id, folder_code:code, node_type:"library_root",name:id,path_cache:"/Library/"+id});
  }
  const file=(id:string,folder:string)=>{
    db.insert("aigc_files",{id,folder_id:folder,source:"internal",display_name:id,file_kind:"video",current_version_id:id+"-current"});
    db.insert("aigc_file_versions",{id:id+"-current",file_id:id,original_name:id+".mp4",version_number:2});
  };
  for (const id of ["first","other"]) file(id,"source");
  file("public-a","shared"); file("public-b","media");
  for(let i=0;i<26;i++) {
    const id="case-"+String(i).padStart(2,"0");
    db.insert("asset_collections",{id,collection_code:id,title:i===25?"needle":"film "+i,created_by:i===25?actor.email:"other",root_folder_id:"source",final_folder_id:"media",source_folder_id:"source",final_file_id:i===25?"first":null});
  }
  for (const [id,fileId,cid] of [["one","first","case-25"],["two","other","case-00"]]) {
    db.insert("asset_collection_files",{id,collection_id:cid,file_id:fileId,relation_type:"source"});
  }
  const get=(q:string)=>readAssetBrowser(db,actor,new URLSearchParams(q),()=>true).then(value=>{
    if (!("items" in value)) throw Error("Expected an asset page");
    return value;
  });
  const first=await get("view=cards"), second=await get("view=cards&offset=24");
  assert.equal(first.items.length,24); assert.equal(second.items.length,2);
  assert.equal(new Set([...first.items,...second.items].map(x=>x.id)).size,26);
  assert.deepEqual((await get("view=cards&q=needle&mine=1")).items.map(x=>x.id),["case-25"]);
  const detail=await get("view=members&id=case-25");
  assert.deepEqual(detail.items.map(x=>x.current_version_id),["first-current"]);
  assert.deepEqual((await get("view=history&id=case-25")).items.map(x=>x.id),["first-current"]);
  const shared=await get("view=public&category=LIB.audio&q=public");
  assert.deepEqual(shared.items.map(x=>x.id),["public-a"]);
  assert.equal("total" in shared && shared.total,2);
  const hidden = await readAssetBrowser(db,{email:"editor",access:"production"},new URLSearchParams("view=public"),path=>!path.endsWith("/shared"));
  assert.ok("items" in hidden);
  assert.deepEqual(hidden.items.map(row=>row.id),["public-b"]);
  await assert.rejects(get("view=members&id=missing"),/unavailable/);
  await assert.rejects(get("view=cards&offset=-1"),/Invalid page/);
  await assert.rejects(readAssetBrowser(db,{...actor,access:"client"},new URLSearchParams("view=public"),()=>true),/unavailable/);
  await assert.rejects(readAssetBrowser(db,{...actor,access:"quality"},new URLSearchParams("view=history&id=case-25"),()=>true),/unavailable/);
  // A cached first row can paint immediately. Only a collection with one live
  // source is complete; paging the members endpoint still returns all others.
  db.insert("aigc_files",{id:"third",folder_id:"source",source:"internal",display_name:"third",file_kind:"video",current_version_id:"third-v"});
  db.insert("asset_collection_files",{id:"three",collection_id:"case-25",file_id:"third",relation_type:"source"});
  const filtered=await get("view=cards&q=needle");
  assert.equal(filtered.items[0].source_count,2);
  assert.ok("previews" in filtered);
  assert.equal(filtered.previews.length,1);
  assert.deepEqual((await get("view=members&id=case-25")).items.map(row=>row.id),["one","three"]);
  // The collection itself is live; a source/finished file in a deleted branch
  // must disappear from its summary, membership, dropdown and version list.
  db.insert("aigc_folders",{id:"deleted-parent",name:"hidden",folder_code:"hidden",node_type:"library_root",deleted_at:"2026-12-08"});
  db.insert("aigc_folders",{id:"hidden",parent_folder_id:"deleted-parent",folder_code:"hidden-src",node_type:"library_collection_area"});
  db.sqlite.exec("UPDATE aigc_files SET folder_id='hidden' WHERE id='first'");
  const live=await get("view=cards&q=needle");
  assert.equal(live.items[0].source_count,1);
  assert.equal(live.items[0].final_version_id,null);
  assert.deepEqual((await get("view=members&id=case-25")).items.map(row=>row.id),["three"]);
  assert.deepEqual((await get("view=history&id=case-25")).items,[]);
  db.sqlite.exec("UPDATE aigc_files SET source='project' WHERE id='third'");
  assert.equal((await get("view=members&id=case-25")).items.length,0);
  db.sqlite.exec("UPDATE asset_collections SET status='recycled' WHERE id='case-25'");
  await assert.rejects(get("view=members&id=case-25"),/unavailable/);
});
