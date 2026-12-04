import {identifier, lex, matching} from '../../db/mysql/sql.ts';

// MySQL prints character-set introducers and adds parentheses to boolean terms.
// Retain operator grouping, token boundaries and the case of quoted literal values.
function expression(tokens) {
  while (tokens[0]?.text === '(' && matching(tokens, 0) === tokens.length - 1) tokens = tokens.slice(1, -1);
  for (const operator of ['OR', 'AND']) {
    let depth = 0;
    const parts = [];
    let start = 0;
    for (const [index, token] of tokens.entries()) {
      if (token.text === '(') depth++;
      else if (token.text === ')') depth--;
      else if (!depth && token.kind === 'word' && token.text.toUpperCase() === operator) {
        parts.push(expression(tokens.slice(start, index)));
        start = index + 1;
      }
    }
    if (parts.length) return [operator, ...parts, expression(tokens.slice(start))];
  }
  return tokens.filter((t, i) => !(t.kind === 'word' && /^_utf8mb4$/i.test(t.text) && tokens[i + 1]?.kind === 'string'))
    .map(t => t.kind === 'quoted' || t.kind === 'word' ? identifier(t).toLowerCase() : t.text);
}
function sameExpression(actual, wanted) {
  // INFORMATION_SCHEMA escapes introducer-prefixed string literals in CHECK clauses and defaults.
  const metadata = String(actual).replace(/_utf8mb4\\'([a-z_]+)\\'/gi, "'$1'");
  return JSON.stringify(expression(lex(metadata))) === JSON.stringify(expression(lex(String(wanted))));
}

export async function verifyReviewDefinitions(c, tables) {
  for (const name of ['share_links', 'share_review_releases', 'share_review_comments', 'share_review_receipts']) {
    const table = tables[name];
    const fields = name === 'share_links' ? ['scope_type','language_project_id','prefill_contact'] : Object.keys(table.columns);
    const [columns] = await c.execute('SELECT COLUMN_NAME AS name,COLUMN_DEFAULT AS value FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
    for (const field of fields) {
      const expected = table.columns[field].default;
      const actual = columns.find(row => row.name === field);
      if (!actual || (expected === undefined ? actual.value !== null : actual.value === null || !sameExpression(actual.value, expected)))
        throw Error('Review column default mismatch: '+name+'.'+field);
    }
    const [indexes] = await c.execute('SELECT INDEX_NAME AS name,COLUMN_NAME AS col,SUB_PART AS prefix,SEQ_IN_INDEX AS seq FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX', [name]);
    for (const index of Object.values(table.indexes).filter(index => name !== 'share_links' || index.name === 'idx_share_task')) {
      const parts = indexes.filter(row => row.name === index.name);
      if (parts.length !== index.columns.length || parts.some((part,i) => Number(part.seq) !== i + 1 || part.col !== index.columns[i] || part.prefix !== (part.col === 'visibility' ? 191 : null)))
        throw Error('Review index definition mismatch: '+index.name);
    }
    const [checks] = await c.execute(`SELECT tc.CONSTRAINT_NAME AS name,cc.CHECK_CLAUSE AS clause
      FROM information_schema.TABLE_CONSTRAINTS tc JOIN information_schema.CHECK_CONSTRAINTS cc
      ON cc.CONSTRAINT_SCHEMA=tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME=tc.CONSTRAINT_NAME
      WHERE tc.TABLE_SCHEMA=DATABASE() AND tc.TABLE_NAME=? AND tc.CONSTRAINT_TYPE='CHECK' AND tc.ENFORCED='YES'`, [name]);
    const expected = Object.values(table.checkConstraints);
    if (checks.length !== expected.length || expected.some(check => !checks.some(row => row.name === check.name && sameExpression(row.clause, check.value))))
      throw Error('Review check definition mismatch: '+name);
  }
}
