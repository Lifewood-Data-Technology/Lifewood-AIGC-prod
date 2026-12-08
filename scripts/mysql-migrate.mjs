import mysql from 'mysql2/promise';
import {pathToFileURL} from 'node:url';
import {loadEnvironment} from './mysql/environment.mjs';
import {verifySchema} from './mysql/verify-schema.mjs';
import {verifyTriggers} from './mysql/verify-triggers.mjs';
import {mysqlOptions} from '../db/mysql/config.ts';
import {readMigrations} from './mysql/migrations.mjs';
import {backfillDeseretVideoAspects} from './mysql/deseret-video-backfill.mjs';
import {applyExplorerIndexes} from './mysql/explorer-indexes.mjs';

async function applyVideoProvenance(c, migration) {
  const [columns] = await c.query(
    "SELECT COLUMN_NAME,DATA_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='deseret_project_links' AND COLUMN_NAME IN ('imported_video_ids','pending_aspect_video_ids')"
  );
  if (columns.length === 0) {
    await c.query(migration.statements[0]);
  } else if (columns.length !== 2 || columns.some(col => col.DATA_TYPE !== 'longtext' || col.IS_NULLABLE !== 'YES')) {
    throw Error('Invalid 0012 provenance columns: ' + columns.map(col => col.COLUMN_NAME + ' ' + col.DATA_TYPE + ' nullable=' + col.IS_NULLABLE).join(', '));
  }
  await verifySchema(c, '0012');
  await backfillDeseretVideoAspects(c);
  const [[counts]] = await c.query('SELECT COUNT(*) AS remaining FROM deseret_project_links WHERE imported_video_ids IS NULL OR pending_aspect_video_ids IS NULL');
  if (Number(counts.remaining) !== 0) throw Error('Incomplete 0012 provenance rows: ' + counts.remaining);
}

export async function runMigrations(c, verifyComplete = false) {
  const migrations = await readMigrations();
  const [[lock]] = await c.query("SELECT GET_LOCK(CONCAT(DATABASE(), ':schema-migration'),0) AS acquired");
  if (lock.acquired !== 1) throw Error('Another migration is running');
  try {
    const [tables] = await c.query('SHOW TABLES');
    if (tables.length && !tables.some(t => Object.values(t)[0] === '_lifewood_migrations')) throw Error('Unknown nonempty schema; migration stopped without changes');
    if (!tables.length) await c.query('CREATE TABLE _lifewood_migrations (version VARCHAR(40) PRIMARY KEY,sha256 CHAR(64) NOT NULL,completed BOOLEAN NOT NULL DEFAULT FALSE) ENGINE=InnoDB');
    const [history] = await c.query('SELECT * FROM _lifewood_migrations ORDER BY version');
    if (history.some(h => !migrations.some(m => m.version === h.version && m.digest === h.sha256))) throw Error('Unknown migration history; no changes applied');
    if (history.some((h, i) => h.version !== migrations[i]?.version) || history.slice(0, -1).some(h => h.completed !== 1)) throw Error('Non-contiguous migration history; no changes applied');
    const verifyVersionTriggers = version => verifyTriggers(c, migrations.filter(m => m.version <= version).flatMap(m => m.statements));
    const last = history.at(-1);
    if (last?.completed === 1) {
      await verifySchema(c, last.version);
      await verifyVersionTriggers(last.version);
    }
    for (const migration of migrations) {
      const previous = history.find(h => h.version === migration.version);
      if (previous?.completed === 1) continue;
      if (!previous) await c.execute('INSERT INTO _lifewood_migrations(version,sha256) VALUES (?,?)', [migration.version, migration.digest]);
      if (migration.version === '0017') {
        await applyExplorerIndexes(c, migration);
      } else if (migration.version === '0012') {
        await applyVideoProvenance(c, migration);
      } else if (!previous || migration.version === '0011') {
        // 0011 is transactional and idempotent. Schema verification cannot detect a rolled-back repair.
        for (const statement of migration.statements) await c.query(statement);
      } else if (!verifyComplete) {
        throw Error('Incomplete migration ' + migration.version + '; apply its remaining reviewed administrator DDL, then use --verify-complete');
      }
      await verifySchema(c, migration.version);
      await verifyVersionTriggers(migration.version);
      await c.execute('UPDATE _lifewood_migrations SET completed=TRUE WHERE version=? AND sha256=?', [migration.version, migration.digest]);
      console.log('Verified schema migration ' + migration.version);
    }
  } catch (error) {
    if (error.code === 'ER_BINLOG_CREATE_ROUTINE_NEED_SUPER') throw Error('Tables were preserved. MySQL binary logging requires an administrator to install the trigger DDL; application privileges were not expanded.');
    throw error;
  } finally {
    await c.query("SELECT RELEASE_LOCK(CONCAT(DATABASE(), ':schema-migration'))");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnvironment();
  const c = await mysql.createConnection(mysqlOptions());
  try {
    await runMigrations(c, process.argv.includes('--verify-complete'));
  } finally {
    await c.end();
  }
}
