// Read-only query plans and payload sizes for the owned offline navigation fixture.
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync} from "node:fs";
import {gzipSync} from "node:zlib";
import {parseEnv} from "node:util";
import {dirname,resolve} from "node:path";
import mysql from "mysql2/promise";
import {readFileExplorer} from "../db/platform-file-explorer.ts";
import {mysqlOptions} from "../db/mysql/config.ts";
import {fixtureConnection,pmEmail} from "./workbench-perf-seed.mjs";
import {readSecrets,runPaths,verifyRun} from "./isolated/manager.mjs";

const [file,output]=process.argv.slice(2);
const db=await fixtureConnection(file);
const env=parseEnv(readFileSync(file,"utf8"));
const paths=runPaths(dirname(dirname(resolve(file))),env.LIFEWOOD_AUDIT_RUN);
let observer;
try {
  const [[counts]]=await db.query("SELECT (SELECT COUNT(*) FROM projects WHERE id LIKE 'perf-project-%') AS projects, (SELECT COUNT(*) FROM aigc_files) AS files");
  if (counts.projects!==110) throw Error("Calibrated or growth fixture required");
  await db.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin");
  await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  observer=await mysql.createConnection({...mysqlOptions(env),user:"root",password:readSecrets(paths).root});
  const verified=await verifyRun({run:env.LIFEWOOD_AUDIT_RUN,root:dirname(dirname(resolve(file)))});
  const [[thread]]=await db.query("SELECT PS_CURRENT_THREAD_ID() AS id");
  const [[osThread]]=await observer.execute("SELECT THREAD_OS_ID AS tid FROM performance_schema.threads WHERE THREAD_ID=?",[thread.id]);
  if (!Number.isSafeInteger(Number(osThread.tid)) || Number(osThread.tid)<=0) throw Error("Expected a dedicated MySQL connection thread");
  const [consumers]=await observer.query("SELECT NAME,ENABLED FROM performance_schema.setup_consumers WHERE NAME LIKE '%cpu%'");
  // Linux schedstat measures this MySQL connection thread even when the optional
  // statement CPU consumer is disabled. Reading it changes no server settings.
  const cpu=()=>BigInt(execFileSync("docker",["exec",verified.container,"cat","/proc/"+osThread.tid+"/schedstat"],{encoding:"utf8",windowsHide:true}).trim().split(/\s+/)[0]);
  const statements=[];
  const reader={readSnapshot:async work=>work(undefined,{execute:async (sql,args)=>{
    statements.push([sql,args]);
    return db.execute(sql,args);
  }})};
  const samples=[];
  for (const route of ["project=perf-project-4","folder=perf-video-4-0-en-media","folder=perf-video-4-0-en-media&q=mp4"]) {
    statements.length=0;
    const before=cpu();
    const start=performance.now();
    const result=await readFileExplorer(reader,pmEmail,new URLSearchParams("view=children&"+route));
    const elapsedMs=performance.now()-start;
    const cpuChange=cpu()-before;
    const example=[...statements];
    const warmStart=cpu();
    const repeats=3;
    for(let i=0;i<repeats;i++) await readFileExplorer(reader,pmEmail,new URLSearchParams("view=children&"+route));
    const warmCpuMs=Number(cpu()-warmStart)/1e6/repeats;
    const plans=[];
    for (const [sql,args] of example) {
      const [[row]]=await db.execute("EXPLAIN ANALYZE "+sql,args);
      plans.push({fingerprint:createHash("sha256").update(sql).digest("hex").slice(0,16),plan:row.EXPLAIN});
    }
    samples.push({route,elapsedMs,cpuMs:Number(cpuChange)/1e6,warmCpuMs,repeats,folders:result.folders.length,files:result.fileRecords.length,
      prefetched:result.prefetched.length,gzipBytes:gzipSync(JSON.stringify(result)).length,plans});
  }
  writeFileSync(output,JSON.stringify({counts,consumers,cpuSource:"Linux schedstat runtime for the MySQL connection thread",samples},null,2)+"\n");
  console.log(samples.map(({plans,...sample})=>({...sample,serverTimings:plans.map(entry=>entry.plan.split("\n")[0]?.match(/actual time=([^ ]+)/)?.[1])})));
} finally {
  await db.rollback();
  await db.end();
  await observer?.end();
}
