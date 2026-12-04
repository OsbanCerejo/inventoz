# Purchasing roadmap

Living copy of the release plan (Purchasing Design Addendum §11–§12, rev 2 §24). Estimates in developer-weeks (dw),
±25%. Status as of Dec 4 2026.

| Release | Scope | dw | Status |
|---|---|---|---|
| **Phase 0** | | **5.2** | in progress, branch `purchasing/phase0`, local only |
| R0.1 | Backup and document verification scripts | 0.3 | scripts done (`backend/scripts/verify`); owner's production checks pending |
| R0.2 | Isolated restore kit and rehearsal | 0.5 | kit done (`ops/restore`); first rehearsal passed 14/14 on the Nov 30 backup, 0.6 min to serving; documents (proof 3) and LM schema not covered by the backup |
| R0.3 | Test harness, safety rails, Invoice Tracker regression suite, side-effect switches | 2.8 | done: harness, switches, 23 Invoice Tracker tests, 7 product edit and SKU merge tests |
| R0.4 | Schema guard replacing `sync()`, baseline, migration runbook | 0.5 | done; runbook awaits owner approval |
| R0.5 | Module skeleton, import rules, UI kit, living documents, ADRs | 0.5 | done except the merged design spec: skeleton, import test, ADRs 001–017, these documents, and the UI kit (`frontend/inventory-helper/src/purchasing/ui`: tokens with measured contrast, money in cents, status chips, table, filters, side panel with unsaved-changes guard, figure tiles, page header; section shell at `/purchasing`; gallery at `/purchasing-ui-kit` in development builds only) |
| R0.6 | Exposure flags, audiences, environment switches, write-authority registry, audit | 0.6 | done (backend); settings screen comes with R2.1 |
| **Phase 1** | R1.1 private documents · R1.2 atomic receiving · R1.3 duplicates, void, corrections, permissions · R1.4 discrepancies · R1.5 approved repairs | 6.2 | needs a separate authorization |
| **Costing** | C1–C4 | 3.8 | parallel, after R1.2 |
| **Phase 2** | R2.1 vendors, terms, obligations, read-only preview, parallel validation · R2.2 payment cutover (B1) · R2.3 credits, holds · R2.4 dashboard, aging, exports | 11.7 | needs D-1 to D-5 |
| Phase 3 | installments, planning, statements, notification rules, thresholds | 3.3 | |
| Phase 4 | Receiving Center, claims, entry grid (B3) | 7.5 | |
| Phase 5 | intelligence | 2.5 | |
| Transition close-out | Invoice Tracker read-only switch | 0.2 | owner decision |
| **Total** | essential (Phases 0–2 and costing) 26.9 | **40.4** | |

## Gates

- No production deployment until every "must" row of the Phase 0 checklist has evidence (addendum §14),
  including the uploads mount and backups, and the restore rehearsal has passed.
- No stage change (S1 → S6) while the parallel-validation register has an "unexpected" difference.
- Every change to shared Invoice Tracker code needs its characterization tests green before and the intended
  differences listed after.

## Phase 0 test suite (Dec 4)

`npm test` in `backend`: 63 tests, all passing, about 20 seconds, against a local `inventoz_test` database.
Restore kit: `node --test ops/restore/proof/count-dump-rows.test.js` (2 tests) and the rehearsal itself.

## Production setting found by the rehearsal

Production runs MySQL 8.4.8 with `lower_case_table_names=1` (every table in the backup is lower case; the code
uses mixed case). A recovery target created with the default setting can't run the app. The owner confirmed the
value is 1 in the production RDS parameter group (Dec 4). Any new instance or restore target must be created with it.
