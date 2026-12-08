// Start a production build with timing probes against one verified disposable offline database.
import {spawn} from 'node:child_process';
import {resolve,dirname} from 'node:path';
import {readFileSync,existsSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {readSecrets,runPaths,verifyRun} from './isolated/manager.mjs';
import {childEnv} from './isolated/child-env.mjs';
import {assertPortFree} from './isolated/system.mjs';
const [checkout,envFile,portText]=process.argv.slice(2),port=Number(portText);
if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Choose an unused high port');
const values=parseEnv(readFileSync(envFile,'utf8')),root=dirname(dirname(resolve(envFile))),run=values.LIFEWOOD_AUDIT_RUN;
const paths=runPaths(root,run);
if(values.LIFEWOOD_ISOLATED_STORAGE!=='offline'||paths.env!==resolve(envFile))throw Error('Verified offline run required');
await verifyRun({root,run});
await assertPortFree(port);
const entry=resolve(checkout,'dist-mysql','launcher','server.mjs');
if(!existsSync(entry))throw Error('Build the check-out first');
const guard=new URL('./isolated/egress-guard.mjs',import.meta.url);
const timing=new URL('./workbench-perf-timing.mjs',import.meta.url);
const env=childEnv({LIFEWOOD_ENV_FILE:paths.env,LIFEWOOD_EXPECT_ENV:'audit',NODE_ENV:'production',PORT:port,
 MFA_ENCRYPTION_KEY:readSecrets(paths).mfa,LIFEWOOD_ISOLATED_EGRESS_LOG:paths.egress,ZHIPU_API_KEY:'',HUBSPOT_ENABLED:'0',
 LIFEWOOD_PERMANENT_DELETE_ENABLED:'true',LIFEWOOD_PERMANENT_DELETE_RESOURCE:values.LIFEWOOD_AUDIT_RESOURCE},process.env,{test:false});
const child=spawn(process.execPath,['--import',guard.href,'--import',timing.href,...(process.argv[5]==='--scoped-loopback'?['--import',new URL('./workbench-scoped-loopback.mjs',import.meta.url).href]:[]),entry],{cwd:resolve(checkout),env,windowsHide:true,stdio:'inherit'});
for(const event of ['SIGINT','SIGTERM'])process.on(event,()=>child.kill());
child.on('exit',code=>{process.exitCode=code??1;});
