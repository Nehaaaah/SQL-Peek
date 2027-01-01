import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { history, clearHistory, onHistoryChanged } from './history';
import { openPanel } from './panel';

/** The side bar: two tabs, then the queries you have run. */
let repaint = () => {};
let startTour = () => {};
let tourWanted = false;

/** Opens the side bar and walks through its buttons. */
export async function showTour() {
  tourWanted = true;
  await vscode.commands.executeCommand('queryLens.queries.focus');
  startTour();
}

export function registerSidebar(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand('queryLens.clearHistory', () => clearHistory(context)),
    vscode.commands.registerCommand('queryLens.themeChanged', () => repaint()),
    vscode.window.registerWebviewViewProvider('queryLens.queries', {
      resolveWebviewView(view) {
        const web = view.webview;
        const send = () => web.postMessage(history(context).map(e => ({ ...e, when: new Date(e.time).toLocaleString() })));
        web.options = { enableScripts: true };
        repaint = () => { web.postMessage({ theme: context.globalState.get('queryLens.theme', 'auto') }); };
        web.onDidReceiveMessage(async m => {
          if (m.type === 'ready') {
            repaint(); send();
            startTour = () => { tourWanted = false; web.postMessage({ tour: true }); };
            // Shown once by itself; afterwards only when asked for
            if (tourWanted || !context.globalState.get('queryLens.tourSeen')) startTour();
          }
          if (m.type === 'tourSeen') await context.globalState.update('queryLens.tourSeen', true);
          if (m.type === 'open') await openPanel(context, '', 'Type or paste a SELECT query.');
          if (m.type === 'db') await vscode.commands.executeCommand('queryLens.setConnection');
          if (m.type === 'backupTable' || m.type === 'backupDatabase' || m.type === 'restore' || m.type === 'deleteDatabase') await vscode.commands.executeCommand('queryLens.' + m.type);
          if (m.type === 'entry') await openPanel(context, m.sql, 'From history (ran on ' + m.database + '). Check the database above before you click Run.');
        });
        const listener = onHistoryChanged(send);
        view.onDidDispose(() => { listener.dispose(); repaint = () => {}; startTour = () => {}; });
        web.html = page(randomBytes(16).toString('hex'));
      }
    })
  );
}

function page(nonce: string) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body{padding:8px}
nav{display:flex;border-bottom:1px solid var(--vscode-panel-border)}
nav button{flex:1;background:transparent;color:var(--vscode-foreground);border:1px solid var(--vscode-panel-border);border-bottom:0;border-radius:6px 6px 0 0;padding:7px 4px;cursor:pointer;margin-right:3px}
nav button:hover,nav button:focus{background:rgba(169,205,234,.18);border-color:#a9cdea;outline:0}
h3{font-size:11px;text-transform:uppercase;letter-spacing:.06em;opacity:.7;margin:16px 4px 6px}
.entry{display:block;width:100%;text-align:left;background:transparent;color:var(--vscode-foreground);border:0;border-radius:4px;padding:6px;cursor:pointer}
.entry:hover{background:var(--vscode-list-hoverBackground)}
.entry span,.entry small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
small,.empty{opacity:.6}
.empty{margin:0 6px}
summary{cursor:pointer;padding:5px 4px;border-radius:4px}
summary:hover{background:var(--vscode-list-hoverBackground)}
.host>summary{font-weight:700}
.db{margin-left:12px}
.db .entry{padding-left:18px}
.db .entry{border-left:2px solid var(--vscode-panel-border)}
body{--a:#9fc7e8}
body[data-season=spring]{--a:#f5b8d0}
body[data-season=summer]{--a:#ffd59a}
body[data-season=autumn]{--a:#e9a871}
body[data-season=winter]{--a:#c4d4f5}
nav{border-bottom-color:var(--a)}
nav button{border-color:color-mix(in srgb,var(--a) 55%,transparent);background:color-mix(in srgb,var(--a) 14%,transparent)}
nav button:hover,nav button:focus{background:color-mix(in srgb,var(--a) 28%,transparent);border-color:var(--a)}
h3{color:var(--a);opacity:1}
.db .entry{border-left-color:var(--a)}
.tile{display:flex;align-items:center;gap:10px;width:100%;text-align:left;margin:0 0 6px;padding:8px 10px;border:1px solid var(--vscode-panel-border);border-radius:6px;background:transparent;color:var(--vscode-foreground);cursor:pointer}
.tile:hover,.tile:focus{background:var(--vscode-list-hoverBackground);border-color:var(--a)}
.tile svg{flex:none;width:20px;height:20px;fill:none;stroke:var(--a);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.tile b,.tile small{display:block}
.tile small{opacity:.65}
.lit{position:relative;z-index:2;outline:2px solid var(--a);outline-offset:2px;border-radius:6px;box-shadow:0 0 0 100vmax rgba(0,0,0,.55)}
#card{position:relative;z-index:3;margin:8px 0;padding:10px;border:1px solid var(--a);border-radius:6px;background:var(--vscode-editorWidget-background)}
#card p{margin:6px 0 10px}
#card button,#help{background:transparent;color:var(--vscode-foreground);border:1px solid var(--vscode-panel-border);border-radius:4px;padding:4px 10px;cursor:pointer;margin-right:4px}
#card #next{border-color:var(--a)}
#help{margin-top:14px}
#card[hidden]{display:none}
#bar{height:3px;background:var(--a);margin:0 0 8px;width:0}
#demo{margin:0 0 10px;padding:8px;border-radius:4px;background:var(--vscode-editor-background);font-family:var(--vscode-editor-font-family);white-space:pre;overflow:auto}
#demo:empty{display:none}
#demo mark{background:transparent;color:var(--vscode-foreground);outline:2px solid var(--a);border-radius:3px;padding:0 3px}
</style></head><body>
<nav><button id="open">Open Query Pad</button><button id="db">Change Database</button></nav>
<h3>Backup &amp; Restore</h3>
<button class="tile" id="table"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18v14H3zM3 10h18M9 10v9"/></svg><span><b>Back up a table</b><small>Save one table to a file</small></span></button>
<button class="tile" id="whole"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6c0-4 16-4 16 0s-16 4-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0"/></svg><span><b>Back up database</b><small>Save everything to a file</small></span></button>
<button class="tile" id="restore"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M4 20h16"/></svg><span><b>Restore</b><small>Load a backup file</small></span></button>
<button class="tile" id="deleteDatabase"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg><span><b>Delete database</b><small>Backs it up first</small></span></button>
<h3 id="history">History</h3>
<div id="list"></div>
<button id="help">? Take the tour</button>
<div id="card" role="dialog" aria-live="polite" hidden><b id="title"></b> <small id="count"></small><p id="text"></p><div id="demo"></div><div id="bar"></div><button id="back">Back</button><button id="next">Next</button><button id="skip">Skip</button></div>
<script nonce="${nonce}">
const vs = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
$('open').onclick = () => vs.postMessage({ type: 'open' });
$('db').onclick = () => vs.postMessage({ type: 'db' });
$('table').onclick = () => vs.postMessage({ type: 'backupTable' });
$('whole').onclick = () => vs.postMessage({ type: 'backupDatabase' });
$('restore').onclick = () => vs.postMessage({ type: 'restore' });
$('deleteDatabase').onclick = () => vs.postMessage({ type: 'deleteDatabase' });
const steps = [
  ['db', 'Change Database', 'Start here. Pick a server, sign in, then pick a database.'],
  ['open', 'Open Query Pad', 'Opens a page where you write a SELECT query and see the results.'],
  ['', 'Run Query in Java', 'In a Java file, this link appears above each query. Click it to open that query in the Query Pad. Change DB next to it switches the database.',
    [['▶ Run Query', 1], [' | ', 0], ['Change DB', 1], ['\\n@Query("SELECT * FROM users")', 0]]],
  ['', 'Run and Add row', 'In the Query Pad, Run (or F9) runs the query in that row. Add row gives you another query box.',
    [['SELECT * FROM users  ', 0], ['▶ Run', 1], [' ', 0], ['✕', 1], ['\\n\\n', 0], ['+ Add row', 1]]],
  ['table', 'Back up a table', 'Pick one table and save it to a file on your computer.'],
  ['whole', 'Back up database', 'Save the whole connected database to a file. Roles are not included.'],
  ['restore', 'Restore', 'Load a backup file. A whole database always goes into a new database. Only restore files you trust.'],
  ['history', 'History', 'Queries you have run, grouped by server and database. Click one to open it again.']
];
let at = -1, left = 0, paused = false, timer;
const STEP = 6000;
const tick = () => {
  if (paused) return;
  left -= 100;
  $('bar').style.width = 100 * (1 - left / STEP) + '%';
  if (left <= 0) at === steps.length - 1 ? end() : show(at + 1);
};
// Reading holds the tour: it waits while the mouse is on the card or the lit button
document.addEventListener('mouseover', e => { paused = !!e.target.closest('#card, .lit'); });
document.documentElement.addEventListener('mouseleave', () => { paused = false; });
const show = i => {
  document.querySelector('.lit')?.classList.remove('lit');
  at = i;
  $('card').hidden = i < 0;
  clearInterval(timer);
  if (i < 0) { paused = false; return; }
  const [id, title, text, demo = []] = steps[i];
  const target = id ? $(id) : $('card');
  if (id) target.classList.add('lit');
  if (!id || id === 'open' || id === 'db') document.querySelector('nav').after($('card'));
  else (id === 'history' ? $('list') : target).after($('card'));
  $('demo').replaceChildren(...demo.map(([part, button]) => el(button ? 'mark' : 'span', part)));
  left = STEP;
  $('bar').style.width = '0';
  timer = setInterval(tick, 100);
  $('title').textContent = title;
  $('text').textContent = text;
  $('count').textContent = (i + 1) + ' of ' + steps.length;
  $('back').disabled = i === 0;
  $('next').textContent = i === steps.length - 1 ? 'Done' : 'Next';
  $('next').focus();
  target.scrollIntoView({ block: 'nearest' });
};
const end = () => { show(-1); vs.postMessage({ type: 'tourSeen' }); };
$('next').onclick = () => at === steps.length - 1 ? end() : show(at + 1);
$('back').onclick = () => show(at - 1);
$('skip').onclick = end;
$('help').onclick = () => show(0);
window.addEventListener('keydown', e => { if (e.key === 'Escape' && at >= 0) end(); });
const season = () => ['winter', 'spring', 'spring', 'summer', 'summer', 'summer', 'monsoon', 'monsoon', 'monsoon', 'autumn', 'autumn', 'winter'][new Date().getMonth()];
window.addEventListener('message', ({ data }) => {
  if (data.tour) { show(0); return; }
  if (data.theme) { document.body.dataset.season = data.theme === 'auto' ? season() : data.theme; return; }
  const hosts = new Map();
  data.forEach(e => {
    const i = e.database.lastIndexOf(' on ');
    const host = i < 0 ? 'Other' : e.database.slice(i + 4), db = i < 0 ? e.database : e.database.slice(0, i);
    if (!hosts.has(host)) hosts.set(host, new Map());
    if (!hosts.get(host).has(db)) hosts.get(host).set(db, []);
    hosts.get(host).get(db).push(e);
  });
  const open = new Set((vs.getState() || {}).open || []);
  const group = (key, label, children, cls) => {
    const box = el('details', undefined, cls);
    box.open = open.has(key);
    box.ontoggle = () => { box.open ? open.add(key) : open.delete(key); vs.setState({ open: [...open] }); };
    box.append(el('summary', label), ...children);
    return box;
  };
  const entryRow = e => {
    const row = el('button', undefined, 'entry');
    row.title = e.database + ' | ' + e.sql;
    row.append(el('span', e.sql), el('small', e.when));
    row.onclick = () => vs.postMessage({ type: 'entry', sql: e.sql, database: e.database });
    return row;
  };
  $('list').replaceChildren(...[...hosts].map(([host, dbs]) =>
    group(host, host, [...dbs].map(([db, entries]) => group(host + '/' + db, db, entries.map(entryRow), 'db')), 'host')));
  if (!data.length) $('list').append(el('p', 'No queries run yet', 'empty'));
});
vs.postMessage({ type: 'ready' });
</script></body></html>`;
}
