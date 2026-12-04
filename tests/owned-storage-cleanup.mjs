import assert from 'node:assert/strict';
import {ListObjectVersionsCommand,ListObjectsV2Command,ListMultipartUploadsCommand,AbortMultipartUploadCommand,DeleteObjectsCommand} from '@aws-sdk/client-s3';
import {assertRunMarker} from '../scripts/mysql/regression-target.mjs';

/** Validate the complete inventory before any deletion; never follow an unscoped key. */
export async function cleanOwnedStorage(storage,marker,values=process.env){
 const target=assertRunMarker(marker,values),Bucket=target.bucket,Prefix=target.prefix;
 assert.ok(Prefix.endsWith('/')&&Prefix.length>1,'OWNED_PREFIX_REQUIRED');
 const send=command=>storage.send(command,{abortSignal:AbortSignal.timeout(15000)});
 const owned=key=>assert.ok(typeof key==='string'&&key.startsWith(Prefix)&&key.length>Prefix.length&&!key.split('/').includes('..'),'OUTSIDE_OWNED_PREFIX');
 const objects=[],parts=[];let KeyMarker,VersionIdMarker;
 const versionPages=new Set();
 for(;;){
  const page=await send(new ListObjectVersionsCommand({Bucket,Prefix,KeyMarker,VersionIdMarker}));
  for(const item of [...page.Versions||[],...page.DeleteMarkers||[]]){owned(item.Key);objects.push({Key:item.Key,VersionId:item.VersionId});}
  if(!page.IsTruncated)break;
  const next=JSON.stringify([page.NextKeyMarker,page.NextVersionIdMarker]);
  assert.ok(page.NextKeyMarker&&!versionPages.has(next),'INVALID_STORAGE_PAGINATION');
  owned(page.NextKeyMarker);versionPages.add(next);KeyMarker=page.NextKeyMarker;VersionIdMarker=page.NextVersionIdMarker;
 }
 let UploadIdMarker;KeyMarker=undefined;const multipartPages=new Set();
 for(;;){
  const page=await send(new ListMultipartUploadsCommand({Bucket,Prefix,KeyMarker,UploadIdMarker}));
  for(const item of page.Uploads||[]){owned(item.Key);assert.ok(item.UploadId,'MISSING_UPLOAD_ID');parts.push({Key:item.Key,UploadId:item.UploadId});}
  if(!page.IsTruncated)break;
  const next=JSON.stringify([page.NextKeyMarker,page.NextUploadIdMarker]);
  assert.ok(page.NextKeyMarker&&!multipartPages.has(next),'INVALID_STORAGE_PAGINATION');
  owned(page.NextKeyMarker);multipartPages.add(next);KeyMarker=page.NextKeyMarker;UploadIdMarker=page.NextUploadIdMarker;
 }
 for(const item of parts)await send(new AbortMultipartUploadCommand({Bucket,...item}));
 for(let i=0;i<objects.length;i+=1000){
  const deleted=await send(new DeleteObjectsCommand({Bucket,Delete:{Objects:objects.slice(i,i+1000),Quiet:true}}));
  assert.equal(deleted.Errors?.length||0,0,'Owned Wasabi cleanup failed');
 }
 const remaining=await send(new ListObjectsV2Command({Bucket,Prefix,MaxKeys:1}));assert.equal(remaining.KeyCount||0,0,'OWNED_OBJECTS_REMAIN');
 const pending=await send(new ListMultipartUploadsCommand({Bucket,Prefix,MaxUploads:1}));assert.equal(pending.Uploads?.length||0,0,'OWNED_MULTIPART_REMAINS');
 return {objects:objects.length,multipart:parts.length};
}
