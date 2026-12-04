# ADR 006: Legacy settlements, never fabricated payments

Status: accepted (owner review, Dec 3–4 2026)  
Source: Plan D-series

## Decision
Invoices marked paid in the Invoice Tracker become legacy_settlement records with their original status and date, not invented payments.

## Why
We don't know amounts, dates or methods for most historical payments.

## Notes
The parallel-validation report lists each one.
