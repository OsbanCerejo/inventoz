# ADR 011: Schema guard replaces startup sync()

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §17

## Decision
index.js no longer calls sequelize.sync(). core/schema/schemaGuard.js compares migrations with SequelizeMeta and model tables with the database, creates nothing, and makes Purchasing routes answer 503 until the schema is current. Legacy features run either way.

## Why
sync() would create tables without the constraints, keys and triggers only migrations create.

## Notes
Every model's table already exists in the Nov 30 copy (tested), so nothing that sync() used to create is lost. scripts/verify-stock-corrections.js still calls sync(); it is a one-off script and must not be run against production.
