# ADR 001: Modular monolith inside Inventoz

Status: accepted (owner review, Dec 3–4 2026)  
Source: Addendum §6

## Decision
Purchasing lives in backend/modules/purchasing, with shared inventory and cost code in backend/core. No separate service or application.

## Why
The scale (about 45 invoices a month) fits one process and one database. A separate system would need synchronization of invoices, vendors and stock.

## Notes
Module boundaries are enforced by test/architecture.test.js and, later, an ESLint rule. A single database user means grants can't enforce them.
