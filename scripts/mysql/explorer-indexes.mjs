import schema from "../../db/mysql/schema-contract.json" with {type:"json"};

export const explorerIndexes = [
  ["aigc_folders", "idx_explorer_folder_parent"],
  ["aigc_files", "idx_explorer_file_folder"],
  ["aigc_file_versions", "idx_explorer_version_file"],
];

async function present(connection, table, name) {
  const [actual] = await connection.execute(`SELECT COLUMN_NAME, NON_UNIQUE, SUB_PART, COLLATION, INDEX_TYPE, IS_VISIBLE
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? ORDER BY SEQ_IN_INDEX`, [table,name]);
  if (!actual.length) return false;
  const expected = schema.tables[table].indexes[name].columns;
  if (actual.length !== expected.length || actual.some((row,i) => row.COLUMN_NAME !== expected[i] ||
      Number(row.NON_UNIQUE) !== 1 || row.SUB_PART !== null || row.COLLATION !== "A" ||
      row.INDEX_TYPE !== "BTREE" || row.IS_VISIBLE !== "YES")) {
    throw Error("Unexpected file explorer index shape: " + table + "." + name);
  }
  return true;
}

export async function verifyExplorerIndexes(connection) {
  for (const [table,name] of explorerIndexes) {
    if (!await present(connection,table,name)) throw Error("Missing file explorer index: " + name);
  }
}

// MySQL implicitly commits each ALTER. Check all existing definitions before
// resuming a partially applied 0017, then run only the absent statements.
export async function applyExplorerIndexes(connection, migration) {
  if (migration.statements.length !== explorerIndexes.length) throw Error("Invalid 0017 index migration");
  const missing = [];
  for (const [i,[table,name]] of explorerIndexes.entries()) {
    const statement = migration.statements[i];
    if (!statement.startsWith("ALTER TABLE " + table + " ADD INDEX " + name + " ")) throw Error("Invalid 0017 index order");
    if (!await present(connection,table,name)) missing.push(statement);
  }
  for (const statement of missing) await connection.query(statement);
}
