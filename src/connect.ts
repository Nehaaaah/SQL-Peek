import * as vscode from 'vscode';
import { Client } from 'pg';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as os from 'os';
import * as path from 'path';

export const SECRET = 'queryLens.url';

interface Server { name: string; host: string; port: number; user: string; db: string }

// Reads only the server list from pgAdmin, never its saved passwords
const SCRIPT = `
import sqlite3, json, sys, pathlib
db = sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True)
rows = db.execute("select name, host, port, username, maintenance_db from server")
print(json.dumps([dict(zip(["name","host","port","user","db"], r)) for r in rows]))
`;

async function pgAdminServers(): Promise<Server[]> {
  const file = path.join(os.homedir(), '.pgadmin', 'pgadmin4.db');
  try {
    const { stdout } = await promisify(execFile)('python3', ['-c', SCRIPT, file]);
    return (JSON.parse(stdout) as Server[]).filter(s => s.host);
  } catch {
    return [];
  }
}

const ask = (prompt: string, value = '', password = false) =>
  vscode.window.showInputBox({ prompt, value, password, ignoreFocusOut: true });

interface Login { user: string; password: string }

async function askLogin(server: Server): Promise<Login | undefined> {
  const user = await ask(`User for ${server.host}`, server.user);
  if (!user) return;
  const password = await ask(`Password for ${user} on ${server.host}`, '', true);
  return password === undefined ? undefined : { user, password };
}

async function listDatabases(server: Server, login: Login, showError: boolean): Promise<string[] | undefined> {
  const client = new Client({ host: server.host, port: server.port, ...login, database: server.db || 'postgres', connectionTimeoutMillis: 8000 });
  try {
    await client.connect();
    const res = await client.query('select datname from pg_database where datallowconn and not datistemplate order by 1');
    return res.rows.map(r => r.datname);
  } catch (err) {
    if (showError) vscode.window.showErrorMessage(`Query Pad: ${(err as Error).message}`);
  } finally {
    await client.end().catch(() => {});
  }
}

// A list with a Back arrow in its title bar
function pickWithBack(names: string[], placeholder: string): Promise<string | typeof BACK | undefined> {
  return new Promise(resolve => {
    const q = vscode.window.createQuickPick();
    q.items = names.map(label => ({ label }));
    q.placeholder = placeholder;
    q.ignoreFocusOut = true;
    // location 2 = beside the input box (VS Code 1.109+); older versions show it in the title bar
    q.buttons = [{ iconPath: new vscode.ThemeIcon('arrow-left'), tooltip: 'Back', location: 2 } as vscode.QuickInputButton];
    q.onDidTriggerButton(() => { resolve(BACK); q.hide(); });
    q.onDidAccept(() => { resolve(q.selectedItems[0]?.label); q.hide(); });
    q.onDidHide(() => { resolve(undefined); q.dispose(); });
    q.show();
  });
}
const BACK = Symbol('back');

export async function setConnection(context: vscode.ExtensionContext) {
  for (;;) { // Back on the database list returns here
  // 1. Server
  const items = (await pgAdminServers()).map(s => ({ label: s.host, description: `${s.name} (port ${s.port})`, server: s as Server | undefined }));
  items.push({ label: 'Enter another server…', description: '', server: undefined });
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select a server', ignoreFocusOut: true });
  if (!pick) return;
  let server = pick.server;
  if (!server) {
    const host = await ask('Server IP or host name');
    if (!host) return;
    const port = await ask('Port', '5432');
    if (!port) return;
    server = { name: host, host, port: Number(port), user: 'postgres', db: 'postgres' };
  }

  // 2. User and password: asked once for each server, then remembered
  const key = `queryLens.login:${server.host}:${server.port}`;
  const saved = await context.secrets.get(key);
  let login: Login | undefined = saved ? JSON.parse(saved) : undefined;
  let names: string[] | undefined;
  if (login) names = await listDatabases(server, login, false);
  if (!names) {
    login = await askLogin(server);
    if (!login) return;
    names = await listDatabases(server, login, true);
    if (!names) return;
    await context.secrets.store(key, JSON.stringify(login));
  }

  // 3. Database
  const again = '$(account) Sign in as another user…';
  let database = await pickWithBack([...names, again], `Select a database on ${server.host} (user ${login!.user})`);
  if (database === BACK) continue;
  if (database === again) {
    login = await askLogin(server);
    if (!login) return;
    names = await listDatabases(server, login, true);
    if (!names) return;
    await context.secrets.store(key, JSON.stringify(login));
    database = await pickWithBack(names, 'Select a database');
    if (database === BACK) continue;
  }
  if (!database) return;
  const { user, password } = login!;

  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  const url = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${server.port}/${encodeURIComponent(database as string)}`;
  await context.secrets.store(SECRET, url);
  vscode.window.showInformationMessage(`Query Pad: connected to ${database} on ${server.host}`);
  return url;
  }
}
