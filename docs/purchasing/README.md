# Purchasing

The Purchasing section of Inventoz: vendors, invoices, receiving, payments, credits and reports. It is built
beside the existing Invoice Tracker, which stays in daily use until the owner retires it.

| Document | What it holds |
|---|---|
| [parallel-operation.md](parallel-operation.md) | How Purchasing and the Invoice Tracker share data, who writes what at each stage, flags, rollback |
| [roadmap.md](roadmap.md) | Releases, estimates, status, gates |
| [adr/](adr/) | Architecture decisions 001–017 |
| [runbooks/local-environment.md](runbooks/local-environment.md) | Test database and safe local runs |
| [runbooks/migrations.md](runbooks/migrations.md) | Applying migrations in production (draft for approval) |
| [runbooks/uploads-backup.md](runbooks/uploads-backup.md) | Uploads volume backup to S3 (set up Dec 4) |
| [runbooks/uploads-access.md](runbooks/uploads-access.md) | Reading the 14 days of `/uploads` counts before closing it |
| [../../ops/db-backup/README.md](../../ops/db-backup/README.md) | Nightly encrypted database backup: setup, first run, monthly restore drill |

The reviewed design (Design Specification, Prototype Screens, Design Addendum with section 24, Finance Prototype)
lives as private pages shared by the owner. These files are the living copy: change them in the same pull request
as the code they describe.

## Code

- `backend/modules/purchasing`: the module. Only its `index.js` may be required from outside (tested).
- `backend/core/schema/schemaGuard.js`: replaces startup `sync()`.
- `backend/core/runtime/sideEffectGuard.js`: `INVENTOZ_SIDE_EFFECTS=off` for local, test and restore environments.
- `backend/test`: `npm test` (see the local-environment runbook first).
- `frontend/inventory-helper/src/purchasing`: the section shell (`/purchasing`, shows only areas the server
  enables) and the UI kit in `ui/`. Gallery at `/purchasing-ui-kit` in development builds only.
  Unit tests: `npm run test:purchasing` in `frontend/inventory-helper`.
- `ops/restore`: the restore rehearsal kit (`node ops/restore/restore.js --dump <backup.sql>`).
