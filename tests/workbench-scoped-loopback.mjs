// With the normal egress guard installed, map only the offline bucket's SDK requests to the local HTTPS fixture.
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {parseEnv} from 'node:util';
const envFile=process.env.LIFEWOOD_ENV_FILE,env=parseEnv(readFileSync(envFile,'utf8'));
const host='lifewood-isolated-offline.s3.ap-southeast-1.wasabisys.com';
if(env.LIFEWOOD_ISOLATED_STORAGE!=='offline'||env.WASABI_BUCKET!=='lifewood-isolated-offline')throw Error('Offline run required');
const request=https.request;
https.request=function(options,...args){
 if((options?.hostname ?? options?.host)!==host)return request.call(this,options,...args);
 const port=Number(readFileSync(join(dirname(envFile),'scoped-media-port.txt'),'utf8'));
 if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid media fixture port');
 return request.call(this,{...options,hostname:'127.0.0.1',port,servername:host,agent:false,ca:readFileSync(join(dirname(envFile),'media-tls','server.pem'))},...args);
};
syncBuiltinESMExports();
