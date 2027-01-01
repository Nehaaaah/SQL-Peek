# SQL Peek for Spring

Run PostgreSQL queries straight from your Spring Boot Java code.

## Features

- **▶ Run Query** above queries in Java files
- **Query Pad**: editable query, input boxes for values, results (100, 500, 1000, 5000 or all rows)
- Several query rows, each with its own **▶ Run** button
- Table name suggestions, read from the connected database
- **History** of the queries you have run, grouped by server and database
- Sign in once for each server
- **Change Database**: pick a server from your pgAdmin list, sign in, then pick a database
- Collapsible JSON values and **Copy results**
- Season themes with a light animation, chosen automatically by month or by hand
- Back up a table or a database, and restore it, also to another server
- Delete a database, after a backup is saved
- A tour that highlights sidebar buttons and explains them
- Optional `INSERT`, `UPDATE`, `DELETE` and `DROP` with confirmation

## Take the tour

The first time you open the SQL Peek sidebar, a tour highlights buttons and explains them. Use **Next** and **Back**,
or press **Esc** to leave. To see it again, click **? Take the tour** at the bottom of the sidebar, or press
**Ctrl+Shift+P** and run **SQL Peek: Show Tour**.

## Quick start

1. Click the **SQL Peek** icon, then **Change Database** and sign in.
2. Click **▶ Run Query** above a query in Java, or **Open Query Pad**.
3. Click **▶ Run** or press **F9**.

## Requirements

- VS Code 1.85 or later
- PostgreSQL
- For backup, restore and delete database: the PostgreSQL client tools (`pg_dump`, `psql`, `pg_restore`)
- For the server list: Linux, `python3` and desktop pgAdmin 4. Otherwise enter the server manually.
- Node.js and npm, only to build from source

## Install

In VS Code, press **Ctrl+Shift+X**, click **⋯**, choose **Install from VSIX…** and select
the `sql-peek-<version>.vsix` file. Then run **Developer: Reload Window**.

## Usage

1. Click the **SQL Peek** icon in the side bar, or **Run Query** above a query.
2. Use **Change Database** to connect. See [Connecting](#connecting).
3. Fill in the value boxes if shown, then click **▶ Run**. Empty boxes are allowed.
4. Click **+ Add row** to keep another query beside it.

A row can hold several statements, separated by `;` or by a blank line before the next statement.
They run one after another and stop at the first error. Select part of the text to run only that part.
Changing **Rows** reruns the query whose results are on screen.

| Shortcut | Action |
|---|---|
| **F9** | Run the current row |
| **Enter** in a value box | Run |
| **Ctrl+Space** | Show table suggestions |
| **↑ ↓**, **Enter** or **Tab** | Choose a suggestion |
| **Esc** | Close suggestions |

Suggestions also appear automatically after `FROM` and `JOIN`.

You can select SQL or Java lines in any file, right-click and choose **SQL Peek: Open Selected SQL**.

The last 30 queries are kept in **History** for each project. Values typed in the boxes are not saved,
but text typed into the query itself is.

## Connecting

1. Pick a server from the list, or choose **Enter another server…** and type the IP or host name and the port.
2. Enter the user and password. This is skipped if a working login is already saved for that server and port.
3. Pick a database. The arrow at the top goes back to the server list.

To use a different user or password, choose **Sign in as another user…** at the end of the database list.

**Enter another server…** works without pgAdmin. A server entered this way is not added to pgAdmin or to the
server list, so type it again next time. Its login is remembered.

## Backup and restore

The buttons are under **Backup & Restore** in the SQL Peek sidebar.

### Back up

- **Back up a table:** the list shows which database and server the tables come from. Choose
  **Another server or database…** to back up from elsewhere. The Query Pad connection does not change.
- **Back up database:** saves the connected database.

Choose `.dump`, `.sql` or `.sql.gz`, then where to save. `pg_dump` must be at least as new as your server.
A database backup does not include roles.

### Restore

1. Pick a `.dump`, `.backup`, `.tar`, `.sql` or `.sql.gz` file. Only restore files you trust.
2. Pick where it goes. **New database…** and **Another server…** are at the top of the list.
3. Confirm.

- A backup with more than one table is treated as a whole database and always restores into a new database.
- Restoring into an existing database needs `sqlPeek.allowWrites`. If its name contains `LIVE` or `PROD`,
  you must type the name.
- If the table already exists, **Delete and restore** replaces it after you type its name. A copy of the old
  table is saved to your home folder first. It stops if other tables depend on it.
- If a role is missing, **Restore without permissions** restores without owners and grants.
  Everything then belongs to the user you are connected as.
- If a table backup links to a table that is not there, you can restore without foreign keys
  (`.sql` and `.sql.gz` only).
- `pg_restore` must be at least as new as the tool that made a `.dump`, `.backup` or `.tar` file.
  Directory-format backups are not supported.

## Delete database

1. Click **Delete database** and select a server.
2. Click the trash icon beside a database.
3. Enable writes if asked, then type the database name.

A backup is saved to your home folder first, named `<database>_before_delete_<number>.dump`. If the backup
fails, nothing is deleted. PostgreSQL refuses to delete a database that someone is connected to.
`postgres` and template databases are not listed. The backup does not include roles or database-level settings.

Backup files contain your real data and are not encrypted. Keep them safe and do not commit them.

## Values

- **Java variables** such as `tableName` are inserted exactly as typed. Do not add quotes if the query already has them.
- **Parameters** (`?`, `?1`, `:name`) are sent separately. For `IN (...)`, enter `1,2,3`.
- **Empty values** are not blocked. An empty variable inserts nothing, and an empty parameter is sent as empty text, not `NULL`.
  PostgreSQL reports an error if the query needs a value there.

## Changing data

Turned off by default. Click **Enable writes** when asked, or tick the **sqlPeek.allowWrites** setting.
**Writes ON ✕** at the top of the Query Pad turns it off again. Use a local or test database. Then:

1. Confirm the statement and the database shown. `DROP` also asks you to type the database name.
2. Check the number of affected rows.
3. Choose **Commit** to keep the change. Cancel, or waiting 60 seconds, rolls it back.

The change holds locks until you answer. Some effects, such as used sequence numbers, are not undone by a rollback.

## Supported

| Source | Details |
|---|---|
| Native `@Query` | `?1` and `:name` parameters |
| Simple JPQL `@Query` | One entity with an alias, converted to SQL |
| `JdbcTemplate` calls and `createNativeQuery` | SQL written in the call, including joined variables |
| `String sql = "..."` and reassignments | Java variables become input boxes |
| `StringBuilder` | `.append()` calls straight after it |
| SQL | `SELECT` and `WITH`, including joins, subqueries and `UNION` |

## Not supported

| Case | What to do |
|---|---|
| `TRUNCATE`, `ALTER`, `CREATE` | Use pgAdmin, carefully |
| Queries extended in `if` blocks or loops | Add the missing conditions in the Query Pad |
| Calls starting with a variable, such as `base + " where..."` | Use the logged SQL |
| Complex JPQL: joins, subqueries, `new`, nested paths | Replace it with SQL in the Query Pad |
| Derived methods such as `findByName` | Use the logged SQL |
| `@Query` built from Java constants | Use the logged SQL |
| Buttons in Kotlin or other languages | Select the SQL and open it |
| Databases other than PostgreSQL | Not supported |
| Column name suggestions | Only table and view names |
| Several saved connections | Switch with **Change Database** |

Your Java code is not run, so decrypt or calculate values yourself. The PostgreSQL JSON
operator `?` can be mistaken for a parameter.

To get logged SQL, add this on a development machine:

```properties
logging.level.org.hibernate.SQL=DEBUG
logging.level.org.springframework.jdbc.core=DEBUG
```

## JPQL naming

`subServiceId` is converted to `sub_service_id`. If your columns keep the Java names,
set `SNAKE_CASE = false` in `src/jpql.ts` and rebuild. Inherited fields are not read.

## Security

- The login for each server and the current connection URL, both including the password, are kept in VS Code's secret storage.
- If secret storage cannot be written, a warning is shown and the login is kept only until VS Code closes.
- Anyone using your VS Code account on this PC can connect with a saved login.
- pgAdmin's saved passwords are not read.
- `SELECT` and `WITH` run in a read-only transaction. This is not a complete safeguard, so use a test database and a read-only user.
- Never commit real passwords or connection URLs.

## Build from source

```bash
npm install
npm run compile
npx @vscode/vsce package --allow-missing-repository --skip-license
```

This creates `sql-peek-<version>.vsix`. To try changes without installing, press **F5**.

## Troubleshooting

- **No user or password prompt:** a login is already saved. Choose **Sign in as another user…** to replace it.
- **Cannot connect:** check the address, port, login, network or VPN, and that PostgreSQL allows your PC (`pg_hba.conf`).
- **Connection problems:** open **View → Output** and choose **SQL Peek** to see the steps and errors.
- **`quickInputButtonLocation` error:** update to 0.0.31 or later.
- **No button:** check that the file is Java and `editor.codeLens` is enabled.
- **No suggestions:** connect with **Change Database**, then reopen the Query Pad.
- **Old design still showing:** reload the window and reopen the Query Pad.
