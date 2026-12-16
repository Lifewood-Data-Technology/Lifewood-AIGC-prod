import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {hubspotSql as sql} from '../db/hubspot-sql.ts';
import {MySqlDatabase} from '../db/mysql/driver.ts';

const sha = value => createHash('sha256').update(value).digest('hex');
const stamp = '2026-12-05T00:00:00.000Z';
const sales = 'client@example.test', pm = 'project@example.test';
const digest = Buffer.from(sha('synthetic event'), 'hex');
const discard = Error('revert synthetic iteration');
const placeholder = 'control';

async function exercise(db, c, state) {
  const used = new Set();
  const run = async (id, ...args) => {
    used.add(id);
    const [rows] = await c.execute(sql[id],args);
    return rows;
  };
  // Each iteration rolls back, including its singleton and generated aliases.
  await run('C02','conn','fixture','pipeline','{}');
  assert.equal((await run('C01'))[0].outbound_milestones, 1);
  const now=Number((await run('K01'))[0].now_ms), until=now+60000;
  await run('C03','controlled_bidirectional',1,0,'conn',1);
  await run('C04','worker',until,'conn',now);
  await run('C05',until+1,'conn','worker',now);
  await run('C06','{"after":"next"}','conn','worker',now);
  await run('B02','request','client',sales,'Fixture','测试','Fixture','["en-US"]','[]','','2026-12-06',pm,stamp,stamp);
  await run('B04','rev','request',1,'Fixture','测试','Fixture','["en-US"]','[]','','2026-12-06','intake',stamp);
  assert.equal((await run('B01','request'))[0].revision,1);
  await run('B03','Fixture 2','测试','Fixture 2','["en-US"]','[]','','2026-12-06','{}',0,stamp,'request',1,0,1);
  await c.query('INSERT INTO project_request_documents (id,request_id,request_revision,original_name,mime_type,size_bytes,checksum_sha256,object_key,uploaded_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',['doc','request',1,'fixture','text/plain',2,sha('ok'),'synthetic/doc',sales,stamp]);
  assert.equal((await run('B05','request',1)).length,1);
  assert.equal((await run('B09','copy',2,stamp,'doc','request',1)).affectedRows,1);
  assert.equal((await run('B06','client')).length,1);
  assert.equal((await run('B07','project')).length,1);
  assert.equal((await run('B08','task','project')).length,1);
  assert.equal((await run('B08','task','wrong')).length,0);
  const link=(id,external,project,task,request=null)=>run('L05',id,'conn',external,'client',request,project,task,'manual_bind','synced',null,'{}','[]',digest,now,1,0);
  await link('link','ticket','project','task','request');
  await assert.rejects(link('collision','other','project','task'),{code:'ER_DUP_ENTRY'});
  await assert.rejects(link('collision','other',null,null,'request'),{code:'ER_DUP_ENTRY'});
  await link('unassigned1','free1',null,null);
  await link('unassigned2','free2',null,null);
  // Delivery (sign-off) scope: the project's Sales sees exactly its project link; project-less
  // links never appear, and an account that is not the project's Sales sees nothing.
  assert.deepEqual((await run('L12','conn',sales)).map(row=>row.id),['link']);
  assert.equal((await run('L12','conn',pm)).length,0);
  await run('A01','primary','conn','ticket','link','primary');
  for (let i=0; i<32; i++) await run('A01','m'+i,'conn','m'+i,'link','merged');
  await assert.rejects(run('A01','other-alias','conn','m1','unassigned1','merged'),{code:'ER_DUP_ENTRY'});
  assert.equal((await run('L01','conn','ticket','m1'))[0].link_id,'link');
  await run('A02','merged','primary','link','primary');
  await run('A02','primary','primary','link','merged');
  assert.equal((await run('A03','link')).length,33);
  await run('L02','link'); await run('L03','conn',''); await run('L04','project');
  assert.equal((await run('L09','link',sales,sales)).length,1);
  assert.equal((await run('L09','link','unowned',sales)).length,0);
  assert.equal((await run('L10','link',pm)).length,1);
  assert.equal((await run('L10','link',sales)).length,0);
  await run('L07','client','request','project');
  await run('L06','ticket','[]','client','request','project','task','outbox_pending',null,'{}',null,'[]',digest,null,now,2,0,'link',1);
  const seq=(await run('J01','link','receipt','patch','{}',2,now)).insertId;
  assert.equal((await run('J02','link','receipt'))[0].sequence_no,seq);
  const tail=(await run('J01','link','tail','patch','{}',2,now)).insertId;
  await run('L11',seq,'outbox_pending','link',null);
  assert.equal((await run('J03','conn',now,now))[0].sequence_no,seq);
  await run('J04','lease',until,seq,now,now);
  await run('J08',now,'ticket',seq,'lease',now);
  assert.equal((await run('J13','retry','RATE_LIMITED',now,seq,'stale',now,now)).affectedRows,0);
  assert.equal((await run('J13','retry','RATE_LIMITED',now,seq,'lease',now,now)).affectedRows,1);
  await run('J04','new',until,seq,now,now);
  await run('J08',now+1,'ticket',seq,'new',now);
  await run('J09','link');
  assert.equal((await run('J10','link'))[0].sequence_no,seq);
  assert.equal((await run('J14','link'))[0].sequence_no,seq);
  assert.equal((await run('J03','conn',now,now)).length,0);
  assert.equal((await run('J11','applied','ticket','HISTORY_MATCH',seq,'link',now+1,'RECONCILE_DISPATCH')).affectedRows,1);
  assert.equal((await run('J12','link',seq))[0].sequence_no,tail);
  await run('L11',tail,'pending_review','link',seq);
  assert.equal((await run('J03','conn',now,now)).length,0);
  await run('L11',tail,'outbox_pending','link',tail);
  await run('J04','tail-lease',until,tail,now,now);
  assert.equal((await run('J05','blocked','SCOPE',null,now,tail,'tail-lease',now)).affectedRows,1);
  assert.equal((await run('J03','conn',now,now)).length,0);
  // J15 releases only the exact unsent update. Keep tail as the head until the usual cleanup.
  const unsent=(await run('J01','link','unsent-start','update','{}',2,now)).insertId;
  const sent=(await run('J01','link','sent-start','update','{}',2,now)).insertId;
  assert.equal((await run('J15',unsent,'link')).affectedRows,0); // pending
  // chk_5 forbids a superseded job with a dispatch marker. Use a leased, running write.
  assert.equal((await run('J04','start-lease',until,sent,now,now)).affectedRows,1);
  assert.equal((await run('J08',now,'ticket',sent,'start-lease',now)).affectedRows,1);
  await run('J06','link');
  assert.equal((await run('J02','link','tail'))[0].state,'superseded');
  assert.equal((await run('J02','link','unsent-start'))[0].state,'superseded');
  assert.equal((await run('J15',tail,'link')).affectedRows,0); // patch
  assert.equal((await run('J15',sent,'link')).affectedRows,0);
  assert.equal((await run('J15',unsent,'unassigned1')).affectedRows,0);
  assert.equal((await run('J15',unsent,'link')).affectedRows,1);
  assert.equal((await run('J02','link','unsent-start')).length,0);
  assert.equal((await run('J02','link','tail'))[0].sequence_no,tail);
  assert.equal((await run('L02','link'))[0].head_sequence_no,tail);
  assert.equal((await run('J05','applied','APPLIED_VERIFIED',null,now,sent,'start-lease',now)).affectedRows,1);
  await run('J07','link');
  await run('L11',null,'synced','link',tail);
  await run('E01','event','conn','ticket','key',digest,now,now);
  assert.deepEqual((await run('E02','conn','key'))[0].payload_hash,digest);
  await run('E03','conn',now); await run('E04','applied',now,'event');
  for (const alias of await run('A03','link')) {
    await run('T02',alias.external_object_id,stamp);
    assert.equal((await run('T01',alias.external_object_id))[0].deleted_at,stamp);
    await run('E05','conn',alias.external_object_id);
  }
  assert.equal((await run('T03','ticket','old')).affectedRows,0);
  await run('R01','rcpt-1','hubspot.diff.resolve',pm,'key','{}',stamp);
  assert.deepEqual((await run('R02','hubspot.diff.resolve',pm,'key'))[0].details_json,'{}');
  await run('T03','ticket',stamp);
  await run('A04','link');await run('L08','link',2);
  await run('C07','conn','worker');
  assert.deepEqual([...used].sort(),Object.keys(sql).sort());
  // Exercise real driver lowering (permissions, audit, notification) on the same pool connection.
  const statements = [
    ['SELECT id FROM accounts WHERE email=? AND status=?', [pm,'active']],
    ['SELECT permission_key FROM account_permissions WHERE account_email=?',[pm]],
    ['SELECT id FROM projects WHERE id IN (SELECT value FROM json_each(?))',['["project"]']],
    ['INSERT INTO audit_logs(action,actor_email,subject,details,created_at) VALUES(?,?,?,?,?)',['hubspot.test',pm,placeholder,'{}',stamp]],
    ['INSERT INTO notifications(id,recipient_email,type,title_zh,title_en,body_zh,body_en,created_at) VALUES(?,?,?,?,?,?,?,?)',['notice',pm,'hubspot',placeholder,placeholder,placeholder,placeholder,stamp]],
  ];
  for (const [text,values] of statements) await db.execute(c,db.prepare(text).bind(...values),state);
}

export async function measurePressure(monitor, options) {
  const instances=2,pool=2, ceiling=instances*pool*128;
  const databases=Array.from({length:instances},()=>new MySqlDatabase({...options,connectionLimit:pool,maxPreparedStatements:128}));
  const metrics=new Map();
  for (const db of databases) db.pool.pool.on('connection', raw=>{
    const sqlTexts=new Set();
    metrics.set(raw.threadId,sqlTexts);
    const execute=raw.execute;
    raw.execute=function(text,...args) {
      sqlTexts.add(typeof text==='string'?text:text.sql);
      return execute.call(this,text,...args);
    };
  });
  const prepared = async()=>Number((await monitor.query("SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count'"))[0][0].Value);
  const baseline=await prepared(); let peak=baseline,errors1461=0;
  const rounds=[];
  try {
    for (const phase of ['cold','hot']) {
      const measurements=await Promise.allSettled(databases.flatMap(db=>Array.from({length:pool},async()=>{
        const start=performance.now();
        const timing={};
        try {
          await db.transaction(async(c,state)=>{
            const acquired=performance.now();
            timing.connection=c.threadId;timing.waitMs=Math.round(acquired-start);
            await exercise(db,c,state);
            peak=Math.max(peak,await prepared());
            timing.heldMs=Math.round(performance.now()-acquired);
            throw discard;
          });
        } catch (err) { if(err!==discard) throw err; }
        return timing;
      })));
      for (const result of measurements) if(result.status==='rejected') {
        if(result.reason.errno===1461) errors1461++;
        throw result.reason;
      }
      rounds.push({phase,timings:measurements.map(r=>r.value)});
    }
    assert.equal(metrics.size,instances*pool);
    const connections=Array.from(metrics,([id,texts])=>({id,templates:texts.size,fingerprints:[...texts].map(sha).sort()}));
    assert.ok(connections.every(row=>row.templates>=55&&row.templates<=112));
    assert.ok(peak<=ceiling);assert.equal(errors1461,0);
    return {instances,pool,baseline,peak,ceiling,errors1461,connections,rounds};
  } finally {await Promise.all(databases.map(db=>db.close()));}
}
