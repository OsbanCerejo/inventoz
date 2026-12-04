# Applying database migrations (production)

Draft for owner approval (R0.4). Migrations are applied only by the owner, as an explicit step, never by the
application at startup.

## Before

1. The release's tests are green on a restored copy of a current backup, including its migrations up and down.
2. Take a **named RDS snapshot** (`inventoz-before-<release>-<date>`) and wait until it is "available".
3. Record the deployed commit and the snapshot name in the release log.

## Apply

1. Deploy the new build. It starts with the schema guard: legacy features run normally; Purchasing routes answer
   503 "migrations pending". The boot log shows `Schema guard: schema NOT current: N pending migration(s): …`.
2. From the backend container: `npm run migrate` (sequelize-cli, `SequelizeMeta` history).
3. Restart the service. The boot log must show `Schema guard: schema current`.

## Rules

- Additive only through Phase 4: no renames, drops or type narrowing on existing tables.
- A down migration refuses to drop a table that holds history (for example `purchasingSettingsAudit`).
- Data migrations and repairs are separate scripts with a dry-run, a change table and an undo; never inside a
  schema migration.
- `20241201_add_name_to_users.js` is recorded in production's `SequelizeMeta` but not in the repository. The guard
  reports it as "applied, not shipped"; it is harmless.
- `scripts/verify-stock-corrections.js` still calls `sequelize.sync()`. It is a one-off script; don't run it
  against production.

## If something goes wrong

- Purchasing returning 503 does not affect the Invoice Tracker or any other screen.
- A failed migration: stop, don't retry blindly; compare `SequelizeMeta` with the build; restore from the named
  snapshot only with the owner's explicit approval (it loses every transaction after it).
