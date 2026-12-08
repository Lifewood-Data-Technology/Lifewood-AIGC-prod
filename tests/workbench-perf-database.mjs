// Read-only diagnostic for one verified disposable benchmark. No performance_schema settings change.
import mysql from 'mysql2/promise';
import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseEnv} from 'node:util';
import {mysqlOptions} from '../db/mysql/config.ts';
import {runPaths,readSecrets} from './isolated/manager.mjs';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';
const [environment,checkout,report,baseline]=process.argv.slice(2);
const db=await fixtureConnection(environment);
const values=parseEnv(readFileSync(environment,'utf8'));
const paths=runPaths(dirname(dirname(resolve(environment))),values.LIFEWOOD_AUDIT_RUN);
let observer;
try {
 const root=resolve(checkout),source=readFileSync(resolve(root,'db/backend.ts'),'utf8');
 const directory=source.slice(source.indexOf('export async function getPlatformDirectory('));
 const template=directory.match(/const sql = `(WITH actor AS [\s\S]*?)`;/)?.[1];
 if(!template)throw Error('Unknown directory query');
 const {visibleProjectSql}=await import(pathToFileURL(resolve(root,'db/business-visibility.ts')));
 const query=template.replace('${visibleProjectSql("p")}',visibleProjectSql('p'));
 if(query.includes('${'))throw Error('Unexpanded SQL scope');
 const params=[pmEmail,25,0];
 const [plan]=await db.execute('EXPLAIN ANALYZE '+query,params);
 let baselineProjectFolderPlan=null;
 if(baseline){
  const base=resolve(baseline),raw=readFileSync(resolve(base,'db/backend.ts'),'utf8');
  const legacy=raw.match(/`(SELECT af\.\*, p\.name AS project_name[^\x60]+FROM aigc_folders af JOIN projects p[^\x60]+ORDER BY c\.name, p\.name, af\.depth, af\.sort_order, af\.name)`/)?.[1];
  if(!legacy)throw Error('No matching legacy project-folder statement');
  const {visibleProjectSql:visible}=await import(pathToFileURL(resolve(base,'db/business-visibility.ts')));
  const {render,lex}=await import(pathToFileURL(resolve(base,'db/mysql/sql.ts')));
  const bound=render(lex(legacy.replace('${scope.sql}',visible('p'))));
  await db.query("SET SESSION sql_mode='STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,ANSI_QUOTES,NO_BACKSLASH_ESCAPES,PIPES_AS_CONCAT'");
  const [old]=await db.execute('EXPLAIN ANALYZE '+bound.sql,bound.values);
  baselineProjectFolderPlan=old[0].EXPLAIN;
 }
 observer=await mysql.createConnection({...mysqlOptions(values),user:'root',password:readSecrets(paths).root});
 const [counters]=await observer.execute(
  `SELECT DIGEST, LEFT(DIGEST_TEXT,400) AS statementShape, COUNT_STAR AS samples,
       ROUND(AVG_TIMER_WAIT/1000000000,3) AS meanMs,ROUND(QUANTILE_95/1000000000,3) AS histogramP95Ms,
       ROUND(MAX_TIMER_WAIT/1000000000,3) AS maxMs,SUM_ROWS_EXAMINED AS rowsExamined,SUM_ROWS_SENT AS rowsSent
    FROM performance_schema.events_statements_summary_by_digest
    WHERE SCHEMA_NAME=? AND (
      (DIGEST_TEXT LIKE '%aigc_folders%' AND DIGEST_TEXT LIKE '%roots%' AND DIGEST_TEXT LIKE '%actor%')
       OR (DIGEST_TEXT LIKE '%account_sessions%' AND (DIGEST_TEXT LIKE '%last_seen_at%' OR DIGEST_TEXT LIKE '%expires_at%')))
    ORDER BY COUNT_STAR DESC LIMIT 12`,[values.MYSQL_DATABASE]);
 const [prepared]=await observer.query(
  `SELECT LEFT(SQL_TEXT,420) AS statementShape,SUM(COUNT_EXECUTE) AS samples,
      ROUND(SUM(SUM_TIMER_EXECUTE)/NULLIF(SUM(COUNT_EXECUTE),0)/1000000000,3) AS weightedMeanMs,
      ROUND(MAX(MAX_TIMER_EXECUTE)/1000000000,3) AS maximumMs,
      SUM(SUM_ROWS_EXAMINED) AS rowsExamined,SUM(SUM_ROWS_SENT) AS rowsSent
    FROM performance_schema.prepared_statements_instances
    WHERE COUNT_EXECUTE>0 AND ((SQL_TEXT LIKE '%WITH actor AS%' AND SQL_TEXT LIKE '%aigc_folders%')
       OR (SQL_TEXT LIKE '%account_sessions%' AND (SQL_TEXT LIKE '%last_seen_at%' OR SQL_TEXT LIKE '%expires_at%')))
    GROUP BY SQL_TEXT ORDER BY samples DESC LIMIT 18`);
 const [sizes]=await db.query("SELECT COUNT(*) AS folderRows, SUM(node_type='project') AS projectRoots, SUM(node_type='library_root') AS libraryRoots FROM aigc_folders");
 const [consumers]=await observer.query("SELECT NAME,ENABLED FROM performance_schema.setup_consumers WHERE NAME LIKE 'events_statements%'");
 writeFileSync(report,JSON.stringify({checkedAt:new Date().toISOString(),profile:'calibrated',scope:'Digest histogram covers the whole disposable instance lifetime; it is not a per-request P95.',sizes:sizes[0],bindings:params,explainAnalyze:plan[0].EXPLAIN,baselineProjectFolderPlan,counters,prepared,consumers},null,2)+'\n');
 console.log(sizes[0], plan[0].EXPLAIN?.split('\n')[0]);
 console.log(prepared.map(x=>({shape:x.statementShape.slice(0,38),n:x.samples,mean:x.weightedMeanMs,max:x.maximumMs})));
 console.log(counters.map(x=>({digest:x.DIGEST.slice(0,8),sql:x.statementShape.slice(0,48),samples:x.samples,p95:x.histogramP95Ms,max:x.maxMs})));
}finally{await db.end();await observer?.end();}
