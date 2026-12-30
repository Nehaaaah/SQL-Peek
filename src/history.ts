import * as vscode from 'vscode';

export interface Entry { sql: string; database: string; time: number }

const KEY = 'queryLens.history';
const changed = new vscode.EventEmitter<void>();
export const onHistoryChanged = changed.event;

export const history = (context: vscode.ExtensionContext) => context.workspaceState.get<Entry[]>(KEY, []);

/** Newest first, no repeats, 30 at most. Typed values are not saved. */
export async function addHistory(context: vscode.ExtensionContext, sql: string, database: string) {
  const older = history(context).filter(e => e.sql !== sql || e.database !== database);
  await context.workspaceState.update(KEY, [{ sql, database, time: Date.now() }, ...older].slice(0, 30));
  changed.fire();
}

export async function clearHistory(context: vscode.ExtensionContext) {
  await context.workspaceState.update(KEY, []);
  changed.fire();
}
