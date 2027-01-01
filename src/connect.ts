import * as vscode from 'vscode';
import { Client } from 'pg';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as os from 'os';
import * as path from 'path';

export const SECRET = 'queryLens.url';

export const log = vscode.window.createOutputChannel('SQL Peek');
const memory = new Map<string, string>(); // used when secret storage fails

function withTimeout<T>(work: Thenable<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out after 5 s')), 5000);
    work.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

export async function getSecret(context: vscode.ExtensionContext, key: string): Promise<string | undefined> {
  if (memory.has(key)) return memory.get(key);
  try {
    return await withTimeout(context.secrets.get(key));
  } catch (err) {
    log.appendLine(`Reading secret storage failed: ${(err as Error).message}`);
  }
}

async function putSecret(context: vscode.ExtensionContext, key: string, value: string) {
  memory.set(key, value);
  try {
    await withTimeout(context.secrets.store(key, value));
  } catch (err) {
    log.appendLine(`Saving to secret storage failed: ${(err as Error).message}`);
    vscode.window.showWarningMessage('SQL Peek: could not save the login. It is kept only until VS Code closes.');
  }
}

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
    q.buttons = [{ iconPath: new vscode.ThemeIcon('arrow-left'), tooltip: 'Back' }];
    q.onDidTriggerButton(() => { resolve(BACK); q.hide(); });
    q.onDidAccept(() => { resolve(q.selectedItems[0]?.label); q.hide(); });
    q.onDidHide(() => { resolve(undefined); q.dispose(); });
    q.show();
  });
}
const BACK = Symbol('back');

/** save = false: sign in to a server without changing the Query Pad's connection. */
export async function setConnection(context: vscode.ExtensionContext, save = true) {
  try {
    return await chooseConnection(context, save);
  } catch (err) {
    log.appendLine((err as Error).stack ?? String(err));
    vscode.window.showErrorMessage(`SQL Peek: ${(err as Error).message}`);
  }
}

async function chooseConnection(context: vscode.ExtensionContext, save: boolean) {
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
  log.appendLine(`Selected ${server.host}:${server.port}. Reading saved login`);
  const saved = await getSecret(context, key);
  log.appendLine(saved ? 'Saved login found, connecting' : 'No saved login, asking');
  let login: Login | undefined = saved ? JSON.parse(saved) : undefined;
  let names: string[] | undefined;
  if (login) names = await listDatabases(server, login, false);
  if (!names) {
    login = await askLogin(server);
    if (!login) return;
    names = await listDatabases(server, login, true);
    if (!names) return;
    await putSecret(context, key, JSON.stringify(login));
  }

  const address = server.host.includes(':') ? `[${server.host}]` : server.host;
  if (!save) {
    return `postgresql://${encodeURIComponent(login!.user)}:${encodeURIComponent(login!.password)}@${address}:${server.port}/${encodeURIComponent(server.db || 'postgres')}`;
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
    await putSecret(context, key, JSON.stringify(login));
    database = await pickWithBack(names, 'Select a database');
    if (database === BACK) continue;
  }
  if (!database) return;
  const { user, password } = login!;

  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  const url = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${server.port}/${encodeURIComponent(database as string)}`;
  await putSecret(context, SECRET, url);
  vscode.window.showInformationMessage(`Query Pad: connected to ${database} on ${server.host}`);
  return url;
  }
}
