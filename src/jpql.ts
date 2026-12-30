// Spring Boot's default turns userName into user_name. Set to false if your columns keep the Java names.
const SNAKE_CASE = true;
const column = (name: string) => SNAKE_CASE ? name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() : name;

const SIMPLE = /^(?:select\s+([\s\S]+?)\s+)?from\s+(\w+)\s+(?:as\s+)?(?!(?:where|order|group)\b)(\w+)(\s[\s\S]*)?$/i;

export function entityName(jpql: string): string {
  const m = SIMPLE.exec(jpql);
  if (!m || /\b(join|new)\b|\bselect\b[\s\S]*\bselect\b|#\{/i.test(jpql) || /^\s*,/.test(m[4] ?? '')) {
    throw new Error('Only simple single-entity JPQL with an alias is supported.');
  }
  return m[2];
}

export function translate(jpql: string, java: string): string {
  entityName(jpql);
  const [, select, entity, alias, tail = ''] = SIMPLE.exec(jpql)!;
  const table = /@Table\s*\([^)]*?\bname\s*=\s*"([^"]+)"/.exec(java)?.[1] ?? entity;
  const schema = /@Table\s*\([^)]*?\bschema\s*=\s*"([^"]+)"/.exec(java)?.[1];

  const columns = new Map<string, string>();
  const field = /((?:@\w+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*)(?:private|protected|public)\s+(?!static\b)[\w<>\[\], .]+?\s+(\w+)\s*(?:=[^;]*)?;/g;
  for (const m of java.matchAll(field)) {
    if (/@(Transient|OneToMany|ManyToMany)\b/.test(m[1])) continue;
    const explicit = /@(?:Join)?Column\s*\([^)]*?\bname\s*=\s*"([^"]+)"/.exec(m[1])?.[1];
    columns.set(m[2], column(explicit ?? m[2]));
  }

  const map = (part: string) => part.replace(
    new RegExp(String.raw`('(?:''|[^'])*')|\b${alias}\.(\w+)(\.\w+)?`, 'g'),
    (all, quoted, name, path) => {
      if (quoted) return all;
      const col = columns.get(name);
      if (!col || path) throw new Error(`Cannot translate ${all}`);
      return `${alias}.${col}`;
    });

  let list = select ? map(select) : `${alias}.*`;
  if (select?.trim() === alias) list = `${alias}.*`;
  list = list.replace(new RegExp(String.raw`count\(\s*${alias}\s*\)`, 'i'), 'count(*)');
  return `SELECT ${list} FROM ${schema ? schema + '.' : ''}${column(table)} ${alias}${map(tail)}`;
}
