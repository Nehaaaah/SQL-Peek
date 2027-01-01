import * as vscode from 'vscode';
import { findQueries, Found } from './query';
import { entityName, translate } from './jpql';
import { setConnection } from './connect';
import { selectionToSql } from './java';
import { openPanel } from './panel';
import { registerSidebar, showTour } from './sidebar';
import { backup, restore, deleteDatabase } from './backup';


export function activate(context: vscode.ExtensionContext) {
  registerSidebar(context);
  context.subscriptions.push(vscode.commands.registerCommand('queryLens.deleteDatabase', () => deleteDatabase(context)));
  context.subscriptions.push(
    vscode.commands.registerCommand('queryLens.tour', showTour)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('queryLens.backupDatabase', () => backup(context, 'database')),
    vscode.commands.registerCommand('queryLens.backupTable', () => backup(context, 'table')),
    vscode.commands.registerCommand('queryLens.restore', () => restore(context))
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('queryLens.open', () => openPanel(context, '', 'Type or paste a SELECT query.'))
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('queryLens.setConnection', () => setConnection(context)),
    vscode.commands.registerCommand('queryLens.run', (q: Found) => show(context, q)),
    vscode.commands.registerCommand('queryLens.runSelection', () => runSelection(context)),
    vscode.languages.registerCodeLensProvider({ language: 'java' }, {
      provideCodeLenses(doc) {
        return findQueries(doc.getText()).flatMap(q => {
          const range = new vscode.Range(doc.positionAt(q.offset), doc.positionAt(q.offset));
          return [
            new vscode.CodeLens(range, { title: '▶ Run Query', command: 'queryLens.run', arguments: [q] }),
            new vscode.CodeLens(range, { title: 'Change DB', command: 'queryLens.setConnection' })
          ];
        });
      }
    })
  );
}

/** Opens the panel for SQL highlighted in any file. */
async function runSelection(context: vscode.ExtensionContext) {
  const editor = vscode.window.activeTextEditor;
  const selected = editor?.document.getText(editor.selection) ?? '';
  await openPanel(context, selectionToSql(selected), 'Check the query, fill in the boxes, then click Run.');
}

/** Opens the panel for a query found in the code. */
async function show(context: vscode.ExtensionContext, query: Found) {
  let sql = query.sql;
  let note = query.partial ? 'This query is extended later in the code. Add the missing conditions before running.' : '';
  if (query.jpql) {
    try {
      sql = await fromJpql(sql);
      note = 'Converted from JPQL. Check the SQL before running.';
    } catch (err) {
      note = `${(err as Error).message} Replace the text below with SQL (for example from the Spring log).`;
    }
  }
  await openPanel(context, sql, note);
}

async function fromJpql(jpql: string) {
  const name = entityName(jpql);
  const files = await vscode.workspace.findFiles(`**/${name}.java`, '**/{target,build}/**');
  for (const file of files) {
    const java = Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
    if (/@Entity\b/.test(java)) return translate(jpql, java);
  }
  throw new Error(`Entity file ${name}.java not found`);
}

export function deactivate() {}
