// Reads SQL out of Java string expressions. Anything that isn't a string becomes {{expression}}.

/** Replaces comments with spaces, so positions stay the same. */
export function blankComments(java: string): string {
  return java.replace(/("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (all, literal) => literal ?? all.replace(/[^\n]/g, ' '));
}

const unquote = (s: string) => (s.startsWith('"""') ? s.slice(3, -3) : s.slice(1, -1))
  .replace(/\\([ntr"'\\])/g, (_, c) => c === 'n' ? '\n' : c === 't' || c === 'r' ? ' ' : c);

/** Reads one expression such as "a " + x + " b", up to ; , or an unmatched ) */
export function readExpression(java: string, start: number): { sql: string; end: number } {
  const token = /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[\s\S]/y;
  token.lastIndex = start;
  let depth = 0, part = '', sql = '', end = start;
  const flush = () => {
    const p = part.trim();
    if (p) sql += /^("""[\s\S]*"""|"(?:\\.|[^"\\\n])*")$/.test(p) ? unquote(p) : `{{${p.replace(/\s+/g, ' ')}}}`;
    part = '';
  };
  let m: RegExpExecArray | null;
  while ((m = token.exec(java))) {
    const t = m[0];
    if (depth === 0 && (t === ';' || t === ',' || t === ')' || t === ']' || t === '}')) break;
    if (t === '(' || t === '[' || t === '{') depth++;
    if (t === ')' || t === ']' || t === '}') depth--;
    if (t === '+' && depth === 0) flush(); else part += t;
    end = token.lastIndex;
  }
  flush();
  return { sql, end };
}

/** Turns highlighted SQL or Java code into SQL. Fragments are joined in the order selected. */
export function selectionToSql(selection: string): string {
  const code = blankComments(selection).trim();
  if (/^(select|with|update|delete|insert|drop)\s/i.test(code)) return selection.trim();
  const start = /(?:\+=|(?<![=!<>+])=(?!=)|\.append\s*\(|new\s+String(?:Builder|Buffer)\s*\(|\.(?:query\w*|createNativeQuery)\s*\()\s*/g;
  let sql = '', done = 0, m: RegExpExecArray | null;
  while ((m = start.exec(code))) {
    const from = m.index + m[0].length;
    if (m.index < done || (!m[0].includes('append') && code[from] !== '"')) continue;
    const e = readExpression(code, from);
    sql += e.sql;
    done = e.end;
  }
  return sql || readExpression(code, 0).sql;
}
