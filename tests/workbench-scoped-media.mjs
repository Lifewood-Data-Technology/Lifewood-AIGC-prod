import {createServer} from 'node:https';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {createHash,createHmac} from 'node:crypto';
import {openssl} from './isolated/system.mjs';
import {parseEnv} from 'node:util';
import {OFFLINE_BUCKET,OFFLINE_PLACEHOLDER} from './isolated/manager.mjs';

const host=OFFLINE_BUCKET+'.s3.ap-southeast-1.wasabisys.com';
const hash=value=>createHash('sha256').update(value).digest('hex');
const mac=(key,value)=>createHmac('sha256',key).update(value).digest();
const escape=value=>encodeURIComponent(value).replace(/[!'()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16).toUpperCase());
function validSignature(url) {
  const p=url.searchParams, stamp=p.get('X-Amz-Date')||'', date=stamp.slice(0,8);
  const scope=date+'/ap-southeast-1/s3/aws4_request';
  const timestamp=Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,'$1-$2-$3T$4:$5:$6Z'));
  const age=Date.now()-timestamp;
  if(!(age>=-1000&&age<=60000)||p.get('X-Amz-Expires')!=='60'||p.get('X-Amz-Credential')!==OFFLINE_PLACEHOLDER+'/'+scope||p.get('X-Amz-SignedHeaders')!=='host'||p.get('X-Amz-Algorithm')!=='AWS4-HMAC-SHA256')return false;
  const query=[...p].filter(([k])=>k!=='X-Amz-Signature').map(([k,v])=>escape(k)+'='+escape(v)).sort().join('&');
  const canonical=['GET',url.pathname,query,'host:'+host+'\n','host','UNSIGNED-PAYLOAD'].join('\n');
  const key=[date,'ap-southeast-1','s3','aws4_request'].reduce(mac,'AWS4'+OFFLINE_PLACEHOLDER);
  return mac(key,['AWS4-HMAC-SHA256',stamp,scope,hash(canonical)].join('\n')).toString('hex')===p.get('X-Amz-Signature');
}
export async function localMedia(envFile,db,mp4) {
  const values=parseEnv(readFileSync(envFile,'utf8'));
  if(values.LIFEWOOD_ISOLATED_STORAGE!=='offline'||values.WASABI_BUCKET!==OFFLINE_BUCKET||values.WASABI_SECRET_ACCESS_KEY!==OFFLINE_PLACEHOLDER)throw Error('Offline placeholders required');
  const [items]=await db.query('SELECT v.id,v.file_id,v.original_name,s.object_key FROM aigc_file_versions v JOIN aigc_storage_objects s ON s.id=v.storage_object_id');
  const keys=new Map(items.map(row=>['/'+values.WASABI_PREFIX+row.object_key,row.id]));
  const bytes=readFileSync(mp4),poster=readFileSync(mp4.replace(/\.mp4$/,'.jpg'));
  const [posters]=await db.query('SELECT file_version_id id,object_key FROM aigc_file_previews'); for(const p of posters)keys.set('/'+values.WASABI_PREFIX+p.object_key,p.id);
  const tls=join(dirname(envFile),'media-tls'),events=[]; mkdirSync(tls,{recursive:true});
  if(!existsSync(join(tls,'server.pem'))) await openssl(['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-keyout','server.key','-out','server.pem','-subj','/CN='+host],tls);
  const server=createServer({cert:readFileSync(join(tls,'server.pem')),key:readFileSync(join(tls,'server.key'))},(req,res)=>{
    const url=new URL(req.url,'https://'+host);
    const version=keys.get(decodeURIComponent(url.pathname));
    const isPoster=url.pathname.endsWith('.jpg'),body=isPoster?poster:bytes;
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'Content-Length,Content-Range,Accept-Ranges,ETag','Access-Control-Allow-Headers':'Range','Access-Control-Allow-Methods':'GET,OPTIONS','Timing-Allow-Origin':'*','Cache-Control':'private, no-store'};
    if(req.method==='HEAD'&&req.headers.host===host&&version&&req.headers.authorization?.includes('Credential='+OFFLINE_PLACEHOLDER+'/')){events.push({at:Date.now(),method:'HEAD',version,status:200});res.writeHead(200,{...headers,'Content-Length':body.length,'Content-Type':isPoster?'image/jpeg':'video/mp4'}).end();return;}
    if(req.method==='OPTIONS'){res.writeHead(204,headers).end();return;}
    if(req.method!=='GET'||req.headers.host!==host||!version||!validSignature(url)) {
      events.push({at:Date.now(),version,status:403,knownKey:Boolean(version),host:req.headers.host,signature:validSignature(url)});
      res.writeHead(403,headers).end();return;
    }
    const range=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/),start=range?Number(range[1]):0;
    const end=range&&range[2]?Math.min(body.length-1,Number(range[2])):body.length-1;
    if(start>end){res.writeHead(416,{...headers,'Content-Range':'bytes */'+body.length}).end();return;}
    const status=range?206:200;
    events.push({at:Date.now(),version,status,isPoster,bytes:end-start+1,range:req.headers.range||null});
    res.writeHead(status,{...headers,'Content-Type':isPoster?'image/jpeg':'video/mp4','Content-Length':end-start+1,'Accept-Ranges':'bytes',...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+body.length}:{})}).end(body.subarray(start,end+1));
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  writeFileSync(join(dirname(envFile),'scoped-media-port.txt'),String(server.address().port));
  return {events,host,port:server.address().port,bytes:bytes.length,sha256:hash(bytes),close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}

