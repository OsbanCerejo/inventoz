# Local development and test environment

Nothing here touches production. Never point these steps at the production database.

## Test database (once per computer)

The test suite builds and empties a database whose name must end in `_test`, on this computer only.
Create a MySQL user that can reach nothing else (MySQL 8, as root, choose your own password):

```sql
CREATE USER 'inventoz_test'@'localhost' IDENTIFIED BY '<choose a password>';
CREATE USER 'inventoz_test'@'127.0.0.1' IDENTIFIED BY '<same password>';
GRANT ALL PRIVILEGES ON `inventoz\_test`.* TO 'inventoz_test'@'localhost';
GRANT ALL PRIVILEGES ON `inventoz\_test`.* TO 'inventoz_test'@'127.0.0.1';
```

Then, in PowerShell, from `backend`:

```powershell
$env:TEST_DATABASE_URL = "mysql://inventoz_test:<password>@127.0.0.1:<port>/inventoz_test"
npm test
```

The suite refuses any other host or database name, sets every `DB_*` variable itself (so a `.env` file can't
redirect it), and turns off scheduled jobs, email and outbound network for the whole run.

## What the suite loads

- `backend/db/baseline/schema.sql`: the structure of all 68 tables and the 82 applied migration names, taken
  from a local restored copy with `npm run schema:baseline -- --url mysql://root@127.0.0.1:<port>/<copy>`.
  No business data. Production stores table names in lower case (`lower_case_table_names=1`), as does MySQL
  on Windows; the baseline uses the spelling the code uses, so it also loads on a case-sensitive server.
  Test and restore servers should run with `lower_case_table_names=1`, like production.
- Every migration newer than the baseline, run as `sequelize-cli` would.
- Invented fixtures only (`backend/test/support/fixtures.js`).

The database is rebuilt only when the baseline or a migration changes; otherwise each test file empties the
tables that have rows and restores the rows migrations seeded.

## Running the backend locally

Don't start the full backend against any copy of production data unless these are set first:

```powershell
$env:INVENTOZ_SIDE_EFFECTS = "off"
```

That stops scheduled jobs (including the payment reminder job, which is scheduled when its file is loaded),
drops all email, and refuses network connections except to this computer and the database host.
Marketplace tokens stored in a restored copy must still be cleared before any start (restore kit, R0.2).
