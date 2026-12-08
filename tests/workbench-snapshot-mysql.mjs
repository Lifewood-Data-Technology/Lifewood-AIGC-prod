// Run with node --experimental-transform-types tests/workbench-snapshot-mysql.mjs <owned offline env>.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {MySqlDatabase} from '../db/mysql/driver.ts';
import {mysqlOptions} from '../db/mysql/config.ts';
import {fixtureConnection} from './workbench-perf-seed.mjs';

const file = process.argv[2];
const writer = await fixtureConnection(file);
const db = new MySqlDatabase({...mysqlOptions(parseEnv(readFileSync(file, 'utf8'))), connectionLimit:1});
const key = 'test.workbench-snapshot.' + randomUUID();
const query = 'SELECT value FROM settings WHERE key = ?';
const read = reader => reader.prepare(query).bind(key).first('value');
const expectedFailure = Error('intentional read failure');
try {
  await writer.execute('INSERT INTO settings (`key`,value,updated_at) VALUES (?,?,?)', [key,'before',new Date().toISOString()]);
  let escaped, connectionId;
  await db.readSnapshot(async (reader, native) => {
    [[{id:connectionId}]] = await native.execute('SELECT CONNECTION_ID() AS id');
    // The writer commits between snapshot establishment and its first application read.
    await writer.execute('UPDATE settings SET value=? WHERE `key`=?', ['after',key]);
    assert.equal(await read(reader), 'before');
    assert.equal((await native.execute('SELECT value FROM settings WHERE `key`=?', [key]))[0][0].value, 'before');
    assert.equal((await reader.batch([reader.prepare(query).bind(key)]))[0].results[0].value, 'before');
    escaped = () => read(reader);
    for (const sql of ['UPDATE settings SET value=?', 'SELECT 1 FOR UPDATE', 'SELECT GET_LOCK(?, 1)']) {
      await assert.rejects(reader.prepare(sql).bind('x').all(), /non-locking SELECT/);
      await assert.rejects(async () => native.execute(sql,['x']), /non-locking SELECT/);
    }
    await assert.rejects(reader.batch([db.prepare(query).bind(key)]), /Foreign database statement/);
  });
  await assert.rejects(escaped(), /snapshot is closed/);
  await assert.rejects(db.readSnapshot(async reader => {
    assert.equal(await read(reader), 'after');
    throw expectedFailure;
  }), error => error === expectedFailure);
  await assert.rejects(db.readSnapshot(reader => reader.prepare('SELECT unknown_snapshot_test_column FROM settings').all()), {code:'ER_BAD_FIELD_ERROR'});
  await db.readSnapshot(async (reader, native) => {
    assert.equal((await native.execute('SELECT CONNECTION_ID() AS id'))[0][0].id, connectionId);
    assert.equal(await read(reader), 'after');
  });
  console.log('Passed concurrent writer, native/adapter parity, guard, ownership, lifetime and failure-reuse checks.');
} finally {
  try { await writer.execute('DELETE FROM settings WHERE `key`=?',[key]); }
  finally { await Promise.all([db.close(),writer.end()]); }
}

