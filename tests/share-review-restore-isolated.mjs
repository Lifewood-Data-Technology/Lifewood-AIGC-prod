// Run from the task repo with Node 24. The standalone runner accepts no connection settings.
// The exported function can also be called by an already ownership-verified temporary-server harness.
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const repo=process.cwd();
const moduleAt=p=>import(pathToFileURL(resolve(repo,p)).href);
const require=createRequire(resolve(repo,'package.json'));
const mysql=require('mysql2/promise');
const sha=b=>createHash('sha256').update(b).digest('hex');
const image='container-registry.oracle.com/mysql/community-server:8.4.13';
const identifier=value=>{assert.match(value,/^[a-z0-9_]+$/);return '`'+value+'`';};
const iso='2026-12-04T00:00:00.000Z';
const expires='2099-01-01T00:00:00.000Z';
const failCode=code=>error=>error?.code===code;

function command(binary,args,input,env) {
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
    const out=[],err=[];let bytes=0;
    child.stdout.on('data',data=>{bytes+=data.length;if(bytes>48*1024*1024)child.kill();else out.push(data);});
    child.stderr.on('data',data=>{if(err.length<16)err.push(data);});
    child.on('error',reject);
    child.stdin.on('error',()=>{});
    child.on('close',code=>{
      if(code===0&&bytes<=48*1024*1024)resolve(Buffer.concat(out));else {
        const detail=Buffer.concat(err).toString().match(/\b(?:ERROR \d+|ER_[A-Z_]+)\b/i)?.[0]??'see local tool status';
        reject(Error(binary+' failed ('+code+'): '+detail));
      }
    });
    child.stdin.end(input);
  });
}
async function tableSnapshot(c) {
  const [list]=await c.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME");
  const result={};
  for(const {name} of list){
    const [checks]=await c.query('CHECKSUM TABLE '+identifier(name)+' EXTENDED');
    const [[count]]=await c.query('SELECT COUNT(*) AS n FROM '+identifier(name));
    assert.notEqual(checks[0].Checksum,null,name);
    assert.equal(count.n>=0,true);
    result[name]=[Number(count.n),String(checks[0].Checksum)];
  }
  return result;
}
async function triggers(c){
  const [rows]=await c.query(`SELECT TRIGGER_NAME AS name,DEFINER AS definer,EVENT_MANIPULATION AS eventName,
      EVENT_OBJECT_TABLE AS targetTable,ACTION_TIMING AS timing,ACTION_ORDER AS ordinal,SQL_MODE AS mode,
      CHARACTER_SET_CLIENT AS cs,COLLATION_CONNECTION AS collationName,DATABASE_COLLATION AS dbCollation,
      ACTION_STATEMENT AS definition
    FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME`);
  return rows.map(row=>({...row,definition:sha(row.definition)}));
}
async function insert(c,schema,name,values) {
  const row={...values};
  for(const field of Object.values(schema.tables[name].columns)){
    if(!(field.name in row)&&field.notNull&&!('default' in field)&&!field.autoincrement)
      row[field.name]=field.type==='integer'?1:field.name.endsWith('_at')?iso:'fixture';
  }
  const columns=Object.keys(row);
  await c.execute('INSERT INTO '+identifier(name)+' ('+columns.map(identifier).join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')',columns.map(k=>row[k]));
}
async function seed(c,schema){
  const put=(n,x)=>insert(c,schema,n,x);
  for(const group of ['system','project','client','production','quality'])await put('accounts',{id:'role-'+group,email:group+'@example.test',name:group,status:'active',access_group:group,must_change_password:0,management_revision:1});
  await put('clients',{id:'client',name:'Restore fixture',owner_email:'client@example.test',status:'Active'});
  await put('projects',{id:'project',client_id:'client',name:'Restore',sales_email:'client@example.test',project_owner_email:'project@example.test',status:'待客户预览'});
  await put('project_videos',{id:'video',project_id:'project',video_code:'v1'});
  await put('language_projects',{id:'task',project_id:'project',video_id:'video',language:'English',language_code:'en',status:'待客户预览',editor_email:'production@example.test',reviewer_email:'quality@example.test'});
  await put('aigc_folders',{id:'folder',client_id:'client',project_id:'project',language_project_id:'task',node_type:'directory',folder_code:'03.render.video',name:'Render'});
  await put('aigc_files',{id:'logical',language_project_id:'task',folder_id:'folder',display_name:'fixture.mp4',current_version_id:'version',file_kind:'video',source:'project',status:'available'});
  await put('aigc_storage_objects',{id:'object',bucket_name:'restore-fixture',provider:'synthetic',object_key:'fixture/review.mp4'});
  await put('aigc_file_versions',{id:'version',file_id:'logical',storage_object_id:'object',version_number:1,mime_type:'video/mp4',checksum_sha256:sha('restore fixture payload'),original_name:'fixture.mp4'});
  await put('project_files',{id:'version',project_id:'project',language_project_id:'task',object_key:'fixture/review.mp4',mime_type:'video/mp4',status:'qc_approved'});
  await put('production_final_submissions',{id:'submission',language_project_id:'task',final_version_id:'version',submitted_by:'production@example.test'});
  await put('share_links',{id:'legacy-link',project_id:'project',file_id:'version',kind:'preview',token:'legacy-only',expires_at:expires,enabled:1});
  }
  async function seedReview(c,schema){
  const put=(n,x)=>insert(c,schema,n,x);
  await put('share_links',{id:'task-link',project_id:'project',scope_type:'language_task',language_project_id:'task',file_id:'version',kind:'preview',token:'task-only',expires_at:expires,enabled:1});
  const scope={project_id:'project',language_project_id:'task',file_version_id:'version'};
  await put('share_review_releases',{...scope,client_release_notes:'发布说明 / restored',revision:2,updated_by:'project@example.test'});
  await put('share_review_comments',{...scope,id:'parent',author_type:'customer',author_display_name:'客户',share_link_id:'task-link',body:'Public'});
  await put('share_review_comments',{...scope,id:'reply',author_type:'pm',author_account_email:'project@example.test',parent_comment_id:'parent',body:'Public reply'});
  await put('share_review_comments',{...scope,id:'internal',author_type:'sales',author_account_email:'client@example.test',visibility:'internal',body:'Internal'});
  await put('share_review_receipts',{...scope,id:'00000000-0000-4000-a000-000000000001',actor_hash:sha('actor'),request_hash:sha('request'),share_link_id:'task-link',action:'comment.create',result_id:'parent'});
}

// All resources have fresh unpredictable names. This function creates two new schemas only after
// assertOwned validates that c is the caller's own temporary MySQL process. It never drops a schema.
// The harness owns removing the entire temporary server in finally (also after any failure).
export async function rehearse({c,assertOwned,nativeDump,nativeImport}) {
  const {readMigrations}=await moduleAt('scripts/mysql/migrations.mjs');
  const {verifySchema,schemaForVersion}=await moduleAt('scripts/mysql/verify-schema.mjs');
  const {verifyTriggers}=await moduleAt('scripts/mysql/verify-triggers.mjs');
  const schema=JSON.parse(await readFile(resolve(repo,'db/mysql/schema-contract.json'),'utf8'));
  const run=randomBytes(8).toString('hex'),source='lw_src_'+run,target='lw_dst_'+run,guard='lw_guard_'+run;
  const [src,dst]=[source,target].map(identifier);
  await assertOwned(c);
  const [[version]]=await c.query('SELECT VERSION() AS version,@@innodb_page_size AS pageBytes');
  assert.match(version.version,/^8\./);assert.equal(Number(version.pageBytes),16384);
  const migrations=(await readMigrations()).filter(m=>m.version<='0013'),statements=migrations.flatMap(m=>m.statements);
  assert.equal(migrations.at(-1).version,'0013');
  await c.query('CREATE DATABASE '+src+' CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
  await c.query('CREATE DATABASE '+dst+' CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
  await c.query("CREATE USER '"+guard+"'@'localhost' ACCOUNT LOCK");
  for(const db of [src,dst]) await c.query("GRANT SELECT, UPDATE, TRIGGER ON "+db+".* TO '"+guard+"'@'localhost'");
  await c.query('USE '+src);
  await c.query('CREATE TABLE _lifewood_migrations(version VARCHAR(40) PRIMARY KEY,sha256 CHAR(64) NOT NULL,completed BOOLEAN NOT NULL DEFAULT FALSE) ENGINE=InnoDB');
  await c.query('CREATE TABLE _lifewood_bootstrap(version VARCHAR(40) PRIMARY KEY,created_at VARCHAR(40) NOT NULL) ENGINE=InnoDB');
  await c.execute("INSERT INTO _lifewood_bootstrap VALUES('0001',?)",[iso]);
  for(const m of migrations){
    if(m.version==='0013'){await verifySchema(c,'0012');await seed(c,schemaForVersion('0012'));}
    await c.execute('INSERT INTO _lifewood_migrations(version,sha256) VALUES(?,?)',[m.version,m.digest]);
    for(const statement of m.statements){
      // Administrator installs reviewed code with a locked, schema-scoped definer in this drill.
      const scoped=statement.replace(/\bCREATE TRIGGER\s/i,"CREATE DEFINER='"+guard+"'@'localhost' TRIGGER ");
      await c.query(scoped);
    }
    await c.execute('UPDATE _lifewood_migrations SET completed=1 WHERE version=?',[m.version]);
  }
  await seedReview(c,schema);
  await verifySchema(c,'0013');await verifyTriggers(c,statements);
  const sourceTables=await tableSnapshot(c),sourceTriggers=await triggers(c);
  assert.ok(sourceTriggers.length>8&&sourceTriggers.every(t=>t.definer===guard+'@localhost'));
  const expectedHistory=migrations.map(m=>[m.version,m.digest,1]);
  async function history(){
    return (await c.query('SELECT version,sha256,completed FROM _lifewood_migrations ORDER BY version'))[0].map(row=>[row.version,row.sha256,Number(row.completed)]);
  }
  assert.deepEqual(await history(),expectedHistory);
  await assertOwned(c);
  const dump=await nativeDump(source);
  assert.ok(Buffer.isBuffer(dump)&&dump.length>1024);
  const sql=dump.toString('utf8');
  assert.ok(sql.includes(guard)&&sql.includes('trg_share_review_comments_review_insert'));
  assert.doesNotMatch(sql,/^\s*(?:USE\s|CREATE DATABASE\s|DROP DATABASE\s)/im);
  await c.query('USE '+dst);
  assert.deepEqual(Object.keys(await tableSnapshot(c)),[]);
  await nativeImport(target,dump);
  await verifySchema(c,'0013');await verifyTriggers(c,statements);
  assert.deepEqual(await tableSnapshot(c),sourceTables);
  assert.deepEqual(await triggers(c),sourceTriggers);
  assert.deepEqual(await history(),expectedHistory);
  const [roles]=await c.query("SELECT access_group AS role FROM accounts WHERE status='active' ORDER BY role");
  assert.deepEqual(roles.map(x=>x.role),['client','production','project','quality','system']);
  const [[obj]]=await c.query("SELECT ov.checksum_sha256 AS sha,so.object_key AS objectKey FROM aigc_file_versions ov JOIN aigc_storage_objects so ON so.id=ov.storage_object_id JOIN project_files pf ON pf.id=ov.id AND pf.object_key=so.object_key WHERE ov.id='version'");
  assert.deepEqual({...obj},{sha:sha('restore fixture payload'),objectKey:'fixture/review.mp4'});
  const [[thread]]=await c.query("SELECT child.id AS child,parent.id AS parent FROM share_review_comments child JOIN share_review_comments parent ON parent.id=child.parent_comment_id AND parent.file_version_id=child.file_version_id WHERE child.id='reply'");
  assert.deepEqual({...thread},{child:'reply',parent:'parent'});
  await c.beginTransaction();
  try {
    const fresh={id:'restored-guard',project_id:'project',language_project_id:'task',file_version_id:'version',author_type:'pm',author_account_email:'project@example.test',body:'positive control'};
    await insert(c,schema,'share_review_comments',fresh);
    await assert.rejects(insert(c,schema,'share_review_comments',{...fresh,id:'bad',project_id:'absent'}),failCode('ER_SIGNAL_EXCEPTION'));
    await assert.rejects(insert(c,schema,'share_review_comments',{...fresh,id:'nested',parent_comment_id:'reply'}),failCode('ER_SIGNAL_EXCEPTION'));
    await insert(c,schema,'business_deletion_locks',{scope_id:'project:project',job_id:'owned-job',created_at:iso});
    await assert.rejects(insert(c,schema,'share_review_comments',{...fresh,id:'late'}),failCode('ER_SIGNAL_EXCEPTION'));
  } finally {await c.rollback();}
  assert.deepEqual(await tableSnapshot(c),sourceTables);
  await c.query('USE '+src);
  assert.deepEqual(await tableSnapshot(c),sourceTables);
  const grants=(await c.query("SHOW GRANTS FOR '"+guard+"'@'localhost'"))[0].map(Object.values).flat();
  assert.equal(grants.length,3);
  assert.ok(grants.filter(s=>s.includes(' ON *.* ')).every(s=>s.startsWith('GRANT USAGE ON *.* ')));
  return {mysql:version.version,pageBytes:Number(version.pageBytes),migration:migrations.at(-1).version,
    migrationDigest:migrations.at(-1).digest,tables:Object.keys(sourceTables).length,triggers:sourceTriggers.length,
    dumpBytes:dump.length,dumpSha256:sha(dump),sourceTargetTableDigest:sha(JSON.stringify(sourceTables)),
    triggerDefinitionsAndDefinersMatched:true,definerSchemaScopes:2,fiveRoleFixtureGroups:roles.length,
    objectReferencesChecked:true,postRestoreGuardCases:3,sourceUnchanged:true};
}


const dumpOptions=['--single-transaction','--quick','--hex-blob','--no-tablespaces','--set-gtid-purged=OFF','--triggers','--routines','--events','--default-character-set=utf8mb4','--skip-add-drop-table','--skip-add-locks','--skip-lock-tables'];
export {dumpOptions, tableSnapshot, triggers, seed, seedReview, insert};

// Docker wrapper uses an already-installed exact-version image and the same loopback/tmpfs
// pattern as the repository's mysql-project-deletion-rule-isolated suite. Native dump/import
// use only the container's local socket. No operational env or external object store is loaded.
export async function withOwnedMysql(drill = rehearse){
  assert.deepEqual(process.argv.slice(2),['--owned-docker']);
  const owner=randomUUID(),name='lw-review-restore-'+owner,secret=randomBytes(30).toString('hex');
  const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|USERPROFILE|HOME|SystemRoot|WINDIR|TEMP|TMP|LANG|LOCALAPPDATA|APPDATA|PROGRAMDATA)$/i.test(k)));
  const docker=(args,input,extra={})=>command('docker',args,input,{...cleanEnv,...extra});
  await docker(['image','inspect',image]);
  let id,c;
  function inspect(){
    return docker(['inspect',id]).then(v=>JSON.parse(v.toString())[0]);
  }
  function match(info){
    assert.equal(info.Id,id);assert.equal(info.Name,'/'+name);
    assert.equal(info.Config.Labels['lifewood.restore-owner'],owner);
    assert.equal(info.Config.Image,image);
    assert.deepEqual(Object.keys(info.HostConfig.Tmpfs), ['/var/lib/mysql']);
    assert.ok(info.Mounts.every(m => m.Type === 'tmpfs' && m.Destination === '/var/lib/mysql'));
    assert.deepEqual(Object.keys(info.NetworkSettings.Ports).filter(k=>info.NetworkSettings.Ports[k]!==null),['3306/tcp']);
    const bindings=info.NetworkSettings.Ports['3306/tcp'];
    assert.equal(bindings.length,1);assert.equal(bindings[0].HostIp,'127.0.0.1');
    return Number(bindings[0].HostPort);
  }
  try {
    id=(await docker(['run','--pull=never','--detach','--rm','--name',name,'--hostname','lw-'+owner,'--label','lifewood.restore-owner='+owner,
      '--publish','127.0.0.1::3306','--tmpfs','/var/lib/mysql:rw','--env','MYSQL_ROOT_PASSWORD','--env','MYSQL_ROOT_HOST=%',
      image,'--skip-log-bin','--mysqlx=OFF','--performance-schema=OFF','--innodb-buffer-pool-size=67108864'],undefined,{MYSQL_ROOT_PASSWORD:secret})).toString().trim();
    assert.match(id,/^[a-f0-9]{64}$/);
    let port;
    for(let i=0;i<150;i++){
      port=match(await inspect());
      try{c=await mysql.createConnection({host:'127.0.0.1',port,user:'root',password:secret,charset:'utf8mb4_bin',connectTimeout:1500});
        break;}catch(error){if(!['ECONNREFUSED','ECONNRESET','PROTOCOL_CONNECTION_LOST','ETIMEDOUT'].includes(error.code))throw error;await delay(1000);}
    }
    assert.ok(c,'disposable MySQL failed to start');
    const assertOwned=async db=>{
      assert.equal(port,match(await inspect()));
      const [[s]]=await db.query('SELECT @@hostname AS hostname,@@datadir AS datadir,VERSION() AS version');
      assert.equal(s.hostname,'lw-'+owner);assert.equal(s.datadir,'/var/lib/mysql/');assert.equal(s.version,'8.4.13');
    };
    const native=(bin,args,input)=>docker(['exec','-i','--env','MYSQL_PWD',id,bin,'--no-defaults','--protocol=SOCKET','--user=root',...args],input,{MYSQL_PWD:secret});
    const result=await drill({c,assertOwned, loopback:{host:'127.0.0.1',port,charset:'utf8mb4_bin'},
      nativeDump:db=>native('mysqldump',[...dumpOptions,db]),
      nativeImport:(db,bytes)=>native('mysql',['--binary-mode=1','--batch','--local-infile=0','--default-character-set=utf8mb4',db],bytes)});
    return result;
  } finally {
    await c?.end();
    if(id){match(await inspect());await docker(['stop','--time','20',id]);}
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{console.log(JSON.stringify(await withOwnedMysql()));}
  catch(e){console.error('Restore rehearsal failed:',e.code||e.name,String(e.message||'').slice(0,350));process.exitCode=1;}
}
