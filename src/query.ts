import { blankComments, readExpression } from './java';

export interface Found { offset: number; sql: string; jpql?: boolean; partial?: boolean }

const PIECE = String.raw`(?:"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*")`;
const TEXT = String.raw`${PIECE}(?:\s*\+\s*${PIECE})*`;

/** Joins Java string pieces into one query. */
function join(java: string): string {
  return [...java.matchAll(/"""([\s\S]*?)"""|"((?:\\.|[^"\\\n])*)"/g)]
    .map(s => (s[1] ?? s[2]).replace(/\\n/g, '\n').replace(/\\(["\\])/g, '$1'))
    .join('');
}

/** True if the query gets more text later (condition or loop), so it would be incomplete. */
function changedLater(rest: string, name: string): boolean {
  const stop = rest.search(new RegExp(String.raw`\b${name}\s*=(?!=)|\bString\s+${name}\b|@\w+Mapping\b`));
  const scope = stop >= 0 ? rest.slice(0, stop) : rest;
  return new RegExp(String.raw`\b${name}\s*(?:\+=|\.(?:append|insert)\s*\()`).test(scope);
}

export function findQueries(java: string): Found[] {
  const found: Found[] = [];
  const add = (offset: number, raw: string, jpql = false, partial = false) => {
    const sql = raw.trim().replace(/;$/, '');
    const start = jpql ? /^(select|from)\s/i : /^(select\s|with\s|update\s+\S+\s+set\s|delete\s+from\s|insert\s+into\s|drop\s+(table|view|index|schema|sequence|function)\s)/i;
    if (start.test(sql)) found.push({ offset, sql, jpql, partial });
  };

  // @Query: native SQL or JPQL
  const annotation = /@Query\s*\(((?:"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|\((?:"(?:\\.|[^"\\\n])*"|[^()"])*\)|[^()"])*)\)/g;
  for (const m of java.matchAll(annotation)) {
    const value = new RegExp(String.raw`^\s*(?:value\s*=\s*)?(${TEXT})`).exec(m[1]) ??
      new RegExp(String.raw`\bvalue\s*=\s*(${TEXT})`).exec(m[1]);
    if (value) add(m.index!, join(value[1]), !/nativeQuery\s*=\s*true/.test(m[1]));
  }

  // SQL in Java code: direct calls, String variables and StringBuilder
  const code = blankComments(java);
  const call = /\.(?:queryForList|queryForObject|queryForMap|queryForRowSet|query|update|execute|createNativeQuery)\s*\(\s*(?=")/g;
  for (const m of code.matchAll(call)) add(m.index!, readExpression(code, m.index! + m[0].length).sql);

  const variable = /(?:\bString\s+)?\b(?!(?:value|countQuery)\b)(\w+)\s*=\s*(?=")/g;
  for (const m of code.matchAll(variable)) {
    const e = readExpression(code, m.index! + m[0].length);
    add(m.index!, e.sql, false, changedLater(code.slice(e.end), m[1]));
  }

  const builder = /\bString(?:Builder|Buffer)\s+(\w+)\s*=\s*new\s+String(?:Builder|Buffer)\s*\(\s*(?=")/g;
  for (const m of code.matchAll(builder)) {
    const name = m[1];
    let e = readExpression(code, m.index! + m[0].length);
    let sql = e.sql, end = e.end + 1;
    // Follow .append(...) chains and the plain name.append(...) statements after them
    const next = new RegExp(String.raw`(?:\s*;)?(?:\s*${name})?\s*\.append\s*\(\s*`, 'y');
    for (next.lastIndex = end; next.exec(code); next.lastIndex = end) {
      e = readExpression(code, next.lastIndex);
      sql += e.sql;
      end = e.end + 1;
    }
    add(m.index!, sql, false, changedLater(code.slice(end), name));
  }
  return found;
}

/** Turns :name, ?1 and ? into $1, $2, leaving quoted text, comments and ::casts alone. */
export function convertParams(sql: string): { text: string; names: string[] } {
  const names: string[] = [];
  const text = sql.replace(
    /('(?:''|[^'])*'|"[^"]*"|--[^\n]*|\/\*[\s\S]*?\*\/|::)|:([A-Za-z_]\w*)|\?(\d+)|\?(?![|&])/g,
    (all, skip, name, position) => {
      if (skip) return all;
      const key = name ?? position ?? `parameter ${names.length + 1}`;
      if (!names.includes(key)) names.push(key);
      return `$${names.indexOf(key) + 1}`;
    }
  );
  return { text, names };
}

/** Turns "IN ($1)" with the value "1,2,3" into "IN ($1, $4, $5)". */
export function expandLists(text: string, values: string[]): string {
  return text.replace(/\bin\s*(?:\(\s*\$(\d+)\s*\)|\$(\d+)(?!\d))/gi, (all, a, b) => {
    const n = Number(a ?? b);
    const items = (values[n - 1] ?? '').split(',').map(v => v.trim()).filter(Boolean);
    if (items.length < 2) return `IN ($${n})`;
    values[n - 1] = items[0];
    const extra = items.slice(1).map(v => `$${values.push(v)}`);
    return `IN ($${n}, ${extra.join(', ')})`;
  });
}

const VARIABLE = /\{\{(.*?)\}\}/g;

/** The boxes to show for a query: Java variables and SQL parameters. */
export function inputsFor(sql: string): { variables: string[]; params: string[] } {
  const variables = [...new Set([...sql.matchAll(VARIABLE)].map(m => m[1]))];
  return { variables, params: convertParams(sql.replace(VARIABLE, 'v')).names };
}

/** Puts the typed values into the query. */
export function prepare(sql: string, variables: Record<string, string>, params: Record<string, string>) {
  const filled = sql.trim().replace(/;$/, '').replace(VARIABLE, (_, name) => variables[name] ?? '');
  const { text, names } = convertParams(filled);
  return { text, values: names.map(n => params[n] ?? '') };
}
