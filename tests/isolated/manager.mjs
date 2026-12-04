/**
 * Disposable isolated-run manager: one owned MySQL 8.4.13 container per run (tmpfs, loopback, random port,
 * owner label), a DDL step as root, a DML-only application account with verified TLS, and a run directory
 * outside the repository. Cleanup and recovery act only on evidence that names this run.
 */
import {spawn} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, readdirSync} from 'node:fs';
import {hostname} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseEnv} from 'node:util';
import mysql from 'mysql2/promise';
import {mysqlOptions} from '../../db/mysql/config.ts';
import {readMigrations} from '../../scripts/mysql/migrations.mjs';
import {verifySchema} from '../../scripts/mysql/verify-schema.mjs';
import {verifyTriggers} from '../../scripts/mysql/verify-triggers.mjs';
import {childEnv} from './child-env.mjs';
import {S3Client} from '@aws-sdk/client-s3';
import {verifyStorageRunMarker, writeStorageRunMarker, STORAGE_MARKER_KIND, storageMarkerKey} from '../storage-run-marker.mjs';
import {cleanOwnedStorage} from '../owned-storage-cleanup.mjs';
import {IsolatedRunError, MARKER_KIND, assertRunId, createRunDir, defaultRoot, fail, readMarker, readPrivate, readSecrets, removeRunDir, runPaths, writeDiagnostic, writeMarker, writePrivate} from './run-store.mjs';
import {IMAGE, PURPOSE, PURPOSE_LABEL, RUN_LABEL, assertPortFree, docker as realDocker, freePort, inspectContainer, listeningAddresses, loopbackAddress, openssl, pidAlive, processInfo} from './system.mjs';

export const DATABASE = 'lifewood_aigc_audit';
export const APP_USER = 'lifewood_audit';
export const RUN_SOURCE = 'synthetic-historical-regression-audit';
export const OFFLINE_BUCKET = 'lifewood-isolated-offline';
export const OFFLINE_PLACEHOLDER = 'offline-placeholder-not-a-credential';
// The user-confirmed dedicated test bucket (2026-10-30). A run owns only lifewood-audit/runs/<run>/ in it; the
// prefix and marker are ownership checks, not IAM isolation: the key can reach the whole bucket.
export const SHARED_TEST_BUCKET = 'local-aigc';
export const WASABI_ENDPOINT = 'https://s3.ap-southeast-1.wasabisys.com', WASABI_REGION = 'ap-southeast-1';
// The SDK addresses the bucket as a virtual host; signed browser URLs may use either form.
export const WASABI_EGRESS = `s3.ap-southeast-1.wasabisys.com:443,${SHARED_TEST_BUCKET}.s3.ap-southeast-1.wasabisys.com:443`;
export const TLS_DIR = '/run/lifewood-tls';
export const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const GUARD = new URL('./egress-guard.mjs', import.meta.url);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const containerName = run => `lifewood-isolated-${run}`;
const secret = () => randomBytes(24).toString('base64url');
const prefixFor = run => `lifewood-audit/runs/${run}/`;
const privateIPv4 = host => /^(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}$|^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$|^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) && host.split('.').every(n => Number(n) <= 255);

/**
 * Explicit, complete configuration of one run. Offline: placeholder keys, the server reaches no storage.
 * local-aigc: the keys copied from an explicitly named source file, bound to this run's prefix.
 */
export function environmentFile(marker, secrets, ca, storage = null) {
 const bucket = storage ? SHARED_TEST_BUCKET : OFFLINE_BUCKET;
 const values = {
  LIFEWOOD_ENV: 'audit', FILE_TRANSFER_MODE: 'direct',
  MYSQL_HOST: '127.0.0.1', MYSQL_PORT: String(marker.mysql.port), MYSQL_DATABASE: DATABASE, MYSQL_USER: APP_USER, MYSQL_PASSWORD: secrets.app,
  MYSQL_TLS_CA: ca,
  WASABI_BUCKET: bucket, WASABI_PREFIX: prefixFor(marker.run), WASABI_REGION, WASABI_ENDPOINT,
  WASABI_ACCESS_KEY_ID: storage?.accessKeyId ?? OFFLINE_PLACEHOLDER, WASABI_SECRET_ACCESS_KEY: storage?.secretAccessKey ?? OFFLINE_PLACEHOLDER,
  LIFEWOOD_AUDIT_RUN: marker.run, LIFEWOOD_AUDIT_DISPOSABLE_MYSQL: marker.container.id, LIFEWOOD_AUDIT_MYSQL_ACCOUNT_HOST: marker.mysql.accountHost,
  LIFEWOOD_AUDIT_RESOURCE: `${DATABASE}:${bucket}:${prefixFor(marker.run)}`,
  ...(storage ? {LIFEWOOD_AUDIT_SHARED_BUCKET: SHARED_TEST_BUCKET} : {LIFEWOOD_ISOLATED_STORAGE: 'offline'}),
 };
 return Object.entries(values).map(([key, value]) => `${key}=${key === 'MYSQL_TLS_CA' ? JSON.stringify(value) : value}`).join('\n') + '\n';
}

async function generateTls(paths, run) {
 mkdirSync(paths.tls, {mode: 0o700});
 writePrivate(join(paths.tls, 'server.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n');
 await openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', `/CN=lifewood-isolated-ca-${run}`,
  '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], paths.tls);
 await openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost'], paths.tls);
 await openssl(['x509', '-req', '-sha256', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '0x' + randomBytes(16).toString('hex'), '-days', '2', '-out', 'server.pem', '-extfile', 'server.ext'], paths.tls);
 const read = name => readFileSync(join(paths.tls, name), 'utf8').replace(/\r\n/g, '\n'); // Windows OpenSSL writes CRLF.
 return {ca: read('ca.pem'), cert: read('server.pem'), key: read('server.key')};
}

/** Container-level evidence. Every field is compared with the marker; any difference refuses. */
export function assertContainerEvidence(info, marker, {running = true} = {}) {
 if (!info) fail('RUN_CONTAINER_MISSING', 'the recorded container does not exist');
 const labels = info.Config?.Labels || {};
 if (labels[RUN_LABEL] !== marker.run) fail('RUN_CONTAINER_FOREIGN', 'container run label differs from this run');
 if (labels[PURPOSE_LABEL] !== PURPOSE) fail('RUN_CONTAINER_FOREIGN', 'container purpose label differs');
 if (info.Id !== marker.container.id) fail('RUN_CONTAINER_FOREIGN', 'container id differs from the marker');
 if (info.Name !== '/' + containerName(marker.run)) fail('RUN_CONTAINER_FOREIGN', 'container name differs');
 if (info.Config?.Image !== IMAGE) fail('RUN_CONTAINER_IMAGE', 'container image differs');
 if (info.Config?.Hostname !== marker.container.hostname) fail('RUN_CONTAINER_HOSTNAME', 'container hostname differs');
 if ((info.Mounts || []).some(mount => mount.Type !== 'tmpfs') || (info.HostConfig?.Binds || []).length) fail('RUN_CONTAINER_MOUNTS', 'only tmpfs mounts are allowed');
 if (JSON.stringify(Object.keys(info.HostConfig?.Tmpfs || {}).sort()) !== JSON.stringify([TLS_DIR, '/var/lib/mysql'])) fail('RUN_CONTAINER_MOUNTS', 'unexpected tmpfs layout');
 const published = Object.entries(info.HostConfig?.PortBindings || {}).filter(([, value]) => value?.length);
 if (published.length !== 1 || published[0][0] !== '3306/tcp' || published[0][1].length !== 1 || published[0][1][0].HostIp !== '127.0.0.1') fail('RUN_CONTAINER_PORTS', 'MySQL must be published on 127.0.0.1 only');
 if (running) {
  if (!info.State?.Running) fail('RUN_CONTAINER_STOPPED', 'container is not running');
  const live = Object.entries(info.NetworkSettings?.Ports || {}).filter(([, value]) => value?.length);
  if (live.length !== 1 || live[0][0] !== '3306/tcp' || live[0][1].some(binding => binding.HostIp !== '127.0.0.1') || live[0][1].some(binding => Number(binding.HostPort) !== marker.mysql.port)) fail('RUN_CONTAINER_PORTS', 'live port binding differs from the marker');
 }
 return true;
}

const expectedGrants = host => [
 `GRANT USAGE ON *.* TO \`${APP_USER}\`@\`${host}\``,
 `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${DATABASE}\`.* TO \`${APP_USER}\`@\`${host}\``,
];

/** Full identity check through the application account and the real TLS/environment policy. */
export async function verifyRun({root, run, docker = realDocker} = {}) {
 const paths = runPaths(root, run), marker = readMarker(paths, run);
 if (marker.state !== 'ready') fail('RUN_NOT_READY', `run state is ${marker.state}`);
 if (!marker.container?.id) fail('RUN_CONTAINER_UNKNOWN', 'marker has no container');
 const info = await inspectContainer(docker, marker.container.id);
 assertContainerEvidence(info, marker);
 const values = parseEnv(readPrivate(paths.env));
 if (values.LIFEWOOD_AUDIT_RUN !== run || values.LIFEWOOD_AUDIT_DISPOSABLE_MYSQL !== info.Id || values.MYSQL_PORT !== String(marker.mysql.port) || values.LIFEWOOD_AUDIT_MYSQL_ACCOUNT_HOST !== marker.mysql.accountHost) fail('RUN_ENV_MISMATCH', 'environment file differs from the marker');
 const options = mysqlOptions(values);
 if (options.ssl?.rejectUnauthorized !== true || options.ssl?.verifyIdentity !== true || !options.ssl?.ca) fail('RUN_TLS_POLICY', 'TLS must verify the CA and identity');
 const connection = await mysql.createConnection({...options, connectTimeout: 10000});
 try {
  const [[identity]] = await connection.query('SELECT CURRENT_USER() account, DATABASE() db, VERSION() version, @@hostname host');
  const [[cipher]] = await connection.query("SHOW SESSION STATUS LIKE 'Ssl_version'");
  if (identity.account !== `${APP_USER}@${marker.mysql.accountHost}`) fail('RUN_DB_IDENTITY', 'CURRENT_USER differs');
  if (identity.db !== DATABASE) fail('RUN_DB_IDENTITY', 'DATABASE differs');
  if (identity.version !== '8.4.13') fail('RUN_DB_VERSION', 'VERSION differs');
  if (identity.host !== info.Config.Hostname) fail('RUN_DB_HOSTNAME', '@@hostname differs from the container hostname');
  if (!/^TLSv1\.[23]$/.test(cipher?.Value || '')) fail('RUN_DB_TLS', 'session is not using TLS 1.2+');
  const [rows] = await connection.query('SELECT id, source FROM _lifewood_test_run');
  if (rows.length !== 1 || rows[0].id !== run || rows[0].source !== RUN_SOURCE) fail('RUN_DB_ROW', 'run row differs from this run');
  const [grants] = await connection.query('SHOW GRANTS');
  const actual = grants.map(row => Object.values(row)[0]).sort(), wanted = expectedGrants(marker.mysql.accountHost).sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) fail('RUN_DB_GRANTS', 'application account privileges differ from DML-only');
  return {run, container: info.Id.slice(0, 12), hostname: identity.host, port: marker.mysql.port, account: identity.account, database: identity.db, version: identity.version, tls: cipher.Value, runRow: true, grants: 'SELECT, INSERT, UPDATE, DELETE', mounts: 'tmpfs', binding: '127.0.0.1'};
 } finally { await connection.end(); }
}

async function rootConnection(port, password, ca) {
 return mysql.createConnection({host: '127.0.0.1', port, user: 'root', password, connectTimeout: 5000, multipleStatements: false,
  ssl: ca ? {ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2'} : {rejectUnauthorized: false, minVersion: 'TLSv1.2'}});
}

/**
 * Reads only the two key fields from an explicitly named configuration file, after checking that the file
 * itself selects the dedicated test bucket at the expected location. Nothing else is copied or printed.
 */
export function sharedStorageCredentials(file) {
 if (!file) fail('STORAGE_SOURCE_REQUIRED', 'name the configuration file that holds the local-aigc key');
 let values;
 try { values = parseEnv(readFileSync(resolve(file), 'utf8')); } catch { fail('STORAGE_SOURCE_UNREADABLE', 'the storage key source file cannot be read'); }
 if (values.WASABI_BUCKET !== SHARED_TEST_BUCKET) fail('STORAGE_SOURCE_BUCKET', `the source file does not select ${SHARED_TEST_BUCKET}`);
 if (values.WASABI_ENDPOINT?.replace(/\/$/, '') !== WASABI_ENDPOINT || values.WASABI_REGION !== WASABI_REGION) fail('STORAGE_SOURCE_LOCATION', 'the source file names another Wasabi location');
 if (!values.WASABI_ACCESS_KEY_ID?.trim() || !values.WASABI_SECRET_ACCESS_KEY?.trim()) fail('STORAGE_SOURCE_KEY', 'the source file has no Wasabi key');
 return {accessKeyId: values.WASABI_ACCESS_KEY_ID.trim(), secretAccessKey: values.WASABI_SECRET_ACCESS_KEY.trim()};
}
const storageClient = values => new S3Client({region: values.WASABI_REGION, endpoint: values.WASABI_ENDPOINT, maxAttempts: 1,
 credentials: {accessKeyId: values.WASABI_ACCESS_KEY_ID, secretAccessKey: values.WASABI_SECRET_ACCESS_KEY}});
const runStorageMarker = (marker, values) => ({run: marker.run, database: DATABASE, wasabiPrefix: values.WASABI_PREFIX, resource: values.LIFEWOOD_AUDIT_RESOURCE, port: values.MYSQL_PORT, bucket: values.WASABI_BUCKET});

/** Creates one run. Root credentials are used only in this privileged step and stay in the 0600 run dir. */
export async function createRun({root, docker = realDocker, onProgress = () => {}, storage = 'offline', storageSource} = {}) {
 if (!['offline', SHARED_TEST_BUCKET].includes(storage)) fail('STORAGE_MODE_INVALID', `storage must be offline or ${SHARED_TEST_BUCKET}`);
 const keys = storage === SHARED_TEST_BUCKET ? sharedStorageCredentials(storageSource) : null;
 const run = randomUUID(), paths = runPaths(root, run);
 await docker(['image', 'inspect', '--format', '{{.Id}}', IMAGE]); // Present locally; never pulled.
 createRunDir(paths);
 const secrets = {root: secret(), app: secret(), mfa: randomBytes(32).toString('hex')};
 writePrivate(paths.secrets, JSON.stringify(secrets));
 const marker = {kind: MARKER_KIND, schema: 1, run, state: 'creating', createdAt: new Date().toISOString(),
  owner: {pid: process.pid, host: hostname(), started: new Date(Date.now() - process.uptime() * 1000).toISOString()},
  container: null, mysql: {host: '127.0.0.1', port: null, database: DATABASE, user: APP_USER, accountHost: null}, app: null,
  storage: {bucket: keys ? SHARED_TEST_BUCKET : OFFLINE_BUCKET, prefix: prefixFor(run), owned: false}};
 writeMarker(paths, marker);
 const update = changes => { Object.assign(marker, changes); writeMarker(paths, marker); };
 let connection;
 try {
  const tls = await generateTls(paths, run);
  onProgress('tls');
  // The initial root password is visible in `docker inspect`; it is rotated over verified TLS below.
  const bootstrap = secret();
  const id = await docker(['run', '--detach', '--rm', '--name', containerName(run), '--label', `${RUN_LABEL}=${run}`, '--label', `${PURPOSE_LABEL}=${PURPOSE}`,
   '--publish', '127.0.0.1::3306', '--tmpfs', '/var/lib/mysql:rw', '--tmpfs', `${TLS_DIR}:rw,mode=0755`,
   '--env', `MYSQL_ROOT_PASSWORD=${bootstrap}`, '--env', 'MYSQL_ROOT_HOST=%', IMAGE,
   '--innodb-buffer-pool-size=67108864', '--mysqlx=OFF', '--disable-log-bin', '--require-secure-transport=ON']);
  if (!/^[a-f0-9]{64}$/.test(id)) fail('DOCKER_UNEXPECTED_ID', 'docker returned an unexpected container id');
  update({container: {id, name: containerName(run), hostname: null}});
  const info = await inspectContainer(docker, id);
  const port = Number(info?.NetworkSettings?.Ports?.['3306/tcp']?.[0]?.HostPort);
  update({container: {id, name: containerName(run), hostname: info?.Config?.Hostname}, mysql: {...marker.mysql, port}});
  assertContainerEvidence(info, marker);
  onProgress('container');
  for (const [name, content] of [['ca.pem', tls.ca], ['server.pem', tls.cert], ['server.key', tls.key]])
   await docker(['exec', '-i', '-u', 'root', id, 'sh', '-c', `umask 077 && cat > ${TLS_DIR}/${name}`], {input: content});
  await docker(['exec', '-u', 'root', id, 'sh', '-c', `chown -R mysql:mysql ${TLS_DIR} && chmod 0700 ${TLS_DIR}`]);
  for (const name of ['ca.key', 'server.key', 'server.csr', 'server.ext']) rmSync(join(paths.tls, name), {force: true});
  writePrivate(paths.ca, tls.ca);
  for (let attempt = 0; attempt < 240 && !connection; attempt++) {
   try { connection = await rootConnection(port, bootstrap); }
   catch { if (!(await inspectContainer(docker, id))?.State?.Running) fail('MYSQL_EXITED', 'container stopped during start'); await sleep(1000); }
  }
  if (!connection) fail('MYSQL_NOT_READY', 'owned MySQL did not become ready');
  onProgress('ready');
  const [[seen]] = await connection.query("SELECT SUBSTRING_INDEX(USER(), '@', -1) host, VERSION() version");
  if (seen.version !== '8.4.13') fail('RUN_DB_VERSION', 'unexpected MySQL version');
  if (!privateIPv4(seen.host)) fail('RUN_ACCOUNT_HOST', 'the server sees the host from an unexpected address');
  await connection.query(`SET GLOBAL ssl_ca='${TLS_DIR}/ca.pem', ssl_cert='${TLS_DIR}/server.pem', ssl_key='${TLS_DIR}/server.key'`);
  await connection.query('ALTER INSTANCE RELOAD TLS');
  await connection.end();
  connection = await rootConnection(port, bootstrap, tls.ca); // From here on the server identity is verified.
  await connection.query("ALTER USER 'root'@'%' IDENTIFIED BY ?", [secrets.root]);
  await connection.query("RENAME USER 'root'@'%' TO 'root'@?", [seen.host]);
  update({mysql: {...marker.mysql, accountHost: seen.host}, state: 'provisioning'});
  // Privileged DDL step: schema, migrations, precreated helper tables and the run row.
  await connection.query(`CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
  await connection.query(`USE \`${DATABASE}\``);
  await connection.query('CREATE TABLE _lifewood_migrations (version VARCHAR(40) PRIMARY KEY,sha256 CHAR(64) NOT NULL,completed BOOLEAN NOT NULL DEFAULT FALSE) ENGINE=InnoDB');
  const migrations = await readMigrations();
  for (const migration of migrations) {
   await connection.execute('INSERT INTO _lifewood_migrations(version,sha256) VALUES (?,?)', [migration.version, migration.digest]);
   for (const statement of migration.statements) await connection.query(statement);
   await connection.execute('UPDATE _lifewood_migrations SET completed=TRUE WHERE version=? AND sha256=?', [migration.version, migration.digest]);
  }
  await verifySchema(connection, migrations.at(-1).version);
  await verifyTriggers(connection, migrations.flatMap(migration => migration.statements));
  await connection.query('CREATE TABLE _lifewood_test_run (id VARCHAR(40) NOT NULL PRIMARY KEY, source VARCHAR(80) NOT NULL) ENGINE=InnoDB');
  await connection.query('CREATE TABLE _lifewood_bootstrap (version VARCHAR(40) NOT NULL PRIMARY KEY, created_at VARCHAR(40) NOT NULL) ENGINE=InnoDB');
  await connection.query('CREATE TABLE mysql_test_rates_fixture LIKE security_rate_limits');
  await connection.execute('INSERT INTO _lifewood_test_run (id, source) VALUES (?, ?)', [run, RUN_SOURCE]);
  await connection.query(`CREATE USER '${APP_USER}'@? IDENTIFIED BY ? REQUIRE SSL`, [seen.host, secrets.app]);
  await connection.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${DATABASE}\`.* TO '${APP_USER}'@?`, [seen.host]);
  await connection.end(); connection = null;
  writePrivate(paths.secrets, JSON.stringify(secrets));
  writePrivate(paths.env, environmentFile(marker, secrets, tls.ca, keys));
  update({state: 'ready', readyAt: new Date().toISOString()});
  const evidence = await verifyRun({root, run, docker});
  onProgress('verified');
  return {run, dir: paths.dir, env: paths.env, evidence};
 } catch (error) {
  await connection?.end().catch(() => {});
  const failure = {code: error.code || 'CREATE_FAILED', message: String(error.message).slice(0, 500)};
  writeDiagnostic(paths, 'create-failure', {...failure, state: marker.state});
  update({state: 'create-failed'});
  // Remove only the container this call created, after checking its labels; the run dir stays for review.
  if (marker.container?.id) {
   const info = await inspectContainer(docker, marker.container.id).catch(() => null);
   if (info?.Config?.Labels?.[RUN_LABEL] === run) await docker(['rm', '--force', marker.container.id]).catch(() => {});
  }
  throw error;
 }
}

export async function ownerAlive(owner) {
 if (!owner || owner.pid === process.pid) return false;
 if (owner.host !== hostname()) return true; // Cannot prove another host's process is gone.
 const info = await processInfo(owner.pid).catch(() => null);
 if (!info) return false;
 return Math.abs(Date.parse(info.created) - Date.parse(owner.started)) < 5000;
}

async function stopRecordedApp(paths, marker) {
 const app = marker.app;
 if (!app?.pid) return 'none';
 const info = await processInfo(app.pid);
 if (!info) return 'not-running';
 const ours = String(info.commandLine || '').includes(`egress-guard.mjs?run=${marker.run}`) && Math.abs(Date.parse(info.created) - Date.parse(app.created)) < 5000;
 if (!ours) fail('RUN_APP_FOREIGN', 'the recorded app pid now belongs to a different process; it was not stopped');
 process.kill(app.pid);
 for (let i = 0; i < 100 && pidAlive(app.pid); i++) await sleep(100);
 if (pidAlive(app.pid)) fail('RUN_APP_STILL_RUNNING', 'the recorded app process did not stop');
 return 'stopped';
}

async function removeContainer(docker, marker) {
 const again = await inspectContainer(docker, marker.container.id);
 if (!again) return 'absent';
 if (again.Config?.Labels?.[RUN_LABEL] !== marker.run) fail('RUN_CONTAINER_FOREIGN', 'container label changed before removal');
 await docker(['rm', '--force', again.Id]);
 for (let i = 0; i < 100 && await inspectContainer(docker, again.Id); i++) await sleep(200);
 if (await inspectContainer(docker, again.Id)) fail('RUN_CONTAINER_REMAINS', 'container still exists after removal');
 return 'removed';
}

/**
 * cleanup: run must be ready and pass full verification (marker, container, DB identity, run row).
 * recover: interrupted run; owner must be dead; partial state is accepted, but every container acted on must carry this run's label.
 */
export async function cleanupRun({root, run, docker = realDocker, mode = 'cleanup'} = {}) {
 assertRunId(run);
 const paths = runPaths(root, run);
 const marker = readMarker(paths, run); // Missing or foreign marker: refuse with nothing deleted.
 const steps = [];
 try {
  if (await ownerAlive(marker.owner)) fail('RUN_OWNER_ALIVE', 'the owning process is still running');
  if (mode === 'cleanup') {
   await verifyRun({root, run, docker});
   steps.push('verified');
  } else if (mode === 'recover') {
   if (marker.container?.id) {
    const info = await inspectContainer(docker, marker.container.id);
    if (info) {
     assertContainerEvidence(info, {...marker, container: {...marker.container, hostname: marker.container.hostname ?? info.Config?.Hostname}, mysql: {...marker.mysql, port: marker.mysql.port ?? Number(info.NetworkSettings?.Ports?.['3306/tcp']?.[0]?.HostPort)}}, {running: false});
     if (marker.state === 'ready' && info.State?.Running) { await verifyRun({root, run, docker}); steps.push('verified'); }
     else steps.push('container-evidence');
    }
   } else {
    // Interrupted before docker returned an id: only a container carrying this run's label and name qualifies.
    const ids = (await docker(['ps', '--all', '--quiet', '--no-trunc', '--filter', `label=${RUN_LABEL}=${run}`])).split(/\s+/).filter(Boolean);
    if (ids.length > 1) fail('RUN_CONTAINER_AMBIGUOUS', 'more than one container carries this run label');
    if (ids.length === 1) {
     const info = await inspectContainer(docker, ids[0]);
     if (info?.Name !== '/' + containerName(run) || info?.Config?.Labels?.[PURPOSE_LABEL] !== PURPOSE) fail('RUN_CONTAINER_FOREIGN', 'labelled container has an unexpected name or purpose');
     marker.container = {id: info.Id, name: containerName(run), hostname: info.Config.Hostname};
    }
   }
  } else fail('RUN_MODE_INVALID', 'mode must be cleanup or recover');
  steps.push('app:' + await stopRecordedApp(paths, marker));
  if (marker.storage?.bucket === SHARED_TEST_BUCKET) steps.push('storage:' + await cleanRunStorage(paths, marker));
  if (marker.container?.id) steps.push('container:' + await removeContainer(docker, marker));
  else steps.push('container:none');
  removeRunDir(paths, run);
  steps.push('run-dir:removed');
  return {run, mode, steps};
 } catch (error) {
  const file = writeDiagnostic(paths, `${mode}-failure`, {code: error.code || 'UNCLASSIFIED', message: String(error.message).slice(0, 500), steps, state: marker.state});
  if (file) error.diagnostic = file;
  throw error;
 }
}

/**
 * Removes this run's objects only: the prefix must carry this run's marker, and every listed key must be under
 * it. Without a marker, any object under the prefix refuses cleanup and the run stays for review.
 */
async function cleanRunStorage(paths, marker) {
 if (marker.storage?.bucket !== SHARED_TEST_BUCKET) return 'offline';
 let values;
 try { values = parseEnv(readPrivate(paths.env)); } catch { fail('RUN_STORAGE_ENV', 'the run configuration is missing; storage cleanup cannot prove ownership'); }
 if (values.WASABI_BUCKET !== SHARED_TEST_BUCKET || values.WASABI_PREFIX !== prefixFor(marker.run)) fail('RUN_STORAGE_ENV', 'storage configuration differs from this run');
 const client = storageClient(values), owner = runStorageMarker(marker, values);
 try {
  try { await verifyStorageRunMarker(client, owner, values); }
  catch (error) {
   if (error.code !== 'STORAGE_MARKER_MISSING') throw error;
   const {ListObjectsV2Command} = await import('@aws-sdk/client-s3');
   const page = await client.send(new ListObjectsV2Command({Bucket: SHARED_TEST_BUCKET, Prefix: values.WASABI_PREFIX, MaxKeys: 1}));
   if (page.KeyCount) fail('RUN_STORAGE_UNOWNED', 'objects exist under this run prefix without its ownership marker');
   return 'empty';
  }
  const cleaned = await cleanOwnedStorage(client, owner, values);
  return `cleaned:${cleaned.objects}:${cleaned.multipart}`;
 } finally { client.destroy(); }
}

export async function statusRuns({root, run} = {}) {
 const base = resolve(root || defaultRoot());
 const ids = run ? [assertRunId(run)] : (existsSync(base) ? readdirSync(base).filter(name => /^[a-f0-9-]{36}$/.test(name)) : []);
 const rows = [];
 for (const id of ids) {
  try {
   const marker = readMarker(runPaths(base, id), id);
   rows.push({run: id, state: marker.state, createdAt: marker.createdAt, container: marker.container?.id?.slice(0, 12) ?? null, mysqlPort: marker.mysql?.port ?? null,
    accountHost: marker.mysql?.accountHost ?? null, ownerAlive: await ownerAlive(marker.owner), app: marker.app ? {pid: marker.app.pid, port: marker.app.port, alive: pidAlive(marker.app.pid)} : null});
  } catch (error) { rows.push({run: id, error: error.code || 'UNREADABLE'}); }
 }
 return rows;
}

/**
 * Claims this run's storage prefix for app use: writes the ownership marker once (refusing any marker or object
 * already there) so cleanup can later prove ownership before deleting. A regression run writes its own marker
 * at prepare, so one run serves either the regression or app acceptance, never both.
 */
async function claimRunStorage(paths, marker) {
 const values = parseEnv(readPrivate(paths.env));
 if (values.WASABI_BUCKET !== SHARED_TEST_BUCKET) return 'offline';
 const client = storageClient(values);
 try {
  if (marker.storage?.owned) { await verifyStorageRunMarker(client, runStorageMarker(marker, values), values); return 'verified'; }
  await writeStorageRunMarker(client, runStorageMarker(marker, values), values);
  marker.storage = {...marker.storage, owned: true}; writeMarker(paths, marker);
  return 'claimed';
 } finally { client.destroy(); }
}

/** Starts the built app from this worktree against the run with an allowlisted environment (offline, or local-aigc egress only). */
export async function startApp({root, run, port, docker = realDocker, timeoutMs = 60000, permanentDelete = false, storageEgress = true} = {}) {
 const paths = runPaths(root, run);
 await verifyRun({root, run, docker});
 const marker = readMarker(paths, run), secrets = readSecrets(paths);
 const values = parseEnv(readPrivate(paths.env)), bucket = values.WASABI_BUCKET;
 const storageState = await claimRunStorage(paths, marker);
 if (marker.app?.pid && pidAlive(marker.app.pid)) fail('RUN_APP_RUNNING', 'an app process is already recorded for this run');
 const server = join(REPO_ROOT, 'dist-mysql', 'launcher', 'server.mjs');
 if (!existsSync(server)) fail('APP_NOT_BUILT', 'build this worktree first: node scripts/mysql-local.mjs build');
 const selected = port ? Number(port) : await freePort([marker.mysql.port]);
 if (!Number.isInteger(selected) || selected < 1024 || selected > 65535) fail('PORT_INVALID', 'port must be 1024-65535');
 await assertPortFree(selected);
 const env = childEnv({LIFEWOOD_ENV_FILE: paths.env, LIFEWOOD_EXPECT_ENV: 'audit', NODE_ENV: 'production', PORT: selected, ZHIPU_API_KEY: '',
  MFA_ENCRYPTION_KEY: secrets.mfa, LIFEWOOD_ISOLATED_EGRESS_LOG: paths.egress,
  // Opt-in for acceptance of the deletion flow: bound to exactly this run's resource. Offline, purges fail closed
  // at the egress guard; with local-aigc only the Wasabi endpoint is reachable and only this run's keys match.
  // storageEgress:false keeps the run's configuration but refuses the endpoint: a real network-level storage failure.
  ...(bucket === SHARED_TEST_BUCKET && storageEgress ? {LIFEWOOD_ISOLATED_EGRESS_ALLOW: WASABI_EGRESS} : {}),
  ...(permanentDelete ? {LIFEWOOD_PERMANENT_DELETE_ENABLED: 'true', LIFEWOOD_PERMANENT_DELETE_RESOURCE: `${DATABASE}:${bucket}:${prefixFor(marker.run)}`} : {})}, process.env, {test: false});
 const log = openSync(paths.appLog, 'a', 0o600);
 const guard = `${pathToFileURL(fileURLToPath(GUARD)).href}?run=${run}`;
 const child = spawn(process.execPath, ['--import', guard, server], {cwd: REPO_ROOT, env, detached: true, windowsHide: true, stdio: ['ignore', log, log]});
 closeSync(log);
 child.unref();
 const info = await processInfo(child.pid);
 marker.app = {pid: child.pid, port: selected, created: info?.created ?? new Date().toISOString(), startedAt: new Date().toISOString()};
 writeMarker(paths, marker);
 try {
  let status = null;
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
   if (!pidAlive(child.pid)) fail('APP_EXITED', 'the app server exited; see app-server.log in the run dir');
   try { status = (await fetch(`http://localhost:${selected}/api/session`, {signal: AbortSignal.timeout(2000)})).status; if (status === 401) break; } catch { /* still starting */ }
   await sleep(250);
  }
  if (status !== 401) fail('APP_NOT_READY', `/api/session did not answer 401 (last ${status})`);
  const addresses = await listeningAddresses(child.pid);
  if (!addresses.length || !addresses.every(loopbackAddress)) fail('APP_LISTENER_NOT_LOOPBACK', `listening on ${addresses.join(', ') || 'nothing'}`);
  return {run, pid: child.pid, port: selected, url: `http://localhost:${selected}`, session: status, listeners: addresses, storage: {bucket, prefix: prefixFor(marker.run), marker: storageState}};
 } catch (error) {
  writeDiagnostic(paths, 'start-app-failure', {code: error.code || 'UNCLASSIFIED', message: String(error.message).slice(0, 500)});
  try { process.kill(child.pid); } catch { /* already gone */ }
  for (let i = 0; i < 50 && pidAlive(child.pid); i++) await sleep(100);
  throw error;
 }
}

export async function stopApp({root, run} = {}) {
 const paths = runPaths(root, run), marker = readMarker(paths, run);
 const result = await stopRecordedApp(paths, marker);
 marker.app = null; writeMarker(paths, marker);
 return {run, app: result};
}

/** Blocked egress attempts recorded by the guard (host/port only). */
export function egressRecords({root, run} = {}) {
 const paths = runPaths(root, run);
 if (!existsSync(paths.egress)) return [];
 return readPrivate(paths.egress).split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export {IsolatedRunError, runPaths, readMarker, writeMarker, readSecrets, STORAGE_MARKER_KIND, storageMarkerKey};
