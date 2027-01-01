import * as vscode from 'vscode';
import { Client } from 'pg';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as readline from 'readline';
import { SECRET, getSecret, log, setConnection } from './connect';

/** A PostgreSQL tool from the usual folders (newest first), otherwise from PATH. */
function findTool(tool: string): string {
  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  for (const root of ['/usr/lib/postgresql', 'C:\\Program Files\\PostgreSQL']) {
    if (!fs.existsSync(root)) continue;
    for (const version of fs.readdirSync(root).sort((a, b) => Number(b) - Number(a))) {
      const file = path.join(root, version, 'bin', exe);
      if (fs.existsSync(file)) return file;
    }
  }
  return exe;
}

async function connectionUrl(context: vscode.ExtensionContext) {
  let url = await getSecret(context, SECRET);
  if (!url) {
    await setConnection(context);
    url = await getSecret(context, SECRET);
  }
  return url;
}

/** "database on server", shown so you can see what is about to be backed up. */
function place(url: string) {
  const u = new URL(url);
  return `${decodeURIComponent(u.pathname.slice(1))} on ${u.hostname}:${u.port || '5432'}`;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** A server and database for this backup only. */
async function pickOtherDatabase(context: vscode.ExtensionContext): Promise<string | undefined> {
  const server = await setConnection(context, false);
  if (!server) return;
  const client = new Client({ connectionString: server, connectionTimeoutMillis: 8000 });
  await client.connect();
  let names: string[];
  try {
    const { rows } = await client.query('SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname');
    names = rows.map(r => r.datname);
  } finally {
    await client.end();
  }
  const url = new URL(server);
  const database = await vscode.window.showQuickPick(names,
    { placeHolder: `Select a database on ${url.hostname}`, ignoreFocusOut: true });
  if (!database) return;
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

async function pickTable(url: string) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 8000 });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT table_schema AS s, table_name AS t FROM information_schema.tables
       WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY 1, 2`);
    const pick = await vscode.window.showQuickPick([
      { label: '$(server) Another server or database…', description: 'Query Pad connection stays the same', pattern: '', change: true },
      ...rows.map(r => ({ label: `${r.s}.${r.t}`, description: '', pattern: `${quote(r.s)}.${quote(r.t)}`, change: false }))
    ], { title: `Back up a table from ${place(url)}`, placeHolder: `Select a table (${rows.length} found)`, ignoreFocusOut: true });
    return pick;
  } finally {
    await client.end();
  }
}

/** Runs a PostgreSQL tool. The password goes in the environment, never on the command line. */
function run(tool: string, url: string, args: string[], token: vscode.CancellationToken,
  database?: string, gzipInput?: string): Promise<void> {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: decodeURIComponent(u.hostname).replace(/^\[|\]$/g, ''),
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: database ?? decodeURIComponent(u.pathname.slice(1))
  };
  const ssl = u.searchParams.get('sslmode');
  if (ssl) env.PGSSLMODE = ssl;

  return new Promise((resolve, reject) => {
    const child = spawn(findTool(tool), ['--no-password', ...args], { env });
    child.stdout.resume();
    if (gzipInput) {
      child.stdin.on('error', () => {}); // the exit code reports the failure
      const fail = (err: Error) => { errors = err.message; child.kill(); };
      fs.createReadStream(gzipInput).on('error', fail).pipe(zlib.createGunzip().on('error', fail)).pipe(child.stdin);
    }
    let errors = '';
    child.stderr.on('data', d => errors = (errors + d).slice(-4000));
    const cancel = token.onCancellationRequested(() => child.kill());
    child.on('error', (err: NodeJS.ErrnoException) => {
      cancel.dispose();
      reject(err.code === 'ENOENT' ? new Error(`${tool} was not found. Install the PostgreSQL client tools.`) : err);
    });
    child.on('close', code => {
      cancel.dispose();
      if (token.isCancellationRequested) reject(new Error('Cancelled.'));
      else if (code === 0) resolve();
      else reject(new Error(errors.trim() || `${tool} failed (code ${code})`));
    });
  });
}

export async function backup(context: vscode.ExtensionContext, kind: 'database' | 'table') {
  try {
    let url = await connectionUrl(context);
    if (!url) return;

    let table: { label: string; pattern: string } | undefined;
    if (kind === 'table') {
      for (;;) {
        const picked = await pickTable(url);
        if (!picked) return;
        if (!picked.change) { table = picked; break; }
        // Only this backup uses the choice; the saved Query Pad connection is not touched
        const next = await pickOtherDatabase(context);
        if (!next) return;
        url = next;
      }
    }
    const database = decodeURIComponent(new URL(url).pathname.slice(1));

    const format = await vscode.window.showQuickPick([
      { label: 'Compressed (.dump)', description: 'restore with pg_restore', ext: 'dump', flag: 'custom' },
      { label: 'Plain SQL (.sql)', description: 'restore with psql', ext: 'sql', flag: 'plain' },
      { label: 'Gzipped SQL (.sql.gz)', description: 'gunzip, then restore with psql', ext: 'sql.gz', flag: 'plain', gzip: true }
    ], { title: `Back up ${table ? `${table.label} from ` : ''}${place(url)}`, placeHolder: 'Backup format', ignoreFocusOut: true });
    if (!format) return;

    const now = new Date();
    const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
    const name = [database, table?.label, stamp].filter(Boolean).join('_').replace(/[^\w.-]+/g, '_');
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `${name}.${format.ext}`)),
      saveLabel: 'Back up'
    });
    if (!target) return;

    // Write to a temporary file so a failed backup never replaces a good one
    const part = `${target.fsPath}.part`;
    const args = [`--format=${format.flag}`, `--file=${part}`];
    if ('gzip' in format) args.push('--compress=6');
    if (table) args.push(`--table=${table.pattern}`);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Backing up ${table?.label ?? database}…`, cancellable: true },
        (_, token) => run('pg_dump', url!, args, token));
      fs.renameSync(part, target.fsPath);
    } finally {
      fs.rmSync(part, { force: true });
    }
    vscode.window.showInformationMessage(`Backup saved: ${target.fsPath}`);
  } catch (err) {
    const message = (err as Error).message;
    log.appendLine(`Backup failed: ${message}`);
    vscode.window.showErrorMessage(`SQL Peek backup failed: ${message}`);
  }
}

/**
 * Copies a plain SQL backup to a private temporary file, leaving out owners and permissions,
 * which name roles that may not exist on this server.
 */
async function stripRoles(file: string, target: string): Promise<void> {
  const source = fs.createReadStream(file);
  const input = file.endsWith('.gz') ? source.pipe(zlib.createGunzip()) : source;
  const out = fs.openSync(target, 'wx', 0o600);
  let copying = false;    // inside COPY data, which must stay untouched
  let quoted = '';        // inside a function body: its $tag$
  try {
    for await (const line of readline.createInterface({ input })) {
      if (copying) {
        copying = line !== '\\.';
      } else {
        if (!quoted && /^(ALTER .+ OWNER TO .+;|(GRANT|REVOKE) .+;|ALTER DEFAULT PRIVILEGES .+;|SET SESSION AUTHORIZATION .+;)$/.test(line)) continue;
        for (const [tag] of line.matchAll(/\$[A-Za-z_]*\$/g)) {
          if (!quoted) quoted = tag; else if (quoted === tag) quoted = '';
        }
        copying = !quoted && /^COPY .+ FROM stdin;$/.test(line);
      }
      fs.writeSync(out, line + '\n');
    }
  } finally {
    fs.closeSync(out);
  }
}

/**
 * Copies a plain SQL backup to a private temporary file, leaving out foreign keys.
 * Returns how many were left out.
 */
async function stripForeignKeys(file: string, target: string): Promise<number> {
  const source = fs.createReadStream(file);
  const input = file.endsWith('.gz') ? source.pipe(zlib.createGunzip()) : source;
  const out = fs.openSync(target, 'wx', 0o600);
  let held: string | undefined;
  let removed = 0;
  let copying = false; // inside COPY data, which must stay untouched
  const write = (line: string) => fs.writeSync(out, line + '\n');
  try {
    for await (const line of readline.createInterface({ input })) {
      if (copying) {
        write(line);
        copying = line !== '\\.';
        continue;
      }
      if (held !== undefined) {
        const foreign = /^\s+ADD CONSTRAINT .+ FOREIGN KEY \(.+\) REFERENCES .+;$/.test(line);
        if (foreign) { removed++; held = undefined; continue; }
        write(held);
        held = undefined;
      }
      if (/^ALTER TABLE .+[^;]$/.test(line)) { held = line; continue; }
      write(line);
      copying = /^COPY .+ FROM stdin;$/.test(line);
    }
    if (held !== undefined) write(held);
  } finally {
    fs.closeSync(out);
  }
  return removed;
}

/** pg_dump custom or tar archive (.dump, .backup, .tar), told apart from SQL text by its content. */
function isArchive(file: string): boolean {
  const head = Buffer.alloc(262);
  const handle = fs.openSync(file, 'r');
  try {
    fs.readSync(handle, head, 0, head.length, 0);
  } finally {
    fs.closeSync(handle);
  }
  return head.toString('latin1', 0, 5) === 'PGDMP' || head.toString('latin1', 257, 262) === 'ustar';
}

/** Names of the tables a backup file creates. */
async function tablesIn(file: string): Promise<string[]> {
  let input: NodeJS.ReadableStream;
  let done: Promise<unknown> = Promise.resolve();
  if (isArchive(file)) {
    const child = spawn(findTool('pg_restore'), ['--schema-only', '--file=-', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    done = new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
    input = child.stdout!;
  } else {
    const source = fs.createReadStream(file);
    input = file.endsWith('.gz') ? source.pipe(zlib.createGunzip()) : source;
  }
  const tables: string[] = [];
  const read = new Promise<void>((resolve, reject) => {
    input.on('error', reject);
    readline.createInterface({ input }).on('line', line => {
      const found = /^CREATE (?:UNLOGGED )?TABLE (.+) \($/.exec(line);
      if (found) tables.push(found[1]);
    }).on('close', resolve);
  });
  await Promise.all([read, done]);
  return tables;
}

export async function restore(context: vscode.ExtensionContext) {
  try {
    let url = await connectionUrl(context);
    if (!url) return;
    let current = decodeURIComponent(new URL(url).pathname.slice(1));

    const file = (await vscode.window.showOpenDialog({
      canSelectMany: false, openLabel: 'Restore', defaultUri: vscode.Uri.file(os.homedir()),
      filters: { 'PostgreSQL backups': ['dump', 'backup', 'tar', 'sql', 'gz'] }
    }))?.[0]?.fsPath;
    if (!file) return;

    // More than one table means a whole database: it goes into a new one, so there is no list to pick from
    const tables = await tablesIn(file);
    const whole = tables.length > 1;
    // Pick a database; "Another server…" shows that server's list instead
    let where: { label: string; fresh: boolean; other?: boolean } | undefined;
    do {
      const listing = new Client({ connectionString: url, connectionTimeoutMillis: 8000 });
      await listing.connect();
      let names: string[];
      try {
        const { rows } = await listing.query('SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname');
        names = rows.map(r => r.datname);
      } finally {
        await listing.end();
      }
      where = await vscode.window.showQuickPick([
        { label: '$(add) New database…', description: 'nothing existing is touched', fresh: true, other: false },
        { label: '$(server) Another server…', description: 'your Query Pad connection stays the same', fresh: false, other: true },
        ...(whole ? [] : [...names.filter(n => n === current), ...names.filter(n => n !== current)])
          .map(n => ({ label: n, description: n === current ? 'connected now' : '', fresh: false, other: false }))
      ], { placeHolder: whole
        ? `Whole database backup (${tables.length} tables). Restore on ${new URL(url).hostname}?`
        : `Restore into which database on ${new URL(url).hostname}?`, ignoreFocusOut: true });
      if (!where) return;
      if (where.other) {
        const next = await setConnection(context, false);
        if (!next) return;
        url = next;
        current = '';
      }
    } while (where.other);

    let database: string;
    if (where.fresh) {
      const name = await vscode.window.showInputBox({
        prompt: 'Name for the new database', value: 'restore_test', ignoreFocusOut: true,
        validateInput: v => /^[A-Za-z_]\w{0,62}$/.test(v) ? undefined : 'Use letters, numbers and _'
      });
      if (!name) return;
      database = name;
    } else {
      database = where.label;

      const config = vscode.workspace.getConfiguration('sqlPeek');
      if (!config.get('allowWrites')) {
        const enable = await vscode.window.showWarningMessage(
          'Restoring into an existing database needs writes turned on. This applies to every database.', { modal: true }, 'Enable writes');
        if (enable !== 'Enable writes') return;
        await config.update('allowWrites', true, vscode.ConfigurationTarget.Global);
      }
      // Extra step for databases that look like production
      if (/live|prod/i.test(database)) {
        const typed = await vscode.window.showInputBox({
          prompt: `${database} looks like a live database. Type its name to continue.`, ignoreFocusOut: true
        });
        if (typed !== database) return;
      }
    }

    // If a table is already there, it is only deleted after you confirm, and saved to a file first
    let existing: string[] = [];
    if (!where.fresh && tables.length) {
      const target = new URL(url);
      target.pathname = `/${encodeURIComponent(database)}`;
      const client = new Client({ connectionString: target.toString(), connectionTimeoutMillis: 8000 });
      await client.connect();
      const found: string[] = [];
      try {
        for (const t of tables) {
          if ((await client.query('SELECT to_regclass($1) IS NOT NULL AS yes', [t])).rows[0].yes) found.push(t);
        }
      } finally {
        await client.end();
      }
      if (found.length) {
        const names = found.join(', ');
        const remove = await vscode.window.showWarningMessage(
          `${names} already exists in ${database}. Delete it and restore from the backup? ` +
          'Its current data is replaced. A copy is saved to your home folder first.',
          { modal: true }, 'Delete and restore');
        if (remove !== 'Delete and restore') return;
        const typed = await vscode.window.showInputBox({
          prompt: `Type ${names} to delete it from ${database}`, ignoreFocusOut: true
        });
        if (typed !== names) return;

        // Safety copy of what is about to be deleted; if this fails, nothing is deleted
        const saved = path.join(os.homedir(),
          `${database}_${names}_before_delete_${Date.now()}.dump`.replace(/[^\w.-]+/g, '_'));
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Saving a copy of ${names}…`, cancellable: true },
          (_, token) => run('pg_dump', url!, ['--format=custom', `--file=${saved}`, ...found.map(t => `--table=${t}`)], token, database));
        log.appendLine(`Copy saved before delete: ${saved}`);
        vscode.window.showInformationMessage(`Copy of the old table saved: ${saved}`);
        existing = found;
      }
    }

    // A SQL file can run any command, so always ask first
    const action = tables.length === 1 ? 'Create table' : 'Restore';
    const what = tables.length === 1 ? `Create ${tables[0]} and load its data` : `Restore ${path.basename(file)}`;
    const ok = existing.length ? action : await vscode.window.showWarningMessage(
      `${what} into ${database} on ${new URL(url).hostname}? Only restore files you trust.`, { modal: true }, action);
    if (ok !== action) return;

    const admin = async (sql: string) => {
      const client = new Client({ connectionString: url, connectionTimeoutMillis: 8000 });
      await client.connect();
      try { await client.query(sql); } finally { await client.end(); }
    };
    if (where.fresh) await admin(`CREATE DATABASE ${quote(database)} TEMPLATE template0`);

    const psql = ['-X', '--quiet', '--single-transaction', '--set=ON_ERROR_STOP=1'];
    // Runs in the same transaction as the restore: if the restore fails, the table comes back
    const drops = existing.map(t => `--command=DROP TABLE ${t}`);
    let noPrivileges = false; // set when a .dump names a role this server lacks
    const attempt = (source: string) => vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Restoring into ${database}…`, cancellable: true },
      (_, token) => isArchive(source)
        ? run('pg_restore', url!, ['--single-transaction', '--exit-on-error', '--no-owner',
            ...(noPrivileges ? ['--no-privileges'] : []), ...(existing.length ? ['--clean', '--if-exists'] : []),
            `--dbname=${database}`, source], token, database)
        : source.endsWith('.gz')
          ? run('psql', url!, [...psql, ...drops, '--file=-'], token, database, source)
          : run('psql', url!, [...psql, ...drops, `--file=${source}`], token, database));
    let skipped = 0;
    try {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlpeek-'));
      try {
        let source = file;
        let noRoles = false;
        // A failed attempt saves nothing (single transaction), so it is safe to fix the file and retry
        for (;;) {
          try {
            await attempt(source);
            break;
          } catch (err) {
            const message = (err as Error).message;
            const reason = message.replace(/^.*ERROR:\s*/, '');
            const role = /role "(.+)" does not exist/.exec(message)?.[1];
            if (role && !noRoles) {
              const retry = await vscode.window.showWarningMessage(
                `The role "${role}" does not exist on this server. Restore without owners and permissions? ` +
                'Everything will belong to the user you are connected as.',
                { modal: true }, 'Restore without permissions');
              if (!retry) throw err;
              noRoles = true;
              if (isArchive(file)) {
                noPrivileges = true;
              } else {
                const plain = path.join(folder, 'no-roles.sql');
                await stripRoles(source, plain);
                source = plain;
              }
            } else if (!isArchive(source) && !skipped && /relation .+ does not exist/.test(message)) {
              // A table backup can point at tables that are not in it
              const trimmed = path.join(folder, 'no-foreign-keys.sql');
              skipped = await stripForeignKeys(source, trimmed);
              if (!skipped) throw err;
              const retry = await vscode.window.showWarningMessage(
                `${reason}. This backup links to a table that is not there. ` +
                `Restore without its ${skipped} foreign key(s)? The data loads, but those links are not checked.`,
                { modal: true }, 'Restore without foreign keys');
              if (!retry) throw err;
              source = trimmed;
            } else {
              throw err;
            }
          }
        }
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    } catch (err) {
      // Remove only the database this restore created
      if (where.fresh) await admin(`DROP DATABASE ${quote(database)}`).catch(e => log.appendLine(e.message));
      throw err;
    }
    vscode.window.showInformationMessage(where.fresh
      ? `Restored into ${database} on ${new URL(url).hostname}. Use Change Database to open it.`
      : `Restored into ${database} on ${new URL(url).hostname}.`);
  } catch (err) {
    const message = (err as Error).message;
    log.appendLine(`Restore failed: ${message}`);
    vscode.window.showErrorMessage(`SQL Peek restore failed: ${message}`);
  }
}

/** Deletes a database picked with its trash button, after a typed confirmation and a backup. */
export async function deleteDatabase(context: vscode.ExtensionContext) {
  try {
    const server = await setConnection(context, false);
    if (!server) return;
    const url = new URL(server);
    url.pathname = '/postgres'; // a database cannot be dropped while connected to it
    const admin = url.toString();
    const query = async (sql: string) => {
      const client = new Client({ connectionString: admin, connectionTimeoutMillis: 8000 });
      await client.connect();
      try { return (await client.query(sql)).rows; } finally { await client.end(); }
    };
    const names: string[] = (await query(
      "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate AND datname <> 'postgres' ORDER BY datname"
    )).map(r => r.datname);

    const database = await new Promise<string | undefined>(resolve => {
      const list = vscode.window.createQuickPick();
      const trash = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete database' };
      list.title = `Delete a database on ${url.hostname}`;
      list.placeholder = 'Click the trash icon beside a database';
      list.items = names.map(label => ({ label, buttons: [trash] }));
      list.ignoreFocusOut = true;
      list.onDidTriggerItemButton(e => { resolve(e.item.label); list.hide(); });
      list.onDidHide(() => { resolve(undefined); list.dispose(); });
      list.show();
    });
    if (!database) return;

    const config = vscode.workspace.getConfiguration('sqlPeek');
    if (!config.get('allowWrites')) {
      const enable = await vscode.window.showWarningMessage(
        'Deleting a database needs writes turned on. This applies to every database.', { modal: true }, 'Enable writes');
      if (enable !== 'Enable writes') return;
      await config.update('allowWrites', true, vscode.ConfigurationTarget.Global);
    }
    const typed = await vscode.window.showInputBox({
      prompt: `This permanently deletes ${database} on ${url.hostname}. A backup is saved first. Type the database name to delete it.`,
      ignoreFocusOut: true
    });
    if (typed !== database) return;

    // If the backup fails or is cancelled, nothing is deleted
    const saved = path.join(os.homedir(), `${database.replace(/[^\w.-]+/g, '_')}_before_delete_${Date.now()}.dump`);
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Backing up ${database} first…`, cancellable: true },
      (_, token) => run('pg_dump', admin, ['--format=custom', `--file=${saved}`], token, database));
    log.appendLine(`Backup saved before deleting ${database}: ${saved}`);

    await query(`DROP DATABASE ${quote(database)}`); // refused while anyone is connected to it
    vscode.window.showInformationMessage(`Deleted ${database}. Backup: ${saved}`);
  } catch (err) {
    const message = (err as Error).message;
    log.appendLine(`Delete database failed: ${message}`);
    vscode.window.showErrorMessage(`SQL Peek could not delete the database: ${message}`);
  }
}
