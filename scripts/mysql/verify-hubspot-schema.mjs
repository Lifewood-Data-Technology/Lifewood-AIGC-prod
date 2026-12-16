import {identifier, lex, matching, split} from '../../db/mysql/sql.ts';

// MySQL prints additional grouping, charset introducers and "char charset" in metadata.
// Preserve the operand tree and exact quoted literals, including the order of each hash tuple.
export function normalizedExpression(source) {
  const input = String(source).replace(/_utf8mb4\\'([^']*)\\'/gi, "'$1'").replace(/\bcharacter\s+set\b/gi, 'charset');
  const tokens = lex(input).filter((token, i, all) =>
    !(token.kind === 'word' && /^_utf8mb4$/i.test(token.text) && all[i+1]?.kind === 'string'));
  function tree(items) {
    while (items[0]?.text === '(' && matching(items, 0) === items.length-1) items = items.slice(1, -1);
    const parts = [];
    for (let i=0; i<items.length; i++) {
      const token = items[i];
      if (token.text === '(') {
        const end = matching(items, i);
        const values = split(items.slice(i+1,end)).map(tree);
        parts.push(values.length === 1 ? values[0] : ['list', ...values]);
        i = end;
      } else {
        parts.push(token.kind === 'string' ? token.text : identifier(token).toLowerCase().replace(/^!=$/, '<>'));
      }
    }
    return branch(parts);
  }
  function branch(parts) {
    if (parts.length === 1) return parts[0];
    for (const op of ['or','and','=','<>','>','>=','<','<=','between','in','is','as']) {
      let between = false;
      for (let i=0; i<parts.length; i++) {
        if (op === 'and' && parts[i] === 'between') between = true;
        if (parts[i] !== op) continue;
        if (op === 'and' && between) { between=false; continue; }
        return group(parts, i, op);
      }
    }
    return ['tokens', ...parts];
  }
  function group(parts,i,op) {
    const left = branch(parts.slice(0,i)), right = branch(parts.slice(i+1));
    if (op === 'and' || op === 'or') {
      const terms = [left,right].flatMap(term=>Array.isArray(term)&&term[0]===op ? term.slice(1) : [term]);
      return [op,...terms];
    }
    return [op,left,right];
  }
  return JSON.stringify(tree(tokens));
}

export async function verifyHubSpotDefinitions(c, table) {
  const query = async sql => (await c.execute(sql, [table.name]))[0];
  const mismatch = detail => { throw Error('HubSpot definition mismatch: '+table.name+'.'+detail); };
  const columns = await query(`SELECT COLUMN_NAME name,COLUMN_TYPE type,IS_NULLABLE nullable,COLUMN_DEFAULT defaultValue,
    EXTRA extra,GENERATION_EXPRESSION expr,COLLATION_NAME collationName FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`);
  if (columns.length !== Object.keys(table.columns).length + Object.keys(table.mysqlGenerated).length) mismatch('column count');
  for (const column of columns) {
    const f = table.columns[column.name];
    if (!f) {
      const expr = table.mysqlGenerated[column.name];
      if (!expr || column.type !== 'binary(32)' || column.extra !== 'STORED GENERATED' || normalizedExpression(expr) !== normalizedExpression(column.expr)) mismatch(column.name);
      continue;
    }
    if (column.type !== f.mysqlType || column.nullable !== (f.notNull ? 'NO' : 'YES') ||
        (column.collationName || null) !== (/^(varchar|longtext)/.test(f.mysqlType) ? 'utf8mb4_0900_bin' : null) ||
        column.extra.includes('auto_increment') !== f.autoincrement || column.expr) mismatch(column.name);
    if (!Object.hasOwn(f,'default')) {
      if (column.defaultValue !== null) mismatch(column.name+' default');
    } else {
      const expected = String(f.default);
      if (column.defaultValue === null || (String(column.defaultValue) !== expected.replace(/^'(.*)'$/, '$1') &&
          normalizedExpression(column.defaultValue) !== normalizedExpression(expected))) mismatch(column.name+' default');
    }
  }
  const indexes = await query(`SELECT INDEX_NAME name,NON_UNIQUE nonUnique,COLUMN_NAME col,SUB_PART prefix,INDEX_TYPE kind,
    COLLATION direction,IS_VISIBLE visible FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?
    ORDER BY INDEX_NAME,SEQ_IN_INDEX`);
  const primary = table.compositePrimaryKeys.PRIMARY?.columns ?? Object.values(table.columns).filter(col=>col.primaryKey).map(col=>col.name);
  const expected = {...table.indexes, PRIMARY:{columns:primary,isUnique:true}};
  if (new Set(indexes.map(row=>row.name)).size !== Object.keys(expected).length) mismatch('index count');
  for (const [name,index] of Object.entries(expected)) {
    const rows = indexes.filter(row=>row.name===name);
    if (rows.length !== index.columns.length || rows.some((row,i)=>row.col !== index.columns[i] || row.prefix !== null ||
        row.kind !== 'BTREE' || row.visible !== 'YES' || row.direction !== 'A' || !!row.nonUnique === index.isUnique)) mismatch(name);
  }
  const checks = await query(`SELECT tc.CONSTRAINT_NAME name,cc.CHECK_CLAUSE expr,tc.ENFORCED enforced
    FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc
    ON cc.CONSTRAINT_SCHEMA=tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME=tc.CONSTRAINT_NAME
    WHERE tc.TABLE_SCHEMA=DATABASE() AND tc.TABLE_NAME=? AND tc.CONSTRAINT_TYPE='CHECK'`);
  if (checks.length !== Object.keys(table.checkConstraints).length) mismatch('check count');
  for (const row of checks) {
    if (row.enforced !== 'YES' || !table.checkConstraints[row.name] ||
        normalizedExpression(row.expr) !== normalizedExpression(table.checkConstraints[row.name].value)) mismatch(row.name);
  }
}

// Keep offending business IDs in administrator diagnostics; read neither external content nor payloads.
export async function verifyHubSpotRelationships(c, version = '0015') {
  const checks = [
    ['link references', `SELECT l.id FROM hubspot_object_links l LEFT JOIN hubspot_connections c ON c.id=l.connection_id
      LEFT JOIN clients k ON k.id=l.client_id LEFT JOIN project_requests r ON r.id=l.request_id LEFT JOIN projects p ON p.id=l.project_id
      LEFT JOIN language_projects t ON t.id=l.language_project_id AND t.project_id=l.project_id
      WHERE c.id IS NULL OR (l.client_id IS NOT NULL AND k.id IS NULL) OR (l.request_id IS NOT NULL AND r.id IS NULL)
      OR (l.project_id IS NOT NULL AND p.id IS NULL) OR (l.language_project_id IS NOT NULL AND t.id IS NULL)
      OR (l.client_id IS NOT NULL AND (r.client_id<>l.client_id OR p.client_id<>l.client_id))
      OR (l.project_id IS NOT NULL AND NULLIF(r.project_id,'') IS NOT NULL AND r.project_id<>l.project_id)`],
    ['alias ownership', `SELECT a.id FROM hubspot_object_aliases a LEFT JOIN hubspot_object_links l ON l.id=a.link_id
      AND l.connection_id=a.connection_id AND l.external_object_type=a.external_object_type WHERE l.id IS NULL`],
    ['primary alias', `SELECT l.id FROM hubspot_object_links l LEFT JOIN hubspot_object_aliases a ON a.link_id=l.id AND a.alias_kind='primary'
      WHERE NOT (l.external_object_id <=> a.external_object_id)`],
    ['tombstoned alias', `SELECT a.id FROM hubspot_object_aliases a JOIN hubspot_deleted_tombstones t
      ON t.external_object_type=a.external_object_type AND t.external_object_id=a.external_object_id`],
    ['event connection', 'SELECT e.id FROM hubspot_webhook_events e LEFT JOIN hubspot_connections c ON c.id=e.connection_id WHERE c.id IS NULL'],
    ['job owner', 'SELECT j.sequence_no id FROM hubspot_sync_jobs j LEFT JOIN hubspot_object_links l ON l.id=j.link_id WHERE l.id IS NULL'],
    ['whole-project overlap', `SELECT project_id id FROM hubspot_object_links WHERE project_id IS NOT NULL GROUP BY project_id
      HAVING COUNT(language_project_id)>0 AND COUNT(language_project_id)<COUNT(*)`],
    ['synced head', "SELECT id FROM hubspot_object_links WHERE head_sequence_no IS NOT NULL AND sync_state='synced'"],
    ['unresolved head', `SELECT l.id FROM hubspot_object_links l WHERE NOT(l.head_sequence_no <=>
      (SELECT MIN(j.sequence_no) FROM hubspot_sync_jobs j WHERE j.link_id=l.id AND j.state NOT IN ('applied','superseded','blocked','not_applied')))`],
  ];
  if (version >= '0015') checks.push(
    ['project link references', `SELECT l.id FROM hubspot_project_links l LEFT JOIN hubspot_connections c ON c.id=l.connection_id
      LEFT JOIN clients k ON k.id=l.client_id LEFT JOIN project_requests r ON r.id=l.request_id LEFT JOIN projects p ON p.id=l.project_id
      WHERE c.id IS NULL OR (l.client_id IS NOT NULL AND k.id IS NULL) OR (l.request_id IS NOT NULL AND r.id IS NULL)
      OR (l.project_id IS NOT NULL AND p.id IS NULL)
      OR (l.client_id IS NOT NULL AND (r.client_id<>l.client_id OR p.client_id<>l.client_id))
      OR (l.project_id IS NOT NULL AND NULLIF(r.project_id,'') IS NOT NULL AND r.project_id<>l.project_id)
      OR (l.project_id IS NOT NULL AND l.request_id IS NOT NULL AND NULLIF(r.project_id,'') IS NULL)`]);
  if (version >= '0018') checks.push(
    ['company mapping references', `SELECT m.company_id id FROM hubspot_company_clients m LEFT JOIN hubspot_connections c ON c.id=m.connection_id
      LEFT JOIN clients k ON k.id=m.client_id WHERE c.id IS NULL OR (m.client_id IS NOT NULL AND k.id IS NULL)`],
    ['outbound primary', `SELECT client_id id FROM hubspot_company_clients WHERE outbound_primary=1 GROUP BY client_id HAVING COUNT(*)>1`]);
  if (version >= '0020') checks.push(
    ['binding references', `SELECT b.project_id id FROM hubspot_project_bindings b
      LEFT JOIN projects p ON p.id=b.project_id LEFT JOIN hubspot_project_links l ON l.id=b.project_link_id
      LEFT JOIN clients k ON k.id=b.client_id LEFT JOIN hubspot_connections c ON c.id=b.connection_id
      WHERE p.id IS NULL OR l.id IS NULL OR k.id IS NULL OR c.id IS NULL OR l.binding_model<>'shared'
      OR b.connection_id<>l.connection_id OR b.client_id<>p.client_id OR b.client_id<>l.client_id`],
    ['double binding', `SELECT b.project_id id FROM hubspot_project_bindings b
      JOIN hubspot_project_links l ON l.project_id=b.project_id`],
    ['shared without binding', `SELECT l.id FROM hubspot_project_links l
      LEFT JOIN hubspot_project_bindings b ON b.project_link_id=l.id
      WHERE l.binding_model='shared' AND b.project_id IS NULL`],
    ['deseret binding', `SELECT b.project_id id FROM hubspot_project_bindings b
      JOIN deseret_project_links d ON d.id=b.project_id`]);
  // 0022 (many-to-one design §6.5): an attempt's rows are of projects that exist, agree on everything the attempt is, and an
  // open attempt has a row for every project it was opened for.
  if (version >= '0022') checks.push(
    ['link operation references', `SELECT o.operation_id id FROM hubspot_link_operations o LEFT JOIN projects p ON p.id=o.project_id
      LEFT JOIN hubspot_connections c ON c.id=o.connection_id WHERE p.id IS NULL OR c.id IS NULL`],
    ['link operation group', `SELECT operation_id id FROM hubspot_link_operations GROUP BY operation_id
      HAVING COUNT(DISTINCT actor_email)>1 OR COUNT(DISTINCT project_link_id)>1 OR COUNT(DISTINCT connection_id)>1
      OR COUNT(DISTINCT opened_ms)>1 OR COUNT(DISTINCT expires_ms)>1 OR COUNT(DISTINCT project_count)>1
      OR COUNT(DISTINCT projects_digest)>1 OR COUNT(DISTINCT state)>1 OR COUNT(*)>MAX(project_count)`],
    ['open link operation whole', `SELECT operation_id id FROM hubspot_link_operations WHERE state='open'
      GROUP BY operation_id HAVING COUNT(*)<>MAX(project_count)`]);
  for (const [name,sql] of checks) {
    const [rows] = await c.query(sql+' LIMIT 10');
    if (rows.length) throw Error('HubSpot invariant '+name+': '+rows.map(row=>row.id).join(', '));
  }
}
