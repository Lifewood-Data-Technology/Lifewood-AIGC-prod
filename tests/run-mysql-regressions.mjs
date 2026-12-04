import {regressionTarget,assertRunMarker} from '../scripts/mysql/regression-target.mjs';
import {assertRegressionLease} from './regression-lease.mjs';
await assertRegressionLease();
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {dirname,join} from 'node:path';
import net from 'node:net';
import mysql from 'mysql2/promise';
import { loadRegressionEnvironment as loadEnvironment } from '../scripts/mysql/environment.mjs';
import { mysqlOptions } from '../db/mysql/config.ts';
import { childEnv } from './isolated/child-env.mjs';
import { regressionStorageClient, verifyStorageRunMarker } from './storage-run-marker.mjs';
import {storageDiagnosticOutput} from './storage-diagnostic-output.mjs';

loadEnvironment();
const marker = JSON.parse(await readFile(regressionTarget().marker, 'utf8'));
assertRunMarker(marker);
const c = await mysql.createConnection(mysqlOptions());
const [[owned]] = await c.query('SELECT id FROM _lifewood_test_run');
assert.equal(owned.id, marker.run);
{ const storage = regressionStorageClient(); try { await verifyStorageRunMarker(storage, marker); } finally { storage.destroy(); } }
const results = [];
let server = null;
const env = childEnv({ MYSQL_DATABASE: marker.database, WASABI_PREFIX: marker.wasabiPrefix, MFA_ENCRYPTION_KEY: marker.mfaKey, ZHIPU_API_KEY: '', NODE_ENV: 'production' });
async function unused(port) { await new Promise((resolve, reject) => { const probe = net.createServer(); probe.once('error', reject); probe.listen(port, '127.0.0.1', () => probe.close(resolve)); }); }
async function stop() { if (!server)
    return; const child = server; server = null; if (child.exitCode !== null)
    return; const ended = once(child, 'exit'); child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 5000); await ended; clearTimeout(timer); }
async function start(port) {
    await unused(port);
    server = spawn(process.execPath, ['dist-mysql/launcher/server.mjs'], { env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.diagnostics = [];
    for (const stream of [server.stdout, server.stderr]) {
        const forward=storageDiagnosticOutput(line=>console.error(line));
        stream.on('data', chunk => { forward(chunk); for (const code of chunk.toString().matchAll(/category: '(ER_[A-Z_]+|MYSQL_BATCH_BUSY|UNCLASSIFIED)'/g))
            server.diagnostics.push(code[1]); });
    }
    for (let i = 0; i < 100; i++) {
        if (server.exitCode !== null)
            throw Error('Isolated Node runtime exited');
        try {
            const r = await fetch(`http://localhost:${port}/api/session`);
            if (r.status === 401)
                return;
        }
        catch { /* Wait for this child to bind its local port. */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw Error('Isolated Node runtime startup timed out');
}
async function command(args, extra = {}) { const child = spawn(process.execPath, args, { env: { ...env, ...extra }, stdio: 'inherit' }); const timer = setTimeout(() => child.kill('SIGTERM'), 600000); const [code] = await once(child, 'exit'); clearTimeout(timer); if(code === 2){const e=new Error('BLOCKED: '+args.join(' '));e.blocked=true;throw e;}assert.equal(code, 0, args.join(' ')); }
async function scenario(label, fn) { console.log('MYSQL_REGRESSION_START ' + label); try {
    await fn();
    results.push({ label, status: 'PASS' });
    console.log('MYSQL_REGRESSION_PASS ' + label);
}
catch (error) {
    if(error.blocked){results.push({label,status:'BLOCKED',reason:error.message});console.log('MYSQL_REGRESSION_BLOCKED '+label);return;}
    results.push({ label, status: 'FAIL' });
    console.error('MYSQL_REGRESSION_FAIL ' + label, server?.diagnostics);
    console.error(error.message);
    process.exitCode = 1;
} }
async function group(name, port = 3100, extra = {}) { await scenario(`${port === 3101 ? 'release' : 'local'}:${name}${extra.AIGC_CLEANUP_STAGE ? ':' + extra.AIGC_CLEANUP_STAGE : ''}`, () => command(['tests/run-mysql-group.mjs', name], { AIGC_TEST_BASE_URL: `http://localhost:${port}`, ...extra })); }
async function administratorValidation(stage){
 let failure;try{await command(['tests/isolated/admin-validation.mjs',stage]);}catch(error){failure=error;}
 const proof=JSON.parse(await readFile(join(dirname(regressionTarget().marker),'privileged-'+stage+'.json'),'utf8'));
 assert.equal(proof.parent,marker.run);assert.equal(proof.stage,stage);
 if(proof.cleanupError||!proof.cleanup)throw Error('Privileged validation cleanup incomplete');
 return {proof,failure};
}
async function login(email, password) {
    const url = "http://localhost:3101";
    const headers = { origin: url, "content-type": "application/json", "x-lifewood-tab": "a".repeat(64) };
    const prepared = await fetch(url + "/api/session", { method: "PUT", headers });
    if (!prepared.ok)
        return prepared;
    const setCookie = prepared.headers.get("set-cookie");
    const cookie = setCookie?.split(";", 1)[0];
    const response = await fetch(url + "/api/session", { method: "POST", headers: { ...headers, ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ email, password }) });
    if (!response.ok || !setCookie)
        return response;
    // Return the prepared cookie to legacy test callers. The real POST must not
    // set it; raw protocol tests check that invariant without this helper.
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("set-cookie", setCookie);
    return new Response(await response.arrayBuffer(), { status: response.status, headers: responseHeaders });
}
// Retained real-MySQL assertion. Not callable by the DML runner; future admin orchestration must supply park/restore.
export async function blockedColdStart(park, restore) {
 await park();try{await start(3101);assert.equal((await login('admin@lifewood-aigc.demo','lifewood-demo')).status,503);
 const [created]=await c.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('accounts','clients','projects')");
 assert.equal(created.length,0,'Empty runtime must never seed business tables');
 }finally{await stop();await restore();}
}
try {
    await unused(3100);
    await unused(3101);
    await command(['tests/mysql-import-fixture.mjs', '--reset-owned']);
    await start(3100);
    const groups = ['pm-intake-api.test.mjs', 'pm-prototype-api.test.mjs', 'pm-intake-ui.test.mjs', 'local-api.test.mjs', 'share-review-historical-api.test.mjs', 'admin-logs-live-api.test.mjs', 'account-layout.test.mjs', 'admin-online-count.test.mjs', 'draft-navigation.test.mjs', 'security-api.test.mjs', 'backup-api.test.mjs', 'request-analysis-api.test.mjs', 'library-security-api.test.mjs', 'project-operations-api.test.mjs', 'task-files-progress-api.test.mjs', 'production-workspace-api.test.mjs', 'task-file-picker.test.mjs', 'production-workspace-ui.test.mjs', 'production-flow-ui.test.mjs', 'production-materials-api.test.mjs', 'production-flow-api.test.mjs', 'daily-reports-api.test.mjs', 'daily-reports-ui.test.mjs', 'browser-downloads.test.mjs', 'business-file-dialog-ui.test.mjs', 'form-feedback-ui.test.mjs', 'production-permission-races.test.mjs', 'bilingual-role-audit.mjs', 'business-content-api.mjs', 'business-content.test.mjs', 'mfa-attack-api.test.mjs'];
    groups.splice(2,0,'project-date-sync-api.test.mjs');
    groups.splice(3,0,'business-feedback-api.test.mjs');
    for (const name of groups)
        await group(name);
    await stop();
    await scenario('release:empty-schema-startup',async()=>{
        if(!regressionTarget().disposable){const error=Error('BLOCKED: administrator validation requires a disposable parent');error.blocked=true;throw error;}
        const {proof,failure}=await administratorValidation('cold');if(failure)throw failure;assert.equal(proof.cases['release:empty-schema-startup'],'PASS');
    });
    await c.query("UPDATE accounts SET name='Ivan Chandra',initials='IC' WHERE email='admin@lifewood-aigc.demo'");
    const legacy = 'legacy-release-fixture@example.com';
    await c.execute("INSERT INTO accounts(id,email,password_hash,name,initials,access_group,status,must_change_password,created_at) VALUES ('local-legacy-release-fixture',?,?,'Local legacy fixture','LF','quality','active',1,?)", [legacy, createHash('sha256').update('lifewood-demo').digest('hex'), new Date().toISOString()]);
    const [[before]] = await c.query('SELECT COUNT(*) count FROM accounts');
    await start(3101);
    for (const name of ['security-release-audit.mjs', 'mfa-attack-api.test.mjs', 'session-release.test.mjs', 'account-access-api.test.mjs'])
        await group(name, 3101);
    await scenario('release:deployment-smoke', async () => {
        assert.equal((await login(legacy, 'lifewood-demo')).status, 401);
        const managed = await login('admin@lifewood-aigc.demo', 'Local-Fixture-admin-7!');
        assert.equal(managed.status, 200);
        assert.equal((await managed.json()).account.name, '系统管理员');
        const cookie = managed.headers.get('set-cookie').split(';')[0];
        const headers = { cookie, 'x-lifewood-tab': 'a'.repeat(64) };
        const response = await fetch('http://localhost:3101/api/accounts', { headers });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).accounts.find(x => x.email === 'admin@lifewood-aigc.demo').name, '系统管理员');
        const [[after]] = await c.query('SELECT COUNT(*) count FROM accounts');
        assert.equal(after.count, before.count);
        for (const path of ['/admin-recovery', '/api/admin-recovery', '/__maintenance/data-review', '/__maintenance/demo-cleanup'])
            assert.equal((await fetch('http://localhost:3101' + path, { headers })).status, 404, path);
    });
    await stop();
    if(regressionTarget().disposable){
        let audit,error;try{audit=await administratorValidation('maintenance');}catch(e){error=e;}
        for(const stage of ['prepare','verify'])await scenario('release:cleanup-release.test.mjs:'+stage,async()=>{
            if(error)throw error;
            assert.equal(audit.proof.cases['release:cleanup-release.test.mjs:'+stage],'PASS',audit.proof.error||'Maintenance acceptance incomplete');
            if(audit.failure&&stage==='verify')throw audit.failure;
        });
    }else{
        await group('cleanup-release.test.mjs',3101,{AIGC_CLEANUP_STAGE:'prepare'});
        await group('cleanup-release.test.mjs',3101,{AIGC_CLEANUP_STAGE:'verify'});
    }
    for (const flags of [[], ['--business-audit']])
        await scenario('release:login-repair' + (flags.length ? ':business' : ''), () => command(['tests/login-repair-release.mjs', ...flags], { AIGC_TEST_DATABASE: 'mysql', AIGC_TEST_DB: regressionTarget().marker, AIGC_TEST_RUN: marker.run }));
}
finally {
    await stop();
    await c.end();
    console.log('MYSQL_REGRESSION_SUMMARY ' + JSON.stringify(results));
}
