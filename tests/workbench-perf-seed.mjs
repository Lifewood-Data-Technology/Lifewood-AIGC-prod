// Run against an owned offline environment created by tests/isolated/manager.mjs.
import mysql from 'mysql2/promise';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {dirname,resolve} from 'node:path';
import {verifyRun,runPaths} from './isolated/manager.mjs';
import {mysqlOptions} from '../db/mysql/config.ts';
import {seedFixtureCredentials} from './mysql-fixture-credentials.mjs';

export const pmEmail = 'casey@lifewood-aigc.demo';
const sales = 'sam@lifewood-aigc.demo';
const editor = 'eva@lifewood-aigc.demo';
const qc = 'quin@lifewood-aigc.demo';
const date = '2026-12-01T10:00:00.000Z';
const due = '2027-03-01';
const seed = 'workbench-shape-20261208';
const digest = key => createHash('sha256').update(seed + '/' + key).digest('hex');
const token = key => digest(key).slice(0,12);
const words = ['harbour','forest','ridge','atlas','coast','morning','spring','wide','close','scene','cut','station','terrace','landscape','island','summer'];
function label(key) {
  const hash = digest(key);
  return [0,2,4,6].map(i=>words[parseInt(hash.slice(i,i+2),16)%words.length]).join('-');
}
export async function fixtureConnection(envFile) {
  const env = parseEnv(readFileSync(envFile,'utf8'));
  const root = dirname(dirname(resolve(envFile)));
  const run = env.LIFEWOOD_AUDIT_RUN;
  if(env.LIFEWOOD_ISOLATED_STORAGE !== 'offline' || runPaths(root,run).env !== resolve(envFile)) throw Error('Owned offline run required');
  await verifyRun({run,root});
  return mysql.createConnection(mysqlOptions(env));
}
async function insert(connection, table, columns, rows) {
  const keys = columns.split(' ').map(key=>'\x60'+key+'\x60').join(',');
  for (let i=0;i<rows.length;i+=160) {
    await connection.query('INSERT INTO '+table+' ('+keys+') VALUES ?', [rows.slice(i,i+160)]);
  }
}
export async function seedFixture(db, profile, fileCount, projectCount) {
  if (!['small','calibrated','growth'].includes(profile)) throw Error('Unknown size');
  const count = fileCount ?? (profile==='small'?18:2000);
  const projects = projectCount ?? (profile==='small'?8:110);
  if(!Number.isSafeInteger(count)||count<1||!Number.isSafeInteger(projects)||projects<4)throw Error('Use a positive integral file count and at least four projects');
  const scale = profile==='growth'?3:1;
  const clients=[], projectRows=[], videos=[], tasks=[], folders=[], records=[], versions=[], storage=[], legacy=[];
  const owners = [[pmEmail,'project'],[sales,'client'],[editor,'production'],[qc,'quality'],['other@lifewood-aigc.demo','client']];
  const actors=owners.map(([email,role])=>[role+email,email,'fixture',email.split('@')[0],role[0].toUpperCase(),role,date]);
  const addFolder=(id,task,client,project,video,node,parent,name,path,depth)=>folders.push([id,task,client,project,video,node,parent,name,path,depth,pmEmail,date,date]);
  const clientCount = Math.min(14,projects);
  for(let i=0;i<clientCount;i++){
    clients.push(['client-'+i,'C'+i,'Atelier '+label('client'+i),i%2?sales:owners[4][0],'active',date,'client-root-'+i]);
    addFolder('client-root-'+i,'','client-'+i,null,null,'client',null,clients[i][2],'/'+clients[i][2],0);
  }
  const taskRefs=[];
  for(let i=0;i<projects;i++){
    const p='perf-project-'+i, c=i%clientCount, client=clients[c], title=(i<2?'美国 ':'Pacific ')+label(p)+' '+i+' · Regional documentary series';
    const updated = new Date(Date.parse(date)-i*60000).toISOString();
    const info='Shoot '+label('brief'+i)+'. Deliver a captioned widescreen master with regional graphics, dialogue edit and cleared soundtrack.';
    projectRows.push([p,'W'+i,client[0],'project-root-'+i,title,title,title,client[3],pmEmail,'待分配',info,due,updated,i===projects-1?date:null]);
    addFolder('project-root-'+i,'',client[0],p,null,'project',client[6],title,'/'+title,1);
    if(i===1 || i%11===10) continue;
    for(let j=0;j<2;j++) {
      const v='perf-video-'+i+'-'+j, vname='Film '+label(v)+' · Editorial assembly and localisation';
      videos.push([v,p,'V'+j,v+'-root',vname,vname,vname,info,due,date]);
      addFolder(v+'-root','',client[0],p,v,'video','project-root-'+i,vname,'/'+title+'/'+vname,2);
      for(const lang of ['en','zh']) {
        const task=v+'-'+lang, dir='02_Production materials', path='/Customers/'+client[2]+'/Productions/'+title+'/'+vname+'/Language versions/'+lang+'/'+dir;
        tasks.push([task,p,v,'type-'+lang,lang,lang,i%3?editor:null,i%4?qc:null,'待分配',info,due,date]);
        addFolder(task+'-root',task,client[0],p,v,'language',v+'-root',lang,path.slice(0,-dir.length-1),3);
        addFolder(task+'-media',task,client[0],p,v,'category',task+'-root',dir,path,4);
        if(i!==projects-1) taskRefs.push({task,p,path,dir});
      }
    }
  }
  for(let i=0;i<count*scale;i++){
    const n=i%count;
    const ref=taskRefs[n%5<2? n%4 : n%taskRefs.length];
    const id='media-'+token('file'+i), revisions=i%4===0?3:1, name=label(id)+'-'+token('name'+i)+'.mp4';
    const versionId=r=>id+'-v'+r;
    records.push([id,ref.task,ref.task+'-media',name,'video',versionId(revisions),'draft','project',editor,date,date]);
    for(let r=1;r<=revisions;r++){
      const v=versionId(r), checksum=digest('bytes'+id+(r===3?'2':r)), stored='LW-'+ref.task+'-R'+r+'-'+name;
      const key='workbench/productions'+ref.path+'/'+id+'/'+r+'/'+stored;
      const size=parseInt(checksum.slice(0,8),16);
      versions.push([v,id,r,name,stored,'store-'+v,'video/mp4',size,checksum,editor,date]);
      storage.push(['store-'+v,'s3','lifewood-isolated-offline','ap-southeast-1',key,checksum.slice(0,32),date]);
      // Include a representative legacy production subset used for progress and QC.
      if(n%6===0 && i<count) legacy.push([v,ref.p,ref.task,ref.dir,name,stored,key,'video/mp4',size,r,editor,'draft',date]);
    }
  }
  await db.beginTransaction();
  try{
    const [existing]=await db.query('SELECT email FROM accounts');
    const [foreignProjects]=await db.query("SELECT id FROM projects WHERE id NOT LIKE 'perf-project-%' LIMIT 1");
    if(foreignProjects.length||existing.some(row=>!owners.some(([email])=>email===row.email)))throw Error('Run contains another fixture; create a fresh disposable environment');
    for(const table of ['project_files','aigc_file_versions','aigc_storage_objects','aigc_files','aigc_folders','language_projects','project_videos','projects','clients','account_credentials','accounts']) await db.query('DELETE FROM '+table);
    await insert(db,'accounts','id email password_hash name initials access_group created_at',actors);
    await seedFixtureCredentials(db,[{email:pmEmail}]);
    await insert(db,'clients','id client_code name owner_email status updated_at root_folder_id',clients);
    await insert(db,'projects','id project_code client_id root_folder_id name name_zh name_en sales_email project_owner_email status specification due_date updated_at deleted_at',projectRows);
    await insert(db,'project_videos','id project_id video_code root_folder_id name name_zh name_en brief due_date updated_at',videos);
    await insert(db,'language_projects','id project_id video_id project_type_id language language_code editor_email reviewer_email status requirements due_date updated_at',tasks);
    await insert(db,'aigc_folders','id language_project_id client_id project_id video_id node_type parent_folder_id name path_cache depth created_by created_at updated_at',folders);
    await insert(db,'aigc_files','id language_project_id folder_id display_name file_kind current_version_id status source created_by created_at updated_at',records);
    await insert(db,'aigc_storage_objects','id provider bucket_name region_name object_key etag created_at',storage);
    await insert(db,'aigc_file_versions','id file_id version_number original_name db_file_name storage_object_id mime_type size_bytes checksum_sha256 created_by created_at',versions);
    await insert(db,'project_files','id project_id language_project_id directory original_name storage_name object_key mime_type size_bytes version uploader_email status created_at',legacy);
    await db.commit();
  } catch(e){await db.rollback();throw e;}
  return {seed,profile,projects,customers:clients.length,tasks:tasks.length,folders:folders.length,fileRecords:records.length,fileVersions:versions.length,legacyFiles:legacy.length};
}
if(process.argv[1]?.endsWith('workbench-perf-seed.mjs')){
  const [file,profile,count,projects]=process.argv.slice(2);
  const db=await fixtureConnection(file);
  try{console.log(await seedFixture(db,profile,count?Number(count):undefined,projects?Number(projects):undefined));}finally{await db.end();}
}
