import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { history, clearHistory, onHistoryChanged } from './history';
import { openPanel } from './panel';

/** The side bar: two tabs, then the queries you have run. */
let repaint = () => {};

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
          if (m.type === 'ready') { repaint(); send(); }
          if (m.type === 'open') await openPanel(context, '', 'Type or paste a SELECT query.');
          if (m.type === 'db') await vscode.commands.executeCommand('queryLens.setConnection');
          if (m.type === 'entry') await openPanel(context, m.sql, 'From history (ran on ' + m.database + '). Check the database above before you click Run.');
        });
        const listener = onHistoryChanged(send);
        view.onDidDispose(() => { listener.dispose(); repaint = () => {}; });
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
</style></head><body>
<nav><button id="open">Open Query Pad</button><button id="db">Change Database</button></nav>
<h3>History</h3>
<div id="list"></div>
<script nonce="${nonce}">
const vs = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
$('open').onclick = () => vs.postMessage({ type: 'open' });
$('db').onclick = () => vs.postMessage({ type: 'db' });
const season = () => ['winter', 'spring', 'spring', 'summer', 'summer', 'summer', 'monsoon', 'monsoon', 'monsoon', 'autumn', 'autumn', 'winter'][new Date().getMonth()];
window.addEventListener('message', ({ data }) => {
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
