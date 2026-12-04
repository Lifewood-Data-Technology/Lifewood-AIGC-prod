/**
 * Storage ownership marker `<prefix>.lifewood-run`. Written at prepare, verified by the server start, the group
 * finish and cleanup before any storage write or delete. A missing or foreign marker refuses.
 */
import assert from 'node:assert/strict';
import {GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client} from '@aws-sdk/client-s3';
import {regressionTarget} from '../scripts/mysql/regression-target.mjs';
import {installStorageDiagnostics,reportStorageFailure} from '../runtime/storage-diagnostics.ts';

export const STORAGE_MARKER_KIND = 'lifewood-regression-run';
export const storageMarkerKey = prefix => {
 assert.ok(typeof prefix === 'string' && prefix.endsWith('/') && prefix.length > 1 && !prefix.split('/').includes('..'), 'OWNED_PREFIX_REQUIRED');
 return prefix + '.lifewood-run';
};
const blocked = message => Object.assign(new Error('BLOCKED: ' + message), {code: 'ISOLATED_STORAGE_BLOCKED', blocked: true});
const refuse = (code, message) => Object.assign(new Error(`${code}: ${message}`), {code});

/** Refuses when the selected run has no real isolated storage (offline disposable run). No client is created. */
export function assertIsolatedStorageAvailable(values = process.env) {
 const target = regressionTarget(values);
 if (target.offline) throw blocked('no isolated storage target is configured (LIFEWOOD_ISOLATED_STORAGE=offline). Storage-backed regression needs a dedicated Wasabi bucket or a run-prefix-restricted key; it does not fall back to any shared bucket.');
 return target;
}

export function regressionStorageClient(values = process.env) {
 assertIsolatedStorageAvailable(values);
 const client = new S3Client({region: values.WASABI_REGION, endpoint: values.WASABI_ENDPOINT, credentials: {accessKeyId: values.WASABI_ACCESS_KEY_ID, secretAccessKey: values.WASABI_SECRET_ACCESS_KEY}, maxAttempts: 1});
 installStorageDiagnostics(client,'regression');
 return client;
}

const send = (storage, command) => storage.send(command, {abortSignal: AbortSignal.timeout(15000)});
const missing = error => error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;

function expected(run, values) {
 const target = assertIsolatedStorageAvailable(values);
 assert.match(run?.run || '', /^[a-f0-9-]{36}$/, 'RUN_MARKER_INVALID');
 return {kind: STORAGE_MARKER_KIND, run: run.run, database: target.database, bucket: target.bucket, prefix: target.prefix, container: target.container ?? null};
}

async function read(storage, Bucket, Key) {
 let body;
 const started=performance.now();
 try {
  const result=await send(storage, new GetObjectCommand({Bucket, Key}));
  try { body=await result.Body?.transformToString?.(); }
  catch(error) { reportStorageFailure('regression','GetObjectCommand',error,started,'body');throw error; }
 }
 catch (error) { if (missing(error)) return null; throw error; }
 try { return JSON.parse(body ?? ''); } catch { throw refuse('STORAGE_MARKER_FOREIGN', 'marker object is not a run marker'); }
}

/** Writes the marker for this run. Refuses when any marker already exists under the prefix. */
export async function writeStorageRunMarker(storage, run, values = process.env) {
 const body = expected(run, values), Key = storageMarkerKey(body.prefix), Bucket = body.bucket;
 try { await send(storage, new HeadObjectCommand({Bucket, Key})); throw refuse('STORAGE_MARKER_EXISTS', 'an ownership marker already exists under this prefix; review it before any run'); }
 catch (error) { if (!missing(error)) throw error; }
 await send(storage, new PutObjectCommand({Bucket, Key, Body: JSON.stringify({...body, createdAt: new Date().toISOString()}), ContentType: 'application/json'}));
 await verifyStorageRunMarker(storage, run, values);
 return {bucket: Bucket, key: Key};
}

/** Verifies the marker before any storage write/delete. */
export async function verifyStorageRunMarker(storage, run, values = process.env) {
 const want = expected(run, values), Key = storageMarkerKey(want.prefix);
 const found = await read(storage, want.bucket, Key);
 if (!found) throw refuse('STORAGE_MARKER_MISSING', 'no ownership marker under this prefix');
 for (const field of ['kind', 'run', 'database', 'bucket', 'prefix', 'container'])
  if ((found[field] ?? null) !== want[field]) throw refuse('STORAGE_MARKER_FOREIGN', `marker ${field} differs from this run`);
 return {bucket: want.bucket, key: Key, run: want.run};
}
