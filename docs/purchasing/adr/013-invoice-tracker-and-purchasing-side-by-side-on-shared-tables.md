# ADR 013: Invoice Tracker and Purchasing side by side on shared tables

Status: accepted (owner review, Dec 3–4 2026)  
Source: parallel-operation.md

## Decision
Purchasing is a separate section of Inventoz reading and extending the Invoice Tracker's own tables. No copies, no sync. The Invoice Tracker stays until the owner approves its retirement.

## Why
Owner requirement of Dec 4 2026: employees keep using the Invoice Tracker throughout.

## Notes
New tables reference existing ids with RESTRICT foreign keys.
