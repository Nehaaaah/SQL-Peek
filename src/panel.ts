import * as vscode from 'vscode';
import { Client } from 'pg';
import { randomBytes } from 'crypto';
import { inputsFor, prepare, expandLists } from './query';
import { setConnection, getSecret, SECRET } from './connect';
import { addHistory } from './history';

let panel: vscode.WebviewPanel | undefined;
let current = { sql: '', note: '', database: '' };

/** Opens (or reuses) the side panel with the query in it. */
export async function openPanel(context: vscode.ExtensionContext, sql: string, note: string) {
  current = { sql, note, database: await database(context) };
  if (panel) {
    panel.reveal(undefined, true);
    panel.webview.postMessage({ type: 'load', ...current, theme: theme(context) });
    return;
  }
  panel = vscode.window.createWebviewPanel('queryLens', 'Query Pad', vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true });
  const view = panel.webview;
  panel.onDidDispose(() => (panel = undefined));
  const sendWrites = () => view.postMessage({ type: 'writes', on: !!vscode.workspace.getConfiguration('sqlPeek').get('allowWrites') });
  view.onDidReceiveMessage(async m => {
    if (m.type === 'ready') view.postMessage({ type: 'load', ...current, theme: theme(context) });
    if (m.type === 'theme') { await context.globalState.update('queryLens.theme', m.theme); await vscode.commands.executeCommand('queryLens.themeChanged'); }
    if (m.type === 'tables') view.postMessage({ type: 'tables', tables: await tableNames(context) });
    if (m.type === 'inspect') view.postMessage({ type: 'inputs', ...inputsFor(m.sql) });
    if (m.type === 'ready') sendWrites();
    if (m.type === 'writes') {
      const ok = !m.on || await vscode.window.showWarningMessage(`Allow data changes? This applies to every database, including ${await database(context)}.`, { modal: true }, 'Enable') === 'Enable';
      if (ok) await vscode.workspace.getConfiguration('sqlPeek').update('allowWrites', m.on, vscode.ConfigurationTarget.Global);
      sendWrites();
    }
    if (m.type === 'db') {
      await setConnection(context);
      view.postMessage({ type: 'database', database: await database(context) });
    }
    if (m.type === 'run') {
      const result = await execute(context, m);
      view.postMessage({ type: 'result', ...result });
      if (!('error' in result)) await addHistory(context, m.sql, await database(context));
    }
  });
  view.html = page(randomBytes(16).toString('hex'));
}

/** Tables and views of the connected database, quoted where PostgreSQL needs it. */
async function tableNames(context: vscode.ExtensionContext): Promise<string[]> {
  const url = await getSecret(context, SECRET);
  if (!url) return [];
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 8000, statement_timeout: 10000 });
  try {
    await client.connect();
    const res = await client.query(`select table_schema, table_name from information_schema.tables
      where table_schema not in ('pg_catalog', 'information_schema') order by table_schema <> 'public', 1, 2`);
    const quote = (n: string) => /^[a-z_][a-z0-9_]*$/.test(n) ? n : `"${n.replace(/"/g, '""')}"`;
    return res.rows.map(r => (r.table_schema === 'public' ? '' : quote(r.table_schema) + '.') + quote(r.table_name));
  } catch {
    return [];
  } finally {
    await client.end().catch(() => {});
  }
}

const theme = (context: vscode.ExtensionContext) => context.globalState.get('queryLens.theme', 'auto');

async function database(context: vscode.ExtensionContext) {
  const url = await getSecret(context, SECRET);
  if (!url) return 'not connected';
  try {
    const u = new URL(url);
    return `${decodeURIComponent(u.pathname.slice(1))} on ${u.hostname}`;
  } catch {
    return 'saved connection';
  }
}

async function execute(context: vscode.ExtensionContext, m: any) {
  const url = (await getSecret(context, SECRET)) ?? (await setConnection(context));
  if (!url) return { error: 'No database selected.' };
  const { text, values } = prepare(m.sql, m.variables, m.params);
  const write = /^(update|delete|insert|drop)\s/i.test(text);
  if (!write && !/^(select|with)\s/i.test(text)) return { error: 'Only SELECT, WITH, INSERT, UPDATE, DELETE and DROP can be run.' };
  if (text.includes(';')) return { error: 'Only one statement is allowed.' };
  if (write) {
    return executeWrite(url, text, values, await database(context));
  }

  const limit = [0, 100, 500, 1000, 5000].includes(Number(m.limit)) ? Number(m.limit) : 100; // 0 means all rows
  const client = new Client({ connectionString: url, statement_timeout: limit === 0 || limit > 1000 ? 60000 : 10000 });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const statement = expandLists(text, values);
    const res = await client.query({ text: `SELECT * FROM (${statement}\n) AS q${limit ? ` LIMIT ${limit}` : ''}`, values, rowMode: 'array' });
    return { columns: res.fields.map(f => f.name), rows: res.rows.map(row => row.map(format)) };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    await client.end().catch(() => {});
  }
}

/** Runs a change inside a transaction and only keeps it if you choose Commit. */
async function executeWrite(url: string, text: string, values: string[], target: string) {
  if (!vscode.workspace.getConfiguration('sqlPeek').get('allowWrites')) {
    return { error: 'Changing data is turned off. Enable the "sqlPeek.allowWrites" setting to use INSERT, UPDATE, DELETE and DROP.' };
  }
  const verb = text.split(/\s/)[0].toUpperCase();
  const noWhere = /^(UPDATE|DELETE)$/.test(verb) && !/\bwhere\b/i.test(text) ? ' It has NO WHERE clause, so every row is affected.' : '';
  const statement = expandLists(text, values);
  const go = await vscode.window.showWarningMessage(`Run ${verb} on ${target}?${noWhere}`, { modal: true, detail: statement }, 'Run');
  if (go !== 'Run') return { error: 'Cancelled. Nothing changed.' };
  if (verb === 'DROP') {
    const name = target.split(' on ')[0];
    const typed = await vscode.window.showInputBox({ prompt: `Type the database name (${name}) to confirm DROP`, ignoreFocusOut: true });
    if (typed !== name) return { error: 'Name did not match. Nothing changed.' };
  }

  const client = new Client({ connectionString: url, statement_timeout: 60000 });
  client.on('error', () => {}); // the server may close an idle transaction
  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '60s'");
    const res = await client.query(statement, values);
    const done = verb === 'DROP' ? 'DROP ran' : `${res.rowCount} row(s) affected`;
    const keep = await vscode.window.showWarningMessage(`${done} on ${target}. Commit this change?`,
      { modal: true, detail: 'Cancel rolls it back. It is also rolled back after 60 seconds.' }, 'Commit');
    if (keep !== 'Commit') {
      await client.query('ROLLBACK');
      return { error: 'Rolled back. Nothing changed.' };
    }
    await client.query('COMMIT');
    return { message: `Committed. ${done}.` };
  } catch (err) {
    return { error: `${(err as Error).message}. The change was not committed; check the data if this happened during Commit.` };
  } finally {
    await client.end().catch(() => {});
  }
}

function format(v: unknown): string {
  if (v === null) return 'NULL';
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function page(nonce: string) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body{padding:12px 16px}
header{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
#db{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:4px 10px;border-radius:12px}
h3{font-size:11px;text-transform:uppercase;letter-spacing:.06em;opacity:.7;margin:18px 0 6px}
textarea,input{width:100%;box-sizing:border-box;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));border-radius:4px;padding:7px}
textarea:focus,input:focus{outline:1px solid var(--vscode-focusBorder)}
textarea{height:180px;resize:vertical;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size)}
#inputs{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}
label{display:block;font-weight:600}
label small{font-weight:400;opacity:.6;margin-left:6px}
label input{margin-top:4px;font-weight:400}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;border-radius:4px;padding:6px 16px;cursor:pointer}
button.alt{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
button:disabled{opacity:.5;cursor:wait}
.bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:14px 0}
.hint{opacity:.6;font-size:12px}
#note:not(:empty){border-left:3px solid var(--vscode-editorWarning-foreground);padding:6px 10px;margin-top:10px}
.error{border-left:3px solid var(--vscode-errorForeground);padding:6px 10px;white-space:pre-wrap}
.scroll{overflow:auto;max-height:60vh;border:1px solid var(--vscode-panel-border);border-radius:4px}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid var(--vscode-panel-border);border-right:1px solid var(--vscode-panel-border);padding:5px 10px;text-align:left;vertical-align:top;white-space:nowrap}
th{position:sticky;top:0;background:var(--vscode-editorWidget-background)}
tr:hover td{background:var(--vscode-list-hoverBackground)}
.num,.null{opacity:.5}
summary{cursor:pointer;max-width:420px;overflow:hidden;text-overflow:ellipsis}
pre{margin:6px 0;white-space:pre-wrap;word-break:break-word}
/* pastel colours */
body{--lav:#c4b5e8;--mint:#a8dcc4;--peach:#f2c6a8;--sky:#a9cdea;--ink:#2f3542;--t1:#c4b5e8;--t2:#a8dcc4;--t3:#f2c6a8;--t4:#a9cdea}
body.vscode-light{--t1:#6d5aa6;--t2:#2f7a5c;--t3:#a05a30;--t4:#356d99}
header{padding:10px 12px;border-radius:10px;background:rgba(196,181,232,.22);border:1px solid rgba(196,181,232,.55)}
#db{background:transparent;color:var(--t1);font-weight:600;padding:0}
section{border:1px solid;border-radius:10px;padding:10px 12px;margin-top:12px}
section h3{margin:0 0 8px;opacity:1}
#ready{background:var(--mint);color:var(--ink);font-weight:600}
#querybox{background:rgba(168,220,196,.12);border-color:rgba(168,220,196,.55)}
#querybox h3{color:var(--t2)}
#values{background:rgba(242,198,168,.12);border-color:rgba(242,198,168,.55)}
#values h3{color:var(--t3)}
button{border:0;border-radius:8px}
button#run{background:var(--mint);color:var(--ink);font-weight:600}
button.alt{background:var(--sky);color:var(--ink)}
button:hover:enabled{filter:brightness(1.06)}
.scroll{border-color:rgba(169,205,234,.55);border-radius:10px}
th{background:linear-gradient(rgba(169,205,234,.28),rgba(169,205,234,.28)),var(--vscode-editor-background);color:var(--t4);box-shadow:inset 0 -2px 0 var(--sky)}
tr:nth-child(even) td{background:rgba(169,205,234,.08)}
summary{color:var(--t4)}
.ok{color:var(--t2)}
.error{background:rgba(240,170,180,.18);border-color:#e8a5b0;border-radius:6px}
#note:not(:empty){background:rgba(242,220,160,.18);border-color:#e6cf8f;border-radius:6px}
/* glow */
header{background:linear-gradient(100deg,#f5b8d0,#c9b6f2 50%,#a9d8f0);border:0;box-shadow:0 0 18px rgba(201,182,242,.45),inset 0 1px 0 rgba(255,255,255,.55)}
header #db{color:#2f2a45;font-weight:700}
header button.alt#change{background:rgba(255,255,255,.75);color:#2f2a45;font-weight:700}
#querybox{box-shadow:0 0 14px rgba(168,220,196,.22),inset 0 0 24px rgba(168,220,196,.07)}
#values{box-shadow:0 0 14px rgba(242,198,168,.22),inset 0 0 24px rgba(242,198,168,.07)}
button#run{box-shadow:0 0 12px rgba(168,220,196,.45)}
.scroll{box-shadow:0 0 14px rgba(169,205,234,.22)}
/* solid sticky header, so rows never show through it */
table{border-collapse:separate;border-spacing:0}
th{position:sticky;top:0;z-index:2;background:#263a4d;color:#cfe6fa;font-weight:800;font-size:13px;box-shadow:inset 0 -2px 0 #a9cdea}
body.vscode-light th{background:#d6e8f8;color:#1f4568}
#suggest{position:fixed;z-index:10;min-width:220px;max-width:90vw;max-height:200px;overflow:auto;background:var(--vscode-editorSuggestWidget-background,#252526);border:1px solid #a9cdea;border-radius:6px}
#suggest div{padding:3px 10px;cursor:pointer;white-space:nowrap;font-family:var(--vscode-editor-font-family)}
#suggest div.on{background:var(--vscode-list-activeSelectionBackground,#04395e);color:var(--vscode-list-activeSelectionForeground,#fff)}
.rows{display:flex;align-items:center;gap:6px}
select{background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);border:1px solid #a9cdea;border-radius:8px;padding:5px}
.tools{display:flex;gap:8px;align-items:center}
body[data-season=spring]{--a:#f5b8d0;--b:#c9e8b2;--c:#fbe0ea}
body[data-season=summer]{--a:#ffd59a;--b:#ffb3a7;--c:#fff0b3}
body[data-season=monsoon]{--a:#a8dcc4;--b:#9fc7e8;--c:#c3d9e0}
body[data-season=autumn]{--a:#f2c6a8;--b:#e6b577;--c:#e9b9a5}
body[data-season=winter]{--a:#c9b6f2;--b:#a9d8f0;--c:#dfe9fb}
body[data-season] header{background:linear-gradient(100deg,var(--a),var(--c),var(--b));box-shadow:0 0 18px color-mix(in srgb,var(--a) 45%,transparent)}
body[data-season] #querybox{background:color-mix(in srgb,var(--b) 12%,transparent);border-color:color-mix(in srgb,var(--b) 55%,transparent)}
body[data-season] #values{background:color-mix(in srgb,var(--a) 12%,transparent);border-color:color-mix(in srgb,var(--a) 55%,transparent)}
body[data-season] button#ready,body[data-season] button#run{background:var(--b);box-shadow:0 0 12px color-mix(in srgb,var(--b) 45%,transparent)}
body[data-season] th{box-shadow:inset 0 -2px 0 var(--a);background:color-mix(in srgb,var(--b) 26%,var(--vscode-editor-background));color:var(--vscode-foreground)}
body[data-season] .scroll{border-color:color-mix(in srgb,var(--a) 55%,transparent);box-shadow:0 0 14px color-mix(in srgb,var(--a) 22%,transparent)}
body[data-season] tbody tr:nth-child(even) td{background:color-mix(in srgb,var(--b) 7%,transparent)}
body[data-season] tr:hover td{background:color-mix(in srgb,var(--a) 18%,transparent)}
#ready{margin:10px 0 0;font-weight:600}
header select{background:rgba(255,255,255,.75);color:#2f2a45}
#querybox{position:relative;overflow:hidden}
#querybox h3,#rows,#add{position:relative;z-index:1}
.q{display:flex;gap:6px;align-items:flex-start;margin-bottom:8px}
.q textarea{flex:1;height:auto;min-height:48px;background:color-mix(in srgb,var(--vscode-input-background) 70%,transparent)}
.q button:disabled,#add:disabled{cursor:default}
.q button.go{background:var(--b,var(--mint));color:var(--ink);font-weight:600}
#fx{position:absolute;inset:0;pointer-events:none;overflow:hidden}
#fx i{position:absolute;top:-24px;opacity:.55;animation:fall linear infinite}
#fx svg{width:100%;height:100%}
#fx b{position:absolute;top:-6px;right:8px;width:64px;height:48px;opacity:.45}
#fx.monsoon i{animation-name:rain}
#fx.summer i{animation-name:rise}
@keyframes fall{0%{top:-24px;transform:translateX(0) rotate(0)}50%{transform:translateX(24px) rotate(160deg)}100%{top:100%;transform:translateX(-6px) rotate(340deg)}}
@keyframes rain{from{top:-24px}to{top:100%}}
@keyframes rise{from{top:100%}to{top:-24px}}
@media (prefers-reduced-motion:reduce){#fx i{display:none}}
</style></head><body>
<div id="suggest" hidden></div>
<header><span id="db"></span><span class="tools"><button id="writes" title="Click to turn writes off" hidden>Writes ON ✕</button><select id="theme" title="Theme"><option value="auto">Auto season</option><option value="spring">Spring</option><option value="summer">Summer</option><option value="monsoon">Monsoon</option><option value="autumn">Autumn</option><option value="winter">Winter</option></select><button class="alt" id="change">Change DB</button></span></header>
<div id="note"></div>
<section id="querybox"><h3>Query</h3>
<div id="fx" aria-hidden="true"></div><div id="rows"></div><button class="alt" id="add">+ Add row</button></section>
<section id="values"><h3>Values</h3>
<div id="inputs"></div></section>
<div class="bar"><label class="rows">Rows <select id="limit"><option value="100">100</option><option value="500">500</option><option value="1000">1000</option><option value="5000">5000</option><option value="0">All</option></select></label><span class="hint">Press F9 to run the current row</span></div>
<div id="result"></div>
<script nonce="${nonce}">
const vs = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const typed = { variables: {}, params: {} };
let wanted = { variables: [], params: [] };
let started = 0;
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
// Statements end with ; (or a blank line before the next SELECT, UPDATE, ...)
function statements(text) {
  const token = /'(?:''|[^'])*'|"[^"]*"|--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|\\$(\\w*)\\$[\\s\\S]*?\\$\\1\\$|[();]|\\n[ \\t]*\\n(?=\\s*(?:select|with|insert|update|delete|drop)\\b)/gi;
  const list = [];
  const bare = s => s.replace(/^(\\s|--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)+/, '').trim();
  let from = 0, depth = 0, m;
  const add = (end, to) => { const sql = bare(text.slice(from, end)); if (sql) list.push({ sql, to }); from = to; };
  while ((m = token.exec(text))) {
    const t = m[0];
    if (t === '(') depth++;
    else if (t === ')') depth--;
    else if (t === ';') { add(m.index, token.lastIndex); depth = 0; }
    else if (t[0] === '\\n' && depth <= 0) {
      const before = bare(text.slice(from, m.index));
      if (!/^(with|insert)\\b/i.test(before) && !/\\b(union|all|except|intersect)$/i.test(before)) add(m.index, token.lastIndex);
    }
  }
  add(text.length, text.length);
  return list;
}
let box; // the row in use
function atCursor() {
  const picked = box.value.slice(box.selectionStart, box.selectionEnd);
  return statements(picked || box.value).map(s => s.sql);
}
const inspect = () => vs.postMessage({ type: 'inspect', sql: atCursor().join(';\\n') });
let running_ = false;
const busy = on => { running_ = on; enable(); if ($('ready')) $('ready').disabled = on; };
const enable = () => document.querySelectorAll('.q').forEach(r => r.querySelector('button.go').disabled = running_ || !r.querySelector('textarea').value.trim());
let queue = [], total = 0, done = 0, running = '';
function next() {
  running = queue.shift(); started = Date.now();
  vs.postMessage({ type: 'run', limit: $('limit').value, sql: running, variables: typed.variables, params: typed.params });
}
const send = (list = atCursor()) => {
  if (running_ || !list.length) return;
  busy(true); queue = list.slice(); total = list.length; done = 0; 
  $('result').replaceChildren(el('p', 'Running…', 'hint'));
  next();
};

function showInputs() {
  $('inputs').replaceChildren();
  if ($('ready')) $('ready').remove();
  $('values').hidden = !wanted.variables.length && !wanted.params.length;
  for (const kind of ['variables', 'params']) for (const name of wanted[kind]) {
    const label = el('label', name);
    label.append(el('small', kind === 'variables' ? 'Java variable, inserted as typed' : 'parameter'));
    const box = el('input');
    box.value = typed[kind][name] || '';
    box.oninput = () => { typed[kind][name] = box.value; };
    box.onkeydown = e => { if (e.key === 'Enter') send(); };
    label.append(box);
    $('inputs').append(label);
  }
  if ($('values').hidden) return;
  const ready = el('button', '▶ Run', 'go');
  ready.id = 'ready';
  ready.title = 'Run with these values. Empty boxes are allowed.';
  ready.style.marginTop = '10px';
  ready.disabled = running_;
  ready.onclick = () => send();
  $('inputs').after(ready);
}
function cell(value) {
  const td = el('td');
  if (value === 'NULL') { td.textContent = value; td.className = 'null'; return td; }
  if (value.length > 60) {
    let full = value;
    try { full = JSON.stringify(JSON.parse(value), null, 2); } catch (e) {}
    const box = el('details');
    box.append(el('summary', value.slice(0, 60) + '…'), el('pre', full));
    td.append(box);
  } else td.textContent = value;
  return td;
}
function copyButton(label, text) {
  const b = el('button', label, 'alt');
  b.onclick = () => navigator.clipboard.writeText(text).then(() => b.textContent = 'Copied');
  return b;
}
function showResult(m) {
  if (!done++) $('result').replaceChildren();
  if (m.error) queue = [];
  const out = el('div');
  if (total > 1) $('result').append(el('h3', done + ' of ' + total + ': ' + running.replace(/\\s+/g, ' ').slice(0, 80)));
  $('result').append(out);
  if (queue.length) next(); else busy(false);
  shown = m.columns ? running : '';
  if (m.error && m.error.includes('allowWrites')) {
    const on = el('button', 'Enable writes');
    on.onclick = () => vs.postMessage({ type: 'writes', on: true });
    return out.replaceChildren(on);
  }
  if (m.error) return out.replaceChildren(el('div', m.error, 'error'));
  if (m.message) { loadTables(); return out.replaceChildren(el('p', m.message, 'ok')); }
  const bar = el('div', undefined, 'bar');
  if (m.plan !== undefined) {
    bar.append(el('b', 'Query plan'), copyButton('Copy plan', m.plan));
    return out.replaceChildren(bar, el('pre', m.plan));
  }
  const tsv = [m.columns, ...m.rows].map(r => r.map(v => v.replace(/[\\t\\n]/g, ' ')).join('\\t')).join('\\n');
  bar.append(el('b', '' + m.rows.length + ' row(s)', 'ok'), el('span', (Date.now() - started) + ' ms · ' + ($('limit').value === '0' ? 'all rows' : 'limit ' + $('limit').value), 'hint'), copyButton('Copy results', tsv));
  if (!m.rows.length) return out.replaceChildren(bar, el('p', 'The query ran and returned no rows.'));
  const table = el('table'), head = el('tr');
  head.append(el('th', '#'));
  m.columns.forEach(c => head.append(el('th', c)));
  table.append(head);
  // Draw 1000 rows at a time so a large result doesn't freeze the panel
  let drawn = 0;
  const more = el('button', '', 'alt');
  const drawMore = () => {
    m.rows.slice(drawn, drawn + 1000).forEach(r => { const tr = el('tr'); tr.append(el('td', String(++drawn), 'num')); r.forEach(v => tr.append(cell(v))); table.append(tr); });
    more.hidden = drawn >= m.rows.length;
    more.textContent = 'Show more rows (' + drawn + ' of ' + m.rows.length + ')';
  };
  more.onclick = drawMore;
  drawMore();
  const wrap = el('div', undefined, 'scroll');
  wrap.append(table);
  out.replaceChildren(bar, wrap, more);
}
// Table name suggestions after FROM / JOIN, or anywhere with Ctrl+Space
let tables = [], matches = [], chosen = 0;
const loadTables = () => vs.postMessage({ type: 'tables' });
const hide = () => { $('suggest').hidden = true; matches = []; };
const currentWord = () => /[\\w."]*$/.exec(box.value.slice(0, box.selectionStart))[0];

function caret() {
  const area = box, style = getComputedStyle(area), copy = el('div'), mark = el('span', '.');
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingLeft', 'paddingRight', 'borderTopWidth', 'borderLeftWidth', 'boxSizing'])
    copy.style[p] = style[p];
  Object.assign(copy.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', wordWrap: 'break-word', width: area.offsetWidth + 'px' });
  copy.textContent = area.value.slice(0, area.selectionStart);
  copy.append(mark);
  document.body.append(copy);
  const rect = area.getBoundingClientRect();
  const at = { left: rect.left + mark.offsetLeft, top: rect.top + mark.offsetTop - area.scrollTop + (mark.offsetHeight || 18) };
  copy.remove();
  return at;
}

function draw() {
  const list = $('suggest');
  list.replaceChildren(...matches.map((name, i) => {
    const row = el('div', name, i === chosen ? 'on' : '');
    row.onmousedown = e => { e.preventDefault(); accept(i); };
    return row;
  }));
  list.children[chosen].scrollIntoView?.({ block: 'nearest' });
}

function suggest(forced) {
  const before = box.value.slice(0, box.selectionStart);
  const word = currentWord();
  const afterFrom = /\\b(from|join)\\s+([\\w."]+(\\s+(as\\s+)?\\w+)?\\s*,\\s*)*[\\w."]*$/i.test(before);
  if (!forced && !afterFrom) return hide();
  const typedPart = word.replace(/"/g, '').toLowerCase();
  matches = tables.filter(t => {
    const plain = t.replace(/"/g, '').toLowerCase();
    return plain.startsWith(typedPart) || plain.split('.').pop().startsWith(typedPart);
  }).slice(0, 50);
  if (!matches.length || (matches.length === 1 && matches[0] === word)) return hide();
  chosen = 0;
  const at = caret();
  $('suggest').style.left = Math.max(0, Math.min(at.left, window.innerWidth - 240)) + 'px';
  $('suggest').style.top = at.top + 'px';
  $('suggest').hidden = false;
  draw();
}

function accept(i) {
  const area = box, end = area.selectionStart, start = end - currentWord().length;
  area.setRangeText(matches[i], start, end, 'end');
  hide();
  area.focus();
  inspect();
}

// One text box and Run button per row
function addRow(sql) {
  const row = el('div', undefined, 'q'), area = el('textarea'), go = el('button', '▶ Run', 'go'), remove = el('button', '✕', 'alt');
  area.spellcheck = false; area.rows = 2; area.value = sql || ''; area.placeholder = 'Write a query';
  remove.title = 'Remove row';
  area.onfocus = () => { box = area; inspect(); };
  area.oninput = () => { box = area; enable(); inspect(); suggest(false); };
  area.onkeyup = area.onmouseup = () => inspect();
  area.onblur = area.onclick = area.onscroll = hide;
  area.onkeydown = e => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.code === 'Space') { e.preventDefault(); return suggest(true); }
    if (e.key === 'F9') { e.preventDefault(); hide(); return send(); }
    if ($('suggest').hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      chosen = (chosen + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
      draw();
    } else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); accept(chosen); }
    else if (e.key === 'Escape') { e.preventDefault(); hide(); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') hide();
  };
  go.onclick = () => { box = area; inspect(); send(); };
  remove.onclick = () => {
    row.remove(); hide();
    if (!$('rows').children.length) addRow('');
    box = $('rows').querySelector('textarea'); inspect();
  };
  row.append(area, go, remove);
  $('rows').append(row);
  box = area; enable();
  return area;
}
$('add').onclick = () => { addRow('').focus(); inspect(); };
// Puts a query from Java or history in an empty or new row, keeping what you wrote
function place(sql) {
  const areas = [...$('rows').querySelectorAll('textarea')];
  const found = sql && areas.find(a => a.value === sql);
  box = found || areas.find(a => !a.value.trim()) || (sql ? addRow(sql) : box);
  if (sql) box.value = sql;
  enable();
}
addRow('');
// Changing Rows reruns the query whose results are on screen
let shown = '';
$('limit').onchange = () => { if (shown) send([shown]); };
// Seasonal animation, drawn inside the query box only
const svg = (body, view) => '<svg viewBox="' + (view || '0 0 24 24') + '">' + body + '</svg>';
const ART = {
  winter: svg('<path d="M12 2v20M3.3 7l17.4 10M3.3 17 20.700 7M9 3l3 3 3-3M9 21l3-3 3 3M3 10.500l4-1.100L6 5.500M21 13.500l-4 1.100 1 3.900M3 13.500l4 1.100-1 3.900M21 10.500l-4-1.100 1-3.900" fill="none" stroke="#dfe9fb" stroke-width="1.300" stroke-linecap="round"/>'),
  spring: svg('<path d="M12 22C4 16 3 8 8 3l4 4 4-4c5 5 4 13-4 19z" fill="#f5b8d0"/><path d="M12 21V10" stroke="#e58bb0" fill="none"/>'),
  monsoon: svg('<path d="M12 2C9 9 6 13 6 16.500a6 6 0 0 0 12 0C18 13 15 9 12 2z" fill="#9fc7e8"/><path d="M9 16a3 3 0 0 0 2 3" stroke="#fff" fill="none"/>'),
  autumn: svg('<path d="M12 1l2.500 5 4-2-1 6 5 1-4 4 2 3-7-1-1 6h-1l-1-6-7 1 2-3-4-4 5-1-1-6 4 2z" fill="#e0974f"/><path d="M12 7v11M12 12l4-3M12 14 8 11" stroke="#8a5320" fill="none"/>'),
  summer: svg('<circle cx="12" cy="12" r="11" fill="#ffd59a" opacity=".25"/><circle cx="12" cy="12" r="6" fill="#ffe3a8" opacity=".6"/><circle cx="12" cy="12" r="2.500" fill="#fff6d8"/>')
};
const SKY = {
  summer: svg('<g stroke="#ffd59a" stroke-width="3" stroke-linecap="round"><path d="M50 6v12M50 82v12M6 50h12M82 50h12M19 19l9 9M72 72l9 9M19 81l9-9M72 28l9-9"/></g><circle cx="50" cy="50" r="22" fill="#ffd59a"/>', '0 0 100 100'),
  monsoon: svg('<path d="M25 45a18 18 0 0 1 4-35 24 24 0 0 1 44-1 18 18 0 0 1 2 36z" fill="#7f9bb5"/>', '0 0 100 50')
};
function animate(name) {
  const fx = $('fx');
  fx.className = name;
  const count = { spring: 12, summer: 12, monsoon: 28, autumn: 10, winter: 16 }[name] || 0;
  fx.replaceChildren(...Array.from({ length: count }, () => {
    const bit = el('i'), slow = name === 'monsoon' ? 3 : 14;
    bit.innerHTML = ART[name];
    bit.style.left = Math.random() * 100 + '%';
    bit.style.width = bit.style.height = (name === 'monsoon' ? 9 : 14) + Math.random() * 8 + 'px';
    bit.style.animationDuration = slow + Math.random() * slow * 0.5 + 's';
    bit.style.animationDelay = -Math.random() * slow * 1.5 + 's';
    return bit;
  }));
  if (SKY[name]) { const sky = el('b'); sky.innerHTML = SKY[name]; fx.append(sky); }
}
// Season themes
const season = () => ['winter', 'spring', 'spring', 'summer', 'summer', 'summer', 'monsoon', 'monsoon', 'monsoon', 'autumn', 'autumn', 'winter'][new Date().getMonth()];
const applyTheme = name => { $('theme').value = name; document.body.dataset.season = name === 'auto' ? season() : name; animate(document.body.dataset.season); };
$('writes').onclick = () => vs.postMessage({ type: 'writes', on: false });
$('theme').onchange = () => { applyTheme($('theme').value); vs.postMessage({ type: 'theme', theme: $('theme').value }); };
$('change').onclick = () => vs.postMessage({ type: 'db' });
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'load') {
    place(m.sql); $('note').textContent = m.note;
    $('result').replaceChildren();
    queue = []; busy(false); inspect(); hide(); loadTables();
  }
  if (m.type === 'load' || m.type === 'database') $('db').textContent = '● ' + m.database;
  if (m.type === 'database') { tables = []; hide(); loadTables(); }
  if (m.type === 'tables') tables = m.tables;
  if (m.type === 'writes') {
    $('writes').hidden = !m.on;
    if (m.on && $('result').textContent === 'Enable writes') $('result').replaceChildren(el('p', 'Writes are on. Press Run again.', 'hint'));
  }
  if (m.type === 'load') applyTheme(m.theme);
  if (m.type === 'inputs') { wanted = m; showInputs(); }
  if (m.type === 'result') showResult(m);
});
vs.postMessage({ type: 'ready' });
</script></body></html>`;
}
